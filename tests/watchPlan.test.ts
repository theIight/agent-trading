import { describe, expect, it } from 'vitest';
import { analysisSubmissionSchema, watchPlanSchema, type WatchPlan } from '@wca/shared';
import { planSide, validateWatchPlan } from '../apps/server/src/validate/watchPlan.ts';

const REASON = 'Giá đang trong Phase B của range 1D, chờ test biên dưới với volume thấp.';
const plan = (over: Partial<WatchPlan> = {}): WatchPlan => watchPlanSchema.parse({ decision: 'WATCH', reason: REASON, triggers: [], invalidations: [], ...over });
const zone = (low: number, high: number, side: 'LONG' | 'SHORT' = 'LONG') => ({ kind: 'ZONE_TOUCH' as const, low, high, side, note: '' });

describe('watchPlanSchema', () => {
  it('nhận kế hoạch hợp lệ, closeTf tuỳ chọn, giới hạn số trigger', () => {
    expect(watchPlanSchema.safeParse({ decision: 'WATCH', reason: REASON, triggers: [zone(95, 96)] }).success).toBe(true);
    expect(watchPlanSchema.safeParse({ decision: 'MAYBE', reason: REASON }).success).toBe(false);
    expect(watchPlanSchema.safeParse({ decision: 'WATCH', reason: REASON, triggers: Array(5).fill(zone(95, 96)) }).success).toBe(false);
    expect(
      watchPlanSchema.safeParse({ decision: 'NO_TRADE', reason: REASON, invalidations: [{ kind: 'CLOSE_BELOW', price: 90, closeTf: '15m' }] }).success,
    ).toBe(false);
  });

  it('watchPlan là trường tuỳ chọn của bản nộp', () => {
    const shape = analysisSubmissionSchema.shape.watchPlan;
    expect(shape.safeParse(undefined).success).toBe(true);
  });
});

describe('validateWatchPlan', () => {
  const ctx = { refPrice: 100 };

  it('giữ trigger hợp lệ; đảo low/high; ZONE_TOUCH bỏ closeTf; CLOSE_* mặc định 1h', () => {
    const r = validateWatchPlan(
      plan({
        triggers: [
          { ...zone(97, 95), closeTf: '4h' },
          { kind: 'CLOSE_ABOVE', low: 104, high: 104, side: 'LONG', note: '' },
        ],
      }),
      ctx,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.triggers[0]).toMatchObject({ low: 95, high: 97 });
    expect(r.plan.triggers[0]!.closeTf).toBeUndefined();
    expect(r.plan.triggers[1]!.closeTf).toBe('1h');
    expect(r.warnings.some(w => w.includes('đảo low/high'))).toBe(true);
  });

  it('bỏ trigger quá xa, vùng quá rộng, CLOSE_* sai phía; CLOSE_* hai mức → lấy một mức', () => {
    const r = validateWatchPlan(
      plan({
        triggers: [
          zone(80, 81), // 19% → xa
          zone(90, 95), // rộng 5%
          { kind: 'CLOSE_ABOVE', low: 98, high: 98, side: 'LONG', note: '' }, // dưới giá
          { kind: 'CLOSE_BELOW', low: 93, high: 94, side: 'SHORT', note: '' }, // → 93
        ],
      }),
      ctx,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.triggers).toHaveLength(1);
    expect(r.plan.triggers[0]).toMatchObject({ kind: 'CLOSE_BELOW', low: 93, high: 93 });
    expect(r.warnings.filter(w => w.startsWith('Bỏ'))).toHaveLength(3);
  });

  it('maxDistPct cấu hình được', () => {
    const r = validateWatchPlan(plan({ triggers: [zone(94, 95)] }), { refPrice: 100, maxDistPct: 3 });
    expect(r.ok && r.plan.decision).toBe('NO_TRADE');
  });

  it('vùng chứa giá hiện tại → giữ và cảnh báo sẽ kích hoạt ngay', () => {
    const r = validateWatchPlan(plan({ triggers: [zone(99, 101)] }), ctx);
    expect(r.ok && r.plan.triggers).toHaveLength(1);
    expect(r.ok && r.warnings.some(w => w.includes('kích hoạt ở nến 1m kế tiếp'))).toBe(true);
  });

  it('WATCH không còn trigger → NO_TRADE; NO_TRADE có trigger → bỏ trigger; ANALYZE_NOW giữ trigger', () => {
    const a = validateWatchPlan(plan({ triggers: [zone(50, 51)] }), ctx);
    expect(a.ok && a.plan.decision).toBe('NO_TRADE');
    const b = validateWatchPlan(plan({ decision: 'NO_TRADE', triggers: [zone(95, 96)] }), ctx);
    expect(b.ok && b.plan.triggers).toEqual([]);
    const c = validateWatchPlan(plan({ decision: 'ANALYZE_NOW', triggers: [zone(95, 96)] }), ctx);
    expect(c.ok && c.plan.triggers).toHaveLength(1);
  });

  it('invalidation: sai phía giá, quá xa, ngược hướng kế hoạch → bỏ', () => {
    const r = validateWatchPlan(
      plan({
        triggers: [zone(95, 96)],
        invalidations: [
          { kind: 'CLOSE_BELOW', price: 92, closeTf: '4h', note: '' }, // giữ
          { kind: 'CLOSE_ABOVE', price: 105, closeTf: '4h', note: '' }, // ngược hướng LONG
        ],
      }),
      ctx,
    );
    expect(r.ok && r.plan.invalidations.map(i => i.price)).toEqual([92]);
    const r2 = validateWatchPlan(
      plan({ triggers: [zone(95, 96)], invalidations: [{ kind: 'CLOSE_BELOW', price: 101, closeTf: '1h', note: '' }, { kind: 'CLOSE_BELOW', price: 70, closeTf: '1d', note: '' }] }),
      ctx,
    );
    expect(r2.ok && r2.plan.invalidations).toEqual([]);
  });

  it('kế hoạch trộn LONG + SHORT → không ép hướng invalidation', () => {
    const triggers = [zone(95, 96, 'LONG'), zone(104, 105, 'SHORT')];
    expect(planSide(triggers)).toBeNull();
    const r = validateWatchPlan(plan({ triggers, invalidations: [{ kind: 'CLOSE_ABOVE', price: 108, closeTf: '4h', note: '' }] }), ctx);
    expect(r.ok && r.plan.invalidations).toHaveLength(1);
  });

  it('reason quá ngắn → lỗi trả cho agent', () => {
    const r = validateWatchPlan(plan({ reason: 'ngắn' }), ctx);
    expect(r.ok).toBe(false);
  });
});
