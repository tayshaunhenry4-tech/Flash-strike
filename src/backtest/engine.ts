import { lastClosedIndex } from '../strategy/indicators';
import { evaluate, planOrder } from '../strategy/evaluate';
import { breakEvenStop, checkDailyDrawdown, newDay, onTradeClosed, rollDay } from '../strategy/risk';
import { STRATEGY, type Ctx, type Plan, type SetupName, type Side, type StrategyConfig, type TfData, type TradeState } from '../strategy/types';

export interface BtParams {
  /** adverse price slippage applied to market entries and stop-outs */
  slippage: number;
  /** used when a candle carries no spread */
  spreadFallback: number;
  startEquity: number;
}

export interface ClosedTrade {
  openedAt: number;
  closedAt: number;
  side: Side;
  setup: SetupName;
  entry: number;
  sl0: number;
  tp: number;
  exit: number;
  r: number;
  reason: 'tp' | 'sl' | 'be' | 'kill';
  riskMoney: number;
  pnl: number;
}

export interface BtResult {
  trades: ClosedTrade[];
  noTrade: Record<string, number>;
  evaluations: number;
  signals: number;
  fillsRejected: number;
  startT: number;
  endT: number;
  startEquity: number;
  endEquity: number;
  maxDrawdownPct: number;
  equityCurve: Array<{ t: number; eq: number }>;
}

export interface Pos {
  side: Side;
  entry: number;
  sl: number;
  sl0: number;
  tp: number;
  initialRisk: number;
  setup: SetupName;
  level: number;
  openedAt: number;
  riskMoney: number;
}

export interface BarExit {
  exit: number;
  reason: 'tp' | 'sl' | 'be';
}

/**
 * Advance one open position through one M1 bar. Candle prices are BID prices.
 * Conservative rules: if a bar touches both stop and target, the STOP wins.
 * A break-even move triggered inside a bar only protects from the NEXT bar.
 */
export function processBar(
  pos: Pos,
  bar: { o: number; h: number; l: number; c: number },
  spread: number,
  slip: number,
  cfg: StrategyConfig = STRATEGY,
): BarExit | null {
  const moved = pos.sl !== pos.sl0;
  if (pos.side === 'buy') {
    if (bar.l <= pos.sl) return { exit: Math.min(pos.sl, bar.o) - slip, reason: moved ? 'be' : 'sl' };
    if (bar.h >= pos.tp) return { exit: pos.tp, reason: 'tp' };
    const ns = breakEvenStop(pos, { bid: bar.h, ask: bar.h + spread }, cfg);
    if (ns !== null) pos.sl = ns;
  } else {
    if (bar.h + spread >= pos.sl) return { exit: Math.max(pos.sl, bar.o + spread) + slip, reason: moved ? 'be' : 'sl' };
    if (bar.l + spread <= pos.tp) return { exit: pos.tp, reason: 'tp' };
    const ns = breakEvenStop(pos, { bid: bar.l, ask: bar.l + spread }, cfg);
    if (ns !== null) pos.sl = ns;
  }
  return null;
}

export const rOf = (pos: Pos, exit: number) => (pos.side === 'buy' ? exit - pos.entry : pos.entry - exit) / pos.initialRisk;

export function runBacktest(m1: TfData, m5: TfData, m15: TfData, params: BtParams, cfg: StrategyConfig = STRATEGY): BtResult {
  const bars = m1.bars;
  const n = bars.length;
  let balance = params.startEquity;
  let equity = balance;
  let peak = equity;
  let maxDD = 0;

  const positions: Pos[] = [];
  const trades: ClosedTrade[] = [];
  const noTrade: Record<string, number> = {};
  const curve: Array<{ t: number; eq: number }> = [];
  let evaluations = 0;
  let signals = 0;
  let fillsRejected = 0;

  let tracker = newDay(bars[0]?.t ?? 0, equity);
  let pending: { plan: Plan; time: number } | null = null;
  let lastEntryAt: number | null = null;
  const lastEntryM5Bar: Record<Side, number | null> = { buy: null, sell: null };
  let recentLevels: TradeState['recentLevels'] = [];
  let i5 = -1;
  let i15 = -1;

  const bump = (code: string) => {
    noTrade[code] = (noTrade[code] ?? 0) + 1;
  };

  const closePos = (pos: Pos, exit: number, reason: ClosedTrade['reason'], t: number) => {
    const r = rOf(pos, exit);
    const pnl = r * pos.riskMoney;
    balance += pnl;
    trades.push({ openedAt: pos.openedAt, closedAt: t, side: pos.side, setup: pos.setup, entry: pos.entry, sl0: pos.sl0, tp: pos.tp, exit, r, reason, riskMoney: pos.riskMoney, pnl });
    onTradeClosed(tracker, r, cfg);
    positions.splice(positions.indexOf(pos), 1);
  };

  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    const spread = bar.spread > 0 ? bar.spread : params.spreadFallback;
    tracker = rollDay(tracker, bar.t, equity);

    // 1) fill the order decided at the previous bar's close, at this bar's open
    if (pending) {
      const { plan, time } = pending;
      pending = null;
      const buy = plan.side === 'buy';
      const fill = buy ? bar.o + spread + params.slippage : bar.o - params.slippage;
      const risk = Math.abs(fill - plan.sl);
      if (risk <= 0 || (buy ? fill <= plan.sl : fill >= plan.sl)) {
        fillsRejected++;
        bump('fill_beyond_stop');
      } else {
        const riskMoney = (cfg.risk.riskPct / 100) * Math.min(balance, equity);
        positions.push({ side: plan.side, entry: fill, sl: plan.sl, sl0: plan.sl, tp: plan.tp, initialRisk: risk, setup: plan.setup, level: plan.level, openedAt: time, riskMoney });
        lastEntryAt = time;
        lastEntryM5Bar[plan.side] = Math.floor(time / 300_000) * 300_000;
        recentLevels.push({ side: plan.side, level: plan.level, at: time });
      }
    }

    // 2) manage open positions through this bar
    for (const pos of [...positions]) {
      const ex = processBar(pos, bar, spread, params.slippage, cfg);
      if (ex) closePos(pos, ex.exit, ex.reason, bar.t + m1.ms);
    }

    // 3) mark to market, daily drawdown kill switch
    const mtm = () =>
      positions.reduce((s, p) => {
        const px = p.side === 'buy' ? bar.c - p.entry : p.entry - (bar.c + spread);
        return s + (px / p.initialRisk) * p.riskMoney;
      }, 0);
    equity = balance + mtm();
    if (!tracker.haltedDailyDD && checkDailyDrawdown(tracker, equity, cfg)) {
      for (const pos of [...positions]) {
        const exit = pos.side === 'buy' ? bar.c - params.slippage : bar.c + spread + params.slippage;
        closePos(pos, exit, 'kill', bar.t + m1.ms);
      }
      equity = balance;
    }
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
    if (i % 60 === 0) curve.push({ t: bar.t, eq: equity });

    // 4) decide at the close of this bar (the fill happens at the next open)
    if (i < n - 1) {
      const closeT = bar.t + m1.ms;
      while (i5 + 1 < m5.bars.length && m5.bars[i5 + 1].t + m5.ms <= closeT) i5++;
      while (i15 + 1 < m15.bars.length && m15.bars[i15 + 1].t + m15.ms <= closeT) i15++;
      recentLevels = recentLevels.filter((r) => closeT - r.at < cfg.dup.levelWindowMin * 60_000);
      const state: TradeState = {
        openPositions: positions.map((p) => ({ side: p.side })),
        lastEntryAt,
        lastEntryM5Bar,
        recentLevels,
        haltedLossStreak: tracker.haltedLossStreak,
        haltedDailyDD: tracker.haltedDailyDD,
      };
      const ctx: Ctx = { m1, m5, m15, i1: i, i5, i15 };
      evaluations++;
      const res = evaluate(ctx, state, cfg);
      if (res.type === 'NO_TRADE') bump(res.code);
      else {
        signals++;
        const plan = planOrder(res, { bid: bar.c, ask: bar.c + spread }, ctx, cfg);
        if (plan.type === 'NO_TRADE') bump(plan.code);
        else pending = { plan, time: closeT };
      }
    }
  }

  // anything still open at the end is closed at the last close (marked as 'kill' = forced close)
  const last = bars[n - 1];
  for (const pos of [...positions]) {
    const sp = last.spread > 0 ? last.spread : params.spreadFallback;
    closePos(pos, pos.side === 'buy' ? last.c : last.c + sp, 'kill', last.t + m1.ms);
  }

  return {
    trades,
    noTrade,
    evaluations,
    signals,
    fillsRejected,
    startT: bars[0]?.t ?? 0,
    endT: last ? last.t + m1.ms : 0,
    startEquity: params.startEquity,
    endEquity: balance,
    maxDrawdownPct: maxDD * 100,
    equityCurve: curve,
  };
}
