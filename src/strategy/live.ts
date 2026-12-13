import type { BrokerManager } from '../broker/manager';
import { TF_MS, type Timeframe } from '../broker/types';
import { toBars, pointSize } from '../market/history';
import { buildTf } from './indicators';
import { evaluate, planOrder } from './evaluate';
import { emptyState, type Ctx } from './types';

/**
 * Evaluates the rules on LIVE data right now. Read-only: it never places an order.
 * (Position state is assumed empty until Stage 3 wires in real positions.)
 */
export async function evaluateLive(broker: BrokerManager, symbol: string) {
  const point = pointSize(broker, symbol);
  const load = async (tf: Timeframe) => {
    const candles = await broker.getCandles(symbol, tf, 1000);
    return buildTf(toBars(candles, point), TF_MS[tf]);
  };
  const [m1, m5, m15] = [await load('1m'), await load('5m'), await load('15m')];
  const i1 = m1.bars.length - 1;
  const i5 = m5.bars.length - 1;
  const i15 = m15.bars.length - 1;
  const ctx: Ctx = { m1, m5, m15, i1, i5, i15 };
  const decision = evaluate(ctx, emptyState());
  const q = broker.getQuote(symbol);
  const plan = decision.type === 'SIGNAL' && q ? planOrder(decision, { bid: q.bid, ask: q.ask }, ctx) : null;
  return {
    symbol,
    asOf: new Date(m1.bars[i1].t + m1.ms).toISOString(),
    decision,
    plan,
    snapshot: {
      price: m1.bars[i1].c,
      atr5: m5.atr[i5],
      ema50_m5: m5.ema50[i5],
      ema200_m5: m5.ema200[i5],
      rsi_m5: m5.rsi[i5],
      ema50_m15: m15.ema50[i15],
      ema200_m15: m15.ema200[i15],
      bars: { m1: m1.bars.length, m5: m5.bars.length, m15: m15.bars.length },
    },
  };
}
