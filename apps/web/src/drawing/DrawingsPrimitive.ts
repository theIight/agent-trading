import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  ISeriesPrimitiveAxisView,
  SeriesAttachedParameter,
  Time,
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import { hexToRgba } from '../chart/sound.ts';
import { display, font } from '../chart/displaySettings.ts';
import { handlePoints, positionStats, priceRangeStats, rayEnd, type Pt } from './geometry.ts';
import { isLocked, isPosition, type Anchor, type Drawing } from './model.ts';

export interface DrawingsRenderState {
  drawings: readonly Drawing[];
  selectedId: string | null;
  /** Hình đang vẽ dở (chưa lưu). */
  preview: Drawing | null;
  /** Khoá tất cả → không vẽ tay nắm. */
  lockAll: boolean;
}

export interface DrawingsSource {
  state: () => DrawingsRenderState;
  project: (a: Anchor) => Pt | null;
  priceToY: (price: number) => number | null;
  formatPrice: (price: number) => string;
  /** Màu nền chart (lõi tay nắm). */
  background: () => string;
}

const HANDLE_R = 4;
const UP = '#26a69a';
const DOWN = '#ef5350';
const ENTRY = '#787b86';

function projectAll(src: DrawingsSource, d: Drawing): Pt[] | null {
  const pts: Pt[] = [];
  for (const a of d.points) {
    const p = src.project(a);
    if (!p) return null;
    pts.push(p);
  }
  return pts;
}

const pct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}%`;

/** Nhãn chữ trắng trên nền màu, căn giữa tại (x, y); kẹp trong khung ngang. */
function pill(c: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string, width: number): void {
  const px = display().overlayFontPx;
  c.font = font(px);
  const w = c.measureText(text).width + 8;
  const h = px + 6;
  const left = Math.min(Math.max(x - w / 2, 2), Math.max(width - w - 2, 2));
  c.fillStyle = bg;
  c.beginPath();
  c.roundRect(left, y - h / 2, w, h, 3);
  c.fill();
  c.fillStyle = '#ffffff';
  c.textAlign = 'left';
  c.textBaseline = 'middle';
  c.fillText(text, left + 4, y + 0.5);
}

class DrawingsRenderer implements IPrimitivePaneRenderer {
  constructor(private readonly src: DrawingsSource) {}

  draw(target: CanvasRenderingTarget2D): void {
    const { drawings, selectedId, preview, lockAll } = this.src.state();
    const items = preview ? [...drawings, preview] : drawings;
    if (!items.length) return;
    target.useMediaCoordinateSpace(({ context: c, mediaSize }) => {
      c.save();
      c.lineCap = 'round';
      c.lineJoin = 'round';
      for (const d of items) {
        const pts = projectAll(this.src, d);
        if (!pts) continue;
        const active = d.id === selectedId || d === preview;
        this.drawShape(c, d, pts, active, mediaSize.width);
        if (!active) continue;
        const color = isPosition(d.kind) ? ENTRY : d.color;
        if (d !== preview && isLocked(d, lockAll)) this.drawLock(c, color, pts[0]!, mediaSize.width);
        else this.drawHandles(c, color, handlePoints(d.kind, pts));
      }
      c.restore();
    });
  }

  private drawShape(c: CanvasRenderingContext2D, d: Drawing, pts: Pt[], active: boolean, width: number): void {
    const [a, b] = pts as [Pt, Pt | undefined];
    c.strokeStyle = d.color;
    c.lineWidth = active ? 2 : 1.5;
    c.setLineDash([]);
    switch (d.kind) {
      case 'hline':
        c.beginPath();
        c.moveTo(0, a.y);
        c.lineTo(width, a.y);
        c.stroke();
        return;
      case 'trend':
      case 'ray': {
        if (!b) return;
        const end = d.kind === 'ray' ? (rayEnd(a, b) ?? b) : b;
        c.beginPath();
        c.moveTo(a.x, a.y);
        c.lineTo(end.x, end.y);
        c.stroke();
        return;
      }
      case 'rect': {
        if (!b) return;
        const x = Math.min(a.x, b.x);
        const y = Math.min(a.y, b.y);
        const w = Math.abs(a.x - b.x);
        const h = Math.abs(a.y - b.y);
        c.fillStyle = hexToRgba(d.color, active ? 0.18 : 0.12);
        c.fillRect(x, y, w, h);
        c.strokeRect(x, y, w, h);
        return;
      }
      case 'brush':
        c.beginPath();
        pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
        c.stroke();
        return;
      case 'long':
      case 'short':
        return this.drawPosition(c, d, pts, active, width);
      case 'priceRange':
        return this.drawPriceRange(c, d, pts, active, width);
    }
  }

  private drawPosition(c: CanvasRenderingContext2D, d: Drawing, pts: Pt[], active: boolean, width: number): void {
    const [e, tp, sl] = pts as [Pt, Pt, Pt];
    const [ae, atp, asl] = d.points as [Anchor, Anchor, Anchor];
    const kind = d.kind as 'long' | 'short';
    const x0 = e.x;
    const x1 = tp.x;
    const w = x1 - x0;
    const alpha = active ? 0.28 : 0.2;
    c.fillStyle = hexToRgba(UP, alpha);
    c.fillRect(x0, Math.min(e.y, tp.y), w, Math.abs(tp.y - e.y));
    c.fillStyle = hexToRgba(DOWN, alpha);
    c.fillRect(x0, Math.min(e.y, sl.y), w, Math.abs(sl.y - e.y));
    c.lineWidth = 1;
    c.strokeStyle = ENTRY;
    c.beginPath();
    c.moveTo(x0, e.y);
    c.lineTo(x1, e.y);
    c.stroke();

    const s = positionStats(kind, ae.price, atp.price, asl.price);
    const mid = (x0 + x1) / 2;
    const gap = display().overlayFontPx / 2 + 6;
    // Nhãn nằm ngoài vùng, phía mép TP / SL.
    const outside = (edgeY: number) => (edgeY < e.y ? edgeY - gap : edgeY + gap);
    pill(c, `Mục tiêu ${this.src.formatPrice(atp.price)} (${pct(s.tpPct)})`, mid, outside(tp.y), UP, width);
    pill(c, `Dừng lỗ ${this.src.formatPrice(asl.price)} (${pct(s.slPct)})`, mid, outside(sl.y), DOWN, width);
    pill(c, `${kind === 'long' ? 'Long' : 'Short'} R:R ${s.rr.toFixed(2)}`, mid, e.y, ENTRY, width);
  }

  private drawPriceRange(c: CanvasRenderingContext2D, d: Drawing, pts: Pt[], active: boolean, width: number): void {
    const [a, b] = pts as [Pt, Pt];
    const s = priceRangeStats(d.points[0]!.price, d.points[1]!.price);
    const color = s.delta >= 0 ? UP : DOWN;
    const x0 = Math.min(a.x, b.x);
    const x1 = Math.max(a.x, b.x);
    c.fillStyle = hexToRgba(color, active ? 0.18 : 0.12);
    c.fillRect(x0, Math.min(a.y, b.y), x1 - x0, Math.abs(a.y - b.y));
    c.strokeStyle = color;
    c.lineWidth = active ? 2 : 1.5;
    c.beginPath();
    c.moveTo(x0, a.y);
    c.lineTo(x1, a.y);
    c.moveTo(x0, b.y);
    c.lineTo(x1, b.y);
    // Mũi tên dọc ở giữa, chỉ từ điểm 1 sang điểm 2.
    const mx = (x0 + x1) / 2;
    c.moveTo(mx, a.y);
    c.lineTo(mx, b.y);
    const dir = b.y < a.y ? 1 : -1;
    if (Math.abs(b.y - a.y) > 8) {
      c.moveTo(mx - 5, b.y + dir * 6);
      c.lineTo(mx, b.y);
      c.lineTo(mx + 5, b.y + dir * 6);
    }
    c.stroke();
    const gap = display().overlayFontPx / 2 + 6;
    const sign = s.delta >= 0 ? '+' : '−';
    pill(c, `${sign}${this.src.formatPrice(Math.abs(s.delta))} (${pct(s.pct)})`, mx, b.y - dir * gap, color, width);
  }

  /** Biểu tượng ổ khoá nhỏ cạnh điểm neo đầu (kẹp trong khung ngang). */
  private drawLock(c: CanvasRenderingContext2D, color: string, at: Pt, width: number): void {
    const x = Math.min(Math.max(at.x + 8, 2), width - 14);
    const y = at.y - 18;
    c.setLineDash([]);
    c.lineWidth = 1.5;
    c.fillStyle = this.src.background();
    c.strokeStyle = color;
    c.beginPath();
    c.roundRect(x - 2, y - 2, 16, 18, 3);
    c.fill();
    c.beginPath();
    c.arc(x + 6, y + 6, 3, Math.PI, 0);
    c.moveTo(x + 3, y + 6);
    c.lineTo(x + 3, y + 8);
    c.moveTo(x + 9, y + 6);
    c.lineTo(x + 9, y + 8);
    c.stroke();
    c.fillStyle = color;
    c.fillRect(x + 1, y + 8, 10, 6);
  }

  private drawHandles(c: CanvasRenderingContext2D, color: string, pts: Pt[]): void {
    c.lineWidth = 1.5;
    c.strokeStyle = color;
    c.fillStyle = this.src.background();
    for (const p of pts) {
      c.beginPath();
      c.arc(p.x, p.y, HANDLE_R, 0, Math.PI * 2);
      c.fill();
      c.stroke();
    }
  }
}

class DrawingsPaneView implements IPrimitivePaneView {
  private readonly renderer_: DrawingsRenderer;
  constructor(src: DrawingsSource) {
    this.renderer_ = new DrawingsRenderer(src);
  }
  zOrder(): 'top' {
    return 'top';
  }
  renderer(): IPrimitivePaneRenderer {
    return this.renderer_;
  }
}

class PriceLabel implements ISeriesPrimitiveAxisView {
  constructor(
    private readonly src: DrawingsSource,
    private readonly price: number,
    private readonly color: string,
  ) {}
  coordinate(): number {
    return this.src.priceToY(this.price) ?? -1000;
  }
  text(): string {
    return this.src.formatPrice(this.price);
  }
  textColor(): string {
    return '#ffffff';
  }
  backColor(): string {
    return this.color;
  }
  visible(): boolean {
    return true;
  }
  tickVisible(): boolean {
    return true;
  }
}

/** Màu nhãn trục giá cho từng điểm neo. */
function axisColors(d: Drawing): string[] {
  if (isPosition(d.kind)) return [ENTRY, UP, DOWN];
  if (d.kind === 'priceRange') {
    const up = d.points[1]!.price >= d.points[0]!.price;
    return d.points.map(() => (up ? UP : DOWN));
  }
  return d.points.map(() => d.color);
}

/** Vẽ hình vẽ tay (trên mọi lớp overlay) + nhãn giá trên trục cho đường ngang và hình đang chọn. */
export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  private requestUpdate: (() => void) | null = null;
  private readonly views: readonly IPrimitivePaneView[];

  constructor(private readonly src: DrawingsSource) {
    this.views = [new DrawingsPaneView(src)];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.requestUpdate = param.requestUpdate;
  }

  detached(): void {
    this.requestUpdate = null;
  }

  update(): void {
    this.requestUpdate?.();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const { drawings, selectedId, preview } = this.src.state();
    const out: ISeriesPrimitiveAxisView[] = [];
    for (const d of preview ? [...drawings, preview] : drawings) {
      // Brush không có nhãn giá (hàng trăm điểm).
      if (d.kind === 'brush') continue;
      if (d.kind === 'hline' || d.id === selectedId || d === preview) {
        const colors = axisColors(d);
        d.points.forEach((p, i) => out.push(new PriceLabel(this.src, p.price, colors[i]!)));
      }
    }
    return out;
  }
}
