import type { Pool } from 'pg';
import type { BrokerManager } from '../broker/manager';
import type { Config } from '../config';
import type { Logger } from '../logger';
import type { Timeframe } from '../broker/types';
import { upsertCandles } from './candle-store';

/** Pulls recent candles for every symbol/timeframe and stores them. Safe to re-run. */
export async function backfillCandles(
  broker: BrokerManager,
  pool: Pool,
  cfg: Pick<Config, 'SYMBOLS' | 'TIMEFRAMES' | 'CANDLE_BACKFILL'>,
  log: Logger,
): Promise<void> {
  for (const symbol of cfg.SYMBOLS) {
    for (const tf of cfg.TIMEFRAMES as Timeframe[]) {
      try {
        const candles = await broker.getCandles(symbol, tf, cfg.CANDLE_BACKFILL);
        const n = await upsertCandles(pool, candles);
        log.info({ symbol, tf, fetched: candles.length, upserted: n }, 'candles backfilled');
      } catch (err) {
        log.error({ symbol, tf, err: err instanceof Error ? err.message : String(err) }, 'candle backfill failed');
      }
    }
  }
}
