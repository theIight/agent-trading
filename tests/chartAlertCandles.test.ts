import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Candle, ProgressEvent } from '@wca/shared';
import { openDb } from '../apps/server/src/db/index.ts';
import { checkCandles, isPriceHit, type WatchedChartAlert } from '../apps/server/src/alerts/chartAlertLogic.ts';
import { ChartAlertRepo } from '../apps/server/src/alerts/chartAlertRepo.ts';
import { ChartAlertWatcher, type ChartAlertWatcherOptions } from '../apps/server/src/alerts/chartAlertWatcher.ts';
import type { GetKlinesOptions } from '../apps/server/src/market/klineService.ts';

const T = 1_800_000_000; // tròn phút
const M = 60;
const bar = (time: number, low: number, high: number): Candle => ({ time, open: low, high, low, close: (low + high) / 2, volume: 1 });
const base = { symbol: 'INJUSDT', price: 100, type: 'once' as const, color: '#f59e0b', opacity: 1 };

describe('checkCandles', () => {
  const alert = (over: Partial<WatchedChartAlert> = {}): WatchedChartAlert => ({
    ...base, id: 'a', status: 'ACTIVE', createdAt: T, armedAt: T, checkedUntil: null, ...over,
  });
  it('râu nến chạm mức → báo; nến mở trước lúc đặt mức không tính', () => {
    expect(checkCandles(alert(), [bar(T, 90, 101)]).hit?.time).toBe(T);
    expect(checkCandles(alert({ armedAt: T + 10 }), [bar(T, 90, 101)])).toEqual({ hit: null, checkedUntil: null });
    expect(checkCandles(alert({ armedAt: T + 10 }), [bar(T, 90, 101), bar(T + M, 90, 99)])).toEqual({ hit: null, checkedUntil: T + M });
  });
  it('bỏ nến đã kiểm và phút đã báo', () => {
    expect(checkCandles(alert({ checkedUntil: T }), [bar(T, 90, 101)]).hit).toBeNull();
    const every = alert({ type: 'every', triggeredAt: T + M + 5 });
    expect(checkCandles(every, [bar(T, 90, 101), bar(T + M, 90, 101)]).hit).toBeNull();
    expect(checkCandles(every, [bar(T + 2 * M, 90, 101)]).hit?.time).toBe(T + 2 * M);
  });
  it('nhiều nến chạm: once → nến đầu, every → nến gần nhất', () => {
    const cs = [bar(T, 90, 101), bar(T + M, 90, 99), bar(T + 2 * M, 99, 105)];
    expect(checkCandles(alert(), cs).hit?.time).toBe(T);
    expect(checkCandles(alert({ type: 'every' }), cs)).toMatchObject({ hit: { time: T + 2 * M }, checkedUntil: T + 2 * M });
  });
});

describe('isPriceHit', () => {
  it('chưa có giá trước: gần mức không tính là chạm', () => {
    expect(isPriceHit(100, 100.04)).toBe(false);
    expect(isPriceHit(100, 100)).toBe(true);
  });
});

describe('ChartAlertWatcher: canh theo nến / lấy giá', () => {
  const watchers: ChartAlertWatcher[] = [];
  afterEach(() => {
    for (const w of watchers.splice(0)) w.stop();
  });

  function setup(over: Partial<ChartAlertWatcherOptions> = {}, start = T) {
    const db = openDb(':memory:');
    const repo = new ChartAlertRepo(db);
    const st = { now: start, price: {} as Record<string, number | Error>, candles: {} as Record<string, Candle[]>, source: 'live' };
    const calls: GetKlinesOptions[] = [];
    const klines = {
      getKlines: async (o: GetKlinesOptions) => {
        calls.push(o);
        if (o.closedOnly) return { candles: (st.candles[o.symbol] ?? []).filter(c => c.time + M <= st.now).slice(-o.limit), source: st.source };
        const p = st.price[o.symbol];
        if (p instanceof Error) throw p;
        return { candles: p === undefined ? [] : [bar(Math.floor(st.now / M) * M, p, p)], source: st.source };
      },
    };
    const sendMessage = vi.fn().mockResolvedValue({});
    const logs: string[] = [];
    const make = () => {
      const w = new ChartAlertWatcher({
        repo, klines, now: () => st.now, sender: { sendMessage }, telegramChatId: '1', timeZone: 'UTC',
        pollMs: 1e9, checkDelayMs: 3000, log: m => logs.push(m), ...over,
      });
      const events: ProgressEvent[] = [];
      w.subscribe(e => events.push(e));
      watchers.push(w);
      return { w, events };
    };
    return { db, repo, st, calls, sendMessage, logs, make };
  }

  it('symbol không có feed: giá lấy định kỳ cắt mức → báo một lần, nến cùng phút không báo lại', async () => {
    const { repo, st, sendMessage, make } = setup();
    const { w, events } = make();
    repo.create(base, T);
    w.start();
    st.price.INJUSDT = 99;
    await w.poll();
    expect(events).toHaveLength(0);
    st.now += 6;
    st.price.INJUSDT = 101;
    await w.poll();
    expect(events).toHaveLength(1);
    st.now = T + 63;
    st.candles.INJUSDT = [bar(T, 99, 101)];
    await w.check();
    expect(events).toHaveLength(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('every: tick đã báo thì nến cùng phút không báo lại, nến phút sau báo tiếp', async () => {
    const { repo, st, make } = setup();
    const { w, events } = make();
    repo.create({ ...base, type: 'every' }, T);
    w.start();
    st.price.INJUSDT = 99;
    await w.poll();
    st.now = T + 2;
    st.price.INJUSDT = 101;
    await w.poll();
    expect(events).toHaveLength(1);
    st.now = T + 63; // quá cooldown 60s
    st.candles.INJUSDT = [bar(T, 99, 101)];
    await w.check();
    expect(events).toHaveLength(1);
    st.now = T + 123;
    st.candles.INJUSDT.push(bar(T + M, 99, 102));
    await w.check();
    expect(events).toHaveLength(2);
  });

  it('râu nến giữa hai lần lấy giá → nến đóng bắt được', async () => {
    const { repo, st, make } = setup();
    const { w, events } = make();
    const a = repo.create(base, T);
    w.start();
    await w.idle();
    st.now = T + 63;
    st.candles.INJUSDT = [bar(T, 95, 100.5)];
    await w.check();
    expect(events).toMatchObject([{ kind: 'chart_alert', alert: { id: a.id, status: 'TRIGGERED' } }]);
  });

  it('dời mức: nến trước lúc dời không báo', async () => {
    const { repo, st, make } = setup();
    const { w, events } = make();
    const a = repo.create({ ...base, price: 200 }, T);
    w.start();
    await w.idle();
    st.candles.INJUSDT = [bar(T, 95, 105), bar(T + M, 95, 99)];
    repo.updatePrice(a.id, 100, T + 30);
    st.now = T + 123;
    await w.check();
    expect(events).toHaveLength(0);
    expect(repo.listWatched('INJUSDT')[0]).toMatchObject({ armedAt: T + 30, checkedUntil: T + M });
  });

  it('restart: kiểm bù đúng một lần, Telegram ghi giờ chạm; nến quá 6h bỏ', async () => {
    const { repo, st, sendMessage, make } = setup();
    repo.create({ ...base, type: 'every' }, T);
    const first = make();
    first.w.start();
    first.w.stop();
    st.now = T + 8 * 3600 + 5;
    st.candles.INJUSDT = [bar(T + M, 95, 105), bar(T + 5 * 3600, 95, 105), bar(T + 6 * 3600, 95, 105), bar(T + 8 * 3600 - M, 95, 99)];
    const second = make();
    second.w.start();
    await second.w.idle();
    expect(second.events).toHaveLength(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toMatch(/Chạm lúc \d\d:\d\d \d\d\/\d\d \(báo bù\)/);
    await second.w.check();
    expect(second.events).toHaveLength(1);

    const old = setup();
    old.repo.create(base, T);
    old.st.now = T + 8 * 3600 + 5;
    old.st.candles.INJUSDT = [bar(T + M, 95, 105), bar(T + 8 * 3600 - M, 95, 99)];
    const o = old.make();
    o.w.start();
    await o.w.idle();
    expect(o.events).toHaveLength(0);
  });

  it('alert cũ (armed_at NULL) không báo bù', async () => {
    const { db, repo, st, make } = setup();
    repo.create(base, T - 3 * 3600);
    db.prepare('UPDATE chart_alerts SET armed_at = NULL').run();
    st.candles.INJUSDT = [bar(T - 3600, 95, 105)];
    const { w, events } = make();
    w.start();
    await w.idle();
    st.now = T + 63;
    await w.check();
    expect(events).toHaveLength(0);
    expect(repo.listWatched('INJUSDT')[0]!.armedAt).toBe(T);
  });

  it('symbol lỗi không chặn symbol khác, log 1 lần / 10 phút; nến từ cache bị bỏ', async () => {
    const { repo, st, logs, make } = setup();
    const { w, events } = make();
    repo.create(base, T);
    repo.create({ ...base, symbol: 'PONSUSDT' }, T);
    w.start();
    st.price = { PONSUSDT: new Error('Invalid symbol'), INJUSDT: 99 };
    await w.poll();
    st.source = 'cache';
    st.price.INJUSDT = 101;
    st.now += 6;
    await w.poll();
    expect(events).toHaveLength(0);
    st.source = 'live';
    st.now += 6;
    await w.poll();
    expect(events).toHaveLength(1);
    expect(logs.filter(l => l.includes('PONSUSDT'))).toHaveLength(1);
  });

  it('symbol có feed không bị lấy giá định kỳ nhưng vẫn kiểm nến', async () => {
    const { repo, st, calls, make } = setup({ priceFeed: { has: s => s === 'BTCUSDT', subscribe: () => () => {} } });
    const { w, events } = make();
    repo.create({ ...base, symbol: 'BTCUSDT' }, T);
    w.start();
    await w.idle();
    await w.poll();
    expect(calls).toHaveLength(0);
    st.now = T + 63;
    st.candles.BTCUSDT = [bar(T, 95, 105)];
    await w.check();
    expect(events).toHaveLength(1);
  });

  it('giá trước quá cũ so với lúc đặt mức → không coi là cắt mức', async () => {
    const { repo, st, make } = setup();
    const { w, events } = make();
    repo.create({ ...base, price: 500 }, T);
    w.start();
    st.price.INJUSDT = 90;
    await w.poll();
    st.now = T + 600;
    repo.create({ ...base, price: 100 }, T + 598); // giá đã ở 110 lúc đặt
    st.price.INJUSDT = 110;
    await w.poll();
    expect(events).toHaveLength(0);
  });

  it('stop → hết timer, không báo nữa', async () => {
    vi.useFakeTimers();
    try {
      const { repo, calls, make } = setup({ pollMs: 1000 });
      const { w } = make();
      repo.create(base, T);
      w.start();
      await vi.advanceTimersByTimeAsync(2500);
      expect(calls.length).toBeGreaterThan(0);
      w.stop();
      const n = calls.length;
      await vi.advanceTimersByTimeAsync(200_000);
      expect(calls).toHaveLength(n);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
