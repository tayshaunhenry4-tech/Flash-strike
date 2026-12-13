import { confirmedSwings, countUpTo } from './indicators';
import {
  STRATEGY,
  type Ctx,
  type NoTrade,
  type Plan,
  type SetupName,
  type Side,
  type Signal,
  type StrategyConfig,
  type TfData,
  type TradeState,
} from './types';

const nt = (code: string, text: string, details?: NoTrade['details']): NoTrade => ({ type: 'NO_TRADE', code, text, details });
const M5_MS = 300_000;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

export interface SetupHit {
  level: number;
  stopBase: number;
}

// ---------------------------------------------------------------- M15 bias
export function m15Bias(m15: TfData, i15: number): 'bull' | 'bear' | 'range' {
  const hs = confirmedSwings(m15.swingHighs, i15, 2);
  const ls = confirmedSwings(m15.swingLows, i15, 2);
  if (hs.length < 2 || ls.length < 2) return 'range';
  const hh = hs[1].price > hs[0].price;
  const hl = ls[1].price > ls[0].price;
  const lh = hs[1].price < hs[0].price;
  const ll = ls[1].price < ls[0].price;
  const e50 = m15.ema50[i15];
  const e200 = m15.ema200[i15];
  const c = m15.bars[i15].c;
  if (hh && hl && e50 > e200 && c > e200) return 'bull';
  if (lh && ll && e50 < e200 && c < e200) return 'bear';
  return 'range';
}

/** M5 structure is "opposite" only if BOTH of the last two swings go against the trade. */
export function m5StructureOpposite(m5: TfData, i5: number, side: Side): boolean {
  const hs = confirmedSwings(m5.swingHighs, i5, 2);
  const ls = confirmedSwings(m5.swingLows, i5, 2);
  if (hs.length < 2 || ls.length < 2) return false;
  if (side === 'buy') return hs[1].price < hs[0].price && ls[1].price < ls[0].price;
  return hs[1].price > hs[0].price && ls[1].price > ls[0].price;
}

// ---------------------------------------------------------------- setups (M5)
/** SETUP 1. ATR throughout = ATR(M5) of the current closed M5 bar. */
export function breakoutRetest(m5: TfData, i5: number, side: Side, cfg: StrategyConfig = STRATEGY): SetupHit | string {
  const b = cfg.breakout;
  const buy = side === 'buy';
  const bars = m5.bars;
  const atr = m5.atr[i5];
  const swings = buy ? m5.swingHighs : m5.swingLows;
  const count = countUpTo(swings, i5 - cfg.fractalBars);
  for (let s = count - 1; s >= 0; s--) {
    const sw = swings[s];
    if (i5 - sw.idx > b.maxAgeBars) break;
    const L = sw.price;
    // first close beyond the level by at least 0.1 ATR
    let j = -1;
    for (let k = sw.idx + 1; k <= i5; k++) {
      const c = bars[k].c;
      if (buy ? c >= L + b.breakAtr * atr : c <= L - b.breakAtr * atr) {
        j = k;
        break;
      }
    }
    if (j < 0 || i5 - j < b.minBarsAgo) continue;
    // stayed beyond (closes only) since the breakout
    let stayed = true;
    for (let k = j; k <= i5; k++) {
      if (buy ? bars[k].c <= L : bars[k].c >= L) {
        stayed = false;
        break;
      }
    }
    if (!stayed) continue;
    // retest within the last N bars (touch zone +0.25 / -0.5 ATR around the level)
    const from = Math.max(j + 1, i5 - b.retestBars + 1);
    let touched = false;
    for (let k = from; k <= i5; k++) {
      if (buy) {
        if (bars[k].l <= L + b.touchUpAtr * atr && bars[k].l >= L - b.touchDownAtr * atr) touched = true;
      } else if (bars[k].h >= L - b.touchUpAtr * atr && bars[k].h <= L + b.touchDownAtr * atr) touched = true;
    }
    if (!touched) continue;
    if (buy ? bars[i5].c <= L : bars[i5].c >= L) continue;
    // stop base: extreme of the last 4 bars
    let base = buy ? Infinity : -Infinity;
    for (let k = Math.max(0, i5 - b.retestBars + 1); k <= i5; k++) base = buy ? Math.min(base, bars[k].l) : Math.max(base, bars[k].h);
    return { level: L, stopBase: base };
  }
  return 'no_valid_breakout_retest';
}

/** SETUP 2. */
export function pullback(m5: TfData, i5: number, side: Side, cfg: StrategyConfig = STRATEGY): SetupHit | string {
  const p = cfg.pullback;
  const buy = side === 'buy';
  const bars = m5.bars;
  const atr = m5.atr[i5];
  const start = Math.max(0, i5 - p.lookbackBars + 1);
  let touchIdx = -1;
  for (let k = start; k <= i5; k++) {
    if (buy ? bars[k].c < m5.ema200[k] : bars[k].c > m5.ema200[k]) return 'pullback_broke_ema200';
    if (touchIdx < 0 && (buy ? bars[k].l <= m5.ema50[k] + p.touchAtr * atr : bars[k].h >= m5.ema50[k] - p.touchAtr * atr)) touchIdx = k;
  }
  if (touchIdx < 0) return 'no_pullback_touch';
  if (buy ? bars[i5].c <= m5.ema50[i5] : bars[i5].c >= m5.ema50[i5]) return 'pullback_not_recovered';
  let base = buy ? Infinity : -Infinity;
  for (let k = touchIdx; k <= i5; k++) base = buy ? Math.min(base, bars[k].l) : Math.max(base, bars[k].h);
  return { level: m5.ema50[i5], stopBase: base };
}

/** SETUP 3. Nearest M15 swing below (buy) / above (sell) the current price. */
export function srBounce(
  m5: TfData,
  m15: TfData,
  i5: number,
  i15: number,
  price: number,
  side: Side,
  cfg: StrategyConfig = STRATEGY,
): SetupHit | string {
  const s = cfg.srBounce;
  const buy = side === 'buy';
  const atr = m5.atr[i5];
  const swings = buy ? m15.swingLows : m15.swingHighs;
  const count = countUpTo(swings, i15 - cfg.fractalBars);
  let level: number | null = null;
  for (let k = count - 1; k >= 0 && i15 - swings[k].idx <= s.m15SwingLookbackBars; k--) {
    const p = swings[k].price;
    if (buy ? p < price : p > price) {
      if (level === null || (buy ? p > level : p < level)) level = p;
    }
  }
  if (level === null) return 'no_sr_level';
  const bars = m5.bars;
  let touched = false;
  let ext = buy ? Infinity : -Infinity;
  for (let k = Math.max(0, i5 - s.touchBars + 1); k <= i5; k++) {
    if (buy) {
      if (bars[k].l <= level + s.touchUpAtr * atr && bars[k].l >= level - s.touchDownAtr * atr) touched = true;
      ext = Math.min(ext, bars[k].l);
    } else {
      if (bars[k].h >= level - s.touchUpAtr * atr && bars[k].h <= level + s.touchDownAtr * atr) touched = true;
      ext = Math.max(ext, bars[k].h);
    }
  }
  if (!touched) return 'sr_not_touched';
  if (buy ? bars[i5].c <= level : bars[i5].c >= level) return 'sr_close_not_beyond_level';
  return { level, stopBase: buy ? Math.min(ext, level) : Math.max(ext, level) };
}

// ---------------------------------------------------------------- M1 trigger
export function m1Trigger(m1: TfData, i1: number, side: Side, cfg: StrategyConfig = STRATEGY): true | string {
  const c = m1.bars[i1];
  const p = m1.bars[i1 - 1];
  const buy = side === 'buy';
  const t = cfg.trigger;
  if (buy ? c.c <= c.o : c.c >= c.o) return 'm1_wrong_direction';
  if (buy ? c.c <= m1.ema50[i1] : c.c >= m1.ema50[i1]) return 'm1_wrong_side_of_ema50';
  const range = c.h - c.l;
  if (range > t.maxRangeAtr1 * m1.atr[i1]) return 'm1_candle_too_big';
  const engulf = buy ? p.c < p.o && c.o <= p.c && c.c >= p.o : p.c > p.o && c.o >= p.c && c.c <= p.o;
  const beyond = buy ? c.c > p.h : c.c < p.l;
  const body = Math.abs(c.c - c.o);
  const wick = buy ? Math.min(c.o, c.c) - c.l : c.h - Math.max(c.o, c.c);
  const outer = buy ? c.c >= c.l + (1 - t.pinCloseOuterFrac) * range : c.c <= c.h - (1 - t.pinCloseOuterFrac) * range;
  const pin = range > 0 && wick >= t.pinWickToBody * body && outer;
  if (engulf || beyond || pin) return true;
  return 'm1_no_pattern';
}

// ---------------------------------------------------------------- the decision
export function evaluate(ctx: Ctx, state: TradeState, cfg: StrategyConfig = STRATEGY): Signal | NoTrade {
  const { m1, m5, m15, i1, i5, i15 } = ctx;
  const w = cfg.warmup;
  if (i1 < w.m1Bars || i5 < w.m5Bars || i15 < w.m15Bars) return nt('warming_up', 'Not enough history yet');

  const now = m1.bars[i1].t + m1.ms;
  const price = m1.bars[i1].c;

  if (state.haltedDailyDD) return nt('halted_daily_drawdown', 'Halted for the day: 2% daily drawdown hit');
  if (state.haltedLossStreak) return nt('halted_loss_streak', 'Halted for the day: 3 consecutive losses');
  if (state.openPositions.length >= cfg.maxPositions) return nt('max_positions', `${cfg.maxPositions} positions already open`);
  if (state.lastEntryAt !== null && now - state.lastEntryAt < cfg.minMinutesBetweenEntries * 60_000) {
    return nt('entry_cooldown', `Last entry under ${cfg.minMinutesBetweenEntries} minutes ago`);
  }

  // Volatility
  const atr5 = m5.atr[i5];
  let sum = 0;
  for (let k = i5 - cfg.volAvgBars + 1; k <= i5; k++) sum += m5.atr[k];
  const ratio = atr5 / (sum / cfg.volAvgBars);
  if (!(ratio >= cfg.volMin && ratio <= cfg.volMax)) {
    return nt('volatility_out_of_range', `ATR(M5) is ${r4(ratio)}x its 50-bar average (need ${cfg.volMin} to ${cfg.volMax})`, { ratio: r4(ratio) });
  }

  // M15 bias
  const bias = m15Bias(m15, i15);
  if (bias === 'range') return nt('m15_ranging', 'M15 is ranging (no clean HH+HL / LH+LL with EMA alignment)');
  const side: Side = bias === 'bull' ? 'buy' : 'sell';
  const buy = side === 'buy';

  if (state.openPositions.some((p) => p.side !== side)) return nt('opposite_position_open', 'A position in the opposite direction is open');

  const gap = Math.abs(m15.ema50[i15] - m15.ema200[i15]);
  const atr15 = m15.atr[i15];
  if (gap < cfg.m15EmaGapAtr * atr15) {
    return nt('m15_ema_gap_small', 'M15 EMA50/EMA200 gap is under 0.3 x ATR(M15)', { gapAtr: r4(gap / atr15) });
  }

  // M5 agreement
  const m5Up = m5.ema50[i5] > m5.ema200[i5];
  if (buy !== m5Up) return nt('m5_ema_disagree', 'M5 EMA50 vs EMA200 disagrees with M15 bias');
  if (m5StructureOpposite(m5, i5, side)) return nt('m5_structure_opposite', 'M5 swing structure is against the M15 bias');

  // RSI(M5)
  const rsi = m5.rsi[i5];
  const [lo, hi] = buy ? cfg.rsiBuy : cfg.rsiSell;
  if (!(rsi >= lo && rsi <= hi)) return nt('rsi_out_of_range', `RSI(M5) ${r4(rsi)} outside ${lo}-${hi}`, { rsi: r4(rsi) });

  // Not chasing
  const dist = Math.abs(price - m5.ema50[i5]);
  if (dist > cfg.maxDistFromEma50Atr * atr5) {
    return nt('price_too_far_from_ema50', 'Price is more than 2.5 x ATR(M5) from M5 EMA50', { distAtr: r4(dist / atr5) });
  }

  // Setups, in order, first valid wins
  const reasons: string[] = [];
  let setup: SetupName | null = null;
  let hit: SetupHit | null = null;
  const tries: Array<[SetupName, () => SetupHit | string]> = [
    ['breakout_retest', () => breakoutRetest(m5, i5, side, cfg)],
    ['pullback', () => pullback(m5, i5, side, cfg)],
    ['sr_bounce', () => srBounce(m5, m15, i5, i15, price, side, cfg)],
  ];
  for (const [name, fn] of tries) {
    const r = fn();
    if (typeof r === 'string') reasons.push(`${name}: ${r}`);
    else {
      setup = name;
      hit = r;
      break;
    }
  }
  if (!setup || !hit) return nt('no_setup', 'No valid setup', { tried: reasons.join(' | '), side });

  // M1 trigger
  const trig = m1Trigger(m1, i1, side, cfg);
  if (trig !== true) return nt(trig, `Setup ${setup} found but M1 trigger failed: ${trig}`, { setup, side });

  // Duplicate protection
  const m5Bar = Math.floor(now / M5_MS) * M5_MS;
  if (state.lastEntryM5Bar[side] === m5Bar) return nt('dup_same_m5_bar', 'Already entered this direction in this M5 bar', { setup, side });
  const dup = state.recentLevels.find(
    (r) => r.side === side && now - r.at < cfg.dup.levelWindowMin * 60_000 && Math.abs(r.level - hit!.level) <= cfg.dup.levelAtr * atr5,
  );
  if (dup) return nt('dup_same_level', 'Re-entry on the same level within 60 minutes', { setup, side });

  return { type: 'SIGNAL', side, setup, level: hit.level, stopBase: hit.stopBase, atr5, refBid: price, time: now };
}

// ---------------------------------------------------------------- SL / TP / filters at order time
export function planOrder(
  sig: Signal,
  quote: { bid: number; ask: number },
  ctx: Pick<Ctx, 'm15' | 'i15'>,
  cfg: StrategyConfig = STRATEGY,
): Plan | NoTrade {
  const buy = sig.side === 'buy';
  const entry = buy ? quote.ask : quote.bid;
  const spread = quote.ask - quote.bid;
  const atr = sig.atr5;
  const s = cfg.stop;

  let sl = buy ? sig.stopBase - s.bufferAtr * atr : sig.stopBase + s.bufferAtr * atr;
  let d = buy ? entry - sl : sl - entry;
  if (d < s.minAtr * atr) {
    d = s.minAtr * atr; // widen to the minimum distance
    sl = buy ? entry - d : entry + d;
  }
  if (d > s.maxAtr * atr) return nt('stop_too_wide', 'Stop would be wider than 3 x ATR(M5)', { stopAtr: r4(d / atr) });

  const tp = buy ? entry + cfg.tpR * d : entry - cfg.tpR * d;

  // Room check: nearest opposing M15 swing
  const swings = buy ? ctx.m15.swingHighs : ctx.m15.swingLows;
  const count = countUpTo(swings, ctx.i15 - cfg.fractalBars);
  let opp: number | null = null;
  for (let k = count - 1; k >= 0 && ctx.i15 - swings[k].idx <= cfg.srBounce.m15SwingLookbackBars; k--) {
    const p = swings[k].price;
    if (buy ? p > entry : p < entry) {
      if (opp === null || (buy ? p < opp : p > opp)) opp = p;
    }
  }
  if (opp !== null && Math.abs(opp - entry) < cfg.roomR * d) {
    return nt('no_room', 'Nearest opposing M15 swing is closer than 1.5 x the stop distance', { roomR: r4(Math.abs(opp - entry) / d) });
  }

  if (spread > cfg.maxSpreadFracOfStop * d) {
    return nt('spread_too_wide', 'Spread is more than 10% of the stop distance', { spreadPctOfStop: r4((100 * spread) / d) });
  }

  return { type: 'PLAN', side: sig.side, setup: sig.setup, level: sig.level, entry, sl, tp, stopDistance: d, spread, atr5: atr };
}
