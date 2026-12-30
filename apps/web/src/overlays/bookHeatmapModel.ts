import { BOOK_HEATMAP_HOURS, BOOK_HEATMAP_MAX_COLS, BOOK_HEAT_LIVE_MAX_AGE_SEC, type BookHeatLive, type BookHeatmap } from '@wca/shared';

// Logic thuần cho heatmap sổ lệnh: ghép dữ liệu tăng dần, thang màu theo phân vị, bảng màu kiểu Bookmap.

/** Mở cột ĐÃ ĐÓNG cuối cùng (gửi làm `after` khi poll); chưa có → undefined. */
export function lastClosedCol(h: BookHeatmap | null): number | undefined {
  if (!h || !h.cols.length) return undefined;
  return h.partialLast ? h.cols.at(-2) : h.cols.at(-1);
}

/**
 * Ghép bản mới vào bản cũ: khác symbol / độ dài cột → thay hẳn; cùng → giữ cột cũ trước cột mới đầu tiên
 * (cột đang chạy cũ bị thay), cắt cột ngoài `BOOK_HEATMAP_HOURS` hoặc quá `BOOK_HEATMAP_MAX_COLS` cột tính từ `next.asOf` (tab mở lâu không phình).
 */
export function mergeHeatmap(prev: BookHeatmap | null, next: BookHeatmap): BookHeatmap {
  const from = next.asOf - Math.min(BOOK_HEATMAP_HOURS * 3600, BOOK_HEATMAP_MAX_COLS * next.colSec);
  const same = prev && prev.symbol === next.symbol && prev.colSec === next.colSec && prev.bucket === next.bucket;
  const firstNew = next.cols[0] ?? Number.POSITIVE_INFINITY;
  const keep: number[] = [];
  if (same) {
    prev.cols.forEach((t, i) => {
      // Không có cột mới: bỏ cột đang chạy cũ chỉ khi nó đã được thay; giữ nguyên nếu server chưa gửi gì.
      if (t < firstNew && t >= from && !(i === prev.cols.length - 1 && prev.partialLast && next.cols.length)) keep.push(i);
    });
  }
  const nextKeep = next.cols.map((t, i) => i).filter(i => next.cols[i]! >= from);
  const p = same ? prev : null;
  return {
    ...next,
    cols: [...keep.map(i => p!.cols[i]!), ...nextKeep.map(i => next.cols[i]!)],
    shift: [...keep.map(i => p!.shift[i]!), ...nextKeep.map(i => next.shift[i]!)],
    data: [...keep.map(i => p!.data[i]!), ...nextKeep.map(i => next.data[i]!)],
    partialLast: next.cols.length ? next.partialLast : Boolean(p?.partialLast),
  };
}

/** Tuổi (giây) mà phần kéo dài vẫn sáng đủ; sau đó mờ dần tới LIVE_MIN_ALPHA ở hết hạn. */
export const LIVE_FRESH_SEC = 10;
export const LIVE_MIN_ALPHA = 0.35;

/** Độ đậm phần kéo dài theo tuổi mức giá: 1 khi ≤ LIVE_FRESH_SEC, tuyến tính tới LIVE_MIN_ALPHA ở `graceSec`, quá hạn → 0. */
export function liveAlpha(age: number, graceSec: number): number {
  if (!(age <= graceSec)) return 0;
  if (age <= LIVE_FRESH_SEC || graceSec <= LIVE_FRESH_SEC) return 1;
  return 1 - ((1 - LIVE_MIN_ALPHA) * (age - LIVE_FRESH_SEC)) / (graceSec - LIVE_FRESH_SEC);
}

/** Đổi mốc thời gian của `live` sang đồng hồ client (`skew` = giờ client − giờ server lúc nhận) để tự tính tuổi khi vẽ. */
export function rebaseLive(live: BookHeatLive, skew: number): BookHeatLive {
  if (!skew) return live;
  const data = live.data.slice();
  for (let i = 2; i < data.length; i += 3) data[i]! += skew;
  return { ...live, t: live.t + skew, data };
}

/** Phần kéo dài còn dùng được lúc `now` (giờ client): snapshot quá BOOK_HEAT_LIVE_MAX_AGE_SEC → bỏ. */
export function liveUsable(live: BookHeatLive | undefined, now: number): live is BookHeatLive {
  return Boolean(live && live.data.length && now - live.t <= BOOK_HEAT_LIVE_MAX_AGE_SEC);
}

function quantile(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[i]!;
}

/** Số mốc phân vị của thang (0–100 %). */
const SCALE_STEPS = 100;

export interface HeatScale {
  /** Mốc khối lượng tại phân vị 0, 1, …, 100 %. */
  steps: number[];
  /** Ô < mức này bị ẩn (phân vị `hidePct`). */
  min: number;
}

/** Vùng đang nhìn thấy: cột [c0, c1] (chỉ số) và giá chart [low, high]. */
export interface HeatView {
  c0: number;
  c1: number;
  low: number;
  high: number;
}

/**
 * Khối lượng các ô, sắp tăng dần (Float64Array: sort số nhanh, ít cấp phát); có `view` → chỉ ô trong vùng đang nhìn thấy.
 * Tính một lần rồi dùng chung cho `heatScale` và `heatStats` (truyền vào tham số `sorted`).
 */
export function sortedCellQtys(h: BookHeatmap, view?: HeatView): Float64Array {
  const c0 = view ? Math.max(0, view.c0) : 0;
  const c1 = view ? Math.min(h.data.length - 1, view.c1) : h.data.length - 1;
  let cap = 0;
  for (let ci = c0; ci <= c1; ci++) cap += (h.data[ci]?.length ?? 0) >> 1;
  const qs = new Float64Array(cap);
  let n = 0;
  for (let ci = c0; ci <= c1; ci++) {
    const flat = h.data[ci] ?? [];
    const shift = h.shift[ci] ?? 0;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      if (view) {
        const low = flat[i]! * h.bucket - shift;
        if (low + h.bucket < view.low || low > view.high) continue;
      }
      qs[n++] = flat[i + 1]!;
    }
  }
  return qs.subarray(0, n).sort();
}

/** Chỉ số đầu tiên có giá trị ≥ `x` trong mảng đã sort tăng dần. */
function lowerBound(sorted: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Thang màu theo phân vị khối lượng các ô (`hidePct` 0–100). Có `view` → chỉ xét ô trong vùng đang nhìn thấy
 * (tự chỉnh tương phản: zoom vào dải sổ lệnh dày vẫn phân biệt được mức dày/mỏng).
 * `minQty` > 0: bỏ ô < minQty TRƯỚC khi tính phân vị (thang màu chỉ trên ô còn hiển thị);
 * ngưỡng ẩn = max(minQty, phân vị `hidePct` của các ô còn lại).
 */
export function heatScale(h: BookHeatmap, hidePct: number, view?: HeatView, minQty = 0, sorted?: Float64Array): HeatScale {
  let qs: ArrayLike<number> = sorted ?? sortedCellQtys(h, view);
  const floor = Number.isFinite(minQty) && minQty > 0 ? minQty : 0;
  if (floor > 0) qs = (qs as Float64Array).subarray(lowerBound(qs, floor));
  const steps = qs.length ? Array.from({ length: SCALE_STEPS + 1 }, (_, i) => quantile(qs, i / SCALE_STEPS)) : [];
  const pct = hidePct > 0 ? quantile(qs, hidePct / 100) : 0;
  return { steps, min: Math.max(floor, pct) };
}

export interface HeatStats {
  p50: number;
  p90: number;
  p99: number;
  /** Số ô đã xét. */
  n: number;
}

/** Trung vị · p90 · p99 khối lượng ô (trong `view` nếu có) — gợi ý chọn ngưỡng; không có ô → null. */
export function heatStats(h: BookHeatmap, view?: HeatView, sorted?: Float64Array): HeatStats | null {
  const qs = sorted ?? sortedCellQtys(h, view);
  if (!qs.length) return null;
  return { p50: quantile(qs, 0.5), p90: quantile(qs, 0.9), p99: quantile(qs, 0.99), n: qs.length };
}

/**
 * Cường độ 1–255 theo THỨ HẠNG phân vị của `qty` (lũy thừa 3): ~10 % ô dày nhất sáng vàng–trắng, phần lớn là nền xanh mờ.
 * Dùng thứ hạng thay vì tỷ lệ với ô lớn nhất vì phân bố mỗi symbol rất khác (BTC đuôi dài, sổ lệnh vàng dày đều).
 */
export function intensityOf(qty: number, scale: HeatScale): number {
  const { steps } = scale;
  if (!steps.length || !(qty > 0)) return 1;
  let lo = 0;
  let hi = steps.length - 1;
  // Mốc lớn nhất ≤ qty.
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (steps[mid]! <= qty) lo = mid;
    else hi = mid - 1;
  }
  const rank = steps[0]! > qty ? 0 : lo / SCALE_STEPS;
  return Math.max(1, Math.min(255, Math.round(255 * rank ** 3)));
}

/** Thang xanh đậm → xanh ngọc → vàng → trắng (kiểu Bookmap); `opacity` nhân độ đậm (kẹp ≤ 1). */
export function bookHeatColor(intensity: number, opacity = 1, layers = 1): string {
  const x = Math.max(0, Math.min(1, intensity / 255));
  const stops: [number, [number, number, number]][] = [
    [0, [20, 40, 120]],
    [0.4, [0, 150, 210]],
    [0.75, [255, 200, 0]],
    [1, [255, 250, 225]],
  ];
  let i = 0;
  while (i < stops.length - 2 && x > stops[i + 1]![0]) i++;
  const [x0, c0] = stops[i]!;
  const [x1, c1] = stops[i + 1]!;
  const k = (x - x0) / (x1 - x0);
  const ch = (j: number) => Math.round(c0[j]! + (c1[j]! - c0[j]!) * k);
  const base = Math.min(1, (0.1 + 0.55 * x) * opacity);
  // `layers` > 1: độ đậm tương đương nhiều lớp cùng màu chồng nhau (cột sub-pixel vẽ chồng lên nhau ở bản cũ).
  const alpha = layers > 1 ? 1 - (1 - base) ** layers : base;
  return `rgba(${ch(0)},${ch(1)},${ch(2)},${alpha.toFixed(3)})`;
}

/** Dải thanh khoản: cùng bucket nguồn `ix` có ô hiển thị qua các cột liên tiếp (cho phép hụt `maxGap` cột). */
export interface HeatBand {
  ix: number;
  /** Chỉ số cột đầu / cuối của dải. */
  start: number;
  end: number;
  /** Khối lượng ô lớn nhất trong dải và cột chứa nó. */
  peak: number;
  peakCol: number;
  /** Giá chart tâm bucket tại cột đặt nhãn (= max(start, view.c0)). */
  price: number;
}

/**
 * Dải thanh khoản có phần nằm trong vùng nhìn (`view`), ô ≥ `min`, dài ≥ `minCols` cột, sắp theo `peak` giảm dần.
 * Quét từ cột 0 để biết dải bắt đầu trước vùng nhìn (nhãn khi đó đặt ở cột `view.c0`).
 */
export function heatBands(h: BookHeatmap, view: HeatView, min: number, minCols = 1, maxGap = 1): HeatBand[] {
  const open = new Map<number, { start: number; last: number; peak: number; peakCol: number }>();
  const done: { ix: number; start: number; end: number; peak: number; peakCol: number }[] = [];
  const close = (ix: number) => {
    const r = open.get(ix)!;
    done.push({ ix, start: r.start, end: r.last, peak: r.peak, peakCol: r.peakCol });
    open.delete(ix);
  };
  const c1 = Math.min(h.data.length - 1, view.c1);
  for (let ci = 0; ci <= c1; ci++) {
    const flat = h.data[ci] ?? [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const q = flat[i + 1]!;
      if (!(q >= min) || !(q > 0)) continue;
      const ix = flat[i]!;
      const r = open.get(ix);
      if (r) {
        r.last = ci;
        if (q > r.peak) {
          r.peak = q;
          r.peakCol = ci;
        }
      } else open.set(ix, { start: ci, last: ci, peak: q, peakCol: ci });
    }
    for (const [ix, r] of open) if (ci - r.last > maxGap) close(ix);
  }
  for (const ix of [...open.keys()]) close(ix);
  const out: HeatBand[] = [];
  for (const b of done) {
    if (b.end < view.c0 || b.end - b.start + 1 < minCols) continue;
    const col = Math.max(b.start, view.c0);
    const price = b.ix * h.bucket - (h.shift[col] ?? 0) + h.bucket / 2;
    if (price < view.low || price > view.high) continue;
    out.push({ ...b, price });
  }
  return out.sort((a, b) => b.peak - a.peak);
}

export interface LabelBox {
  /** Mép trái, tâm dọc, rộng, cao (px). */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Chọn tham lam theo thứ tự `items` (ưu tiên giảm dần), tối đa `n` nhãn không chồng khung; trả chỉ số đã chọn. */
export function pickHeatLabels(items: readonly LabelBox[], n: number): number[] {
  const picked: number[] = [];
  for (let i = 0; i < items.length && picked.length < n; i++) {
    const a = items[i]!;
    const hit = picked.some(j => {
      const b = items[j]!;
      return a.x < b.x + b.w && b.x < a.x + a.w && Math.abs(a.y - b.y) < (a.h + b.h) / 2;
    });
    if (!hit) picked.push(i);
  }
  return picked;
}

// ---------- Tối ưu vẽ khi zoom ra (nhiều cột < 1px) ----------

/** Cột hẹp hơn mức này (px) được gộp nhóm khi vẽ — vẽ riêng từng cột sub-pixel chỉ tốn công mà chồng lên nhau. */
export const HEAT_MIN_COL_PX = 1.5;

/**
 * Chia các cột nhìn thấy (`vis`, chỉ số cột tăng dần) thành nhóm liên tiếp rộng ≥ `minPx`.
 * Trả mảng ranh giới: nhóm j gồm `vis[b[j] .. b[j+1]-1]` (phần tử cuối là `vis.length`). Cột đã rộng ≥ `minPx` → mỗi nhóm một cột
 * (hình vẽ y hệt trước đây ở mức zoom thường).
 */
export function groupVisibleCols(xs: readonly (readonly [number | null, number | null])[], vis: readonly number[], minPx = HEAT_MIN_COL_PX): number[] {
  const bounds: number[] = [];
  let x0 = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < vis.length; k++) {
    const [a] = xs[vis[k]!] as [number, number];
    if (k === 0 || a - x0 >= minPx) {
      bounds.push(k);
      x0 = a;
    }
  }
  bounds.push(vis.length);
  return bounds;
}

/** Khoảng chỉ số bucket nguồn (`ix`) của cả heatmap; cache theo bản dữ liệu (đổi mỗi lần poll). */
const ixRanges = new WeakMap<BookHeatmap, { min: number; max: number }>();
export function heatIxRange(h: BookHeatmap): { min: number; max: number } {
  let r = ixRanges.get(h);
  if (!r) {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const flat of h.data) {
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const ix = flat[i]!;
        if (ix < min) min = ix;
        if (ix > max) max = ix;
      }
    }
    r = Number.isFinite(min) ? { min, max } : { min: 0, max: -1 };
    ixRanges.set(h, r);
  }
  return r;
}

/**
 * Gộp các cột `[from, to]` thành một: mỗi bucket lấy khối lượng lớn nhất (tường tồn tại ở bất kỳ cột nào trong nhóm vẫn hiện).
 * Ghi `[ix, q, ix, q, …]` vào `out` (xoá trước) và số cột có mặt của từng bucket vào `outCount` (song song, xoá trước).
 * `acc` / `cnt` là đệm cỡ ≥ khoảng ix, toàn 0 và được trả về 0 sau khi dùng.
 */
export function mergeColsMax(
  h: BookHeatmap,
  from: number,
  to: number,
  ixMin: number,
  acc: Float64Array,
  cnt: Uint16Array,
  out: number[],
  outCount: number[],
): number[] {
  out.length = 0;
  outCount.length = 0;
  const touched: number[] = [];
  for (let ci = from; ci <= to; ci++) {
    const flat = h.data[ci] ?? [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const k = flat[i]! - ixMin;
      const q = flat[i + 1]!;
      if (k < 0 || k >= acc.length || !(q > 0)) continue;
      if (acc[k] === 0) touched.push(k);
      if (q > acc[k]!) acc[k] = q;
      cnt[k]!++;
    }
  }
  for (const k of touched) {
    out.push(k + ixMin, acc[k]!);
    outCount.push(cnt[k]!);
    acc[k] = 0;
    cnt[k] = 0;
  }
  return out;
}

/** Số lớp chồng tương đương của một ô trong nhóm cột rộng `widthPx`: `count` cột có mặt, mỗi cột bản cũ vẽ ≥ 1px (kẹp 1–4). */
export function heatLayers(count: number, widthPx: number): number {
  return Math.max(1, Math.min(4, Math.round(count / Math.max(1, widthPx))));
}

/**
 * Hàm giá → toạ độ Y rẻ: nếu `exact` tuyến tính trên đoạn [`top`, `bottom`] (kiểm 3 điểm mẫu, sai số < `tol` px) thì dùng nội suy
 * (hết gọi `priceToCoordinate` hàng trăm nghìn lần mỗi khung); ngược lại (thang log…) giữ `exact`.
 * `yTop`/`yBottom` = toạ độ Y của `top`/`bottom` (thường 0 và chiều cao pane).
 */
export function makeYMap(
  top: number,
  bottom: number,
  yTop: number,
  yBottom: number,
  exact: (price: number) => number | null,
  tol = 0.25,
): (price: number) => number | null {
  const span = top - bottom;
  if (!(Math.abs(span) > 0)) return exact;
  const lin = (p: number) => yTop + ((top - p) / span) * (yBottom - yTop);
  for (const f of [0.25, 0.5, 0.75]) {
    const p = bottom + span * f;
    const y = exact(p);
    if (y === null || !(Math.abs(y - lin(p)) <= tol)) return exact;
  }
  return lin;
}

/**
 * Hình chữ nhật dọc của một ô: cao = max(chiều cao bucket (yLow − yHigh, px), `minPx`, 1), căn giữa tâm bucket.
 * Bucket đã cao hơn `minPx` → giữ nguyên ô (y = yHigh).
 */
export function heatRowRect(yLow: number, yHigh: number, minPx: number): { y: number; h: number } {
  const full = yLow - yHigh;
  const h = Math.max(1, full, minPx);
  return { y: yHigh + (full - h) / 2, h };
}
