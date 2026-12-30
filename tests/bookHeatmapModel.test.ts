import { describe, expect, it } from 'vitest';
import type { BookHeatmap } from '@wca/shared';
import { DEFAULT_DISPLAY, DISPLAY_RANGES, bookHeatMinQtyOf, sanitizeDisplay, withBookHeatMinQty } from '../apps/web/src/chart/displaySettings.ts';
import { bookHeatColor, heatBands, heatRowRect, heatScale, heatStats, intensityOf, lastClosedCol, liveAlpha, liveUsable, mergeHeatmap, pickHeatLabels, rebaseLive } from '../apps/web/src/overlays/bookHeatmapModel.ts';

const H = (cols: number[], over: Partial<BookHeatmap> = {}): BookHeatmap => ({
  symbol: 'BTCUSDT',
  colSec: 60,
  bucket: 10,
  cols,
  shift: cols.map(() => 30),
  data: cols.map(t => [1, t]),
  unit: 'BTC',
  partialLast: true,
  asOf: (cols.at(-1) ?? 0) + 30,
  ...over,
});

describe('heatmap sổ lệnh (web)', () => {
  it('lastClosedCol bỏ cột đang chạy', () => {
    expect(lastClosedCol(null)).toBeUndefined();
    expect(lastClosedCol(H([60, 120, 180]))).toBe(120);
    expect(lastClosedCol(H([60, 120], { partialLast: false }))).toBe(120);
  });

  it('ghép: thay cột đang chạy cũ, không trùng cột', () => {
    const prev = H([60, 120, 180]);
    const next = H([180, 240], { data: [[1, 999], [1, 240]] });
    const m = mergeHeatmap(prev, next);
    expect(m.cols).toEqual([60, 120, 180, 240]);
    expect(m.data[2]).toEqual([1, 999]);
    expect(m.partialLast).toBe(true);
  });

  it('ghép: live luôn theo bản mới, bản mới không có live → không kéo dài', () => {
    const live = { t: 170, shift: 0, graceSec: 30, data: [1, 5, 170] };
    expect(mergeHeatmap(H([60]), H([60], { live })).live).toEqual(live);
    expect(mergeHeatmap(H([60], { live }), H([60])).live).toBeUndefined();
  });

  it('live: độ đậm theo tuổi, đổi mốc sang giờ client, snapshot quá 60 giây bị bỏ', () => {
    expect(liveAlpha(0, 30)).toBe(1);
    expect(liveAlpha(10, 30)).toBe(1);
    expect(liveAlpha(20, 30)).toBeCloseTo(0.675);
    expect(liveAlpha(30, 30)).toBeCloseTo(0.35);
    expect(liveAlpha(31, 30)).toBe(0);
    const live = { t: 200, shift: 1, graceSec: 30, data: [1, 5, 190, 2, 3, 200] };
    expect(rebaseLive(live, 5)).toEqual({ t: 205, shift: 1, graceSec: 30, data: [1, 5, 195, 2, 3, 205] });
    expect(live.data[2]).toBe(190); // không sửa bản gốc
    expect(liveUsable(live, 260)).toBe(true);
    expect(liveUsable(live, 261)).toBe(false);
    expect(liveUsable(undefined, 0)).toBe(false);
  });

  it('ghép: poll không có cột mới → giữ nguyên', () => {
    const prev = H([60, 120]);
    const m = mergeHeatmap(prev, H([], { asOf: 150 }));
    expect(m.cols).toEqual([60, 120]);
    expect(m.partialLast).toBe(true);
  });

  it('ghép: khác khung / symbol → thay hẳn; cắt ngoài 720 cột / 30 ngày', () => {
    expect(mergeHeatmap(H([60, 120]), H([900], { colSec: 900 })).cols).toEqual([900]);
    expect(mergeHeatmap(H([60, 120]), H([180], { symbol: 'XAUUSD' })).cols).toEqual([180]);
    const w = 720 * 60;
    expect(mergeHeatmap(H([60, 120], { partialLast: false }), H([w + 120, w + 180], { asOf: w + 100 })).cols).toEqual([120, w + 120, w + 180]);
    const d = 86400;
    const day = (cols: number[], asOf: number) => H(cols, { colSec: d, partialLast: false, asOf });
    expect(mergeHeatmap(day([0, d, 2 * d], 3 * d), day([31 * d], 31 * d + 10)).cols).toEqual([2 * d, 31 * d]);
  });

  it('thang theo thứ hạng phân vị + ẩn ô nhỏ; cường độ kẹp 1–255', () => {
    const h = H([0], { data: [Array.from({ length: 101 }, (_, i) => [i, i + 1]).flat()] });
    const s = heatScale(h, 20);
    expect(s.steps).toHaveLength(101);
    expect(s.min).toBe(21);
    expect(heatScale(h, 0).min).toBe(0);
    expect(intensityOf(0, s)).toBe(1);
    expect(intensityOf(101, s)).toBe(255);
    expect(intensityOf(1e9, s)).toBe(255);
    expect(intensityOf(51, s)).toBe(32); // hạng 0.5 → 255 × 0.125
    expect(intensityOf(91, s)).toBe(186); // hạng 0.9 → 255 × 0.729
    expect(intensityOf(5, { steps: [], min: 0 })).toBe(1);
    expect(bookHeatColor(255, 2)).toMatch(/,1\.000\)$/);
  });

  it('thang theo vùng nhìn thấy: chỉ xét cột và dải giá trong view', () => {
    // 2 cột; cột 0: ô giá 0–10 (qty 1) và 100–110 (qty 1000); cột 1: ô 100–110 (qty 5). shift = 0.
    const h = H([0, 60], { shift: [0, 0], data: [[0, 1, 10, 1000], [10, 5]] });
    expect(heatScale(h, 0).steps.at(-1)).toBe(1000);
    expect(heatScale(h, 0, { c0: 0, c1: 0, low: 0, high: 50 }).steps).toEqual(Array(101).fill(1));
    expect(heatScale(h, 0, { c0: 1, c1: 1, low: 0, high: 200 }).steps.at(-1)).toBe(5);
    expect(heatScale(h, 0, { c0: 0, c1: 1, low: 300, high: 400 }).steps).toEqual([]);
  });

  it('ngưỡng tuyệt đối: ẩn ô < minQty, min = max(tuyệt đối, phân vị), thang chỉ trên ô còn lại', () => {
    // 100 ô qty 1..100.
    const h = H([0], { data: [Array.from({ length: 100 }, (_, i) => [i, i + 1]).flat()] });
    const s = heatScale(h, 0, undefined, 51);
    expect(s.min).toBe(51);
    expect(s.steps[0]).toBe(51); // thang bắt đầu từ ô nhỏ nhất còn hiển thị
    expect(s.steps.at(-1)).toBe(100);
    expect(intensityOf(51, s)).toBe(1);
    expect(intensityOf(100, s)).toBe(255);
    // Phân vị tính trên 50 ô còn lại (51..100): p50 ≈ 76 > 51 → dùng phân vị.
    expect(heatScale(h, 50, undefined, 51).min).toBe(76);
    // Không lọc phân vị → ngưỡng tuyệt đối; phân vị tính trên ô còn lại (95..100) nên luôn ≥ ngưỡng tuyệt đối.
    expect(heatScale(h, 0, undefined, 95).min).toBe(95);
    expect(heatScale(h, 20, undefined, 95).min).toBe(96);
    // Ngưỡng vượt mọi ô → thang rỗng, ẩn hết.
    const none = heatScale(h, 0, undefined, 1000);
    expect(none.steps).toEqual([]);
    expect(none.min).toBe(1000);
    // 0 / âm / NaN = tắt.
    expect(heatScale(h, 0, undefined, 0)).toEqual(heatScale(h, 0));
    expect(heatScale(h, 0, undefined, -5)).toEqual(heatScale(h, 0));
    expect(heatScale(h, 0, undefined, Number.NaN)).toEqual(heatScale(h, 0));
  });

  it('heatStats: p50/p90/p99 trong vùng nhìn thấy', () => {
    const h = H([0], { shift: [0], data: [Array.from({ length: 101 }, (_, i) => [i, i]).flat()] });
    expect(heatStats(h)).toEqual({ p50: 50, p90: 90, p99: 99, n: 101 });
    // Chỉ dải giá 0–100 (ô ix 0..10, low + 10 ≥ 0 và low ≤ 100).
    expect(heatStats(h, { c0: 0, c1: 0, low: 0, high: 100 })).toMatchObject({ p50: 5, n: 11 });
    expect(heatStats(h, { c0: 0, c1: 0, low: 5000, high: 6000 })).toBeNull();
    expect(heatStats(H([]))).toBeNull();
  });
});

describe('cài đặt heatmap sổ lệnh', () => {
  it('bookHeatMinQty: chỉ giữ symbol hợp lệ, giá trị hữu hạn > 0', () => {
    expect(DEFAULT_DISPLAY.bookHeatMinQty).toEqual({});
    expect(sanitizeDisplay({}).bookHeatMinQty).toEqual({});
    expect(sanitizeDisplay({ bookHeatMinQty: [5] }).bookHeatMinQty).toEqual({});
    expect(sanitizeDisplay({ bookHeatMinQty: 'x' }).bookHeatMinQty).toEqual({});
    expect(
      sanitizeDisplay({
        bookHeatMinQty: { BTCUSDT: 5, XAUUSD: 120.5, ETHUSDT: -1, SOLUSDT: 0, bad: 3, 'BTC/USDT': 2, DOGEUSDT: '7', BNBUSDT: Number.POSITIVE_INFINITY },
      }).bookHeatMinQty,
    ).toEqual({ BTCUSDT: 5, XAUUSD: 120.5 });
  });

  it('bookHeatMinQty theo từng symbol; đặt 0 / NaN = xoá', () => {
    const s = sanitizeDisplay({ bookHeatMinQty: { BTCUSDT: 5, XAUUSD: 100 } });
    expect(bookHeatMinQtyOf(s, 'BTCUSDT')).toBe(5);
    expect(bookHeatMinQtyOf(s, 'XAUUSD')).toBe(100);
    expect(bookHeatMinQtyOf(s, 'ETHUSDT')).toBe(0);
    expect(withBookHeatMinQty(s.bookHeatMinQty, 'ETHUSDT', 20)).toEqual({ BTCUSDT: 5, XAUUSD: 100, ETHUSDT: 20 });
    expect(withBookHeatMinQty(s.bookHeatMinQty, 'BTCUSDT', 0)).toEqual({ XAUUSD: 100 });
    expect(withBookHeatMinQty(s.bookHeatMinQty, 'BTCUSDT', Number.NaN)).toEqual({ XAUUSD: 100 });
    expect(s.bookHeatMinQty).toEqual({ BTCUSDT: 5, XAUUSD: 100 }); // không sửa map cũ
  });

  it('bookHeatHidePct kẹp 0–95, bước 5', () => {
    expect(DISPLAY_RANGES.bookHeatHidePct.max).toBe(95);
    expect(sanitizeDisplay({ bookHeatHidePct: 99 }).bookHeatHidePct).toBe(95);
    expect(sanitizeDisplay({ bookHeatHidePct: 80 }).bookHeatHidePct).toBe(80);
    expect(sanitizeDisplay({ bookHeatHidePct: -3 }).bookHeatHidePct).toBe(0);
    expect(sanitizeDisplay({ bookHeatHidePct: 62 }).bookHeatHidePct).toBe(60);
  });
});

describe('nhãn dải thanh khoản heatmap sổ lệnh', () => {
  // bucket 10, shift 30 → giá chart tâm bucket ix = ix × 10 − 30 + 5.
  const cols = [0, 60, 120, 180, 240, 300, 360, 420];
  const view = { c0: 0, c1: 7, low: 0, high: 10_000 };
  const mk = (data: number[][]) => H(cols, { data });

  it('chuỗi liên tục → một dải, đỉnh và giá đúng', () => {
    const h = mk([[100, 2], [100, 5], [100, 3], [], [], [], [], []]);
    expect(heatBands(h, view, 1)).toEqual([{ ix: 100, start: 0, end: 2, peak: 5, peakCol: 1, price: 975 }]);
  });

  it('hụt 1 cột vẫn nối, hụt 2 cột thì tách', () => {
    const h = mk([[100, 2], [], [100, 4], [], [], [100, 9], [], []]);
    const bands = heatBands(h, view, 1);
    expect(bands.map(b => [b.start, b.end, b.peak])).toEqual([
      [5, 5, 9],
      [0, 2, 4],
    ]);
  });

  it('ô < min không tính; dải ngắn hơn minCols bị bỏ', () => {
    const h = mk([[100, 2, 200, 0.5], [100, 2, 200, 0.5], [300, 7], [], [], [], [], []]);
    expect(heatBands(h, view, 1).map(b => b.ix)).toEqual([300, 100]);
    expect(heatBands(h, view, 1, 2).map(b => b.ix)).toEqual([100]);
  });

  it('dải bắt đầu trước vùng nhìn vẫn giữ (giá tại c0); kết thúc trước vùng nhìn hoặc ngoài giá thì bỏ', () => {
    const h = mk([[100, 2, 500, 3], [100, 2], [100, 2], [100, 2], [100, 6], [], [], []]);
    const v = { c0: 3, c1: 7, low: 900, high: 1000 };
    const bands = heatBands({ ...h, shift: h.shift.map((s, i) => (i === 3 ? 40 : s)) }, v, 1);
    expect(bands).toEqual([{ ix: 100, start: 0, end: 4, peak: 6, peakCol: 4, price: 965 }]);
    expect(heatBands(h, { ...v, low: 0, high: 900 }, 1)).toEqual([]);
  });

  it('pickHeatLabels: bỏ nhãn chồng khung, tối đa n, n = 0 → rỗng', () => {
    const items = [
      { x: 10, y: 50, w: 20, h: 11 },
      { x: 25, y: 55, w: 20, h: 11 },
      { x: 25, y: 70, w: 20, h: 11 },
      { x: 100, y: 50, w: 20, h: 11 },
    ];
    expect(pickHeatLabels(items, 10)).toEqual([0, 2, 3]);
    expect(pickHeatLabels(items, 2)).toEqual([0, 2]);
    expect(pickHeatLabels(items, 0)).toEqual([]);
  });

  it('bookHeatLabels kẹp 0–30, mặc định 12', () => {
    expect(DEFAULT_DISPLAY.bookHeatLabels).toBe(12);
    expect(sanitizeDisplay({}).bookHeatLabels).toBe(12);
    expect(sanitizeDisplay({ bookHeatLabels: 0 }).bookHeatLabels).toBe(0);
    expect(sanitizeDisplay({ bookHeatLabels: 99 }).bookHeatLabels).toBe(30);
    expect(sanitizeDisplay({ bookHeatLabels: 4.4 }).bookHeatLabels).toBe(4);
  });
});

// ---------- Tối ưu vẽ heatmap (zoom ra / kéo) ----------
import { groupVisibleCols, heatIxRange, heatLayers, makeYMap, mergeColsMax, sortedCellQtys } from '../apps/web/src/overlays/bookHeatmapModel.ts';

/** Bản tham chiếu = thuật toán cũ (mảng thường + filter + sort). */
function refQtys(h: BookHeatmap, view?: { c0: number; c1: number; low: number; high: number }): number[] {
  const qs: number[] = [];
  const c0 = view ? Math.max(0, view.c0) : 0;
  const c1 = view ? Math.min(h.data.length - 1, view.c1) : h.data.length - 1;
  for (let ci = c0; ci <= c1; ci++) {
    const flat = h.data[ci] ?? [];
    const shift = h.shift[ci] ?? 0;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      if (view) {
        const low = flat[i]! * h.bucket - shift;
        if (low + h.bucket < view.low || low > view.high) continue;
      }
      qs.push(flat[i + 1]!);
    }
  }
  return qs.sort((a, b) => a - b);
}

function rnd(seed: number) {
  let x = seed;
  return () => ((x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

function bigHeat(cols = 60, cells = 80): BookHeatmap {
  const r = rnd(7);
  const ts = Array.from({ length: cols }, (_, i) => 6000 + i * 60);
  return H(ts, {
    shift: ts.map((_, i) => 30 + (i % 5)),
    data: ts.map(() => Array.from({ length: cells }, (_, j) => [7000 + j, Math.round(r() ** 3 * 5000) / 100]).flat()),
  });
}

describe('tối ưu vẽ heatmap', () => {
  it('sortedCellQtys ≡ thuật toán cũ (toàn bộ và theo vùng nhìn)', () => {
    const h = bigHeat();
    expect(Array.from(sortedCellQtys(h))).toEqual(refQtys(h));
    const view = { c0: 10, c1: 40, low: 7000 * 10 - 30 + 100, high: 7000 * 10 + 500 };
    expect(Array.from(sortedCellQtys(h, view))).toEqual(refQtys(h, view));
    expect(sortedCellQtys(H([]), undefined).length).toBe(0);
  });

  it('heatScale / heatStats dùng mảng đã sort chung cho cùng kết quả, kể cả khi có ngưỡng khối lượng tối thiểu', () => {
    const h = bigHeat();
    const view = { c0: 5, c1: 50, low: 7000 * 10 - 30 + 50, high: 7000 * 10 + 600 };
    const qs = sortedCellQtys(h, view);
    for (const [pct, minQty] of [[0, 0], [30, 0], [0, 5], [50, 12.5], [90, 1000]] as const) {
      expect(heatScale(h, pct, view, minQty, qs)).toEqual(heatScale(h, pct, view, minQty));
    }
    expect(heatStats(h, view, qs)).toEqual(heatStats(h, view));
    // Ngưỡng lọc ≡ cách cũ (filter trên mảng đã sort).
    const old = refQtys(h, view).filter(q => q >= 5);
    expect(heatScale(h, 0, view, 5, qs).steps[0]).toBe(old[0]);
    expect(heatScale(h, 0, view, 5, qs).steps[100]).toBe(old.at(-1));
  });

  it('groupVisibleCols: cột đủ rộng → mỗi nhóm một cột; cột sub-pixel → gộp nhóm ≥ minPx; phủ kín không sót', () => {
    const wide = Array.from({ length: 10 }, (_, i) => [i * 4, i * 4 + 4] as const);
    const visW = wide.map((_, i) => i);
    expect(groupVisibleCols(wide, visW, 1.5)).toEqual([...visW, 10]);

    const narrow = Array.from({ length: 100 }, (_, i) => [i * 0.5, i * 0.5 + 0.5] as const);
    const visN = narrow.map((_, i) => i);
    const b = groupVisibleCols(narrow, visN, 1.5);
    expect(b[0]).toBe(0);
    expect(b.at(-1)).toBe(100);
    for (let j = 0; j + 2 < b.length; j++) expect(narrow[b[j + 1]!]![0] - narrow[b[j]!]![0]).toBeGreaterThanOrEqual(1.5);
    expect(b.length - 1).toBeLessThanOrEqual(Math.ceil(50 / 1.5) + 1);
    expect(groupVisibleCols(narrow, [], 1.5)).toEqual([0]);
  });

  it('mergeColsMax: mỗi bucket lấy khối lượng lớn nhất + đếm số cột có mặt, trả đệm về 0', () => {
    const h = H([60, 120, 180], { data: [[10, 5, 11, 1], [10, 9, 12, 2], [11, 3, 10, 4]] });
    const { min, max } = heatIxRange(h);
    expect([min, max]).toEqual([10, 12]);
    const acc = new Float64Array(max - min + 1);
    const cnt = new Uint16Array(max - min + 1);
    const out = mergeColsMax(h, 0, 2, min, acc, cnt, [], []);
    const counts: number[] = [];
    mergeColsMax(h, 0, 2, min, acc, cnt, [], counts);
    const m = new Map<number, number>();
    const c = new Map<number, number>();
    for (let i = 0; i < out.length; i += 2) {
      m.set(out[i]!, out[i + 1]!);
      c.set(out[i]!, counts[i / 2]!);
    }
    expect(Object.fromEntries(m)).toEqual({ 10: 9, 11: 3, 12: 2 });
    expect(Object.fromEntries(c)).toEqual({ 10: 3, 11: 2, 12: 1 });
    expect(Array.from(acc).every(v => v === 0)).toBe(true);
    expect(Array.from(cnt).every(v => v === 0)).toBe(true);
    // Gọi lại cho cùng kết quả (đệm sạch).
    const again: number[] = [];
    expect(mergeColsMax(h, 0, 0, min, acc, cnt, [], again)).toEqual([10, 5, 11, 1]);
    expect(again).toEqual([1, 1]);
  });

  it('heatLayers + bookHeatColor(layers): ô có mặt ở mọi cột nhóm đậm như các lớp chồng; ô thoáng qua giữ 1 lớp', () => {
    expect(heatLayers(3, 1.6)).toBe(2); // 3 cột / 1,6px ≈ 1,9 lớp
    expect(heatLayers(1, 1.6)).toBe(1);
    expect(heatLayers(1000, 1.5)).toBe(4); // kẹp
    expect(heatLayers(0, 5)).toBe(1);
    const alpha = (c: string) => Number(c.split(',')[3]!.replace(')', ''));
    const a1 = alpha(bookHeatColor(200, 1));
    expect(alpha(bookHeatColor(200, 1, 1))).toBe(a1);
    expect(alpha(bookHeatColor(200, 1, 2))).toBeCloseTo(1 - (1 - a1) ** 2, 3);
    expect(alpha(bookHeatColor(200, 1, 4))).toBeGreaterThan(alpha(bookHeatColor(200, 1, 2)));
    expect(alpha(bookHeatColor(255, 5, 4))).toBeLessThanOrEqual(1);
  });

  it('makeYMap: thang tuyến tính → nội suy (chỉ gọi hàm chính xác 3 lần); thang log → giữ hàm chính xác', () => {
    let calls = 0;
    const linear = (p: number) => (calls++, 800 - (p - 100) * 2);
    const y = makeYMap(500, 100, 0, 800, linear);
    const before = calls;
    expect(y(300)).toBeCloseTo(linear(300), 6);
    expect(y(100)).toBeCloseTo(800, 6);
    expect(calls - before).toBe(1); // chỉ lần so sánh ở dòng trên; y() không gọi hàm chính xác
    const logish = (p: number) => 800 - (Math.log(p / 100) / Math.log(5)) * 800;
    expect(makeYMap(500, 100, 0, 800, logish)).toBe(logish);
    expect(makeYMap(100, 100, 0, 800, linear)).toBe(linear); // vùng giá suy biến
    expect(makeYMap(500, 100, 0, 800, () => null)).not.toBeNull();
  });

  it('heatRowRect: cao = max(bucket px, độ dày px), căn giữa bucket', () => {
    // Bucket cao hơn độ dày → giữ nguyên.
    expect(heatRowRect(110, 100, 1)).toEqual({ y: 100, h: 10 });
    expect(heatRowRect(110, 100, 6)).toEqual({ y: 100, h: 10 });
    // Zoom xa: bucket 1px phình ra N px quanh tâm.
    expect(heatRowRect(101, 100, 5)).toEqual({ y: 98, h: 5 });
    // Bucket dưới 1px, độ dày 1 → tối thiểu 1px.
    const tiny = heatRowRect(100.4, 100, 1);
    expect(tiny.h).toBe(1);
    expect(tiny.y).toBeCloseTo(99.7, 9);
  });

  it('bookHeatThickPx: mặc định 1px, kẹp 1–8 bước 0.5, bỏ key cũ', () => {
    expect(DEFAULT_DISPLAY.bookHeatThickPx).toBe(1);
    expect(sanitizeDisplay({}).bookHeatThickPx).toBe(1);
    expect(sanitizeDisplay({ bookHeatThickPx: 0.2 }).bookHeatThickPx).toBe(1);
    expect(sanitizeDisplay({ bookHeatThickPx: 20 }).bookHeatThickPx).toBe(8);
    expect(sanitizeDisplay({ bookHeatThickPx: 3.3 }).bookHeatThickPx).toBe(3.5);
    expect(sanitizeDisplay({ bookHeatThickPx: 'x' }).bookHeatThickPx).toBe(1);
    expect(sanitizeDisplay({ bookHeatThickX: 2 }).bookHeatThickPx).toBe(1);
    expect(DISPLAY_RANGES.bookHeatThickPx.max).toBe(8);
  });
});
