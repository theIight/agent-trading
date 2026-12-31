import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { normalizeSymbol, type OrderflowSymbolsResponse } from '@wca/shared';
import { OrderflowSymbolError, type OrderflowRegistry } from '../orderflow/registry.ts';

const putSchema = z
  .object({ enabled: z.boolean().optional(), heatmap: z.boolean().optional() })
  .strict()
  // Tắt coin thì không đổi heatmap cùng lúc.
  .refine(b => (b.enabled !== undefined || b.heatmap !== undefined) && !(b.enabled === false && b.heatmap !== undefined));

export interface OrderflowSymbolRouteDeps {
  max: number;
  retainH: number;
  /** Số phiên canh & phân tích lại đang chờ có dùng order flow của coin. */
  watchesOf: (symbol: string) => number;
  /** Có phân tích đang chờ / chạy dùng order flow của coin. */
  inUse: (symbol: string) => boolean;
}

/** Chọn coin theo dõi order flow (bảng ⚙). */
export function registerOrderflowSymbolRoutes(app: FastifyInstance, registry: OrderflowRegistry, deps: OrderflowSymbolRouteDeps): void {
  const list = (): OrderflowSymbolsResponse => ({ max: deps.max, retainH: deps.retainH, symbols: registry.list(deps.watchesOf) });

  app.get('/api/orderflow-symbols', async () => list());

  app.get('/api/orderflow-symbols/available', async (_req, reply) => {
    try {
      return { symbols: (await registry.available()).map(s => s.symbol).sort() };
    } catch (err) {
      return reply.code(502).send({ error: `Không lấy được danh sách mã Binance Futures: ${(err as Error).message}` });
    }
  });

  app.put('/api/orderflow-symbols/:symbol', async (req, reply) => {
    const symbol = normalizeSymbol((req.params as { symbol: string }).symbol);
    const parsed = putSchema.safeParse(req.body);
    if (!symbol || symbol.length > 30 || !parsed.success) return reply.code(400).send({ error: 'Dữ liệu không hợp lệ: cần enabled và / hoặc heatmap (true/false)' });
    const { enabled, heatmap } = parsed.data;
    if (enabled === false && deps.inUse(symbol))
      return reply.code(409).send({ error: `Đang có phân tích dùng order flow của ${symbol}, chờ xong rồi tắt` });
    try {
      if (enabled !== undefined) await registry.setEnabled(symbol, enabled);
      if (heatmap !== undefined) await registry.setHeatmap(symbol, heatmap);
      return list();
    } catch (err) {
      if (err instanceof OrderflowSymbolError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });
}
