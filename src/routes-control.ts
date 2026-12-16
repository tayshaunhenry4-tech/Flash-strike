import type { FastifyInstance } from 'fastify';
import type { Config } from './config';
import { makeAdminHook } from './routes-backtest';
import type { TradeStore, TradingEngine } from './trading/engine';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const f = (x: unknown, d = 2) => (typeof x === 'number' ? x.toFixed(d) : '-');
const t = (x: unknown) => (x ? new Date(x as string).toISOString().slice(5, 16).replace('T', ' ') : '-');

/** Phone-friendly controls. Real login arrives in Stage 5; until then the admin key protects these. */
export function registerControlRoutes(app: FastifyInstance, deps: { cfg: Config; engine: TradingEngine; store: TradeStore }) {
  const { cfg, engine, store } = deps;
  app.register(
    async (r) => {
      r.addHook('onRequest', makeAdminHook(cfg));

      r.get('/status', async () => engine.status());

      // Needs ?confirm=yes so a stray tap or link preview cannot turn trading on.
      r.get<{ Querystring: { confirm?: string } }>('/enable', async (req, reply) => {
        if (req.query.confirm !== 'yes') {
          return reply.code(400).send({ error: 'add &confirm=yes to turn demo trading on', note: 'DEMO account only' });
        }
        const res = engine.enable();
        return reply.code(res.ok ? 200 : 409).send({ ...res, status: engine.status() });
      });

      r.get('/disable', async () => {
        engine.disable();
        return { ok: true, status: engine.status() };
      });

      // Closes every Flash Strike position and turns trading off.
      r.get('/kill', async () => ({ ok: true, ...(await engine.kill('manual_kill')), status: engine.status() }));

      r.get('/trades', async (_req, reply) => {
        const rows = await store.recentTrades(60);
        const lines = rows.map(
          (x) =>
            `${t(x.opened_at)} ${String(x.side).toUpperCase()} ${x.symbol} ${x.setup} vol ${f(x.volume)} entry ${f(x.entry, 4)} -> ${x.status === 'closed' ? f(x.exit, 4) : x.status}  ${x.status === 'closed' ? (Number(x.r) >= 0 ? '+' : '') + f(x.r) + 'R ' + String(x.close_reason) + ' pnl ' + f(x.pnl) : ''}${x.note ? '  [' + String(x.note) + ']' : ''}`,
        );
        return reply
          .type('text/html')
          .send(
            `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Trades</title>` +
              `<body style="background:#0b0b0b;color:#d8d8d8;margin:0;padding:14px"><pre style="white-space:pre-wrap;font:13px/1.45 ui-monospace,Menlo,monospace">${esc(`DEMO TRADES (newest first, UTC)\n\n${lines.join('\n') || 'No trades yet.'}`)}</pre></body>`,
          );
      });
    },
    { prefix: '/api/control' },
  );
}
