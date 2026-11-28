import type { Candle, ChartAlert } from '@wca/shared';

// Luật alert giá thủ công xét trên nến 1m ĐÃ ĐÓNG. Pure, thời gian: unix giây.

/** Alert kèm trạng thái canh (chỉ server dùng). */
export interface WatchedChartAlert extends ChartAlert {
  /** Lúc đặt / dời mức. */
  armedAt: number;
  /** `time` của nến 1m cuối đã kiểm. */
  checkedUntil: number | null;
}

const MINUTE = 60;
export const floorMinute = (sec: number) => Math.floor(sec / MINUTE) * MINUTE;
const ceilMinute = (sec: number) => Math.ceil(sec / MINUTE) * MINUTE;

/**
 * Nến sớm nhất được xét: mở từ lúc đặt / dời mức (phút dở do giá realtime lo), sau nến đã kiểm,
 * và mở sau phút đã báo gần nhất (phút đó đã báo rồi, nến không báo lại).
 */
export function checkFrom(a: Pick<WatchedChartAlert, 'armedAt' | 'checkedUntil' | 'triggeredAt'>): number {
  return Math.max(
    ceilMinute(a.armedAt),
    a.checkedUntil === null ? 0 : a.checkedUntil + MINUTE,
    a.triggeredAt ? floorMinute(a.triggeredAt) + MINUTE : 0,
  );
}

export interface CandleCheck {
  /** Nến chạm mức: `once` → nến đầu tiên, `every` → nến gần nhất. */
  hit: Candle | null;
  /** Mốc đã kiểm mới; null = không có nến nào để xét. */
  checkedUntil: number | null;
}

/** Xét nến 1m đã đóng (tăng dần theo time); mỗi lượt tối đa một lần chạm. */
export function checkCandles(a: WatchedChartAlert, candles: readonly Candle[]): CandleCheck {
  const from = checkFrom(a);
  let hit: Candle | null = null;
  let checkedUntil: number | null = null;
  for (const c of candles) {
    if (c.time < from) continue;
    checkedUntil = c.time;
    if (c.low <= a.price && a.price <= c.high && (a.type === 'every' || !hit)) hit = c;
  }
  return { hit, checkedUntil };
}

/** Giá realtime chạm / cắt qua mức. Không có giá trước đó → chỉ tính khi đúng bằng mức. */
export function isPriceHit(targetPrice: number, currentPrice: number, prevPrice?: number): boolean {
  if (currentPrice === targetPrice) return true;
  if (prevPrice === undefined) return false;
  return Math.min(prevPrice, currentPrice) <= targetPrice && targetPrice <= Math.max(prevPrice, currentPrice);
}
