import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CHART_ALERT_NOTE_MAX } from '@wca/shared';
import type { ChartAlertRepo } from '../alerts/chartAlertRepo.ts';
import type { ChartAlertWatcher } from '../alerts/chartAlertWatcher.ts';

const createAlertSchema = z.object({
  symbol: z.string().min(2).max(30),
  price: z.number().positive().finite(),
  type: z.enum(['once', 'every']),
  color: z.string().min(1).max(30),
  opacity: z.number().min(0.1).max(1),
  note: z.string().trim().max(CHART_ALERT_NOTE_MAX).optional(),
});

const patchAlertSchema = z
  .object({
    price: z.number().positive().finite(),
    type: z.enum(['once', 'every']),
    color: z.string().min(1).max(30),
    opacity: z.number().min(0.1).max(1),
    note: z.string().trim().max(CHART_ALERT_NOTE_MAX).nullable(),
  })
  .partial()
  .strict()
  .refine(p => Object.keys(p).length > 0, { message: 'cần ít nhất một trường' });

export function registerChartAlertRoutes(
  app: FastifyInstance,
  repo: ChartAlertRepo,
  watcher?: ChartAlertWatcher | null,
): void {
  app.get('/api/chart-alerts', async req => {
    const { symbol } = req.query as { symbol?: string };
    return { alerts: repo.listActive(symbol ? symbol.toUpperCase() : undefined) };
  });

  app.post('/api/chart-alerts', async (req, reply) => {
    const parsed = createAlertSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    }
    const alert = repo.create(parsed.data);
    watcher?.refreshFeeds();
    return { alert };
  });

  // Sửa alert: kéo line (chỉ `price`) hoặc form sửa (giá / tần suất / màu / độ đậm / ghi chú).
  app.patch('/api/chart-alerts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = patchAlertSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    }
    if (!repo.get(id)) return reply.code(404).send({ error: 'Alert không tồn tại' });
    const alert = repo.update(id, parsed.data);
    if (!alert) return reply.code(409).send({ error: 'Alert đã kích hoạt, không sửa được' });
    return { alert };
  });

  app.delete('/api/chart-alerts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = repo.delete(id);
    if (!ok) return reply.code(404).send({ error: 'Alert không tồn tại' });
    watcher?.refreshFeeds();
    return { ok: true };
  });
}
