import type { AnalysisRecord, PriceAlert, ChartAlert, ChartAlertPatch, BookHeatmap, BookmapUiConfig, InstrumentInfo, KlinesResponse, LiveLiquidations, VolumeAggResponse, OrderflowLevel, ProgressEvent, RunnerId, RunnerInfo, Timeframe, WallSegment, SetupHistoryRecord, SetupPerformanceSummary, RefinedTrade, RefinedPerformanceSummary, ReanalysisWatch, OrderflowSymbolPatch, OrderflowSymbolsResponse } from '@wca/shared';

export interface ServerConfig {
  defaultSymbol: string;
  defaultTf: Timeframe;
  supportedTfs: Timeframe[];
  defaultContextTfs: Timeframe[];
  agentMaxTfs: number;
  bookmap?: BookmapUiConfig;
  orderflow?: { binanceSymbols: string[]; heatmapSymbols?: string[] };
  liquidation?: { symbols: string[] };
  volumeAgg?: { symbols: string[] };
}

/** Volume gộp nhiều sàn (nến đã đóng) + đột biến. */
export function fetchVolumeAgg(symbol: string, tf: Timeframe, limit: number): Promise<VolumeAggResponse> {
  return request(`/api/volume-agg/${encodeURIComponent(symbol)}?${new URLSearchParams({ tf, limit: String(limit) })}`);
}

/** Thanh lý cho chart: bong bóng theo nến khung `tf` + heatmap ước tính. */
export function fetchLiquidations(symbol: string, tf: Timeframe, heatmapAsOf?: number): Promise<LiveLiquidations> {
  const params = new URLSearchParams({ tf });
  if (heatmapAsOf) params.set('heatmapAsOf', String(heatmapAsOf));
  return request(`/api/liquidations/${encodeURIComponent(symbol)}?${params}`);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export function fetchConfig(): Promise<ServerConfig> {
  return request('/api/config');
}

export function fetchKlines(symbol: string, tf: Timeframe, limit = 500, endTime?: number, closedOnly = false): Promise<KlinesResponse> {
  const params = new URLSearchParams({ symbol, tf, limit: String(limit) });
  if (endTime) params.set('endTime', String(endTime));
  if (closedOnly) params.set('closedOnly', 'true');
  return request(`/api/klines?${params}`);
}

export function fetchInstrument(symbol: string): Promise<InstrumentInfo> {
  return request(`/api/instruments/${encodeURIComponent(symbol)}`);
}

export function fetchRunners(): Promise<{ defaultRunner: RunnerId; runners: RunnerInfo[] }> {
  return request('/api/runners');
}

export function startAnalysis(body: {
  symbol: string;
  primaryTf: Timeframe;
  contextTfs: Timeframe[];
  screenshot?: string;
  runner?: RunnerId;
  model?: string;
  bookmap?: { offset?: number };
  orderflow?: boolean;
}): Promise<AnalysisRecord> {
  return request('/api/analyses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

export interface BookmapImageStatus {
  role: 'htf' | 'ltf';
  available: boolean;
  mtime?: number;
  size?: number;
  error?: string;
}

/** Trạng thái file ảnh Bookmap (đường dẫn cấu hình ở server). */
export function fetchBookmapStatus(symbol: string): Promise<{ now: number; images: BookmapImageStatus[] }> {
  return request(`/api/bookmap/${encodeURIComponent(symbol)}`);
}

export interface OrderflowStatus {
  now: number;
  symbol: string;
  sourceSymbol?: string;
  market?: 'spot' | 'futures';
  coverLow?: number;
  coverHigh?: number;
  connected: boolean;
  synced: boolean;
  since: number | null;
  lastSampleAt: number | null;
  historyMin: number;
  spotPrice: number | null;
  /** Số mức đang giữ ngoài vùng phủ snapshot (đã nhận diff). */
  farLevels?: number;
  lastResyncReason?: string | null;
  error?: string;
}

/** Trạng thái collector order flow Binance của symbol. */
export function fetchOrderflowStatus(symbol: string): Promise<OrderflowStatus> {
  return request(`/api/orderflow/${encodeURIComponent(symbol)}`);
}

/** Coin theo dõi order flow (chọn trong bảng ⚙). */
export function fetchOrderflowSymbols(): Promise<OrderflowSymbolsResponse> {
  return request('/api/orderflow-symbols');
}

export function fetchOrderflowAvailable(): Promise<{ symbols: string[] }> {
  return request('/api/orderflow-symbols/available');
}

export function patchOrderflowSymbol(symbol: string, patch: OrderflowSymbolPatch): Promise<OrderflowSymbolsResponse> {
  return request(`/api/orderflow-symbols/${encodeURIComponent(symbol)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export interface LiveOrderflow {
  source: 'binance';
  symbol: string;
  asOf: number;
  historyMin: number;
  connected: boolean;
  /** Basis spot − chart đã dùng (trung vị 60 phút). */
  offset: number;
  notes: string[];
  levels: OrderflowLevel[];
  /** Lịch sử tường 24h (giá đã quy đổi). */
  wallSegments?: WallSegment[];
}

/** Order flow hiện tại của symbol (vẽ sẵn trên chart). */
export function fetchBookHeatmap(symbol: string, tf: Timeframe, after?: number): Promise<BookHeatmap> {
  const params = new URLSearchParams({ tf });
  if (after !== undefined) params.set('after', String(after));
  return request(`/api/orderflow/${encodeURIComponent(symbol)}/heatmap?${params}`);
}

export function fetchLiveOrderflow(symbol: string): Promise<LiveOrderflow> {
  return request(`/api/orderflow/${encodeURIComponent(symbol)}/levels`);
}

export function cancelAnalysis(id: string): Promise<{ ok: boolean }> {
  return request(`/api/analyses/${id}/cancel`, { method: 'POST' });
}

export function fetchAnalysis(id: string): Promise<AnalysisRecord> {
  return request(`/api/analyses/${id}`);
}

/** Alert chạm entry của từng setup (rỗng khi không canh). */
export function fetchAlerts(id: string): Promise<PriceAlert[]> {
  return request(`/api/analyses/${encodeURIComponent(id)}/alerts`);
}

/** Phiên "Canh & phân tích lại" mới nhất của phân tích (null = chưa bật lần nào). */
export async function fetchReanalysisWatch(id: string): Promise<ReanalysisWatch | null> {
  return (await request<{ watch: ReanalysisWatch | null }>(`/api/analyses/${encodeURIComponent(id)}/watch`)).watch;
}

const watchUrl = (id: string) => `/api/analyses/${encodeURIComponent(id)}/watch`;

/** Bật canh, hoặc đổi "tự canh tiếp" của phiên đang có. */
export async function armReanalysisWatch(id: string, autoContinue: boolean): Promise<ReanalysisWatch> {
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autoContinue }) };
  return (await request<{ watch: ReanalysisWatch }>(watchUrl(id), init)).watch;
}

export async function cancelReanalysisWatch(id: string): Promise<ReanalysisWatch> {
  return (await request<{ watch: ReanalysisWatch }>(watchUrl(id), { method: 'DELETE' })).watch;
}

export function fetchHistory(symbol?: string): Promise<AnalysisRecord[]> {
  return request(`/api/analyses${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''}`);
}

/** Đăng ký SSE; trả hàm đóng. EventSource tự kết nối lại khi rớt mạng. */
export function subscribeSse(url: string, onEvent: (e: ProgressEvent) => void): () => void {
  const es = new EventSource(url);
  es.onmessage = msg => {
    try {
      onEvent(JSON.parse(msg.data as string) as ProgressEvent);
    } catch {
      /* bỏ qua dòng lỗi */
    }
  };
  return () => es.close();
}

// ---------- Chart Alerts (thủ công trên chart) ----------

export async function fetchChartAlerts(symbol?: string): Promise<ChartAlert[]> {
  const res = await request<{ alerts: ChartAlert[] }>(`/api/chart-alerts${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''}`);
  return res.alerts;
}

export async function createChartAlert(data: {
  symbol: string;
  price: number;
  type: 'once' | 'every';
  color: string;
  opacity: number;
  note?: string;
}): Promise<ChartAlert> {
  const res = await request<{ alert: ChartAlert }>('/api/chart-alerts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return res.alert;
}

export async function updateChartAlert(id: string, patch: ChartAlertPatch): Promise<ChartAlert> {
  const res = await request<{ alert: ChartAlert }>(`/api/chart-alerts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return res.alert;
}

export function updateChartAlertPrice(id: string, price: number): Promise<ChartAlert> {
  return updateChartAlert(id, { price });
}

export async function deleteChartAlert(id: string): Promise<void> {
  await request<{ ok: boolean }>(`/api/chart-alerts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// ---------- Setup History & Performance ----------

export async function fetchSetupHistory(params: { symbol?: string; status?: string; limit?: number } = {}): Promise<SetupHistoryRecord[]> {
  const q = new URLSearchParams();
  if (params.symbol) q.set('symbol', params.symbol);
  if (params.status) q.set('status', params.status);
  if (params.limit) q.set('limit', String(params.limit));
  const qs = q.toString();
  const res = await request<{ history: SetupHistoryRecord[] }>(`/api/setups/history${qs ? `?${qs}` : ''}`);
  return res.history;
}

export async function fetchSetupPerformance(symbol?: string): Promise<SetupPerformanceSummary> {
  const res = await request<{ summary: SetupPerformanceSummary }>(`/api/setups/performance${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''}`);
  return res.summary;
}

/** Entry tinh chỉnh (shadow): lệnh gần nhất + tóm tắt. */
export async function fetchRefinedTrades(symbol?: string, limit = 100): Promise<{ trades: RefinedTrade[]; summary: RefinedPerformanceSummary }> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (symbol) q.set('symbol', symbol);
  return request<{ trades: RefinedTrade[]; summary: RefinedPerformanceSummary }>(`/api/setups/refined?${q.toString()}`);
}


