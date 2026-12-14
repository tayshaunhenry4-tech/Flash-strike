import { STRATEGY, type SetupName } from '../strategy/types';
import { classify } from '../strategy/risk';
import type { BtParams, BtResult, ClosedTrade } from './engine';

export interface Metrics {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRate: number;
  profitFactor: number | null; // null = no losing trades
  expectancyR: number;
  totalR: number;
  avgWinR: number;
  avgLossR: number;
  maxDrawdownR: number;
}

export function metrics(trades: Array<Pick<ClosedTrade, 'r'>>): Metrics {
  let wins = 0;
  let losses = 0;
  let be = 0;
  let gw = 0;
  let gl = 0;
  let total = 0;
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let sumW = 0;
  let sumL = 0;
  for (const t of trades) {
    const c = classify(t.r);
    if (c === 'win') {
      wins++;
      sumW += t.r;
    } else if (c === 'loss') {
      losses++;
      sumL += t.r;
    } else be++;
    if (t.r > 0) gw += t.r;
    else gl += -t.r;
    total += t.r;
    cum += t.r;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const n = trades.length;
  return {
    trades: n,
    wins,
    losses,
    breakevens: be,
    winRate: n ? wins / n : 0,
    profitFactor: gl > 0 ? gw / gl : null,
    expectancyR: n ? total / n : 0,
    totalR: total,
    avgWinR: wins ? sumW / wins : 0,
    avgLossR: losses ? sumL / losses : 0,
    maxDrawdownR: dd,
  };
}

// ---------------------------------------------------------------- bootstrap
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];

function resampleMean(a: number[], rnd: () => number): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[Math.floor(rnd() * a.length)];
  return s / a.length;
}

/** 95% percentile-bootstrap confidence interval of the mean R. */
export function bootstrapMeanCI(rs: number[], iters = 10000, seed = 12345): [number, number] {
  if (rs.length === 0) return [NaN, NaN];
  const rnd = mulberry32(seed);
  const out: number[] = [];
  for (let i = 0; i < iters; i++) out.push(resampleMean(rs, rnd));
  out.sort((a, b) => a - b);
  return [pct(out, 0.025), pct(out, 0.975)];
}

/** 95% bootstrap CI of mean(a) - mean(b). */
export function bootstrapDiffCI(a: number[], b: number[], iters = 10000, seed = 54321): [number, number] {
  if (!a.length || !b.length) return [NaN, NaN];
  const rnd = mulberry32(seed);
  const out: number[] = [];
  for (let i = 0; i < iters; i++) out.push(resampleMean(a, rnd) - resampleMean(b, rnd));
  out.sort((x, y) => x - y);
  return [pct(out, 0.025), pct(out, 0.975)];
}

export function verdict(m: Metrics, ci: [number, number]): string {
  if (m.trades < 30) return `Only ${m.trades} trades. Too few to say anything.`;
  if (m.expectancyR <= 0) return 'NOT profitable after costs on this data.';
  if (m.trades >= 100 && ci[0] > 0) return 'Positive after costs, and the 95% interval stays above zero. Still no guarantee about the future.';
  return 'Positive after costs on this data, but NOT statistically reliable (too few trades or the 95% interval includes zero).';
}

export function compare(
  nameA: string,
  a: number[],
  nameB: string,
  b: number[],
): { text: string; ci: [number, number] | null } {
  if (a.length < 100 || b.length < 100) {
    return { text: `Not enough trades to compare ${nameA} vs ${nameB}: ${nameA} has ${a.length}, ${nameB} has ${b.length} (need 100+ each). No market may be called better.`, ci: null };
  }
  const ci = bootstrapDiffCI(a, b);
  const d = mean(a) - mean(b);
  const fmt = `diff in avg R (${nameA} - ${nameB}) = ${d.toFixed(3)}, 95% CI [${ci[0].toFixed(3)}, ${ci[1].toFixed(3)}]`;
  if (ci[0] > 0) return { text: `${nameA} did better than ${nameB} on this data: ${fmt}.`, ci };
  if (ci[1] < 0) return { text: `${nameB} did better than ${nameA} on this data: ${fmt}.`, ci };
  return { text: `No clear difference between the two: ${fmt}. The interval includes zero.`, ci };
}

// ---------------------------------------------------------------- report text
const f2 = (x: number) => x.toFixed(2);
const f3 = (x: number) => x.toFixed(3);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const hhmm = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
const px = (x: number) => x.toFixed(Math.abs(x) < 1000 ? 4 : 2);
/** Rejections that happen AFTER a setup fired, when the order is being built or filled. */
const PLAN_REJECTS = ['spread_too_wide', 'stop_too_wide', 'no_room', 'fill_beyond_stop'];

function block(label: string, m: Metrics): string[] {
  return [
    `${label}: ${m.trades} trades | win ${(m.winRate * 100).toFixed(1)}% (${m.wins}W ${m.losses}L ${m.breakevens}BE)`,
    `  PF ${m.profitFactor === null ? 'n/a (no losses)' : f2(m.profitFactor)} | expectancy ${f3(m.expectancyR)}R | total ${f2(m.totalR)}R | max DD ${f2(m.maxDrawdownR)}R`,
  ];
}

export interface SymbolRun {
  symbol: string;
  bt: BtResult;
  splitT: number;
}

export function buildReport(runs: SymbolRun[], params: BtParams, extra: { days: number; split: number; slipFactor: number }): string {
  const L: string[] = [];
  L.push('FLASH STRIKE V50 - BACKTEST REPORT');
  L.push('Historical test only. Not a guarantee of future results.');
  L.push('No parameters were tuned. The rules are exactly as supplied.');
  L.push('');
  L.push(`Window: last ${extra.days} days | risk ${STRATEGY.risk.riskPct}% per trade | start equity ${params.startEquity}`);
  L.push(`Costs: candle spread at entry (buys at ask) + slippage of ${extra.slipFactor} x typical spread on entries and stop-outs.`);
  L.push('Fills at the NEXT M1 open after the signal. If a bar hits both stop and target, the stop wins.');
  L.push('Lot rounding and min-lot effects are ignored here (pure R-based).');
  L.push('');

  const rsBySymbol: Record<string, number[]> = {};
  for (const run of runs) {
    const { bt, symbol } = run;
    const all = bt.trades;
    const rs = all.map((t) => t.r);
    rsBySymbol[symbol] = rs;
    const m = metrics(all);
    const ci = bootstrapMeanCI(rs);
    L.push(`=== ${symbol} ===`);
    L.push(`${day(bt.startT)} to ${day(bt.endT)} | ${bt.evaluations} M1 decisions | ${bt.signals} signals`);
    L.push(...block('ALL', m));
    L.push(`  avg R 95% CI: [${isNaN(ci[0]) ? 'n/a' : f3(ci[0])}, ${isNaN(ci[1]) ? 'n/a' : f3(ci[1])}]`);
    L.push(`  equity ${f2(bt.startEquity)} -> ${f2(bt.endEquity)} | max equity drawdown ${f2(bt.maxDrawdownPct)}%`);
    L.push(`VERDICT: ${verdict(m, ci)}`);

    const train = all.filter((t) => t.openedAt < run.splitT);
    const test = all.filter((t) => t.openedAt >= run.splitT);
    L.push(`Walk-forward split at ${day(run.splitT)} (${Math.round(extra.split * 100)}% / ${Math.round((1 - extra.split) * 100)}%):`);
    L.push(...block('  TRAIN (earlier)', metrics(train)));
    L.push(...block('  TEST (later, unseen)', metrics(test)));

    const setups: SetupName[] = ['breakout_retest', 'pullback', 'sr_bounce'];
    L.push('Per setup:');
    for (const s of setups) {
      const sm = metrics(all.filter((t) => t.setup === s));
      L.push(`  ${s}: ${sm.trades} trades, win ${(sm.winRate * 100).toFixed(0)}%, ${f3(sm.expectancyR)}R avg, ${f2(sm.totalR)}R total`);
    }
    const reasons = (['tp', 'sl', 'be', 'kill'] as const).map((r) => `${r} ${all.filter((t) => t.reason === r).length}`).join(', ');
    L.push(`Exits: ${reasons}`);

    const rej = PLAN_REJECTS.map((c) => [c, bt.noTrade[c] ?? 0] as const);
    L.push('Signal funnel (M1 bars where the rules said go):');
    L.push(`  signals: ${bt.signals}`);
    for (const [c, n] of rej) if (n > 0) L.push(`  - rejected at order time, ${c}: ${n}`);
    L.push(`  = trades opened: ${all.length}`);
    L.push('  (one setup can stay valid for several M1 bars, so one opportunity may count more than once)');

    const reasons2 = Object.entries(bt.noTrade)
      .filter(([c]) => !PLAN_REJECTS.includes(c))
      .sort((a, b) => b[1] - a[1]);
    L.push('NO TRADE reasons before a signal (all of them):');
    for (const [code, c] of reasons2) L.push(`  ${code}: ${c}`);

    L.push(`Trades (${all.length}, times in UTC):`);
    for (const t of all.slice(0, 150)) {
      L.push(`  ${hhmm(t.openedAt)} ${t.side.toUpperCase()} ${t.setup} ${px(t.entry)} -> ${px(t.exit)}  ${t.r >= 0 ? '+' : ''}${f2(t.r)}R ${t.reason}`);
    }
    if (all.length > 150) L.push(`  ...and ${all.length - 150} more`);
    L.push('');
  }

  if (runs.length >= 2) {
    const [a, b] = runs;
    L.push(`=== ${a.symbol} vs ${b.symbol} (identical rules) ===`);
    L.push(compare(a.symbol, rsBySymbol[a.symbol], b.symbol, rsBySymbol[b.symbol]).text);
  }
  return L.join('\n');
}
