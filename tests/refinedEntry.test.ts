import { afterEach, describe, expect, it } from 'vitest';
import type { Candle, ProgressEvent, RefinedTrade } from '@wca/shared';
import { openDb, type Db } from '../apps/server/src/db/index.ts';
import {
  advanceRefined,
  DEFAULT_REFINED_OPTIONS,
  formatRefined,
  startRefined,
  summarizeRefined,
  type RefinedAlert,
} from '../apps/server/src/alerts/refinedEntry.ts';
import { RefinedTradeRepo } from '../apps/server/src/alerts/refinedTradeRepo.ts';
import { AlertRepo } from '../apps/server/src/alerts/alertRepo.ts';
import { AlertWatcher } from '../apps/server/src/alerts/alertWatcher.ts';
import { SetupHistoryRepo } from '../apps/server/src/alerts/setupHistoryRepo.ts';

const T = 1_700_000_040; // chia hết cho 60
const opts = DEFAULT_REFINED_OPTIONS;
const k = (i: number, open: number, high: number, low: number, close: number): Candle => ({ time: T + i * 60, open, high, low, close, volume: 1 });

const LONG: RefinedAlert = {
  id: 1,
  analysisId: 'a1',
  symbol: 'BTCUSDT',
  setupIndex: 0,
  direction: 'LONG',
  entryLow: 99,
  entryHigh: 101,
  stopLoss: 90,
  takeProfits: [110, 130],
  validUntil: T + 10 * 86400,
};
const SHORT: RefinedAlert = { ...LONG, direction: 'SHORT', entryLow: 99, entryHigh: 101, stopLoss: 110, takeProfits: [90, 70] };

const run = (alert: RefinedAlert, candles: Candle[], trade = startRefined(alert, T, T), nowSec = (candles.at(-1)?.time ?? T) + 60, o = opts) =>
  advanceRefined(trade, alert, candles, o, nowSec);

// Nến tín hiệu LONG: xanh, râu chạm vùng → entry 100.5, SL 99.5·(1−0.02%)
const SIGNAL = k(1, 100, 100.8, 99.5, 100.5);
const SL = 99.5 * (1 - 0.0002);
const RISK = 100.5 - SL;
const RISK_PCT = (RISK / 100.5) * 100;
const FEE_R = 0.02 / RISK_PCT;

describe('refinedEntry: chờ tín hiệu', () => {
  it('vào ở nến 1m xanh đầu tiên có râu chạm vùng; tính SL/target theo SL mới', () => {
    const { trade, events } = run(LONG, [k(0, 101, 101.5, 100, 100.2), SIGNAL]);
    expect(events).toEqual(['entry']);
    expect(trade.status).toBe('OPEN');
    expect(trade.entryPrice).toBe(100.5);
    expect(trade.entryAt).toBe(T + 120);
    expect(trade.stopLoss).toBeCloseTo(SL, 10);
    expect(trade.target1).toBeCloseTo(100.5 + 2 * RISK, 10);
    expect(trade.targetWeight).toBe(0.7);
    expect(trade.runnerTarget).toBe(130);
    expect(trade.runnerR).toBeCloseTo((130 - 100.5) / RISK, 1);
  });

  it('SHORT: nến đỏ có râu chạm vùng; SL = đỉnh + buffer', () => {
    const { trade } = run(SHORT, [k(1, 100, 100.5, 99.2, 99.5)]);
    expect(trade.status).toBe('OPEN');
    expect(trade.stopLoss).toBeCloseTo(100.5 * 1.0002, 10);
    expect(trade.target1).toBeCloseTo(99.5 - 2 * (100.5 * 1.0002 - 99.5), 10);
  });

  it('nến xanh không chạm vùng → bỏ qua', () => {
    const { trade, events } = run(LONG, [k(1, 101.5, 102.5, 101.2, 102)]);
    expect(events).toEqual([]);
    expect(trade.status).toBe('WATCHING');
    expect(trade.checkedUntil).toBe(T + 60);
  });

  it('chạm SL gốc trước tín hiệu → SL_FIRST', () => {
    const { trade } = run(LONG, [k(1, 95, 96, 89, 95.5), SIGNAL]);
    expect(trade).toMatchObject({ status: 'SKIPPED', skippedReason: 'SL_FIRST' });
  });

  it('chạm TP1 gốc trước tín hiệu → MISSED_TP1', () => {
    const { trade } = run(LONG, [k(1, 105, 111, 104, 106), SIGNAL]);
    expect(trade).toMatchObject({ status: 'SKIPPED', skippedReason: 'MISSED_TP1' });
  });

  it('quá REFINED_MAX_WAIT_H → TIMEOUT', () => {
    const { trade } = run(LONG, [k(1, 102, 103, 101.5, 102.5), k(6 * 60, 100, 100.8, 99.5, 100.5)]);
    expect(trade).toMatchObject({ status: 'SKIPPED', skippedReason: 'TIMEOUT', exitAt: T + 6 * 3600 });
  });

  it('hết hạn mà không có nến (sàn lỗi) → vẫn kết thúc sau thời gian chờ', () => {
    expect(run(LONG, [], undefined, T + 6 * 3600 + 30).trade.status).toBe('WATCHING');
    expect(run(LONG, [], undefined, T + 6 * 3600 + 601).trade).toMatchObject({ status: 'SKIPPED', skippedReason: 'TIMEOUT' });
  });

  it('validUntil sớm hơn thời gian chờ → huỷ theo validUntil', () => {
    const { trade } = run({ ...LONG, validUntil: T + 120 }, [k(1, 102, 103, 101.5, 102.5), k(2, 100, 100.8, 99.5, 100.5)]);
    expect(trade).toMatchObject({ status: 'SKIPPED', skippedReason: 'TIMEOUT', exitAt: T + 120 });
  });

  it('R:R tới TP1 < 1 → không vào, chờ nến sau; hết giờ ghi LOW_RR', () => {
    const near: RefinedAlert = { ...LONG, takeProfits: [101.5, 130] };
    const wide = k(1, 99.2, 101.2, 99, 101); // risk ≈ 2 → R:R TP1 ≈ 0.25
    const r1 = run(near, [wide]);
    expect(r1.trade.status).toBe('WATCHING');
    const r2 = run(near, [wide, k(6 * 60, 100, 100.5, 100, 100.2)]);
    expect(r2.trade).toMatchObject({ status: 'SKIPPED', skippedReason: 'LOW_RR' });
  });

  it('REFINED_MIN_SL_PCT: SL quá hẹp → không vào', () => {
    const { trade } = run(LONG, [SIGNAL], undefined, T + 120, { ...opts, minSlPct: 2 });
    expect(trade.status).toBe('WATCHING');
  });
});

describe('refinedEntry: quản lý lệnh 70% @2R · 15% @5R · 15% TP cuối', () => {
  const T1 = 100.5 + 2 * RISK;

  it('chạm 2R → chốt 70%, SL về entry; runner về entry → 1.4R − phí', () => {
    const r = run(LONG, [SIGNAL, k(2, 100.6, 102.6, 100.6, 102), k(3, 102, 102.2, 100.4, 100.6)]);
    expect(r.events).toEqual(['entry', 'target1', 'closed']);
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'BE', exitPrice: 100.5, target1At: T + 120 });
    expect(r.trade.grossR).toBeCloseTo(1.4, 4);
    expect(r.trade.realizedR).toBeCloseTo(1.4 - FEE_R, 3);
    expect(r.trade.pnlPct).toBeCloseTo(1.4 * RISK_PCT - 0.02, 3);
  });

  it('SL về entry chỉ áp dụng từ nến sau nến chạm 2R', () => {
    const r = run(LONG, [SIGNAL, k(2, 100.6, 102.6, 100.45, 102)]);
    expect(r.trade.status).toBe('RUNNER');
  });

  it('nến chạm cả SL và 2R → SL trước: −1R − phí', () => {
    const r = run(LONG, [SIGNAL, k(2, 100.5, T1 + 0.1, SL - 0.1, 100)]);
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'SL' });
    expect(r.trade.realizedR).toBeCloseTo(-1 - FEE_R, 3);
  });

  it('nến tín hiệu không tính chạm mục tiêu', () => {
    const r = run(LONG, [k(1, 100, T1 + 1, 99.5, 100.5)]);
    expect(r.trade.status).toBe('OPEN');
  });

  it('chạm đủ 3 nấc (2R, rồi 5R + TP cuối cùng nến) → 0.7·2 + 0.15·5 + 0.15·R(TP cuối)', () => {
    const r = run(LONG, [SIGNAL, k(2, 101, 103, 101, 102.8), k(3, 103, 131, 103, 129)]);
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'RUNNER_TP', exitPrice: 130 });
    expect(r.events).toEqual(['entry', 'target1', 'target2', 'closed']);
    expect(r.trade.grossR).toBeCloseTo(1.4 + 0.75 + 0.15 * ((130 - 100.5) / RISK), 3);
  });

  it('chạm 5R → chốt 15%, SL giữ ở entry; về entry → 2.15R − phí', () => {
    const open = run(LONG, [SIGNAL, k(2, 101, 103, 101, 102.8), k(3, 103, 106, 103, 105)]);
    expect(open.events).toEqual(['entry', 'target1', 'target2']);
    expect(open.trade).toMatchObject({ status: 'RUNNER', midR: 5, midWeight: 0.15, midAt: T + 180 });
    expect(formatRefined(open.trade, 'target2')).toMatch(/\[shadow\].*chạm 5R.*chốt 15%, còn 15% → TP cuối/);
    const r = run(LONG, [k(4, 105, 105, 100.4, 100.6)], open.trade);
    expect(r.events).toEqual(['closed']);
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'BE' });
    expect(r.trade.grossR).toBeCloseTo(2.15, 4);
    expect(r.trade.realizedR).toBeCloseTo(2.15 - FEE_R, 3);
  });

  it('một nến chạm cả 3 nấc → chốt lần lượt trong nến đó', () => {
    const r = run(LONG, [SIGNAL, k(2, 101, 131, 100.6, 129)]);
    expect(r.events).toEqual(['entry', 'target1', 'target2', 'closed']);
    expect(r.trade.grossR).toBeCloseTo(1.4 + 0.75 + 0.15 * ((130 - 100.5) / RISK), 3);
  });

  it('SHORT: nấc giữa nằm dưới entry, chạm 5R chốt 15%', () => {
    const r = run(SHORT, [k(1, 100, 100.5, 99.2, 99.5), k(2, 99.4, 99.4, 93, 94)]);
    expect(r.events).toEqual(['entry', 'target1', 'target2']);
    expect(r.trade.midTarget!).toBeLessThan(r.trade.target1!);
    expect(r.trade.grossR).toBeCloseTo(2.15, 4);
  });

  it('TP cuối giữa 2R và 5R → không có nấc giữa, 30% ở TP cuối', () => {
    const r = run({ ...LONG, takeProfits: [102, 104] }, [SIGNAL, k(2, 101, 103, 101, 102.8), k(3, 103, 107, 103, 106)]);
    expect(r.events).toEqual(['entry', 'target1', 'closed']);
    expect(r.trade.midTarget).toBeUndefined();
    expect(r.trade.grossR).toBeCloseTo(1.4 + 0.3 * ((104 - 100.5) / RISK), 3);
  });

  it('REFINED_MID_WEIGHT=0 → như cách 70/30; lệnh 70/30 đang mở vẫn chạy tiếp theo mục tiêu đã lưu', () => {
    const off = { ...opts, midWeight: 0 };
    const head = [SIGNAL, k(2, 101, 103, 101, 102.8)];
    const tail = [k(3, 103, 131, 103, 129)];
    const expected = 1.4 + 0.3 * ((130 - 100.5) / RISK);
    const v1 = run(LONG, [...head, ...tail], undefined, undefined, off);
    expect(v1.events).toEqual(['entry', 'target1', 'closed']);
    expect(v1.trade.grossR).toBeCloseTo(expected, 3);
    const opened = run(LONG, head, undefined, undefined, off).trade;
    const resumed = run(LONG, tail, opened);
    expect(resumed.events).toEqual(['closed']);
    expect(resumed.trade.grossR).toBeCloseTo(expected, 3);
  });

  it('nấc giữa chiếm hết phần còn lại → đóng lệnh tại 5R', () => {
    const r = run(LONG, [SIGNAL, k(2, 101, 106, 101, 105)], undefined, undefined, { ...opts, midWeight: 0.5 });
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'TARGET_FULL', midWeight: 0.3 });
    expect(r.trade.grossR).toBeCloseTo(1.4 + 1.5, 4);
  });

  it('TP cuối không xa hơn 2R → chốt 100% tại 2R', () => {
    const r = run({ ...LONG, takeProfits: [102, 102.2] }, [SIGNAL, k(2, 101, 103, 101, 102.8)]);
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'TARGET_FULL', targetWeight: 1 });
    expect(r.trade.grossR).toBeCloseTo(2, 4);
  });

  it('hết 72h → đóng theo giá đóng nến cuối', () => {
    const last = 2 + 72 * 60 - 1; // nến cuối trước hạn (entryAt = T + 120)
    const r = run(LONG, [SIGNAL, k(2, 100.6, 101, 100.2, 100.8), k(last, 100.9, 101.2, 100.7, 101)]);
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'TIMEOUT', exitPrice: 101, exitAt: T + 120 + 72 * 3600 });
    expect(r.trade.grossR).toBeCloseTo((101 - 100.5) / RISK, 4);
  });

  it('chạy từng phần (qua restart) cho cùng kết quả với chạy một lần', () => {
    const candles = [k(0, 101, 101.5, 100, 100.2), SIGNAL, k(2, 101, 103, 101, 102.8), k(3, 103, 106, 103, 105), k(4, 102, 102.2, 100.4, 100.6)];
    const once = run(LONG, candles).trade;
    let t = startRefined(LONG, T, T);
    for (let i = 0; i < candles.length; i++) t = advanceRefined(t, LONG, candles.slice(0, i + 1), opts, candles[i]!.time + 60).trade;
    expect({ ...t, updatedAt: 0 }).toEqual({ ...once, updatedAt: 0 });
  });

  it('formatRefined: tin vào / chạm 2R / đóng có [shadow]; huỷ → không báo', () => {
    const entered = run(LONG, [SIGNAL]).trade;
    expect(formatRefined(entered, 'entry')).toMatch(/\[shadow\].*vào @ 100\.5.*70% @.*\(2R\).*15% @.*\(5R\).*15% → 130/);
    const closed = run(LONG, [SIGNAL, k(2, 100.6, 102.6, 100.6, 102), k(3, 102, 102.2, 100.4, 100.6)]).trade;
    expect(formatRefined(closed, 'closed')).toMatch(/runner về hoà vốn.*\+1\.\d\dR/);
    expect(formatRefined({ ...entered, status: 'SKIPPED' }, 'skipped')).toBeNull();
  });
});

describe('summarizeRefined', () => {
  it('tính Exp, PF, DD, bỏ top 3 trên lệnh đã đóng theo thứ tự vào', () => {
    const mk = (i: number, r: number): RefinedTrade => ({ ...startRefined({ ...LONG, id: i }, T, T), status: 'CLOSED', entryAt: T + i, realizedR: r });
    const s = summarizeRefined([mk(1, -1), mk(2, -1), mk(3, 3), mk(4, -1), mk(5, 1), mk(6, 2), { ...startRefined(LONG, T, T), status: 'SKIPPED', skippedReason: 'SL_FIRST' }]);
    expect(s).toMatchObject({ sessions: 7, closed: 6, skipped: 1, wins: 3, losses: 3, winRate: 50, totalR: 3, avgR: 0.5, profitFactor: 2, maxDrawdownR: 2, avgRExTop3: -1 });
    expect(s.skippedByReason).toEqual({ SL_FIRST: 1 });
  });
});

describe('AlertWatcher + entry tinh chỉnh (shadow)', () => {
  let db: Db;
  afterEach(() => db?.close());

  function setup(refinedOn: boolean) {
    db = openDb(':memory:');
    const alertRepo = new AlertRepo(db);
    const historyRepo = new SetupHistoryRepo(db);
    const refinedRepo = new RefinedTradeRepo(db);
    const messages: string[] = [];
    const events: ProgressEvent[] = [];
    let candles: Candle[] = [];
    let now = (T + 600) * 1000;
    const watcher = new AlertWatcher({
      repo: alertRepo,
      historyRepo,
      ...(refinedOn ? { refined: { repo: refinedRepo, options: opts, notify: true } } : {}),
      klines: { getKlines: async () => ({ candles }) },
      isCrypto: () => true,
      getRecord: () => null,
      maxAgeH: 72,
      sender: { sendMessage: async (_c: string, text: string) => void messages.push(text) },
      destinationOf: () => ({ chatId: '1' }),
      now: () => now,
    });
    watcher.subscribe(e => events.push(e));
    alertRepo.replaceAndInsert(
      'BTCUSDT',
      'a1',
      [{ analysisId: 'a1', symbol: 'BTCUSDT', setupIndex: 0, direction: 'LONG', entryType: 'LIMIT', tf: '15m', entryLow: 99, entryHigh: 101, stopLoss: 90, takeProfits: [110, 130], validUntil: T + 86400, armedAt: T }],
      T,
    );
    return {
      alertRepo,
      historyRepo,
      refinedRepo,
      messages,
      events,
      watcher,
      setCandles: (c: Candle[]) => (candles = c),
      setNow: (sec: number) => (now = sec * 1000),
    };
  }

  const CANDLES = [k(0, 102, 102, 99.8, 100), SIGNAL, k(2, 100.6, 102.6, 100.6, 102), k(3, 102, 102.2, 100.4, 100.6)];

  it('alert khớp → canh nến đảo chiều, vào, chốt 2R, đóng; lưu bảng riêng và báo đúng một lần', async () => {
    const h = setup(true);
    h.setCandles(CANDLES);
    await h.watcher.check();
    await h.watcher.idle();
    const alert = h.alertRepo.armed().length ? null : h.alertRepo.listInTrade('BTCUSDT')[0];
    expect(alert?.status).toBe('TRIGGERED');
    const t = h.refinedRepo.get(alert!.id);
    expect(t).toMatchObject({ status: 'CLOSED', exitReason: 'BE', entryPrice: 100.5 });
    expect(h.events.filter(e => e.kind === 'refined').map(e => (e as { event: string }).event)).toEqual(['entry', 'target1', 'closed']);
    const shadow = h.messages.filter(m => m.includes('[shadow]'));
    expect(shadow).toHaveLength(3);

    // Kiểm lại cùng loạt nến (restart / vòng sau) → không báo trùng
    h.setNow(T + 660);
    await h.watcher.check();
    await h.watcher.idle();
    expect(h.messages.filter(m => m.includes('[shadow]'))).toHaveLength(3);
    // Setup gốc không bị ảnh hưởng
    expect(h.historyRepo.getByAlertId(alert!.id)?.status).toBe('OPEN');
  });

  it('phiên đang canh sống qua restart: watcher mới tiếp tục từ checkedUntil', async () => {
    const h = setup(true);
    h.setCandles(CANDLES.slice(0, 1));
    h.setNow(T + 60);
    await h.watcher.check();
    const id = h.alertRepo.listInTrade('BTCUSDT')[0]!.id;
    expect(h.refinedRepo.get(id)).toMatchObject({ status: 'WATCHING', checkedUntil: T });

    const w2 = new AlertWatcher({
      repo: h.alertRepo,
      refined: { repo: h.refinedRepo, options: opts, notify: false },
      klines: { getKlines: async () => ({ candles: CANDLES }) },
      isCrypto: () => true,
      getRecord: () => null,
      maxAgeH: 72,
      now: () => (T + 600) * 1000,
    });
    await w2.check();
    expect(h.refinedRepo.get(id)).toMatchObject({ status: 'CLOSED', exitReason: 'BE' });
  });

  it('REFINED_ENTRY tắt → không tạo phiên, tin gốc giữ nguyên', async () => {
    const on = setup(true);
    on.setCandles(CANDLES);
    await on.watcher.check();
    await on.watcher.idle();
    const baseOn = on.messages.filter(m => !m.includes('[shadow]'));
    db.close();

    const off = setup(false);
    off.setCandles(CANDLES);
    await off.watcher.check();
    await off.watcher.idle();
    expect(off.refinedRepo.list()).toEqual([]);
    expect(off.messages).toEqual(baseOn);
  });
});

describe('refinedEntry: hết giờ khi runner đang chạy', () => {
  it('runner hết 72h sau khi chốt 5R → 2.15R + 0.15·R(giá đóng)', () => {
    const RISK2 = 100.5 - 99.5 * (1 - 0.0002);
    const last = 2 + 72 * 60 - 1;
    const r = advanceRefined(
      startRefined(LONG, T, T),
      LONG,
      [SIGNAL, k(2, 101, 103, 101, 102.8), k(last, 105, 106, 104, 105)],
      opts,
      T + last * 60 + 60,
    );
    expect(r.trade).toMatchObject({ status: 'CLOSED', exitReason: 'TIMEOUT', exitPrice: 105 });
    expect(r.trade.grossR).toBeCloseTo(2.15 + 0.15 * ((105 - 100.5) / RISK2), 4);
  });
});
