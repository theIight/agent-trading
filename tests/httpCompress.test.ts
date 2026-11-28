import zlib from 'node:zlib';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerCompression } from '../apps/server/src/http/compress.ts';

async function make() {
  const app = Fastify();
  registerCompression(app);
  const big = { rows: Array.from({ length: 2000 }, (_, i) => ({ i, v: `giá trị ${i}` })) };
  app.get('/big', async () => big);
  app.get('/small', async () => ({ ok: true }));
  app.get('/text', async (_req, reply) => reply.type('text/plain').send('x'.repeat(5000)));
  app.get('/png', async (_req, reply) => reply.type('image/png').send(Buffer.alloc(5000, 1)));
  app.get('/enc', async (_req, reply) => reply.header('content-encoding', 'br').type('application/json').send(JSON.stringify(big)));
  app.get('/vary', async (_req, reply) => reply.header('vary', 'Origin').send(big));
  await app.ready();
  return { app, big };
}

describe('nén gzip response lớn', () => {
  it('JSON lớn + Accept-Encoding gzip → gzip, giải nén ra đúng nội dung, nhỏ hơn nhiều', async () => {
    const { app, big } = await make();
    const raw = await app.inject({ url: '/big' });
    const res = await app.inject({ url: '/big', headers: { 'accept-encoding': 'gzip, deflate, br' } });
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(String(res.headers['vary'])).toMatch(/Accept-Encoding/i);
    expect(res.headers['content-length']).toBe(String(res.rawPayload.length));
    expect(res.rawPayload.length).toBeLessThan(raw.rawPayload.length / 3);
    expect(JSON.parse(zlib.gunzipSync(res.rawPayload).toString())).toEqual(big);
    await app.close();
  });

  it('không nén khi client không nhận gzip, payload nhỏ, ảnh, hoặc đã có content-encoding', async () => {
    const { app } = await make();
    const g = { 'accept-encoding': 'gzip' };
    expect((await app.inject({ url: '/big' })).headers['content-encoding']).toBeUndefined();
    expect((await app.inject({ url: '/big', headers: { 'accept-encoding': 'identity' } })).headers['content-encoding']).toBeUndefined();
    expect((await app.inject({ url: '/small', headers: g })).headers['content-encoding']).toBeUndefined();
    expect((await app.inject({ url: '/png', headers: g })).headers['content-encoding']).toBeUndefined();
    expect((await app.inject({ url: '/enc', headers: g })).headers['content-encoding']).toBe('br');
    await app.close();
  });

  it('nén text/plain; giữ Vary có sẵn và thêm Accept-Encoding', async () => {
    const { app } = await make();
    const g = { 'accept-encoding': 'gzip' };
    const t = await app.inject({ url: '/text', headers: g });
    expect(t.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(t.rawPayload).toString()).toBe('x'.repeat(5000));
    const v = await app.inject({ url: '/vary', headers: g });
    expect(String(v.headers['vary'])).toMatch(/Origin.*Accept-Encoding/i);
    await app.close();
  });
});
