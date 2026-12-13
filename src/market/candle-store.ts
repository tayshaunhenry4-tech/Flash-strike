import type { Pool } from 'pg';
import type { Candle, Timeframe } from '../broker/types';

export async function upsertCandles(pool: Pool, candles: Candle[]): Promise<number> {
  if (candles.length === 0) return 0;
  const res = await pool.query(
    `insert into candles (symbol, timeframe, time, open, high, low, close, tick_volume, spread, volume)
     select * from unnest(
       $1::text[], $2::text[], $3::timestamptz[], $4::float8[], $5::float8[], $6::float8[], $7::float8[],
       $8::int[], $9::int[], $10::float8[]
     )
     on conflict (symbol, timeframe, time) do update set
       open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
       tick_volume = excluded.tick_volume, spread = excluded.spread, volume = excluded.volume,
       updated_at = now()`,
    [
      candles.map((c) => c.symbol),
      candles.map((c) => c.timeframe),
      candles.map((c) => c.time),
      candles.map((c) => c.open),
      candles.map((c) => c.high),
      candles.map((c) => c.low),
      candles.map((c) => c.close),
      candles.map((c) => c.tickVolume),
      candles.map((c) => c.spread),
      candles.map((c) => c.volume),
    ],
  );
  return res.rowCount ?? 0;
}

export async function countCandles(pool: Pool, symbol: string, timeframe: Timeframe): Promise<number> {
  const r = await pool.query('select count(*)::int as n from candles where symbol=$1 and timeframe=$2', [symbol, timeframe]);
  return r.rows[0].n as number;
}
