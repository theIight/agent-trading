import type { ReconsiderTrigger, WatchTriggerKind } from './analysis.ts';
import { tfSeconds, type Timeframe } from './timeframes.ts';

// Phiên "Canh & phân tích lại": server canh `tradePlan.reconsiderTriggers` của một phân tích đứng ngoài,
// điều kiện đầu tiên khớp → phân tích lại đúng một lần với cùng khung / runner / model / order flow.

/**
 * ARMED = đang canh; FIRED = đã khớp, đang phân tích lại (hoặc chờ hạn mức); DONE = đã có kết quả mới;
 * FAILED = phân tích lại lỗi; EXPIRED / CANCELED / REPLACED = dừng khi chưa khớp.
 */
export const REANALYSIS_WATCH_STATUSES = ['ARMED', 'FIRED', 'DONE', 'FAILED', 'EXPIRED', 'CANCELED', 'REPLACED'] as const;
export type ReanalysisWatchStatus = (typeof REANALYSIS_WATCH_STATUSES)[number];

/** Thời gian: unix giây. */
export interface ReanalysisWatch {
  id: number;
  /** Phân tích gốc (đứng ngoài). */
  analysisId: string;
  symbol: string;
  primaryTf: string;
  /** Các khung sẽ dùng lại, top-down. */
  tfs: string[];
  triggers: ReconsiderTrigger[];
  status: ReanalysisWatchStatus;
  statusAt: number;
  activeAt: number;
  expiresAt: number;
  firedAt?: number;
  /** Chỉ số điều kiện đã khớp trong `triggers`. */
  firedTrigger?: number;
  firedPrice?: number;
  /** Phân tích mới. */
  newAnalysisId?: string;
  /** Tự canh tiếp trên kết quả mới tới khi có setup / hết lượt / hết hạn. */
  autoContinue: boolean;
  /** Lượt phân tích lại thứ mấy trong chuỗi (từ 1). */
  runNo: number;
  /** Đã khớp nhưng chờ tới giờ này mới chạy (hết hạn mức, hoặc giãn cách trong chuỗi — xem `note`). */
  retryAt?: number;
  note?: string;
}

/** Số phiên canh cùng lúc tối đa. */
export const REANALYSIS_MAX_ARMED = 10;

/** Tự canh tiếp: số lần phân tích lại tối đa của một chuỗi. */
export const REANALYSIS_MAX_RUNS = 5;
/** Tự canh tiếp: hai lần phân tích lại cách nhau tối thiểu (giây). */
export const REANALYSIS_MIN_GAP_SEC = 15 * 60;

/** Hạn canh theo khung chính: < 15m → 24 giờ; 15m – < 4h → 3 ngày; ≥ 4h → 7 ngày. */
export function reanalysisTtlSec(primaryTf: Timeframe): number {
  const s = tfSeconds(primaryTf);
  return (s < 900 ? 1 : s < 14_400 ? 3 : 7) * 86_400;
}

const fmt = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: x >= 1000 ? 1 : x >= 1 ? 3 : 6 });

/** Mô tả ngắn một điều kiện canh, vd "chạm vùng 5.65–6 (LONG)", "nến 15m đóng trên 7.82 (LONG)". */
export function describeWatchTrigger(t: { kind: WatchTriggerKind; low: number; high: number; closeTf?: string; side?: 'LONG' | 'SHORT' }): string {
  const where =
    t.kind === 'ZONE_TOUCH'
      ? `chạm vùng ${t.low === t.high ? fmt(t.low) : `${fmt(t.low)}–${fmt(t.high)}`}`
      : `nến ${t.closeTf ?? '1h'} đóng ${t.kind === 'CLOSE_ABOVE' ? 'trên' : 'dưới'} ${fmt(t.low)}`;
  return t.side ? `${where} (${t.side})` : where;
}
