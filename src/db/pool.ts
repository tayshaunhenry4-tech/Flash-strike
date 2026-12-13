import { Pool } from 'pg';
import type { Config } from '../config';

export function createPool(cfg: Pick<Config, 'DATABASE_URL' | 'DATABASE_SSL'>): Pool {
  if (!cfg.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  return new Pool({
    connectionString: cfg.DATABASE_URL,
    ssl: cfg.DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function dbPing(pool: Pool, timeoutMs = 2000): Promise<boolean> {
  try {
    await Promise.race([
      pool.query('select 1'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('db ping timeout')), timeoutMs)),
    ]);
    return true;
  } catch {
    return false;
  }
}
