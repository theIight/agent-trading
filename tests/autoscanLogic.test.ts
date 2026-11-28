import { describe, expect, it } from 'vitest';
import type { AnalysisResult, Candle } from '@wca/shared';
import { buildFollowupContext, FOLLOWUP_CONTEXT_MAX } from '../apps/server/src/autoscan/context.ts';
import { laneIdOf, parseLanes } from '../apps/server/src/autoscan/lanes.ts';
import { evalTrigger, ltfQuota, needsCatchUp, nextScanAt, parseTimeUtc, scanDateOf, triggerTf } from '../apps/server/src/autoscan/triggerLogic.ts';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 18); // 18/11/2026 00:00 UTC

const bar = (time: number, o: number, h: number, l: number, c: number): Candle => ({ time, open: o, high: h, low: l, close: c, volume: 1 });

describe('lanes', () => {
  it('id lane rút gọn từ runner + model', () => {
    expect(laneIdOf('claude-code')).toBe('claude');
    expect(laneIdOf('agy', 'gemini-4-argon-medium')).toBe('agy-argon-medium');
    expect(laneIdOf('claude-code', 'claude-opus-5-5')).toBe('claude-opus-5-5');
  });

  it('parse AUTOSCAN_LANES: bỏ runner không bật / sai / trùng', () => {
    const { lanes, errors } = parseLanes('claude-code, agy:gemini-4-argon-medium, foo, agy:gemini-4-argon-medium, agy:bad model!', ['claude-code', 'agy']);
    expect(lanes).toEqual([
      { id: 'claude', runner: 'claude-code' },
      { id: 'agy-argon-medium', runner: 'agy', model: 'gemini-4-argon-medium' },
    ]);
    expect(errors).toHaveLength(3);
    expect(parseLanes('agy', ['claude-code']).lanes).toEqual([]);
  });
});

describe('lịch quét', () => {
  it('parseTimeUtc', () => {
    expect(parseTimeUtc('00:02')).toBe(2);
    expect(parseTimeUtc('7:30')).toBe(450);
    expect(parseTimeUtc('24:00')).toBeNull();
    expect(parseTimeUtc('abc')).toBeNull();
  });

  it('nextScanAt qua ranh giới ngày', () => {
    expect(nextScanAt(T0, 2)).toBe(T0 + 2 * 60_000);
    expect(nextScanAt(T0 + 2 * 60_000, 2)).toBe(T0 + DAY + 2 * 60_000);
    expect(nextScanAt(T0 + 23 * 3600_000, 2)).toBe(T0 + DAY + 2 * 60_000);
    expect(scanDateOf(T0 + 5 * 60_000)).toBe('2026-11-18');
  });

  it('chạy bù: sau giờ quét, trước 12:00 UTC, chưa có kế hoạch', () => {
    expect(needsCatchUp(T0 + 60_000, 2, false)).toBe(false); // chưa tới giờ
    expect(needsCatchUp(T0 + 3 * 3600_000, 2, false)).toBe(true);
    expect(needsCatchUp(T0 + 3 * 3600_000, 2, true)).toBe(false);
    expect(needsCatchUp(T0 + 13 * 3600_000, 2, false)).toBe(false);
  });
});

describe('evalTrigger', () => {
  const act = T0 / 1000 + 600; // kế hoạch bắt đầu 00:10

  it('ZONE_TOUCH: nến 1m chạm vùng, giá báo = open kẹp vào vùng; bỏ nến đóng trước khi kích hoạt', () => {
    const t = { kind: 'ZONE_TOUCH' as const, low: 95, high: 96 };
    expect(triggerTf(t)).toBe('1m');
    const candles = [bar(act - 120, 100, 100, 94, 99), bar(act, 100, 100, 98, 99), bar(act + 60, 98, 98, 95.5, 96), bar(act + 120, 96, 97, 94, 95)];
    const r = evalTrigger(t, candles, act);
    expect(r.hit).toEqual({ time: act + 60, price: 96 });
    expect(r.checkedUntil).toBe(act + 60);
  });

  it('checkedUntil: không xét lại nến đã kiểm', () => {
    const t = { kind: 'ZONE_TOUCH' as const, low: 95, high: 96, checkedUntil: act + 60 };
    const r = evalTrigger(t, [bar(act + 60, 96, 96, 95, 95), bar(act + 120, 99, 99, 98, 98)], act);
    expect(r.hit).toBeNull();
    expect(r.checkedUntil).toBe(act + 120);
  });

  it('CLOSE_ABOVE chỉ tính giá đóng của nến closeTf, râu vượt không tính; nến đóng sau lúc kích hoạt mới tính', () => {
    const t = { kind: 'CLOSE_ABOVE' as const, low: 105, high: 105, closeTf: '1h' };
    const h = T0 / 1000;
    // Nến 00:00–01:00 mở trước act nhưng đóng sau → được xét.
    expect(evalTrigger(t, [bar(h, 100, 107, 99, 104)], act).hit).toBeNull();
    expect(evalTrigger(t, [bar(h, 100, 107, 99, 104), bar(h + 3600, 104, 108, 103, 106)], act).hit).toEqual({ time: h + 3600, price: 106 });
    // Nến 23:00–00:00 đóng trước act → bỏ.
    expect(evalTrigger(t, [bar(h - 3600, 100, 110, 99, 109)], act).hit).toBeNull();
  });

  it('CLOSE_BELOW', () => {
    const t = { kind: 'CLOSE_BELOW' as const, low: 90, high: 90, closeTf: '4h' };
    const h = T0 / 1000;
    expect(evalTrigger(t, [bar(h, 95, 96, 88, 91), bar(h + 14400, 91, 92, 85, 89)], act).hit).toEqual({ time: h + 14400, price: 89 });
  });
});

describe('ltfQuota', () => {
  const opts = { maxLtfPerDay: 2, cooldownMin: 60 };
  it('quota ngày + cooldown', () => {
    expect(ltfQuota({ ltfRuns: 0 }, 1000, opts)).toEqual({ ok: true });
    expect(ltfQuota({ ltfRuns: 2, lastLtfAt: 0 }, 99999, opts)).toMatchObject({ ok: false, reason: expect.stringContaining('hết quota') });
    expect(ltfQuota({ ltfRuns: 1, lastLtfAt: 1000 }, 1000 + 30 * 60, opts)).toMatchObject({ ok: false, reason: expect.stringContaining('còn 30 phút') });
    expect(ltfQuota({ ltfRuns: 1, lastLtfAt: 1000 }, 1000 + 3600, opts)).toEqual({ ok: true });
  });
});

describe('buildFollowupContext', () => {
  const htf = {
    bias: 'BULLISH',
    currentPhase: 'C',
    schematic: 'REACCUMULATION',
    confidence: 0.62,
    summary: 'Tóm tắt rất dài. '.repeat(300),
    topDown: [
      { tf: '1w', role: 'HTF', bias: 'BULLISH', phase: 'D', schematic: 'REACCUMULATION', note: 'x' },
      { tf: '1d', role: 'PRIMARY', bias: 'BULLISH', phase: 'C', schematic: 'REACCUMULATION', note: 'x' },
    ],
    ranges: [{ tf: '1d', start: 1, end: 2, top: 98000, bottom: 89000, label: 'TR 1D', creek: 95000 }],
    levels: [{ kind: 'SUPPORT', price: 89000, tf: '1d', note: '' }],
    asOf: T0 / 1000,
    watchPlan: {
      decision: 'WATCH',
      reason: 'Chờ test Spring',
      triggers: [],
      invalidations: [{ kind: 'CLOSE_BELOW', price: 88000, closeTf: '4h', note: '' }],
    },
  } as unknown as AnalysisResult;

  it('có kết luận, trigger, điều kiện huỷ; không vượt giới hạn', () => {
    const s = buildFollowupContext(htf, { kind: 'ZONE_TOUCH', low: 89000, high: 89500, side: 'LONG', note: 'test Spring volume thấp', firedPrice: 89400 });
    expect(s.length).toBeLessThanOrEqual(FOLLOWUP_CONTEXT_MAX);
    expect(s).toContain('BULLISH');
    expect(s).toContain('chạm vùng 89,000–89,500 (LONG) tại 89,400');
    expect(s).toContain('nến 4h đóng dưới 88,000');
    expect(s).toContain('creek 95,000');
    expect(s).toContain('Tóm tắt HTF');
  });

  it('ANALYZE_NOW (không trigger) → lý do từ watchPlan', () => {
    expect(buildFollowupContext(htf, null)).toContain('ANALYZE_NOW — Chờ test Spring');
  });
});

describe('caption Telegram auto scan', () => {
  it('htf-scan: lane + kế hoạch rút gọn; phân tích tay: không có dòng auto', async () => {
    const { autoLines } = await import('../apps/server/src/notify/telegramFormat.ts');
    const base = { id: 'x', symbol: 'BTCUSDT', primaryTf: '1d', tfs: [], status: 'DONE' as const, createdAt: 0 };
    expect(autoLines(base)).toEqual([]);
    const lines = autoLines({
      ...base,
      mode: 'htf-scan',
      auto: { laneId: 'agy-argon-medium' },
      result: {
        watchPlan: {
          decision: 'WATCH', reason: 'x',
          triggers: [{ kind: 'CLOSE_ABOVE', low: 98000, high: 98000, closeTf: '4h', side: 'LONG', note: '' }],
          invalidations: [{ kind: 'CLOSE_BELOW', price: 88000, closeTf: '1d', note: '' }],
        },
      } as unknown as AnalysisResult,
    });
    expect(lines).toEqual([
      '🤖 auto · agy-argon-medium · quét khung lớn',
      '🗓 Kế hoạch: <b>WATCH</b>',
      '• nến 4h đóng trên 98,000 (LONG)',
      '✖ Huỷ khi nến 1d đóng dưới 88,000',
    ]);
    expect(autoLines({ ...base, mode: 'ltf-followup', auto: { laneId: 'claude', planId: 1, triggerId: 7 } })).toEqual(['🤖 auto · claude · khung nhỏ (trigger #7)']);
  });
});
