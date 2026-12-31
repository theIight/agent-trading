import { EventEmitter } from 'node:events';
import {
  describeWatchTrigger,
  isRunnerId,
  REANALYSIS_MAX_ARMED,
  REANALYSIS_MAX_RUNS,
  REANALYSIS_MIN_GAP_SEC,
  reanalysisTtlSec,
  tfSeconds,
  type AnalysisRecord,
  type Candle,
  type ProgressEvent,
  type ReanalysisWatch,
  type Timeframe,
} from '@wca/shared';
import { ServiceError, type StartInput } from '../analysis/service.ts';
import { evalTrigger, triggerTf } from '../autoscan/triggerLogic.ts';
import type { GetKlinesOptions } from '../market/klineService.ts';
import { escapeHtml, fmtPrice, fmtTime } from '../notify/telegramFormat.ts';
import { publicWatch, type ReanalysisRepo, type StoredWatch } from './repo.ts';

// "Canh & phân tích lại": mỗi phút xét điều kiện của phân tích đứng ngoài trên nến đã đóng; điều kiện đầu tiên khớp
// → phân tích lại đúng một lần với cấu hình của phân tích gốc. Trạng thái ở SQLite (bền qua restart).

/** Đệm sau giờ mở lại hạn mức. */
const LIMIT_BUFFER_SEC = 120;
const DEFAULT_LIMIT_PAUSE_SEC = 3600;
/** Không tải được nến mà đã quá hạn bấy nhiêu giây → vẫn cho hết hạn (vd mã bị huỷ niêm yết). */
const EXPIRE_GRACE_SEC = 3600;
const ERROR_LOG_SEC = 600;

export interface ReanalysisWatcherOptions {
  repo: ReanalysisRepo;
  analyses: {
    start(input: StartInput): AnalysisRecord;
    subscribe(listener: (e: ProgressEvent) => void): () => void;
  };
  getRecord: (id: string) => AnalysisRecord | null;
  klines: { getKlines(opts: GetKlinesOptions): Promise<{ candles: Candle[] }> };
  /** Nguồn order flow còn dùng được cho symbol không. */
  hasOrderflow?: (symbol: string) => boolean;
  hasBookmap?: (symbol: string) => boolean;
  notify?: (html: string) => Promise<unknown> | void;
  timeZone?: string;
  /** Kiểm bù nến tối đa bấy nhiêu giờ sau restart. */
  catchUpH?: number;
  checkDelayMs?: number;
  /** ms. */
  now?: () => number;
  log?: (msg: string) => void;
}

export class ReanalysisWatcher {
  private readonly bus = new EventEmitter();
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private off: (() => void) | null = null;
  private readonly errorLoggedAt = new Map<string, number>();

  constructor(private readonly opts: ReanalysisWatcherOptions) {
    this.bus.setMaxListeners(100);
  }

  private get nowMs(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get nowSec(): number {
    return Math.floor(this.nowMs / 1000);
  }

  private log(msg: string): void {
    (this.opts.log ?? console.log)(`[reanalysis] ${msg}`);
  }

  private notify(html: string): void {
    Promise.resolve(this.opts.notify?.(html)).catch(err => this.log(`gửi Telegram lỗi: ${(err as Error).message}`));
  }

  private emit(w: StoredWatch): void {
    this.bus.emit('event', { kind: 'reanalysis_watch', analysisId: w.analysisId, watch: publicWatch(w) } satisfies ProgressEvent);
  }

  subscribe(listener: (e: ProgressEvent) => void): () => void {
    this.bus.on('event', listener);
    return () => this.bus.off('event', listener);
  }

  // ---------- API ----------

  get(analysisId: string): ReanalysisWatch | null {
    const w = this.opts.repo.latest(analysisId);
    return w ? publicWatch(w) : null;
  }

  /** Bật canh. Phiên đang canh / đang chạy của chính phân tích này → giữ phiên đó, chỉ đổi "tự canh tiếp" nếu có gửi. */
  arm(analysisId: string, autoContinue?: boolean): ReanalysisWatch {
    const { repo } = this.opts;
    const rec = this.opts.getRecord(analysisId);
    if (!rec) throw new ServiceError('Không tìm thấy phân tích', 404);
    if (rec.auto || (rec.mode ?? 'standard') !== 'standard') throw new ServiceError('Phân tích của auto scan có cơ chế canh riêng');
    const plan = rec.result?.tradePlan;
    if (rec.status !== 'DONE' || plan?.decision !== 'STAND_ASIDE') throw new ServiceError('Chỉ canh được phân tích có quyết định Đứng ngoài');
    // Bản ghi cũ không có trường này.
    const triggers = plan.reconsiderTriggers ?? [];
    if (!triggers.length) throw new ServiceError('Phân tích này không có điều kiện canh được — hãy phân tích lại một lần');

    const cur = repo.latest(analysisId);
    if (cur && (cur.status === 'ARMED' || cur.status === 'FIRED')) {
      if (autoContinue === undefined || autoContinue === cur.autoContinue) return publicWatch(cur);
      const next = repo.setAutoContinue(cur.id, autoContinue);
      this.emit(next);
      return publicWatch(next);
    }

    const armed = repo.byStatus('ARMED');
    const same = armed.filter(w => w.symbol === rec.symbol && w.primaryTf === rec.primaryTf);
    if (armed.length - same.length >= REANALYSIS_MAX_ARMED) throw new ServiceError(`Đang canh tối đa ${REANALYSIS_MAX_ARMED} phân tích — huỷ bớt rồi thử lại`, 409);
    const now = this.nowSec;
    for (const w of same) {
      const closed = repo.close(w.id, 'ARMED', 'REPLACED', now, 'thay bằng phiên canh mới cùng mã và khung');
      if (closed) this.emit(closed);
    }
    const w = repo.create(rec, triggers, now, now + reanalysisTtlSec(rec.primaryTf as Timeframe), { autoContinue: autoContinue ?? false });
    this.log(`${w.symbol} ${w.primaryTf}: canh ${triggers.length} điều kiện tới ${new Date(w.expiresAt * 1000).toISOString()}`);
    this.emit(w);
    return publicWatch(w);
  }

  /** Huỷ canh (cả chuỗi). Phân tích lại đang chạy thì để chạy nốt, chỉ không canh tiếp. */
  cancel(analysisId: string): ReanalysisWatch {
    const { repo } = this.opts;
    const cur = repo.latest(analysisId);
    const running = cur?.status === 'FIRED' && cur.retryAt === undefined;
    const next = !cur
      ? null
      : running
        ? cur.autoContinue
          ? repo.setAutoContinue(cur.id, false)
          : null
        : (repo.close(cur.id, 'ARMED', 'CANCELED', this.nowSec) ?? repo.close(cur.id, 'FIRED', 'CANCELED', this.nowSec));
    if (!next) throw new ServiceError('Không có phiên đang canh', 404);
    this.emit(next);
    if (cur!.autoContinue) this.notifyStop(next, 'người dùng huỷ');
    return publicWatch(next);
  }

  // ---------- Vòng canh ----------

  start(): () => void {
    this.off = this.opts.analyses.subscribe(e => {
      if (e.kind === 'result' && e.record.reanalysisOf) void this.enqueue(() => this.onResult(e.record));
    });
    void this.enqueue(() => this.recover());
    void this.check();
    this.schedule();
    return () => {
      this.off?.();
      this.off = null;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    };
  }

  private schedule(): void {
    const delay = this.opts.checkDelayMs ?? 3000;
    const now = this.nowMs;
    const next = Math.floor((now - delay) / 60_000) * 60_000 + 60_000 + delay;
    this.timer = setTimeout(() => {
      void this.check();
      this.schedule();
    }, next - now);
    this.timer.unref?.();
  }

  private enqueue(job: () => Promise<void> | void): Promise<void> {
    this.chain = this.chain.then(job).catch(err => this.log(`lỗi: ${(err as Error).stack ?? (err as Error).message}`));
    return this.chain;
  }

  idle(): Promise<void> {
    return this.chain;
  }

  /** Khởi động: phiên FIRED chưa tạo phân tích → chạy tiếp; phân tích đã kết thúc lúc server tắt → chốt phiên. */
  recover(): void {
    for (const w of this.opts.repo.byStatus('FIRED')) {
      if (w.retryAt !== undefined) continue;
      if (!w.newAnalysisId) {
        this.runOrDefer(w);
        continue;
      }
      const rec = this.opts.getRecord(w.newAnalysisId);
      if (!rec) this.fail(w, 'không tìm thấy phân tích mới');
      else if (rec.status !== 'RUNNING') this.onResult(rec);
    }
  }

  check(): Promise<void> {
    return this.enqueue(async () => {
      const now = this.nowSec;
      for (const w of this.opts.repo.byStatus('FIRED')) if (w.retryAt !== undefined && w.retryAt <= now) this.run(w, w.retried ? 'chạy lại sau hạn mức' : undefined);
      await Promise.all(this.opts.repo.byStatus('ARMED').map(w => this.checkWatch(w)));
    });
  }

  private async checkWatch(w: StoredWatch): Promise<void> {
    const { repo } = this.opts;
    const now = this.nowSec;
    try {
      const earliest = Math.max(w.activeAt, now - (this.opts.catchUpH ?? 6) * 3600);
      const candles = new Map<Timeframe, Candle[]>();
      for (const tf of new Set(w.triggers.map(triggerTf))) {
        const step = tfSeconds(tf);
        const checked = w.triggers.flatMap((t, i) => (triggerTf(t) === tf ? [w.checkedUntil[i] ?? 0] : []));
        const from = Math.max(earliest, Math.min(...checked));
        const limit = Math.min(1500, Math.max(2, Math.ceil((now - from) / step) + 2));
        const res = await this.opts.klines.getKlines({ symbol: w.symbol, tf, limit, closedOnly: true });
        // Nến đóng sau hạn canh không còn tính.
        candles.set(tf, res.candles.filter(c => c.time + step <= w.expiresAt));
      }
      const checkedUntil = [...w.checkedUntil];
      let first: { index: number; price: number; closedAt: number } | null = null;
      w.triggers.forEach((t, index) => {
        const tf = triggerTf(t);
        const r = evalTrigger({ ...t, checkedUntil: w.checkedUntil[index] ?? undefined }, candles.get(tf)!, w.activeAt);
        checkedUntil[index] = r.checkedUntil ?? null;
        const closedAt = r.hit ? r.hit.time + tfSeconds(tf) : Infinity;
        if (r.hit && (!first || closedAt < first.closedAt)) first = { index, price: r.hit.price, closedAt };
      });
      const hit = first as { index: number; price: number } | null;
      if (hit) {
        // Ghi FIRED trước khi ghi `checkedUntil`: server chết giữa hai lệnh vẫn không mất lần khớp.
        const fired = repo.fire(w.id, hit.index, hit.price, now);
        repo.setChecked(w.id, checkedUntil);
        if (fired) this.runOrDefer(fired);
        return;
      }
      repo.setChecked(w.id, checkedUntil);
      if (now >= w.expiresAt) this.expire(w);
    } catch (err) {
      if (now - (this.errorLoggedAt.get(w.symbol) ?? -Infinity) >= ERROR_LOG_SEC) {
        this.errorLoggedAt.set(w.symbol, now);
        this.log(`${w.symbol}: không xét được điều kiện: ${(err as Error).message}`);
      }
      if (now >= w.expiresAt + EXPIRE_GRACE_SEC) this.expire(w);
    }
  }

  private expire(w: StoredWatch): void {
    const closed = this.opts.repo.close(w.id, 'ARMED', 'EXPIRED', this.nowSec);
    if (!closed) return;
    this.log(`${w.symbol} ${w.primaryTf}: hết hạn canh`);
    this.emit(closed);
    this.notify(`⌛ <b>${escapeHtml(w.symbol)} · ${escapeHtml(w.primaryTf)}</b>: hết hạn canh, chưa điều kiện nào khớp → không phân tích lại`);
  }

  /** Trong chuỗi: chưa đủ giãn cách với lần chạy trước → hẹn giờ, không bỏ lần khớp. */
  private runOrDefer(w: StoredWatch): void {
    if (w.notBefore === undefined || this.nowSec >= w.notBefore) return this.run(w);
    this.opts.repo.defer(w.id, w.notBefore, `chờ đủ ${REANALYSIS_MIN_GAP_SEC / 60} phút từ lần trước`);
    this.log(`${w.symbol} ${w.primaryTf}: ${this.reason(w)} → chạy lúc ${new Date(w.notBefore * 1000).toISOString()} (giãn cách)`);
    this.emit(this.opts.repo.get(w.id)!);
  }

  private notifyStop(w: ReanalysisWatch, why: string): void {
    this.log(`${w.symbol} ${w.primaryTf}: dừng tự canh: ${why}`);
    this.notify(`⏹ <b>${escapeHtml(w.symbol)} · ${escapeHtml(w.primaryTf)}</b>: dừng tự canh — ${escapeHtml(why)}`);
  }

  /** Lý do không canh tiếp sau khi có kết quả mới; null = canh tiếp. */
  private stopReason(w: StoredWatch, rec: AnalysisRecord): string | null {
    const plan = rec.result?.tradePlan;
    if (plan && plan.decision !== 'STAND_ASIDE') return plan.decision === 'ENTER' ? 'đã có setup vào ngay' : 'đã có setup chờ entry';
    if (w.runNo >= REANALYSIS_MAX_RUNS) return `đủ ${REANALYSIS_MAX_RUNS} lần phân tích lại`;
    if (this.nowSec >= w.expiresAt) return 'hết hạn canh';
    if (!plan?.reconsiderTriggers?.length) return 'kết quả mới không có điều kiện canh được';
    if (this.opts.repo.byStatus('ARMED').some(x => x.symbol === w.symbol && x.primaryTf === w.primaryTf)) return 'đã có phiên canh khác cùng mã và khung';
    return null;
  }

  /** Phân tích lại với đúng khung / runner / model / order flow của phân tích gốc. */
  private run(w: StoredWatch, note?: string): void {
    const src = this.opts.getRecord(w.analysisId);
    if (!src) return this.fail(w, 'không tìm thấy phân tích gốc');
    const notes: string[] = note ? [note] : [];
    const wantBinance = src.orderflowSource === 'binance';
    const wantBookmap = src.orderflowSource === 'bookmap-image';
    const orderflow = wantBinance && Boolean(this.opts.hasOrderflow?.(src.symbol));
    const bookmap = wantBookmap && Boolean(this.opts.hasBookmap?.(src.symbol));
    if ((wantBinance && !orderflow) || (wantBookmap && !bookmap)) notes.push('không còn nguồn order flow → chạy không có order flow');
    const offset = src.result?.orderflow?.offset;
    try {
      const rec = this.opts.analyses.start({
        symbol: src.symbol,
        primaryTf: src.primaryTf,
        contextTfs: src.tfs.filter(tf => tf !== src.primaryTf),
        // Phân tích nộp từ Claude Code tương tác không có runner → dùng mặc định.
        ...(isRunnerId(src.runner) ? { runner: src.runner } : {}),
        ...(src.model ? { model: src.model } : {}),
        ...(orderflow ? { orderflow: true } : {}),
        ...(bookmap ? { bookmap: offset !== undefined ? { offset } : {} } : {}),
        followupContext: buildReanalysisContext(src, w),
        reanalysisOf: src.id,
      });
      this.opts.repo.setNewAnalysis(w.id, rec.id, notes.join('; ') || undefined);
      const why = this.reason(w);
      this.log(`${w.symbol} ${w.primaryTf}: ${why} → phân tích lại #${rec.id.slice(0, 8)}`);
      this.emit(this.opts.repo.get(w.id)!);
      this.notify(
        `👁 <b>${escapeHtml(w.symbol)} · ${escapeHtml(w.primaryTf)}</b>: ${escapeHtml(why)}\n▶️ Đang phân tích lại${w.autoContinue ? ` lần ${w.runNo}/${REANALYSIS_MAX_RUNS}` : ''} (${escapeHtml(w.tfs.join(' → '))})${notes.length ? `\n${escapeHtml(notes.join('; '))}` : ''}`,
      );
    } catch (err) {
      this.fail(w, (err as Error).message);
    }
  }

  private reason(w: ReanalysisWatch): string {
    const t = w.triggers[w.firedTrigger ?? 0]!;
    return `đã khớp: ${describeWatchTrigger(t)}${w.firedPrice !== undefined ? ` tại ${fmtPrice(w.firedPrice)}` : ''}`;
  }

  private fail(w: StoredWatch, why: string): void {
    const closed = this.opts.repo.close(w.id, 'FIRED', 'FAILED', this.nowSec, why.slice(0, 300));
    if (!closed) return;
    this.log(`${w.symbol} ${w.primaryTf}: phân tích lại lỗi: ${why}`);
    this.emit(closed);
    this.notify(`❌ <b>${escapeHtml(w.symbol)} · ${escapeHtml(w.primaryTf)}</b>: ${escapeHtml(this.reason(w))} nhưng không phân tích lại được${w.autoContinue ? ', dừng tự canh' : ''}: ${escapeHtml(why.slice(0, 200))}`);
  }

  private onResult(rec: AnalysisRecord): void {
    const { repo } = this.opts;
    const w = repo.byNewAnalysis(rec.id);
    if (!w || w.status !== 'FIRED' || w.retryAt !== undefined) return;
    if (rec.status === 'DONE') {
      const stop = w.autoContinue ? this.stopReason(w, rec) : null;
      const note = [w.note, stop && `dừng tự canh: ${stop}`].filter(Boolean).join('; ') || undefined;
      const { done, next } = repo.transaction(() => ({
        done: repo.close(w.id, 'FIRED', 'DONE', this.nowSec, note),
        // Hạn canh giữ nguyên của cả chuỗi; giãn cách tính từ lúc phân tích vừa xong được tạo.
        next:
          w.autoContinue && !stop
            ? repo.create(rec, rec.result!.tradePlan!.reconsiderTriggers, this.nowSec, w.expiresAt, {
                autoContinue: true,
                runNo: w.runNo + 1,
                notBefore: Math.floor(rec.createdAt / 1000) + REANALYSIS_MIN_GAP_SEC,
              })
            : null,
      }));
      if (done) this.emit(done);
      if (next) {
        this.log(`${w.symbol} ${w.primaryTf}: vẫn đứng ngoài → tự canh tiếp, lần ${next.runNo}/${REANALYSIS_MAX_RUNS}`);
        this.emit(next);
      } else if (stop) this.notifyStop(w, stop);
      return;
    }
    if (rec.status === 'CANCELED') {
      const closed = repo.close(w.id, 'FIRED', 'FAILED', this.nowSec, 'phân tích lại đã bị huỷ');
      if (closed) this.emit(closed);
      if (w.autoContinue) this.notifyStop(w, 'phân tích lại đã bị huỷ');
      return;
    }
    if (rec.errorKind === 'RATE_LIMIT' && !w.retried) {
      const now = this.nowSec;
      const raw = rec.retryAt !== undefined ? Math.floor(rec.retryAt / 1000) + LIMIT_BUFFER_SEC : now + DEFAULT_LIMIT_PAUSE_SEC;
      const at = Math.min(now + 86_400, Math.max(now + 60, raw));
      repo.scheduleRetry(w.id, at, 'hết hạn mức, chờ chạy lại');
      this.log(`${w.symbol} ${w.primaryTf}: hết hạn mức → chạy lại lúc ${new Date(at * 1000).toISOString()}`);
      this.emit(repo.get(w.id)!);
      this.notify(`⏳ <b>${escapeHtml(w.symbol)} · ${escapeHtml(w.primaryTf)}</b>: hết hạn mức, phân tích lại lúc ${escapeHtml(fmtTime(at * 1000, this.opts.timeZone))}`);
      return;
    }
    this.fail(w, rec.error ?? 'phân tích lỗi');
  }
}

/** Khối "Lý do chạy lại" đưa vào prompt: điều kiện vừa khớp + kết luận cũ (ngắn). */
export function buildReanalysisContext(src: AnalysisRecord, w: ReanalysisWatch): string {
  const t = w.triggers[w.firedTrigger ?? 0]!;
  const r = src.result;
  const utc = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return [
    `Điều kiện vừa khớp: ${describeWatchTrigger(t)}${w.firedPrice !== undefined ? ` tại ${w.firedPrice}` : ''}, lúc ${utc(w.firedAt ?? w.statusAt)}.`,
    ...(t.note ? [`Cần kiểm tra: ${t.note.slice(0, 400)}`] : []),
    ...(r
      ? [
          `Lần trước (${utc(r.asOf)}): ${r.bias} · pha ${r.currentPhase ?? '?'} · ${r.schematic} · đứng ngoài.`,
          `Lý do đứng ngoài: ${(r.tradePlan?.reason ?? '').slice(0, 500)}`,
          `Xem lại khi: ${(r.tradePlan?.reconsiderWhen ?? '').slice(0, 600)}`,
        ]
      : []),
  ].join('\n');
}
