import { tfSeconds, type AnalysisRecord, type AutoPlan, type AutoTrigger, type Candle, type ProgressEvent, type Timeframe } from '@wca/shared';
import type { StartInput } from '../analysis/service.ts';
import type { GetKlinesOptions } from '../market/klineService.ts';
import { escapeHtml, fmtPrice, fmtTime } from '../notify/telegramFormat.ts';
import type { AutoscanRepo, DeferredJob } from './autoscanRepo.ts';
import { buildFollowupContext, describeTrigger } from './context.ts';
import type { AutoLane } from './lanes.ts';
import { evalTrigger, ltfQuota, needsCatchUp, nextScanAt, scanDateOf, triggerTf } from './triggerLogic.ts';

// Auto scan: 00:02 UTC mỗi ngày quét khung lớn (htf-scan) cho mọi lane cùng lúc → kế hoạch theo dõi →
// mỗi phút xét trigger / điều kiện huỷ trên nến đã đóng → phân tích khung nhỏ (ltf-followup) có bối cảnh, trong quota.
// Agent không chạy liên tục: mọi việc canh giá do server làm. Trạng thái ở SQLite (bền qua restart).

export interface AutoscanAnalyses {
  start(input: StartInput): AnalysisRecord;
  subscribe(listener: (e: ProgressEvent) => void): () => void;
}

export interface AutoscanOptions {
  repo: AutoscanRepo;
  analyses: AutoscanAnalyses;
  getRecord: (id: string) => AnalysisRecord | null;
  klines: { getKlines(opts: GetKlinesOptions): Promise<{ candles: Candle[] }> };
  lanes: AutoLane[];
  symbols: string[];
  /** Phút trong ngày (UTC) chạy quét HTF. */
  scanMinuteUtc: number;
  htf?: { primaryTf: Timeframe; contextTfs: Timeframe[] };
  ltf?: { primaryTf: Timeframe; contextTfs: Timeframe[] };
  /** Symbol có order flow Binance → bật cho LTF. */
  hasOrderflow?: (symbol: string) => boolean;
  maxLtfPerDay: number;
  cooldownMin: number;
  htfRerunMax: number;
  /** HTF lỗi → thử lại sau bấy nhiêu ms (một lần). */
  retryDelayMs?: number;
  /** Chạy bù khi khởi động nếu trước phút này (UTC). */
  catchUpUntilMin?: number;
  /** Bù nến tối đa bấy nhiêu giờ khi xét trigger sau restart. */
  catchUpH?: number;
  /** Trễ sau khi đóng nến 1m (ms). */
  checkDelayMs?: number;
  /** Hết hạn mức mà không đọc được giờ mở lại → tạm dừng lane bấy nhiêu phút (mặc định 60). */
  limitPauseMin?: number;
  /** Múi giờ hiển thị giờ mở lại trong tin Telegram (mặc định của máy). */
  timeZone?: string;
  /** Tin ngắn (HTML) — Telegram; thiếu → chỉ log. */
  notify?: (html: string) => Promise<unknown> | void;
  now?: () => number;
  log?: (msg: string) => void;
}

const DEFAULT_HTF = { primaryTf: '4h' as Timeframe, contextTfs: ['1w', '1d'] as Timeframe[] };
const DEFAULT_LTF = { primaryTf: '1h' as Timeframe, contextTfs: ['4h', '15m', '1m'] as Timeframe[] };
const RETRY_NOTE = 'thử lại sau lỗi';
const RERUN_NOTE = 'quét lại do điều kiện huỷ';
const LIMIT_RETRY_NOTE = 'chạy lại sau hạn mức';
const LIMIT_NOTE = 'hết hạn mức';
/** Đệm sau giờ mở lại hạn mức. */
const LIMIT_BUFFER_SEC = 120;

export class AutoscanService {
  private chain: Promise<void> = Promise.resolve();
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = true;
  private readonly lanes: Map<string, AutoLane>;

  constructor(private readonly opts: AutoscanOptions) {
    this.lanes = new Map(opts.lanes.map(l => [l.id, l]));
  }

  private get nowMs(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get nowSec(): number {
    return Math.floor(this.nowMs / 1000);
  }

  private log(msg: string): void {
    (this.opts.log ?? console.log)(`[autoscan] ${msg}`);
  }

  private notify(html: string): void {
    const p = this.opts.notify?.(html);
    if (p && typeof (p as Promise<unknown>).catch === 'function') (p as Promise<unknown>).catch(err => this.log(`gửi Telegram lỗi: ${(err as Error).message}`));
  }

  private enqueue(job: () => Promise<void> | void): Promise<void> {
    const next = this.chain.then(job);
    this.chain = next.catch(err => this.log(`lỗi: ${(err as Error).stack ?? (err as Error).message}`));
    return this.chain;
  }

  /** Chờ mọi việc đang xếp hàng xong (test). */
  idle(): Promise<void> {
    return this.chain;
  }

  start(): () => void {
    this.stopped = false;
    const off = this.opts.analyses.subscribe(e => {
      if (e.kind !== 'result' || !e.record.auto) return;
      if (e.record.mode === 'htf-scan') void this.onHtfResult(e.record);
      else if (e.record.mode === 'ltf-followup') void this.onLtfResult(e.record);
    });
    void this.enqueue(() => this.recover());
    this.scheduleScan();
    this.scheduleTick();
    this.log(`bật: ${this.opts.symbols.join(', ')} · lane ${[...this.lanes.keys()].join(', ')} · quét lúc ${this.fmtMinute(this.opts.scanMinuteUtc)} UTC`);
    return () => {
      this.stopped = true;
      off();
      if (this.scanTimer) clearTimeout(this.scanTimer);
      if (this.tickTimer) clearTimeout(this.tickTimer);
      for (const t of this.retryTimers) clearTimeout(t);
      this.retryTimers.clear();
    };
  }

  private fmtMinute(m: number): string {
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }

  private scheduleScan(): void {
    if (this.stopped) return;
    const at = nextScanAt(this.nowMs, this.opts.scanMinuteUtc);
    this.scanTimer = setTimeout(() => {
      void this.scanAll();
      this.scheduleScan();
    }, at - this.nowMs);
    this.scanTimer.unref?.();
  }

  private scheduleTick(): void {
    if (this.stopped) return;
    const delay = this.opts.checkDelayMs ?? 3000;
    const now = this.nowMs;
    const next = Math.floor((now - delay) / 60_000) * 60_000 + 60_000 + delay;
    this.tickTimer = setTimeout(() => {
      void this.check();
      this.scheduleTick();
    }, next - now);
    this.tickTimer.unref?.();
  }

  /**
   * Khởi động: kế hoạch PENDING mà phân tích HTF đã kết thúc (server tắt giữa chừng → FAILED) → xử lý như kết quả;
   * lane chưa có kế hoạch hôm nay và còn trong khung giờ chạy bù → quét ngay.
   */
  private recover(): void {
    for (const plan of this.opts.repo.pendingPlans()) {
      const rec = this.opts.getRecord(plan.htfAnalysisId);
      if (!rec) this.opts.repo.closePlan(plan.id, 'FAILED', this.nowSec, 'không tìm thấy phân tích HTF');
      else if (rec.status !== 'RUNNING') this.handleHtfResult(rec);
    }
    const today = scanDateOf(this.nowMs);
    for (const symbol of this.opts.symbols) {
      for (const lane of this.lanes.values()) {
        const has = this.opts.repo.plansOfDay(lane.id, symbol, today).length > 0;
        if (needsCatchUp(this.nowMs, this.opts.scanMinuteUtc, has, this.opts.catchUpUntilMin)) {
          this.log(`${lane.id} ${symbol}: chưa quét hôm nay → chạy bù`);
          this.opts.repo.supersedeBefore(lane.id, symbol, today, this.nowSec);
          this.startHtf(lane, symbol, {});
        }
      }
    }
  }

  /** Quét HTF cho mọi symbol × lane (các runner khác nhau chạy song song). */
  scanAll(): Promise<void> {
    return this.enqueue(() => {
      const today = scanDateOf(this.nowMs);
      for (const symbol of this.opts.symbols) {
        for (const lane of this.lanes.values()) {
          // Kế hoạch hôm trước hết hạn ngay khi bắt đầu quét mới (kể cả khi lần quét mới lỗi).
          this.opts.repo.supersedeBefore(lane.id, symbol, today, this.nowSec);
          this.startHtf(lane, symbol, {});
        }
      }
    });
  }

  /** Tạo phân tích htf-scan + kế hoạch PENDING. Lỗi khởi chạy (runner không khả dụng…) → log + báo. */
  private startHtf(lane: AutoLane, symbol: string, o: { rerun?: boolean; retry?: boolean; afterLimit?: boolean }): AutoPlan | null {
    const htf = this.opts.htf ?? DEFAULT_HTF;
    const paused = this.opts.repo.pausedUntil(lane.id, this.nowSec);
    if (paused !== null) {
      this.deferHtf(lane, symbol, scanDateOf(this.nowMs), Boolean(o.rerun), paused);
      return null;
    }
    try {
      const rec = this.opts.analyses.start({
        symbol,
        primaryTf: htf.primaryTf,
        contextTfs: htf.contextTfs,
        runner: lane.runner,
        ...(lane.model ? { model: lane.model } : {}),
        mode: 'htf-scan',
        auto: { laneId: lane.id },
      });
      const note = o.retry ? RETRY_NOTE : o.afterLimit ? LIMIT_RETRY_NOTE : o.rerun ? RERUN_NOTE : undefined;
      const plan = this.opts.repo.createPlan({
        laneId: lane.id,
        symbol,
        scanDate: scanDateOf(this.nowMs),
        htfAnalysisId: rec.id,
        nowSec: this.nowSec,
        rerun: o.rerun,
        ...(note ? { note } : {}),
      });
      this.log(`${lane.id} ${symbol}: quét khung lớn #${rec.id.slice(0, 8)}${note ? ` (${note})` : ''}`);
      return plan;
    } catch (err) {
      const msg = (err as Error).message;
      this.log(`${lane.id} ${symbol}: không khởi chạy được quét HTF: ${msg}`);
      this.notify(`⚠️ [${escapeHtml(lane.id)}] ${escapeHtml(symbol)} không quét được khung lớn: ${escapeHtml(msg)}`);
      return null;
    }
  }

  onHtfResult(rec: AnalysisRecord): Promise<void> {
    return this.enqueue(() => this.handleHtfResult(rec));
  }

  private handleHtfResult(rec: AnalysisRecord): void {
    const plan = this.opts.repo.planByHtf(rec.id);
    if (!plan || plan.status !== 'PENDING') return;
    const lane = this.lanes.get(plan.laneId);
    const tag = `[${escapeHtml(plan.laneId)}] ${escapeHtml(plan.symbol)}`;
    if (rec.status === 'FAILED' && rec.errorKind === 'RATE_LIMIT') {
      this.opts.repo.closePlan(plan.id, 'FAILED', this.nowSec, LIMIT_NOTE);
      this.log(`${plan.laneId} ${plan.symbol}: quét HTF bị chặn hạn mức → hoãn`);
      const until = this.pause(plan.laneId, rec);
      if (lane) this.deferHtf(lane, plan.symbol, plan.scanDate, plan.htfReruns > 0, until);
      return;
    }
    const wp = rec.status === 'DONE' ? rec.result?.watchPlan : undefined;
    if (!wp) {
      const why = rec.status === 'DONE' ? 'thiếu watchPlan' : (rec.error ?? rec.status);
      this.opts.repo.closePlan(plan.id, 'FAILED', this.nowSec, why);
      const canRetry = rec.status !== 'CANCELED' && plan.note !== RETRY_NOTE && lane && !this.stopped;
      this.log(`${plan.laneId} ${plan.symbol}: quét HTF lỗi (${why})${canRetry ? ' → thử lại sau' : ''}`);
      if (canRetry) {
        const t = setTimeout(() => {
          this.retryTimers.delete(t);
          void this.enqueue(() => {
            this.startHtf(lane, plan.symbol, { retry: true, rerun: plan.htfReruns > 0 });
          });
        }, this.opts.retryDelayMs ?? 600_000);
        t.unref?.();
        this.retryTimers.add(t);
      } else if (rec.status !== 'CANCELED') {
        this.notify(`❌ ${tag} quét khung lớn lỗi, lane nghỉ tới lần quét sau: ${escapeHtml(why.slice(0, 200))}`);
      }
      return;
    }
    const res = this.opts.repo.activatePlan(plan.id, wp, this.nowSec);
    if (!res) return;
    const { plan: active } = res;
    this.log(`${plan.laneId} ${plan.symbol}: kế hoạch ${wp.decision}, ${wp.triggers.length} trigger, ${wp.invalidations.length} điều kiện huỷ`);
    if (wp.decision === 'ANALYZE_NOW' && lane) {
      const paused = this.opts.repo.pausedUntil(lane.id, this.nowSec);
      if (paused !== null) this.deferLtf(lane, active, null, paused, false);
      else this.startLtf(lane, active, rec, null);
    }
  }

  onLtfResult(rec: AnalysisRecord): Promise<void> {
    return this.enqueue(() => this.handleLtfResult(rec));
  }

  /** LTF bị chặn hạn mức: hoàn quota, tạm dừng lane, hoãn chạy lại một lần (lần chạy lại cũng bị chặn → thôi). */
  private handleLtfResult(rec: AnalysisRecord): void {
    if (rec.status !== 'FAILED' || rec.errorKind !== 'RATE_LIMIT' || !rec.auto?.planId) return;
    const plan = this.opts.repo.getPlan(rec.auto.planId);
    if (!plan) return;
    this.opts.repo.refundLtf(plan.id);
    const until = this.pause(plan.laneId, rec);
    const lane = this.lanes.get(plan.laneId);
    const trigger = rec.auto.triggerId !== undefined ? this.opts.repo.getTrigger(rec.auto.triggerId) : null;
    if (rec.auto.retry) {
      this.log(`${plan.laneId} ${plan.symbol}: LTF chạy lại vẫn bị chặn hạn mức → bỏ`);
      if (trigger) this.opts.repo.setTriggerSkip(trigger.id, 'chạy lại sau hạn mức vẫn bị chặn');
      this.notify(`⏸ [${escapeHtml(plan.laneId)}] ${escapeHtml(plan.symbol)} phân tích khung nhỏ chạy lại vẫn bị chặn hạn mức → bỏ lượt này`);
      return;
    }
    if (lane && plan.status === 'ACTIVE') this.deferLtf(lane, plan, trigger, until, true);
  }

  /**
   * Tạm dừng lane tới giờ mở lại (+2 phút), không đọc được → `limitPauseMin`; kẹp 1 phút – 24 giờ. Báo Telegram khi bắt đầu dừng.
   * Trả hạn dừng (unix giây).
   */
  private pause(laneId: string, rec: Pick<AnalysisRecord, 'retryAt' | 'error'>): number {
    const nowSec = this.nowSec;
    const raw = rec.retryAt !== undefined ? Math.floor(rec.retryAt / 1000) + LIMIT_BUFFER_SEC : nowSec + (this.opts.limitPauseMin ?? 60) * 60;
    const until = Math.min(nowSec + 86_400, Math.max(nowSec + 60, raw));
    const first = this.opts.repo.setPause(laneId, until, (rec.error ?? LIMIT_NOTE).slice(0, 300), nowSec);
    const effective = this.opts.repo.pausedUntil(laneId, nowSec) ?? until;
    if (first) {
      this.log(`${laneId}: hết hạn mức → tạm dừng tới ${new Date(effective * 1000).toISOString()}`);
      this.notify(`⏳ [${escapeHtml(laneId)}] hết hạn mức, tạm dừng tới ${escapeHtml(fmtTime(effective * 1000, this.opts.timeZone))}${rec.retryAt === undefined ? ' (không rõ giờ mở lại)' : ''}`);
    }
    return effective;
  }

  /** Hạn chót chạy HTF của ngày quét (unix giây) = 12:00 UTC (catchUpUntilMin). */
  private htfDeadline(scanDate: string): number {
    return Math.floor(Date.parse(`${scanDate}T00:00:00Z`) / 1000) + (this.opts.catchUpUntilMin ?? 12 * 60) * 60;
  }

  private deferHtf(lane: AutoLane, symbol: string, scanDate: string, rerun: boolean, untilSec: number): void {
    const tag = `[${escapeHtml(lane.id)}] ${escapeHtml(symbol)}`;
    if (untilSec > this.htfDeadline(scanDate)) {
      this.log(`${lane.id} ${symbol}: hạn mức mở lại sau hạn chót quét HTF → lane nghỉ ngày ${scanDate}`);
      this.notify(`❌ ${tag} hết hạn mức tới sau ${this.fmtMinute(this.opts.catchUpUntilMin ?? 720)} UTC → không quét khung lớn hôm nay`);
      return;
    }
    const job = this.opts.repo.addDeferred({ laneId: lane.id, kind: 'HTF', symbol, scanDate, rerun, retry: false, notBefore: untilSec, nowSec: this.nowSec });
    if (job) this.log(`${lane.id} ${symbol}: hoãn quét HTF tới ${new Date(untilSec * 1000).toISOString()}`);
  }

  private deferLtf(lane: AutoLane, plan: AutoPlan, trigger: AutoTrigger | null, untilSec: number, retry: boolean): void {
    const job = this.opts.repo.addDeferred({
      laneId: lane.id,
      kind: 'LTF',
      symbol: plan.symbol,
      scanDate: plan.scanDate,
      planId: plan.id,
      ...(trigger ? { triggerId: trigger.id } : {}),
      rerun: false,
      retry,
      notBefore: untilSec,
      nowSec: this.nowSec,
    });
    if (job) this.log(`${lane.id} ${plan.symbol}: hoãn phân tích khung nhỏ${trigger ? ` (trigger #${trigger.id})` : ''} tới ${new Date(untilSec * 1000).toISOString()}`);
  }

  /** Chạy các việc hoãn đã tới hạn (lane hết dừng). */
  private runDeferred(): void {
    const nowSec = this.nowSec;
    for (const job of this.opts.repo.dueDeferred(nowSec)) {
      const lane = this.lanes.get(job.laneId);
      if (!lane) {
        this.opts.repo.finishDeferred(job.id, 'DROPPED', 'lane đã tắt');
        continue;
      }
      if (this.opts.repo.pausedUntil(lane.id, nowSec) !== null) continue; // còn dừng (bị kéo dài) → chờ tiếp
      if (job.kind === 'HTF') this.runDeferredHtf(lane, job);
      else this.runDeferredLtf(lane, job);
    }
  }

  private runDeferredHtf(lane: AutoLane, job: DeferredJob): void {
    if (this.nowSec > this.htfDeadline(job.scanDate)) {
      this.opts.repo.finishDeferred(job.id, 'DROPPED', 'quá hạn chót quét HTF');
      this.notify(`❌ [${escapeHtml(lane.id)}] ${escapeHtml(job.symbol)} không quét được khung lớn hôm nay (hết hạn mức tới quá ${this.fmtMinute(this.opts.catchUpUntilMin ?? 720)} UTC)`);
      return;
    }
    const busy = this.opts.repo.plansOfDay(lane.id, job.symbol, job.scanDate).some(p => p.status === 'PENDING' || p.status === 'ACTIVE');
    if (busy) {
      this.opts.repo.finishDeferred(job.id, 'DROPPED', 'đã có kế hoạch');
      return;
    }
    this.opts.repo.finishDeferred(job.id, 'DONE');
    this.startHtf(lane, job.symbol, { rerun: job.rerun, afterLimit: true });
  }

  private runDeferredLtf(lane: AutoLane, job: DeferredJob): void {
    const plan = job.planId !== undefined ? this.opts.repo.getPlan(job.planId) : null;
    if (!plan || plan.status !== 'ACTIVE') {
      this.opts.repo.finishDeferred(job.id, 'DROPPED', 'kế hoạch không còn hiệu lực');
      return;
    }
    const trigger = job.triggerId !== undefined ? this.opts.repo.getTrigger(job.triggerId) : null;
    const quota = ltfQuota(this.opts.repo.dayUsage(plan.laneId, plan.symbol, scanDateOf(this.nowMs)), this.nowSec, {
      maxLtfPerDay: this.opts.maxLtfPerDay,
      cooldownMin: this.opts.cooldownMin,
    });
    if (!quota.ok) {
      this.opts.repo.finishDeferred(job.id, 'DROPPED', quota.reason);
      if (trigger) this.opts.repo.setTriggerSkip(trigger.id, quota.reason);
      return;
    }
    this.opts.repo.finishDeferred(job.id, 'DONE');
    const rec = this.startLtf(lane, plan, this.opts.getRecord(plan.htfAnalysisId), trigger, job.retry);
    if (rec) this.notify(`▶️ [${escapeHtml(lane.id)}] ${escapeHtml(plan.symbol)} hết dừng → phân tích khung nhỏ${trigger ? ` (${escapeHtml(describeTrigger(trigger))})` : ''} #${rec.id.slice(0, 8)}`);
  }

  /** Mỗi phút: xét điều kiện huỷ rồi trigger của mọi kế hoạch ACTIVE trên nến đã đóng. */
  check(): Promise<void> {
    return this.enqueue(async () => {
      this.runDeferred();
      for (const plan of this.opts.repo.activePlans()) {
        try {
          await this.checkPlan(plan);
        } catch (err) {
          this.log(`${plan.laneId} ${plan.symbol}: lỗi xét trigger: ${(err as Error).message}`);
        }
      }
    });
  }

  private async checkPlan(plan: AutoPlan): Promise<void> {
    const armed = plan.triggers.filter(t => t.status === 'ARMED');
    if (!armed.length || plan.activeAt === undefined) return;
    const lane = this.lanes.get(plan.laneId);
    const nowSec = this.nowSec;
    const from = Math.max(plan.activeAt, nowSec - (this.opts.catchUpH ?? 6) * 3600);
    const tfs = [...new Set(armed.map(triggerTf))];
    const candles = new Map<Timeframe, Candle[]>();
    for (const tf of tfs) {
      const step = tfSeconds(tf);
      const limit = Math.min(1500, Math.max(2, Math.ceil((nowSec - from) / step) + 2));
      candles.set(tf, (await this.opts.klines.getKlines({ symbol: plan.symbol, tf, limit, closedOnly: true })).candles);
    }
    const ordered = [...armed.filter(t => t.role === 'INVALIDATION'), ...armed.filter(t => t.role === 'TRIGGER')];
    for (const t of ordered) {
      const { hit, checkedUntil } = evalTrigger(t, candles.get(triggerTf(t)) ?? [], from);
      if (!hit) {
        if (checkedUntil !== undefined) this.opts.repo.setCheckedUntil(t.id, checkedUntil);
        continue;
      }
      if (t.role === 'INVALIDATION') {
        this.invalidate(plan, t, hit.price, checkedUntil, lane);
        return;
      }
      this.fire(plan, t, hit.price, checkedUntil, lane);
    }
  }

  private invalidate(plan: AutoPlan, t: AutoTrigger, price: number, checkedUntil: number | undefined, lane: AutoLane | undefined): void {
    const nowSec = this.nowSec;
    if (!this.opts.repo.fireTrigger(t.id, nowSec, { price, ...(checkedUntil !== undefined ? { checkedUntil } : {}) })) return;
    this.opts.repo.closePlan(plan.id, 'INVALIDATED', nowSec, `nến ${t.closeTf} đóng ${t.kind === 'CLOSE_ABOVE' ? 'trên' : 'dưới'} ${t.low}`);
    const usage = this.opts.repo.dayUsage(plan.laneId, plan.symbol, scanDateOf(this.nowMs));
    const rerun = lane && usage.htfReruns < this.opts.htfRerunMax;
    const tag = `[${escapeHtml(plan.laneId)}] ${escapeHtml(plan.symbol)}`;
    this.log(`${plan.laneId} ${plan.symbol}: điều kiện huỷ kích hoạt tại ${price}${rerun ? ' → quét lại HTF' : ' (hết quota quét lại)'}`);
    this.notify(
      `❌ ${tag} ${escapeHtml(describeTrigger(t))} (giá ${fmtPrice(price)}) → huỷ kế hoạch, ${rerun ? 'quét lại khung lớn' : `hết quota quét lại (${this.opts.htfRerunMax}/ngày), chờ lần quét sau`}`,
    );
    if (rerun) this.startHtf(lane, plan.symbol, { rerun: true });
  }

  private fire(plan: AutoPlan, t: AutoTrigger, price: number, checkedUntil: number | undefined, lane: AutoLane | undefined): void {
    const nowSec = this.nowSec;
    const paused = lane ? this.opts.repo.pausedUntil(lane.id, nowSec) : null;
    if (lane && paused !== null) {
      const fired = this.opts.repo.fireTrigger(t.id, nowSec, {
        price,
        ...(checkedUntil !== undefined ? { checkedUntil } : {}),
        skipReason: `lane tạm dừng do hết hạn mức → chạy lại lúc ${fmtTime(paused * 1000, this.opts.timeZone)}`,
      });
      if (fired) {
        this.deferLtf(lane, plan, fired, paused, false);
        this.notify(`⏳ [${escapeHtml(plan.laneId)}] ${escapeHtml(plan.symbol)} ${escapeHtml(describeTrigger(t))} (giá ${fmtPrice(price)}) — lane đang tạm dừng, sẽ phân tích lúc ${escapeHtml(fmtTime(paused * 1000, this.opts.timeZone))}`);
      }
      return;
    }
    const usage = this.opts.repo.dayUsage(plan.laneId, plan.symbol, scanDateOf(this.nowMs));
    const quota = lane ? ltfQuota(usage, nowSec, { maxLtfPerDay: this.opts.maxLtfPerDay, cooldownMin: this.opts.cooldownMin }) : { ok: false as const, reason: 'lane đã tắt' };
    const fired = this.opts.repo.fireTrigger(t.id, nowSec, {
      price,
      ...(checkedUntil !== undefined ? { checkedUntil } : {}),
      ...(quota.ok ? {} : { skipReason: quota.reason }),
    });
    if (!fired) return;
    const tag = `[${escapeHtml(plan.laneId)}] ${escapeHtml(plan.symbol)}`;
    if (!quota.ok) {
      this.log(`${plan.laneId} ${plan.symbol}: trigger #${t.id} kích hoạt nhưng bỏ qua: ${quota.reason}`);
      this.notify(`⏸ ${tag} ${escapeHtml(describeTrigger(t))} (giá ${fmtPrice(price)}) — bỏ qua: ${escapeHtml(quota.reason)}`);
      return;
    }
    const htfRec = this.opts.getRecord(plan.htfAnalysisId);
    const rec = this.startLtf(lane!, plan, htfRec, fired);
    if (rec) this.notify(`⚡ ${tag} ${escapeHtml(describeTrigger(t))} (giá ${fmtPrice(price)}) → đang phân tích khung nhỏ #${rec.id.slice(0, 8)}`);
  }

  /** Xếp phân tích ltf-followup có bối cảnh HTF; ghi vào kế hoạch (tính quota). */
  private startLtf(lane: AutoLane, plan: AutoPlan, htfRec: AnalysisRecord | null, trigger: AutoTrigger | null, retry = false): AnalysisRecord | null {
    const ltf = this.opts.ltf ?? DEFAULT_LTF;
    const htf = htfRec?.result;
    if (!htf) {
      this.log(`${plan.laneId} ${plan.symbol}: không có kết quả HTF để làm bối cảnh`);
      return null;
    }
    try {
      const rec = this.opts.analyses.start({
        symbol: plan.symbol,
        primaryTf: ltf.primaryTf,
        contextTfs: ltf.contextTfs,
        runner: lane.runner,
        ...(lane.model ? { model: lane.model } : {}),
        mode: 'ltf-followup',
        followupContext: buildFollowupContext(htf, trigger),
        orderflow: this.opts.hasOrderflow?.(plan.symbol) ?? false,
        auto: { laneId: lane.id, planId: plan.id, ...(trigger ? { triggerId: trigger.id } : {}), ...(retry ? { retry: true } : {}) },
      });
      this.opts.repo.recordLtf(plan.id, trigger?.id ?? null, rec.id, this.nowSec);
      this.log(`${plan.laneId} ${plan.symbol}: phân tích khung nhỏ #${rec.id.slice(0, 8)}${trigger ? ` (trigger #${trigger.id})` : ' (ANALYZE_NOW)'}`);
      return rec;
    } catch (err) {
      const msg = (err as Error).message;
      if (trigger) this.opts.repo.setTriggerSkip(trigger.id, `không khởi chạy được: ${msg}`);
      this.log(`${plan.laneId} ${plan.symbol}: không khởi chạy được LTF: ${msg}`);
      this.notify(`⚠️ [${escapeHtml(plan.laneId)}] ${escapeHtml(plan.symbol)} không chạy được phân tích khung nhỏ: ${escapeHtml(msg)}`);
      return null;
    }
  }
}
