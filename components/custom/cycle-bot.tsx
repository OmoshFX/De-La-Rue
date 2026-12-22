'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { getWebSocketOTP, getAuthInfo } from '@deriv/core';
import { getLastDigit } from '@/lib/digit-stats';

type BotStatus = 'idle' | 'connecting' | 'running' | 'stopped';

interface LogEntry {
  id: number;
  time: string;
  text: string;
  type: 'info' | 'win' | 'loss' | 'error';
}

interface BotStats {
  balance: string;
  currency: string;
  pnl: number;
  trades: number;
  wins: number;
}

interface DigitHistoryItem {
  digit: number;
  isEven: boolean;
}

const SYMBOLS = [
  { value: 'R_100', label: 'Volatility 100' },
  { value: 'R_75', label: 'Volatility 75' },
  { value: 'R_50', label: 'Volatility 50' },
  { value: 'R_25', label: 'Volatility 25' },
  { value: 'R_10', label: 'Volatility 10' },
  { value: '1HZ100V', label: 'Volatility 100 (1s)' },
  { value: '1HZ10V', label: 'Volatility 10 (1s)' },
];

class DerivBotClient {
  private ws: WebSocket | null = null;
  private running = false;
  private reqId = 0;
  private pending = new Map<number, (data: any) => void>();
  private onMessage: (msg: object) => void;

  constructor(onMessage: (msg: object) => void) {
    this.onMessage = onMessage;
  }

  private emit(msg: object) {
    this.onMessage(msg);
  }

  /** Send a request and wait for the reply that carries the same req_id. */
  private request(msg: object): Promise<any> {
    return new Promise((resolve) => {
      if (this.ws?.readyState !== WebSocket.OPEN) {
        resolve({ error: { message: 'Connection is not open' } });
        return;
      }
      const id = ++this.reqId;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ ...msg, req_id: id }));
    });
  }

  async start(config: {
    wsUrl: string;
    symbol: string;
    mode: string;
    barrier: number;
    stake: number;
    take_profit: number;
    stop_loss: number;
  }) {
    if (this.running) return;
    this.running = true;

    const {
      wsUrl, symbol, mode, barrier,
      stake: initialStake, take_profit, stop_loss,
    } = config;

    const contractTypes = mode === 'EVEN_ODD'
      ? ['DIGITEVEN', 'DIGITODD']
      : ['DIGITOVER', 'DIGITUNDER'];
    const boostedStake = Math.round(initialStake * 2.1 * 100) / 100;

    let tradeTypeIndex = 0;
    let totalProfit = 0;
    let settled = 0;
    let wins = 0;
    let balance = 0;
    let currency = '';
    let inFlight = 0; // purchases sent but not yet confirmed
    let stopReason: string | null = null;
    // The single martingale step: waiting to be placed, or placed and unsettled.
    let recovery: 'none' | 'queued' | 'open' = 'none';
    const open = new Map<number, { boosted: boolean; stake: number }>();
    // Sale amounts that arrived before the purchase reply did.
    const early = new Map<number, number>();
    let finish: () => void = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });

    /** Stop buying, but stay connected until open trades have settled. */
    const halt = (reason: string) => {
      stopReason = stopReason ?? reason;
      if (open.size === 0 && inFlight === 0) finish();
    };

    const fail = (message: string) => {
      this.emit({ type: 'error', message });
      halt('error');
    };

    /** A sale pays out the amount received: 0 for a lost digit contract. */
    const onSale = (contractId: number, received: number) => {
      const trade = open.get(contractId);
      if (!trade) {
        early.set(contractId, received);
        return;
      }
      open.delete(contractId);

      const profit = Math.round((received - trade.stake) * 100) / 100;
      const won = profit > 0;
      totalProfit = Math.round((totalProfit + profit) * 100) / 100;
      settled++;
      if (won) wins++;

      if (trade.boosted) recovery = 'none';
      if (!won) {
        tradeTypeIndex = 1 - tradeTypeIndex;
        if (!trade.boosted && recovery === 'none') recovery = 'queued';
      }

      this.emit({ type: 'result', won, profit, total_profit: totalProfit, balance, wins, trade_count: settled });

      if (totalProfit >= take_profit) halt('take_profit');
      else if (totalProfit <= -Math.abs(stop_loss)) halt('stop_loss');
      else if (stopReason) halt(stopReason);
    };

    const placeTrade = async () => {
      inFlight++;
      const boosted = recovery === 'queued';
      if (boosted) recovery = 'open';
      const stake = boosted ? boostedStake : initialStake;
      const tradeType = contractTypes[tradeTypeIndex];

      const proposal = await this.request({
        proposal: 1,
        amount: stake,
        basis: 'stake',
        contract_type: tradeType,
        currency,
        duration: 1,
        duration_unit: 't',
        underlying_symbol: symbol,
        ...(mode === 'OVER_UNDER' ? { barrier: String(barrier) } : {}),
      });

      let bought: any = null;
      if (!proposal.error && proposal.proposal?.id && this.running && !stopReason) {
        bought = await this.request({ buy: proposal.proposal.id, price: stake });
      }
      inFlight--;

      const contractId = bought?.buy?.contract_id;
      if (!contractId) {
        const error = proposal.error ?? bought?.error;
        if (stopReason) halt(stopReason);
        else if (this.running) fail(error?.message ?? 'Trade was not placed');
        return;
      }

      open.set(contractId, { boosted, stake });
      this.emit({ type: 'trade', contract_id: contractId, trade_type: tradeType, stake, status: 'placed' });

      const received = early.get(contractId);
      if (received !== undefined) {
        early.delete(contractId);
        onSale(contractId, received);
      }
    };

    try {
      this.ws = new WebSocket(wsUrl);

      await new Promise<void>((resolve, reject) => {
        this.ws!.onopen = () => resolve();
        this.ws!.onerror = () => reject(new Error('WebSocket connection failed'));
      });

      this.emit({ type: 'status', status: 'connecting' });

      this.ws.onmessage = (event: MessageEvent) => {
        const data = JSON.parse(event.data);
        if (data.error) console.log('[BOT ERROR]', data.msg_type, data.error.code, data.error.message);

        if (data.balance) balance = data.balance.balance;

        const resolve = this.pending.get(data.req_id);
        if (resolve) {
          this.pending.delete(data.req_id);
          resolve(data);
        }

        const txn = data.transaction;
        if (txn?.action === 'sell' && txn.contract_id) {
          if (txn.balance !== undefined) balance = Number(txn.balance);
          onSale(txn.contract_id, Number(txn.amount));
        }

        if (data.tick && this.running) {
          const quote = data.tick.quote;
          // pip_size matters: JS drops trailing zeros.
          const lastDigit = getLastDigit(quote, data.tick.pip_size ?? 2);
          this.emit({ type: 'tick', quote, last_digit: lastDigit });
          // Buy on every tick. Purchases may overlap; req_id keeps replies apart.
          if (!stopReason) placeTrade();
        }
      };

      this.ws.onclose = (e) => {
        if (this.running) this.emit({ type: 'error', message: `Connection closed (code ${e.code}) ${e.reason}` });
        this.pending.forEach((resolve) => resolve({ error: { message: 'Connection closed' } }));
        this.pending.clear();
        finish();
      };
      this.ws.onerror = () => { this.emit({ type: 'error', message: 'WebSocket error' }); finish(); };

      const balResp = await this.request({ balance: 1, subscribe: 1 });
      if (balResp.error) throw new Error(balResp.error.message);
      currency = balResp.balance.currency;
      this.emit({ type: 'status', status: 'running', balance, currency });

      // One subscription reports every sale, so no request is needed per trade.
      const txnResp = await this.request({ transaction: 1, subscribe: 1 });
      if (txnResp.error) throw new Error(txnResp.error.message);

      this.request({ ticks: symbol, subscribe: 1 }).then((reply) => {
        if (reply.error && this.running) fail(reply.error.message);
      });

      await done;

      if (this.running && (stopReason === 'take_profit' || stopReason === 'stop_loss')) {
        this.emit({ type: 'status', status: 'stopped', reason: stopReason, total_profit: totalProfit });
      }
    } catch (err: any) {
      this.emit({ type: 'error', message: err.message });
    } finally {
      this.running = false;
      this.ws?.close();
      this.emit({ type: 'status', status: 'stopped' });
    }
  }

  stop() {
    this.running = false;
    this.ws?.close();
  }
}

export function CycleBot() {
  const { auth } = useDerivWSContext();
  const { authState, accounts, activeAccount } = auth;

  const [botStatus, setBotStatus] = useState<BotStatus>('idle');
  const [stats, setStats] = useState<BotStats>({ balance: '—', currency: '', pnl: 0, trades: 0, wins: 0 });
  const [log, setLog] = useState<LogEntry[]>([]);
  const [digitHistory, setDigitHistory] = useState<DigitHistoryItem[]>([]);
  const [lastDigit, setLastDigit] = useState<number | null>(null);
  const [lastQuote, setLastQuote] = useState<string>('Waiting for ticks...');
  const [pulseKey, setPulseKey] = useState(0);
  const botRef = useRef<DerivBotClient | null>(null);
  const logIdRef = useRef(0);

  const [selectedAccountId, setSelectedAccountId] = useState<string>('');

  // Stop the bot if the person switches tabs or leaves the page.
  useEffect(() => () => { botRef.current?.stop(); }, []);

  useEffect(() => {
    // The bot authenticates via OAuth + a one-time WebSocket URL, so a pasted
    // API token was never read by anything. Clear any value left behind by the
    // old input so it stops sitting in localStorage where scripts can read it.
    localStorage.removeItem('deriv_api_token');
  }, []);

  const [symbol, setSymbol] = useState('R_100');
  const [mode, setMode] = useState('EVEN_ODD');
  const [barrier, setBarrier] = useState(5);
  const [stake, setStake] = useState(0.5);
  const [takeProfit, setTakeProfit] = useState(1.0);
  const [stopLoss, setStopLoss] = useState(4.0);

  useEffect(() => {
    if (activeAccount && !selectedAccountId) {
      setSelectedAccountId(activeAccount.account_id);
    }
  }, [activeAccount, selectedAccountId]);

  const addLog = useCallback((text: string, type: LogEntry['type'] = 'info') => {
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
    setLog(prev => [{ id: logIdRef.current++, time, text, type }, ...prev].slice(0, 200));
  }, []);

  const handleBotMessage = useCallback((msg: any) => {
    if (msg.type === 'status') {
      setBotStatus(msg.status === 'connecting' ? 'connecting' : msg.status === 'running' ? 'running' : msg.status === 'stopped' ? 'stopped' : 'idle');
      if (msg.balance !== undefined) {
        setStats(prev => ({ ...prev, balance: parseFloat(msg.balance).toFixed(2), currency: msg.currency ?? prev.currency }));
      }
      if (msg.reason) {
        const reasons: Record<string, string> = { take_profit: '✅ Take Profit Hit', stop_loss: '⛔ Stop Loss Hit' };
        addLog(reasons[msg.reason] ?? 'Bot stopped', msg.reason === 'take_profit' ? 'win' : 'loss');
      }
    } else if (msg.type === 'tick') {
      setLastDigit(msg.last_digit);
      setLastQuote(String(msg.quote));
      setPulseKey(k => k + 1);
      setDigitHistory(prev => [{ digit: msg.last_digit, isEven: msg.last_digit % 2 === 0 }, ...prev].slice(0, 20));
    } else if (msg.type === 'trade') {
      addLog(`PLACED ${msg.trade_type} | Stake: $${msg.stake}`, 'info');
    } else if (msg.type === 'result') {
      const pnl = msg.total_profit;
      setStats(prev => ({
        ...prev,
        balance: parseFloat(msg.balance).toFixed(2),
        pnl,
        trades: msg.trade_count,
        wins: msg.wins,
      }));
      const profitStr = (msg.profit >= 0 ? '+' : '') + msg.profit.toFixed(2);
      addLog(`${msg.won ? '✅ WIN' : '❌ LOSS'} | P&L: $${profitStr} | Total: $${pnl.toFixed(2)}`, msg.won ? 'win' : 'loss');
    } else if (msg.type === 'error') {
      addLog(`ERROR: ${msg.message}`, 'error');
    }
  }, [addLog]);

  const getApiToken = useCallback(async () => {
    const account = accounts.find(a => a.account_id === selectedAccountId) ?? activeAccount;
    if (!account) return null;
    try {
      const wsUrl = await getWebSocketOTP(account.account_id, getAuthInfo()!, process.env.NEXT_PUBLIC_DERIV_APP_ID ?? '');
      return wsUrl;
    } catch {
      return null;
    }
  }, [accounts, activeAccount, selectedAccountId]);

  const startBot = useCallback(async () => {
    const token = await getApiToken();
    if (!token) {
      addLog('Please log in before starting the bot.', 'error');
      return;
    }

    const account = accounts.find(a => a.account_id === selectedAccountId) ?? activeAccount;
    const isLive = account?.account_type === 'real';

    if (isLive) {
      const confirmed = window.confirm('⚠️ LIVE MODE\n\nYou are about to trade with REAL MONEY.\n\nAre you sure you want to continue?');
      if (!confirmed) return;
    }

    const bot = new DerivBotClient(handleBotMessage);
    botRef.current = bot;
    setStats({ balance: '—', currency: '', pnl: 0, trades: 0, wins: 0 });
    setLog([]);
    setDigitHistory([]);
    setLastDigit(null);
    addLog('Starting bot...', 'info');

    bot.start({ wsUrl: token, symbol, mode, barrier, stake, take_profit: takeProfit, stop_loss: stopLoss });
  }, [getApiToken, accounts, activeAccount, selectedAccountId, handleBotMessage, symbol, mode, barrier, stake, takeProfit, stopLoss, addLog]);

  const stopBot = useCallback(() => {
    botRef.current?.stop();
    addLog('Stop requested...', 'info');
  }, [addLog]);

  if (authState !== 'authenticated') {
    return (
      <p className="py-10 text-center text-sm font-mono text-muted-foreground">Please log in to use this bot.</p>
    );
  }

  const selectedAccount = accounts.find(a => a.account_id === selectedAccountId) ?? activeAccount;
  const isLive = selectedAccount?.account_type === 'real';
  const winRate = stats.trades > 0 ? Math.round((stats.wins / stats.trades) * 100) : null;
  const isRunning = botStatus === 'running' || botStatus === 'connecting';

  const statusConfig = {
    idle:       { label: 'IDLE',       color: 'text-muted-foreground border-muted-foreground' },
    connecting: { label: 'CONNECTING', color: 'text-yellow-400 border-yellow-400' },
    running:    { label: 'RUNNING',    color: 'text-emerald-400 border-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.3)]' },
    stopped:    { label: 'STOPPED',    color: 'text-red-400 border-red-400' },
  }[botStatus];

  return (
    <>
      <div>

        {/* Status row */}
        <div className="flex items-center justify-end mb-3">
          <div className="flex items-center gap-2">
            <span className={`text-[10px] sm:text-xs font-mono tracking-widest px-2 py-1 rounded border ${isLive ? 'text-red-400 border-red-400 bg-red-400/10' : 'text-cyan-400 border-cyan-400 bg-cyan-400/10'}`}>
              {isLive ? 'LIVE ⚠' : 'DEMO'}
            </span>
            <span className={`text-[10px] sm:text-xs font-mono tracking-widest px-2 py-1 rounded border transition-all ${statusConfig.color}`}>
              {statusConfig.label}
            </span>
          </div>
        </div>

        {/* Stats bar — 3 cols on mobile, 5 on desktop */}
        <div className="grid grid-cols-3 sm:grid-cols-5 gap-px rounded-lg overflow-hidden border border-border bg-border mb-3">
          {[
            { label: 'Balance', value: stats.balance ? `${stats.balance} ${stats.currency}`.trim() : '—' },
            { label: 'P&L', value: stats.trades > 0 ? (stats.pnl >= 0 ? '+' : '') + stats.pnl.toFixed(2) : '—', color: stats.trades > 0 ? (stats.pnl > 0 ? 'text-emerald-400' : stats.pnl < 0 ? 'text-red-400' : '') : '' },
            { label: 'Trades', value: String(stats.trades) },
            { label: 'Wins', value: String(stats.wins) },
            { label: 'Win %', value: winRate !== null ? `${winRate}%` : '—' },
          ].map((stat, i) => (
            <div key={stat.label} className={`bg-card px-2 py-3 text-center ${i >= 3 ? 'hidden sm:block' : ''}`}>
              <p className="text-[9px] sm:text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">{stat.label}</p>
              <p className={`text-sm sm:text-xl font-mono text-cyan-400 ${stat.color ?? ''}`}>{stat.value}</p>
            </div>
          ))}
        </div>

        {/* Main grid — stacked on mobile, side by side on desktop */}
        <div className="grid grid-cols-1 lg:grid-cols-[300px_1fr] gap-3">

          {/* LEFT: Config Panel */}
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">

            {/* Account selector */}
            <div>
              <p className="text-xs font-mono tracking-widest text-cyan-500 uppercase mb-2 pb-2 border-b border-border">Account</p>
              <div className="flex gap-1">
                {accounts.map(acc => (
                  <button
                    key={acc.account_id}
                    onClick={() => setSelectedAccountId(acc.account_id)}
                    disabled={isRunning}
                    className={`flex-1 py-2 text-xs font-mono tracking-widest uppercase rounded border transition-all disabled:opacity-50 ${
                      selectedAccountId === acc.account_id
                        ? acc.account_type === 'real'
                          ? 'bg-red-400/10 border-red-400 text-red-400'
                          : 'bg-cyan-400/10 border-cyan-400 text-cyan-400'
                        : 'border-border text-muted-foreground hover:border-muted-foreground'
                    }`}
                  >
                    {acc.account_type === 'real' ? '◈ REAL' : '⬡ DEMO'}
                  </button>
                ))}
              </div>
              {isLive && (
                <div className="mt-2 p-2 rounded border border-red-400/40 bg-red-400/5 text-red-400 text-xs font-mono leading-relaxed">
                  ⚠ REAL MONEY MODE — Trades use your real balance.
                </div>
              )}
              {selectedAccount && (
                <p className="mt-1 text-xs text-muted-foreground font-mono truncate">
                  {selectedAccount.account_id} · {parseFloat(selectedAccount.balance).toFixed(2)} {selectedAccount.currency}
                </p>
              )}
            </div>

            {/* Trade Settings — 2 col grid on mobile */}
            <div>
              <p className="text-xs font-mono tracking-widest text-cyan-500 uppercase mb-2 pb-2 border-b border-border">Trade Settings</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2">
                <div>
                  <label className="block text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">Symbol</label>
                  <select
                    value={symbol}
                    onChange={e => setSymbol(e.target.value)}
                    disabled={isRunning}
                    className="w-full bg-background border border-border rounded px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                  >
                    {SYMBOLS.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">Mode</label>
                  <select
                    value={mode}
                    onChange={e => setMode(e.target.value)}
                    disabled={isRunning}
                    className="w-full bg-background border border-border rounded px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                  >
                    <option value="EVEN_ODD">Even / Odd</option>
                    <option value="OVER_UNDER">Over / Under</option>
                  </select>
                </div>
                {mode === 'OVER_UNDER' && (
                  <div>
                    <label className="block text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">Barrier (0–9)</label>
                    <input
                      type="number" min={0} max={9} value={barrier}
                      onChange={e => setBarrier(parseInt(e.target.value))}
                      disabled={isRunning}
                      className="w-full bg-background border border-border rounded px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">Stake (USD)</label>
                  <input
                    type="number" min={0.35} step={0.01} value={stake}
                    onChange={e => setStake(parseFloat(e.target.value))}
                    disabled={isRunning}
                    className="w-full bg-background border border-border rounded px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                  />
                </div>
              </div>
            </div>

            {/* Risk Management — 2 col on mobile */}
            <div>
              <p className="text-xs font-mono tracking-widest text-cyan-500 uppercase mb-2 pb-2 border-b border-border">Risk Management</p>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">Take Profit</label>
                  <input
                    type="number" min={0.01} step={0.01} value={takeProfit}
                    onChange={e => setTakeProfit(parseFloat(e.target.value))}
                    disabled={isRunning}
                    className="w-full bg-background border border-border rounded px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="block text-xs font-mono tracking-widest text-muted-foreground uppercase mb-1">Stop Loss</label>
                  <input
                    type="number" min={0.01} step={0.01} value={stopLoss}
                    onChange={e => setStopLoss(parseFloat(e.target.value))}
                    disabled={isRunning}
                    className="w-full bg-background border border-border rounded px-3 py-2 text-sm font-mono text-foreground focus:outline-none focus:border-cyan-500 disabled:opacity-50"
                  />
                </div>
              </div>
            </div>

            <div className="h-[60px]" />

            <div className="text-xs font-mono text-muted-foreground leading-relaxed pt-3 border-t border-border">
              Martingale: 2.1× once after a loss · Type switches on loss · Resets on win
            </div>
          </div>

          {/* RIGHT: Tick + Log */}
          <div className="flex flex-col gap-3">

            {/* Tick + Log — stacked on mobile, side by side on sm+ */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 flex-1">

              {/* Live Tick */}
              <div className="rounded-lg border border-border bg-card p-4 flex flex-col min-h-[220px] sm:min-h-[300px]">
                <p className="text-xs font-mono tracking-widest text-cyan-500 uppercase mb-2 pb-2 border-b border-border">Live Tick</p>
                <div className="flex-1 flex flex-col items-center justify-center gap-2">
                  <div
                    key={pulseKey}
                    className={`text-6xl sm:text-8xl font-mono leading-none transition-all animate-[pulse_0.15s_ease] ${
                      lastDigit === null ? 'text-muted-foreground' :
                      lastDigit % 2 === 0
                        ? 'text-emerald-400 drop-shadow-[0_0_30px_rgba(52,211,153,0.5)]'
                        : 'text-yellow-400 drop-shadow-[0_0_30px_rgba(250,204,21,0.5)]'
                    }`}
                  >
                    {lastDigit ?? '—'}
                  </div>
                  <p className="text-xs sm:text-sm font-mono text-muted-foreground tracking-widest">{lastQuote}</p>
                </div>
                <div className="flex flex-wrap gap-1 mt-2">
                  {digitHistory.map((d, i) => (
                    <div
                      key={i}
                      className={`w-6 h-6 sm:w-7 sm:h-7 flex items-center justify-center text-[10px] sm:text-xs font-mono border rounded transition-all ${
                        i === 0
                          ? 'border-cyan-400 text-cyan-400'
                          : d.isEven
                          ? 'border-emerald-400/50 text-emerald-400'
                          : 'border-yellow-400/50 text-yellow-400'
                      }`}
                    >
                      {d.digit}
                    </div>
                  ))}
                </div>
              </div>

              {/* Trade Log */}
              <div className="rounded-lg border border-border bg-card p-4 flex flex-col min-h-[220px] sm:min-h-[300px]">
                <p className="text-xs font-mono tracking-widest text-cyan-500 uppercase mb-2 pb-2 border-b border-border">Trade Log</p>
                <div className="flex-1 overflow-y-auto flex flex-col gap-1 scrollbar-thin">
                  {log.length === 0 && (
                    <p className="text-xs font-mono text-muted-foreground">No activity yet...</p>
                  )}
                  {log.map(entry => (
                    <div
                      key={entry.id}
                      className={`text-xs font-mono py-1 px-2 border-l-2 leading-relaxed ${
                        entry.type === 'win'   ? 'border-emerald-400 text-foreground' :
                        entry.type === 'loss'  ? 'border-red-400 text-foreground' :
                        entry.type === 'error' ? 'border-red-400 text-red-400' :
                                                 'border-cyan-500/40 text-muted-foreground'
                      }`}
                    >
                      [{entry.time}] {entry.text}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Fixed bottom buttons */}
      <div className="fixed bottom-0 left-0 right-0 bg-background/95 backdrop-blur-sm border-t border-border z-40">
        <div className="max-w-7xl mx-auto px-3 py-2 flex items-center gap-2">
          <button
            onClick={startBot}
            disabled={isRunning}
            className="flex-1 py-3 text-sm font-mono tracking-widest uppercase rounded border border-emerald-500 text-emerald-400 hover:bg-emerald-400/10 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            ▶ START
          </button>
          <button
            onClick={stopBot}
            disabled={!isRunning}
            className="flex-1 py-3 text-sm font-mono tracking-widest uppercase rounded border border-red-500 text-red-400 hover:bg-red-400/10 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            ■ STOP
          </button>
        </div>
      </div>
    </>
  );
}
