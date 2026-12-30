import { describe, expect, it } from 'vitest';
import { openDb } from '../apps/server/src/db/index.ts';
import { BinanceOrderflow } from '../apps/server/src/orderflow/binanceOrderflow.ts';
import { buildBaseColumns, buildHeatColumns, colStart, mergeHeatCols } from '../apps/server/src/orderflow/bookHeatmap.ts';
import { decodeHeatCells, encodeHeatCells, HeatColumnStore } from '../apps/server/src/orderflow/heatStore.ts';
import type { BookSample } from '../apps/server/src/orderflow/localBook.ts';
import { AnalysisService } from '../apps/server/src/analysis/service.ts';

const NOW = 1_800_000_000 - (1_800_000_000 % 86_400);
const HOUR = 3600;
const sample = (t: number): BookSample => ({ t, mid: 1000, bids: [[1000, 2 + ((t / 10) % 7)]], asks: [[1100 + 10 * ((t / 600) % 3 | 0), 1.5]] });
const series = (from: number, to: number) => Array.from({ length: Math.floor((to - from) / 10) }, (_, i) => sample(from + i * 10));

function make(now: { v: number }, book: BookSample[], over: { chartFails?: boolean; retainH?: number } = {}) {
  const db = openDb(':memory:');
  const store = new HeatColumnStore(db, over.retainH ?? 720);
  const src = {
    samples: () => [],
    rawSamples: (from: number, to: number) => book.filter(s => s.t >= from && s.t <= to),
    trades: () => [],
    status: () => ({ symbol: 'X', sourceSymbol: 'X', market: 'spot' as const, coverLow: 0, coverHigh: 0, connected: true, synced: true, since: book[0]?.t ?? null, lastSampleAt: now.v, historyMin: 0, spotPrice: 1000 }),
  };
  const of = new BinanceOrderflow({
    collectors: { BTCUSDT: src, XAUUSD: src },
    buckets: { BTCUSDT: 10, XAUUSD: 10 },
    absorptionQty: {},
    offsets: { BTCUSDT: 30 },
    heatmapSymbols: ['BTCUSDT'],
    heatStore: store,
    ...(over.chartFails ? { chartCandles: async () => Promise.reject(new Error('mất mạng')) } : {}),
    fetchImpl: (async () => new Response('[]')) as typeof fetch,
    now: () => now.v,
  });
  const count = (sym = 'BTCUSDT') => (db.prepare('SELECT COUNT(*) AS n FROM book_heat_cols WHERE symbol = ?').get(sym) as { n: number }).n;
  return { of, store, count };
}

describe('mergeHeatCols', () => {
  it('trung bình theo số mẫu, shift của cột cuối, bỏ ô quá nhỏ', () => {
    const base = [
      { t: 0, n: 30, shift: 1, data: [5, 2, 6, 1] },
      { t: 300, n: 10, shift: 2, data: [5, 6] },
      { t: 900, n: 1, shift: 3, data: [1, 1000, 2, 0.5] },
    ];
    expect(mergeHeatCols(base, 900)).toEqual([
      { t: 0, shift: 2, data: [5, 3, 6, 0.75] },
      { t: 900, shift: 3, data: [1, 1000] },
    ]);
    expect(mergeHeatCols([], 900)).toEqual([]);
  });

  it('gộp 12 cột 5 phút ≈ dựng thẳng cột 1h, kể cả khi thiếu mẫu', () => {
    const samples = series(NOW, NOW + 2 * HOUR).filter(s => s.t < NOW + 1000 || s.t > NOW + 2400);
    const o = { bucket: 10, basisAt: (t: number) => t };
    const direct = buildHeatColumns(samples, { ...o, colSec: HOUR });
    const merged = mergeHeatCols(buildBaseColumns(samples, { ...o, colSec: 300 }), HOUR);
    expect(merged.map(c => [c.t, c.shift])).toEqual(direct.map(c => [c.t, c.shift]));
    merged.forEach((c, i) => {
      expect(c.data.length).toBe(direct[i]!.data.length);
      c.data.forEach((v, k) => expect(Math.abs(v - direct[i]!.data[k]!)).toBeLessThanOrEqual(0.002));
    });
  });

  it('cột tuần mở thứ Hai UTC', () => {
    expect(new Date(colStart(NOW, 604_800) * 1000).getUTCDay()).toBe(1);
  });
});

describe('cột heatmap 5 phút lưu DB', () => {
  it('mã hoá / giải mã giữ nguyên ô', () => {
    const data = [-3, 0.001, 100, 12.345, 7300, 900];
    expect(decodeHeatCells(encodeHeatCells(data))).toEqual(data);
  });

  it('dựng lại từ mẫu thô, chỉ ghi cột đã đóng + 60s, chạy lại không trùng, bỏ symbol không có heatmap', async () => {
    const now = { v: NOW + 330 };
    const { of, store, count } = make(now, series(NOW - 3 * HOUR, NOW + 600));
    await Promise.all([of.persistHeatCols('BTCUSDT'), of.persistHeatCols('BTCUSDT')]);
    expect(store.lastT('BTCUSDT')).toBe(NOW - 300); // cột mở NOW đóng lúc +300, chưa đủ 60s
    expect(count()).toBe(36);
    now.v = NOW + 360;
    await of.persistHeatCols('BTCUSDT');
    await of.persistHeatCols('BTCUSDT');
    expect(count()).toBe(37);
    await of.persistHeatCols('XAUUSD');
    expect(count('XAUUSD')).toBe(0);
  });

  it('xoá cột quá hạn giữ', async () => {
    const now = { v: NOW };
    const { of, store } = make(now, series(NOW - 3 * HOUR, NOW + 3 * HOUR), { retainH: 2 });
    await of.persistHeatCols('BTCUSDT');
    now.v = NOW + 2 * HOUR;
    await of.persistHeatCols('BTCUSDT');
    expect(store.read('BTCUSDT', 0, now.v)[0]!.t).toBe(NOW);
  });

  it('khung 1h xem quá 24h; cột đang chạy từ mẫu thô; bản tăng dần khớp bản dựng mới; 1m vẫn ≤ 12h', async () => {
    const now = { v: NOW + 1830 };
    const book = series(NOW - 72 * HOUR, NOW + 3 * HOUR);
    const { of } = make(now, book);
    const h = await of.bookHeatmap('BTCUSDT', HOUR);
    expect(h.cols).toHaveLength(73);
    expect([h.cols[0], h.cols.at(-1), h.partialLast]).toEqual([NOW - 72 * HOUR, NOW, true]);
    now.v += 2 * HOUR;
    const inc = await of.bookHeatmap('BTCUSDT', HOUR, NOW - HOUR);
    expect(inc.cols).toEqual([NOW, NOW + HOUR, NOW + 2 * HOUR]);
    const again = await make(now, book).of.bookHeatmap('BTCUSDT', HOUR);
    expect((await of.bookHeatmap('BTCUSDT', HOUR)).data).toEqual(again.data);
    expect((await of.bookHeatmap('BTCUSDT', 60)).cols.length).toBeLessThanOrEqual(720);
  });

  it('chưa tính được basis → không ghi, chart vẫn có 24h từ mẫu thô', async () => {
    const { of, count } = make({ v: NOW + 30 }, series(NOW - 48 * HOUR, NOW + 30), { chartFails: true });
    const h = await of.bookHeatmap('BTCUSDT', HOUR);
    expect(count()).toBe(0);
    expect(h.cols.length).toBeGreaterThanOrEqual(24);
    expect(h.cols.length).toBeLessThanOrEqual(26);
  });

  it('service: symbol có order flow nhưng không bật heatmap → 404', async () => {
    const { of } = make({ v: NOW }, []);
    const call = AnalysisService.prototype.orderflowHeatmap;
    const self = { opts: { binanceOrderflow: of } } as unknown as AnalysisService;
    await expect(call.call(self, 'XAUUSD', '1h')).rejects.toMatchObject({ status: 404 });
    await expect(call.call(self, 'BTCUSDT', '1h')).resolves.toMatchObject({ symbol: 'BTCUSDT' });
  });
});
