import { STRATEGY, type Side, type StrategyConfig } from './types';

// ------------------------------------------------------------------ lot sizing
export interface LotInput {
  balance: number;
  equity: number;
  freeMargin: number;
  /** account-currency loss for 1 lot if the stop is hit (from contract specs) */
  lossPerLotAtStop: number;
  /** margin required for 1 lot */
  marginPerLot: number;
  volumeMin: number;
  volumeStep: number;
  volumeMax: number;
}
export type LotResult = { ok: true; lots: number; riskMoney: number; note?: string } | { ok: false; reason: string };

const floorToStep = (x: number, step: number) => Math.floor(x / step + 1e-9) * step;
const clean = (x: number, step: number) => Number(x.toFixed(Math.max(0, Math.ceil(-Math.log10(step)) + 1)));

export function calcLots(i: LotInput, cfg: StrategyConfig = STRATEGY): LotResult {
  if (!(i.lossPerLotAtStop > 0) || !(i.volumeStep > 0)) return { ok: false, reason: 'bad_contract_specs' };
  const riskMoney = (cfg.risk.riskPct / 100) * Math.min(i.balance, i.equity);
  let lots = floorToStep(riskMoney / i.lossPerLotAtStop, i.volumeStep);
  let note: string | undefined;

  if (lots < i.volumeMin) {
    if (i.volumeMin * i.lossPerLotAtStop <= cfg.risk.minLotRiskMult * riskMoney) {
      lots = i.volumeMin;
      note = 'minimum lot used (risk within 1.5x of intended)';
    } else return { ok: false, reason: 'below_min_lot_risk_too_high' };
  }
  if (i.marginPerLot > 0) {
    const cap = floorToStep((cfg.risk.maxMarginFrac * i.freeMargin) / i.marginPerLot, i.volumeStep);
    if (lots > cap) {
      lots = cap;
      note = 'reduced to fit 50% of free margin';
    }
    if (lots < i.volumeMin) return { ok: false, reason: 'margin_cap_below_min_lot' };
  }
  lots = Math.min(lots, i.volumeMax);
  return { ok: true, lots: clean(lots, i.volumeStep), riskMoney, note };
}

// ------------------------------------------------------------------ trade management
/** At +1R move SL to entry +/- spread. Only ever tightens. Returns the new SL or null. */
export function breakEvenStop(
  p: { side: Side; entry: number; sl: number; initialRisk: number },
  q: { bid: number; ask: number },
  cfg: StrategyConfig = STRATEGY,
): number | null {
  const spread = q.ask - q.bid;
  if (p.side === 'buy') {
    if (q.bid >= p.entry + cfg.management.breakEvenAtR * p.initialRisk) {
      const ns = p.entry + spread;
      return ns > p.sl ? ns : null;
    }
  } else if (q.ask <= p.entry - cfg.management.breakEvenAtR * p.initialRisk) {
    const ns = p.entry - spread;
    return ns < p.sl ? ns : null;
  }
  return null;
}

// ------------------------------------------------------------------ day tracking / halts
export interface DayTracker {
  dayKey: string;
  startEquity: number;
  consecutiveLosses: number;
  haltedLossStreak: boolean;
  haltedDailyDD: boolean;
}

export const utcDayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function newDay(nowMs: number, equity: number): DayTracker {
  return { dayKey: utcDayKey(nowMs), startEquity: equity, consecutiveLosses: 0, haltedLossStreak: false, haltedDailyDD: false };
}

/** New UTC day => streak, halts and start-equity reset. */
export function rollDay(t: DayTracker, nowMs: number, equity: number): DayTracker {
  return utcDayKey(nowMs) === t.dayKey ? t : newDay(nowMs, equity);
}

/** Win/loss/neutral for streak purposes. Break-even exits (|R| under the band) are neutral. */
export function classify(r: number, cfg: StrategyConfig = STRATEGY): 'win' | 'loss' | 'neutral' {
  const b = cfg.halts.neutralBandR;
  return r > b ? 'win' : r < -b ? 'loss' : 'neutral';
}

export function onTradeClosed(t: DayTracker, r: number, cfg: StrategyConfig = STRATEGY): void {
  const c = classify(r, cfg);
  if (c === 'loss') {
    t.consecutiveLosses += 1;
    if (t.consecutiveLosses >= cfg.halts.maxConsecutiveLosses) t.haltedLossStreak = true;
  } else if (c === 'win') t.consecutiveLosses = 0;
}

/** Returns true (and sets the halt) when equity is 2% or more below the day's start. */
export function checkDailyDrawdown(t: DayTracker, equity: number, cfg: StrategyConfig = STRATEGY): boolean {
  if (equity <= t.startEquity * (1 - cfg.halts.dailyDrawdownPct / 100)) {
    t.haltedDailyDD = true;
    return true;
  }
  return false;
}
