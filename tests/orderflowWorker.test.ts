import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openDb, openReadonlyDb } from '../apps/server/src/db/index.ts';
import { encodeSample } from '../apps/server/src/orderflow/sampleCodec.ts';
import { BinanceOrderflow, type LiveComputeRequest, type OrderflowSource } from '../apps/server/src/orderflow/binanceOrderflow.ts';
import type { SpotCandle } from '../apps/server/src/orderflow/calc.ts';
import type { BookSample } from '../apps/server/src/orderflow/localBook.ts';
import { createReadonlyOrderflow, type LiveWorkerData } from '../apps/server/src/orderflow/liveWorker.ts';
import { LiveWorkerClient } from '../apps/server/src/orderflow/liveWorkerClient.ts';

const T = 1_700_000_000 - (1_700_000_000 % 60);
const NOW = T + 130 * 60;

const samples: BookSample[] = Array.from({ length: 6 * 120 }, (_, i) => ({
  t: T + 600 + i * 10,
  mid: 70035,
  bids: [[69900, 1], [69910, 1], [69920, 1], ...(i < 6 * 30 ? ([[69800, 40]] as [number, number][]) : []), [69700, 30]],
  asks: [[70100, 1], [70110, 1], [70120, 1]],
}));
const candles: SpotCandle[] = Array.from({ length: 125 }, (_, i) => ({
  time: T + i * 60, open: 70000, high: 70050, low: 69950, close: 70010, volume: 10, takerBuy: 5,
}));
const req: LiveComputeRequest = { symbol: 'BTCUSDT', now: NOW, appPrice: 70000, candles, offset: 33 };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wca-worker-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function seededDb(): { dbPath: string; close: () => void } {
  const dbPath = path.join(tmp, 'app.db');
  const db = openDb(dbPath);
  const ins = db.prepare('INSERT INTO book_samples (symbol, t, data) VALUES (?, ?, ?)');
  // Lẫn mẫu cũ (TEXT JSON) và mẫu mới (BLOB v2).
  for (const [i, s] of samples.entries()) ins.run('BTCUSDT', s.t, i % 2 ? encodeSample(s) : JSON.stringify(s));
  return { dbPath, close: () => db.close() };
}

const cfgFor = (dbPath: string): LiveWorkerData => ({
  dbPath, symbols: ['BTCUSDT'], sources: {}, buckets: { BTCUSDT: 10 }, absorptionQty: {}, wallMin: { BTCUSDT: 8 },
});

describe('worker order flow live', () => {
  it('worker thread trả đúng kết quả như tính tại chỗ (cùng dữ liệu SQLite)', async () => {
    const { dbPath, close } = seededDb();
    const cfg = cfgFor(dbPath);
    const local = createReadonlyOrderflow(cfg, openReadonlyDb(dbPath)).computeLive(req);
    expect(local.segments.length).toBeGreaterThan(0);
    const client = new LiveWorkerClient({ data: cfg, execArgv: ['--import', 'tsx'], timeoutMs: 30_000 });
    try {
      const viaWorker = await client.compute(req);
      expect(viaWorker).toEqual(local);
      // Lần 2 (cache mẫu + WallTracker trong worker) vẫn giống bản tính tại chỗ.
      expect(await client.compute(req)).toEqual(local);
    } finally {
      await client.close();
      close();
    }
  }, 60_000);

  it('worker không khởi động được (DB không tồn tại) → compute reject, không treo', async () => {
    const client = new LiveWorkerClient({ data: cfgFor(path.join(tmp, 'khong-co.db')), execArgv: ['--import', 'tsx'], timeoutMs: 30_000 });
    try {
      await expect(client.compute(req)).rejects.toThrow();
    } finally {
      await client.close();
    }
  }, 60_000);

  it('compute sau khi close bị từ chối', async () => {
    const client = new LiveWorkerClient({ data: cfgFor(path.join(tmp, 'x.db')) });
    await client.close();
    await expect(client.compute(req)).rejects.toThrow(/đã đóng/);
  });
});

describe('BinanceOrderflow.live với liveRunner', () => {
  const collector: OrderflowSource = {
    samples: (from, to) => samples.filter(x => x.t >= from && x.t <= to),
    rawSamples: (from, to) => samples.filter(x => x.t >= from && x.t <= to),
    trades: () => [],
    status: () => ({ symbol: 'BTCUSDT', sourceSymbol: 'BTCUSDT', market: 'futures' as const, coverLow: 69000, coverHigh: 71000, connected: true, synced: true, since: null, lastSampleAt: null, historyMin: 0, spotPrice: null }),
  };
  const spotRows = candles.map(c => [c.time * 1000, '1', '1', '1', String(c.close), '1', 0, '0', 1, '0.5', '0', '0']);
  const make = (extra: Partial<ConstructorParameters<typeof BinanceOrderflow>[0]> = {}) =>
    new BinanceOrderflow({
      collectors: { BTCUSDT: collector },
      sources: { BTCUSDT: { market: 'futures', symbol: 'BTCUSDT' } },
      buckets: { BTCUSDT: 10 }, absorptionQty: {}, wallMin: { BTCUSDT: 8 }, offsets: { BTCUSDT: 33 },
      fetchImpl: (async () => new Response(JSON.stringify(spotRows))) as typeof fetch,
      now: () => NOW,
      ...extra,
    });

  it('runner nhận request và kết quả giống hệt khi không có runner (kể cả ghi chú theo socket/basis)', async () => {
    const baseline = await make().live('BTCUSDT', async () => 70000);
    const remote = make();
    let calls = 0;
    const viaRunner = await make({ liveRunner: { compute: async r => (calls++, remote.computeLive(r)) } }).live('BTCUSDT', async () => 70000);
    expect(calls).toBe(1);
    expect(viaRunner).toEqual(baseline);
    expect(viaRunner.notes.join(' ')).toMatch(/±/);
  });

  it('runner lỗi → tự tính tại chỗ, ghi log, kết quả không đổi', async () => {
    const baseline = await make().live('BTCUSDT', async () => 70000);
    const logs: string[] = [];
    const res = await make({ liveRunner: { compute: async () => { throw new Error('boom'); } }, log: m => logs.push(m) }).live('BTCUSDT', async () => 70000);
    expect(res).toEqual(baseline);
    expect(logs.join(' ')).toMatch(/worker lỗi.*boom/);
  });
});
