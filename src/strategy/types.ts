// Flash Strike V50: shared types + the ONE strategy config. Nothing here changes at runtime.

export type Side = 'buy' | 'sell';
export type SetupName = 'breakout_retest' | 'pullback' | 'sr_bounce';

/** One candle. t = OPEN time in ms (UTC). spread is in PRICE units (not points). */
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  spread: number;
}

export interface Swing {
  idx: number;
  price: number;
}

/** A timeframe's bars plus every indicator, computed once (all indicators are causal). */
export interface TfData {
  ms: number;
  bars: Bar[];
  ema50: number[];
  ema200: number[];
  atr: number[];
  rsi: number[];
  swingHighs: Swing[];
  swingLows: Swing[];
}

/** i1/i5/i15 = index of the last CLOSED bar of each timeframe at decision time. */
export interface Ctx {
  m1: TfData;
  m5: TfData;
  m15: TfData;
  i1: number;
  i5: number;
  i15: number;
}

export interface TradeState {
  openPositions: Array<{ side: Side }>;
  lastEntryAt: number | null;
  lastEntryM5Bar: Record<Side, number | null>;
  recentLevels: Array<{ side: Side; level: number; at: number }>;
  haltedLossStreak: boolean;
  haltedDailyDD: boolean;
}

export const emptyState = (): TradeState => ({
  openPositions: [],
  lastEntryAt: null,
  lastEntryM5Bar: { buy: null, sell: null },
  recentLevels: [],
  haltedLossStreak: false,
  haltedDailyDD: false,
});

export interface NoTrade {
  type: 'NO_TRADE';
  code: string;
  text: string;
  details?: Record<string, number | string | boolean | null>;
}

export interface Signal {
  type: 'SIGNAL';
  side: Side;
  setup: SetupName;
  level: number;
  stopBase: number;
  atr5: number;
  refBid: number;
  time: number;
}

export interface Plan {
  type: 'PLAN';
  side: Side;
  setup: SetupName;
  level: number;
  entry: number;
  sl: number;
  tp: number;
  stopDistance: number;
  spread: number;
  atr5: number;
}

export const STRATEGY = {
  atrPeriod: 14,
  rsiPeriod: 14,
  fractalBars: 2,
  volAvgBars: 50,
  volMin: 0.6,
  volMax: 2.0,
  m15EmaGapAtr: 0.3,
  rsiBuy: [40, 68],
  rsiSell: [32, 60],
  maxDistFromEma50Atr: 2.5,
  maxPositions: 2,
  minMinutesBetweenEntries: 5,
  breakout: { maxAgeBars: 40, breakAtr: 0.1, minBarsAgo: 3, retestBars: 4, touchUpAtr: 0.25, touchDownAtr: 0.5 },
  pullback: { lookbackBars: 8, touchAtr: 0.3 },
  srBounce: { touchBars: 3, touchUpAtr: 0.25, touchDownAtr: 0.5, m15SwingLookbackBars: 500 },
  trigger: { maxRangeAtr1: 1.8, pinWickToBody: 2, pinCloseOuterFrac: 0.4 },
  dup: { levelAtr: 0.3, levelWindowMin: 60 },
  stop: { bufferAtr: 0.25, minAtr: 0.8, maxAtr: 3.0 },
  tpR: 2.0,
  roomR: 1.5,
  maxSpreadFracOfStop: 0.1,
  risk: { riskPct: 0.5, minLotRiskMult: 1.5, maxMarginFrac: 0.5 },
  management: { breakEvenAtR: 1.0 },
  halts: { maxConsecutiveLosses: 3, dailyDrawdownPct: 2, neutralBandR: 0.1 },
  warmup: { m1Bars: 60, m5Bars: 260, m15Bars: 260 },
};

export type StrategyConfig = typeof STRATEGY;
