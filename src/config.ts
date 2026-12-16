import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : v.toLowerCase() === 'true'));

const csv = (def: string) =>
  z
    .string()
    .optional()
    .transform((v) =>
      (v === undefined || v.trim() === '' ? def : v)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.string().default('info'),

  DATABASE_URL: z.string().optional(),
  DATABASE_SSL: bool(false),

  METAAPI_TOKEN: z.string().min(1, 'METAAPI_TOKEN is required'),
  METAAPI_ACCOUNT_ID: z.string().min(1, 'METAAPI_ACCOUNT_ID is required'),
  METAAPI_DOMAIN: z.string().optional(),
  REQUIRE_DEMO: bool(true),

  SYMBOLS: csv('Volatility 50 Index,Volatility 25 Index'),
  // Symbols the bot may place demo trades on. Empty = only the first symbol in SYMBOLS.
  TRADE_SYMBOLS: csv(''),
  TIMEFRAMES: csv('15m,5m,1m'),
  CANDLE_BACKFILL: z.coerce.number().int().min(1).max(1000).default(500),

  SYNC_TIMEOUT_S: z.coerce.number().int().min(10).default(120),
  // Only this many days of trade history are requested from MetaApi (the bot does not need old history).
  HISTORY_DAYS: z.coerce.number().int().min(1).max(30).default(2),
  UNHEALTHY_GRACE_MS: z.coerce.number().int().min(5000).default(45000),
  QUOTE_STALE_MS: z.coerce.number().int().min(0).default(90000),

  ADMIN_KEY: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

export const SUPPORTED_TIMEFRAMES = ['1m', '5m', '15m'] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const cfg = parsed.data;
  const bad = cfg.TIMEFRAMES.filter((t) => !(SUPPORTED_TIMEFRAMES as readonly string[]).includes(t));
  if (bad.length) {
    throw new Error(`Invalid environment configuration:\n  - TIMEFRAMES: unsupported ${bad.join(', ')} (use 1m,5m,15m)`);
  }
  return cfg;
}
