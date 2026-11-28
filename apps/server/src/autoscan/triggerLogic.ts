import { tfSeconds, type AutoPlan, type AutoTrigger, type Candle, type Timeframe } from '@wca/shared';

// Logic thuần của auto scan: lịch quét, xét trigger trên nến đã đóng, quota LTF.

/** `HH:MM` (UTC) → phút trong ngày; sai cú pháp → null. */
export function parseTimeUtc(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/** Lần quét kế tiếp (ms) sau `nowMs`, lúc `minuteOfDay` UTC. */
export function nextScanAt(nowMs: number, minuteOfDay: number): number {
  const day = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const today = day + minuteOfDay * 60_000;
  return today > nowMs ? today : today + 86_400_000;
}

/** Ngày UTC `YYYY-MM-DD`. */
export function scanDateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Có cần chạy bù khi khởi động không: đã qua giờ quét hôm nay, chưa tới `catchUpUntilMin` (mặc định 12:00 UTC), lane chưa có kế hoạch hôm nay.
 */
export function needsCatchUp(nowMs: number, minuteOfDay: number, hasPlanToday: boolean, catchUpUntilMin = 12 * 60): boolean {
  if (hasPlanToday) return false;
  const minuteNow = Math.floor((nowMs % 86_400_000) / 60_000);
  return minuteNow >= minuteOfDay && minuteNow < catchUpUntilMin;
}

/** Khung nến dùng để xét trigger: ZONE_TOUCH → 1m, CLOSE_* → closeTf (mặc định 1h). */
export function triggerTf(t: Pick<AutoTrigger, 'kind' | 'closeTf'>): Timeframe {
  return t.kind === 'ZONE_TOUCH' ? '1m' : ((t.closeTf ?? '1h') as Timeframe);
}

export interface TriggerHit {
  /** open time nến kích hoạt. */
  time: number;
  price: number;
}

/**
 * Xét một trigger trên nến ĐÃ ĐÓNG của khung `triggerTf(t)` (tăng dần theo time).
 * Chỉ tính nến có thời điểm đóng > `activeAt` và time > `checkedUntil`.
 * Trả nến kích hoạt đầu tiên (nếu có) + `checkedUntil` mới (time nến cuối đã xét).
 */
export function evalTrigger(
  t: Pick<AutoTrigger, 'kind' | 'low' | 'high' | 'closeTf' | 'checkedUntil'>,
  candles: readonly Candle[],
  activeAt: number,
): { hit: TriggerHit | null; checkedUntil: number | undefined } {
  const step = tfSeconds(triggerTf(t));
  let checkedUntil = t.checkedUntil;
  for (const c of candles) {
    if (c.time + step <= activeAt) continue;
    if (checkedUntil !== undefined && c.time <= checkedUntil) continue;
    checkedUntil = c.time;
    if (t.kind === 'ZONE_TOUCH') {
      if (c.low <= t.high && c.high >= t.low) return { hit: { time: c.time, price: Math.min(t.high, Math.max(t.low, c.open)) }, checkedUntil };
    } else if (t.kind === 'CLOSE_ABOVE' ? c.close > t.low : c.close < t.low) {
      return { hit: { time: c.time, price: c.close }, checkedUntil };
    }
  }
  return { hit: null, checkedUntil };
}

export interface QuotaOptions {
  maxLtfPerDay: number;
  cooldownMin: number;
}

/** Được chạy LTF cho kế hoạch này không (quota ngày + cooldown). */
export function ltfQuota(
  plan: Pick<AutoPlan, 'ltfRuns' | 'lastLtfAt'>,
  nowSec: number,
  opts: QuotaOptions,
): { ok: true } | { ok: false; reason: string } {
  if (plan.ltfRuns >= opts.maxLtfPerDay) return { ok: false, reason: `hết quota ${opts.maxLtfPerDay} lần phân tích khung nhỏ/ngày` };
  if (plan.lastLtfAt !== undefined && nowSec - plan.lastLtfAt < opts.cooldownMin * 60) {
    const left = Math.ceil((opts.cooldownMin * 60 - (nowSec - plan.lastLtfAt)) / 60);
    return { ok: false, reason: `đang cooldown (còn ${left} phút)` };
  }
  return { ok: true };
}
