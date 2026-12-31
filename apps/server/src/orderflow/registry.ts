import type { OrderflowSymbolInfo, OrderflowSymbolState } from '@wca/shared';
import { incrementalVacuumOrderflow, type Db } from '../db/index.ts';
import type { OrderflowSourceRef } from './binanceOrderflow.ts';
import { calibrate, fetchFuturesSymbols, type FuturesSymbol, type OrderflowThresholds } from './calibrate.ts';
import { BOOK_RANGE_SQL, BookCollector, type CollectorOptions } from './collector.ts';
import { OrderflowSymbolRepo } from './symbolRepo.ts';

// Coin đang theo dõi order flow: danh sách mặc định từ env + lựa chọn trên UI (ưu tiên hơn). Bật / tắt collector lúc đang chạy.

const AVAILABLE_TTL_MS = 3_600_000;
const PRUNE_MS = 10 * 60_000;

/** Lỗi do yêu cầu của người dùng (kèm mã HTTP). */
export class OrderflowSymbolError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 502) {
    super(message);
  }
}

export interface OrderflowRegistryOptions {
  db: Db;
  /** Danh sách mặc định (`ORDERFLOW_BINANCE_SYMBOLS`). */
  defaults: readonly string[];
  max: number;
  sources: Record<string, OrderflowSourceRef>;
  /** Ngưỡng đặt sẵn (config / env): ưu tiên hơn ngưỡng tự đo. */
  buckets: Record<string, number>;
  bigTrade: Record<string, number>;
  absorb: Record<string, number>;
  wallMin: Record<string, number>;
  sampleSec: number;
  sampleRangePct: number;
  sampleRangePctBySymbol: Record<string, number>;
  resyncMin: number;
  resyncMinBySymbol: Record<string, number>;
  edgeResyncPct: number;
  edgeResyncMinSec: number;
  /** Giờ giữ mẫu thô + lệnh lớn (mọi coin). */
  retainH: number;
  /** Giờ giữ cột heatmap 5 phút. */
  heatmapRetainH: number;
  /** Coin có heatmap mặc định (`ORDERFLOW_HEATMAP_SYMBOLS`). */
  heatmapDefaults: readonly string[];
  fetchImpl?: typeof fetch;
  createCollector?: (opts: CollectorOptions) => BookCollector;
  calibrateFn?: typeof calibrate;
  now?: () => number;
  log?: (msg: string) => void;
}

export type OrderflowChange = 'collector' | 'heatmap';

/** Coin thêm từ UI: futures 1000 mức nên lấy mẫu ±3% và chụp lại 5 phút/lần (như 8 top coin). */
const NEW_COIN = { sampleRangePct: 3, resyncMin: 5 };

export class OrderflowRegistry {
  /** Collector đang chạy. Object này (và các bảng ngưỡng dưới) được sửa tại chỗ: nơi dùng giữ tham chiếu là thấy thay đổi. */
  readonly collectors: Record<string, BookCollector> = {};
  readonly sources: Record<string, OrderflowSourceRef>;
  readonly buckets: Record<string, number>;
  readonly absorb: Record<string, number>;
  readonly wallMin: Record<string, number>;
  private readonly bigTrade: Record<string, number>;

  private readonly repo: OrderflowSymbolRepo;
  private readonly now: () => number;
  private readonly wanted = new Set<string>();
  private readonly heatmap: Set<string>;
  private readonly errors = new Map<string, string>();
  private readonly calibrations = new Map<string, AbortController>();
  /** Đo ngưỡng từng coin một (giới hạn tốc độ REST). */
  private calibrateChain: Promise<void> = Promise.resolve();
  /** Bật / tắt nối tiếp: bấm nhanh không tạo hai collector cho một coin. */
  private changeChain: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(symbol: string, change: OrderflowChange) => void>();
  private availableCache: { at: number; list: Promise<FuturesSymbol[]> } | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly opts: OrderflowRegistryOptions) {
    this.repo = new OrderflowSymbolRepo(opts.db);
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.sources = { ...opts.sources };
    this.buckets = { ...opts.buckets };
    this.bigTrade = { ...opts.bigTrade };
    this.absorb = { ...opts.absorb };
    this.wallMin = { ...opts.wallMin };
    const rows = this.repo.list();
    for (const r of rows) if (r.thresholds) this.useThresholds(r.symbol, r.thresholds);
    for (const s of opts.defaults) this.wanted.add(s);
    this.heatmap = new Set(opts.heatmapDefaults);
    for (const r of rows) {
      if (r.enabled) this.wanted.add(r.symbol);
      else this.wanted.delete(r.symbol);
      if (r.heatmap === true) this.heatmap.add(r.symbol);
      else if (r.heatmap === false) this.heatmap.delete(r.symbol);
    }
    // Dựng sẵn collector (chưa mở socket) để danh sách symbol đủ ngay khi khởi động.
    for (const s of this.wanted) if (this.ready(s)) this.collectors[s] = this.build(s);
  }

  start(): void {
    for (const c of Object.values(this.collectors)) c.start();
    for (const s of this.wanted) if (!this.collectors[s]) this.queueCalibration(s);
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_MS);
    this.pruneTimer.unref?.();
  }

  /** Dừng hẳn; chờ thao tác đang chạy xong để không ghi vào DB đã đóng. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    for (const c of this.calibrations.values()) c.abort();
    for (const c of Object.values(this.collectors)) c.stop();
    await Promise.all([this.calibrateChain, this.changeChain]);
  }

  /** Báo khi collector của một coin được thêm / bỏ, hoặc heatmap được bật / tắt. */
  subscribe(listener: (symbol: string, change: OrderflowChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Mã futures chọn được (cache 1 giờ). */
  available(): Promise<FuturesSymbol[]> {
    const at = Date.now();
    if (this.availableCache && at - this.availableCache.at < AVAILABLE_TTL_MS) return this.availableCache.list;
    const list = fetchFuturesSymbols(this.opts.fetchImpl);
    const entry = { at, list };
    this.availableCache = entry;
    list.catch(() => {
      if (this.availableCache === entry) this.availableCache = null;
    });
    return list;
  }

  /** Bật (kể cả thử đo lại sau lỗi) hoặc tắt một coin. */
  setEnabled(symbol: string, enabled: boolean): Promise<void> {
    const run = this.changeChain.then(() => (enabled ? this.enable(symbol) : this.disable(symbol)));
    this.changeChain = run.catch(() => undefined);
    return run;
  }

  /** Bật / tắt heatmap sổ lệnh; không đụng tới collector. */
  setHeatmap(symbol: string, on: boolean): Promise<void> {
    const run = this.changeChain.then(() => {
      if (this.stopped) return;
      if (!this.wanted.has(symbol)) throw new OrderflowSymbolError(`${symbol} chưa bật order flow`, 400);
      if (this.heatmap.has(symbol) === on) return;
      this.repo.setHeatmap(symbol, on, this.now());
      if (on) this.heatmap.add(symbol);
      else this.heatmap.delete(symbol);
      this.notify(symbol, 'heatmap');
    });
    this.changeChain = run.catch(() => undefined);
    return run;
  }

  /** Coin có heatmap (gồm cả coin đang tắt order flow). */
  heatmapSymbols(): string[] {
    return [...this.heatmap];
  }

  /** Coin đang bật, rồi coin đã tắt mà là mặc định hoặc còn dữ liệu. */
  list(watchesOf: (symbol: string) => number = () => 0): OrderflowSymbolInfo[] {
    const off = new Set([...this.opts.defaults, ...this.repo.list().map(r => r.symbol)].filter(s => !this.wanted.has(s)));
    const out = [...this.wanted].map(s => this.info(s, true, watchesOf(s)));
    for (const s of off) {
      const info = this.info(s, false, watchesOf(s));
      if (info.historyMin > 0 || this.opts.defaults.includes(s)) out.push(info);
    }
    return out;
  }

  private info(symbol: string, enabled: boolean, watches: number): OrderflowSymbolInfo {
    const base = { symbol, enabled, source: this.sourceOf(symbol), watches, heatmap: this.heatmap.has(symbol) };
    const st = this.collectors[symbol]?.status();
    if (st) {
      const state: OrderflowSymbolState = st.connected && st.synced ? 'running' : 'connecting';
      return { ...base, state, historyMin: st.historyMin, ...(state === 'connecting' && st.error ? { error: st.error } : {}) };
    }
    const { lo, hi } = this.opts.db.prepare(BOOK_RANGE_SQL).get(symbol, symbol) as { lo: number | null; hi: number | null };
    const historyMin = lo !== null && hi !== null ? Math.round((hi - lo) / 60) : 0;
    const error = this.errors.get(symbol);
    const state: OrderflowSymbolState = !enabled ? 'off' : error ? 'error' : 'calibrating';
    return { ...base, state, historyMin, ...(state === 'error' ? { error } : {}) };
  }

  private async enable(symbol: string): Promise<void> {
    if (this.stopped) return;
    if (!this.wanted.has(symbol)) {
      if (this.wanted.size >= this.opts.max) throw new OrderflowSymbolError(`Đã theo dõi tối đa ${this.opts.max} coin, tắt bớt một coin trước`, 409);
      if (!this.opts.defaults.includes(symbol) && !this.sources[symbol]) await this.assertAvailable(symbol);
      if (this.stopped) return;
    }
    // Coin lần đầu thêm từ UI: bật heatmap sẵn.
    const isNew = !this.opts.defaults.includes(symbol) && !this.repo.list().some(r => r.symbol === symbol);
    this.repo.setEnabled(symbol, true, this.now());
    if (isNew) {
      this.repo.setHeatmap(symbol, true, this.now());
      this.heatmap.add(symbol);
    }
    this.wanted.add(symbol);
    if (this.collectors[symbol]) return;
    if (this.ready(symbol)) this.launch(symbol);
    else this.queueCalibration(symbol);
  }

  private async disable(symbol: string): Promise<void> {
    if (this.stopped || !this.wanted.has(symbol)) return;
    this.repo.setEnabled(symbol, false, this.now());
    this.wanted.delete(symbol);
    this.errors.delete(symbol);
    this.calibrations.get(symbol)?.abort();
    this.calibrations.delete(symbol);
    const c = this.collectors[symbol];
    if (!c) return;
    delete this.collectors[symbol];
    c.stop();
    this.opts.log?.(`[orderflow] ${symbol}: ngừng theo dõi`);
    this.notify(symbol, 'collector');
  }

  private async assertAvailable(symbol: string): Promise<void> {
    let list: FuturesSymbol[];
    try {
      list = await this.available();
    } catch (err) {
      throw new OrderflowSymbolError(`Không lấy được danh sách mã Binance Futures: ${(err as Error).message}`, 502);
    }
    if (!list.some(s => s.symbol === symbol)) throw new OrderflowSymbolError(`${symbol} không giao dịch trên Binance Futures`, 400);
  }

  private sourceOf(symbol: string): OrderflowSourceRef {
    return this.sources[symbol] ?? { market: 'futures', symbol };
  }

  /** Đủ ngưỡng để thu. */
  private ready(symbol: string): boolean {
    return [this.buckets, this.bigTrade, this.absorb, this.wallMin].every(t => t[symbol] !== undefined);
  }

  /** Điền ngưỡng tự đo vào chỗ config / env chưa đặt. */
  private useThresholds(symbol: string, t: OrderflowThresholds): void {
    this.buckets[symbol] ??= t.bucket;
    this.bigTrade[symbol] ??= t.bigTrade;
    this.absorb[symbol] ??= t.absorb;
    this.wallMin[symbol] ??= t.wallMin;
  }

  private build(symbol: string): BookCollector {
    const o = this.opts;
    // Coin không khai báo nguồn → futures cùng tên; ghi lại để phần quy đổi giá / worker dùng chung.
    const isNew = !o.sources[symbol];
    const source = (this.sources[symbol] ??= this.sourceOf(symbol));
    return (o.createCollector ?? (c => new BookCollector(c)))({
      symbol,
      sourceSymbol: source.symbol,
      market: source.market,
      db: o.db,
      bucket: this.buckets[symbol]!,
      sampleRangePct: o.sampleRangePctBySymbol[symbol] ?? (isNew ? o.sampleRangePct || NEW_COIN.sampleRangePct : o.sampleRangePct),
      sampleSec: o.sampleSec,
      retainH: o.retainH,
      resyncMin: o.resyncMinBySymbol[symbol] ?? (isNew ? NEW_COIN.resyncMin : o.resyncMin),
      edgeResyncPct: o.edgeResyncPct,
      edgeResyncMinSec: o.edgeResyncMinSec,
      bigTradeQty: this.bigTrade[symbol]!,
      ...(o.log ? { log: o.log } : {}),
    });
  }

  private launch(symbol: string): void {
    const c = this.build(symbol);
    this.collectors[symbol] = c;
    c.start();
    this.opts.log?.(`[orderflow] ${symbol}: bắt đầu theo dõi`);
    this.notify(symbol, 'collector');
  }

  private notify(symbol: string, change: OrderflowChange): void {
    for (const l of this.listeners) l(symbol, change);
  }

  private queueCalibration(symbol: string): void {
    if (this.calibrations.has(symbol)) return;
    this.errors.delete(symbol);
    const abort = new AbortController();
    this.calibrations.set(symbol, abort);
    this.calibrateChain = this.calibrateChain.then(async () => {
      if (abort.signal.aborted) return;
      try {
        const src = this.sourceOf(symbol);
        if (src.market !== 'futures') throw new Error('nguồn spot phải đặt ngưỡng qua env ORDERFLOW_*');
        const meta = (await this.available()).find(s => s.symbol === src.symbol);
        if (!meta) throw new Error(`${src.symbol} không giao dịch trên Binance Futures`);
        const t = await (this.opts.calibrateFn ?? calibrate)(meta, { signal: abort.signal, ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}) });
        // Bị tắt (hoặc server dừng) trong lúc đo → bỏ kết quả.
        if (abort.signal.aborted) return;
        this.repo.setThresholds(symbol, t, this.now());
        this.useThresholds(symbol, t);
        this.opts.log?.(`[orderflow] ${symbol}: ngưỡng tự đo bucket ${t.bucket}, lệnh lớn ${t.bigTrade}, hấp thụ ${t.absorb}, tường ${t.wallMin}`);
        this.launch(symbol);
      } catch (err) {
        if (abort.signal.aborted) return;
        this.errors.set(symbol, `Đo ngưỡng lỗi: ${(err as Error).message}`);
        this.opts.log?.(`[orderflow] ${symbol}: đo ngưỡng lỗi: ${(err as Error).message}`);
      } finally {
        if (this.calibrations.get(symbol) === abort) this.calibrations.delete(symbol);
      }
    });
  }

  /** Dọn cột heatmap quá hạn của mọi coin + mẫu thô, lệnh lớn của coin không còn collector (coin đang chạy tự dọn). */
  prune(): void {
    const { db } = this.opts;
    const now = this.now();
    let removed = 0;
    for (const table of ['book_samples', 'big_trades', 'book_heat_cols'] as const) {
      // Nhảy theo index thay cho DISTINCT (quét cả bảng).
      const next = db.prepare(`SELECT MIN(symbol) AS s FROM ${table} WHERE symbol > ?`);
      const del = db.prepare(`DELETE FROM ${table} WHERE symbol = ? AND t < ?`);
      for (let s = (next.get('') as { s: string | null }).s; s !== null; s = (next.get(s) as { s: string | null }).s) {
        const heat = table === 'book_heat_cols';
        if (!heat && this.collectors[s]) continue;
        removed += del.run(s, now - (heat ? this.opts.heatmapRetainH : this.opts.retainH) * 3600).changes;
      }
    }
    if (removed) incrementalVacuumOrderflow(db);
  }
}
