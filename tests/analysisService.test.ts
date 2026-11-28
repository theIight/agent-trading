import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { tfSeconds, type AnalysisSubmissionInput, type Candle, type ProgressEvent, type RunnerId } from '@wca/shared';
import { openDb } from '../apps/server/src/db/index.ts';
import { AnalysisRepo } from '../apps/server/src/analysis/repo.ts';
import { AnalysisService } from '../apps/server/src/analysis/service.ts';
import { KlineService } from '../apps/server/src/market/klineService.ts';
import type { FetchKlinesParams, MarketDataProvider } from '../apps/server/src/market/provider.ts';
import type { AgentRunHooks, AgentRunRequest, AgentRunner, AgentRunOutcome } from '../apps/server/src/runner/types.ts';

// Dữ liệu giả: nến kết thúc từ 1 ngày trước → mọi nến đều đã đóng.
const END = Math.floor(Date.now() / 1000) - 86400;
class FakeProvider implements MarketDataProvider {
  name = 'fake';
  maxLimit = 1500;
  async fetchKlines(p: FetchKlinesParams): Promise<Candle[]> {
    const step = tfSeconds(p.tf);
    const last = END - (END % step);
    return Array.from({ length: p.limit }, (_, i) => ({
      time: last - (p.limit - 1 - i) * step,
      open: 100, high: 110, low: 90, close: 100, volume: 1,
    }));
  }
}

type Behavior = (req: AgentRunRequest, hooks: AgentRunHooks, service: AnalysisService) => Promise<AgentRunOutcome>;

class FakeRunner implements AgentRunner {
  readonly label: string;
  readonly supportsScreenshot = true;
  readonly supportsBookmap = true;
  service!: AnalysisService;
  lastReq: AgentRunRequest | null = null;
  constructor(
    private behavior: Behavior,
    readonly id: RunnerId = 'claude-code',
    private available = true,
  ) {
    this.label = `fake-${id}`;
  }
  availability() {
    return this.available ? { available: true } : { available: false, reason: 'không cài' };
  }
  async listModels() {
    return [{ id: 'm1', label: 'M1' }];
  }
  run(req: AgentRunRequest, hooks: AgentRunHooks) {
    this.lastReq = req;
    return this.behavior(req, hooks, this.service);
  }
}

function setup(behavior: Behavior, provider: MarketDataProvider = new FakeProvider()) {
  const db = openDb(':memory:');
  const repo = new AnalysisRepo(db);
  const klines = new KlineService(db, provider, 0);
  const runner = new FakeRunner(behavior);
  const service = new AnalysisService(repo, klines, runner, {
    maxTfs: 4,
    barsPerTf: 300,
    screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wca-')),
    validationBars: 300,
  });
  runner.service = service;
  const events: ProgressEvent[] = [];
  service.subscribe(e => events.push(e));
  return { service, repo, events };
}

const lastH4 = () => {
  const s = tfSeconds('4h');
  return END - (END % s);
};

function submission(over: Partial<AnalysisSubmissionInput> = {}): AnalysisSubmissionInput {
  return {
    symbol: 'BTCUSDT', primaryTf: '4h', schematic: 'ACCUMULATION', currentPhase: 'C', bias: 'BULLISH', confidence: 0.7,
    summary: 'Tích luỹ 4H sau SC, Spring đã test với volume thấp; khung 1D vẫn trong range lớn, 5m xác nhận LPS.',
    topDown: [
      { tf: '1d', role: 'HTF', bias: 'BULLISH', note: 'Range lớn, đáy SC giữ vững' },
      { tf: '4h', role: 'PRIMARY', bias: 'BULLISH', note: 'Spring + test volume thấp' },
      { tf: '5m', role: 'LTF', bias: 'BULLISH', note: 'LPS với volume cạn dần' },
    ],
    events: [{ type: 'SC', tf: '4h', time: lastH4() - 20 * 14400, price: 90 }],
    tradePlan: {
      decision: 'ENTER',
      reason: 'LPS xác nhận trên khung 5m',
      setups: [{ name: 'Long LPS', direction: 'LONG', entryType: 'MARKET', tf: '5m', trigger: 'LPS', entryLow: 100, entryHigh: 100, stopLoss: 95, takeProfits: [110] }],
    },
    ...over,
  };
}

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise(r => setTimeout(r, 5));
  }
};

/** Nến tới `end` của từng khung; close riêng theo khung. `m1` = null → sàn không trả được nến 1m. */
class RefProvider implements MarketDataProvider {
  name = 'ref';
  maxLimit = 1500;
  constructor(private m1: { close: number; lastOpen: number } | null) {}
  async fetchKlines(p: FetchKlinesParams): Promise<Candle[]> {
    const step = tfSeconds(p.tf);
    if (p.tf === '1m' && !this.m1) throw new Error('không có 1m');
    // Khung > 1m: nến cuối đóng trước END (nến đang chạy đã bỏ).
    const last = p.tf === '1m' ? this.m1!.lastOpen : END - (END % step) - step;
    const close = p.tf === '1m' ? this.m1!.close : 100;
    return Array.from({ length: p.limit }, (_, i) => ({
      time: last - (p.limit - 1 - i) * step,
      open: close, high: 110, low: 90, close, volume: 1,
    }));
  }
}

describe('giá hiện tại lấy từ nến 1m đã đóng (không theo khung chính)', () => {
  const h4Close = END - (END % 14400);
  const m1Open = END - (END % 60);
  const run = async (provider: MarketDataProvider) => {
    const infos: { lastClose: number | null; lastCloseTime: number | null }[] = [];
    const { service, repo } = setup(async (req, _hooks, svc) => {
      infos.push(await svc.getRequest(req.analysisId));
      const r = await svc.submit(req.analysisId, submission({ events: [{ type: 'SC', tf: '4h', time: h4Close - 20 * 14400, price: 90 }] }));
      expect(r).toMatchObject({ ok: true });
      return { ok: true, durationMs: 1 };
    }, provider);
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: ['1d', '5m'] });
    await waitFor(() => repo.get(rec.id)?.status === 'DONE');
    return { info: infos[0]!, result: repo.get(rec.id)!.result! };
  };

  it('giá 1m đã rời vùng entry → MARKET thành LIMIT, ENTER thành WAIT_FOR_SETUP dù close 4h nằm trong vùng', async () => {
    const { info, result } = await run(new RefProvider({ close: 108, lastOpen: m1Open }));
    expect(info).toMatchObject({ lastClose: 108, lastCloseTime: m1Open + 60 });
    expect(result.tradePlan).toMatchObject({ decision: 'WAIT_FOR_SETUP', setups: [{ entryType: 'LIMIT' }] });
    expect(result.asOf).toBe(m1Open + 60);
  });

  it('giá 1m đã vượt stopLoss → bỏ setup', async () => {
    const { result } = await run(new RefProvider({ close: 94, lastOpen: m1Open }));
    expect(result.tradePlan).toMatchObject({ decision: 'STAND_ASIDE', setups: [] });
  });

  it('không lấy được 1m → close khung chính', async () => {
    const { info, result } = await run(new RefProvider(null));
    expect(info).toMatchObject({ lastClose: 100, lastCloseTime: h4Close });
    expect(result.tradePlan?.decision).toBe('ENTER');
    expect(result.asOf).toBe(h4Close);
  });

  it('nến 1m cũ hơn khung chính (cache) → close khung chính', async () => {
    const { info } = await run(new RefProvider({ close: 94, lastOpen: h4Close - 3600 }));
    expect(info).toMatchObject({ lastClose: 100, lastCloseTime: h4Close });
  });
});

describe('AnalysisService', () => {
  it('từ chối lựa chọn khung không hợp lệ', () => {
    const { service } = setup(async () => ({ ok: true }));
    expect(() => service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: ['4h'] })).toThrow(/trùng/);
    expect(() => service.start({ symbol: 'BTCUSDT', primaryTf: '2h', contextTfs: [] })).toThrow(/không hỗ trợ/);
  });

  it('luồng đầy đủ: agent nộp sai → bị từ chối → nộp lại đúng → DONE + phát sự kiện', async () => {
    const { service, repo, events } = setup(async (req, hooks, svc) => {
      hooks.onStep('Đọc nến 1d');
      expect(req.plan.map(p => p.tf)).toEqual(['1d', '4h', '5m']);
      const info = await svc.getRequest(req.analysisId);
      expect(info).toMatchObject({ primaryTf: '4h', lastClose: 100, minRiskReward: 2 });
      const bad = await svc.submit(req.analysisId, submission({ topDown: [{ tf: '4h', role: 'PRIMARY', bias: 'BULLISH' }] }));
      expect(bad.ok).toBe(false);
      const good = await svc.submit(req.analysisId, submission());
      expect(good.ok).toBe(true);
      return { ok: true, costUsd: 0, durationMs: 1000 };
    });
    const rec = service.start({ symbol: 'btcusdt', primaryTf: '4h', contextTfs: ['5m', '1d'] });
    expect(rec.tfs).toEqual(['1d', '4h', '5m']);
    await waitFor(() => repo.get(rec.id)?.status === 'DONE');
    const done = repo.get(rec.id)!;
    expect(done.result?.action).toMatchObject({ type: 'LONG', riskReward: 2 });
    expect(done.result?.tradePlan).toMatchObject({ decision: 'ENTER', setups: [{ riskReward: 2 }] });
    expect(done.result?.asOf).toBe(lastH4() + 14400); // dữ liệu giả: nến 4h đóng muộn hơn nến 1m → lấy giờ đóng nến 4h
    expect(events.some(e => e.kind === 'step' && e.message.includes('bị từ chối'))).toBe(true);
    expect(events.some(e => e.kind === 'result' && e.record.status === 'DONE')).toBe(true);
  });

  it('agent kết thúc mà không nộp → FAILED', async () => {
    const { service, repo } = setup(async () => ({ ok: true, resultText: 'Không đủ dữ liệu' }));
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '1h', contextTfs: [] });
    await waitFor(() => repo.get(rec.id)?.status === 'FAILED');
    expect(repo.get(rec.id)!.error).toContain('chưa nộp');
  });

  it('chạy tuần tự và hủy được job đang chạy', async () => {
    const order: string[] = [];
    const { service, repo } = setup(async (req, hooks) => {
      order.push(req.analysisId);
      await new Promise<void>(resolve => hooks.signal.addEventListener('abort', () => resolve()));
      return { ok: false, error: 'Đã hủy' };
    });
    const a = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [] });
    const b = service.start({ symbol: 'BTCUSDT', primaryTf: '1h', contextTfs: [] });
    await waitFor(() => order.length === 1);
    expect(service.cancel(b.id)).toBe(true); // hủy job đang chờ
    expect(repo.get(b.id)!.status).toBe('CANCELED');
    expect(service.cancel(a.id)).toBe(true); // hủy job đang chạy
    await waitFor(() => repo.get(a.id)?.status === 'CANCELED');
    expect(order).toEqual([a.id]);
  });

  it('nộp không kèm analysisId (Claude Code tương tác) → tạo bản ghi mới', async () => {
    const { service, repo } = setup(async () => ({ ok: true }));
    const res = await service.submit(undefined, submission());
    expect(res.ok).toBe(true);
    if (res.ok) {
      const rec = repo.get(res.analysisId)!;
      expect(rec.status).toBe('DONE');
      expect(rec.tfs).toEqual(['1d', '4h', '5m']);
    }
  });

  it('chọn runner theo request, ghi runner/model vào bản ghi; runner không bật / không khả dụng → lỗi', async () => {
    const db = openDb(':memory:');
    const repo = new AnalysisRepo(db);
    const klines = new KlineService(db, new FakeProvider(), 0);
    const done: Behavior = async () => ({ ok: false, error: 'stop' });
    const claude = new FakeRunner(done, 'claude-code');
    const agy = new FakeRunner(done, 'agy');
    const service = new AnalysisService(repo, klines, [claude, agy], {
      maxTfs: 4, barsPerTf: 300, screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wca-')), defaultRunner: 'agy',
    });
    expect(service.defaultRunnerId).toBe('agy');
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [], model: 'gemini-4-argon-high' });
    await waitFor(() => repo.get(rec.id)?.status === 'FAILED');
    expect(repo.get(rec.id)).toMatchObject({ runner: 'agy', model: 'gemini-4-argon-high' });
    expect(agy.lastReq?.model).toBe('gemini-4-argon-high');
    expect(claude.lastReq).toBeNull();

    const rec2 = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [], runner: 'claude-code' });
    await waitFor(() => repo.get(rec2.id)?.status === 'FAILED');
    expect(claude.lastReq?.model).toBeUndefined();

    expect(() => service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [], runner: 'gpt' })).toThrow(/không được bật/);
    expect(() => service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [], model: 'x; rm -rf /' })).toThrow(/model không hợp lệ/);
    const off = new AnalysisService(repo, klines, [new FakeRunner(done, 'agy', false)], { maxTfs: 4, barsPerTf: 300, screenshotDir: os.tmpdir() });
    expect(() => off.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [] })).toThrow(/không khả dụng/);
    const infos = await service.runnerInfos();
    expect(infos.map(i => [i.id, i.available, i.models.length])).toEqual([['claude-code', true, 1], ['agy', true, 1]]);
  });

  it('có analysisId: thiếu symbol/primaryTf → server điền + warning; sai → lỗi; không có analysisId → lỗi', async () => {
    const { service, repo } = setup(async (req, _hooks, svc) => {
      const { symbol: _s, ...noSymbol } = submission();
      const wrong = await svc.submit(req.analysisId, { ...noSymbol, symbol: 'ETHUSDT' });
      expect(wrong.ok).toBe(false);
      const { primaryTf: _p, ...noBoth } = noSymbol;
      const res = await svc.submit(req.analysisId, noBoth);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.warnings[0]).toBe('Server điền symbol, primaryTf từ yêu cầu phân tích');
      return { ok: true, durationMs: 1 };
    });
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: ['1d', '5m'] });
    await waitFor(() => repo.get(rec.id)?.status === 'DONE');
    expect(repo.get(rec.id)?.result?.symbol).toBe('BTCUSDT');
    const { symbol: _s2, ...noSymbol } = submission();
    expect((await service.submit(undefined, noSymbol)).ok).toBe(false);
  });
});

describe('AnalysisService — hàng đợi theo runner (parallelRunners)', () => {
  function multi(parallel: boolean) {
    const db = openDb(':memory:');
    const repo = new AnalysisRepo(db);
    const klines = new KlineService(db, new FakeProvider(), 0);
    const started: string[] = [];
    const wait: Behavior = async (req, hooks) => {
      started.push(req.analysisId);
      await new Promise<void>(resolve => hooks.signal.addEventListener('abort', () => resolve()));
      return { ok: false, error: 'Đã hủy' };
    };
    const claude = new FakeRunner(wait, 'claude-code');
    const agy = new FakeRunner(wait, 'agy');
    const service = new AnalysisService(repo, klines, [claude, agy], {
      maxTfs: 4, barsPerTf: 300, screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wca-')), parallelRunners: parallel,
    });
    const start = (runner: RunnerId) => service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [], runner });
    return { service, repo, started, start };
  }

  it('runner khác nhau chạy đồng thời, cùng runner chạy nối tiếp; huỷ runner A không ảnh hưởng runner B', async () => {
    const { service, repo, started, start } = multi(true);
    const a1 = start('claude-code');
    const b1 = start('agy');
    const a2 = start('claude-code');
    await waitFor(() => started.length === 2);
    expect(started).toEqual([a1.id, b1.id]);
    expect(service.queueSnapshot()).toEqual({ running: [a1.id, b1.id], queued: [a2.id] });
    expect(service.cancel(a1.id)).toBe(true);
    await waitFor(() => started.length === 3);
    expect(started[2]).toBe(a2.id);
    expect(repo.get(b1.id)!.status).toBe('RUNNING');
    service.cancel(a2.id);
    service.cancel(b1.id);
    await waitFor(() => !service.isBusy());
  });

  it('parallelRunners=false → 1 job/lần cho mọi runner', async () => {
    const { service, started, start } = multi(false);
    const a1 = start('claude-code');
    const b1 = start('agy');
    await waitFor(() => started.length === 1);
    await new Promise(r => setTimeout(r, 30));
    expect(started).toEqual([a1.id]);
    expect(service.queueSnapshot()).toEqual({ running: [a1.id], queued: [b1.id] });
    service.cancel(a1.id);
    await waitFor(() => started.length === 2);
    service.cancel(b1.id);
    await waitFor(() => !service.isBusy());
  });
});

describe('AnalysisService — chế độ auto scan', () => {
  const htfTopDown = [
    { tf: '1w', role: 'HTF', bias: 'NEUTRAL', note: 'Range tuần lớn, chưa phá biên' },
    { tf: '1d', role: 'PRIMARY', bias: 'NEUTRAL', note: 'Giữa range ngày, Phase B' },
    { tf: '4h', role: 'LTF', bias: 'NEUTRAL', note: 'Sóng nhỏ trong range, volume thấp' },
  ] as const;
  const htfSubmission = (watchPlan?: unknown) =>
    submission({
      primaryTf: '1d',
      schematic: 'UNCLEAR',
      currentPhase: null,
      bias: 'NEUTRAL',
      confidence: 0.4,
      events: [],
      topDown: htfTopDown.map(t => ({ ...t })),
      tradePlan: { decision: 'STAND_ASIDE', reason: 'Giá lơ lửng giữa range, chờ test biên', reconsiderWhen: 'Giá về 92 rồi có test volume thấp', setups: [] },
      ...(watchPlan ? { watchPlan } : {}),
    } as Partial<AnalysisSubmissionInput>);
  const wp = {
    decision: 'WATCH',
    reason: 'Giữa range ngày, chờ giá test biên dưới quanh 92 với volume thấp.',
    triggers: [
      { kind: 'ZONE_TOUCH', low: 92, high: 93, side: 'LONG', note: 'Test biên dưới' },
      { kind: 'ZONE_TOUCH', low: 60, high: 61, side: 'LONG', note: 'quá xa' },
    ],
    invalidations: [{ kind: 'CLOSE_BELOW', price: 89, closeTf: '4h', note: '' }],
  };

  it('htf-scan: thiếu watchPlan → từ chối; có watchPlan → lọc mức quá xa, lưu mode/auto; getRequest báo mode', async () => {
    const { service, repo } = setup(async (req, _hooks, svc) => {
      expect(req.mode).toBe('htf-scan');
      const info = await svc.getRequest(req.analysisId);
      expect(info).toMatchObject({ mode: 'htf-scan', watchMaxDistPct: 12 });
      const missing = await svc.submit(req.analysisId, htfSubmission());
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.errors.join(' ')).toContain('watchPlan');
      const ok = await svc.submit(req.analysisId, htfSubmission(wp));
      expect(ok.ok).toBe(true);
      return { ok: true, costUsd: 0.42 };
    });
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '1d', contextTfs: ['1w', '4h'], mode: 'htf-scan', auto: { laneId: 'claude' } });
    await waitFor(() => repo.get(rec.id)?.status === 'DONE');
    await waitFor(() => repo.get(rec.id)?.costUsd !== undefined);
    const done = repo.get(rec.id)!;
    expect(done).toMatchObject({ mode: 'htf-scan', auto: { laneId: 'claude' }, costUsd: 0.42 });
    expect(done.result?.watchPlan?.triggers.map(t => t.low)).toEqual([92]);
    expect(done.result?.warnings.some(w => w.includes('cách giá hiện tại'))).toBe(true);
  });

  it('standard: watchPlan bị bỏ kèm warning', async () => {
    const { service, repo } = setup(async (req, _hooks, svc) => {
      expect((await svc.submit(req.analysisId, { ...submission(), watchPlan: wp })).ok).toBe(true);
      return { ok: true };
    });
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: ['1d', '5m'] });
    await waitFor(() => repo.get(rec.id)?.status === 'DONE');
    const done = repo.get(rec.id)!;
    expect(done.result?.watchPlan).toBeUndefined();
    expect(done.result?.warnings).toContain('Bỏ watchPlan: chỉ dùng ở chế độ htf-scan');
  });

  it('ltf-followup: bối cảnh vào request của runner và get_analysis_request', async () => {
    let ctx: unknown;
    const { service, repo } = setup(async (req, _hooks, svc) => {
      expect(req.followupContext).toBe('Bối cảnh HTF thử');
      ctx = (await svc.getRequest(req.analysisId)).followupContext;
      return { ok: false, error: 'stop' };
    });
    const rec = service.start({
      symbol: 'BTCUSDT', primaryTf: '1h', contextTfs: ['4h', '15m', '1m'], mode: 'ltf-followup', followupContext: 'Bối cảnh HTF thử', auto: { laneId: 'claude', planId: 1, triggerId: 2 },
    });
    await waitFor(() => repo.get(rec.id)?.status === 'FAILED');
    expect(ctx).toBe('Bối cảnh HTF thử');
    expect(repo.get(rec.id)).toMatchObject({ mode: 'ltf-followup', auto: { laneId: 'claude', planId: 1, triggerId: 2 } });
    expect(() => service.start({ symbol: 'BTCUSDT', primaryTf: '1h', contextTfs: [], mode: 'weird' })).toThrow(/Chế độ/);
  });
});

describe('AnalysisService — lỗi hết hạn mức', () => {
  it('runner báo hết hạn mức → FAILED kèm errorKind RATE_LIMIT + retryAt; lỗi thường → không', async () => {
    const reset = Math.floor(Date.now() / 1000) + 7200;
    const { service, repo } = setup(async () => ({ ok: false, error: `Claude AI usage limit reached|${reset}` }));
    const rec = service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [] });
    await waitFor(() => repo.get(rec.id)?.status === 'FAILED');
    expect(repo.get(rec.id)).toMatchObject({ errorKind: 'RATE_LIMIT', retryAt: reset * 1000 });

    const other = setup(async () => ({ ok: false, error: 'Quá thời gian 300s' }));
    const r2 = other.service.start({ symbol: 'BTCUSDT', primaryTf: '4h', contextTfs: [] });
    await waitFor(() => other.repo.get(r2.id)?.status === 'FAILED');
    expect(other.repo.get(r2.id)!.errorKind).toBeUndefined();
  });
});
