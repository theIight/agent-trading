import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AnalysisRecord, Candle, ProgressEvent, ReconsiderTrigger } from '@wca/shared';
import { analysisSubmissionSchema, reanalysisTtlSec, SUBMISSION_EXAMPLE } from '@wca/shared';
import { AnalysisRepo } from '../apps/server/src/analysis/repo.ts';
import type { StartInput } from '../apps/server/src/analysis/service.ts';
import { buildApp } from '../apps/server/src/app.ts';
import { config } from '../apps/server/src/config.ts';
import { openDb } from '../apps/server/src/db/index.ts';
import type { GetKlinesOptions } from '../apps/server/src/market/klineService.ts';
import { ReanalysisRepo } from '../apps/server/src/reanalysis/repo.ts';
import { ReanalysisWatcher } from '../apps/server/src/reanalysis/watcher.ts';
import { buildUserPrompt } from '../apps/server/src/runner/prompt.ts';
import type { AgentRunner } from '../apps/server/src/runner/types.ts';
import { validateReconsiderTriggers } from '../apps/server/src/validate/watchPlan.ts';

const T0 = Date.UTC(2026, 11, 31, 10, 0) / 1000;
const MIN = 60;
const TRIGGERS: ReconsiderTrigger[] = [
  { kind: 'ZONE_TOUCH', low: 5.65, high: 6, side: 'LONG', note: 'Spring rồi CHoCH lên trên 1m' },
  { kind: 'CLOSE_ABOVE', low: 7.82, high: 7.82, closeTf: '15m', side: 'LONG', note: '' },
];
const bar = (time: number, o: number, h: number, l: number, c: number): Candle => ({ time, open: o, high: h, low: l, close: c, volume: 1 });

function source(over: Partial<AnalysisRecord> = {}, triggers: ReconsiderTrigger[] | undefined = TRIGGERS): AnalysisRecord {
  return {
    id: 'src', symbol: 'MAGMAUSDT', primaryTf: '1m', tfs: ['4h', '1h', '15m', '1m'], runner: 'agy', model: 'gemini-x', status: 'DONE', createdAt: T0 * 1000,
    result: {
      bias: 'NEUTRAL', currentPhase: 'A', schematic: 'UNCLEAR', asOf: T0,
      tradePlan: { decision: 'STAND_ASIDE', reason: 'Giá lơ lửng', reconsiderWhen: 'Về 5.65–6.00', reconsiderTriggers: triggers, setups: [] },
    } as unknown as AnalysisRecord['result'],
    ...over,
  };
}

function harness(opts: { db?: ReturnType<typeof openDb>; records?: Map<string, AnalysisRecord>; orderflow?: boolean; startError?: string } = {}) {
  const db = opts.db ?? openDb(':memory:');
  const repo = new ReanalysisRepo(db);
  const records = opts.records ?? new Map([['src', source()]]);
  const inputs: StartInput[] = [];
  const candles = new Map<string, Candle[]>();
  const failing = new Set<string>();
  const notes: string[] = [];
  const events: ProgressEvent[] = [];
  const clock = { now: T0 };
  let listener: ((e: ProgressEvent) => void) | null = null;
  const watcher = new ReanalysisWatcher({
    repo,
    analyses: {
      start(input) {
        if (opts.startError) throw new Error(opts.startError);
        inputs.push(input);
        const rec: AnalysisRecord = { id: `new${records.size}`, symbol: input.symbol, primaryTf: String(input.primaryTf), tfs: [], status: 'RUNNING', createdAt: clock.now * 1000, reanalysisOf: input.reanalysisOf };
        records.set(rec.id, rec);
        return rec;
      },
      subscribe(l) {
        listener = l;
        return () => {
          listener = null;
        };
      },
    },
    getRecord: id => records.get(id) ?? null,
    klines: {
      getKlines: async (o: GetKlinesOptions) => {
        if (failing.has(o.symbol)) throw new Error('sàn lỗi');
        return { candles: (candles.get(o.tf) ?? []).slice(-(o.limit ?? 500)) };
      },
    },
    hasOrderflow: () => opts.orderflow ?? true,
    notify: html => {
      notes.push(html);
    },
    now: () => clock.now * 1000,
    log: () => {},
  });
  watcher.subscribe(e => events.push(e));
  const finish = async (id: string, over: Partial<AnalysisRecord>) => {
    const rec = { ...records.get(id)!, ...over };
    records.set(id, rec);
    listener?.({ kind: 'result', analysisId: id, record: rec });
    await watcher.idle();
  };
  return { db, repo, records, watcher, inputs, candles, failing, notes, events, clock, finish };
}

describe('validateReconsiderTriggers', () => {
  const kinds = (ts: ReconsiderTrigger[], ref = 7) => validateReconsiderTriggers(ts, ref).triggers.map(t => [t.kind, t.low, t.high, t.closeTf]);
  it('giữ vùng 5.65–6.00 khi giá quanh 7 (auto scan sẽ loại)', () => {
    expect(kinds(TRIGGERS)).toEqual([['ZONE_TOUCH', 5.65, 6, undefined], ['CLOSE_ABOVE', 7.82, 7.82, '15m']]);
  });
  it('bỏ quá xa, quá rộng, sai phía, vùng đang chứa giá; CLOSE_* thiếu khung → 1h', () => {
    const side = 'LONG' as const;
    expect(
      kinds([
        { kind: 'ZONE_TOUCH', low: 4, high: 4.1, side, note: '' },
        { kind: 'ZONE_TOUCH', low: 5.2, high: 6, side, note: '' },
        { kind: 'CLOSE_ABOVE', low: 6.5, high: 6.5, side, note: '' },
        { kind: 'ZONE_TOUCH', low: 6.9, high: 7.1, side, note: '' },
        { kind: 'CLOSE_BELOW', low: 6.4, high: 6.4, side: 'SHORT', note: '' },
      ]),
    ).toEqual([['CLOSE_BELOW', 6.4, 6.4, '1h']]);
  });
});

it('hạn canh theo khung chính', () => {
  expect((['1m', '5m', '15m', '1h', '4h', '1d'] as const).map(tf => reanalysisTtlSec(tf) / 86400)).toEqual([1, 1, 3, 3, 7, 7]);
});

describe('ReanalysisWatcher', () => {
  it('râu nến 1m chạm vùng → phân tích lại đúng khung / runner / model / order flow của bản gốc, một lần', async () => {
    const h = harness({ records: new Map([['src', source({ orderflowSource: 'binance' })]]) });
    const w = h.watcher.arm('src');
    expect(w).toMatchObject({ status: 'ARMED', expiresAt: T0 + 86400, tfs: ['4h', '1h', '15m', '1m'] });
    expect(w).not.toHaveProperty('checkedUntil');
    expect(h.watcher.arm('src').id).toBe(w.id);
    h.clock.now = T0 + 3 * MIN;
    h.candles.set('1m', [bar(T0, 7, 7, 6.9, 7), bar(T0 + MIN, 6.5, 6.6, 5.99, 6.4)]);
    await h.watcher.check();
    expect(h.inputs).toHaveLength(1);
    expect(h.inputs[0]).toMatchObject({ symbol: 'MAGMAUSDT', primaryTf: '1m', contextTfs: ['4h', '1h', '15m'], runner: 'agy', model: 'gemini-x', orderflow: true, reanalysisOf: 'src' });
    expect(h.inputs[0]!.mode).toBeUndefined();
    expect(h.inputs[0]!.followupContext).toMatch(/chạm vùng 5\.65–6 \(LONG\).*\nCần kiểm tra: Spring/);
    expect(h.watcher.get('src')).toMatchObject({ status: 'FIRED', firedTrigger: 0, newAnalysisId: 'new1' });
    await h.watcher.check();
    expect(h.inputs).toHaveLength(1);
    expect(h.notes).toHaveLength(1);
  });

  it('CLOSE_ABOVE chỉ tính nến đóng; nến đóng trước lúc bật bị bỏ', async () => {
    const h = harness();
    h.watcher.arm('src');
    h.candles.set('1m', [bar(T0 - MIN, 6, 6, 5.7, 6)]);
    h.candles.set('15m', [bar(T0 - 900, 7, 8, 7, 7.9), bar(T0, 7, 7.95, 7, 7.8)]);
    h.clock.now = T0 + 901;
    await h.watcher.check();
    expect(h.inputs).toHaveLength(0);
    h.candles.get('15m')!.push(bar(T0 + 900, 7.8, 8, 7.8, 7.83));
    h.clock.now = T0 + 1801;
    await h.watcher.check();
    expect(h.watcher.get('src')).toMatchObject({ status: 'FIRED', firedTrigger: 1, firedPrice: 7.83 });
  });

  it('hai điều kiện cùng khớp → chạy một lần, lấy điều kiện khớp sớm hơn', async () => {
    const h = harness();
    h.watcher.arm('src');
    h.candles.set('1m', [bar(T0 + 20 * MIN, 6, 6, 5.9, 6)]);
    h.candles.set('15m', [bar(T0, 7, 8, 7, 7.9)]);
    h.clock.now = T0 + 30 * MIN;
    await h.watcher.check();
    expect(h.inputs).toHaveLength(1);
    expect(h.watcher.get('src')!.firedTrigger).toBe(1);
  });

  it('huỷ → không chạy; hết hạn → EXPIRED + báo; nến đóng sau hạn không tính', async () => {
    const h = harness();
    h.watcher.arm('src');
    h.watcher.cancel('src');
    expect(() => h.watcher.cancel('src')).toThrow(/Không có phiên/);
    h.candles.set('1m', [bar(T0 + MIN, 6, 6, 5.9, 6)]);
    h.clock.now = T0 + 5 * MIN;
    await h.watcher.check();
    expect(h.inputs).toHaveLength(0);

    const w = h.watcher.arm('src');
    h.candles.set('1m', [bar(w.expiresAt, 6, 6, 5.9, 6)]);
    h.clock.now = w.expiresAt + 2 * MIN;
    await h.watcher.check();
    expect(h.watcher.get('src')!.status).toBe('EXPIRED');
    expect(h.inputs).toHaveLength(0);
    expect(h.notes.at(-1)).toMatch(/hết hạn canh/);
  });

  it('cùng mã + khung → thay phiên cũ; tối đa 10 phiên; chỉ nhận Đứng ngoài thủ công có điều kiện', () => {
    const h = harness();
    h.records.set('src2', source({ id: 'src2' }));
    h.watcher.arm('src');
    h.watcher.arm('src2');
    expect(h.watcher.get('src')!.status).toBe('REPLACED');
    for (let i = 0; i < 9; i++) {
      h.records.set(`o${i}`, source({ id: `o${i}`, symbol: `C${i}USDT` }));
      h.watcher.arm(`o${i}`);
    }
    h.records.set('x', source({ id: 'x', symbol: 'XUSDT' }));
    expect(() => h.watcher.arm('x')).toThrow(/tối đa 10/);
    h.records.set('src3', source({ id: 'src3' }));
    expect(h.watcher.arm('src3').status).toBe('ARMED');
    h.records.set('old', source({ id: 'old' }, []));
    delete (h.records.get('old')!.result!.tradePlan as Partial<{ reconsiderTriggers: unknown }>).reconsiderTriggers;
    expect(() => h.watcher.arm('old')).toThrow(/phân tích lại một lần/);
    h.records.set('auto', source({ id: 'auto', auto: { laneId: 'claude' } }));
    expect(() => h.watcher.arm('auto')).toThrow(/auto scan/);
    expect(() => h.watcher.arm('none')).toThrow(/Không tìm thấy/);
  });

  it('restart: khớp lúc server tắt được kiểm bù, không chạy trùng; FIRED chưa tạo phân tích → chạy tiếp', async () => {
    const a = harness();
    const w = a.watcher.arm('src');
    const b = harness({ db: a.db, records: a.records });
    b.clock.now = T0 + 3600;
    b.candles.set('1m', [bar(T0 + 10 * MIN, 6, 6, 5.9, 6), bar(T0 + 59 * MIN, 7, 7, 7, 7)]);
    await b.watcher.check();
    expect(b.inputs).toHaveLength(1);
    const c = harness({ db: a.db, records: a.records });
    c.watcher.recover();
    await c.watcher.check();
    expect(c.inputs).toHaveLength(0);
    a.db.prepare(`UPDATE reanalysis_watches SET new_analysis_id = NULL WHERE id = ?`).run(w.id);
    c.watcher.recover();
    expect(c.inputs).toHaveLength(1);
  });

  it('restart giữa lúc phân tích lại → FAILED + báo', () => {
    const h = harness();
    const w = h.watcher.arm('src');
    h.repo.fire(w.id, 0, 6, T0);
    h.records.set('n', source({ id: 'n', status: 'FAILED', error: 'Server khởi động lại' }));
    h.repo.setNewAnalysis(w.id, 'n');
    h.watcher.recover();
    expect(h.watcher.get('src')).toMatchObject({ status: 'FAILED', note: 'Server khởi động lại' });
    expect(h.notes).toHaveLength(1);
  });

  it('hết hạn mức → chạy lại đúng một lần lúc mở lại; lần hai lỗi → FAILED', async () => {
    const h = harness();
    const stop = h.watcher.start();
    h.watcher.arm('src');
    h.candles.set('1m', [bar(T0 + MIN, 6, 6, 5.9, 6)]);
    h.clock.now = T0 + 5 * MIN;
    await h.watcher.check();
    const limit = { status: 'FAILED', error: 'limit', errorKind: 'RATE_LIMIT', retryAt: (T0 + 1800) * 1000 } as const;
    await h.finish('new1', limit);
    expect(h.watcher.get('src')).toMatchObject({ status: 'FIRED', retryAt: T0 + 1920 });
    h.clock.now = T0 + 1900;
    await h.watcher.check();
    expect(h.inputs).toHaveLength(1);
    h.clock.now = T0 + 1980;
    await h.watcher.check();
    expect(h.inputs).toHaveLength(2);
    expect(h.watcher.get('src')).toMatchObject({ newAnalysisId: 'new2' });
    await h.finish('new2', limit);
    expect(h.watcher.get('src')!.status).toBe('FAILED');
    await h.watcher.check();
    expect(h.inputs).toHaveLength(2);
    stop();
  });

  it('kết quả mới → DONE; không còn order flow → chạy không có + ghi chú; không khởi chạy được → FAILED', async () => {
    const records = new Map([['src', source({ orderflowSource: 'binance' })]]);
    const h = harness({ orderflow: false, records });
    const stop = h.watcher.start();
    h.watcher.arm('src');
    h.candles.set('1m', [bar(T0 + MIN, 6, 6, 5.9, 6)]);
    h.clock.now = T0 + 5 * MIN;
    await h.watcher.check();
    expect(h.inputs[0]!.orderflow).toBeUndefined();
    expect(h.notes[0]).toMatch(/không có order flow/);
    await h.finish('new1', { status: 'DONE' });
    expect(h.watcher.get('src')).toMatchObject({ status: 'DONE', newAnalysisId: 'new1' });
    expect(h.events.map(e => (e.kind === 'reanalysis_watch' ? e.watch.status : e.kind))).toEqual(['ARMED', 'FIRED', 'DONE']);
    stop();

    const f = harness({ startError: 'agy không khả dụng' });
    f.watcher.arm('src');
    f.candles.set('1m', [bar(T0 + MIN, 6, 6, 5.9, 6)]);
    f.clock.now = T0 + 5 * MIN;
    await f.watcher.check();
    expect(f.watcher.get('src')).toMatchObject({ status: 'FAILED', note: 'agy không khả dụng' });
  });

  describe('tự canh tiếp', () => {
    /** Bật chuỗi, khớp lần đầu ở T0+5m, trả về kết quả lần 1. */
    async function chain(over: Partial<AnalysisRecord> = {}) {
      const h = harness();
      const stop = h.watcher.start();
      h.watcher.arm('src', true);
      h.candles.set('1m', [bar(T0 + MIN, 6, 6, 5.9, 6)]);
      h.clock.now = T0 + 5 * MIN;
      await h.watcher.check();
      h.clock.now += 2 * MIN;
      const NEXT: ReconsiderTrigger[] = [{ kind: 'ZONE_TOUCH', low: 5, high: 5.1, side: 'LONG', note: '' }];
      const aside = (id: string) => ({ ...source({ id, reanalysisOf: h.records.get(id)!.reanalysisOf, createdAt: h.records.get(id)!.createdAt }, NEXT), ...over });
      return { h, stop, aside };
    }
    const decided = (rec: AnalysisRecord, decision: string) => ({ ...rec, result: { ...rec.result!, tradePlan: { ...rec.result!.tradePlan!, decision } } }) as AnalysisRecord;

    it('vẫn đứng ngoài → canh điều kiện mới, giữ hạn; khớp sớm thì chờ đủ 15 phút rồi chạy đúng 1 lần', async () => {
      const { h, stop, aside } = await chain();
      await h.finish('new1', aside('new1'));
      expect(h.watcher.get('src')!.status).toBe('DONE');
      expect(h.watcher.get('new1')).toMatchObject({ status: 'ARMED', runNo: 2, autoContinue: true, expiresAt: T0 + 86400, triggers: [{ low: 5, high: 5.1 }] });
      h.candles.set('1m', [bar(T0 + 8 * MIN, 5.2, 5.2, 5.05, 5.1)]);
      h.clock.now = T0 + 10 * MIN;
      await h.watcher.check();
      expect(h.inputs).toHaveLength(1);
      expect(h.watcher.get('new1')).toMatchObject({ status: 'FIRED', retryAt: T0 + 20 * MIN });
      h.watcher.recover();
      expect(h.inputs).toHaveLength(1);
      h.clock.now = T0 + 20 * MIN;
      await h.watcher.check();
      await h.watcher.check();
      expect(h.inputs).toHaveLength(2);
      expect(h.inputs[1]).toMatchObject({ primaryTf: '1m', contextTfs: ['4h', '1h', '15m'], runner: 'agy', model: 'gemini-x', reanalysisOf: 'new1' });
      // Chờ giãn cách không tính là lượt chạy lại sau hạn mức.
      await h.finish('new2', { status: 'FAILED', error: 'limit', errorKind: 'RATE_LIMIT' });
      expect(h.watcher.get('new1')).toMatchObject({ status: 'FIRED', retryAt: T0 + 80 * MIN });
      stop();
    });

    it('dừng + báo khi có setup, hết điều kiện, đủ 5 lần, hết hạn, có phiên khác, lỗi, bị huỷ', async () => {
      const cases: [string, RegExp, (c: Awaited<ReturnType<typeof chain>>) => Partial<AnalysisRecord>][] = [
        ['setup chờ', /setup chờ entry/, c => decided(c.aside('new1'), 'WAIT_FOR_SETUP')],
        ['setup ngay', /setup vào ngay/, c => decided(c.aside('new1'), 'ENTER')],
        ['không điều kiện', /không có điều kiện/, c => ({ ...c.aside('new1'), result: source({}, []).result })],
        ['đủ lần', /đủ 5 lần/, c => (c.h.db.exec(`UPDATE reanalysis_watches SET run_no = 5`), c.aside('new1'))],
        ['hết hạn', /hết hạn canh/, c => ((c.h.clock.now = T0 + 86400), c.aside('new1'))],
        ['phiên khác', /phiên canh khác/, c => (c.h.records.set('src2', source({ id: 'src2' })), c.h.watcher.arm('src2'), c.aside('new1'))],
        ['lỗi', /dừng tự canh: agent lỗi/, () => ({ status: 'FAILED', error: 'agent lỗi' })],
        ['huỷ phân tích', /đã bị huỷ/, () => ({ status: 'CANCELED' })],
      ];
      for (const [name, msg, make] of cases) {
        const c = await chain();
        await c.h.finish('new1', make(c));
        expect(c.h.watcher.get('new1'), name).toBeNull();
        expect(c.h.notes.at(-1), name).toMatch(msg);
        c.stop();
      }
    });

    it('huỷ: lúc chờ giãn cách → CANCELED; lúc phân tích đang chạy → chạy nốt, không canh tiếp', async () => {
      const a = await chain();
      await a.h.finish('new1', a.aside('new1'));
      a.h.candles.set('1m', [bar(T0 + 8 * MIN, 5.2, 5.2, 5.05, 5.1)]);
      a.h.clock.now = T0 + 10 * MIN;
      await a.h.watcher.check();
      expect(a.h.watcher.cancel('new1').status).toBe('CANCELED');
      a.h.clock.now = T0 + 30 * MIN;
      await a.h.watcher.check();
      expect(a.h.inputs).toHaveLength(1);
      a.stop();

      const b = await chain();
      expect(b.h.watcher.cancel('src')).toMatchObject({ status: 'FIRED', autoContinue: false });
      await b.h.finish('new1', b.aside('new1'));
      expect(b.h.watcher.get('src')!.status).toBe('DONE');
      expect(b.h.watcher.get('new1')).toBeNull();
      b.stop();
    });

    it('không bật → chỉ một lần; đổi được khi đang canh; server tắt lúc có kết quả → canh tiếp, không trùng', async () => {
      const h = harness();
      expect(h.watcher.arm('src')).toMatchObject({ autoContinue: false, runNo: 1 });
      expect(h.watcher.arm('src', true).autoContinue).toBe(true);
      const { h: c, stop, aside } = await chain();
      stop();
      c.records.set('new1', aside('new1'));
      c.watcher.recover();
      c.watcher.recover();
      expect(c.repo.byStatus('ARMED').map(w => w.analysisId)).toEqual(['new1']);

      const one = await chain();
      one.h.watcher.arm('src', false);
      await one.h.finish('new1', one.aside('new1'));
      expect(one.h.watcher.get('new1')).toBeNull();
      one.stop();
    });
  });

  it('một mã lỗi nến không chặn mã khác', async () => {
    const h = harness();
    h.records.set('bad', source({ id: 'bad', symbol: 'BADUSDT' }));
    h.failing.add('BADUSDT');
    h.watcher.arm('bad');
    h.watcher.arm('src');
    h.candles.set('1m', [bar(T0 + MIN, 6, 6, 5.9, 6)]);
    h.clock.now = T0 + 5 * MIN;
    await h.watcher.check();
    expect(h.watcher.get('src')!.status).toBe('FIRED');
    expect(h.watcher.get('bad')!.status).toBe('ARMED');
  });
});

it('prompt có lý do chạy lại chỉ khi là phân tích lại', () => {
  const req = { analysisId: 'a', symbol: 'MAGMAUSDT', primaryTf: '1m' as const, plan: [], barsPerTf: 300, hasScreenshot: false, followupContext: 'Điều kiện vừa khớp: X' };
  expect(buildUserPrompt({ ...req, reanalysis: true })).toMatch(/PHÂN TÍCH LẠI[\s\S]*Điều kiện vừa khớp: X/);
  expect(buildUserPrompt(req)).not.toMatch(/PHÂN TÍCH LẠI/);
});

it('bản nộp không có reconsiderTriggers vẫn qua schema (mặc định rỗng)', () => {
  const { reconsiderTriggers: _r, ...tradePlan } = SUBMISSION_EXAMPLE.tradePlan;
  expect(analysisSubmissionSchema.parse({ ...SUBMISSION_EXAMPLE, tradePlan }).tradePlan.reconsiderTriggers).toEqual([]);
});

it('API bật / xem / huỷ canh; bản ghi giữ reanalysisOf', async () => {
  const db = openDb(':memory:');
  const repo = new AnalysisRepo(db);
  const src = source();
  repo.create({ ...src, status: 'RUNNING' });
  repo.finish(src.id, 'DONE', { result: src.result });
  repo.create({ ...src, id: 'child', reanalysisOf: 'src' });
  expect(repo.get('child')!.reanalysisOf).toBe('src');
  const runner: AgentRunner = {
    id: 'claude-code', label: 'x', supportsScreenshot: false, supportsBookmap: false,
    availability: () => ({ available: true }), listModels: async () => [], run: async () => ({ ok: false }),
  };
  const { app } = await buildApp({
    config: { ...config, autoscan: false, telegramBotToken: undefined, telegramChatId: undefined, volAggSymbols: [], liqSymbols: [] },
    db, runners: [runner], logger: false, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wca-re-')), orderflow: false, priceAlerts: false,
  });
  const url = '/api/analyses/src/watch';
  expect((await app.inject({ method: 'GET', url })).json()).toEqual({ watch: null });
  expect((await app.inject({ method: 'POST', url })).json().watch).toMatchObject({ status: 'ARMED', symbol: 'MAGMAUSDT' });
  expect((await app.inject({ method: 'POST', url, payload: { autoContinue: true } })).json().watch.autoContinue).toBe(true);
  expect((await app.inject({ method: 'POST', url, payload: { tf: '4h' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'DELETE', url })).json().watch.status).toBe('CANCELED');
  expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: '/api/analyses/none/watch' })).statusCode).toBe(404);
  await app.close();
});
