import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChartAlertWatcher } from '../apps/server/src/alerts/chartAlertWatcher.ts';
import { ChartAlertRepo } from '../apps/server/src/alerts/chartAlertRepo.ts';
import { CollectorPriceFeed, type TradeSource } from '../apps/server/src/alerts/priceFeed.ts';
import { AnalysisRepo } from '../apps/server/src/analysis/repo.ts';
import { buildApp } from '../apps/server/src/app.ts';
import { config } from '../apps/server/src/config.ts';
import { openDb, type Db } from '../apps/server/src/db/index.ts';
import { BinanceOrderflow } from '../apps/server/src/orderflow/binanceOrderflow.ts';
import { calibrate, computeThresholds, type AggTrade, type CalibrationResult } from '../apps/server/src/orderflow/calibrate.ts';
import { BookCollector, type CollectorOptions } from '../apps/server/src/orderflow/collector.ts';
import type { LiveWorkerData } from '../apps/server/src/orderflow/liveWorker.ts';
import { LiveWorkerClient } from '../apps/server/src/orderflow/liveWorkerClient.ts';
import { HeatColumnStore } from '../apps/server/src/orderflow/heatStore.ts';
import { encodeSample } from '../apps/server/src/orderflow/sampleCodec.ts';
import { OrderflowRegistry, type OrderflowRegistryOptions } from '../apps/server/src/orderflow/registry.ts';

const NOW = 1_800_000_000;
const DAY = 86_400;
const T = { bucket: 0.0002, bigTrade: 100, absorb: 800, wallMin: 50 };
const MEASURED = { ...T, mid: 1, measured: {} } as CalibrationResult;

const json = (body: unknown) => new Response(JSON.stringify(body));
const futures = (...symbols: string[]) => ({
  symbols: symbols.map(symbol => ({ symbol, status: 'TRADING', quoteAsset: 'USDT', contractType: 'PERPETUAL', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.0001' }] })),
});
const infoFetch = (...symbols: string[]) => (async () => json(futures(...symbols))) as unknown as typeof fetch;

/** Collector thật nhưng không mở socket. */
class FakeCollector extends BookCollector {
  log: string[] = [];
  constructor(readonly o: CollectorOptions) {
    super(o);
  }
  override start() {
    this.log.push('start');
  }
  override stop() {
    this.log.push('stop');
  }
}

function setup(over: Partial<OrderflowRegistryOptions> = {}, db: Db = openDb(':memory:')) {
  const made: FakeCollector[] = [];
  const make = () =>
    new OrderflowRegistry({
      db, defaults: ['BTCUSDT'], max: 3,
      sources: { BTCUSDT: { market: 'spot', symbol: 'BTCUSDT' } },
      buckets: { BTCUSDT: 10 }, bigTrade: { BTCUSDT: 1 }, absorb: { BTCUSDT: 8 }, wallMin: { BTCUSDT: 8 },
      sampleSec: 10, sampleRangePct: 0, sampleRangePctBySymbol: {}, resyncMin: 30, resyncMinBySymbol: {}, edgeResyncPct: 0, edgeResyncMinSec: 60,
      retainH: 168, heatmapRetainH: 720, heatmapDefaults: ['BTCUSDT'],
      fetchImpl: infoFetch('ADAUSDT', 'DOTUSDT', 'UNIUSDT'),
      calibrateFn: async () => MEASURED,
      createCollector: o => {
        const c = new FakeCollector(o);
        made.push(c);
        return c;
      },
      now: () => NOW,
      ...over,
    });
  return { db, made, make, reg: make() };
}
const stateOf = (r: OrderflowRegistry, s: string) => r.list().find(x => x.symbol === s)?.state;

describe('đo ngưỡng', () => {
  const depth = {
    bids: Array.from({ length: 100 }, (_, i) => [(1 - i * 0.0001).toFixed(4), '10'] as [string, string]),
    asks: Array.from({ length: 100 }, (_, i) => [(1.0001 + i * 0.0001).toFixed(4), '10'] as [string, string]),
  };
  const trades = (n: number, t0 = 0): AggTrade[] => Array.from({ length: n }, (_, i) => ({ a: i, p: '1', q: i === 0 ? '500' : '2', T: t0 + i * 1000, m: i % 2 === 0 }));

  it('bucket 0,02% giá, tường p95 mỗi bucket, hấp thụ = 8 × lệnh lớn', () => {
    const r = computeThresholds(depth, trades(1000), 0.0001);
    expect(r).toMatchObject({ bucket: 0.0002, wallMin: 20, bigTrade: 2, absorb: 16 });
    expect(r.measured).toMatchObject({ aggTrades: 1000, secSideGroups: 1000 });
    // Tick lớn hơn bước tính được → dùng tick.
    expect(computeThresholds(depth, trades(1000), 0.001).bucket).toBe(0.001);
  });

  it('thiếu giao dịch hoặc sổ trống → lỗi, không trả ngưỡng đoán', () => {
    expect(() => computeThresholds(depth, trades(5), 0.0001)).toThrow(/quá ít giao dịch/);
    expect(() => computeThresholds({ bids: [], asks: [] }, trades(100), 0.0001)).toThrow(/trống/);
  });

  it('lùi trang aggTrade tới khi đủ cửa sổ; HTTP lỗi → báo lỗi', async () => {
    const now = 10_000_000;
    const all = trades(1500, now - 1500 * 1000).map(t => ({ ...t, a: t.a + 5000 }));
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      if (u.includes('/depth')) return json(depth);
      const from = /fromId=(\d+)/.exec(u);
      return json(from ? all.filter(t => t.a >= Number(from[1])).slice(0, 1000) : all.slice(-1000));
    }) as unknown as typeof fetch;
    const r = await calibrate({ symbol: 'ADAUSDT', tick: 0.0001 }, { fetchImpl, delayMs: 0, now: () => now, windowMin: 20 });
    expect(urls.filter(u => u.includes('aggTrades'))).toHaveLength(2);
    expect(r.measured.aggTrades).toBe(1200);
    const bad = (async () => new Response('', { status: 429 })) as unknown as typeof fetch;
    await expect(calibrate({ symbol: 'ADAUSDT', tick: 0.0001 }, { fetchImpl: bad, delayMs: 0 })).rejects.toThrow(/429/);
  });
});

describe('OrderflowRegistry', () => {
  it('bật coin mới: đo ngưỡng → futures cùng tên, ±3%, 5 phút, giữ theo retainH; còn nguyên sau restart', async () => {
    const { reg, make, made } = setup();
    reg.start();
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(reg.collectors.ADAUSDT).toBeDefined());
    expect(made.at(-1)!.o).toMatchObject({ sourceSymbol: 'ADAUSDT', market: 'futures', bucket: 0.0002, bigTradeQty: 100, sampleRangePct: 3, resyncMin: 5, retainH: 168 });
    expect(reg.sources.ADAUSDT).toEqual({ market: 'futures', symbol: 'ADAUSDT' });
    await reg.setEnabled('BTCUSDT', false);
    await reg.stop();
    const again = make();
    // Không cần đo lại: ngưỡng đã lưu.
    expect(Object.keys(again.collectors)).toEqual(['ADAUSDT']);
    expect(again.wallMin.ADAUSDT).toBe(50);
    expect(stateOf(again, 'BTCUSDT')).toBe('off');
  });

  it('ngưỡng env thắng ngưỡng tự đo', async () => {
    const { reg } = setup({ wallMin: { BTCUSDT: 8, ADAUSDT: 999 } });
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(reg.collectors.ADAUSDT).toBeDefined());
    expect([reg.wallMin.ADAUSDT, reg.buckets.ADAUSDT]).toEqual([999, 0.0002]);
  });

  it('bấm nhanh bật/tắt/bật: đúng một collector đang chạy cho mỗi coin', async () => {
    const { reg, made } = setup();
    reg.start();
    await Promise.all([reg.setEnabled('BTCUSDT', false), reg.setEnabled('BTCUSDT', true), reg.setEnabled('BTCUSDT', true)]);
    expect(made.filter(c => c.log.at(-1) === 'start')).toHaveLength(1);
    expect(reg.collectors.BTCUSDT).toBe(made.at(-1));
  });

  it('mã lạ → 400, vượt giới hạn → 409, không tải được danh sách → 502; không lưu gì', async () => {
    const { reg, db } = setup({ max: 1 });
    await expect(reg.setEnabled('ADAUSDT', true)).rejects.toMatchObject({ status: 409 });
    const open = setup();
    await expect(open.reg.setEnabled('KHONGCO', true)).rejects.toMatchObject({ status: 400 });
    const down = setup({ fetchImpl: (async () => { throw new Error('mất mạng'); }) as unknown as typeof fetch });
    await expect(down.reg.setEnabled('ADAUSDT', true)).rejects.toMatchObject({ status: 502 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM orderflow_symbols').get()).toEqual({ n: 0 });
  });

  it('đo lỗi → trạng thái lỗi, không thu; bật lại = thử lại', async () => {
    const calibrateFn = vi.fn().mockRejectedValueOnce(new Error('quá ít giao dịch')).mockResolvedValue(MEASURED);
    const { reg } = setup({ calibrateFn });
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(stateOf(reg, 'ADAUSDT')).toBe('error'));
    expect(reg.collectors.ADAUSDT).toBeUndefined();
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(reg.collectors.ADAUSDT).toBeDefined());
  });

  it('tắt trong lúc đang đo → bỏ kết quả, không tự bật', async () => {
    let done!: (r: CalibrationResult) => void;
    const { reg } = setup({ calibrateFn: () => new Promise(r => (done = r)) });
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(done).toBeDefined());
    expect(stateOf(reg, 'ADAUSDT')).toBe('calibrating');
    await reg.setEnabled('ADAUSDT', false);
    done(MEASURED);
    await reg.stop();
    expect(reg.collectors.ADAUSDT).toBeUndefined();
  });

  it('dọn coin đã tắt đúng hạn từng loại, không đụng coin đang chạy', async () => {
    const { reg, db } = setup({ defaults: ['BTCUSDT', 'ETHUSDT'], buckets: { BTCUSDT: 10, ETHUSDT: 1 }, bigTrade: { BTCUSDT: 1, ETHUSDT: 1 }, absorb: { BTCUSDT: 1, ETHUSDT: 1 }, wallMin: { BTCUSDT: 1, ETHUSDT: 1 } });
    const add = (s: string, days: number) => {
      db.prepare('INSERT INTO book_samples VALUES (?, ?, ?)').run(s, NOW - days * DAY, Buffer.from('x'));
      db.prepare('INSERT INTO big_trades VALUES (?, ?, 1, 1, ?)').run(s, NOW - days * DAY, 'BUY');
    };
    for (const s of ['ADAUSDT', 'BTCUSDT', 'ETHUSDT']) for (const d of [6, 8, 31]) add(s, d);
    await reg.setEnabled('BTCUSDT', false);
    reg.prune();
    for (const table of ['book_samples', 'big_trades'])
      expect(db.prepare(`SELECT symbol, COUNT(*) AS n FROM ${table} GROUP BY symbol ORDER BY symbol`).all()).toEqual([
        { symbol: 'ADAUSDT', n: 1 },
        { symbol: 'BTCUSDT', n: 1 },
        { symbol: 'ETHUSDT', n: 3 },
      ]);
  });

  it('heatmap: UI thắng env, coin mới bật sẵn, còn sau restart, không đụng collector', async () => {
    const { reg, make, made } = setup();
    const seen: string[] = [];
    reg.subscribe((s, c) => seen.push(`${s}:${c}`));
    expect(reg.heatmapSymbols()).toEqual(['BTCUSDT']);
    await reg.setHeatmap('BTCUSDT', false);
    await reg.setHeatmap('BTCUSDT', false);
    expect([seen, made.length]).toEqual([['BTCUSDT:heatmap'], 1]);
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(reg.collectors.ADAUSDT).toBeDefined());
    expect(make().heatmapSymbols()).toEqual(['ADAUSDT']);
    // Tắt heatmap rồi tắt / bật lại coin: giữ lựa chọn, không tự bật.
    await reg.setHeatmap('ADAUSDT', false);
    await reg.setEnabled('ADAUSDT', false);
    await expect(reg.setHeatmap('ADAUSDT', true)).rejects.toMatchObject({ status: 400 });
    await reg.setEnabled('ADAUSDT', true);
    expect(reg.heatmapSymbols()).toEqual([]);
    expect(reg.list().map(s => [s.symbol, s.heatmap])).toEqual([['BTCUSDT', false], ['ADAUSDT', false]]);
  });

  it('cột heatmap dọn sau 30 ngày cho mọi coin, kể cả đang chạy; mẫu thô coin có heatmap giữ 7 ngày', () => {
    const { reg, db, made } = setup();
    for (const s of ['ADAUSDT', 'BTCUSDT']) for (const d of [8, 31]) db.prepare('INSERT INTO book_heat_cols VALUES (?, ?, 1, 0, ?)').run(s, NOW - d * DAY, Buffer.from('x'));
    reg.prune();
    expect(db.prepare('SELECT symbol, COUNT(*) AS n FROM book_heat_cols GROUP BY symbol').all()).toEqual([{ symbol: 'ADAUSDT', n: 1 }, { symbol: 'BTCUSDT', n: 1 }]);
    expect(made[0]!.o.retainH).toBe(168);
  });

  it('tắt heatmap rồi bật lại: dựng bù phần bị ngắt, không trùng', async () => {
    const { reg, db } = setup();
    const t0 = NOW - (NOW % 300) - 3600;
    const put = db.prepare('INSERT INTO book_samples VALUES (?, ?, ?)');
    for (let t = t0; t < NOW; t += 10) put.run('BTCUSDT', t, encodeSample({ t, mid: 100, bids: [[90, 5]], asks: [[110, 5]] }));
    let now = t0 + 1200;
    const of = new BinanceOrderflow({
      collectors: reg.collectors, buckets: reg.buckets, absorptionQty: {}, heatmapSymbols: () => reg.heatmapSymbols(),
      heatStore: new HeatColumnStore(db, 720), fetchImpl: (async () => json([])) as unknown as typeof fetch, now: () => now,
    });
    const times = () => (db.prepare('SELECT t FROM book_heat_cols ORDER BY t').all() as { t: number }[]).map(r => (r.t - t0) / 300);
    await of.persistHeatCols('BTCUSDT');
    const before = times();
    expect(before.length).toBeGreaterThan(0);
    await reg.setHeatmap('BTCUSDT', false);
    now = t0 + 2400;
    await of.persistHeatCols('BTCUSDT');
    expect(times()).toEqual(before);
    await reg.setHeatmap('BTCUSDT', true);
    now = t0 + 3060;
    await of.persistHeatCols('BTCUSDT');
    expect(times()).toEqual(Array.from({ length: 10 }, (_, i) => i));
  });

  it('BinanceOrderflow thấy coin thêm / bỏ mà không dựng lại', async () => {
    const { reg } = setup();
    const of = new BinanceOrderflow({ collectors: reg.collectors, sources: reg.sources, buckets: reg.buckets, absorptionQty: reg.absorb });
    await reg.setEnabled('ADAUSDT', true);
    await vi.waitFor(() => expect(of.has('ADAUSDT')).toBe(true));
    expect(of.source('ADAUSDT').market).toBe('futures');
    await reg.setEnabled('BTCUSDT', false);
    expect(of.symbols).toEqual(['ADAUSDT']);
  });
});

it('alert giá: tắt coin → bỏ feed realtime và lấy giá nến 1m; bật lại → gắn vào collector mới', async () => {
  const db = openDb(':memory:');
  const listeners = new Set<string>();
  const src = (id: string): TradeSource => ({ onTrade: () => (listeners.add(id), () => listeners.delete(id)) });
  const sources: Record<string, TradeSource> = { ADAUSDT: src('cũ') };
  const repo = new ChartAlertRepo(db);
  repo.create({ symbol: 'ADAUSDT', price: 5, type: 'once', color: '#fff' } as Parameters<ChartAlertRepo['create']>[0]);
  const getKlines = vi.fn(async () => ({ candles: [], source: 'binance' }));
  const w = new ChartAlertWatcher({
    repo, priceFeed: new CollectorPriceFeed({ sources, basisOf: async () => 0 }),
    klines: { getKlines } as unknown as NonNullable<ConstructorParameters<typeof ChartAlertWatcher>[0]['klines']>,
  } as ConstructorParameters<typeof ChartAlertWatcher>[0]);
  const stop = w.start();
  expect([...listeners]).toEqual(['cũ']);
  delete sources.ADAUSDT;
  w.refreshFeeds();
  expect([...listeners]).toEqual([]);
  await w.poll();
  expect(getKlines).toHaveBeenCalledWith({ symbol: 'ADAUSDT', tf: '1m', limit: 1 });
  sources.ADAUSDT = src('mới');
  w.refreshFeeds();
  expect([...listeners]).toEqual(['mới']);
  stop();
  await w.idle();
});

describe('worker + API', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wca-ofsym-'));
  afterEach(() => vi.unstubAllGlobals());

  it('refresh: việc đang chạy vẫn xong, lần sau dùng danh sách mới', async () => {
    const dbPath = path.join(tmp, 'app.db');
    openDb(dbPath).close();
    let symbols = ['BTCUSDT'];
    const client = new LiveWorkerClient({
      data: (): LiveWorkerData => ({ dbPath, symbols, sources: {}, buckets: {}, absorptionQty: {}, wallMin: {} }),
      execArgv: ['--import', 'tsx'], timeoutMs: 30_000,
    });
    const req = (symbol: string) => ({ symbol, now: NOW, appPrice: 1, candles: [], offset: 0 });
    try {
      const running = client.compute(req('BTCUSDT'));
      symbols = ['ADAUSDT'];
      client.refresh();
      await expect(running).resolves.toBeDefined();
      await expect(client.compute(req('ADAUSDT'))).resolves.toBeDefined();
      await expect(client.compute(req('BTCUSDT'))).rejects.toThrow(/Chưa bật/);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('GET / PUT: danh sách, bật, tắt, chặn khi đang phân tích, body sai', async () => {
    vi.stubGlobal('fetch', infoFetch('ADAUSDT'));
    // Không mở socket thật tới Binance.
    vi.stubGlobal('WebSocket', class extends EventTarget { static OPEN = 1; readyState = 0; close() {} });
    const db = openDb(':memory:');
    const { app } = await buildApp({
      config: {
        ...config, autoscan: false, telegramBotToken: undefined, telegramChatId: undefined, volAggSymbols: [], liqSymbols: [],
        orderflowBinanceSymbols: [],
        ...Object.fromEntries((['orderflowBuckets', 'orderflowBigTrade', 'orderflowAbsorb', 'orderflowWallMin'] as const).map(k => [k, { ...config[k], ADAUSDT: 1 }])),
      },
      db, logger: false, dataDir: tmp, priceAlerts: false,
    });
    const url = '/api/orderflow-symbols';
    const put = (s: string, payload: object) => app.inject({ method: 'PUT', url: `${url}/${s}`, payload });
    expect((await app.inject({ url })).json()).toMatchObject({ max: 20, symbols: [] });
    expect((await app.inject({ url: `${url}/available` })).json()).toEqual({ symbols: ['ADAUSDT'] });
    expect((await put('KHONGCO', { enabled: true })).statusCode).toBe(400);
    expect((await put('ADAUSDT', { enabled: 1 })).statusCode).toBe(400);
    const on = await put('adausdt', { enabled: true });
    expect(on.json().symbols).toMatchObject([{ symbol: 'ADAUSDT', enabled: true, state: 'connecting' }]);
    expect((await app.inject({ url: '/api/config' })).json().orderflow.binanceSymbols).toEqual(['ADAUSDT']);
    // Heatmap: coin mới bật sẵn, tắt riêng được, body rỗng / tắt coin kèm heatmap bị từ chối.
    const heat = async () => (await app.inject({ url: '/api/config' })).json().orderflow.heatmapSymbols;
    expect(await heat()).toEqual(['ADAUSDT']);
    expect((await put('ADAUSDT', { heatmap: false })).json().symbols[0]).toMatchObject({ enabled: true, heatmap: false });
    expect(await heat()).toEqual([]);
    expect((await app.inject({ url: '/api/orderflow/ADAUSDT/heatmap?tf=5m' })).statusCode).toBe(404);
    expect((await put('ADAUSDT', {})).statusCode).toBe(400);
    expect((await put('ADAUSDT', { enabled: false, heatmap: true })).statusCode).toBe(400);
    const repo = new AnalysisRepo(db);
    repo.create({ id: 'a', symbol: 'ADAUSDT', primaryTf: '1h', tfs: ['1h'], status: 'RUNNING', createdAt: 1, orderflowSource: 'binance' });
    expect((await put('ADAUSDT', { enabled: false })).statusCode).toBe(409);
    repo.finish('a', 'FAILED', { error: 'x' });
    expect((await put('ADAUSDT', { enabled: false })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/config' })).json().orderflow.binanceSymbols).toEqual([]);
    await app.close();
  });
});
