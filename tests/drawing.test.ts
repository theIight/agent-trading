import { describe, expect, it } from 'vitest';
import {
  clampPosition,
  defaultPosition,
  distToPolyline,
  distToSegment,
  handlePoints,
  positionStats,
  priceRangeStats,
  simplifyPath,
  hitBody,
  hitHandle,
  indexAtOrBefore,
  isDegenerate,
  logicalToTime,
  magnetPrice,
  rayEnd,
  snapTime,
  timeToLogical,
} from '../apps/web/src/drawing/geometry.ts';
import { DEFAULT_DRAWING_COLOR, MAX_BRUSH_POINTS, MAX_DRAWINGS_PER_SYMBOL, sanitizeDrawings, type Drawing } from '../apps/web/src/drawing/model.ts';
import { appendDrawing } from '../apps/web/src/store/useDrawingsStore.ts';

const H = 3600;
// Nến 1h, nghỉ 2 giờ sau nến thứ 3 (giống vàng nghỉ phiên).
const times = [0, H, 2 * H, 5 * H, 6 * H];

describe('timeToLogical / logicalToTime', () => {
  it('trúng mốc nến → chỉ số nguyên', () => {
    times.forEach((t, i) => expect(timeToLogical(t, times, H)).toBe(i));
  });
  it('trong dữ liệu nội suy theo thời gian thật, kể cả khoảng nghỉ', () => {
    expect(timeToLogical(H / 2, times, H)).toBe(0.5);
    // Giữa nến 2 (2h) và nến 3 (5h): 3.5h → 2.5
    expect(timeToLogical(3.5 * H, times, H)).toBe(2.5);
    expect(logicalToTime(2.5, times, H)).toBe(3.5 * H);
  });
  it('ngoại suy sang tương lai và quá khứ theo độ dài khung', () => {
    expect(timeToLogical(8 * H, times, H)).toBe(6);
    expect(logicalToTime(6, times, H)).toBe(8 * H);
    expect(timeToLogical(-2 * H, times, H)).toBe(-2);
    expect(logicalToTime(-2, times, H)).toBe(-2 * H);
  });
  it('khung khác: neo vẽ ở 4h hiện đúng trên chart 1h', () => {
    const h1 = Array.from({ length: 10 }, (_, i) => i * H);
    expect(timeToLogical(4 * H, h1, H)).toBe(4);
    // Chart 4h: neo 1h lệch 2 giờ → giữa nến
    const h4 = [0, 4 * H, 8 * H];
    expect(timeToLogical(2 * H, h4, 4 * H)).toBe(0.5);
  });
  it('không có nến / khung sai → null', () => {
    expect(timeToLogical(0, [], H)).toBeNull();
    expect(logicalToTime(0, [], H)).toBeNull();
    expect(logicalToTime(Number.NaN, times, H)).toBeNull();
  });
  it('snap về mốc nến gần nhất, kể cả nến tương lai', () => {
    expect(snapTime(2.4, times, H)).toBe(2 * H);
    expect(snapTime(2.6, times, H)).toBe(5 * H);
    expect(snapTime(5.7, times, H)).toBe(8 * H);
  });
  it('indexAtOrBefore', () => {
    expect(indexAtOrBefore(times, -1)).toBe(-1);
    expect(indexAtOrBefore(times, 3 * H)).toBe(2);
    expect(indexAtOrBefore(times, 100 * H)).toBe(4);
  });
});

describe('trúng hình', () => {
  it('khoảng cách tới đoạn thẳng', () => {
    expect(distToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(3);
    expect(distToSegment({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
    expect(distToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(5);
  });
  it('đường ngang', () => {
    expect(hitBody('hline', [{ x: 50, y: 100 }], { x: 999, y: 104 })).toBe(true);
    expect(hitBody('hline', [{ x: 50, y: 100 }], { x: 0, y: 106 })).toBe(false);
  });
  it('trendline chỉ trong đoạn, ray kéo dài qua điểm 2', () => {
    const pts = [{ x: 0, y: 0 }, { x: 100, y: 100 }];
    expect(hitBody('trend', pts, { x: 50, y: 52 })).toBe(true);
    expect(hitBody('trend', pts, { x: 200, y: 200 })).toBe(false);
    expect(hitBody('ray', pts, { x: 200, y: 200 })).toBe(true);
    expect(hitBody('ray', pts, { x: -50, y: -50 })).toBe(false);
  });
  it('hộp: trong hộp và sát viền', () => {
    const pts = [{ x: 100, y: 100 }, { x: 10, y: 10 }];
    expect(hitBody('rect', pts, { x: 50, y: 50 })).toBe(true);
    expect(hitBody('rect', pts, { x: 104, y: 50 })).toBe(true);
    expect(hitBody('rect', pts, { x: 110, y: 50 })).toBe(false);
  });
  it('tay nắm gần nhất trong bán kính; đường ngang không có tay nắm', () => {
    const pts = [{ x: 0, y: 0 }, { x: 10, y: 0 }];
    expect(hitHandle('trend', pts, { x: 7, y: 0 })).toBe(1);
    expect(hitHandle('trend', pts, { x: 2, y: 2 })).toBe(0);
    expect(hitHandle('trend', [{ x: 0, y: 0 }, { x: 100, y: 0 }], { x: 50, y: 0 })).toBe(-1);
    expect(hitHandle('hline', [{ x: 0, y: 0 }], { x: 0, y: 0 })).toBe(-1);
  });
  it('tia: điểm xa cùng hướng, 2 điểm trùng → null', () => {
    const end = rayEnd({ x: 0, y: 0 }, { x: 3, y: 4 })!;
    expect(end.x / end.y).toBeCloseTo(0.75);
    expect(end.x).toBeGreaterThan(10_000);
    expect(rayEnd({ x: 1, y: 1 }, { x: 1, y: 1 })).toBeNull();
  });
  it('hình quá nhỏ', () => {
    expect(isDegenerate([{ x: 0, y: 0 }, { x: 1, y: 2 }])).toBe(true);
    expect(isDegenerate([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toBe(false);
    expect(isDegenerate([{ x: 0, y: 0 }])).toBe(false);
  });
});

describe('nam châm', () => {
  const candle = { open: 100, high: 110, low: 90, close: 105 };
  const priceToY = (p: number) => 1000 - p * 5; // 1 giá = 5px
  it('bắt vào O/H/L/C gần nhất trong ngưỡng', () => {
    expect(magnetPrice(candle, priceToY(109), priceToY)).toBe(110);
    expect(magnetPrice(candle, priceToY(104), priceToY)).toBe(105);
  });
  it('ngoài ngưỡng → null', () => {
    expect(magnetPrice(candle, priceToY(97), priceToY)).toBeNull();
  });
});

describe('sanitizeDrawings', () => {
  const ok = { id: 'a', kind: 'trend', points: [{ time: 1, price: 10 }, { time: 2, price: 11 }], color: '#ff0000', createdAt: 5 };
  it('dữ liệu hỏng → rỗng', () => {
    expect(sanitizeDrawings(null)).toEqual({});
    expect(sanitizeDrawings([])).toEqual({});
    expect(sanitizeDrawings('x')).toEqual({});
    expect(sanitizeDrawings({ BTCUSDT: 'x' })).toEqual({});
  });
  it('giữ hình hợp lệ, bỏ phần tử lạ', () => {
    const out = sanitizeDrawings({
      BTCUSDT: [
        ok,
        { ...ok, id: 'b', kind: 'fib' },
        { ...ok, id: 'c', points: [{ time: 1, price: 10 }] },
        { ...ok, id: 'd', points: [{ time: 1, price: Infinity }, { time: 2, price: 1 }] },
        { ...ok, id: 'e', points: [{ time: 1, price: -1 }, { time: 2, price: 1 }] },
        { ...ok, id: 'a' }, // trùng id
        { id: 'h', kind: 'hline', points: [{ time: 1, price: 5 }], color: 'red' },
      ],
      'bad symbol': [ok],
    });
    expect(Object.keys(out)).toEqual(['BTCUSDT']);
    expect(out.BTCUSDT!.map(d => d.id)).toEqual(['a', 'h']);
    expect(out.BTCUSDT![1]!.color).toBe(DEFAULT_DRAWING_COLOR);
    expect(out.BTCUSDT![1]!.createdAt).toBe(0);
  });
  it('quá giới hạn → giữ hình mới nhất', () => {
    const many = Array.from({ length: MAX_DRAWINGS_PER_SYMBOL + 5 }, (_, i) => ({ ...ok, id: `x${i}` }));
    const out = sanitizeDrawings({ BTCUSDT: many }).BTCUSDT!;
    expect(out).toHaveLength(MAX_DRAWINGS_PER_SYMBOL);
    expect(out[0]!.id).toBe('x5');
  });
  it('appendDrawing cắt hình cũ nhất', () => {
    const d = (id: string): Drawing => ({ ...(ok as Drawing), id });
    expect(appendDrawing([d('1'), d('2')], d('3'), 2).map(x => x.id)).toEqual(['2', '3']);
  });
});

describe('brush', () => {
  it('đường thẳng → còn 2 điểm đầu/cuối', () => {
    const line = Array.from({ length: 50 }, (_, i) => ({ x: i, y: i * 2 }));
    expect(simplifyPath(line)).toEqual([0, 49]);
  });
  it('giữ góc gấp', () => {
    const v = [...Array.from({ length: 11 }, (_, i) => ({ x: i * 10, y: 0 })), ...Array.from({ length: 10 }, (_, i) => ({ x: 100, y: (i + 1) * 10 }))];
    expect(simplifyPath(v)).toEqual([0, 10, 20]);
  });
  it('nét dày đặc → ≤ 300 điểm', () => {
    const zig = Array.from({ length: 2000 }, (_, i) => ({ x: i, y: i % 2 ? 0 : 20 }));
    const out = simplifyPath(zig);
    expect(out.length).toBeLessThanOrEqual(MAX_BRUSH_POINTS);
    expect(out[0]).toBe(0);
    expect(out.at(-1)).toBe(1999);
  });
  it('khoảng cách tới polyline + trúng thân', () => {
    const pts = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
    expect(distToPolyline({ x: 13, y: 5 }, pts)).toBe(3);
    expect(hitBody('brush', pts, { x: 5, y: 4 })).toBe(true);
    expect(hitBody('brush', pts, { x: 4, y: 7 })).toBe(false);
    expect(handlePoints('brush', pts)).toEqual([]);
  });
});

describe('long / short position', () => {
  it('thống kê: %, R:R', () => {
    const l = positionStats('long', 100, 110, 95);
    expect(l.tpPct).toBeCloseTo(10);
    expect(l.slPct).toBeCloseTo(-5);
    expect(l.rr).toBeCloseTo(2);
    const s = positionStats('short', 100, 85, 105);
    expect(s.tpPct).toBeCloseTo(-15);
    expect(s.rr).toBeCloseTo(3);
  });
  it('mặc định: SL = risk, TP = 2R; risk quá lớn bị giới hạn 50% giá', () => {
    expect(defaultPosition('long', 100, 5)).toEqual({ tp: 110, sl: 95 });
    expect(defaultPosition('short', 100, 5)).toEqual({ tp: 90, sl: 105 });
    expect(defaultPosition('long', 100, 80).sl).toBe(50);
  });
  it('kẹp khi kéo giữ thứ tự giá', () => {
    const p = { entry: 100, tp: 110, sl: 95 };
    expect(clampPosition('long', { ...p, tp: 90 }, 'tp', 0.1).tp).toBeCloseTo(100.1);
    expect(clampPosition('long', { ...p, sl: 120 }, 'sl', 0.1).sl).toBeCloseTo(99.9);
    expect(clampPosition('long', { ...p, sl: -5 }, 'sl', 0.1).sl).toBeCloseTo(0.1);
    expect(clampPosition('long', { ...p, entry: 200 }, 'entry', 0.1).entry).toBeCloseTo(109.9);
    expect(clampPosition('long', { ...p, entry: 0 }, 'entry', 0.1).entry).toBeCloseTo(95.1);
    const s = { entry: 100, tp: 90, sl: 105 };
    expect(clampPosition('short', { ...s, tp: 120 }, 'tp', 0.1).tp).toBeCloseTo(99.9);
    expect(clampPosition('short', { ...s, sl: 50 }, 'sl', 0.1).sl).toBeCloseTo(100.1);
    expect(clampPosition('short', { ...s, entry: 300 }, 'entry', 0.1).entry).toBeCloseTo(104.9);
    // Mức hợp lệ giữ nguyên
    expect(clampPosition('long', { ...p, tp: 130 }, 'tp', 0.1)).toEqual({ ...p, tp: 130 });
  });
  it('tay nắm: entry, mép TP, mép SL, mép phải', () => {
    const pts = [{ x: 10, y: 50 }, { x: 110, y: 20 }, { x: 110, y: 70 }];
    expect(handlePoints('long', pts)).toEqual([{ x: 10, y: 50 }, { x: 10, y: 20 }, { x: 10, y: 70 }, { x: 110, y: 50 }]);
    expect(hitHandle('long', pts, { x: 12, y: 21 })).toBe(1);
    expect(hitHandle('long', pts, { x: 108, y: 50 })).toBe(3);
    expect(hitBody('long', pts, { x: 60, y: 60 })).toBe(true);
    expect(hitBody('long', pts, { x: 60, y: 90 })).toBe(false);
  });
});

describe('price range', () => {
  it('chênh lệch và %', () => {
    expect(priceRangeStats(100, 102.1)).toEqual({ delta: expect.closeTo(2.1), pct: expect.closeTo(2.1) });
    expect(priceRangeStats(200, 150).pct).toBeCloseTo(-25);
  });
  it('trúng trong hộp, tay nắm 2 điểm', () => {
    const pts = [{ x: 10, y: 80 }, { x: 60, y: 20 }];
    expect(hitBody('priceRange', pts, { x: 30, y: 50 })).toBe(true);
    expect(hitBody('priceRange', pts, { x: 80, y: 50 })).toBe(false);
    expect(hitHandle('priceRange', pts, { x: 59, y: 21 })).toBe(1);
  });
});

describe('sanitizeDrawings — loại mới', () => {
  const pos = (kind: string, entry: number, tp: number, sl: number, t2 = 10) => ({
    id: `${kind}${entry}${tp}${sl}${t2}`,
    kind,
    points: [{ time: 1, price: entry }, { time: t2, price: tp }, { time: 99, price: sl }],
  });
  it('long/short: đúng thứ tự giá, mép phải sau bắt đầu; đồng bộ time của SL', () => {
    const out = sanitizeDrawings({
      BTCUSDT: [pos('long', 100, 110, 95), pos('long', 100, 90, 95), pos('short', 100, 90, 105), pos('short', 100, 110, 105), pos('long', 100, 110, 95, 1)],
    }).BTCUSDT!;
    expect(out.map(d => d.kind)).toEqual(['long', 'short']);
    expect(out[0]!.points[2]!.time).toBe(10);
  });
  it('brush: 2–300 điểm', () => {
    const brush = (n: number) => ({ id: `b${n}`, kind: 'brush', points: Array.from({ length: n }, (_, i) => ({ time: i, price: 100 + i })) });
    const out = sanitizeDrawings({ BTCUSDT: [brush(1), brush(2), brush(300), brush(301)] }).BTCUSDT!;
    expect(out.map(d => d.id)).toEqual(['b2', 'b300']);
  });
  it('priceRange: 2 điểm', () => {
    const out = sanitizeDrawings({
      BTCUSDT: [
        { id: 'p', kind: 'priceRange', points: [{ time: 1, price: 1 }, { time: 2, price: 2 }] },
        { id: 'q', kind: 'priceRange', points: [{ time: 1, price: 1 }] },
      ],
    }).BTCUSDT!;
    expect(out.map(d => d.id)).toEqual(['p']);
  });
});
