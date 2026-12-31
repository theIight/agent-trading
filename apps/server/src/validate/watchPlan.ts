import type { ReconsiderTrigger, WatchInvalidation, WatchPlan, WatchTrigger } from '@wca/shared';

// Kiểm tra kế hoạch theo dõi của htf-scan: không tin toạ độ agent, lọc mức quá xa / sai phía / vùng quá rộng.

export interface WatchPlanContext {
  /** Giá tham chiếu = close nến 1m đã đóng gần nhất. */
  refPrice: number;
  /** Mọi mức phải cách giá tham chiếu ≤ bấy nhiêu % (mặc định 12). */
  maxDistPct?: number;
  /** Độ rộng vùng ZONE_TOUCH tối đa, % giá (mặc định 3). */
  maxZoneWidthPct?: number;
}

export const DEFAULT_WATCH_MAX_DIST_PCT = 12;
export const DEFAULT_WATCH_MAX_ZONE_PCT = 3;
const MIN_WATCH_REASON_CHARS = 20;

const fmt = (x: number) => (Math.abs(x) >= 100 ? Math.round(x * 100) / 100 : Number(x.toPrecision(6)));

/** Khoảng cách % từ giá tới vùng [low, high] (0 nếu giá nằm trong vùng). */
function distPct(low: number, high: number, ref: number): number {
  if (ref >= low && ref <= high) return 0;
  const edge = ref < low ? low : high;
  return (Math.abs(edge - ref) / ref) * 100;
}

/** Hướng chung của các trigger (null khi trộn cả LONG và SHORT hoặc không có trigger). */
export function planSide(triggers: readonly WatchTrigger[]): 'LONG' | 'SHORT' | null {
  const sides = new Set(triggers.map(t => t.side));
  return sides.size === 1 ? [...sides][0]! : null;
}

type RawTrigger = Omit<WatchTrigger, 'closeTf'> & { closeTf?: string };

export interface TriggerLimits {
  ref: number;
  maxDist: number;
  maxZone: number;
  /** Bỏ vùng đang chứa giá (mặc định giữ + cảnh báo). */
  dropActive?: boolean;
}

/** Chuẩn hoá + lọc trigger (auto scan và điều kiện phân tích lại): đảo low/high, bỏ mức sai phía / quá xa / vùng quá rộng. */
export function normalizeTriggers<T extends RawTrigger>(
  raws: readonly T[],
  path: string,
  { ref, maxDist, maxZone, dropActive }: TriggerLimits,
): { triggers: T[]; warnings: string[] } {
  const warnings: string[] = [];
  const triggers: T[] = [];
  raws.forEach((raw, i) => {
    const label = `${path}.${i} (${raw.kind} ${fmt(raw.low)}${raw.high !== raw.low ? `–${fmt(raw.high)}` : ''})`;
    let { low, high } = raw;
    if (low > high) {
      [low, high] = [high, low];
      warnings.push(`${label}: đảo low/high`);
    }
    const t: T = { ...raw, low, high };
    if (t.kind === 'ZONE_TOUCH') {
      delete t.closeTf;
      if (((high - low) / ref) * 100 > maxZone) {
        warnings.push(`Bỏ ${label}: vùng rộng hơn ${maxZone}% giá`);
        return;
      }
    } else {
      if (high !== low) {
        warnings.push(`${label}: ${t.kind} chỉ dùng một mức → lấy ${t.kind === 'CLOSE_ABOVE' ? fmt(high) : fmt(low)}`);
        const level = t.kind === 'CLOSE_ABOVE' ? high : low;
        t.low = level;
        t.high = level;
      }
      t.closeTf ??= '1h';
      if (t.kind === 'CLOSE_ABOVE' ? t.low <= ref : t.low >= ref) {
        warnings.push(`Bỏ ${label}: mức phải nằm ${t.kind === 'CLOSE_ABOVE' ? 'trên' : 'dưới'} giá hiện tại ${fmt(ref)}`);
        return;
      }
    }
    const d = distPct(t.low, t.high, ref);
    if (d > maxDist) {
      warnings.push(`Bỏ ${label}: cách giá hiện tại ${d.toFixed(1)}% (> ${maxDist}%)`);
      return;
    }
    if (t.kind === 'ZONE_TOUCH' && d === 0 && dropActive) {
      warnings.push(`Bỏ ${label}: vùng đang chứa giá ${fmt(ref)} → khớp ngay, không có gì để chờ`);
      return;
    }
    if (t.kind === 'ZONE_TOUCH' && d === 0) warnings.push(`${label}: vùng đang chứa giá ${fmt(ref)} → sẽ kích hoạt ở nến 1m kế tiếp`);
    triggers.push(t);
  });
  return { triggers, warnings };
}

/** Giới hạn mức trong `tradePlan.reconsiderTriggers`: rộng hơn auto scan vì dùng cho cả coin biến động mạnh. */
export const RECONSIDER_MAX_DIST_PCT = 30;
export const RECONSIDER_MAX_ZONE_PCT = 8;

export function validateReconsiderTriggers(raws: readonly ReconsiderTrigger[], refPrice: number): { triggers: ReconsiderTrigger[]; warnings: string[] } {
  return normalizeTriggers(raws, 'tradePlan.reconsiderTriggers', {
    ref: refPrice,
    maxDist: RECONSIDER_MAX_DIST_PCT,
    maxZone: RECONSIDER_MAX_ZONE_PCT,
    dropActive: true,
  });
}

export function validateWatchPlan(
  plan: WatchPlan,
  ctx: WatchPlanContext,
): { ok: true; plan: WatchPlan; warnings: string[] } | { ok: false; errors: string[] } {
  const reason = plan.reason.trim();
  if (reason.length < MIN_WATCH_REASON_CHARS) {
    return { ok: false, errors: [`watchPlan.reason: quá ngắn (${reason.length} ký tự, cần ≥ ${MIN_WATCH_REASON_CHARS}) — nêu lý do Wyckoff cụ thể`] };
  }
  const ref = ctx.refPrice;
  const maxDist = ctx.maxDistPct ?? DEFAULT_WATCH_MAX_DIST_PCT;
  const maxZone = ctx.maxZoneWidthPct ?? DEFAULT_WATCH_MAX_ZONE_PCT;
  const warnings: string[] = [];
  let decision = plan.decision;

  const { triggers, warnings: triggerWarnings } = normalizeTriggers(plan.triggers, 'watchPlan.triggers', { ref, maxDist, maxZone });
  warnings.push(...triggerWarnings);

  if (decision === 'NO_TRADE' && triggers.length) {
    warnings.push(`watchPlan: NO_TRADE không dùng triggers → bỏ ${triggers.length} trigger`);
    triggers.length = 0;
  }
  if (decision === 'WATCH' && !triggers.length) {
    warnings.push('watchPlan: WATCH nhưng không còn trigger hợp lệ → hạ xuống NO_TRADE');
    decision = 'NO_TRADE';
  }

  const side = planSide(triggers);
  const invalidations: WatchInvalidation[] = [];
  plan.invalidations.forEach((inv, i) => {
    const label = `watchPlan.invalidations.${i} (${inv.kind} ${fmt(inv.price)} ${inv.closeTf})`;
    if (inv.kind === 'CLOSE_ABOVE' ? inv.price <= ref : inv.price >= ref) {
      warnings.push(`Bỏ ${label}: mức phải nằm ${inv.kind === 'CLOSE_ABOVE' ? 'trên' : 'dưới'} giá hiện tại ${fmt(ref)}`);
      return;
    }
    const d = distPct(inv.price, inv.price, ref);
    if (d > maxDist) {
      warnings.push(`Bỏ ${label}: cách giá hiện tại ${d.toFixed(1)}% (> ${maxDist}%)`);
      return;
    }
    if ((side === 'LONG' && inv.kind === 'CLOSE_ABOVE') || (side === 'SHORT' && inv.kind === 'CLOSE_BELOW')) {
      warnings.push(`Bỏ ${label}: ngược hướng kế hoạch ${side} (${side === 'LONG' ? 'LONG huỷ khi đóng dưới' : 'SHORT huỷ khi đóng trên'})`);
      return;
    }
    invalidations.push(inv);
  });

  return { ok: true, plan: { decision, reason, triggers, invalidations }, warnings };
}
