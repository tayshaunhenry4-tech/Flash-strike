export type Timeframe = '1m' | '5m' | '15m';

export const TF_MS: Record<Timeframe, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
};

export type BrokerState =
  | 'idle'
  | 'connecting'
  | 'synchronizing'
  | 'ready'
  | 'reconnecting'
  | 'error' // fatal: needs a human (wrong symbol, non-demo account, ...)
  | 'stopped';

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
  spread: number;
  time: string; // ISO, quote time
  ageMs: number;
}

export interface Candle {
  symbol: string;
  timeframe: Timeframe;
  time: string; // ISO, candle open time (UTC)
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume: number;
  spread: number;
  volume: number;
  closed: boolean; // false while the candle is still forming
}

export interface BrokerStatus {
  state: BrokerState;
  synchronized: boolean;
  connectedToTerminal: boolean;
  connectedToBroker: boolean;
  accountType: string | null; // ACCOUNT_TRADE_MODE_DEMO / _REAL / _CONTEST
  server: string | null;
  hasAccountInfo?: boolean;
  specCount?: number;
  symbols: string[];
  lastQuoteAt: string | null;
  quoteAgeMs: number | null;
  readySince: string | null;
  reconnects: number;
  lastError: string | null;
}

export interface BrokerEvent {
  kind: string;
  detail: Record<string, unknown>;
}

/** Thrown for problems that retrying will not fix. */
export class FatalBrokerError extends Error {}
