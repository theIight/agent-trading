// Danh sách coin theo dõi order flow, chọn được trên UI (bảng ⚙).

/**
 * `off`: không thu · `calibrating`: đang đo ngưỡng · `connecting`: đang nối / đồng bộ sổ lệnh ·
 * `running`: đang thu · `error`: đo ngưỡng lỗi, chưa thu (bật lại để thử lại).
 */
export type OrderflowSymbolState = 'off' | 'calibrating' | 'connecting' | 'running' | 'error';

export interface OrderflowSymbolInfo {
  /** Symbol trên chart. */
  symbol: string;
  enabled: boolean;
  state: OrderflowSymbolState;
  source: { market: 'spot' | 'futures'; symbol: string };
  /** Khoảng dữ liệu sổ lệnh đang có (phút). */
  historyMin: number;
  error?: string;
  /** Bật heatmap sổ lệnh. */
  heatmap: boolean;
  /** Số phiên "Canh & phân tích lại" đang chờ có dùng order flow của coin. */
  watches: number;
}

/** Thay đổi một coin: cần ít nhất một trường; heatmap chỉ đổi được khi coin đang bật. */
export interface OrderflowSymbolPatch {
  enabled?: boolean;
  heatmap?: boolean;
}

export interface OrderflowSymbolsResponse {
  /** Số coin bật tối đa. */
  max: number;
  /** Thời gian giữ mẫu sổ lệnh (giờ). */
  retainH: number;
  symbols: OrderflowSymbolInfo[];
}
