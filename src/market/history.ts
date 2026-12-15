import type { Pool } from 'pg';
import type { BrokerManager } from '../broker/manager';
import { TF_MS, type Candle, type Timeframe } from '../broker/types';
import type { Bar } from '../strategy/types';
import { upsertCandles } from './candle-store';

/** Broker spread is in points; convert with the symbol's tick size. */
export function pointSize(broker: BrokerManager, symbol: string): number {
  const spec = broker.getSymbolSpec(symbol) as { tickSize?: number } | null;
  return spec?.tickSize && spec.tickSize > 0 ? spec.tickSize : 1;
}

/** Closed candles only, ascending, spread converted to price units. */
export function toBars(candles: Candle[], point: number): Bar[] {
  return candles
    .filter((c) => c.closed)
    .map((c) => ({ t: new Date(c.time).getTime(), o: c.open, h: c.high, l: c.low, c: c.close, spread: (c.spread ?? 0) * point }))
    .sort((a, b) => a.t - b.t);
}

async function readCached(pool: Pool, symbol: string, tf: Timeframe, fromMs: number): Promise<Candle[]> {
  const r = await pool.query(
    `select time, open, high, low, close, tick_volume, spread, volume from candles
     where symbol=$1 and timeframe=$2 and time >= $3 order by time`,
    [symbol, tf, new Date(fromMs)],
  );
  const now = Date.now();
  return r.rows.map((x: any) => {
    const t = new Date(x.time).getTime();
    return {
      symbol,
      timeframe: tf,
      time: new Date(t).toISOString(),
      open: x.open,
      high: x.high,
      low: x.low,
      close: x.close,
      tickVolume: x.tick_volume ?? 0,
      spread: x.spread ?? 0,
      volume: x.volume ?? 0,
      closed: t + TF_MS[tf] <= now,
    };
  });
}

/**
 * Loads `days` of closed candles. Uses the Postgres cache when it already covers the window,
 * otherwise pages backwards through MetaApi (1000 per call) and stores what it fetched.
 */
export async function loadCandles(
  broker: BrokerManager,
  pool: Pool,
  symbol: string,
  tf: Timeframe,
  days: number,
  progress: (msg: string) => void = () => undefined,
): Promise<Candle[]> {
  const ms = TF_MS[tf];
  const now = Date.now();
  const fromMs = now - days * 86_400_000;

  const cached = await readCached(pool, symbol, tf, fromMs);
  const expected = (days * 86_400_000) / ms;
  const newest = cached.length ? new Date(cached[cached.length - 1].time).getTime() : 0;
  if (cached.length >= 0.97 * expected && now - newest < 3 * ms + ms) {
    progress(`${symbol} ${tf}: ${cached.length} candles from cache`);
    return cached;
  }

  const seen = new Map<number, Candle>();
  let cursor = new Date(now);
  let pages = 0;
  let hitLimit = false;
  for (;;) {
    let batch: Candle[];
    try {
      batch = await broker.getCandles(symbol, tf, 1000, cursor);
    } catch (err) {
      // The broker only keeps a limited number of candles (about 100,000 per timeframe).
      // When we run off the end of it, keep what we already have instead of failing.
      const msg = err instanceof Error ? err.message : String(err);
      if (seen.size > 0 && /history not found|marketDataError/i.test(msg)) {
        hitLimit = true;
        break;
      }
      throw err;
    }
    pages++;
    if (batch.length === 0) break;
    let added = 0;
    let oldest = Infinity;
    for (const c of batch) {
      const t = new Date(c.time).getTime();
      oldest = Math.min(oldest, t);
      if (!seen.has(t)) {
        seen.set(t, c);
        added++;
      }
    }
    if (pages % 5 === 0) progress(`${symbol} ${tf}: fetched ${seen.size} candles...`);
    if (added === 0 || oldest <= fromMs || pages > 400) break;
    cursor = new Date(oldest);
  }
  const all = [...seen.values()].filter((c) => new Date(c.time).getTime() >= fromMs).sort((a, b) => a.time.localeCompare(b.time));
  for (let i = 0; i < all.length; i += 5000) await upsertCandles(pool, all.slice(i, i + 5000));
  const coveredDays = all.length ? Math.round((now - new Date(all[0].time).getTime()) / 86_400_000) : 0;
  progress(
    `${symbol} ${tf}: ${all.length} candles loaded (${pages} calls)` +
      (hitLimit ? `. Broker history ends after about ${coveredDays} days, using that.` : ''),
  );
  return all;
}
