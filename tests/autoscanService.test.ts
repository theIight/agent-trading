import { describe, expect, it } from 'vitest';
import type { AnalysisRecord, AnalysisResult, Candle, ProgressEvent, WatchPlan } from '@wca/shared';
import { openDb } from '../apps/server/src/db/index.ts';
import type { StartInput } from '../apps/server/src/analysis/service.ts';
import { AutoscanRepo } from '../apps/server/src/autoscan/autoscanRepo.ts';
import { AutoscanService } from '../apps/server/src/autoscan/scheduler.ts';
import type { GetKlinesOptions } from '../apps/server/src/market/klineService.ts';
import { AlertRepo } from '../apps/server/src/alerts/alertRepo.ts';
import { alertsFromRecord } from '../apps/server/src/alerts/alertLogic.ts';

const T0 = Date.UTC(2026, 10, 18, 0, 2); // 00:02 UTC
const LANES = [
  { id: 'claude', runner: 'claude-code' as const },
  { id: 'agy-argon-medium', runner: 'agy' as const, model: 'gemini-4-argon-medium' },
];

function harness(opts: { now?: number; maxLtfPerDay?: number; cooldownMin?: number; retryDelayMs?: number; startError?: string } = {}) {
  const db = openDb(':memory:');
  const repo = new AutoscanRepo(db);
  let now = opts.now ?? T0;
  const records = new Map<string, AnalysisRecord>();
  const inputs: StartInput[] = [];
  const listeners = new Set<(e: ProgressEvent) => void>();
  const candles = new Map<string, Candle[]>();
  const notes: string[] = [];
  let n = 0;
  const analyses = {
    start(input: StartInput): AnalysisRecord {
      if (opts.startError) throw new Error(opts.startError);
      inputs.push(input);
      const id = `a${++n}`;
      const rec: AnalysisRecord = {
        id,
        symbol: input.symbol,
        primaryTf: String(input.primaryTf),
        tfs: [],
        status: 'RUNNING',
        createdAt: now,
        runner: String(input.runner),
        ...(input.mode ? { mode: input.mode as AnalysisRecord['mode'] } : {}),
        ...(input.auto ? { auto: input.auto } : {}),
      };
      records.set(id, rec);
      return rec;
    },
    subscribe(l: (e: ProgressEvent) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const svc = new AutoscanService({
    repo,
    analyses,
    getRecord: id => records.get(id) ?? null,
    klines: { getKlines: async (o: GetKlinesOptions) => ({ candles: candles.get(o.tf) ?? [] }) },
    lanes: LANES,
    symbols: ['BTCUSDT'],
    scanMinuteUtc: 2,
    hasOrderflow: () => true,
    maxLtfPerDay: opts.maxLtfPerDay ?? 4,
    cooldownMin: opts.cooldownMin ?? 60,
    htfRerunMax: 1,
    retryDelayMs: opts.retryDelayMs ?? 5,
    notify: html => {
      notes.push(html);
    },
    now: () => now,
    log: () => {},
  });
  /** Phân tích kết thúc: cập nhật bản ghi + phát sự kiện `result`. */
  const finish = async (id: string, status: AnalysisRecord['status'], watchPlan?: WatchPlan, extra: Partial<AnalysisRecord> = {}) => {
    const rec = records.get(id)!;
    const result =
      status === 'DONE'
        ? ({
            id, bias: 'BULLISH', currentPhase: 'C', schematic: 'REACCUMULATION', confidence: 0.6, summary: 'HTF tóm tắt',
            topDown: [], ranges: [], levels: [], events: [], phases: [], scenarios: [], tfs: [], asOf: Math.floor(now / 1000) - 120, warnings: [],
            createdAt: now, action: { type: 'WAIT' }, ...(watchPlan ? { watchPlan } : {}),
          } as unknown as AnalysisResult)
        : undefined;
    const next: AnalysisRecord = { ...rec, status, finishedAt: now, ...(result ? { result } : {}), ...(status === 'FAILED' ? { error: 'agent lỗi' } : {}), ...extra };
    records.set(id, next);
    // Đã start() → qua subscribe như thật; chưa start() → gọi thẳng.
    if (listeners.size) for (const l of listeners) l({ kind: 'result', analysisId: id, record: next });
    else if (next.mode === 'htf-scan') await svc.onHtfResult(next);
    else if (next.mode === 'ltf-followup') await svc.onLtfResult(next);
    await svc.idle();
  };
  return {
    db, repo, svc, inputs, records, candles, notes, finish,
    setNow: (ms: number) => {
      now = ms;
    },
    get now() {
      return now;
    },
  };
}

const sec = (ms: number) => Math.floor(ms / 1000);
const bar = (time: number, o: number, h: number, l: number, c: number): Candle => ({ time, open: o, high: h, low: l, close: c, volume: 1 });
const WATCH: WatchPlan = {
  decision: 'WATCH',
  reason: 'Chờ giá test biên dưới range ngày với volume thấp',
  triggers: [
    { kind: 'ZONE_TOUCH', low: 92, high: 93, side: 'LONG', note: 'Test Spring' },
    { kind: 'CLOSE_ABOVE', low: 105, high: 105, closeTf: '1h', side: 'LONG', note: 'JAC' },
  ],
  invalidations: [{ kind: 'CLOSE_BELOW', price: 88, closeTf: '4h', note: '' }],
};

describe('AutoscanService', () => {
  it('quét HTF cho mọi lane cùng lúc, đúng runner/model/khung/chế độ', async () => {
    const h = harness();
    await h.svc.scanAll();
    expect(h.inputs).toHaveLength(2);
    expect(h.inputs[0]).toMatchObject({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: ['1w', '1d'], runner: 'claude-code', mode: 'htf-scan', auto: { laneId: 'claude' } });
    expect(h.inputs[1]).toMatchObject({ runner: 'agy', model: 'gemini-4-argon-medium', auto: { laneId: 'agy-argon-medium' } });
    expect(h.repo.plansOfDay('claude', 'BTCUSDT', '2026-11-18').map(p => p.status)).toEqual(['PENDING']);
  });

  it('HTF DONE → kế hoạch ACTIVE; trigger chạm → LTF có bối cảnh; trigger thứ hai trong cooldown → bỏ qua', async () => {
    const h = harness();
    await h.svc.scanAll();
    await h.finish('a1', 'DONE', WATCH);
    const plan = h.repo.planByHtf('a1')!;
    expect(plan).toMatchObject({ status: 'ACTIVE', decision: 'WATCH' });
    expect(plan.triggers.map(t => [t.role, t.kind, t.status])).toEqual([
      ['TRIGGER', 'ZONE_TOUCH', 'ARMED'],
      ['TRIGGER', 'CLOSE_ABOVE', 'ARMED'],
      ['INVALIDATION', 'CLOSE_BELOW', 'ARMED'],
    ]);
    // Lane agy chưa xong → không ảnh hưởng lane claude.
    expect(h.repo.planByHtf('a2')!.status).toBe('PENDING');

    const act = plan.activeAt!;
    h.setNow(T0 + 10 * 60_000);
    h.candles.set('1m', [bar(act + 60, 95, 95, 94, 94), bar(act + 120, 94, 94, 92.5, 93)]);
    await h.svc.check();
    const fired = h.repo.getPlan(plan.id)!.triggers[0]!;
    expect(fired).toMatchObject({ status: 'FIRED', firedPrice: 93, ltfAnalysisId: 'a3' });
    const ltf = h.inputs[2]!;
    expect(ltf).toMatchObject({ primaryTf: '1h', contextTfs: ['4h', '15m', '1m'], runner: 'claude-code', mode: 'ltf-followup', orderflow: true });
    expect(ltf.auto).toEqual({ laneId: 'claude', planId: plan.id, triggerId: fired.id });
    expect(ltf.followupContext).toContain('chạm vùng 92–93 (LONG) tại 93');
    expect(h.notes.at(-1)).toContain('⚡ [claude] BTCUSDT');
    expect(h.repo.dayUsage('claude', 'BTCUSDT', '2026-11-18')).toMatchObject({ ltfRuns: 1 });

    // CLOSE_ABOVE kích hoạt 20 phút sau → cooldown 60 phút → bỏ qua, không chạy LTF.
    h.setNow(T0 + 30 * 60_000);
    const hourStart = Math.floor(act / 3600) * 3600;
    h.candles.set('1h', [bar(hourStart, 100, 107, 99, 106)]);
    await h.svc.check();
    const t2 = h.repo.getPlan(plan.id)!.triggers[1]!;
    expect(t2).toMatchObject({ status: 'FIRED', skipReason: expect.stringContaining('cooldown') });
    expect(h.inputs).toHaveLength(3);
    expect(h.notes.at(-1)).toContain('bỏ qua');
  });

  it('hết quota ngày → bỏ qua', async () => {
    const h = harness({ maxLtfPerDay: 0 });
    await h.svc.scanAll();
    await h.finish('a1', 'DONE', WATCH);
    const act = h.repo.planByHtf('a1')!.activeAt!;
    h.candles.set('1m', [bar(act + 60, 93, 93, 92, 92)]);
    await h.svc.check();
    expect(h.repo.planByHtf('a1')!.triggers[0]!.skipReason).toContain('hết quota');
    expect(h.inputs).toHaveLength(2);
  });

  it('điều kiện huỷ → kế hoạch INVALIDATED, quét lại HTF một lần; lần huỷ thứ hai trong ngày không quét lại', async () => {
    const h = harness();
    await h.svc.scanAll();
    await h.finish('a1', 'DONE', WATCH);
    const plan = h.repo.planByHtf('a1')!;
    const h4 = Math.floor(plan.activeAt! / 14400) * 14400;
    h.candles.set('4h', [bar(h4, 92, 93, 86, 87)]);
    h.candles.set('1m', [bar(plan.activeAt! + 60, 93, 93, 92, 92)]); // trigger cũng chạm nhưng huỷ được xét trước
    await h.svc.check();
    const after = h.repo.getPlan(plan.id)!;
    expect(after.status).toBe('INVALIDATED');
    expect(after.triggers.map(t => t.status)).toEqual(['CANCELED', 'CANCELED', 'FIRED']);
    expect(h.inputs.at(-1)).toMatchObject({ mode: 'htf-scan', auto: { laneId: 'claude' } });
    expect(h.inputs).toHaveLength(3);
    const rerunPlan = h.repo.planByHtf('a3')!;
    expect(rerunPlan).toMatchObject({ status: 'PENDING', htfReruns: 1, note: 'quét lại do điều kiện huỷ' });
    expect(h.notes.at(-1)).toContain('quét lại khung lớn');

    await h.finish('a3', 'DONE', WATCH);
    const p2 = h.repo.planByHtf('a3')!;
    h.candles.set('4h', [bar(Math.floor(p2.activeAt! / 14400) * 14400, 92, 93, 86, 87)]);
    h.candles.set('1m', []);
    await h.svc.check();
    expect(h.repo.getPlan(p2.id)!.status).toBe('INVALIDATED');
    expect(h.inputs).toHaveLength(3);
    expect(h.notes.at(-1)).toContain('hết quota quét lại');
  });

  it('ANALYZE_NOW → chạy LTF ngay (tính quota)', async () => {
    const h = harness();
    await h.svc.scanAll();
    await h.finish('a2', 'DONE', { decision: 'ANALYZE_NOW', reason: 'Giá đang test LPS trên Creek 4H', triggers: [], invalidations: [] });
    expect(h.inputs[2]).toMatchObject({ runner: 'agy', model: 'gemini-4-argon-medium', mode: 'ltf-followup', auto: { laneId: 'agy-argon-medium', planId: h.repo.planByHtf('a2')!.id } });
    expect(h.inputs[2]!.auto!.triggerId).toBeUndefined();
    expect(h.inputs[2]!.followupContext).toContain('ANALYZE_NOW');
    expect(h.repo.dayUsage('agy-argon-medium', 'BTCUSDT', '2026-11-18').ltfRuns).toBe(1);
  });

  it('HTF lỗi → thử lại một lần; lỗi lần hai → báo, lane nghỉ; CANCELED → không thử lại', async () => {
    const h = harness({ retryDelayMs: 1 });
    // start() (đang chạy) → khởi động lúc 00:02 chưa có kế hoạch → chạy bù = lần quét của ngày.
    const stop = h.svc.start();
    await h.svc.idle();
    expect(h.inputs).toHaveLength(2);
    await h.finish('a1', 'FAILED');
    expect(h.repo.planByHtf('a1')).toMatchObject({ status: 'FAILED', note: 'agent lỗi' });
    await new Promise(r => setTimeout(r, 20));
    await h.svc.idle();
    expect(h.inputs).toHaveLength(3);
    expect(h.repo.planByHtf('a3')!.note).toBe('thử lại sau lỗi');
    await h.finish('a3', 'FAILED');
    await new Promise(r => setTimeout(r, 20));
    expect(h.inputs).toHaveLength(3);
    expect(h.notes.at(-1)).toContain('lane nghỉ');

    await h.finish('a2', 'CANCELED');
    await new Promise(r => setTimeout(r, 20));
    expect(h.inputs).toHaveLength(3);
    stop();
  });

  it('DONE nhưng thiếu watchPlan → FAILED', async () => {
    const h = harness({ retryDelayMs: 100_000 });
    await h.svc.scanAll();
    await h.finish('a1', 'DONE');
    expect(h.repo.planByHtf('a1')).toMatchObject({ status: 'FAILED', note: 'thiếu watchPlan' });
  });

  it('quét ngày mới → kế hoạch hôm trước SUPERSEDED, trigger EXPIRED', async () => {
    const h = harness();
    await h.svc.scanAll();
    await h.finish('a1', 'DONE', WATCH);
    h.setNow(T0 + 86_400_000);
    await h.svc.scanAll();
    const old = h.repo.planByHtf('a1')!;
    expect(old.status).toBe('SUPERSEDED');
    expect(old.triggers.every(t => t.status === 'EXPIRED')).toBe(true);
  });

  it('khởi động: chạy bù khi chưa quét hôm nay; kế hoạch PENDING mà HTF đã lỗi → xử lý', async () => {
    const h = harness({ now: T0 + 3 * 3600_000, retryDelayMs: 100_000 });
    const stop = h.svc.start();
    await h.svc.idle();
    expect(h.inputs.map(i => i.auto?.laneId)).toEqual(['claude', 'agy-argon-medium']);
    stop();

    // Lần khởi động sau: đã có kế hoạch hôm nay → không chạy bù; HTF a1 đã FAILED khi server tắt → kế hoạch FAILED.
    h.records.set('a1', { ...h.records.get('a1')!, status: 'FAILED', error: 'Server khởi động lại khi đang phân tích' });
    const stop2 = h.svc.start();
    await h.svc.idle();
    expect(h.inputs).toHaveLength(2);
    expect(h.repo.planByHtf('a1')!.status).toBe('FAILED');
    stop2();
  });

  it('runner không khởi chạy được → báo Telegram, không tạo kế hoạch', async () => {
    const h = harness({ startError: 'agy không khả dụng' });
    await h.svc.scanAll();
    expect(h.repo.plansOfDay('claude', 'BTCUSDT', '2026-11-18')).toEqual([]);
    expect(h.notes[0]).toContain('không quét được khung lớn');
  });
});

describe('AutoscanService — hết hạn mức', () => {
  const LIMIT = { error: "You've hit your limit · resets 3am (UTC)", errorKind: 'RATE_LIMIT' as const };

  it('HTF bị chặn: kế hoạch FAILED, lane tạm dừng tới giờ mở lại + 2 phút, báo một lần; hết dừng → quét lại (không tính lượt thử lại lỗi thường)', async () => {
    const h = harness();
    await h.svc.scanAll();
    const resetAt = T0 + 3 * 3600_000 - 2 * 60_000; // 03:00 UTC
    await h.finish('a1', 'FAILED', undefined, { ...LIMIT, retryAt: resetAt });
    expect(h.repo.planByHtf('a1')).toMatchObject({ status: 'FAILED', note: 'hết hạn mức' });
    const until = sec(resetAt) + 120;
    expect(h.repo.pausedUntil('claude', sec(h.now))).toBe(until);
    expect(h.repo.pausedUntil('agy-argon-medium', sec(h.now))).toBeNull();
    expect(h.notes.filter(n => n.startsWith('⏳ [claude]'))).toHaveLength(1);
    expect(h.repo.pendingDeferred()).toMatchObject([{ kind: 'HTF', laneId: 'claude', notBefore: until }]);

    // Chưa tới giờ → không chạy.
    h.setNow(T0 + 3600_000);
    await h.svc.check();
    expect(h.inputs).toHaveLength(2);
    // Hết dừng → quét lại.
    h.setNow(until * 1000 + 1000);
    await h.svc.check();
    expect(h.inputs).toHaveLength(3);
    expect(h.inputs[2]).toMatchObject({ mode: 'htf-scan', runner: 'claude-code' });
    expect(h.repo.planByHtf('a3')!.note).toBe('chạy lại sau hạn mức');
    expect(h.repo.pendingDeferred()).toEqual([]);
    // Lần này lỗi thường → vẫn còn lượt thử lại lỗi thường (đã start ở test riêng); ở đây chỉ kiểm không bị coi là RETRY.
    expect(h.repo.planByHtf('a3')!.note).not.toBe('thử lại sau lỗi');
  });

  it('không đọc được giờ mở lại → dừng limitPauseMin (60); mở lại sau hạn chót 12:00 UTC → lane nghỉ ngày đó', async () => {
    const h = harness();
    await h.svc.scanAll();
    await h.finish('a1', 'FAILED', undefined, { error: '429 RESOURCE_EXHAUSTED', errorKind: 'RATE_LIMIT' });
    expect(h.repo.pausedUntil('claude', sec(h.now))).toBe(sec(h.now) + 3600);

    await h.finish('a2', 'FAILED', undefined, { ...LIMIT, retryAt: T0 + 13 * 3600_000 });
    expect(h.repo.pendingDeferred().map(j => j.laneId)).toEqual(['claude']);
    expect(h.notes.at(-1)).toContain('không quét khung lớn hôm nay');
  });

  it('tới giờ quét mà lane đang dừng → hoãn quét HTF, không gọi agent', async () => {
    const h = harness();
    h.repo.setPause('claude', sec(T0) + 1800, 'limit', sec(T0));
    await h.svc.scanAll();
    expect(h.inputs.map(i => i.runner)).toEqual(['agy']);
    expect(h.repo.pendingDeferred()).toMatchObject([{ kind: 'HTF', laneId: 'claude' }]);
  });

  it('LTF bị chặn: hoàn quota, hoãn chạy lại một lần cho cùng trigger; chạy lại vẫn bị chặn → bỏ', async () => {
    const h = harness({ cooldownMin: 0 });
    await h.svc.scanAll();
    await h.finish('a1', 'DONE', WATCH);
    const plan = h.repo.planByHtf('a1')!;
    h.candles.set('1m', [bar(plan.activeAt! + 60, 93, 93, 92, 92)]);
    await h.svc.check();
    expect(h.inputs[2]).toMatchObject({ mode: 'ltf-followup' });
    expect(h.repo.dayUsage('claude', 'BTCUSDT', '2026-11-18').ltfRuns).toBe(1);

    await h.finish('a3', 'FAILED', undefined, { ...LIMIT, retryAt: h.now + 600_000 });
    expect(h.repo.dayUsage('claude', 'BTCUSDT', '2026-11-18').ltfRuns).toBe(0);
    const trig = plan.triggers[0]!;
    expect(h.repo.pendingDeferred()).toMatchObject([{ kind: 'LTF', planId: plan.id, triggerId: trig.id, retry: true }]);

    h.setNow(h.now + 15 * 60_000);
    h.candles.set('1m', []);
    await h.svc.check();
    expect(h.inputs[3]).toMatchObject({ mode: 'ltf-followup', auto: { laneId: 'claude', planId: plan.id, triggerId: trig.id, retry: true } });
    expect(h.repo.getTrigger(trig.id)!.ltfAnalysisId).toBe('a4');
    expect(h.notes.at(-1)).toContain('hết dừng');

    await h.finish('a4', 'FAILED', undefined, { ...LIMIT, retryAt: h.now + 600_000 });
    expect(h.repo.pendingDeferred()).toEqual([]);
    expect(h.repo.getTrigger(trig.id)!.skipReason).toContain('vẫn bị chặn');
  });

  it('trigger kích hoạt khi lane đang dừng → FIRED + hoãn LTF (chưa trừ quota); ANALYZE_NOW khi đang dừng → hoãn', async () => {
    const h = harness();
    await h.svc.scanAll();
    await h.finish('a1', 'DONE', WATCH);
    const plan = h.repo.planByHtf('a1')!;
    h.repo.setPause('claude', sec(h.now) + 900, 'limit', sec(h.now));
    h.candles.set('1m', [bar(plan.activeAt! + 60, 93, 93, 92, 92)]);
    await h.svc.check();
    const t = h.repo.getTrigger(plan.triggers[0]!.id)!;
    expect(t).toMatchObject({ status: 'FIRED', skipReason: expect.stringContaining('tạm dừng') });
    expect(h.inputs).toHaveLength(2);
    expect(h.repo.dayUsage('claude', 'BTCUSDT', '2026-11-18').ltfRuns).toBe(0);
    expect(h.repo.pendingDeferred()).toMatchObject([{ kind: 'LTF', triggerId: t.id, retry: false }]);

    h.repo.setPause('agy-argon-medium', sec(h.now) + 900, 'limit', sec(h.now));
    await h.finish('a2', 'DONE', { decision: 'ANALYZE_NOW', reason: 'Giá đang test LPS trên Creek 4H', triggers: [], invalidations: [] });
    expect(h.inputs).toHaveLength(2);
    expect(h.repo.pendingDeferred().map(j => [j.laneId, j.kind])).toEqual([['claude', 'LTF'], ['agy-argon-medium', 'LTF']]);

    h.setNow(h.now + 16 * 60_000);
    h.candles.set('1m', []);
    await h.svc.check();
    expect(h.inputs.slice(2).map(i => i.auto?.laneId)).toEqual(['claude', 'agy-argon-medium']);
    expect(h.repo.getTrigger(t.id)!.skipReason).toBeUndefined();
  });

  it('thống kê có rateLimited + pausedUntil', async () => {
    const { laneStats } = await import('../apps/server/src/autoscan/stats.ts');
    const h = harness({ now: Date.now() });
    h.db.prepare(`INSERT INTO analyses (id, symbol, primary_tf, tfs, status, created_at, mode, auto_json, error_kind) VALUES ('x', 'BTCUSDT', '1d', '[]', 'FAILED', ?, 'htf-scan', '{"laneId":"claude"}', 'RATE_LIMIT')`).run(Date.now());
    h.repo.setPause('claude', sec(Date.now()) + 600, 'limit', sec(Date.now()));
    const [claude, agy] = laneStats(h.db, LANES, 7);
    expect(claude).toMatchObject({ rateLimited: 1, pausedUntil: expect.any(Number) });
    expect(agy!.rateLimited).toBe(0);
    expect(agy!.pausedUntil).toBeUndefined();
  });
});

describe('Alert theo scope lane', () => {
  const rec = (id: string, extra: Partial<AnalysisRecord> = {}): AnalysisRecord => ({
    id, symbol: 'BTCUSDT', primaryTf: '1h', tfs: [], status: 'DONE', createdAt: 0,
    result: {
      tradePlan: {
        decision: 'WAIT_FOR_SETUP', reason: 'x', reconsiderWhen: '',
        setups: [{ name: 'L', direction: 'LONG', entryType: 'LIMIT', tf: '15m', trigger: 'LPS', triggerNote: '', entryLow: 95, entryHigh: 96, stopLoss: 90, takeProfits: [110], confidence: 0.5, rationale: '' }],
      },
    } as unknown as AnalysisResult,
    ...extra,
  });

  it('htf-scan không đặt alert; alert auto gắn scope', () => {
    expect(alertsFromRecord(rec('h', { mode: 'htf-scan', auto: { laneId: 'claude' } }), 1000, 72)).toEqual([]);
    expect(alertsFromRecord(rec('l', { mode: 'ltf-followup', auto: { laneId: 'claude' } }), 1000, 72)[0]!.scope).toBe('auto:claude');
    expect(alertsFromRecord(rec('m'), 1000, 72)[0]!.scope).toBeUndefined();
  });

  it('phân tích mới chỉ thay alert ARMED cùng scope', () => {
    const repo = new AlertRepo(openDb(':memory:'));
    const ins = (id: string, scope: string, extra: Partial<AnalysisRecord> = {}) => repo.replaceAndInsert('BTCUSDT', id, alertsFromRecord(rec(id, extra), 1000, 72), 1000, scope);
    ins('m1', 'manual');
    ins('c1', 'auto:claude', { auto: { laneId: 'claude' } });
    ins('g1', 'auto:agy', { auto: { laneId: 'agy' } });
    const r = ins('c2', 'auto:claude', { auto: { laneId: 'claude' } });
    expect(r.replaced.map(a => a.analysisId)).toEqual(['c1']);
    expect(r.inserted[0]!.scope).toBe('auto:claude');
    const r2 = ins('m2', 'manual');
    expect(r2.replaced.map(a => a.analysisId)).toEqual(['m1']);
    expect(repo.armed().map(a => a.analysisId).sort()).toEqual(['c2', 'g1', 'm2']);
  });
});
