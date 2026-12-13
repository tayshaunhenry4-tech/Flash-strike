import { STRATEGY, type Bar, type Swing, type TfData } from './types';

/** MT5-style EMA: seeded with the first value. */
export function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length);
  for (let i = 0; i < values.length; i++) out[i] = i === 0 ? values[0] : values[i] * k + out[i - 1] * (1 - k);
  return out;
}

/** MT5-style ATR: simple average of true range over `period` bars (first value at index `period`). */
export function atrSma(bars: Bar[], period: number): number[] {
  const n = bars.length;
  const out = new Array<number>(n).fill(NaN);
  const tr = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const pc = bars[i - 1].c;
    tr[i] = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc));
  }
  let sum = 0;
  for (let i = 1; i < n; i++) {
    sum += tr[i];
    if (i > period) sum -= tr[i - period];
    if (i >= period) out[i] = sum / period;
  }
  return out;
}

/** MT5-style RSI (Wilder smoothing, seeded with a simple average). */
export function rsiWilder(closes: number[], period: number): number[] {
  const n = closes.length;
  const out = new Array<number>(n).fill(NaN);
  if (n <= period) return out;
  let g = 0;
  let l = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  g /= period;
  l /= period;
  const val = (ag: number, al: number) => (al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al));
  out[period] = val(g, l);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (period - 1) + (d > 0 ? d : 0)) / period;
    l = (l * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = val(g, l);
  }
  return out;
}

/** 2-bar fractals (strict). A swing at index i is only KNOWN once bar i+2 has closed. */
export function fractals(bars: Bar[], side = STRATEGY.fractalBars): { highs: Swing[]; lows: Swing[] } {
  const highs: Swing[] = [];
  const lows: Swing[] = [];
  for (let i = side; i < bars.length - side; i++) {
    let isH = true;
    let isL = true;
    for (let k = 1; k <= side; k++) {
      if (!(bars[i].h > bars[i - k].h && bars[i].h > bars[i + k].h)) isH = false;
      if (!(bars[i].l < bars[i - k].l && bars[i].l < bars[i + k].l)) isL = false;
    }
    if (isH) highs.push({ idx: i, price: bars[i].h });
    if (isL) lows.push({ idx: i, price: bars[i].l });
  }
  return { highs, lows };
}

export function buildTf(bars: Bar[], ms: number): TfData {
  const closes = bars.map((b) => b.c);
  const f = fractals(bars);
  return {
    ms,
    bars,
    ema50: ema(closes, 50),
    ema200: ema(closes, 200),
    atr: atrSma(bars, STRATEGY.atrPeriod),
    rsi: rsiWilder(closes, STRATEGY.rsiPeriod),
    swingHighs: f.highs,
    swingLows: f.lows,
  };
}

/** Number of swings with idx <= x (swings are sorted by idx). */
export function countUpTo(swings: Swing[], x: number): number {
  let lo = 0;
  let hi = swings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (swings[mid].idx <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The last `n` swings that are CONFIRMED as of closed bar k (idx <= k - fractalBars). */
export function confirmedSwings(swings: Swing[], k: number, n: number): Swing[] {
  const c = countUpTo(swings, k - STRATEGY.fractalBars);
  return swings.slice(Math.max(0, c - n), c);
}

/** Index of the last bar that has fully closed by `closeTimeMs` (or -1). */
export function lastClosedIndex(tf: TfData, closeTimeMs: number): number {
  let lo = 0;
  let hi = tf.bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tf.bars[mid].t + tf.ms <= closeTimeMs) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
