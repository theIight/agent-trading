import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  PriceScaleMode,
  TickMarkType,
  createChart,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Logical,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { tfSeconds, type Candle, type ChartAlert, type Timeframe, type VolumeAggBar, type VolumeSource } from '@wca/shared';
import type { InstrumentInfo } from '@wca/shared';
import { fetchInstrument, fetchKlines } from '../api/client.ts';
import { subscribeLiveKlines, subscribeServerLive } from './liveFeed.ts';
import { countdownLabel, updateSkew } from './countdown.ts';
import { CountdownPrimitive } from './CountdownPrimitive.ts';
import { SpikeLabelPrimitive } from './SpikeLabelPrimitive.ts';
import { ChartAlertsPrimitive } from './ChartAlertsPrimitive.ts';
import { buildVolumeView } from './volumeView.ts';
import { clampY, hitAlert, roundAlertPrice } from './alertInteraction.ts';
import { formatPriceForCopy, pricePrecision } from './copyPrice.ts';
import type { TickerUpdate } from './tabTitle.ts';
import { display } from './displaySettings.ts';
import { THEMES, type ThemeName } from './theme.ts';
import { hexToRgba } from './sound.ts';
import { DrawingsPrimitive, type DrawingsRenderState } from '../drawing/DrawingsPrimitive.ts';
import { hitBody, hitHandle, logicalToTime, magnetPrice, offsetDrawing, recenterDy, timeToLogical, type Pt } from '../drawing/geometry.ts';
import { isLocked, type Anchor, type Drawing } from '../drawing/model.ts';

/** Phần hình vẽ dưới con trỏ: chỉ số tay nắm hoặc thân. */
export interface DrawingHit {
  drawing: Drawing;
  part: number | 'body';
}

const INITIAL_BARS = 800;
const PAGE_BARS = 800;
const LOAD_MORE_THRESHOLD = 30;

export interface LegendData {
  candle: Candle | null;
  change: number | null;
  /** Volume gộp của nến (chỉ nến đã đóng, khi bật "Volume gộp"). */
  volAgg?: VolumeAggBar;
}

/** Màu phần spot trong cột volume gộp. */
export const SPOT_VOLUME_COLOR = 'rgba(255,152,0,0.8)';

export interface ChartListeners {
  onLegend?: (data: LegendData) => void;
  onStatus?: (status: string) => void;
  /** Thông tin nguồn dữ liệu của symbol đang xem (legend). */
  onInstrument?: (info: InstrumentInfo | null) => void;
  onError?: (message: string | null) => void;
  /** Gọi sau mỗi lần dữ liệu thay đổi (để overlay vẽ lại). */
  onDataChange?: (candles: readonly Candle[]) => void;
  /** Gọi khi tải nến của symbol thành công (lưu "xem gần đây"). */
  onLoaded?: (symbol: string) => void;
  /** Giá mới nhất của symbol (tải xong / mỗi tick live; không theo crosshair) — cho tiêu đề tab. */
  onTicker?: (t: TickerUpdate) => void;
}

const pad = (n: number) => String(n).padStart(2, '0');

function formatTick(time: Time, type: TickMarkType): string {
  const d = new Date((time as number) * 1000);
  switch (type) {
    case TickMarkType.Year:
      return String(d.getFullYear());
    case TickMarkType.Month:
      return `Th${d.getMonth() + 1}`;
    case TickMarkType.DayOfMonth:
      return String(d.getDate());
    default:
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
}

function formatCrosshairTime(time: Time): string {
  const d = new Date((time as number) * 1000);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Quản lý chart lightweight-charts: nến + volume, tải lịch sử khi kéo sang trái,
 * nến realtime qua WebSocket. Overlay (M2) gắn vào `chart` và `candleSeries`.
 */
export class ChartController {
  readonly chart: IChartApi;
  readonly candleSeries: ISeriesApi<'Candlestick'>;
  readonly volumeSeries: ISeriesApi<'Histogram'>;
  /** Volume gộp: cột perp + spot (vẽ sau cột perp), chỉ nến đã đóng. */
  private readonly spotVolumeSeries: ISeriesApi<'Histogram'>;
  private readonly spikeLabels = new SpikeLabelPrimitive();
  private readonly chartAlertLines = new Map<string, IPriceLine>();
  private chartAlerts: ChartAlert[] = [];
  /** Alert đang kéo: giá xem trước (chưa lưu). */
  private alertPreview: { id: string; price: number } | null = null;
  private hoveredAlertId: string | null = null;
  private readonly chartAlertsPrimitive = new ChartAlertsPrimitive();
  /** Hình vẽ tay của symbol đang xem (store) + bản đang kéo / đang vẽ dở. */
  private drawings: readonly Drawing[] = [];
  private drawingsVisible = true;
  private drawingsLockAll = false;
  private selectedDrawingId: string | null = null;
  private drawingOverride: Drawing | null = null;
  private drawingPreview: Drawing | null = null;
  private readonly drawingsPrimitive = new DrawingsPrimitive({
    state: () => this.drawingRenderState(),
    project: a => this.anchorToPoint(a),
    priceToY: price => this.priceToY(price),
    formatPrice: price => this.candleSeries.priceFormatter().format(price),
    background: () => THEMES[this.theme].background,
  });
  /** `time` của các nến (cho quy đổi toạ độ hình vẽ). */
  private times: number[] = [];
  private volAgg: Map<number, VolumeAggBar> | null = null;
  private volSource: VolumeSource = 'futures';
  /** Nến đang chạy chưa có volume của nguồn đã chọn. */
  private volRunningMissing = false;
  private candles: Candle[] = [];
  private symbol = '';
  private tf: Timeframe = '4h';
  private theme: ThemeName = 'dark';
  private unsubscribeLive: (() => void) | null = null;
  private loadingMore = false;
  private noMoreHistory = false;
  private loadToken = 0;
  /** Giờ sàn − giờ máy (ms), từ giờ sự kiện của WebSocket Binance. */
  private clockSkewMs = 0;

  constructor(container: HTMLElement, private readonly listeners: ChartListeners = {}) {
    this.chart = createChart(container, {
      autoSize: true,
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 12, tickMarkFormatter: formatTick },
      localization: { locale: 'vi-VN', timeFormatter: formatCrosshairTime },
      rightPriceScale: {
        scaleMargins: { top: 0.08, bottom: 0.22 },
        mode: display().logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
      },
    });
    this.candleSeries = this.chart.addSeries(CandlestickSeries, { borderVisible: false });
    // Thêm trước cột perp để nằm phía sau (cột spot = perp + spot, phần nhô lên là spot).
    this.spotVolumeSeries = this.chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      lastValueVisible: false,
      priceLineVisible: false,
      color: SPOT_VOLUME_COLOR,
    });
    this.volumeSeries = this.chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    // Gắn vào cột chính (luôn có dữ liệu); cột spot chồng rỗng khi xem nguồn đơn lẻ → không quy đổi được toạ độ.
    this.volumeSeries.attachPrimitive(this.spikeLabels);
    // Đếm ngược đóng nến dưới nhãn giá hiện tại.
    this.candleSeries.attachPrimitive(
      new CountdownPrimitive({
        get: () => {
          const last = this.candles.at(-1);
          if (!last) return null;
          const text = countdownLabel(last.time, this.tf, (Date.now() + this.clockSkewMs) / 1000);
          if (text === null || !display().showCountdown) return null;
          const t = THEMES[this.theme];
          return { text, price: last.close, color: last.close >= last.open ? t.up : t.down };
        },
      }),
    );
    this.candleSeries.attachPrimitive(this.chartAlertsPrimitive);
    this.candleSeries.attachPrimitive(this.drawingsPrimitive);
    this.applyTheme('dark');

    this.chart.subscribeCrosshairMove(this.handleCrosshair);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(range => {
      if (range && range.from < LOAD_MORE_THRESHOLD) void this.loadMore();
    });
  }

  getCandles(): readonly Candle[] {
    return this.candles;
  }

  getSymbol(): string {
    return this.symbol;
  }

  getTimeframe(): Timeframe {
    return this.tf;
  }

  applyTheme(name: ThemeName): void {
    this.theme = name;
    const t = THEMES[name];
    this.chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: t.background }, textColor: t.text, fontSize: display().axisFontPx },
      grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
      rightPriceScale: { borderColor: t.border },
      timeScale: { borderColor: t.border },
      crosshair: {
        vertLine: { color: t.crosshair, labelBackgroundColor: t.border },
        horzLine: { color: t.crosshair, labelBackgroundColor: t.border },
      },
    });
    this.candleSeries.applyOptions({
      upColor: t.up,
      downColor: t.down,
      wickUpColor: t.up,
      wickDownColor: t.down,
    });
    if (this.candles.length) this.refreshVolume();
  }

  /** Volume theo nguồn (nến đã đóng); data null hoặc nguồn `futures` = volume Binance Futures như cũ. */
  setVolumeAggregate(data: { bars: readonly VolumeAggBar[] } | null, source: VolumeSource): void {
    this.volAgg = data && source !== 'futures' ? new Map(data.bars.map(b => [b.time, b])) : null;
    this.volSource = source;
    this.refreshVolume();
  }

  /** Nến đang chạy chưa có volume của nguồn đã chọn (nguồn đơn lẻ / tổng). */
  isRunningVolumeMissing(): boolean {
    return this.volRunningMissing;
  }

  /** Áp lại cài đặt hiển thị (cỡ chữ trục, ngưỡng đột biến, đếm ngược, thang log). */
  applyDisplay(): void {
    this.chart.applyOptions({ layout: { fontSize: display().axisFontPx } });
    this.chart.priceScale('right').applyOptions({
      mode: display().logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
    this.refreshVolume();
  }

  /** Bật/tắt thang đo logarit trên trục giá. */
  setLogScale(enabled: boolean): void {
    this.chart.priceScale('right').applyOptions({
      mode: enabled ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
  }

  private refreshVolume(): void {
    const t = THEMES[this.theme];
    const view = buildVolumeView(this.candles, this.volAgg, this.volSource, display().spikeX, {
      up: t.upVolume,
      down: t.downVolume,
      upSolid: t.upVolumeSolid,
      downSolid: t.downVolumeSolid,
    });
    this.volRunningMissing = view.runningMissing;
    this.volumeSeries.setData(view.main.map(v => ({ ...v, time: v.time as UTCTimestamp })) as HistogramData[]);
    this.spotVolumeSeries.setData(view.spot.map(v => ({ ...v, time: v.time as UTCTimestamp })) as HistogramData[]);
    this.spikeLabels.setLabels(view.labels);
  }

  /** Tải dữ liệu cho symbol/khung mới và kết nối realtime. */
  async load(symbol: string, tf: Timeframe): Promise<void> {
    const token = ++this.loadToken;
    const symbolChanged = symbol !== this.symbol;
    // Volume gộp thuộc symbol/khung cũ (mốc thời gian có thể trùng, vd 1h và 4h) → bỏ, chờ bản mới.
    this.volAgg = null;
    this.symbol = symbol;
    this.tf = tf;
    this.noMoreHistory = false;
    this.unsubscribeLive?.();
    this.unsubscribeLive = null;
    this.listeners.onError?.(null);
    this.listeners.onInstrument?.(null);
    this.listeners.onStatus?.('Đang tải…');
    this.listeners.onTicker?.({ symbol, status: 'loading' });
    const infoP = fetchInstrument(symbol).catch(() => null);
    try {
      const res = await fetchKlines(symbol, tf, INITIAL_BARS);
      const info = await infoP;
      if (token !== this.loadToken) return;
      this.listeners.onInstrument?.(info);
      this.fixedPrecision = info && info.assetClass !== 'crypto' ? 2 : null;
      this.candles = res.candles;
      this.setAllData();
      this.listeners.onLoaded?.(symbol);
      // Đổi symbol: bật lại auto-scale trục giá (người dùng kéo trục giá sẽ tắt nó),
      // nếu không màn hình vẫn đứng ở vùng giá của symbol cũ (vd 70k khi mở NEAR ~3.5).
      if (symbolChanged) this.resetPriceScale();
      this.chart.timeScale().scrollToRealTime();
      this.emitLegend(this.candles.at(-1) ?? null);
      this.emitTicker();
      const onStatus = (s: 'connecting' | 'open' | 'closed') =>
        this.listeners.onStatus?.(s === 'open' ? 'Live' : s === 'connecting' ? 'Đang kết nối…' : 'Mất kết nối');
      this.unsubscribeLive =
        info?.live === 'server-sse'
          ? subscribeServerLive(symbol, tf, c => this.onLiveCandle(c), onStatus, msg => this.listeners.onError?.(msg))
          : subscribeLiveKlines(
              symbol,
              tf,
              (c, _closed, eventMs) => {
                if (eventMs) this.clockSkewMs = updateSkew(this.clockSkewMs, eventMs, Date.now());
                this.onLiveCandle(c);
              },
              onStatus,
            );
    } catch (err) {
      if (token !== this.loadToken) return;
      // Không để lại nến của symbol cũ khi symbol mới tải lỗi (dễ hiểu nhầm).
      this.candles = [];
      this.setAllData();
      this.emitLegend(null);
      const info = await infoP;
      if (token !== this.loadToken) return;
      this.listeners.onInstrument?.(info);
      this.listeners.onError?.((err as Error).message);
      this.listeners.onStatus?.('Lỗi');
      this.listeners.onTicker?.({ symbol, status: 'error' });
    }
  }

  private emitTicker(): void {
    const last = this.candles.at(-1);
    if (!last) return;
    this.listeners.onTicker?.({ symbol: this.symbol, status: 'live', close: last.close, precision: this.precision });
  }

  destroy(): void {
    // Huỷ khi đang tải (StrictMode dev mount 2 lần, đổi trang nhanh): bỏ kết quả tải dở, không chạm chart đã remove.
    this.loadToken++;
    this.unsubscribeLive?.();
    this.chartAlertsPrimitive.setAlerts([]);
    for (const line of this.chartAlertLines.values()) {
      try {
        this.candleSeries.removePriceLine(line);
      } catch {
        // ignore
      }
    }
    this.chartAlertLines.clear();
    this.chartAlerts = [];
    this.alertPreview = null;
    this.hoveredAlertId = null;
    this.chart.remove();
  }

  /** Cập nhật các đường nét đứt của alert giá thủ công trên chart. */
  setChartAlerts(alerts: ChartAlert[]): void {
    const activeIds = new Set(alerts.map(a => a.id));

    // Xoá các đường không còn trong danh sách
    for (const [id, line] of this.chartAlertLines.entries()) {
      if (!activeIds.has(id)) {
        try {
          this.candleSeries.removePriceLine(line);
        } catch {
          // ignore
        }
        this.chartAlertLines.delete(id);
      }
    }

    this.chartAlerts = alerts;
    this.renderChartAlerts();
  }

  /** Vạch nét đứt, không label text trên chart; trỏ chuột → đậm hơn; đang kéo → hiện giá trên trục. */
  private renderChartAlerts(): void {
    const shown = this.chartAlerts.map(a => (a.id === this.alertPreview?.id ? { ...a, price: this.alertPreview.price } : a));
    for (const alert of shown) {
      const hovered = alert.id === this.hoveredAlertId;
      const options = {
        price: alert.price,
        color: hexToRgba(alert.color, hovered ? 1 : alert.opacity),
        lineWidth: (hovered ? 2 : 1) as 1 | 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: alert.id === this.alertPreview?.id,
        axisLabelColor: alert.color,
        title: '',
      };
      const line = this.chartAlertLines.get(alert.id);
      if (line) line.applyOptions(options);
      else this.chartAlertLines.set(alert.id, this.candleSeries.createPriceLine(options));
    }
    // Nhãn '>' ở vạch giá trên trục giá (giống TradingView)
    this.chartAlertsPrimitive.setAlerts(shown);
  }

  /** Alert có line ngay dưới con trỏ (px, trong khung giá); không có → null. */
  alertAt(x: number, y: number): ChartAlert | null {
    if (!this.candles.length) return null;
    const pane = this.chart.paneSize(0);
    if (x < 0 || x > pane.width || y < 0 || y > pane.height) return null;
    const items = this.chartAlerts.flatMap(alert => {
      const ly = this.priceToY(alert.price);
      return ly === null ? [] : [{ alert, y: ly }];
    });
    return hitAlert(items, y)?.alert ?? null;
  }

  priceToY(price: number): number | null {
    return this.candleSeries.priceToCoordinate(price);
  }

  /** Giá alert khi line được kéo tới y: kẹp trong khung giá, làm tròn theo số lẻ của mã. */
  alertPriceAtY(y: number): number | null {
    return roundAlertPrice(this.candleSeries.coordinateToPrice(clampY(y, this.chart.paneSize(0).height)), this.precision);
  }

  /** Giá xem trước khi đang kéo; null = bỏ xem trước (về giá trong danh sách). */
  previewAlertPrice(id: string, price: number | null): void {
    // Nhãn giá crosshair nằm đè lên nhãn giá alert trên trục → ẩn trong lúc kéo.
    if ((price === null) !== (this.alertPreview === null)) {
      this.chart.applyOptions({ crosshair: { horzLine: { labelVisible: price === null } } });
    }
    this.alertPreview = price === null ? null : { id, price };
    this.renderChartAlerts();
  }

  setHoveredAlert(id: string | null): void {
    if (id === this.hoveredAlertId) return;
    this.hoveredAlertId = id;
    this.renderChartAlerts();
  }

  /** Giá mới nhất trên chart. */
  lastPrice(): number | null {
    return this.candles.at(-1)?.close ?? null;
  }

  getPrecision(): number {
    return this.precision;
  }

  /** Cuộn chart tới một thời điểm (giây), giữ nguyên độ zoom. */
  scrollToTime(time: number): void {
    const idx = this.indexAtOrBefore(time);
    if (idx < 0) return;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const width = range ? range.to - range.from : 120;
    this.chart.timeScale().setVisibleLogicalRange({ from: idx - width / 2, to: idx + width / 2 });
  }

  indexAtOrBefore(time: number): number {
    let lo = 0;
    let hi = this.candles.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.candles[mid]!.time <= time) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  // ---------- Hình vẽ tay ----------

  setDrawings(drawings: readonly Drawing[], selectedId: string | null, visible: boolean, lockAll = false): void {
    this.drawings = drawings;
    this.selectedDrawingId = selectedId;
    this.drawingsVisible = visible;
    this.drawingsLockAll = lockAll;
    this.drawingsPrimitive.update();
  }

  /** Bản xem trước của hình đang kéo (thay hình cùng id); null = bỏ. */
  setDrawingOverride(d: Drawing | null): void {
    this.drawingOverride = d;
    this.drawingsPrimitive.update();
  }

  /** Hình đang vẽ dở; null = bỏ. */
  setDrawingPreview(d: Drawing | null): void {
    this.drawingPreview = d;
    this.drawingsPrimitive.update();
  }

  private drawingRenderState(): DrawingsRenderState {
    if (!this.drawingsVisible) return { drawings: [], selectedId: null, preview: this.drawingPreview, lockAll: false };
    const o = this.drawingOverride;
    return {
      drawings: o ? this.drawings.map(d => (d.id === o.id ? o : d)) : this.drawings,
      selectedId: this.selectedDrawingId,
      preview: this.drawingPreview,
      lockAll: this.drawingsLockAll,
    };
  }

  private get tfSec(): number {
    return tfSeconds(this.tf);
  }

  /** x của chỉ số nến phân số (lightweight-charts trả 0 cho logical không nguyên → tự nội suy). */
  private logicalToX(l: number): number | null {
    const ts = this.chart.timeScale();
    const lo = Math.floor(l);
    const xLo = ts.logicalToCoordinate(lo as Logical);
    if (xLo === null || l === lo) return xLo;
    const xHi = ts.logicalToCoordinate((lo + 1) as Logical);
    return xHi === null ? xLo : xLo + (xHi - xLo) * (l - lo);
  }

  /** Chỉ số nến phân số tại x. */
  private xToLogical(x: number): number | null {
    const ts = this.chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as Logical);
    const x1 = ts.logicalToCoordinate(1 as Logical);
    if (x0 === null || x1 === null || x1 === x0) return null;
    return (x - x0) / (x1 - x0);
  }

  anchorToPoint(a: Anchor): Pt | null {
    const l = timeToLogical(a.time, this.times, this.tfSec);
    if (l === null) return null;
    const x = this.logicalToX(l);
    const y = this.priceToY(a.price);
    return x === null || y === null ? null : { x, y };
  }

  /**
   * Điểm neo tại con trỏ: thời gian bắt về mốc nến (kể cả nến tương lai; `snap=false` giữ thời gian phân số — brush),
   * giá kẹp trong khung, làm tròn; nam châm → O/H/L/C.
   */
  pointToAnchor(x: number, y: number, magnet = false, snap = true): Anchor | null {
    const raw = this.xToLogical(x);
    if (raw === null) return null;
    const l = snap ? Math.round(raw) : raw;
    const time = logicalToTime(l, this.times, this.tfSec);
    if (time === null) return null;
    const candle = magnet && snap ? this.candles[l] : undefined;
    const snapped = candle ? magnetPrice(candle, y, p => this.priceToY(p)) : null;
    const price = snapped ?? this.alertPriceAtY(y);
    return price === null ? null : { time, price };
  }

  /** Dời điểm neo `dl` nến (nguyên) và `dy` px. */
  shiftAnchor(a: Anchor, dl: number, dy: number): Anchor | null {
    const l = timeToLogical(a.time, this.times, this.tfSec);
    const y = this.priceToY(a.price);
    if (l === null || y === null) return null;
    const time = logicalToTime(l + dl, this.times, this.tfSec);
    const price = this.alertPriceAtY(y + dy);
    return time === null || price === null ? null : { time, price };
  }

  /**
   * Bản dời `dx`, `dy` px của hình (paste). Thời gian bắt mốc nến (trừ brush), giá không kẹp khung.
   * Nếu cả hình nằm ngoài khung giá theo chiều dọc → dời vào giữa khung.
   */
  offsetDrawing(d: Drawing, dx: number, dy: number): Drawing | null {
    if (!this.candles.length) return null;
    const snap = d.kind !== 'brush';
    const unproject = (x: number, y: number): Anchor | null => {
      const raw = this.xToLogical(x);
      const price = this.priceAtY(y);
      if (raw === null || price === null || !(price > 0)) return null;
      const time = logicalToTime(snap ? Math.round(raw) : raw, this.times, this.tfSec);
      return time === null ? null : { time, price: this.roundPrice(price) };
    };
    const project = (a: Anchor) => this.anchorToPoint(a);
    const ys = d.points.map(a => this.priceToY(a.price));
    const extra = ys.every((y): y is number => y !== null) ? recenterDy(ys.map(y => y + dy), this.chart.paneSize(0).height) : 0;
    return offsetDrawing(d, dx, dy + extra, project, unproject);
  }

  /** Thời điểm cách `time` đúng `bars` nến (theo chỉ số nến của khung đang xem). */
  timeAfter(time: number, bars: number): number | null {
    const l = timeToLogical(time, this.times, this.tfSec);
    return l === null ? null : logicalToTime(l + bars, this.times, this.tfSec);
  }

  /** So sánh thời gian theo chỉ số nến: a − b (số nến, phân số). */
  barsFrom(a: number, b: number): number {
    const la = timeToLogical(a, this.times, this.tfSec);
    const lb = timeToLogical(b, this.times, this.tfSec);
    return la === null || lb === null ? 0 : la - lb;
  }

  /** Khoảng giá ứng với `frac` chiều cao khung giá, tính từ y. */
  priceSpanAt(y: number, frac: number): number {
    const h = this.chart.paneSize(0).height;
    const a = this.candleSeries.coordinateToPrice(y);
    const b = this.candleSeries.coordinateToPrice(y + h * frac);
    return a === null || b === null ? 0 : Math.abs(a - b);
  }

  /** Bước giá nhỏ nhất (tick) theo số lẻ đang hiển thị. */
  priceTick(): number {
    return 10 ** -this.precision;
  }

  roundPrice(price: number): number {
    return Number(price.toFixed(this.precision));
  }

  /** Giá tại y (không kẹp khung, không làm tròn). */
  priceAtY(y: number): number | null {
    return this.candleSeries.coordinateToPrice(y);
  }

  /** Số nến (nguyên) giữa 2 toạ độ x. */
  barsBetween(x1: number, x2: number): number {
    const a = this.xToLogical(x1);
    const b = this.xToLogical(x2);
    return a === null || b === null ? 0 : Math.round(b - a);
  }

  /** Có nằm trong khung giá (không phải trục giá / trục thời gian) không. */
  inPane(x: number, y: number): boolean {
    const pane = this.chart.paneSize(0);
    return x >= 0 && x <= pane.width && y >= 0 && y <= pane.height;
  }

  /** Hình có đang bị khoá không (riêng hoặc "Khoá tất cả"). */
  drawingLocked(d: Drawing): boolean {
    return isLocked(d, this.drawingsLockAll);
  }

  /** Hình vẽ dưới con trỏ: tay nắm của hình đang chọn trước, rồi thân hình (mới nhất trước). */
  drawingAt(x: number, y: number): DrawingHit | null {
    if (!this.drawingsVisible || !this.candles.length || !this.inPane(x, y)) return null;
    const p = { x, y };
    const project = (d: Drawing) => {
      const pts = d.points.map(a => this.anchorToPoint(a));
      return pts.every(Boolean) ? (pts as Pt[]) : null;
    };
    const selected = this.drawings.find(d => d.id === this.selectedDrawingId);
    // Hình khoá không có tay nắm.
    if (selected && !isLocked(selected, this.drawingsLockAll)) {
      const pts = project(selected);
      const h = pts ? hitHandle(selected.kind, pts, p) : -1;
      if (h >= 0) return { drawing: selected, part: h };
    }
    for (let i = this.drawings.length - 1; i >= 0; i--) {
      const d = this.drawings[i]!;
      const pts = project(d);
      if (pts && hitBody(d.kind, pts, p)) return { drawing: d, part: 'body' };
    }
    return null;
  }

  private onLiveCandle(c: Candle): void {
    const last = this.candles.at(-1);
    if (last && c.time < last.time) return;
    if (last && c.time === last.time) this.candles[this.candles.length - 1] = c;
    else {
      this.candles.push(c);
      this.times.push(c.time);
    }
    this.candleSeries.update(this.toCandle(c));
    // Nguồn đơn lẻ / tổng: nến đang chạy chưa có volume của nguồn đó → để trống.
    const single = this.volAgg && this.volSource !== 'futures' && this.volSource !== 'stacked';
    this.volumeSeries.update(single && !this.volAgg!.has(c.time) ? ({ time: c.time as UTCTimestamp } as HistogramData) : this.toVolume(c));
    if (!this.crosshairActive) this.emitLegend(c);
    this.emitTicker();
    if (!last || c.time !== last.time) this.listeners.onDataChange?.(this.candles);
  }

  private async loadMore(): Promise<void> {
    if (this.loadingMore || this.noMoreHistory || !this.candles.length) return;
    this.loadingMore = true;
    const token = this.loadToken;
    try {
      const first = this.candles[0]!;
      const res = await fetchKlines(this.symbol, this.tf, PAGE_BARS, first.time - 1);
      if (token !== this.loadToken) return;
      const older = res.candles.filter(c => c.time < first.time);
      if (!older.length) {
        this.noMoreHistory = true;
        return;
      }
      const range = this.chart.timeScale().getVisibleLogicalRange();
      this.candles = [...older, ...this.candles];
      this.setAllData();
      if (range) {
        this.chart.timeScale().setVisibleLogicalRange({ from: range.from + older.length, to: range.to + older.length });
      }
    } catch (err) {
      this.listeners.onError?.((err as Error).message);
    } finally {
      this.loadingMore = false;
    }
  }

  /** Số lẻ cố định theo instrument (vàng/forex: 2), null = tự tính theo độ lớn giá. */
  private fixedPrecision: number | null = null;
  /** Số lẻ đang hiển thị trên trục giá. */
  private precision = 2;

  private applyPriceFormat(): void {
    const precision = pricePrecision(this.candles.at(-1)?.close ?? 0, this.fixedPrecision);
    this.precision = precision;
    this.candleSeries.applyOptions({ priceFormat: { type: 'price', precision, minMove: 10 ** -precision } });
  }

  /**
   * Giá tại toạ độ (px, tính từ góc trái-trên container) cho menu chuột phải:
   * giá ở Y con trỏ + giá đóng của nến dưới con trỏ (nếu có). Ngoài vùng giá (trục thời gian) → null.
   */
  priceAt(x: number, y: number): { price: string; close: string | null } | null {
    if (!this.candles.length) return null;
    const pane = this.chart.paneSize(0);
    if (y < 0 || y > pane.height) return null;
    const price = this.candleSeries.coordinateToPrice(y);
    if (price === null) return null;
    let close: string | null = null;
    if (x >= 0 && x <= pane.width) {
      const time = this.chart.timeScale().coordinateToTime(x);
      const idx = time === null ? -1 : this.indexAtOrBefore(time as number);
      const candle = idx >= 0 ? this.candles[idx] : undefined;
      if (candle && candle.time === time) close = formatPriceForCopy(candle.close, this.precision);
    }
    return { price: formatPriceForCopy(price, this.precision), close };
  }

  /** Đưa trục giá và volume về chế độ tự động co giãn (auto scale). */
  resetPriceScale(): void {
    this.candleSeries.priceScale().applyOptions({ autoScale: true });
    this.chart.priceScale('volume').applyOptions({ autoScale: true });
  }

  private setAllData(): void {
    this.times = this.candles.map(c => c.time);
    this.applyPriceFormat();
    this.candleSeries.setData(this.candles.map(c => this.toCandle(c)));
    this.refreshVolume();
    this.listeners.onDataChange?.(this.candles);
  }

  private crosshairActive = false;

  private handleCrosshair = (param: MouseEventParams): void => {
    if (!param.time || !param.point) {
      this.crosshairActive = false;
      this.emitLegend(this.candles.at(-1) ?? null);
      return;
    }
    this.crosshairActive = true;
    const idx = this.indexAtOrBefore(param.time as number);
    this.emitLegend(this.candles[idx] ?? null, idx);
  };

  private emitLegend(candle: Candle | null, idx = this.candles.length - 1): void {
    const prev = idx > 0 ? this.candles[idx - 1] : undefined;
    const change = candle && prev ? ((candle.close - prev.close) / prev.close) * 100 : null;
    const volAgg = candle ? this.volAgg?.get(candle.time) : undefined;
    this.listeners.onLegend?.({ candle, change, ...(volAgg ? { volAgg } : {}) });
  }

  private toCandle(c: Candle): CandlestickData {
    return { time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close };
  }

  private toVolume(c: Candle): HistogramData {
    const t = THEMES[this.theme];
    // Bật volume gộp: nến đã đóng dùng tổng perp 3 sàn; nến đang chạy giữ volume Binance Futures.
    const agg = this.volAgg?.get(c.time);
    const up = c.close >= c.open;
    if (agg) return { time: c.time as UTCTimestamp, value: agg.perp, color: up ? t.upVolumeSolid : t.downVolumeSolid };
    return { time: c.time as UTCTimestamp, value: c.volume, color: up ? t.upVolume : t.downVolume };
  }
}
