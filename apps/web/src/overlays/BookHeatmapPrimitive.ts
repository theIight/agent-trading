import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import type { BookHeatmap } from '@wca/shared';
import {
  bookHeatColor,
  groupVisibleCols,
  heatBands,
  heatIxRange,
  heatLayers,
  heatRowRect,
  heatScale,
  heatStats,
  intensityOf,
  liveAlpha,
  liveUsable,
  makeYMap,
  mergeColsMax,
  pickHeatLabels,
  sortedCellQtys,
  type HeatBand,
  type HeatScale,
  type HeatView,
} from './bookHeatmapModel.ts';
import { timeToX, type TimeMapper } from './LiquidationPrimitive.ts';
import { isLightText } from './OverlayPrimitive.ts';
import { fmtSize } from './model.ts';
import { bookHeatMinQtyOf, display, font } from '../chart/displaySettings.ts';
import { useBookHeatmapStore } from '../store/useBookHeatmapStore.ts';

// Heatmap sổ lệnh: khối lượng lệnh chờ trung bình theo bucket × cột, vẽ sau nến.

interface BookHeatData {
  heatmap: BookHeatmap | null;
  show: boolean;
  mapTime: TimeMapper;
}

interface Ctx {
  chart: IChartApi;
  series: ISeriesApi<SeriesType>;
  /** Yêu cầu vẽ lại (thang màu tính lại sau khi ngừng kéo). */
  requestUpdate: (() => void) | null;
  data: BookHeatData;
  /** Kết quả lần vẽ nền gần nhất, lớp nhãn (trên nến) dùng lại. */
  frame: Frame | null;
}

interface Frame {
  h: BookHeatmap;
  xs: (readonly [number | null, number | null])[];
  view: HeatView;
  scale: HeatScale;
  /** Khoá thang màu (đổi khi đổi ngưỡng / vùng nhìn). */
  key: string;
}

/** Nhãn chữ không lấy màu tối hơn mức này của thang (xanh đậm khó đọc trên nền tối). */
const LABEL_MIN_INTENSITY = 110;
/** Dải ngắn hơn 5 phút không ghi nhãn. */
const BAND_MIN_SEC = 300;

const palettes = new Map<string, string[]>();
function palette(opacity: number, layers = 1): string[] {
  const key = `${opacity}:${layers}`;
  let p = palettes.get(key);
  if (!p) {
    p = Array.from({ length: 256 }, (_, i) => bookHeatColor(i, opacity, layers));
    palettes.set(key, p);
  }
  return p;
}

/** Khi kéo / zoom: tính lại thang màu + thống kê + dải nhãn tối đa mỗi bấy nhiêu ms (giữa các lần dùng thang cũ). */
const SCALE_SETTLE_MS = 150;

class Renderer implements IPrimitivePaneRenderer {
  /** Thang màu hiện dùng: tính lại ngay khi đổi dữ liệu / ngưỡng; đổi vùng nhìn (kéo, zoom) thì chờ ngừng kéo. */
  private state: { h: BookHeatmap; sKey: string; vKey: string; scale: HeatScale } | null = null;
  private settled = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Đệm gộp cột (toàn 0 giữa các lần dùng) + mảng tạm; hình chữ nhật gom theo cường độ để đặt fillStyle một lần mỗi mức. */
  private acc = new Float64Array(0);
  private cnt = new Uint16Array(0);
  private merged: number[] = [];
  private mergedCount: number[] = [];
  /** Hình chữ nhật theo (số lớp chồng 1–4) × (cường độ 0–255). */
  private readonly rects: number[][] = Array.from({ length: 4 * 256 }, () => []);
  constructor(private readonly ctx: Ctx) {}
  draw(): void {}
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  /**
   * Hẹn tính lại thang sau SCALE_SETTLE_MS kể từ lần vẽ lệch đầu tiên. KHÔNG đặt lại hẹn mỗi lần vẽ: giá live làm biểu đồ vẽ
   * lại mỗi ~100ms, debounce theo kiểu "đặt lại" sẽ không bao giờ chạy → thang kẹt ở vùng nhìn cũ. Đây là throttle:
   * kéo liên tục thì tính lại tối đa mỗi SCALE_SETTLE_MS, ngừng kéo thì tính ngay lần cuối.
   */
  private settleLater(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.settled = true;
      this.ctx.requestUpdate?.();
    }, SCALE_SETTLE_MS);
  }
  drawBackground(target: CanvasRenderingTarget2D): void {
    const { data, series, chart } = this.ctx;
    const h = data.heatmap;
    this.ctx.frame = null;
    if (!data.show || !h || !h.cols.length) return;
    const s = display();
    const palettes4 = [1, 2, 3, 4].map(l => palette(s.bookHeatOpacity, l));
    target.useMediaCoordinateSpace(({ context: c, mediaSize }) => {
      // Toạ độ x đầu mỗi cột; cuối cột = đầu cột kế khi liền nhau (một nửa số lần quy đổi thời gian → toạ độ).
      const sx = h.cols.map(t => timeToX(chart, data.mapTime, t));
      const xs = h.cols.map(
        (t, i) => [sx[i]!, h.cols[i + 1] === t + h.colSec ? sx[i + 1]! : timeToX(chart, data.mapTime, t + h.colSec)] as const,
      );
      const vis: number[] = [];
      xs.forEach(([a, b], i) => {
        if (a !== null && b !== null && b >= 0 && a <= mediaSize.width) vis.push(i);
      });
      const top = series.coordinateToPrice(0);
      const bottom = series.coordinateToPrice(mediaSize.height);
      if (!vis.length || top === null || bottom === null) return;
      const view = { c0: vis[0]!, c1: vis.at(-1)!, low: Math.min(top, bottom), high: Math.max(top, bottom) };
      // Thang theo vùng nhìn thấy; key làm tròn để kéo/zoom nhẹ không tính lại liên tục.
      const span = view.high - view.low;
      const r = (x: number) => Math.round(x / (span / 20 || 1));
      const vKey = `${view.c0}:${view.c1}:${r(view.low)}:${r(view.high)}`;
      const minQty = bookHeatMinQtyOf(s, h.symbol);
      const sKey = `${s.bookHeatHidePct}:${minQty}`;
      const st = this.state;
      if (!st || st.h !== h || st.sKey !== sKey || (st.vKey !== vKey && this.settled)) {
        // Một lần sort dùng chung cho thang màu và thống kê gợi ý.
        const qs = sortedCellQtys(h, view);
        const scale = heatScale(h, s.bookHeatHidePct, view, minQty, qs);
        this.state = { h, sKey, vKey, scale };
        this.settled = false;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        const stats = heatStats(h, view, qs);
        // Ngoài vòng vẽ: cập nhật store làm React render lại bảng ⚙.
        queueMicrotask(() => useBookHeatmapStore.getState().setViewStats(stats && { ...stats, symbol: h.symbol }));
      } else if (st.vKey !== vKey) this.settleLater();
      const { scale, sKey: sk, vKey: vk } = this.state!;
      const min = scale.min;
      const key = `${sk}:${vk}`;
      this.ctx.frame = { h, xs, view, scale, key };

      // Y: nội suy tuyến tính khi thang giá tuyến tính (kiểm bằng 3 điểm mẫu), ngược lại gọi chính xác như cũ.
      const yOf = makeYMap(top, bottom, 0, mediaSize.height, p => series.priceToCoordinate(p));
      const range = heatIxRange(h);
      const need = range.max - range.min + 1;
      if (this.acc.length < need) {
        this.acc = new Float64Array(need);
        this.cnt = new Uint16Array(need);
      }
      const bounds = groupVisibleCols(xs, vis);
      for (let g = 0; g + 1 < bounds.length; g++) {
        const first = vis[bounds[g]!]!;
        const last = vis[bounds[g + 1]! - 1]!;
        const x1 = xs[first]![0] as number;
        const x2 = xs[last]![1] as number;
        const w = Math.max(1, x2 - x1);
        // Cột sub-pixel gộp thành nhóm (mỗi bucket lấy khối lượng lớn nhất); cột đủ rộng giữ nguyên từng cột.
        const single = first === last || bounds[g + 1]! - bounds[g]! === 1;
        const flat = single
          ? (h.data[first] ?? [])
          : mergeColsMax(h, first, last, range.min, this.acc, this.cnt, this.merged, this.mergedCount);
        const shift = h.shift[single ? first : (first + last) >> 1] ?? 0;
        for (let i = 0; i + 1 < flat.length; i += 2) {
          const q = flat[i + 1]!;
          if (q < min) continue;
          const low = flat[i]! * h.bucket - shift;
          if (low + h.bucket < view.low || low > view.high) continue;
          const yLow = yOf(low);
          const yHigh = yOf(low + h.bucket);
          if (yLow === null || yHigh === null || yLow < 0 || yHigh > mediaSize.height) continue;
          const layers = single ? 1 : heatLayers(this.mergedCount[i >> 1]!, w);
          const row = heatRowRect(yLow, yHigh, s.bookHeatThickPx);
          this.rects[(layers - 1) * 256 + intensityOf(q, scale)]!.push(x1, row.y, w, row.h);
        }
      }
      for (let l = 0; l < 4; l++) {
        for (let k = 1; k < 256; k++) {
          const arr = this.rects[l * 256 + k]!;
          if (!arr.length) continue;
          c.fillStyle = palettes4[l]![k]!;
          for (let j = 0; j < arr.length; j += 4) c.fillRect(arr[j]!, arr[j + 1]!, arr[j + 2]!, arr[j + 3]!);
          arr.length = 0;
        }
      }

      // Sổ lệnh còn hiện hữu: kéo dài từ mép phải cột cuối tới sát trục giá, mờ dần theo tuổi từng mức giá.
      const live = h.live;
      const now = Date.now() / 1000;
      const lastX = xs.at(-1);
      const xStart = Math.max(0, lastX?.[1] ?? lastX?.[0] ?? Number.POSITIVE_INFINITY);
      if (liveUsable(live, now) && xStart < mediaSize.width) {
        const w = mediaSize.width - xStart;
        const pal = palettes4[0]!;
        for (let i = 0; i + 2 < live.data.length; i += 3) {
          const q = live.data[i + 1]!;
          if (q < min) continue;
          const alpha = liveAlpha(now - live.data[i + 2]!, live.graceSec);
          if (alpha <= 0) continue;
          const low = live.data[i]! * h.bucket - live.shift;
          if (low + h.bucket < view.low || low > view.high) continue;
          const yLow = yOf(low);
          const yHigh = yOf(low + h.bucket);
          if (yLow === null || yHigh === null || yLow < 0 || yHigh > mediaSize.height) continue;
          c.globalAlpha = alpha;
          c.fillStyle = pal[intensityOf(q, scale)]!;
          const row = heatRowRect(yLow, yHigh, s.bookHeatThickPx);
          c.fillRect(xStart, row.y, w, row.h);
        }
        c.globalAlpha = 1;
      }
    });
  }
}

/** Nhãn khối lượng đỉnh tại điểm bắt đầu mỗi dải thanh khoản (cỡ chữ = nhãn order flow), vẽ trên nến. */
class LabelRenderer implements IPrimitivePaneRenderer {
  private bandsKey: { h: BookHeatmap; key: string } | null = null;
  private bands: HeatBand[] = [];
  constructor(private readonly ctx: Ctx) {}
  draw(target: CanvasRenderingTarget2D): void {
    const { frame, series, chart } = this.ctx;
    const s = display();
    const n = s.bookHeatLabels;
    if (!frame || n <= 0) return;
    const { h, xs, view, scale, key } = frame;
    if (!this.bandsKey || this.bandsKey.h !== h || this.bandsKey.key !== key) {
      this.bands = heatBands(h, view, scale.min, Math.max(1, Math.ceil(BAND_MIN_SEC / h.colSec)));
      this.bandsKey = { h, key };
    }
    if (!this.bands.length) return;
    const textColor = chart.options().layout.textColor;
    const dark = isLightText(textColor);
    const colors = palette(100);
    target.useMediaCoordinateSpace(({ context: c, mediaSize }) => {
      c.font = font(s.ofFontPx);
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      const items: { x: number; y: number; w: number; h: number; text: string; band: HeatBand }[] = [];
      // Giới hạn số dải đo chữ (đã sắp theo đỉnh giảm dần).
      for (const band of this.bands.slice(0, n * 6)) {
        const col = Math.max(band.start, view.c0);
        const x0 = xs[col]?.[0];
        const y = series.priceToCoordinate(band.price);
        if (x0 == null || y === null || y < 0 || y > mediaSize.height) continue;
        const x = Math.max(4, x0 + 3);
        if (x > mediaSize.width) continue;
        const text = fmtSize(band.peak);
        items.push({ x, y, w: c.measureText(text).width, h: s.ofFontPx + 1, text, band });
      }
      c.lineJoin = 'round';
      c.lineWidth = 3;
      c.strokeStyle = dark ? 'rgba(10,12,18,0.85)' : 'rgba(255,255,255,0.85)';
      for (const i of pickHeatLabels(items, n)) {
        const it = items[i]!;
        c.strokeText(it.text, it.x, it.y);
        c.fillStyle = dark ? colors[Math.max(LABEL_MIN_INTENSITY, intensityOf(it.band.peak, scale))]! : textColor;
        c.fillText(it.text, it.x, it.y);
      }
    });
  }
}

class View implements IPrimitivePaneView {
  constructor(
    private readonly renderer_: IPrimitivePaneRenderer,
    private readonly z: PrimitivePaneViewZOrder = 'bottom',
  ) {}
  zOrder(): PrimitivePaneViewZOrder {
    return this.z;
  }
  renderer(): IPrimitivePaneRenderer {
    return this.renderer_;
  }
}

export class BookHeatmapPrimitive implements ISeriesPrimitive<Time> {
  private ctx: Ctx | null = null;
  private data: BookHeatData = { heatmap: null, show: false, mapTime: () => null };
  private requestUpdate: (() => void) | null = null;
  private views: IPrimitivePaneView[] = [];
  private renderer: Renderer | null = null;

  attached(param: SeriesAttachedParameter<Time>): void {
    this.requestUpdate = param.requestUpdate;
    this.ctx = { chart: param.chart, series: param.series, requestUpdate: param.requestUpdate, data: this.data, frame: null };
    this.renderer = new Renderer(this.ctx);
    this.views = [new View(this.renderer), new View(new LabelRenderer(this.ctx), 'top')];
  }

  detached(): void {
    this.renderer?.dispose();
    this.renderer = null;
    this.ctx = null;
    this.views = [];
    this.requestUpdate = null;
  }

  setData(data: BookHeatData): void {
    this.data = data;
    if (this.ctx) this.ctx.data = data;
    this.requestUpdate?.();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }
}
