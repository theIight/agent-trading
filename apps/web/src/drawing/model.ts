// Hình vẽ tay của người dùng (chỉ web, lưu localStorage). Không gửi agent / server.

export type DrawingKind = 'hline' | 'trend' | 'ray' | 'rect' | 'brush' | 'long' | 'short' | 'priceRange';
export type DrawingTool = 'cursor' | DrawingKind;

export const DRAWING_KINDS: readonly DrawingKind[] = ['hline', 'trend', 'ray', 'rect', 'brush', 'long', 'short', 'priceRange'];

/** Brush: tối đa bấy nhiêu điểm mỗi nét (sau khi đơn giản hoá). */
export const MAX_BRUSH_POINTS = 300;

/**
 * Số điểm neo [tối thiểu, tối đa] của từng loại.
 * long/short: [entry{time: bắt đầu}, tp{time: mép phải}, sl{time: mép phải}].
 */
export const POINT_RANGE: Record<DrawingKind, readonly [number, number]> = {
  hline: [1, 1],
  trend: [2, 2],
  ray: [2, 2],
  rect: [2, 2],
  brush: [2, MAX_BRUSH_POINTS],
  long: [3, 3],
  short: [3, 3],
  priceRange: [2, 2],
};

export const isPosition = (kind: DrawingKind): kind is 'long' | 'short' => kind === 'long' || kind === 'short';

/** Long: TP > entry > SL; Short: TP < entry < SL. */
export function positionOrderOk(kind: 'long' | 'short', entry: number, tp: number, sl: number): boolean {
  return kind === 'long' ? tp > entry && entry > sl : tp < entry && entry < sl;
}

/** Điểm neo: thời gian thật (giây UTC) + giá → hiện đúng chỗ ở mọi khung. */
export interface Anchor {
  time: number;
  price: number;
}

export interface Drawing {
  id: string;
  kind: DrawingKind;
  points: Anchor[];
  color: string;
  createdAt: number;
  /** Khoá: không kéo được tay nắm / thân, phím Delete không xoá. */
  locked?: boolean;
}

/** Hình có bị khoá không (khoá riêng hoặc đang bật "Khoá tất cả"). */
export const isLocked = (d: Drawing, lockAll: boolean): boolean => lockAll || d.locked === true;

export type DrawingsBySymbol = Record<string, Drawing[]>;

export const MAX_DRAWINGS_PER_SYMBOL = 200;

export const DRAWING_COLORS = ['#2962ff', '#f59e0b', '#ef5350', '#26a69a', '#ab47bc', '#787b86'] as const;
export const DEFAULT_DRAWING_COLOR = DRAWING_COLORS[0];

const HEX = /^#[0-9a-f]{6}$/i;
const SYMBOL = /^[A-Z0-9]{2,30}$/;

export function newDrawingId(): string {
  // crypto.randomUUID chỉ có trong secure context (mở qua IP LAN là http) → tự sinh.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeAnchor(raw: unknown): Anchor | null {
  if (!raw || typeof raw !== 'object') return null;
  const { time, price } = raw as Record<string, unknown>;
  if (typeof time !== 'number' || !Number.isFinite(time) || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null;
  return { time, price };
}

function sanitizeDrawing(raw: unknown): Drawing | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id || r.id.length > 64) return null;
  if (typeof r.kind !== 'string' || !(DRAWING_KINDS as readonly string[]).includes(r.kind)) return null;
  const kind = r.kind as DrawingKind;
  const [min, max] = POINT_RANGE[kind];
  if (!Array.isArray(r.points) || r.points.length < min || r.points.length > max) return null;
  const points: Anchor[] = [];
  for (const p of r.points) {
    const a = sanitizeAnchor(p);
    if (!a) return null;
    points.push(a);
  }
  if (isPosition(kind)) {
    const [entry, tp, sl] = points as [Anchor, Anchor, Anchor];
    if (!positionOrderOk(kind, entry.price, tp.price, sl.price) || !(tp.time > entry.time)) return null;
    sl.time = tp.time;
  }
  const color = typeof r.color === 'string' && HEX.test(r.color) ? r.color : DEFAULT_DRAWING_COLOR;
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0;
  const d: Drawing = { id: r.id, kind, points, color, createdAt };
  if (r.locked === true) d.locked = true;
  return d;
}

/** Chuẩn hoá dữ liệu đọc từ localStorage: sai kiểu → rỗng, phần tử lạ bị bỏ, mỗi symbol ≤ 200 hình (giữ hình mới nhất). */
export function sanitizeDrawings(raw: unknown): DrawingsBySymbol {
  const out: DrawingsBySymbol = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [symbol, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!SYMBOL.test(symbol) || !Array.isArray(list)) continue;
    const seen = new Set<string>();
    const items: Drawing[] = [];
    for (const item of list) {
      const d = sanitizeDrawing(item);
      if (!d || seen.has(d.id)) continue;
      seen.add(d.id);
      items.push(d);
    }
    if (items.length) out[symbol] = items.slice(-MAX_DRAWINGS_PER_SYMBOL);
  }
  return out;
}
