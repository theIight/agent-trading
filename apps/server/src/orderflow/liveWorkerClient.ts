import { Worker } from 'node:worker_threads';
import type { LiveComputeRequest, LiveComputeResult, LiveRunner } from './binanceOrderflow.ts';
import type { LiveWorkerData, LiveWorkerRequest, LiveWorkerResponse } from './liveWorker.ts';

export interface LiveWorkerClientOptions {
  data: LiveWorkerData;
  /** Quá hạn → terminate worker + báo lỗi (BinanceOrderflow tự tính tại chỗ). */
  timeoutMs?: number;
  /** Mặc định `liveWorker.ts` cạnh file này (kế thừa execArgv → chạy được dưới tsx). */
  file?: URL;
  execArgv?: string[];
  log?: (msg: string) => void;
}

interface Pending {
  resolve: (r: LiveComputeResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** Gọi worker thread tính order flow live; tự dựng lại worker sau lỗi / quá hạn. Một request một lúc không bắt buộc (id theo từng lời gọi). */
export class LiveWorkerClient implements LiveRunner {
  private worker: Worker | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private closed = false;

  constructor(private readonly opts: LiveWorkerClientOptions) {}

  compute(req: LiveComputeRequest): Promise<LiveComputeResult> {
    if (this.closed) return Promise.reject(new Error('worker đã đóng'));
    const worker = this.ensure();
    const id = ++this.seq;
    return new Promise<LiveComputeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`quá hạn ${this.opts.timeoutMs ?? 30_000}ms`));
        this.reset(worker); // worker có thể đang kẹt → dựng lại ở lần sau
      }, this.opts.timeoutMs ?? 30_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, req } satisfies LiveWorkerRequest);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const w = this.worker;
    this.worker = null;
    this.failAll(new Error('worker đã đóng'));
    await w?.terminate();
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(this.opts.file ?? new URL('./liveWorker.ts', import.meta.url), {
      workerData: this.opts.data,
      ...(this.opts.execArgv ? { execArgv: this.opts.execArgv } : {}),
    });
    w.unref();
    w.on('message', (m: LiveWorkerResponse) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.res);
      else p.reject(new Error(m.error));
    });
    w.on('error', err => {
      this.opts.log?.(`[orderflow] worker lỗi: ${err.message}`);
      this.reset(w, err);
    });
    w.on('exit', code => {
      if (this.worker === w) this.reset(w, new Error(`worker thoát (code ${code})`));
    });
    this.worker = w;
    return w;
  }

  private reset(w: Worker, err = new Error('worker được dựng lại')): void {
    if (this.worker === w) this.worker = null;
    this.failAll(err);
    void w.terminate();
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }
}
