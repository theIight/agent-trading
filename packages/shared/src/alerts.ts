// Alert chạm vùng entry của setup (crypto). Contract server ↔ UI; không thuộc contract agent.

export const PRICE_ALERT_STATUSES = [
  'ARMED',
  'TRIGGERED',
  'TP_HIT',
  'SL_HIT',
  'CLOSED',
  'INVALIDATED',
  'EXPIRED',
  'REPLACED',
  'CANCELED',
] as const;
export type PriceAlertStatus = (typeof PRICE_ALERT_STATUSES)[number];

export interface SetupHitTp {
  index: number;
  price: number;
  time: number;
  riskReward: number;
  pnlPct?: number;
}

export interface PriceAlert {
  id: number;
  analysisId: string;
  symbol: string;
  /** Nguồn alert: thiếu = phân tích tay; `auto:<laneId>` = lane auto scan. Phân tích mới chỉ thay alert cùng scope. */
  scope?: string;
  /** Vị trí setup trong `tradePlan.setups` (0 = chính). */
  setupIndex: number;
  direction: 'LONG' | 'SHORT';
  entryType: 'MARKET' | 'LIMIT' | 'STOP';
  /** Khung xác nhận entry của setup. */
  tf: string;
  entryLow: number;
  entryHigh: number;
  stopLoss: number;
  takeProfits: number[];
  /** R:R server tính (đã qua validateSubmission). */
  riskReward?: number;
  /** Hạn hiệu lực (unix giây): `setup.validUntil` hoặc lúc đặt + PRICE_ALERT_MAX_AGE_H. */
  validUntil: number;
  /** Lúc đặt alert (unix giây) = lúc phân tích DONE. */
  armedAt: number;
  /** Giá lúc đặt (thiếu khi không lấy được). Giá lúc đặt đã vượt SL (vd STOP có SL nằm giữa giá và entry) → bỏ luật "chạm SL trước". */
  armPrice?: number;
  /** `time` của nến 1m cuối đã kiểm (unix giây). */
  checkedUntil?: number;
  status: PriceAlertStatus;
  /** Lúc đổi trạng thái gần nhất (unix giây). */
  statusAt: number;
  /** Giá lúc chạm (TRIGGERED) hoặc lúc chạm SL (INVALIDATED). */
  triggerPrice?: number;
  /** Giá khớp entry thực tế. */
  entryPrice?: number;
  /** Thời gian khớp entry (unix giây). */
  entryAt?: number;
  /** Các mốc TP đã chạm sau khi khớp entry. */
  hitTps?: SetupHitTp[];
  /** R:R thực tế đạt được. */
  realizedRr?: number;
  /** Ghi chú: "đang ở trong vùng entry", "đã chạm cả SL trong cùng nến", lý do huỷ… */
  note?: string;
}

export const PRICE_ALERT_STATUS_LABELS: Record<PriceAlertStatus, string> = {
  ARMED: 'đang canh',
  TRIGGERED: 'đã khớp entry',
  TP_HIT: 'đã chạm TP',
  SL_HIT: 'chạm SL',
  CLOSED: 'hoàn thành',
  INVALIDATED: 'chạm SL trước',
  EXPIRED: 'hết hạn',
  REPLACED: 'có phân tích mới',
  CANCELED: 'đã tắt',
};

// ---------- Đánh giá hiệu quả Setup (Trade History & Performance) ----------

export const SETUP_OUTCOMES = ['OPEN', 'TP_FULL', 'TP_PARTIAL', 'SL_HIT'] as const;
export type SetupOutcome = (typeof SETUP_OUTCOMES)[number];

export interface SetupHistoryRecord {
  id: number;
  alertId: number;
  analysisId: string;
  symbol: string;
  setupIndex: number;
  direction: 'LONG' | 'SHORT';
  entryType: 'MARKET' | 'LIMIT' | 'STOP';
  tf: string;
  entryPrice: number;
  entryAt: number;
  stopLoss: number;
  takeProfits: number[];
  hitTps: SetupHitTp[];
  exitPrice?: number;
  exitAt?: number;
  status: SetupOutcome;
  realizedRr?: number;
  pnlPct?: number;
  note?: string;
}

export interface SetupPerformanceSummary {
  totalTrades: number;
  openTrades: number;
  closedTrades: number;
  winTrades: number;
  lossTrades: number;
  winRate: number;
  totalRealizedRr: number;
  avgRealizedRr: number;
}

// ---------- Alert giá thủ công trên biểu đồ (Chart Price Alert) ----------

export const CHART_ALERT_TYPES = ['once', 'every'] as const;
export type ChartAlertType = (typeof CHART_ALERT_TYPES)[number];

export const CHART_ALERT_STATUSES = ['ACTIVE', 'TRIGGERED', 'DISABLED'] as const;
export type ChartAlertStatus = (typeof CHART_ALERT_STATUSES)[number];

export interface ChartAlert {
  id: string;
  symbol: string;
  price: number;
  type: ChartAlertType;
  color: string;
  /** Độ đậm nhạt / độ trong suốt của màu (0.1 - 1.0). */
  opacity: number;
  status: ChartAlertStatus;
  createdAt: number;
  triggeredAt?: number | null;
  note?: string | null;
}

export const CHART_ALERT_NOTE_MAX = 200;

/** Ghi chú do bản cũ tự ghi đè lúc kích hoạt ("chạm giá 58992.27") — không phải ghi chú người dùng. */
const AUTO_NOTE_RE = /^(đã chạm giá$|chạm giá \d|nến chạm \[)/;

/** Ghi chú người dùng của alert (bỏ ghi chú tự sinh của bản cũ); không có → null. */
export function chartAlertUserNote(alert: Pick<ChartAlert, 'note'>): string | null {
  const n = alert.note?.trim();
  return n && !AUTO_NOTE_RE.test(n) ? n : null;
}

/** Mô tả alert khi trỏ chuột vào line / chuột phải. */
export function describeChartAlert(
  alert: Pick<ChartAlert, 'symbol' | 'price' | 'type' | 'note' | 'triggeredAt'>,
  opts: { lastPrice?: number | null; precision?: number } = {},
): { title: string; lines: string[] } {
  const digits = opts.precision;
  const price = alert.price.toLocaleString('en-US', digits === undefined ? { maximumFractionDigits: 8 } : { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const lines = [alert.type === 'once' ? 'Chỉ 1 lần' : 'Mỗi lần'];
  if (opts.lastPrice) {
    const pct = ((alert.price - opts.lastPrice) / opts.lastPrice) * 100;
    lines[0] += ` · cách giá ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
  }
  const note = chartAlertUserNote(alert);
  if (note) lines.push(note);
  if (alert.type === 'every' && alert.triggeredAt) {
    const d = new Date(alert.triggeredAt * 1000);
    const p2 = (n: number) => String(n).padStart(2, '0');
    lines.push(`Báo gần nhất ${p2(d.getHours())}:${p2(d.getMinutes())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}`);
  }
  return { title: `${alert.symbol} giao cắt ${price}`, lines };
}
