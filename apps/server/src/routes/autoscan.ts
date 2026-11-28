import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AutoscanStats } from '@wca/shared';
import type { AutoscanRepo } from '../autoscan/autoscanRepo.ts';
import type { AutoLane } from '../autoscan/lanes.ts';
import { laneStats } from '../autoscan/stats.ts';
import type { AutoscanService } from '../autoscan/scheduler.ts';
import type { Db } from '../db/index.ts';

const plansQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(14),
  lane: z.string().regex(/^[a-z0-9-]{1,60}$/).optional(),
  symbol: z.string().regex(/^[A-Za-z0-9]{2,30}$/).optional(),
});
const statsQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

/** API auto scan (R8): cấu hình, danh sách kế hoạch, số liệu so sánh lane. */
export function registerAutoscanRoutes(
  app: FastifyInstance,
  deps: { db: Db; repo: AutoscanRepo; lanes: AutoLane[]; symbols: string[]; scanTimeUtc: string; service: AutoscanService | null; internalToken: string },
): void {
  app.get('/api/autoscan/config', async () => ({
    enabled: Boolean(deps.service),
    symbols: deps.symbols,
    lanes: deps.lanes,
    scanTimeUtc: deps.scanTimeUtc,
  }));

  app.get('/api/autoscan/plans', async (req, reply) => {
    const q = plansQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: q.error.issues.map(i => i.message).join('; ') });
    const sinceDate = new Date(Date.now() - q.data.days * 86_400_000).toISOString().slice(0, 10);
    return { plans: deps.repo.list({ sinceDate, laneId: q.data.lane, symbol: q.data.symbol?.toUpperCase() }) };
  });

  // Chạy thử một vòng quét HTF ngay (scripts/autoscan-run.ts) — chỉ localhost + token nội bộ.
  app.post('/internal/autoscan/scan', async (req, reply) => {
    const ip = req.socket.remoteAddress ?? '';
    const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (!local || req.headers['x-wca-token'] !== deps.internalToken) return reply.code(403).send({ error: 'forbidden' });
    if (!deps.service) return reply.code(409).send({ error: 'Auto scan đang tắt (AUTOSCAN=1 để bật)' });
    await deps.service.scanAll();
    return { ok: true };
  });

  app.get('/api/autoscan/stats', async (req, reply) => {
    const q = statsQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: q.error.issues.map(i => i.message).join('; ') });
    return { days: q.data.days, lanes: laneStats(deps.db, deps.lanes, q.data.days) } satisfies AutoscanStats;
  });
}
