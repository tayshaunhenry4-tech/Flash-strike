import type { Pool } from 'pg';
import type { DayTracker } from '../strategy/risk';
import type { NewTrade, TradeRow, TradeStore } from './engine';

const ms = (d: Date | null) => (d ? new Date(d).getTime() : null);

export class PgStore implements TradeStore {
  constructor(private readonly pool: Pool) {}

  async insertPending(t: NewTrade): Promise<boolean> {
    const r = await this.pool.query(
      `insert into trades (client_id, symbol, side, setup, status, volume, sl0, tp, risk_money, level)
       values ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9)
       on conflict (client_id) do nothing`,
      [t.clientId, t.symbol, t.side, t.setup, t.volume, t.sl0, t.tp, t.riskMoney, t.level],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async markOpen(clientId: string, p: { positionId: string; entry: number; sl: number; initialRisk: number; openedAt: number }): Promise<void> {
    await this.pool.query(
      `update trades set status='open', position_id=$2, entry=$3, sl=$4, initial_risk=$5, opened_at=$6 where client_id=$1`,
      [clientId, p.positionId, p.entry, p.sl, p.initialRisk, new Date(p.openedAt)],
    );
  }

  async markFailed(clientId: string, note: string): Promise<void> {
    await this.pool.query(`update trades set status='failed', note=$2 where client_id=$1`, [clientId, note.slice(0, 500)]);
  }

  async updateSl(positionId: string, sl: number): Promise<void> {
    await this.pool.query(`update trades set sl=$2 where position_id=$1`, [positionId, sl]);
  }

  async closeTrade(positionId: string, c: { closedAt: number; exit: number; r: number; pnl: number; reason: string; note?: string }): Promise<void> {
    await this.pool.query(
      `update trades set status='closed', closed_at=$2, exit=$3, r=$4, pnl=$5, close_reason=$6, note=coalesce($7, note) where position_id=$1`,
      [positionId, new Date(c.closedAt), c.exit, c.r, c.pnl, c.reason, c.note ?? null],
    );
  }

  async loadActive(): Promise<TradeRow[]> {
    const r = await this.pool.query(`select * from trades where status in ('pending','open') order by id`);
    return r.rows.map((x) => ({
      clientId: x.client_id,
      positionId: x.position_id,
      symbol: x.symbol,
      side: x.side,
      setup: x.setup,
      status: x.status,
      createdAt: ms(x.created_at) ?? 0,
      openedAt: ms(x.opened_at),
      volume: x.volume,
      entry: x.entry,
      sl0: x.sl0,
      sl: x.sl,
      tp: x.tp,
      initialRisk: x.initial_risk,
      riskMoney: x.risk_money ?? 0,
      level: x.level ?? 0,
    }));
  }

  async loadDay(dayKey: string): Promise<DayTracker | null> {
    const r = await this.pool.query(`select * from day_state where day_key=$1`, [dayKey]);
    if (!r.rows.length) return null;
    const x = r.rows[0];
    return { dayKey: x.day_key, startEquity: x.start_equity, consecutiveLosses: x.consecutive_losses, haltedLossStreak: x.halted_loss_streak, haltedDailyDD: x.halted_daily_dd };
  }

  async saveDay(t: DayTracker): Promise<void> {
    await this.pool.query(
      `insert into day_state (day_key, start_equity, consecutive_losses, halted_loss_streak, halted_daily_dd)
       values ($1,$2,$3,$4,$5)
       on conflict (day_key) do update set consecutive_losses=$3, halted_loss_streak=$4, halted_daily_dd=$5, updated_at=now()`,
      [t.dayKey, t.startEquity, t.consecutiveLosses, t.haltedLossStreak, t.haltedDailyDD],
    );
  }

  async logDecision(d: { symbol: string; kind: string; code: string; text: string; details?: Record<string, unknown> }): Promise<void> {
    await this.pool.query(`insert into decisions (symbol, kind, code, text, details) values ($1,$2,$3,$4,$5)`, [d.symbol, d.kind, d.code, d.text, JSON.stringify(d.details ?? {})]);
  }

  async recentTrades(n: number): Promise<Array<Record<string, unknown>>> {
    const r = await this.pool.query(
      `select symbol, side, setup, status, opened_at, closed_at, volume, entry, sl0, sl, tp, exit, r, pnl, close_reason, note
       from trades where status <> 'failed' order by coalesce(opened_at, created_at) desc limit $1`,
      [n],
    );
    return r.rows;
  }
}
