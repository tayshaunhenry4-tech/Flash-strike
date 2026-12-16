import { EventEmitter } from 'node:events';
import MetaApi from 'metaapi.cloud-sdk';
import type { Config } from '../config';
import type { AccountInfo, BrokerPosition, Deal, SymbolSpec, TradingApi } from '../trading/engine';
import type { Logger } from '../logger';
import {
  FatalBrokerError,
  TF_MS,
  type BrokerEvent,
  type BrokerState,
  type BrokerStatus,
  type Candle,
  type Quote,
  type Timeframe,
} from './types';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Owns the MetaApi connection.
 *
 * Layer 1: the MetaApi SDK reconnects its own websocket.
 * Layer 2 (this class): a supervisor that watches sync/broker/quote health and,
 * if the connection stays unhealthy past a grace period (or a connect attempt
 * fails), tears everything down and rebuilds it with exponential backoff.
 */
export class BrokerManager extends EventEmitter implements TradingApi {
  private api: any = null;
  private account: any = null;
  private connection: any = null;

  private state: BrokerState = 'idle';
  private stopped = false;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  private reconnects = 0;
  private lastError: string | null = null;
  private readySince: number | null = null;
  private accountType: string | null = null;
  private server: string | null = null;

  private readonly monitorIntervalMs: number;
  private readonly backoffBaseMs: number;
  private readonly apiFactory: (cfg: Config) => any;

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
    opts: { apiFactory?: (cfg: Config) => any; monitorIntervalMs?: number; backoffBaseMs?: number } = {},
  ) {
    super();
    this.monitorIntervalMs = opts.monitorIntervalMs ?? 5_000;
    this.backoffBaseMs = opts.backoffBaseMs ?? 2_000;
    this.apiFactory =
      opts.apiFactory ??
      ((c) => new MetaApi(c.METAAPI_TOKEN, c.METAAPI_DOMAIN ? { domain: c.METAAPI_DOMAIN } : undefined));
  }

  // ---------- lifecycle ----------

  start(): void {
    if (this.loop) return;
    this.stopped = false;
    this.loop = this.supervise();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    this.setState('stopped');
    await this.teardown();
    await this.loop?.catch(() => undefined);
    this.loop = null;
  }

  /** Resolves when state is 'ready'; rejects on fatal error or timeout. */
  waitReady(timeoutMs = 180_000): Promise<void> {
    if (this.state === 'ready') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.off('state', onState);
        reject(new Error(`broker not ready after ${timeoutMs}ms (state=${this.state}, lastError=${this.lastError})`));
      }, timeoutMs);
      const onState = (s: BrokerState) => {
        if (s === 'ready') {
          clearTimeout(t);
          this.off('state', onState);
          resolve();
        } else if (s === 'error') {
          clearTimeout(t);
          this.off('state', onState);
          reject(new Error(this.lastError ?? 'broker entered error state'));
        }
      };
      this.on('state', onState);
    });
  }

  // ---------- public data access ----------

  isReady(): boolean {
    return this.state === 'ready';
  }

  getSymbols(): string[] {
    const specs: Array<{ symbol: string }> = this.connection?.terminalState?.specifications ?? [];
    return specs.map((s) => s.symbol).sort();
  }

  getSymbolSpec(symbol: string): Record<string, unknown> | null {
    const specs: Array<Record<string, any>> = this.connection?.terminalState?.specifications ?? [];
    return specs.find((s) => s.symbol === symbol) ?? null;
  }

  getAccountSummary(): Record<string, unknown> | null {
    const i = this.connection?.terminalState?.accountInformation;
    if (!i) return null;
    return {
      platform: i.platform,
      broker: i.broker,
      server: i.server,
      type: i.type,
      currency: i.currency,
      leverage: i.leverage,
      balance: i.balance,
      equity: i.equity,
      tradeAllowed: i.tradeAllowed,
    };
  }

  getQuote(symbol: string): Quote | null {
    const p = this.connection?.terminalState?.price(symbol);
    if (!p) return null;
    const t = new Date(p.time).getTime();
    return {
      symbol: p.symbol,
      bid: p.bid,
      ask: p.ask,
      spread: Number((p.ask - p.bid).toFixed(10)),
      time: new Date(t).toISOString(),
      ageMs: Date.now() - t,
    };
  }

  /** Candles going BACKWARDS from `startTime` (default: now). Max 1000 per call. */
  async getCandles(symbol: string, timeframe: Timeframe, limit = 500, startTime?: Date): Promise<Candle[]> {
    if (!this.account || !this.isReady()) throw new Error(`broker not ready (state=${this.state})`);
    const raw: any[] = await this.account.getHistoricalCandles(symbol, timeframe, startTime, Math.min(limit, 1000));
    const now = Date.now();
    const out: Candle[] = raw.map((c) => {
      const t = new Date(c.time).getTime();
      return {
        symbol,
        timeframe,
        time: new Date(t).toISOString(),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        tickVolume: c.tickVolume ?? 0,
        spread: c.spread ?? 0,
        volume: c.volume ?? 0,
        closed: t + TF_MS[timeframe] <= now,
      };
    });
    out.sort((a, b) => a.time.localeCompare(b.time));
    return out;
  }

  // ---------- trading interface (used by the demo trading engine) ----------

  ready(): boolean {
    return this.isReady();
  }

  accountInfo(): AccountInfo | null {
    const i = this.connection?.terminalState?.accountInformation;
    if (!i) return null;
    return { balance: i.balance, equity: i.equity, margin: i.margin ?? 0, freeMargin: i.freeMargin ?? i.equity - (i.margin ?? 0), type: i.type ?? null };
  }

  positions(): BrokerPosition[] {
    const list: any[] = this.connection?.terminalState?.positions ?? [];
    return list.map((p) => ({
      id: String(p.id),
      symbol: p.symbol,
      side: p.type === 'POSITION_TYPE_SELL' ? 'sell' : 'buy',
      volume: p.volume,
      openPrice: p.openPrice,
      sl: p.stopLoss ?? null,
      tp: p.takeProfit ?? null,
      clientId: p.clientId ?? null,
      profit: p.profit ?? 0,
      time: new Date(p.time).getTime(),
    }));
  }

  spec(symbol: string): SymbolSpec | null {
    const s = this.getSymbolSpec(symbol) as any;
    if (!s) return null;
    return { tickSize: s.tickSize, minVolume: s.minVolume, maxVolume: s.maxVolume, volumeStep: s.volumeStep, contractSize: s.contractSize };
  }

  quote(symbol: string): { bid: number; ask: number; time: number } | null {
    const p = this.connection?.terminalState?.price(symbol);
    return p ? { bid: p.bid, ask: p.ask, time: new Date(p.time).getTime() } : null;
  }

  candles(symbol: string, tf: Timeframe, limit: number): Promise<Candle[]> {
    return this.getCandles(symbol, tf, limit);
  }

  async marginPerLot(symbol: string, side: 'buy' | 'sell', price: number): Promise<number> {
    const r = await this.connection.calculateMargin({ symbol, type: side === 'buy' ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL', volume: 1, openPrice: price });
    return Number(r?.margin ?? 0);
  }

  async placeMarket(o: { symbol: string; side: 'buy' | 'sell'; volume: number; sl: number; tp: number; clientId: string; comment: string }): Promise<{ positionId: string | null }> {
    if (!this.connection || !this.isReady()) throw new Error('broker not ready');
    const opts = { comment: o.comment, clientId: o.clientId };
    const res = o.side === 'buy'
      ? await this.connection.createMarketBuyOrder(o.symbol, o.volume, o.sl, o.tp, opts)
      : await this.connection.createMarketSellOrder(o.symbol, o.volume, o.sl, o.tp, opts);
    return { positionId: res?.positionId ? String(res.positionId) : null };
  }

  async modifyStop(positionId: string, sl: number, tp: number | null): Promise<void> {
    await this.connection.modifyPosition(positionId, sl, tp ?? undefined);
  }

  async closeById(positionId: string): Promise<void> {
    await this.connection.closePosition(positionId, {});
  }

  dealsFor(positionId: string): Deal[] {
    const deals: any[] = this.connection?.historyStorage?.getDealsByPosition(positionId) ?? [];
    return deals.map((d) => ({
      positionId: String(d.positionId),
      entryType: d.entryType,
      price: d.price,
      profit: d.profit ?? 0,
      commission: d.commission ?? 0,
      swap: d.swap ?? 0,
      time: new Date(d.time).getTime(),
    }));
  }

  status(): BrokerStatus {
    const ts = this.connection?.terminalState;
    const freshest = this.freshestQuoteTime();
    return {
      state: this.state,
      synchronized: Boolean(this.connection?.synchronized),
      connectedToTerminal: Boolean(ts?.connected),
      connectedToBroker: Boolean(ts?.connectedToBroker),
      accountType: this.accountType ?? ts?.accountInformation?.type ?? null,
      server: this.server ?? ts?.accountInformation?.server ?? null,
      hasAccountInfo: Boolean(ts?.accountInformation),
      specCount: ts?.specifications?.length ?? 0,
      symbols: this.cfg.SYMBOLS,
      lastQuoteAt: freshest ? new Date(freshest).toISOString() : null,
      quoteAgeMs: freshest ? Date.now() - freshest : null,
      readySince: this.readySince ? new Date(this.readySince).toISOString() : null,
      reconnects: this.reconnects,
      lastError: this.lastError,
    };
  }

  // ---------- supervisor ----------

  private setState(s: BrokerState) {
    if (this.state === s) return;
    this.log.info({ from: this.state, to: s }, 'broker state');
    this.state = s;
    this.emit('state', s);
  }

  private event(kind: string, detail: Record<string, unknown> = {}) {
    const ev: BrokerEvent = { kind, detail };
    this.emit('event', ev);
  }

  private async supervise(): Promise<void> {
    let attempt = 0;
    while (!this.stopped) {
      try {
        await this.connectOnce();
        attempt = 0;
        this.event('ready', { server: this.server, accountType: this.accountType });
        const reason = await this.monitor();
        if (this.stopped) break;
        this.lastError = reason;
        this.log.warn({ reason }, 'connection unhealthy, rebuilding');
        this.event('unhealthy', { reason });
      } catch (err) {
        if (this.stopped) break;
        this.lastError = errMsg(err);
        if (err instanceof FatalBrokerError) {
          this.log.error({ err: this.lastError }, 'FATAL broker error, not retrying');
          this.event('fatal', { error: this.lastError });
          await this.teardown();
          this.setState('error');
          return;
        }
        this.log.warn({ err: this.lastError }, 'connect attempt failed');
        this.event('connect_failed', { error: this.lastError });
      }

      await this.teardown();
      if (this.stopped) break;
      attempt += 1;
      this.reconnects += 1;
      const base = Math.min(60_000, this.backoffBaseMs * 2 ** Math.min(attempt - 1, 5));
      const delay = Math.round(base * (0.8 + Math.random() * 0.4));
      this.setState('reconnecting');
      this.event('reconnect_scheduled', { attempt, delayMs: delay });
      this.log.info({ attempt, delayMs: delay }, 'reconnecting');
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, delay);
      });
      this.wake = null;
    }
  }

  private async connectOnce(): Promise<void> {
    this.setState('connecting');
    this.readySince = null;

    this.api ??= this.apiFactory(this.cfg);
    const account = await this.api.metatraderAccountApi.getAccount(this.cfg.METAAPI_ACCOUNT_ID);

    if (account.state !== 'DEPLOYED') {
      this.log.info({ state: account.state }, 'deploying MetaApi account');
      await account.deploy();
      await account.waitDeployed(this.cfg.SYNC_TIMEOUT_S);
    }
    await account.waitConnected(this.cfg.SYNC_TIMEOUT_S);
    this.account = account;

    // Skip old trade history: downloading it can take very long (or never finish) and the bot does not use it.
    const historyDays = this.cfg.HISTORY_DAYS ?? 2;
    const connection = account.getStreamingConnection(undefined, new Date(Date.now() - historyDays * 86_400_000));
    this.connection = connection;
    await connection.connect();

    this.setState('synchronizing');
    try {
      await connection.waitSynchronized({ timeoutInSeconds: this.cfg.SYNC_TIMEOUT_S });
    } catch (err) {
      // Full sync (incl. trade history) did not finish. If the live data we need has arrived, carry on.
      const missing = this.missingCoreState(connection);
      if (missing.length > 0) {
        throw new Error(`${errMsg(err)} | core state still missing: ${missing.join(', ')}`);
      }
      this.log.warn({ err: errMsg(err) }, 'history sync did not finish; continuing with live account data');
      this.event('history_sync_skipped', { error: errMsg(err) });
    }

    const info = connection.terminalState.accountInformation;
    this.accountType = info?.type ?? null;
    this.server = info?.server ?? null;

    if (this.cfg.REQUIRE_DEMO && this.accountType !== 'ACCOUNT_TRADE_MODE_DEMO') {
      throw new FatalBrokerError(
        `REQUIRE_DEMO is on but this account reports type=${this.accountType}. Refusing to run. Use a DEMO account.`,
      );
    }

    const available = new Set(this.getSymbols());
    const missing = this.cfg.SYMBOLS.filter((s) => !available.has(s));
    if (missing.length) {
      const hint = [...available].filter((s) => /volat|v\d|boom|crash/i.test(s)).slice(0, 15);
      throw new FatalBrokerError(
        `Symbol(s) not found on broker: ${missing.join(', ')}. Similar available: ${hint.join(' | ') || '(none)'}. Run "npm run symbols".`,
      );
    }

    for (const symbol of this.cfg.SYMBOLS) {
      await connection.subscribeToMarketData(symbol, [{ type: 'quotes' }]);
    }
    await this.waitForQuotes(30_000);

    this.readySince = Date.now();
    this.lastError = null;
    this.setState('ready');
  }

  /** What the bot actually needs from the terminal. Empty list = ready. */
  private missingCoreState(connection: any): string[] {
    const ts = connection?.terminalState;
    const missing: string[] = [];
    if (!ts?.connected) missing.push('terminal connection');
    if (!ts?.connectedToBroker) missing.push('broker connection');
    if (!ts?.accountInformation) missing.push('account information');
    if (!ts?.specifications || ts.specifications.length === 0) missing.push('symbol specifications');
    return missing;
  }

  private async waitForQuotes(timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until && !this.stopped) {
      if (this.cfg.SYMBOLS.every((s) => this.getQuote(s))) return;
      await sleep(500);
    }
    if (!this.stopped) throw new Error(`no quotes received within ${timeoutMs}ms for: ${this.cfg.SYMBOLS.join(', ')}`);
  }

  private freshestQuoteTime(): number | null {
    let best: number | null = null;
    for (const s of this.cfg.SYMBOLS) {
      const p = this.connection?.terminalState?.price(s);
      if (!p) continue;
      const t = new Date(p.time).getTime();
      if (best === null || t > best) best = t;
    }
    return best;
  }

  /** Returns a reason string once the connection has been unhealthy longer than the grace period. */
  private async monitor(): Promise<string> {
    let unhealthySince: number | null = null;
    while (!this.stopped) {
      await sleep(this.monitorIntervalMs);
      if (this.stopped) break;
      const ts = this.connection?.terminalState;
      const problems: string[] = [];
      if (!this.connection?.synchronized) problems.push('not synchronized');
      if (!ts?.connected) problems.push('terminal disconnected');
      if (!ts?.connectedToBroker) problems.push('terminal not connected to broker');
      if (this.cfg.QUOTE_STALE_MS > 0) {
        const t = this.freshestQuoteTime();
        if (t === null || Date.now() - t > this.cfg.QUOTE_STALE_MS) problems.push('quotes stale');
      }

      if (problems.length === 0) {
        if (unhealthySince !== null) this.log.info('connection healthy again');
        unhealthySince = null;
        if (this.state !== 'ready') this.setState('ready');
        continue;
      }
      unhealthySince ??= Date.now();
      this.log.warn({ problems }, 'connection degraded');
      if (this.state === 'ready') this.setState('synchronizing');
      if (Date.now() - unhealthySince >= this.cfg.UNHEALTHY_GRACE_MS) return problems.join(', ');
    }
    return 'stopped';
  }

  private async teardown(): Promise<void> {
    const c = this.connection;
    this.connection = null;
    this.account = null;
    this.readySince = null;
    if (c) {
      try {
        await Promise.race([c.close(), sleep(10_000)]);
      } catch (e) {
        this.log.debug({ err: errMsg(e) }, 'error while closing connection');
      }
    }
  }
}
