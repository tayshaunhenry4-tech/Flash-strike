import { TF_MS, type Candle, type Timeframe } from '../broker/types';
import type { Logger } from '../logger';
import { toBars } from '../market/history';
import { evaluate as realEvaluate, planOrder as realPlanOrder } from '../strategy/evaluate';
import { buildTf, lastClosedIndex } from '../strategy/indicators';
import { breakEvenStop, calcLots, checkDailyDrawdown, newDay, onTradeClosed, rollDay, utcDayKey, type DayTracker } from '../strategy/risk';
import { type Ctx, type Plan, type Side, type Signal, type TfData, type TradeState, type NoTrade } from '../strategy/types';

// ---------------------------------------------------------------- what the engine needs from the broker
export interface AccountInfo {
  balance: number;
  equity: number;
  margin: number;
  freeMargin: number;
  type: string | null;
}
export interface BrokerPosition {
  id: string;
  symbol: string;
  side: Side;
  volume: number;
  openPrice: number;
  sl: number | null;
  tp: number | null;
  clientId: string | null;
  profit: number;
  time: number;
}
export interface SymbolSpec {
  tickSize: number;
  minVolume: number;
  maxVolume: number;
  volumeStep: number;
  contractSize: number;
}
export interface Deal {
  positionId: string;
  entryType: string;
  price: number;
  profit: number;
  commission: number;
  swap: number;
  time: number;
}
export interface TradingApi {
  ready(): boolean;
  accountInfo(): AccountInfo | null;
  positions(): BrokerPosition[];
  spec(symbol: string): SymbolSpec | null;
  quote(symbol: string): { bid: number; ask: number; time: number } | null;
  candles(symbol: string, tf: Timeframe, limit: number): Promise<Candle[]>;
  marginPerLot(symbol: string, side: Side, price: number): Promise<number>;
  placeMarket(o: { symbol: string; side: Side; volume: number; sl: number; tp: number; clientId: string; comment: string }): Promise<{ positionId: string | null }>;
  modifyStop(positionId: string, sl: number, tp: number | null): Promise<void>;
  closeById(positionId: string): Promise<void>;
  dealsFor(positionId: string): Deal[];
}

// ---------------------------------------------------------------- what the engine needs to remember
export interface TradeRow {
  clientId: string;
  positionId: string | null;
  symbol: string;
  side: Side;
  setup: string;
  status: 'pending' | 'open';
  createdAt: number;
  openedAt: number | null;
  volume: number;
  entry: number | null;
  sl0: number;
  sl: number | null;
  tp: number;
  initialRisk: number | null;
  riskMoney: number;
  level: number;
}
export interface NewTrade {
  clientId: string;
  symbol: string;
  side: Side;
  setup: string;
  level: number;
  volume: number;
  sl0: number;
  tp: number;
  riskMoney: number;
}
export interface TradeStore {
  /** false if this clientId already exists (duplicate protection) */
  insertPending(t: NewTrade): Promise<boolean>;
  markOpen(clientId: string, p: { positionId: string; entry: number; sl: number; initialRisk: number; openedAt: number }): Promise<void>;
  markFailed(clientId: string, note: string): Promise<void>;
  updateSl(positionId: string, sl: number): Promise<void>;
  closeTrade(positionId: string, c: { closedAt: number; exit: number; r: number; pnl: number; reason: string; note?: string }): Promise<void>;
  loadActive(): Promise<TradeRow[]>;
  loadDay(dayKey: string): Promise<DayTracker | null>;
  saveDay(t: DayTracker): Promise<void>;
  logDecision(d: { symbol: string; kind: string; code: string; text: string; details?: Record<string, unknown> }): Promise<void>;
  recentTrades(n: number): Promise<Array<Record<string, unknown>>>;
}

interface Tracked {
  positionId: string;
  clientId: string;
  symbol: string;
  side: Side;
  setup: string;
  level: number;
  entry: number;
  sl0: number;
  sl: number;
  tp: number;
  initialRisk: number;
  riskMoney: number;
  volume: number;
  openedAt: number;
  registeredAt: number;
  closeDetectedAt: number | null;
  killReason: string | null;
}
interface PendingOrder {
  row: NewTrade;
  since: number;
  setupTime: number;
}
interface BarCache {
  m1?: TfData;
  m5?: TfData;
  m15?: TfData;
}
interface LastDecision {
  at: number;
  kind: string;
  code: string;
  text: string;
}

export interface EngineOpts {
  symbols: string[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  settleMs?: number;
  manageEveryMs?: number;
  evaluate?: typeof realEvaluate;
  planOrder?: typeof realPlanOrder;
}

const MIN = 60_000;
const decimalsOf = (tick: number) => Math.max(0, Math.ceil(-Math.log10(tick) - 1e-9));
const roundTick = (x: number, tick: number) => Number((Math.round(x / tick) * tick).toFixed(decimalsOf(tick) + 1));
const slug = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').slice(-12);

/**
 * Demo trading engine. Runs the SAME evaluate/planOrder as the backtester, once per new closed M1 bar.
 * Safety defaults: starts DISABLED after every restart, refuses non-demo accounts, never widens a stop.
 */
export class TradingEngine {
  private enabled = false;
  private blocked: string | null = null;
  private resynced = false;
  private readySince: number | null = null;
  private day: DayTracker | null = null;
  private tracked = new Map<string, Tracked>();
  private pending = new Map<string, PendingOrder>();
  private lastEntryAt: number | null = null;
  private lastEntryM5Bar: Record<string, number> = {};
  private recentLevels: Array<{ symbol: string; side: Side; level: number; at: number }> = [];
  private lastEvalMinute: Record<string, number> = {};
  private cache: Record<string, BarCache> = {};
  private lastDecision: Record<string, LastDecision> = {};
  private lastLoggedCode: Record<string, string> = {};
  private lastManageAt = 0;
  private busy = false;
  private riskMismatches = 0;
  private lastError: string | null = null;

  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly settleMs: number;
  private readonly manageEveryMs: number;
  private readonly evalFn: typeof realEvaluate;
  private readonly planFn: typeof realPlanOrder;

  constructor(
    private readonly api: TradingApi,
    private readonly store: TradeStore,
    private readonly log: Logger,
    private readonly opts: EngineOpts,
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.settleMs = opts.settleMs ?? 15_000;
    this.manageEveryMs = opts.manageEveryMs ?? 2_000;
    this.evalFn = opts.evaluate ?? realEvaluate;
    this.planFn = opts.planOrder ?? realPlanOrder;
  }

  // ------------------------------------------------------------ controls
  enable(): { ok: boolean; reason?: string } {
    if (this.blocked) return { ok: false, reason: this.blocked };
    if (!this.resynced) return { ok: false, reason: 'not synced with the broker yet, try again in a minute' };
    if (this.day?.haltedDailyDD) return { ok: false, reason: 'halted for the day: 2% daily drawdown was hit' };
    if (this.day?.haltedLossStreak) return { ok: false, reason: 'halted for the day: 3 losses in a row' };
    this.enabled = true;
    this.log.warn('trading ENABLED (demo)');
    return { ok: true };
  }

  disable(): void {
    this.enabled = false;
    this.log.warn('trading disabled (open positions keep being managed)');
  }

  /** Close everything now and stop opening trades until someone re-enables. */
  async kill(reason = 'manual_kill'): Promise<{ closing: number }> {
    this.enabled = false;
    const n = await this.closeAll(reason);
    this.log.error({ reason, closing: n }, 'KILL SWITCH');
    return { closing: n };
  }

  status() {
    const a = this.api.accountInfo();
    return {
      enabled: this.enabled,
      blocked: this.blocked,
      synced: this.resynced,
      account: a ? { type: a.type, balance: a.balance, equity: a.equity, freeMargin: a.freeMargin } : null,
      day: this.day && {
        date: this.day.dayKey,
        startEquity: this.day.startEquity,
        dailyPnlPct: a ? Number((((a.equity - this.day.startEquity) / this.day.startEquity) * 100).toFixed(3)) : null,
        consecutiveLosses: this.day.consecutiveLosses,
        haltedLossStreak: this.day.haltedLossStreak,
        haltedDailyDD: this.day.haltedDailyDD,
      },
      openPositions: [...this.tracked.values()].map((t) => ({
        symbol: t.symbol, side: t.side, setup: t.setup, volume: t.volume, entry: t.entry, sl: t.sl, tp: t.tp, openedAt: new Date(t.openedAt).toISOString(),
      })),
      pendingOrders: this.pending.size,
      tradeSymbols: this.opts.symbols,
      lastDecision: this.lastDecision,
      riskMismatches: this.riskMismatches,
      lastError: this.lastError,
    };
  }

  // ------------------------------------------------------------ main loop (call every second)
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.run();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log.error({ err: this.lastError }, 'engine tick failed');
    } finally {
      this.busy = false;
    }
  }

  private async run(): Promise<void> {
    const now = this.now();
    if (!this.api.ready()) {
      this.readySince = null;
      this.resynced = false;
      return;
    }
    const acct = this.api.accountInfo();
    if (!acct) return;
    if (acct.type !== 'ACCOUNT_TRADE_MODE_DEMO') {
      this.blocked = `account is not a DEMO account (type=${acct.type}); trading is blocked`;
      this.enabled = false;
      return;
    }
    this.blocked = null;

    if (!this.resynced) {
      this.readySince ??= now;
      if (now - this.readySince < this.settleMs) return;
      await this.resync(now, acct);
    }

    this.day = rollDay(this.day!, now, acct.equity);
    await this.reconcile(now);
    await this.manage(now);

    if (!this.day.haltedDailyDD && checkDailyDrawdown(this.day, acct.equity)) {
      this.log.error({ equity: acct.equity, startEquity: this.day.startEquity }, '2% daily drawdown: closing everything');
      await this.closeAll('daily_drawdown');
    }
    await this.store.saveDay(this.day);

    if (!this.enabled || this.day.haltedDailyDD || this.day.haltedLossStreak) return;
    const minute = Math.floor(now / MIN) * MIN;
    if (now - minute < 2_000) return; // give the broker a moment to publish the closed candle
    for (const symbol of this.opts.symbols) {
      if (this.lastEvalMinute[symbol] === minute) continue;
      this.lastEvalMinute[symbol] = minute;
      await this.decide(symbol, minute, acct, now);
    }
  }

  // ------------------------------------------------------------ restart: re-sync before doing anything
  private async resync(now: number, acct: AccountInfo): Promise<void> {
    this.tracked.clear();
    this.pending.clear();
    this.day = (await this.store.loadDay(utcDayKey(now))) ?? newDay(now, acct.equity);
    const bp = this.api.positions();
    const byId = new Map(bp.map((p) => [p.id, p]));
    const rows = await this.store.loadActive();

    for (const row of rows) {
      if (row.status === 'open' && row.positionId) {
        const t = this.fromRow(row, byId.get(row.positionId) ?? null, now);
        if (byId.has(row.positionId)) this.tracked.set(t.positionId, t);
        else {
          t.closeDetectedAt = now - 60_000; // closed while we were down: settle it from the deal history
          await this.finalize(t, now);
        }
      } else {
        const p = bp.find((x) => x.clientId === row.clientId);
        if (p) {
          const t = this.fromRow({ ...row, positionId: p.id }, p, now);
          await this.store.markOpen(row.clientId, { positionId: p.id, entry: p.openPrice, sl: t.sl, initialRisk: t.initialRisk, openedAt: p.time });
          this.tracked.set(t.positionId, t);
        } else await this.store.markFailed(row.clientId, 'not found at the broker after a restart');
      }
    }
    // positions with our tag that the database does not know about
    for (const p of bp) {
      if (this.tracked.has(p.id) || !p.clientId?.startsWith('fs-')) continue;
      if (p.sl === null) continue; // never adopt a position that has no stop
      const risk = Math.abs(p.openPrice - p.sl);
      const nt: NewTrade = { clientId: p.clientId, symbol: p.symbol, side: p.side, setup: 'adopted', level: p.openPrice, volume: p.volume, sl0: p.sl, tp: p.tp ?? 0, riskMoney: 0 };
      await this.store.insertPending(nt);
      await this.store.markOpen(p.clientId, { positionId: p.id, entry: p.openPrice, sl: p.sl, initialRisk: risk, openedAt: p.time });
      this.tracked.set(p.id, { positionId: p.id, clientId: p.clientId, symbol: p.symbol, side: p.side, setup: 'adopted', level: p.openPrice, entry: p.openPrice, sl0: p.sl, sl: p.sl, tp: p.tp ?? 0, initialRisk: risk, riskMoney: 0, volume: p.volume, openedAt: p.time, registeredAt: now, closeDetectedAt: null, killReason: null });
    }

    const opens = [...this.tracked.values()].map((t) => t.openedAt);
    this.lastEntryAt = opens.length ? Math.max(...opens) : null;
    this.resynced = true;
    this.log.info({ adopted: this.tracked.size }, 'engine synced with broker');
  }

  private fromRow(row: TradeRow, p: BrokerPosition | null, now: number): Tracked {
    const entry = p?.openPrice ?? row.entry ?? 0;
    const sl = p?.sl ?? row.sl ?? row.sl0;
    return {
      positionId: row.positionId ?? p?.id ?? '',
      clientId: row.clientId, symbol: row.symbol, side: row.side, setup: row.setup, level: row.level,
      entry, sl0: row.sl0, sl, tp: p?.tp ?? row.tp,
      initialRisk: row.initialRisk ?? Math.abs(entry - row.sl0),
      riskMoney: row.riskMoney, volume: row.volume,
      openedAt: row.openedAt ?? p?.time ?? now, registeredAt: now, closeDetectedAt: null, killReason: null,
    };
  }

  // ------------------------------------------------------------ closed trades, pending orders
  private async reconcile(now: number): Promise<void> {
    const bp = this.api.positions();
    const byId = new Map(bp.map((p) => [p.id, p]));

    for (const [cid, po] of [...this.pending]) {
      const p = bp.find((x) => x.clientId === cid);
      if (p) {
        this.pending.delete(cid);
        await this.adoptFilled(po.row, p, now);
      } else if (now - po.since > 60_000) {
        this.pending.delete(cid);
        await this.store.markFailed(cid, 'order not seen at the broker within 60s');
        this.record(po.row.symbol, 'error', 'order_unconfirmed', 'Order was never confirmed by the broker');
      }
    }

    for (const t of [...this.tracked.values()]) {
      const p = byId.get(t.positionId);
      if (p) {
        t.closeDetectedAt = null;
        if (p.sl !== null) t.sl = p.sl;
      } else if (now - t.registeredAt > 10_000) {
        t.closeDetectedAt ??= now;
        await this.finalize(t, now);
      }
    }
  }

  private async finalize(t: Tracked, now: number): Promise<void> {
    const deal = this.api
      .dealsFor(t.positionId)
      .filter((d) => d.entryType === 'DEAL_ENTRY_OUT' || d.entryType === 'DEAL_ENTRY_OUT_BY')
      .sort((a, b) => b.time - a.time)[0];
    if (!deal && now - (t.closeDetectedAt ?? now) < 20_000) return; // closing deal can lag a few seconds
    let exit: number;
    let pnl: number;
    let note: string | undefined;
    if (deal) {
      exit = deal.price;
      pnl = deal.profit + deal.commission + deal.swap;
    } else {
      const q = this.api.quote(t.symbol);
      exit = q ? (t.side === 'buy' ? q.bid : q.ask) : t.entry;
      pnl = 0;
      note = 'closing deal not found; exit estimated';
    }
    const r = (t.side === 'buy' ? exit - t.entry : t.entry - exit) / t.initialRisk;
    const near = (a: number) => Math.abs(exit - a) <= 0.15 * t.initialRisk;
    const reason = t.killReason ? 'kill' : near(t.tp) ? 'tp' : t.sl !== t.sl0 && near(t.sl) ? 'be' : 'sl';

    if (deal && t.riskMoney > 0 && Math.abs(r) > 0.5 && Math.abs(pnl - r * t.riskMoney) > 0.35 * t.riskMoney) {
      this.riskMismatches++;
      note = `risk mismatch: broker P&L ${pnl.toFixed(2)} vs expected ${(r * t.riskMoney).toFixed(2)}`;
      this.log.error({ pnl, expected: r * t.riskMoney, symbol: t.symbol }, 'RISK MISMATCH (check contract size)');
      this.record(t.symbol, 'error', 'risk_mismatch', note);
    }

    const closedAt = deal?.time ?? now;
    if (utcDayKey(closedAt) === this.day!.dayKey) onTradeClosed(this.day!, r);
    await this.store.closeTrade(t.positionId, { closedAt, exit, r, pnl, reason, note });
    await this.store.saveDay(this.day!);
    this.tracked.delete(t.positionId);
    this.log.info({ symbol: t.symbol, side: t.side, r: Number(r.toFixed(2)), reason }, 'trade closed');
  }

  private async adoptFilled(row: NewTrade, p: BrokerPosition, now: number): Promise<void> {
    const sl = p.sl ?? row.sl0;
    const initialRisk = Math.abs(p.openPrice - row.sl0);
    await this.store.markOpen(row.clientId, { positionId: p.id, entry: p.openPrice, sl, initialRisk, openedAt: p.time });
    this.tracked.set(p.id, {
      positionId: p.id, clientId: row.clientId, symbol: row.symbol, side: row.side, setup: row.setup, level: row.level,
      entry: p.openPrice, sl0: row.sl0, sl, tp: p.tp ?? row.tp, initialRisk, riskMoney: row.riskMoney, volume: row.volume,
      openedAt: p.time, registeredAt: now, closeDetectedAt: null, killReason: null,
    });
  }

  // ------------------------------------------------------------ break-even management (tighten only)
  private async manage(now: number): Promise<void> {
    if (now - this.lastManageAt < this.manageEveryMs) return;
    this.lastManageAt = now;
    for (const t of this.tracked.values()) {
      if (t.killReason) continue;
      const q = this.api.quote(t.symbol);
      const spec = this.api.spec(t.symbol);
      if (!q || !spec) continue;
      const ns = breakEvenStop({ side: t.side, entry: t.entry, sl: t.sl, initialRisk: t.initialRisk }, { bid: q.bid, ask: q.ask });
      if (ns === null) continue;
      const sl = roundTick(ns, spec.tickSize);
      const tighter = t.side === 'buy' ? sl > t.sl : sl < t.sl;
      const valid = t.side === 'buy' ? sl < q.bid : sl > q.ask; // a stop must sit on the correct side of the market
      if (!tighter || !valid) continue;
      try {
        await this.api.modifyStop(t.positionId, sl, t.tp || null);
        t.sl = sl;
        await this.store.updateSl(t.positionId, sl);
        this.record(t.symbol, 'order', 'break_even', `Stop moved to ${sl}`);
      } catch (err) {
        this.lastError = `modify failed: ${err instanceof Error ? err.message : String(err)}`;
        this.log.error({ err: this.lastError }, 'could not move stop to break-even');
      }
    }
  }

  private async closeAll(reason: string): Promise<number> {
    let n = 0;
    for (const t of this.tracked.values()) {
      t.killReason = reason;
      try {
        await this.api.closeById(t.positionId);
        n++;
      } catch (err) {
        this.lastError = `close failed: ${err instanceof Error ? err.message : String(err)}`;
        this.log.error({ err: this.lastError, positionId: t.positionId }, 'could not close position');
      }
    }
    return n;
  }

  // ------------------------------------------------------------ one decision per new M1 bar
  private async decide(symbol: string, minute: number, acct: AccountInfo, now: number): Promise<void> {
    const spec = this.api.spec(symbol);
    if (!spec) return this.record(symbol, 'error', 'no_spec', 'Symbol specification not available');
    const bars = await this.loadBars(symbol, minute, spec.tickSize);
    if (!bars) return this.record(symbol, 'no_trade', 'data_stale', 'Latest closed candles are not available yet');

    const ctx: Ctx = {
      ...bars,
      i1: bars.m1.bars.length - 1,
      i5: lastClosedIndex(bars.m5, minute),
      i15: lastClosedIndex(bars.m15, minute),
    };
    const state: TradeState = {
      openPositions: [...this.tracked.values()].map((t) => ({ side: t.side })),
      lastEntryAt: this.lastEntryAt,
      lastEntryM5Bar: { buy: this.lastEntryM5Bar[`${symbol}:buy`] ?? null, sell: this.lastEntryM5Bar[`${symbol}:sell`] ?? null },
      recentLevels: this.recentLevels.filter((r) => r.symbol === symbol && minute - r.at < 3_600_000),
      haltedLossStreak: this.day!.haltedLossStreak,
      haltedDailyDD: this.day!.haltedDailyDD,
    };
    const res = this.evalFn(ctx, state);
    if (res.type === 'NO_TRADE') return this.record(symbol, 'no_trade', res.code, res.text, res.details);

    const q = this.api.quote(symbol);
    if (!q) return this.record(symbol, 'error', 'no_quote', 'No live quote');
    const plan = this.planFn(res as Signal, { bid: q.bid, ask: q.ask }, ctx);
    if (plan.type === 'NO_TRADE') return this.record(symbol, 'plan_rejected', plan.code, plan.text, plan.details);

    const margin = await this.api.marginPerLot(symbol, plan.side, plan.entry).catch(() => 0);
    const lots = calcLots({
      balance: acct.balance, equity: acct.equity, freeMargin: acct.freeMargin,
      lossPerLotAtStop: plan.stopDistance * spec.contractSize, marginPerLot: margin,
      volumeMin: spec.minVolume, volumeStep: spec.volumeStep, volumeMax: spec.maxVolume,
    });
    if (!lots.ok) return this.record(symbol, 'plan_rejected', `lots_${lots.reason}`, `Position size rejected: ${lots.reason}`);
    await this.place(symbol, plan, lots.lots, lots.riskMoney, minute, spec, now);
  }

  private async loadBars(symbol: string, minute: number, point: number): Promise<{ m1: TfData; m5: TfData; m15: TfData } | null> {
    const c = (this.cache[symbol] ??= {});
    const want: Array<['m1' | 'm5' | 'm15', Timeframe]> = [['m1', '1m'], ['m5', '5m'], ['m15', '15m']];
    for (const [key, tf] of want) {
      const ms = TF_MS[tf];
      const expected = Math.floor(minute / ms) * ms - ms; // open time of the last CLOSED bar
      for (let attempt = 0; attempt < 6; attempt++) {
        const cached = c[key];
        if (cached && cached.bars[cached.bars.length - 1].t === expected) break;
        const candles = await this.api.candles(symbol, tf, 1000);
        const data = buildTf(toBars(candles, point), ms);
        if (data.bars.length && data.bars[data.bars.length - 1].t === expected) {
          c[key] = data;
          break;
        }
        c[key] = data.bars.length ? data : c[key];
        if (attempt < 5) await this.sleep(1_000);
      }
      const got = c[key];
      if (!got || got.bars[got.bars.length - 1].t !== expected) return null;
    }
    return { m1: c.m1!, m5: c.m5!, m15: c.m15! };
  }

  // ------------------------------------------------------------ placing an order (idempotent)
  private async place(symbol: string, plan: Plan, lots: number, riskMoney: number, minute: number, spec: SymbolSpec, now: number): Promise<void> {
    const sl = roundTick(plan.sl, spec.tickSize);
    const tp = roundTick(plan.tp, spec.tickSize);
    const clientId = `fs-${slug(symbol)}-${plan.side === 'buy' ? 'b' : 's'}-${minute}`;
    const row: NewTrade = { clientId, symbol, side: plan.side, setup: plan.setup, level: plan.level, volume: lots, sl0: sl, tp, riskMoney };

    if (this.api.positions().some((p) => p.clientId === clientId)) return this.record(symbol, 'no_trade', 'duplicate_order', 'Order for this bar already exists at the broker');
    const fresh = await this.store.insertPending(row); // unique client_id: a second attempt for the same bar stops here
    if (!fresh) return this.record(symbol, 'no_trade', 'duplicate_order', 'Order for this bar was already sent');

    let positionId: string | null = null;
    try {
      const res = await this.api.placeMarket({ symbol, side: plan.side, volume: lots, sl, tp, clientId, comment: 'FS' });
      positionId = res.positionId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.sleep(1_500);
      const seen = this.api.positions().find((p) => p.clientId === clientId); // maybe it filled despite the error
      if (!seen) {
        await this.store.markFailed(clientId, msg);
        return this.record(symbol, 'order', 'order_rejected', `Order rejected: ${msg}`);
      }
      positionId = seen.id;
    }

    this.lastEntryAt = minute;
    this.lastEntryM5Bar[`${symbol}:${plan.side}`] = Math.floor(minute / 300_000) * 300_000;
    this.recentLevels.push({ symbol, side: plan.side, level: plan.level, at: minute });

    let p: BrokerPosition | undefined;
    for (let i = 0; i < 6 && !p; i++) {
      p = this.api.positions().find((x) => x.clientId === clientId || (positionId !== null && x.id === positionId));
      if (!p) await this.sleep(500);
    }
    if (p) await this.adoptFilled(row, p, now);
    else this.pending.set(clientId, { row, since: now, setupTime: minute }); // reconcile() will confirm or fail it
    this.record(symbol, 'order', 'order_placed', `${plan.side.toUpperCase()} ${lots} ${plan.setup} SL ${sl} TP ${tp}`, { clientId, riskMoney });
  }

  // ------------------------------------------------------------ decision log (only changes, to keep the table small)
  private record(symbol: string, kind: string, code: string, text: string, details?: Record<string, unknown>): void {
    this.lastDecision[symbol] = { at: this.now(), kind, code, text };
    const key = `${kind}:${code}`;
    const noisy = kind === 'no_trade' && this.lastLoggedCode[symbol] === key;
    this.lastLoggedCode[symbol] = key;
    if (noisy) return;
    void this.store.logDecision({ symbol, kind, code, text, details }).catch(() => undefined);
  }
}
