import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const gzip = promisify(zlib.gzip);

/** Dưới ngưỡng này nén không đáng (header + CPU lớn hơn phần tiết kiệm). */
export const COMPRESS_MIN_BYTES = 1024;

const COMPRESSIBLE = /json|text\/(plain|html|css|csv)|javascript|svg/i;

/**
 * Nén gzip các response văn bản lớn (heatmap sổ lệnh 1m ~3,8MB → ~0,4MB). Bất đồng bộ (thread pool của libuv, không chặn
 * event loop). Bỏ qua: client không nhận gzip, đã mã hoá, SSE, stream/hijack (ảnh, `/api/live`), HEAD/204/304, payload nhỏ.
 */
export function registerCompression(app: FastifyInstance, minBytes = COMPRESS_MIN_BYTES): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.method === 'HEAD' || reply.statusCode === 204 || reply.statusCode === 304) return payload;
    if (reply.getHeader('content-encoding')) return payload;
    if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))) return payload;
    const type = String(reply.getHeader('content-type') ?? '');
    if (!COMPRESSIBLE.test(type) || /event-stream/i.test(type)) return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    if (Buffer.byteLength(payload) < minBytes) return payload;
    const out = await gzip(payload, { level: 4 });
    const vary = String(reply.getHeader('vary') ?? '');
    if (!/\baccept-encoding\b/i.test(vary)) reply.header('vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
    reply.header('content-encoding', 'gzip');
    reply.removeHeader('content-length');
    return out;
  });
}
