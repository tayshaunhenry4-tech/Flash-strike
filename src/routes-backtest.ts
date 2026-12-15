import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { BrokerManager } from './broker/manager';
import type { Config } from './config';
import { TF_MS, type Timeframe } from './broker/types';
import { runBacktest } from './backtest/engine';
import { buildReport, type SymbolRun } from './backtest/stats';
import { loadCandles, pointSize, toBars } from './market/history';
import { buildTf } from './strategy/indicators';

/** Admin key via header (x-admin-key) or ?key=... so it works from a phone address bar. */
export function makeAdminHook(cfg: Config) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!cfg.ADMIN_KEY) return reply.code(503).send({ error: 'disabled: set ADMIN_KEY' });
    const key = (req.headers['x-admin-key'] as string | undefined) ?? (req.query as { key?: string }).key;
    if (key !== cfg.ADMIN_KEY) return reply.code(401).send({ error: 'unauthorized' });
  };
}

interface Job {
  id: string;
  status: 'running' | 'done' | 'error';
  lines: string[];
  report: string | null;
  startedAt: number;
}

const jobs = new Map<string, Job>();
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);

async function runJob(job: Job, deps: { cfg: Config; broker: BrokerManager; pool: Pool }, q: { days: number; split: number; slip: number }) {
  const { cfg, broker, pool } = deps;
  const log = (m: string) => job.lines.push(m);
  try {
    const symbols = cfg.SYMBOLS.slice(0, 2);
    const runs: SymbolRun[] = [];
    let params = { slippage: 0, spreadFallback: 0, startEquity: 10_000 };
    for (const symbol of symbols) {
      log(`Loading ${symbol}...`);
      const point = pointSize(broker, symbol);
      const tfs: Timeframe[] = ['15m', '5m', '1m'];
      const bars: Record<string, ReturnType<typeof toBars>> = {};
      for (const tf of tfs) bars[tf] = toBars(await loadCandles(broker, pool, symbol, tf, q.days, log), point);
      const m1 = buildTf(bars['1m'], TF_MS['1m']);
      const m5 = buildTf(bars['5m'], TF_MS['5m']);
      const m15 = buildTf(bars['15m'], TF_MS['15m']);
      if (m1.bars.length < 500) throw new Error(`${symbol}: only ${m1.bars.length} M1 candles loaded, not enough to backtest`);
      const typical = median(m1.bars.map((b) => b.spread).filter((s) => s > 0));
      params = { slippage: q.slip * typical, spreadFallback: typical, startEquity: 10_000 };
      log(`Running ${symbol} on ${m1.bars.length} M1 candles (typical spread ${typical})...`);
      const bt = runBacktest(m1, m5, m15, params);
      runs.push({ symbol, bt, splitT: m1.bars[Math.floor(m1.bars.length * q.split)].t });
      log(`${symbol} done: ${bt.trades.length} trades`);
    }
    // Report the window actually tested (the broker may hold less history than requested).
    const testedDays = Math.max(1, Math.round(Math.min(...runs.map((r) => (r.bt.endT - r.bt.startT) / 86_400_000))));
    if (testedDays < q.days - 1) log(`Requested ${q.days} days, but the broker only had about ${testedDays} days of 1-minute data.`);
    job.report = buildReport(runs, params, { days: testedDays, split: q.split, slipFactor: q.slip });
    job.status = 'done';
  } catch (err) {
    job.status = 'error';
    job.lines.push(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function registerBacktestRoutes(app: FastifyInstance, deps: { cfg: Config; broker: BrokerManager; pool: Pool }) {
  const { cfg, broker } = deps;
  app.register(
    async (r) => {
      r.addHook('onRequest', makeAdminHook(cfg));

      // One tap: starts a run (or reuses the running one) and jumps to the report page.
      r.get<{ Querystring: { days?: string; split?: string; slip?: string; key?: string } }>('/run', async (req, reply) => {
        const running = [...jobs.values()].find((j) => j.status === 'running');
        if (!running && !broker.isReady()) return reply.code(503).send({ error: 'broker not ready yet, try again in a minute' });
        let job = running;
        if (!job) {
          const days = Math.min(Math.max(Number(req.query.days) || 30, 3), 180);
          const split = Math.min(Math.max(Number(req.query.split) || 0.7, 0.5), 0.9);
          const slip = Math.min(Math.max(Number(req.query.slip ?? 0.5), 0), 5);
          job = { id: Date.now().toString(36), status: 'running', lines: [`Started: ${days} days, split ${split}, slippage ${slip} x spread`], report: null, startedAt: Date.now() };
          jobs.set(job.id, job);
          void runJob(job, deps, { days, split, slip });
        }
        const key = encodeURIComponent((req.query.key as string) ?? '');
        return reply.redirect(`/api/backtest/report?id=${job.id}&key=${key}`);
      });

      r.get<{ Querystring: { id?: string } }>('/report', async (req, reply) => {
        const job = req.query.id ? jobs.get(req.query.id) : [...jobs.values()].pop();
        if (!job) return reply.code(404).send({ error: 'no such job' });
        const body = job.status === 'done' ? (job.report ?? '') : job.lines.join('\n');
        const head = job.status === 'running' ? '<meta http-equiv="refresh" content="5">' : '';
        const title = job.status === 'running' ? 'RUNNING... (refreshes every 5s)\n\n' : job.status === 'error' ? 'FAILED\n\n' : '';
        return reply
          .type('text/html')
          .send(
            `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${head}<title>Backtest</title>` +
              `<body style="background:#0b0b0b;color:#d8d8d8;margin:0;padding:14px"><pre style="white-space:pre-wrap;font:13px/1.45 ui-monospace,Menlo,monospace">${esc(title + body)}</pre></body>`,
          );
      });
    },
    { prefix: '/api/backtest' },
  );
}
