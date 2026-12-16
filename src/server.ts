import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { BrokerManager } from './broker/manager';
import { SUPPORTED_TIMEFRAMES, type Config } from './config';
import { dbPing } from './db/pool';
import type { Timeframe } from './broker/types';
import { evaluateLive } from './strategy/live';
import { makeAdminHook, registerBacktestRoutes } from './routes-backtest';
import { registerControlRoutes } from './routes-control';
import type { TradeStore, TradingEngine } from './trading/engine';

const startedAt = Date.now();

export function buildServer(deps: { cfg: Config; broker: BrokerManager; pool: Pool; logger: any; engine?: TradingEngine; store?: TradeStore }): FastifyInstance {
  const { cfg, broker, pool } = deps;
  const app = Fastify({ loggerInstance: deps.logger });

  // Liveness: 200 while the process and DB are fine, even if the broker is reconnecting.
  // (Render restarts the service when this fails, so a broker blip must not fail it.)
  app.get('/health', async (_req, reply) => {
    const db = await dbPing(pool);
    const b = broker.status();
    const body = {
      status: db ? 'ok' : 'degraded',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      db,
      broker: b,
    };
    return reply.code(db ? 200 : 503).send(body);
  });

  // Readiness: 200 only when the broker is synchronized and quotes are flowing.
  app.get('/health/ready', async (_req, reply) => {
    const b = broker.status();
    const ready = b.state === 'ready';
    return reply.code(ready ? 200 : 503).send({ ready, broker: b });
  });

  // ---- debug endpoints (market data only; proper auth arrives in Stage 5) ----
  app.register(async (dbg) => {
    dbg.addHook('onRequest', makeAdminHook(cfg));

    // Live read of the rules: shows the current market read, the NO TRADE reason or a signal. Never trades.
    dbg.get<{ Querystring: { symbol?: string } }>('/signal', async (req, reply) => {
      if (!broker.isReady()) return reply.code(503).send({ error: 'broker not ready', broker: broker.status() });
      try {
        return await evaluateLive(broker, req.query.symbol ?? cfg.SYMBOLS[0]);
      } catch (err) {
        return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    dbg.get('/symbols', async () => ({ configured: cfg.SYMBOLS, available: broker.getSymbols() }));

    dbg.get<{ Querystring: { symbol?: string } }>('/quote', async (req, reply) => {
      const symbols = req.query.symbol ? [req.query.symbol] : cfg.SYMBOLS;
      const quotes = symbols.map((s) => broker.getQuote(s));
      if (quotes.every((q) => q === null)) return reply.code(404).send({ error: 'no quote available', symbols });
      return { quotes: quotes.filter(Boolean) };
    });

    dbg.get<{ Querystring: { symbol?: string; timeframe?: string; limit?: string } }>('/candles', async (req, reply) => {
      const symbol = req.query.symbol ?? cfg.SYMBOLS[0];
      const timeframe = (req.query.timeframe ?? '15m') as Timeframe;
      const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 1000);
      if (!(SUPPORTED_TIMEFRAMES as readonly string[]).includes(timeframe)) {
        return reply.code(400).send({ error: `timeframe must be one of ${SUPPORTED_TIMEFRAMES.join(', ')}` });
      }
      if (!broker.isReady()) return reply.code(503).send({ error: 'broker not ready', broker: broker.status() });
      try {
        const candles = await broker.getCandles(symbol, timeframe, limit);
        return { symbol, timeframe, count: candles.length, candles };
      } catch (err) {
        return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });
  }, { prefix: '/api/debug' });

  registerBacktestRoutes(app, { cfg, broker, pool });
  if (deps.engine && deps.store) registerControlRoutes(app, { cfg, engine: deps.engine, store: deps.store });

  return app;
}
