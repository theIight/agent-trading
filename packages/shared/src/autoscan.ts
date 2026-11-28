// Auto scan: quét khung lớn theo lịch → kế hoạch theo dõi → phân tích khung nhỏ khi điều kiện kích hoạt. Contract server ↔ API.

import type { WatchDecision, WatchTriggerKind } from './analysis.ts';

export const AUTO_PLAN_STATUSES = ['PENDING', 'ACTIVE', 'SUPERSEDED', 'INVALIDATED', 'FAILED'] as const;
export type AutoPlanStatus = (typeof AUTO_PLAN_STATUSES)[number];

export const AUTO_TRIGGER_STATUSES = ['ARMED', 'FIRED', 'EXPIRED', 'CANCELED'] as const;
export type AutoTriggerStatus = (typeof AUTO_TRIGGER_STATUSES)[number];

export type AutoTriggerRole = 'TRIGGER' | 'INVALIDATION';

export interface AutoTrigger {
  id: number;
  planId: number;
  role: AutoTriggerRole;
  kind: WatchTriggerKind;
  low: number;
  high: number;
  /** Khung nến đóng để xét (CLOSE_*); ZONE_TOUCH xét nến 1m. */
  closeTf?: string;
  side?: 'LONG' | 'SHORT';
  note?: string;
  status: AutoTriggerStatus;
  statusAt: number;
  /** `time` của nến cuối đã kiểm (unix giây) theo khung xét. */
  checkedUntil?: number;
  firedPrice?: number;
  ltfAnalysisId?: string;
  /** Kích hoạt nhưng không chạy LTF (cooldown / hết quota). */
  skipReason?: string;
}

export interface AutoPlan {
  id: number;
  laneId: string;
  symbol: string;
  /** Ngày quét YYYY-MM-DD (UTC). */
  scanDate: string;
  htfAnalysisId: string;
  /** Sau khi HTF DONE. */
  decision?: WatchDecision;
  reason?: string;
  status: AutoPlanStatus;
  statusAt: number;
  /** unix giây. */
  createdAt: number;
  /** Bắt đầu theo dõi (unix giây) = lúc HTF DONE. */
  activeAt?: number;
  ltfRuns: number;
  htfReruns: number;
  /** Lần chạy LTF gần nhất (unix giây). */
  lastLtfAt?: number;
  note?: string;
  triggers: AutoTrigger[];
}

export interface AutoLaneStats {
  laneId: string;
  runner: string;
  model?: string;
  plans: number;
  failedPlans: number;
  decisions: Record<WatchDecision, number>;
  triggersFired: number;
  triggersSkipped: number;
  invalidations: number;
  ltfRuns: number;
  ltfFailed: number;
  setups: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  totalR: number;
  avgR: number | null;
  avgDurationSec: number | null;
  /** Tổng chi phí runner báo (USD); runner không báo → 0. */
  totalCostUsd: number;
  /** Số phân tích auto bị chặn vì hết hạn mức / rate limit. */
  rateLimited: number;
  /** Lane đang tạm dừng tới (ms), nếu có. */
  pausedUntil?: number;
}

export interface AutoscanStats {
  days: number;
  lanes: AutoLaneStats[];
}
