import 'dotenv/config';
import { createPool } from './pool';
import { runMigrations } from './migrate';
import { createLogger } from '../logger';

async function main() {
  const log = createLogger();
  const pool = createPool({
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_SSL: (process.env.DATABASE_SSL ?? '').toLowerCase() === 'true',
  });
  try {
    const applied = await runMigrations(pool, log);
    log.info({ applied }, applied.length ? 'migrations done' : 'database already up to date');
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
