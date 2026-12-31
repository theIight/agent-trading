import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ServiceError } from '../analysis/service.ts';
import type { ReanalysisWatcher } from '../reanalysis/watcher.ts';

const armSchema = z.object({ autoContinue: z.boolean().optional() }).strict();

/** "Canh & phân tích lại": khung, runner và điều kiện đều lấy từ bản ghi gốc, client chỉ gửi id + có tự canh tiếp không. */
export function registerReanalysisRoutes(app: FastifyInstance, watcher: ReanalysisWatcher): void {
  const handle = (reply: FastifyReply, fn: () => unknown) => {
    try {
      return { watch: fn() };
    } catch (err) {
      if (err instanceof ServiceError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  };
  const idOf = (params: unknown) => (params as { id: string }).id;
  app.get('/api/analyses/:id/watch', async (req, reply) => handle(reply, () => watcher.get(idOf(req.params))));
  app.post('/api/analyses/:id/watch', async (req, reply) => {
    const parsed = armSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Dữ liệu không hợp lệ: chỉ nhận autoContinue (true/false)' });
    return handle(reply, () => watcher.arm(idOf(req.params), parsed.data.autoContinue));
  });
  app.delete('/api/analyses/:id/watch', async (req, reply) => handle(reply, () => watcher.cancel(idOf(req.params))));
}
