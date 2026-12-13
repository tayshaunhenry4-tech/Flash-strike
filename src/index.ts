import { loadConfig } from './config';
import { createLogger } from './logger';
import { createPool } from './db/pool';
import { runMigrations } from './db/migrate';
import { BrokerManager } from './broker/manager';
import { backfillCandles } from './market/backfill';
import { buildServer } from './server';
import type { BrokerEvent, BrokerState } from './broker/types';

async function main() {
  const cfg = loadConfig();
  const log = createLogger(cfg.LOG_LEVEL);

  if (!cfg.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const pool = createPool(cfg);
  await runMigrations(pool, log);

  const broker = new BrokerManager(cfg, log);

  broker.on('event', (ev: BrokerEvent) => {
    pool
      .query('insert into broker_events(kind, detail) values ($1, $2)', [ev.kind, JSON.stringify(ev.detail)])
      .catch((e) => log.warn({ err: e.message }, 'could not store broker event'));
  });

  // Backfill candles every time the broker (re)becomes ready.
  broker.on('state', (s: BrokerState) => {
    if (s === 'ready') void backfillCandles(broker, pool, cfg, log);
  });

  const app = buildServer({ cfg, broker, pool, logger: log });
  await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
  broker.start(); // runs in the background; /health reports progress

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    log.info({ sig }, 'shutting down');
    await broker.stop().catch(() => undefined);
    await app.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => log.error({ err: e instanceof Error ? e.message : String(e) }, 'unhandledRejection'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
