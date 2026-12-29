// Logic thuần cho hình vẽ: quy đổi thời gian ↔ chỉ số nến (logical), trúng hình, nam châm.

import { isPosition, MAX_BRUSH_POINTS, type Anchor, type Drawing, type DrawingKind } from './model.ts';

export interface Pt {
  x: number;
  y: number;
}

/** Khoảng cách tối đa (px) từ con trỏ tới nét để coi là trúng. */
export const DRAWING_HIT_PX = 5;
/** Bán kính vùng bấm tay nắm (px). */
export const HANDLE_HIT_PX = 7;
/** Nam châm: bắt vào O/H/L/C nếu cách ≤ bấy nhiêu px. */
export const MAGNET_PX = 10;
/** Di chuyển quá bấy nhiêu px mới tính là kéo. */
export const DRAG_PX = 3;
/** Độ dài tia (px) — đủ vượt mọi khung chart. */
const RAY_LEN = 100_000;

/** Nến cuối có `time` ≤ t; không có → -1. */
export function indexAtOrBefore(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/**
 * Thời gian → chỉ số nến phân số. Trong dữ liệu: nội suy giữa 2 nến liền kề theo thời gian thật
 * (khớp khoảng nghỉ cuối tuần, khung khác); ngoài dữ liệu: ngoại suy theo độ dài khung.
 */
export function timeToLogical(t: number, times: readonly number[], tfSec: number): number | null {
  const n = times.length;
  if (!n || !(tfSec > 0)) return null;
  if (t <= times[0]!) return (t - times[0]!) / tfSec;
  if (t >= times[n - 1]!) return n - 1 + (t - times[n - 1]!) / tfSec;
  const i = indexAtOrBefore(times, t);
  const t0 = times[i]!;
  const t1 = times[i + 1]!;
  return i + (t - t0) / (t1 - t0);
}

/** Ngược lại của `timeToLogical`. */
export function logicalToTime(l: number, times: readonly number[], tfSec: number): number | null {
  const n = times.length;
  if (!n || !(tfSec > 0) || !Number.isFinite(l)) return null;
  if (l <= 0) return times[0]! + l * tfSec;
  if (l >= n - 1) return times[n - 1]! + (l - (n - 1)) * tfSec;
  const i = Math.floor(l);
  return times[i]! + (l - i) * (times[i + 1]! - times[i]!);
}

/** Mốc mở nến (khung đang xem) gần logical nhất — kể cả nến tương lai. */
export function snapTime(l: number, times: readonly number[], tfSec: number): number | null {
  return logicalToTime(Math.round(l), times, tfSec);
}

export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Điểm xa của tia từ a qua b; a ≡ b → null. */
export function rayEnd(a: Pt, b: Pt): Pt | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return null;
  return { x: a.x + (dx / len) * RAY_LEN, y: a.y + (dy / len) * RAY_LEN };
}

export function distToPolyline(p: Pt, pts: readonly Pt[]): number {
  if (pts.length === 1) return Math.hypot(p.x - pts[0]!.x, p.y - pts[0]!.y);
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, distToSegment(p, pts[i - 1]!, pts[i]!));
  return best;
}

/** Hộp bao 2 điểm (nới `pad` px) có chứa p không. */
function inBox(p: Pt, a: Pt, b: Pt, pad: number): boolean {
  return p.x >= Math.min(a.x, b.x) - pad && p.x <= Math.max(a.x, b.x) + pad && p.y >= Math.min(a.y, b.y) - pad && p.y <= Math.max(a.y, b.y) + pad;
}

/**
 * Toạ độ các tay nắm theo loại hình. long/short (pts = entry, tp, sl đã quy đổi):
 * 0 = entry (góc trái), 1 = mép TP, 2 = mép SL (cả hai ở cạnh trái), 3 = mép phải (ngang entry).
 */
export function handlePoints(kind: DrawingKind, pts: readonly Pt[]): Pt[] {
  switch (kind) {
    case 'hline':
    case 'brush':
      return [];
    case 'long':
    case 'short': {
      const [e, tp, sl] = pts;
      if (!e || !tp || !sl) return [];
      return [e, { x: e.x, y: tp.y }, { x: e.x, y: sl.y }, { x: tp.x, y: e.y }];
    }
    default:
      return [...pts];
  }
}

/** Thân hình có nằm dưới con trỏ không (toạ độ màn hình). `pts` theo `POINT_RANGE`. */
export function hitBody(kind: DrawingKind, pts: readonly Pt[], p: Pt, tol = DRAWING_HIT_PX): boolean {
  const [a, b] = pts;
  if (!a) return false;
  switch (kind) {
    case 'brush':
      return distToPolyline(p, pts) <= tol;
    case 'long':
    case 'short': {
      const [, tp, sl] = pts;
      if (!tp || !sl) return false;
      return inBox(p, { x: a.x, y: tp.y }, { x: tp.x, y: sl.y }, tol);
    }
    case 'hline':
      return Math.abs(p.y - a.y) <= tol;
    case 'trend':
      return !!b && distToSegment(p, a, b) <= tol;
    case 'ray': {
      if (!b) return false;
      const end = rayEnd(a, b);
      return end ? distToSegment(p, a, end) <= tol : Math.hypot(p.x - a.x, p.y - a.y) <= tol;
    }
    case 'rect':
    case 'priceRange':
      return !!b && inBox(p, a, b, tol);
  }
}

/** Tay nắm gần con trỏ nhất trong bán kính; không có → -1. Đường ngang / brush không có tay nắm. */
export function hitHandle(kind: DrawingKind, pts: readonly Pt[], p: Pt, tol = HANDLE_HIT_PX): number {
  let best = -1;
  let bestDist = tol;
  handlePoints(kind, pts).forEach((h, i) => {
    const d = Math.hypot(p.x - h.x, p.y - h.y);
    if (d <= bestDist) {
      best = i;
      bestDist = d;
    }
  });
  return best;
}

export interface Ohlc {
  open: number;
  high: number;
  low: number;
  close: number;
}

/** Nam châm: giá O/H/L/C có y gần `y` nhất trong ngưỡng; không có → null. */
export function magnetPrice(candle: Ohlc, y: number, priceToY: (price: number) => number | null, tol = MAGNET_PX): number | null {
  let best: number | null = null;
  let bestDist = tol;
  for (const price of [candle.open, candle.high, candle.low, candle.close]) {
    const py = priceToY(price);
    if (py === null) continue;
    const d = Math.abs(py - y);
    if (d <= bestDist) {
      best = price;
      bestDist = d;
    }
  }
  return best;
}

/** Hình quá nhỏ (2 điểm gần như trùng trên màn hình) → bỏ. */
export function isDegenerate(pts: readonly Pt[], minPx = DRAG_PX): boolean {
  const [a, b] = pts;
  return !!a && !!b && Math.hypot(a.x - b.x, a.y - b.y) < minPx;
}

/**
 * Đơn giản hoá nét vẽ tự do (Ramer–Douglas–Peucker) → chỉ số các điểm giữ lại (luôn gồm đầu và cuối).
 * Vẫn quá `max` điểm → tăng dần sai số.
 */
export function simplifyPath(pts: readonly Pt[], tol = 1.5, max = MAX_BRUSH_POINTS): number[] {
  if (pts.length <= 2) return pts.map((_, i) => i);
  const run = (eps: number): number[] => {
    const keep = new Uint8Array(pts.length);
    keep[0] = 1;
    keep[pts.length - 1] = 1;
    const stack: [number, number][] = [[0, pts.length - 1]];
    while (stack.length) {
      const [i, j] = stack.pop()!;
      let idx = -1;
      let dmax = eps;
      for (let k = i + 1; k < j; k++) {
        const d = distToSegment(pts[k]!, pts[i]!, pts[j]!);
        if (d > dmax) {
          dmax = d;
          idx = k;
        }
      }
      if (idx >= 0) {
        keep[idx] = 1;
        stack.push([i, idx], [idx, j]);
      }
    }
    const out: number[] = [];
    keep.forEach((v, i) => v && out.push(i));
    return out;
  };
  let eps = tol;
  let out = run(eps);
  while (out.length > max) {
    eps *= 1.5;
    out = run(eps);
  }
  return out;
}

export interface PositionStats {
  /** % thay đổi từ entry tới TP / SL (có dấu). */
  tpPct: number;
  slPct: number;
  /** Lời / lỗ (R:R). */
  rr: number;
}

export function positionStats(kind: 'long' | 'short', entry: number, tp: number, sl: number): PositionStats {
  const reward = kind === 'long' ? tp - entry : entry - tp;
  const risk = kind === 'long' ? entry - sl : sl - entry;
  return {
    tpPct: ((tp - entry) / entry) * 100,
    slPct: ((sl - entry) / entry) * 100,
    rr: risk > 0 ? reward / risk : 0,
  };
}

/** TP / SL mặc định khi tạo: SL cách entry `risk` (≤ 50% giá), TP = 2R. */
export function defaultPosition(kind: 'long' | 'short', entry: number, risk: number): { tp: number; sl: number } {
  const r = Math.min(Math.abs(risk) || entry * 0.01, entry * 0.5);
  return kind === 'long' ? { tp: entry + 2 * r, sl: entry - r } : { tp: entry - 2 * r, sl: entry + r };
}

export interface PositionPrices {
  entry: number;
  tp: number;
  sl: number;
}

/** Kẹp mức vừa kéo để giữ thứ tự giá (Long: TP > entry > SL, Short ngược lại), cách mức kề ≥ 1 tick. */
export function clampPosition(kind: 'long' | 'short', p: PositionPrices, moved: keyof PositionPrices, tick: number): PositionPrices {
  const up = kind === 'long' ? 1 : -1; // hướng của TP so với entry
  const out = { ...p };
  if (moved === 'tp') {
    out.tp = up > 0 ? Math.max(p.tp, p.entry + tick) : Math.min(p.tp, p.entry - tick);
  } else if (moved === 'sl') {
    // Long: SL > 0 (giá không âm).
    out.sl = up > 0 ? Math.min(Math.max(p.sl, tick), p.entry - tick) : Math.max(p.sl, p.entry + tick);
  } else {
    const lo = up > 0 ? p.sl + tick : p.tp + tick;
    const hi = up > 0 ? p.tp - tick : p.sl - tick;
    out.entry = Math.min(Math.max(p.entry, lo), hi);
  }
  return out;
}

/** Mũi tên / nhãn Price range: chênh lệch và % so với giá 1. */
export function priceRangeStats(p1: number, p2: number): { delta: number; pct: number } {
  return { delta: p2 - p1, pct: ((p2 - p1) / p1) * 100 };
}

/**
 * Dời hình `dx`, `dy` px trên màn hình (dùng khi paste). `project` / `unproject` quy đổi điểm neo ↔ px
 * (unproject tự bắt mốc nến tuỳ loại). Trả null nếu có điểm không quy đổi được.
 */
export function offsetDrawing(
  d: Drawing,
  dx: number,
  dy: number,
  project: (a: Anchor) => Pt | null,
  unproject: (x: number, y: number) => Anchor | null,
): Drawing | null {
  const points: Anchor[] = [];
  for (const a of d.points) {
    const p = project(a);
    const b = p && unproject(p.x + dx, p.y + dy);
    if (!b) return null;
    points.push(b);
  }
  // long/short: TP và SL luôn chung mép phải.
  if (isPosition(d.kind) && points[1] && points[2]) points[2] = { ...points[2], time: points[1].time };
  return { ...d, points };
}

/** Toàn bộ hình nằm ngoài khung giá (theo chiều dọc) → độ dời dọc để tâm hình về giữa khung; trong khung → 0. */
export function recenterDy(ys: readonly number[], height: number): number {
  if (!ys.length || height <= 0) return 0;
  const outside = ys.every(y => y < 0) || ys.every(y => y > height);
  if (!outside) return 0;
  return height / 2 - (Math.min(...ys) + Math.max(...ys)) / 2;
}
