import { beforeEach, describe, expect, it } from 'vitest';
import { offsetDrawing, recenterDy } from '../apps/web/src/drawing/geometry.ts';
import { emptyHistory, MAX_HISTORY, pushHistory, redoHistory, undoHistory } from '../apps/web/src/drawing/history.ts';
import { sanitizeDrawings, type Anchor, type Drawing } from '../apps/web/src/drawing/model.ts';
import { useDrawingsStore } from '../apps/web/src/store/useDrawingsStore.ts';

const d = (id: string, extra: Partial<Drawing> = {}): Drawing => ({
  id,
  kind: 'trend',
  points: [
    { time: 0, price: 100 },
    { time: 3600, price: 110 },
  ],
  color: '#2962ff',
  createdAt: 1,
  ...extra,
});

describe('history', () => {
  it('push → undo → redo', () => {
    const a = [d('a')];
    const ab = [d('a'), d('b')];
    let h = pushHistory(emptyHistory(), a); // trạng thái hiện tại: ab
    const u = undoHistory(h, ab)!;
    expect(u.list).toEqual(a);
    h = u.history;
    expect(h.past).toHaveLength(0);
    const r = redoHistory(h, a)!;
    expect(r.list).toEqual(ab);
    expect(r.history.future).toHaveLength(0);
  });
  it('rỗng → null', () => {
    expect(undoHistory(emptyHistory(), [])).toBeNull();
    expect(redoHistory(emptyHistory(), [])).toBeNull();
  });
  it('thao tác mới xoá nhánh làm lại', () => {
    const u = undoHistory(pushHistory(emptyHistory(), []), [d('a')])!;
    expect(u.history.future).toHaveLength(1);
    expect(pushHistory(u.history, []).future).toHaveLength(0);
  });
  it(`giới hạn ${MAX_HISTORY} bước`, () => {
    let h = emptyHistory();
    for (let i = 0; i < MAX_HISTORY + 10; i++) h = pushHistory(h, [d(`x${i}`)]);
    expect(h.past).toHaveLength(MAX_HISTORY);
    expect(h.past[0]![0]!.id).toBe('x10');
  });
});

describe('offsetDrawing / recenterDy', () => {
  // Quy đổi đơn giản: x = time / 60, y = 1000 − price.
  const project = (a: Anchor) => ({ x: a.time / 60, y: 1000 - a.price });
  const unproject = (x: number, y: number): Anchor | null => (y > 999 ? null : { time: Math.round(x) * 60, price: 1000 - y });
  it('dời mọi điểm', () => {
    const out = offsetDrawing(d('a'), 20, 20, project, unproject)!;
    expect(out.points).toEqual([
      { time: 1200, price: 80 },
      { time: 4800, price: 90 },
    ]);
  });
  it('đường ngang 1 điểm, brush nhiều điểm', () => {
    expect(offsetDrawing(d('h', { kind: 'hline', points: [{ time: 0, price: 50 }] }), 0, 10, project, unproject)!.points).toEqual([{ time: 0, price: 40 }]);
    const brush = d('b', { kind: 'brush', points: [0, 1, 2].map(i => ({ time: i * 60, price: 100 + i })) });
    expect(offsetDrawing(brush, 1, 0, project, unproject)!.points.map(p => p.time)).toEqual([60, 120, 180]);
  });
  it('long: TP và SL chung mép phải, giữ thứ tự giá', () => {
    const long = d('l', {
      kind: 'long',
      points: [
        { time: 0, price: 100 },
        { time: 600, price: 120 },
        { time: 600, price: 90 },
      ],
    });
    const out = offsetDrawing(long, 20, 5, project, unproject)!;
    expect(out.points[1]!.time).toBe(out.points[2]!.time);
    expect(out.points[1]!.price).toBeGreaterThan(out.points[0]!.price);
    expect(out.points[0]!.price).toBeGreaterThan(out.points[2]!.price);
  });
  it('không quy đổi được → null', () => {
    expect(offsetDrawing(d('a'), 0, 2000, project, unproject)).toBeNull();
  });
  it('ngoài khung giá → dời vào giữa; trong khung → 0', () => {
    expect(recenterDy([10, 50], 400)).toBe(0);
    expect(recenterDy([-100, -50], 400)).toBe(275);
    expect(recenterDy([500, 600], 400)).toBe(-350);
    expect(recenterDy([-10, 500], 400)).toBe(0);
  });
});

describe('sanitizeDrawings — locked', () => {
  it('giữ locked=true, bỏ giá trị lạ', () => {
    const out = sanitizeDrawings({ BTCUSDT: [d('a', { locked: true }), { ...d('b'), locked: 'yes' }] }).BTCUSDT!;
    expect(out[0]!.locked).toBe(true);
    expect('locked' in out[1]!).toBe(false);
  });
});

describe('useDrawingsStore: hoàn tác, copy/paste, khoá', () => {
  const S = 'BTCUSDT';
  const st = useDrawingsStore.getState;
  beforeEach(() => useDrawingsStore.setState({ all: {}, history: {}, clipboard: null, pasteCount: 0, selectedId: null, lockAll: false }));

  it('mỗi thao tác 1 bước; undo/redo khôi phục, bỏ chọn hình không còn', () => {
    st().add(S, d('a'));
    st().update(S, d('a', { color: '#ef5350' }));
    st().select('a');
    expect(st().undo(S)).toBe(true);
    expect(st().all[S]![0]!.color).toBe('#2962ff');
    expect(st().undo(S)).toBe(true);
    expect(st().all[S]).toBeUndefined();
    expect(st().selectedId).toBeNull();
    expect(st().undo(S)).toBe(false);
    expect(st().redo(S)).toBe(true);
    expect(st().redo(S)).toBe(true);
    expect(st().all[S]![0]!.color).toBe('#ef5350');
  });
  it('lịch sử tách theo symbol', () => {
    st().add(S, d('a'));
    st().add('ETHUSDT', d('e'));
    expect(st().undo(S)).toBe(true);
    expect(st().all.ETHUSDT).toHaveLength(1);
    expect(st().undo(S)).toBe(false);
  });
  it('xoá tất cả hoàn tác được', () => {
    st().add(S, d('a'));
    st().add(S, d('b'));
    st().clear(S);
    st().undo(S);
    expect(st().all[S]).toHaveLength(2);
  });
  it('Delete không xoá hình khoá (riêng hoặc khoá tất cả); remove vẫn xoá', () => {
    st().add(S, d('a'));
    st().toggleLock(S, 'a');
    st().select('a');
    expect(st().deleteSelected(S)).toBe('locked');
    st().toggleLock(S, 'a');
    expect(st().all[S]![0]!.locked).toBeUndefined();
    useDrawingsStore.setState({ lockAll: true });
    expect(st().deleteSelected(S)).toBe('locked');
    useDrawingsStore.setState({ lockAll: false });
    expect(st().deleteSelected(S)).toBe('removed');
    expect(st().all[S]).toBeUndefined();
    st().undo(S);
    st().toggleLock(S, 'a');
    st().remove(S, 'a');
    expect(st().all[S]).toBeUndefined();
  });
  it('paste: id mới, không khoá, được chọn, lần thứ n', () => {
    st().copy(d('a', { locked: true }));
    const seen: number[] = [];
    const place = (x: Drawing, n: number) => {
      seen.push(n);
      return { ...x, points: x.points.map(p => ({ ...p, price: p.price + n })) };
    };
    const p1 = st().paste(S, place)!;
    const p2 = st().paste(S, place)!;
    expect(seen).toEqual([1, 2]);
    expect(p1.id).not.toBe('a');
    expect(p1.id).not.toBe(p2.id);
    expect(p1.locked).toBeUndefined();
    expect(st().selectedId).toBe(p2.id);
    expect(st().all[S]!.map(x => x.points[0]!.price)).toEqual([101, 102]);
    st().copy(d('b'));
    expect(st().pasteCount).toBe(0);
  });
  it('không có bản copy → không dán', () => {
    expect(st().paste(S, x => x)).toBeNull();
  });
});
