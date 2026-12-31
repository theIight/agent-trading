import {
  BOOK_HEAT_LIVE_GRACE_SEC,
  BOOK_HEAT_LIVE_MAX_AGE_SEC,
  BOOK_HEATMAP_HOURS,
  BOOK_HEATMAP_MAX_COLS,
  cleanPrice,
  roundPrice, type BookHeatmap, type WallSegment } from '@wca/shared';
import { buildBaseColumns, buildHeatColumns, buildLiveCells, colStart, HEAT_BASE_SEC, mergeHeatCols, type HeatColumn } from './bookHeatmap.ts';
import type { HeatColumnStore } from './heatStore.ts';
import { basisByMinute, buildSnapshot, medianBasis, WallTracker, type BinanceOrderflowSnapshot, type SpotCandle } from './calc.ts';
import type { BookSample } from './localBook.ts';
import type { BookMarket } from './localBook.ts';
import { BINANCE_FUTURES_REST, BINANCE_SPOT_REST, BookCollector, type CollectorStatus } from './collector.ts';

// Order flow Binance (spot hoặc USDⓈ-M futures): quản lý collector theo symbol chart, lấy nến 1m nguồn (taker buy)
// và dựng bản tóm tắt cho agent. Giá nguồn được quy đổi về giá chart bằng basis ổn định.

/** Nguồn Binance của một symbol chart. */
export interface OrderflowSourceRef {
  market: BookMarket;
  symbol: string;
}

/** Nguồn của symbol chart (mặc định: spot cùng tên). */
export function sourceOf(sources: Record<string, OrderflowSourceRef> | undefined, symbol: string): OrderflowSourceRef {
  return sources?.[symbol] ?? { market: 'spot', symbol };
}

/** Tên nguồn hiển thị cho agent/panel. */
export function venueLabel(src: OrderflowSourceRef): string {
  return src.market === 'futures' ? `Binance Futures ${src.symbol} perp` : 'Binance spot';
}

export interface OrderflowSource {
  samples(from: number, to: number): ReturnType<BookCollector['samples']>;
  rawSamples(from: number, to: number): BookSample[];
  trades(from: number, to: number): ReturnType<BookCollector['trades']>;
  status(): CollectorStatus;
}

/** Đầu vào phần tính nặng của bản live (đã chuẩn bị ở tiến trình chính: nến + basis cần mạng). */
export interface LiveComputeRequest {
  symbol: string;
  now: number;
  appPrice: number | null;
  candles: SpotCandle[];
  offset: number;
}

/** Kết quả phần nặng: snapshot (chưa có ghi chú theo trạng thái socket) + tường thô (chưa quy đổi giá). */
export interface LiveComputeResult {
  base: BinanceOrderflowSnapshot;
  segments: WallSegment[];
}

/** Nơi chạy phần tính nặng (worker thread); lỗi / quá hạn → `live()` tự tính tại chỗ. */
export interface LiveRunner {
  compute(req: LiveComputeRequest): Promise<LiveComputeResult>;
}

export interface BinanceOrderflowOptions {
  /** Có → `live()` đẩy phần tính nặng sang đây thay vì chặn event loop. */
  liveRunner?: LiveRunner;
  log?: (msg: string) => void;
  collectors: Record<string, OrderflowSource>;
  /** Symbol chart → nguồn Binance; thiếu = spot cùng tên. */
  sources?: Record<string, OrderflowSourceRef>;
  buckets: Record<string, number>;
  absorptionQty: Record<string, number>;
  /** Ngưỡng khối lượng tối thiểu của tường (lịch sử tường), theo symbol. */
  wallMin?: Record<string, number>;
  /** Offset dự phòng giá nguồn − giá chart theo symbol (khi không tính được basis). */
  offsets?: Record<string, number>;
  /** Nến 1m của chart ĐÃ ĐÓNG ~24h, để tính basis; không có → dùng offset dự phòng. */
  chartCandles?: (symbol: string) => Promise<readonly { time: number; close: number }[]>;
  /** Symbol có heatmap sổ lệnh (hàm = đổi được lúc đang chạy); thiếu = mọi symbol. */
  heatmapSymbols?: readonly string[] | (() => readonly string[]);
  /** Cột heatmap 5 phút lưu DB (khung ≥ 5 phút xem được lịch sử dài); thiếu → mọi khung dựng từ mẫu thô 24h. */
  heatStore?: HeatColumnStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Cửa sổ dữ liệu: sổ lệnh 4 giờ gần nhất để tính tường (persistMin tối đa 240); nến/lệnh lớn 24 giờ. */
export const BOOK_WINDOW_MIN = 240;
export const TRADE_WINDOW_H = 24;

type RawSpotKline = [number, string, string, string, string, string, number, string, number, string, ...unknown[]];

export function parseSpotKline(k: RawSpotKline): SpotCandle {
  return {
    time: Math.floor(k[0] / 1000),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    takerBuy: Number(k[9]),
  };
}

/** Đơn vị khối lượng theo symbol Binance (XAUUSDT: 1 hợp đồng = 1 oz). */
export function sizeUnit(sourceSymbol: string): string {
  const base = sourceSymbol.endsWith('USDT') ? sourceSymbol.slice(0, -4) : '';
  return base === 'XAU' || base === 'PAXG' ? 'oz' : base;
}

/** Bản live dùng lại trong khoảng này (nhiều tab / poll dồn). */
export const LIVE_CACHE_SEC = 10;
/** Cửa sổ lịch sử tường trên chart. */
export const WALL_HISTORY_H = 24;
/** Hai mẫu cách nhau quá số giây này = mất dữ liệu (snapshot chỉ dùng đoạn liên tục cuối). */
const BOOK_GAP_SEC = 300;

export interface LiveOrderflowSnapshot extends BinanceOrderflowSnapshot {
  /** Lịch sử tường 24h (giá chart = spot − basis: hiện tại cho tường còn tồn tại, lúc kết thúc cho tường đã hết). */
  wallSegments: WallSegment[];
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

export class BinanceOrderflow {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  /** Nến 1m nguồn đã đóng theo symbol: chỉ tải thêm phần mới. */
  private readonly candleCache = new Map<string, SpotCandle[]>();
  private readonly liveCache = new Map<string, { at: number; snap: Promise<LiveOrderflowSnapshot> }>();
  /** Mẫu sổ lệnh đã parse theo symbol: chỉ đọc thêm mẫu mới từ SQLite. */
  private readonly sampleCache = new Map<string, BookSample[]>();
  /** Nến chart đã đóng theo symbol, cache theo phút đóng gần nhất. */
  private readonly chartCache = new Map<string, { minute: number; candles: readonly { time: number; close: number }[] }>();
  /** Cột heatmap sổ lệnh đã đóng (và đã qua 1 phút để basis ổn định) theo `symbol:colSec`. */
  private readonly heatCache = new Map<string, HeatColumn[]>();
  /** Lượt ghi cột heatmap 5 phút đang chạy theo symbol. */
  private readonly heatPersist = new Map<string, Promise<void>>();
  /** Trạng thái lịch sử tường theo symbol (tính tăng dần). */
  readonly wallTrackers = new Map<string, WallTracker>();
  /** Số request klines đã gọi (để test cache). */
  klineRequests = 0;

  constructor(private readonly opts: BinanceOrderflowOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get symbols(): string[] {
    return Object.keys(this.opts.collectors);
  }

  has(symbol: string): boolean {
    return symbol in this.opts.collectors;
  }

  get heatmapSymbols(): string[] {
    const opt = this.opts.heatmapSymbols;
    const list = typeof opt === 'function' ? opt() : opt;
    return list ? this.symbols.filter(s => list.includes(s)) : this.symbols;
  }

  /** Collector của symbol vừa được thêm / bỏ: bỏ mọi cache (ngưỡng, khoảng dữ liệu có thể đã khác). */
  forget(symbol: string): void {
    for (const m of [this.candleCache, this.liveCache, this.sampleCache, this.chartCache, this.wallTrackers]) m.delete(symbol);
    for (const key of [...this.heatCache.keys()]) if (key.startsWith(`${symbol}:`)) this.heatCache.delete(key);
  }

  status(symbol: string): CollectorStatus | null {
    return this.opts.collectors[symbol]?.status() ?? null;
  }

  source(symbol: string): OrderflowSourceRef {
    return sourceOf(this.opts.sources, symbol);
  }

  /** Nến 1m nguồn (spot / futures Binance) ĐÃ ĐÓNG trong `hours` giờ tới `now` (cache, chỉ tải phần mới). */
  async spotCandles(symbol: string, now: number, hours = TRADE_WINDOW_H): Promise<SpotCandle[]> {
    const from = now - hours * 3600;
    const cached = (this.candleCache.get(symbol) ?? []).filter(c => c.time >= from && c.time + 60 <= now);
    const lastTime = cached.at(-1)?.time;
    // Đã có nến đóng mới nhất → không gọi Binance.
    if (cached.length && cached[0]!.time < from + 60 && lastTime !== undefined && lastTime + 120 > now) return cached;
    const startSec = cached.length && cached[0]!.time < from + 60 ? lastTime! + 60 : from;
    const fresh = await this.fetchSpotCandles(symbol, startSec, now);
    const merged = startSec === from ? fresh : [...cached, ...fresh.filter(c => c.time > lastTime!)];
    this.candleCache.set(symbol, merged);
    return merged;
  }

  private async fetchSpotCandles(symbol: string, fromSec: number, now: number): Promise<SpotCandle[]> {
    const out: SpotCandle[] = [];
    const src = this.source(symbol);
    const base = src.market === 'futures' ? `${BINANCE_FUTURES_REST}/fapi/v1/klines` : `${BINANCE_SPOT_REST}/api/v3/klines`;
    let start = fromSec * 1000;
    const end = now * 1000;
    while (start < end) {
      const params = new URLSearchParams({ symbol: src.symbol, interval: '1m', startTime: String(start), endTime: String(end), limit: '1000' });
      this.klineRequests++;
      const res = await this.fetchImpl(`${base}?${params}`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`Binance ${src.market} klines ${res.status}`);
      const rows = (await res.json()) as RawSpotKline[];
      if (!rows.length) break;
      out.push(...rows.map(parseSpotKline));
      start = rows.at(-1)![0] + 60_000;
      if (rows.length < 1000) break;
    }
    return out.filter(c => c.time + 60 <= now);
  }

  /** Mẫu sổ lệnh trong `hours` giờ tới `now` (cache, chỉ đọc mẫu mới). */
  historySamples(symbol: string, now: number, hours = WALL_HISTORY_H): BookSample[] {
    const src = this.opts.collectors[symbol];
    if (!src) return [];
    const from = now - hours * 3600;
    const cached = (this.sampleCache.get(symbol) ?? []).filter(s => s.t >= from);
    const lastT = cached.at(-1)?.t;
    const fresh = src.rawSamples(lastT !== undefined ? lastT + 1 : from, now);
    const merged = [...cached, ...fresh];
    this.sampleCache.set(symbol, merged);
    return merged;
  }

  /**
   * Basis nguồn − chart tại thời điểm bất kỳ: trung vị 60 phút `close nguồn − close chart` (chỉ đổi khi có nến đóng mới).
   * Thiếu dữ liệu → offset dự phòng (`fallback = true`).
   */
  async basisFn(symbol: string, now: number): Promise<{ at: (t: number) => number; current: number; fallback: boolean }> {
    const fallbackValue = this.opts.offsets?.[symbol] ?? 0;
    let chart: readonly { time: number; close: number }[] = [];
    if (this.opts.chartCandles) {
      const minute = Math.floor(now / 60) * 60;
      const hit = this.chartCache.get(symbol);
      if (hit && hit.minute === minute) chart = hit.candles;
      else {
        try {
          chart = await this.opts.chartCandles(symbol);
          this.chartCache.set(symbol, { minute, candles: chart });
        } catch {
          chart = hit?.candles ?? [];
        }
      }
    }
    const byMin = basisByMinute(await this.spotCandles(symbol, now), chart);
    // Làm tròn basis theo độ lớn giá chart (SUI 0,77 cần 6 chữ số, BTC 2).
    const ref = chart.at(-1)?.close ?? 1e4;
    const lastClosed = Math.floor(now / 60) * 60 - 60;
    // Thị trường nghỉ (vàng cuối tuần): không có cặp nến mới → dùng basis của phút gần nhất còn dữ liệu.
    const lastPair = [...byMin.keys()].reduce((m, t) => (t <= lastClosed && t > m ? t : m), -Infinity);
    const cur = medianBasis(byMin, lastClosed, 60, ref) ?? (Number.isFinite(lastPair) ? medianBasis(byMin, lastPair, 60, ref) : null);
    const current = cur ?? fallbackValue;
    return { at: t => medianBasis(byMin, Math.min(Math.floor(t / 60) * 60, lastClosed), 60, ref) ?? current, current, fallback: cur === null };
  }

  /**
   * Mẫu sổ lệnh liên tục gần nhất trong BOOK_WINDOW_MIN phút (bỏ phần trước khoảng mất dữ liệu > 5 phút), lấy từ cache đã parse
   * thay vì đọc lại SQLite + JSON.parse mỗi lần (cùng kết quả với `collector.samples`).
   */
  bookWindowSamples(symbol: string, now: number): BookSample[] {
    const from = now - BOOK_WINDOW_MIN * 60;
    const all = this.historySamples(symbol, now);
    let i = all.length;
    while (i > 0 && all[i - 1]!.t > now) i--;
    const end = i;
    while (i > 0 && all[i - 1]!.t >= from && (i === end || all[i]!.t - all[i - 1]!.t <= BOOK_GAP_SEC)) i--;
    return all.slice(i, end);
  }

  /** Lịch sử tường 24h (chưa quy đổi giá), tính tăng dần: mỗi lần chỉ xử lý mẫu mới. */
  async wallSegments(symbol: string, now: number): Promise<WallSegment[]> {
    const candles = await this.spotCandles(symbol, now);
    let tracker = this.wallTrackers.get(symbol);
    if (!tracker) {
      tracker = new WallTracker({ bucket: this.opts.buckets[symbol] ?? 10, minSize: this.opts.wallMin?.[symbol] ?? 0 });
      this.wallTrackers.set(symbol, tracker);
    }
    tracker.push(this.historySamples(symbol, now), candles);
    return tracker.segments(now - WALL_HISTORY_H * 3600);
  }

  /** Ghi các cột heatmap 5 phút đã đóng còn thiếu vào DB (lần đầu: dựng lại từ mọi mẫu thô còn giữ). Gọi chồng → chờ lượt đang chạy. */
  persistHeatCols(symbol: string): Promise<void> {
    const running = this.heatPersist.get(symbol);
    if (running) return running;
    const p = this.doPersistHeatCols(symbol).finally(() => this.heatPersist.delete(symbol));
    this.heatPersist.set(symbol, p);
    return p;
  }

  private async doPersistHeatCols(symbol: string): Promise<void> {
    const store = this.opts.heatStore;
    const src = this.opts.collectors[symbol];
    if (!store || !src || !this.heatmapSymbols.includes(symbol)) return;
    const now = this.now();
    // Cột đóng + 60s: nến 1m cuối của cột đã có → basis ổn định.
    const end = colStart(now - 60, HEAT_BASE_SEC);
    const last = store.lastT(symbol);
    const oldest = now - store.retainH * 3600;
    let from = last !== null ? Math.max(last + HEAT_BASE_SEC, colStart(oldest, HEAT_BASE_SEC)) : colStart(Math.max(src.status().since ?? end, oldest), HEAT_BASE_SEC);
    if (from >= end) return;
    const basis = await this.basisFn(symbol, now);
    // Chưa tính được basis (mất mạng lúc khởi động): không ghi cố định offset dự phòng, để lượt sau.
    if (basis.fallback && this.opts.chartCandles) return;
    const bucket = this.opts.buckets[symbol] ?? 10;
    while (from < end) {
      const to = Math.min(from + 3600, end);
      const cols = buildBaseColumns(src.rawSamples(from, to - 1), { colSec: HEAT_BASE_SEC, bucket, basisAt: t => basis.at(t) });
      if (cols.length) store.insert(symbol, cols);
      from = to;
      // Dựng lại nhiều ngày: nhường event loop giữa các giờ.
      if (from < end) await yieldLoop();
    }
  }

  /** Cột `colSec` (bội số 5 phút) từ `from` tới `now`: cột 5 phút trong DB + phần chưa ghi dựng từ mẫu thô. */
  private async heatColsFromStore(store: HeatColumnStore, symbol: string, colSec: number, from: number, now: number, basisAt: (t: number) => number) {
    await this.persistHeatCols(symbol).catch((err: Error) => this.opts.log?.(`[orderflow] ${symbol}: ghi cột heatmap lỗi: ${err.message}`));
    const last = store.lastT(symbol);
    const savedTo = last === null ? Number.NEGATIVE_INFINITY : last + HEAT_BASE_SEC;
    const tailFrom = Math.max(from, savedTo);
    const tail = buildBaseColumns(
      this.historySamples(symbol, now).filter(s => s.t >= tailFrom && s.t <= now),
      { colSec: HEAT_BASE_SEC, bucket: this.opts.buckets[symbol] ?? 10, basisAt },
    );
    const cols: HeatColumn[] = [];
    // Mỗi lượt ≤ 1 ngày (tròn cột) rồi nhường event loop.
    const step = Math.max(colSec, Math.floor(86_400 / colSec) * colSec);
    for (let a = from; a <= now; a += step) {
      const b = a + step;
      cols.push(...mergeHeatCols([...store.read(symbol, a, Math.min(b, savedTo)), ...tail.filter(c => c.t >= a && c.t < b)], colSec));
      if (b <= now) await yieldLoop();
    }
    return { cols, savedTo };
  }

  /**
   * Heatmap sổ lệnh theo cột `colSec` (≥ 60): khung bội số 5 phút xem tối đa `BOOK_HEATMAP_HOURS` (DB), khung nhỏ hơn tối đa 24h (mẫu thô). `after` = mở cột ĐÃ ĐÓNG cuối cùng client có → chỉ trả cột sau đó.
   * Cột đã đóng (cộng 1 phút cho basis ổn định) được cache, mỗi lần chỉ tính cột mới + cột đang chạy.
   */
  async bookHeatmap(symbol: string, colSecIn: number, after?: number): Promise<BookHeatmap> {
    const src = this.opts.collectors[symbol];
    if (!src) throw new Error(`Chưa bật order flow Binance cho ${symbol}`);
    const now = this.now();
    const colSec = Math.max(60, Math.floor(colSecIn));
    const bucket = this.opts.buckets[symbol] ?? 10;
    const store = colSec % HEAT_BASE_SEC === 0 ? this.opts.heatStore : undefined;
    const hours = store ? BOOK_HEATMAP_HOURS : WALL_HISTORY_H;
    const from = colStart(Math.max(now - hours * 3600, now - (BOOK_HEATMAP_MAX_COLS - 1) * colSec), colSec);
    const basis = await this.basisFn(symbol, now);
    const key = `${symbol}:${colSec}`;
    const cached = (this.heatCache.get(key) ?? []).filter(c => c.t >= from);
    const freshFrom = cached.length ? cached.at(-1)!.t + colSec : from;
    const history = this.historySamples(symbol, now);
    const basisAt = (t: number) => basis.at(t);
    const { cols: fresh, savedTo } = store
      ? await this.heatColsFromStore(store, symbol, colSec, freshFrom, now, basisAt)
      : { cols: buildHeatColumns(history.filter(s => s.t >= freshFrom && s.t <= now), { colSec, bucket, basisAt }), savedTo: Number.POSITIVE_INFINITY };
    // Khung đọc từ DB: chỉ cache cột đã ghi đủ (chưa ghi được thì lần sau dựng lại).
    const stable = (c: HeatColumn) => c.t + colSec + 60 <= now && c.t + colSec <= savedTo;
    const closedFresh = fresh.filter(stable);
    const cols = [...cached, ...closedFresh];
    this.heatCache.set(key, cols);
    const all = [...cols, ...fresh.filter(c => !stable(c))];
    const out = after !== undefined && Number.isFinite(after) ? all.filter(c => c.t > after) : all;
    const last = out.at(-1);
    // Sổ lệnh còn hiện hữu (kéo dài sang phải): chỉ khi mẫu mới nhất còn tươi.
    const tail = history.filter(s => s.t >= now - BOOK_HEAT_LIVE_MAX_AGE_SEC - BOOK_HEAT_LIVE_GRACE_SEC);
    const cells = buildLiveCells(tail, { bucket, now, graceSec: BOOK_HEAT_LIVE_GRACE_SEC });
    const live =
      cells && now - cells.t <= BOOK_HEAT_LIVE_MAX_AGE_SEC
        ? { t: cells.t, shift: cleanPrice(basis.current), graceSec: BOOK_HEAT_LIVE_GRACE_SEC, data: cells.data }
        : undefined;
    return {
      symbol,
      colSec,
      bucket,
      cols: out.map(c => c.t),
      shift: out.map(c => c.shift),
      data: out.map(c => c.data),
      unit: sizeUnit(this.source(symbol).symbol),
      partialLast: Boolean(last && last.t + colSec > now),
      asOf: now,
      ...(live ? { live } : {}),
    };
  }

  /** Order flow hiện tại cho chart (dùng lại bản tính trong LIVE_CACHE_SEC giây). */
  live(symbol: string, appPrice: () => Promise<number | null>): Promise<LiveOrderflowSnapshot> {
    const now = this.now();
    const hit = this.liveCache.get(symbol);
    if (hit && now - hit.at < LIVE_CACHE_SEC) return hit.snap;
    const snap = appPrice().then(async p => {
      const at = this.now();
      const candles = await this.spotCandles(symbol, at);
      const basis = await this.basisFn(symbol, at);
      const req: LiveComputeRequest = { symbol, now: at, appPrice: p, candles, offset: basis.current };
      const res = await this.runLive(req);
      const base = this.withSnapshotNotes(res.base, symbol, basis.fallback);
      // Tường đã kết thúc: basis lúc kết thúc → giá cố định mãi; tường còn tồn tại: basis hiện tại.
      const wallSegments = res.segments.map(sg => ({
        ...sg,
        price: roundPrice(sg.sourcePrice - (sg.end === null ? base.offset : basis.at(sg.end)), sg.sourcePrice),
      }));
      return { ...base, wallSegments };
    });
    this.liveCache.set(symbol, { at: now, snap });
    snap.catch(() => this.liveCache.delete(symbol));
    return snap;
  }

  private async runLive(req: LiveComputeRequest): Promise<LiveComputeResult> {
    const runner = this.opts.liveRunner;
    if (!runner) return this.computeLive(req);
    try {
      return await runner.compute(req);
    } catch (err) {
      this.opts.log?.(`[orderflow] worker lỗi (${req.symbol}): ${(err as Error).message} → tính tại chỗ`);
      return this.computeLive(req);
    }
  }

  /**
   * Phần tính nặng của bản live: đọc mẫu sổ lệnh + lệnh lớn từ SQLite, dựng snapshot và cập nhật lịch sử tường.
   * Đồng bộ, không dùng mạng → chạy được trong worker thread (instance riêng, cache riêng).
   */
  computeLive(req: LiveComputeRequest): LiveComputeResult {
    const base = this.buildBase(req.symbol, req.now, req.appPrice, req.candles, req.offset);
    let tracker = this.wallTrackers.get(req.symbol);
    if (!tracker) {
      tracker = new WallTracker({ bucket: this.opts.buckets[req.symbol] ?? 10, minSize: this.opts.wallMin?.[req.symbol] ?? 0 });
      this.wallTrackers.set(req.symbol, tracker);
    }
    tracker.push(this.historySamples(req.symbol, req.now), req.candles);
    return { base, segments: tracker.segments(req.now - WALL_HISTORY_H * 3600) };
  }

  /** Bản tóm tắt order flow tại `now`; quy đổi bằng basis ổn định; `appPrice` = giá chart lúc đó (tham khảo). */
  async snapshot(symbol: string, appPrice: number | null): Promise<BinanceOrderflowSnapshot> {
    if (!this.opts.collectors[symbol]) throw new Error(`Chưa bật order flow Binance cho ${symbol}`);
    const now = this.now();
    const candles = await this.spotCandles(symbol, now);
    const basis = await this.basisFn(symbol, now);
    return this.withSnapshotNotes(this.buildBase(symbol, now, appPrice, candles, basis.current), symbol, basis.fallback);
  }

  /** Dựng snapshot từ dữ liệu đã có (đồng bộ, không mạng). */
  private buildBase(symbol: string, now: number, appPrice: number | null, candles: SpotCandle[], offset: number): BinanceOrderflowSnapshot {
    const src = this.opts.collectors[symbol];
    if (!src) throw new Error(`Chưa bật order flow Binance cho ${symbol}`);
    const ref = this.source(symbol);
    return buildSnapshot({
      symbol,
      venue: venueLabel(ref),
      unit: sizeUnit(ref.symbol),
      now,
      bucket: this.opts.buckets[symbol] ?? 10,
      samples: this.bookWindowSamples(symbol, now),
      candles,
      trades: src.trades(now - TRADE_WINDOW_H * 3600, now),
      appPrice,
      absorptionMinQty: this.opts.absorptionQty[symbol] ?? Number.POSITIVE_INFINITY,
      offset,
    });
  }

  /** Ghi chú phụ thuộc trạng thái socket / basis (chỉ tiến trình chính biết) gắn vào snapshot. */
  private withSnapshotNotes(snap: BinanceOrderflowSnapshot, symbol: string, basisFallback: boolean): BinanceOrderflowSnapshot {
    const out = { ...snap, notes: [...snap.notes] };
    if (basisFallback) out.notes.push(`Chưa đủ dữ liệu nến chart để tính basis — dùng offset dự phòng ${snap.offset}`);
    const st = this.opts.collectors[symbol]?.status();
    if (st && this.source(symbol).market === 'futures' && st.coverHigh > st.coverLow) {
      const half = roundPrice((st.coverHigh - st.coverLow) / 2, st.coverHigh);
      out.notes.push(`Sổ lệnh futures chỉ phủ khoảng ±${half} quanh giá (snapshot 1000 mức); tường xa hơn không thấy được`);
    }
    return out;
  }
}
