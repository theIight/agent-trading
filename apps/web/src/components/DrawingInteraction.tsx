import { useEffect, useRef, type RefObject } from 'react';
import type { ChartController } from '../chart/ChartController.ts';
import { clampPosition, defaultPosition, DRAG_PX, isDegenerate, simplifyPath, type Pt } from '../drawing/geometry.ts';
import { DEFAULT_DRAWING_COLOR, isPosition, newDrawingId, type Anchor, type Drawing, type DrawingKind } from '../drawing/model.ts';
import { useDrawingsStore } from '../store/useDrawingsStore.ts';
import { useChartAlertsStore } from '../store/useChartAlertsStore.ts';

interface Props {
  containerRef: RefObject<HTMLDivElement | null>;
  controllerRef: RefObject<ChartController | null>;
  symbol: string;
  /** Đổi symbol/khung → huỷ vẽ dở / kéo dở. */
  resetKey: string;
}

/** Đang vẽ dở hình 2 điểm. */
interface Pending {
  kind: DrawingKind;
  first: Anchor;
  downX: number;
  downY: number;
  /** Đang giữ chuột từ điểm 1 (kéo để vẽ). */
  holding: boolean;
}

/** Đang vẽ brush: toạ độ màn hình + điểm neo tương ứng. */
interface Stroke {
  screen: Pt[];
  anchors: Anchor[];
}

interface Drag {
  orig: Drawing;
  part: number | 'body';
  startX: number;
  startY: number;
  moved: boolean;
  current: Drawing;
}

/** Long/Short: khoảng SL mặc định = 8% chiều cao khung giá; rộng 20 nến. */
const POSITION_RISK_FRAC = 0.08;
const POSITION_BARS = 20;
/** Paste: mỗi bản dán dời xuống-phải bấy nhiêu px. */
const PASTE_OFFSET_PX = 20;
/** Brush: chỉ thêm điểm khi chuột đi xa ≥ bấy nhiêu px. */
const BRUSH_STEP_PX = 2;

/** Thiết bị không có chuột thật (điện thoại / tablet): không cho vẽ / kéo. */
const touchOnly = () => typeof window.matchMedia === 'function' && window.matchMedia('(hover: none)').matches;

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

const make = (kind: DrawingKind, points: Anchor[], id = newDrawingId()): Drawing => ({
  id,
  kind,
  points,
  color: DEFAULT_DRAWING_COLOR,
  createdAt: Date.now(),
});

/**
 * Tương tác chuột cho hình vẽ tay: tạo hình theo công cụ đang chọn, chọn / kéo tay nắm / kéo thân, xoá bằng phím.
 * Nghe ở capture phase và đăng ký trước `ChartAlertInteraction` để chặn được sự kiện khi trúng hình.
 */
export function DrawingInteraction({ containerRef, controllerRef, symbol, resetKey }: Props) {
  const symbolRef = useRef(symbol);
  symbolRef.current = symbol;
  const cancelRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = containerRef.current;
    if (!el || touchOnly()) return;
    let pending: Pending | null = null;
    let stroke: Stroke | null = null;
    let drag: Drag | null = null;
    const store = useDrawingsStore.getState;

    const local = (e: MouseEvent) => {
      const rect = el.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    const setHover = (cls: string | null) => {
      el.classList.toggle('drawing-hover', cls === 'hover');
      el.classList.toggle('drawing-tool', cls === 'tool');
    };
    const created = (d: Drawing) => {
      store().add(symbolRef.current, d);
      store().setTool('cursor');
      store().select(d.id);
    };

    // ---------- Vẽ mới: hình 2 điểm ----------
    const finishPending = (second: Anchor | null) => {
      const p = pending;
      const ctrl = controllerRef.current;
      pending = null;
      ctrl?.setDrawingPreview(null);
      if (!p || !second || !ctrl) return;
      const a = ctrl.anchorToPoint(p.first);
      const b = ctrl.anchorToPoint(second);
      if (!a || !b || isDegenerate([a, b])) return;
      created(make(p.kind, [p.first, second]));
    };
    const cancelPending = () => {
      pending = null;
      controllerRef.current?.setDrawingPreview(null);
    };

    // ---------- Vẽ mới: Long / Short (1 click) ----------
    const createPosition = (kind: 'long' | 'short', entry: Anchor, y: number) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      const end = ctrl.timeAfter(entry.time, POSITION_BARS);
      if (end === null) return;
      const { tp, sl } = defaultPosition(kind, entry.price, ctrl.priceSpanAt(y, POSITION_RISK_FRAC));
      const p = clampPosition(kind, { entry: entry.price, tp: ctrl.roundPrice(tp), sl: ctrl.roundPrice(sl) }, 'sl', ctrl.priceTick());
      const q = clampPosition(kind, p, 'tp', ctrl.priceTick());
      created(make(kind, [entry, { time: end, price: q.tp }, { time: end, price: q.sl }]));
    };

    // ---------- Vẽ mới: brush (giữ – kéo – thả) ----------
    const onStrokeMove = (e: MouseEvent) => {
      const s = stroke;
      const ctrl = controllerRef.current;
      if (!s || !ctrl) return;
      if (!(e.buttons & 1)) return endStroke(true);
      e.preventDefault();
      const p = local(e);
      const last = s.screen.at(-1)!;
      if (Math.hypot(p.x - last.x, p.y - last.y) < BRUSH_STEP_PX) return;
      const a = ctrl.pointToAnchor(p.x, p.y, false, false);
      if (!a) return;
      s.screen.push(p);
      s.anchors.push(a);
      ctrl.setDrawingPreview(make('brush', [...s.anchors], '__preview__'));
    };
    const onStrokeUp = (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      endStroke(true);
    };
    const endStroke = (commit: boolean) => {
      const s = stroke;
      if (!s) return;
      stroke = null;
      window.removeEventListener('mousemove', onStrokeMove, true);
      window.removeEventListener('mouseup', onStrokeUp, true);
      controllerRef.current?.setDrawingPreview(null);
      if (!commit || s.anchors.length < 2) return;
      const keep = simplifyPath(s.screen);
      const pts = keep.map(i => s.screen[i]!);
      // Click không kéo / nét quá ngắn → bỏ.
      if (pts.length < 2 || (pts.length === 2 && isDegenerate(pts))) return;
      created(make('brush', keep.map(i => s.anchors[i]!)));
    };

    // ---------- Kéo hình ----------
    const movePosition = (d: Drag, x: number, y: number): Drawing | null => {
      const ctrl = controllerRef.current;
      if (!ctrl) return null;
      const kind = d.orig.kind as 'long' | 'short';
      const [e0, tp0, sl0] = d.orig.points as [Anchor, Anchor, Anchor];
      const prices = { entry: e0.price, tp: tp0.price, sl: sl0.price };
      let start = e0.time;
      let end = tp0.time;
      const tick = ctrl.priceTick();
      const priceAt = (yy: number) => ctrl.pointToAnchor(x, yy)?.price ?? null;
      switch (d.part) {
        case 0: {
          const a = ctrl.pointToAnchor(x, y, store().magnet);
          if (!a) return null;
          // Điểm bắt đầu luôn trước mép phải ≥ 1 nến.
          start = ctrl.barsFrom(end, a.time) >= 1 ? a.time : (ctrl.timeAfter(end, -1) ?? start);
          Object.assign(prices, clampPosition(kind, { ...prices, entry: a.price }, 'entry', tick));
          break;
        }
        case 1:
        case 2: {
          const which = d.part === 1 ? 'tp' : 'sl';
          const price = priceAt(y);
          if (price === null) return null;
          Object.assign(prices, clampPosition(kind, { ...prices, [which]: price }, which, tick));
          break;
        }
        case 3: {
          const a = ctrl.pointToAnchor(x, y);
          if (!a) return null;
          end = ctrl.barsFrom(a.time, start) >= 1 ? a.time : (ctrl.timeAfter(start, 1) ?? end);
          break;
        }
        default:
          return null;
      }
      return {
        ...d.orig,
        points: [
          { time: start, price: prices.entry },
          { time: end, price: prices.tp },
          { time: end, price: prices.sl },
        ],
      };
    };
    const moved = (d: Drag, x: number, y: number): Drawing | null => {
      const ctrl = controllerRef.current;
      if (!ctrl) return null;
      const { orig, part } = d;
      if (orig.kind === 'hline' || part === 'body') {
        const dl = orig.kind === 'hline' ? 0 : ctrl.barsBetween(d.startX, x);
        const points = orig.points.map(a => ctrl.shiftAnchor(a, dl, y - d.startY));
        return points.every(Boolean) ? { ...orig, points: points as Anchor[] } : null;
      }
      if (isPosition(orig.kind)) return movePosition(d, x, y);
      const a = ctrl.pointToAnchor(x, y, store().magnet);
      if (!a) return null;
      return { ...orig, points: orig.points.map((p, i) => (i === part ? a : p)) };
    };
    const endDrag = (commit: boolean) => {
      const d = drag;
      if (!d) return;
      drag = null;
      window.removeEventListener('mousemove', onDragMove, true);
      window.removeEventListener('mouseup', onDragUp, true);
      if (commit && d.moved) store().update(symbolRef.current, d.current);
      controllerRef.current?.setDrawingOverride(null);
    };
    const onDragMove = (e: MouseEvent) => {
      const d = drag;
      if (!d) return;
      if (!(e.buttons & 1)) return endDrag(false);
      e.preventDefault();
      const { x, y } = local(e);
      if (!d.moved && Math.hypot(x - d.startX, y - d.startY) <= DRAG_PX) return;
      d.moved = true;
      const next = moved(d, x, y);
      if (next) {
        d.current = next;
        controllerRef.current?.setDrawingOverride(next);
      }
    };
    const onDragUp = (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      endDrag(true);
    };
    const onBlur = () => {
      endDrag(false);
      endStroke(false);
      cancelPending();
    };

    // ---------- Sự kiện trên chart ----------
    const onDown = (e: MouseEvent) => {
      const ctrl = controllerRef.current;
      if (!ctrl || e.button !== 0 || e.ctrlKey) return;
      const { x, y } = local(e);
      const { tool, magnet } = store();

      if (tool !== 'cursor' || pending) {
        if (!ctrl.inPane(x, y)) return;
        // Chặn trước lightweight-charts (không pan) và trước line alert.
        e.stopImmediatePropagation();
        e.preventDefault();
        if (tool === 'brush') {
          const a = ctrl.pointToAnchor(x, y, false, false);
          if (!a) return;
          stroke = { screen: [{ x, y }], anchors: [a] };
          window.addEventListener('mousemove', onStrokeMove, true);
          window.addEventListener('mouseup', onStrokeUp, true);
          return;
        }
        const anchor = ctrl.pointToAnchor(x, y, magnet);
        if (!anchor) return;
        if (pending) return finishPending(anchor);
        if (tool === 'cursor') return;
        if (tool === 'hline') return created(make('hline', [anchor]));
        if (isPosition(tool)) return createPosition(tool, anchor, y);
        pending = { kind: tool, first: anchor, downX: x, downY: y, holding: true };
        ctrl.setDrawingPreview(make(tool, [anchor, anchor], '__preview__'));
        return;
      }

      const hit = ctrl.drawingAt(x, y);
      // Thân hình chồng line alert → nhường alert (tay nắm của hình đang chọn vẫn ưu tiên).
      if (!hit || (hit.part === 'body' && ctrl.alertAt(x, y))) {
        if (!hit) store().select(null);
        return;
      }
      store().select(hit.drawing.id);
      // Hình khoá: chỉ chọn, không kéo → để chart pan bình thường.
      if (ctrl.drawingLocked(hit.drawing)) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      drag = { orig: hit.drawing, part: hit.part, startX: x, startY: y, moved: false, current: hit.drawing };
      window.addEventListener('mousemove', onDragMove, true);
      window.addEventListener('mouseup', onDragUp, true);
    };

    const onMove = (e: MouseEvent) => {
      const ctrl = controllerRef.current;
      if (!ctrl || drag || stroke) return;
      const { x, y } = local(e);
      if (pending) {
        const a = ctrl.pointToAnchor(x, y, store().magnet);
        if (a) ctrl.setDrawingPreview(make(pending.kind, [pending.first, a], '__preview__'));
        setHover('tool');
        return;
      }
      if (store().tool !== 'cursor') return setHover('tool');
      const hit = !e.buttons ? ctrl.drawingAt(x, y) : null;
      setHover(hit && !ctrl.drawingLocked(hit.drawing) ? 'hover' : null);
    };

    // Giữ chuột từ điểm 1 rồi thả xa → vẽ xong bằng thao tác kéo; thả tại chỗ → chờ click điểm 2.
    const onUp = (e: MouseEvent) => {
      const p = pending;
      if (!p || !p.holding || e.button !== 0) return;
      p.holding = false;
      const { x, y } = local(e);
      if (Math.hypot(x - p.downX, y - p.downY) <= DRAG_PX) return;
      finishPending(controllerRef.current?.pointToAnchor(x, y, store().magnet) ?? null);
    };

    const toast = (text: string) => useChartAlertsStore.getState().setToast({ text });
    /** Ctrl/⌘ + Z / Shift+Z / Y / C / V. Trả true nếu đã xử lý. */
    const onShortcut = (e: KeyboardEvent): boolean => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
      // Theo vị trí phím (không phụ thuộc bộ gõ tiếng Việt / layout).
      const k = e.code;
      if (!['KeyZ', 'KeyY', 'KeyC', 'KeyV'].includes(k)) return false;
      if (drag || stroke || pending) return true;
      const s = store();
      const sym = symbolRef.current;
      if (k === 'KeyZ' || k === 'KeyY') {
        if (k === 'KeyZ' && !e.shiftKey) s.undo(sym);
        else s.redo(sym);
        return true;
      }
      if (k === 'KeyC') {
        // Đang bôi đen chữ trên trang → để trình duyệt copy chữ.
        if (e.shiftKey || window.getSelection()?.toString()) return false;
        const d = s.selectedId ? s.all[sym.toUpperCase()]?.find(x => x.id === s.selectedId) : undefined;
        if (!d) return false;
        s.copy(d);
        toast('Đã copy hình vẽ');
        return true;
      }
      if (e.shiftKey || !s.clipboard) return false;
      const ctrl = controllerRef.current;
      if (!ctrl) return true;
      if (!s.visible) s.toggleVisible();
      const pasted = s.paste(sym, (d, n) => ctrl.offsetDrawing(d, PASTE_OFFSET_PX * n, PASTE_OFFSET_PX * n));
      if (!pasted) toast('Không dán được hình vẽ ở đây');
      return true;
    };

    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;
      if (onShortcut(e)) {
        e.preventDefault();
        return;
      }
      const s = store();
      if (e.key === 'Escape') {
        if (drag) endDrag(false);
        else if (stroke) endStroke(false);
        else if (pending || s.tool !== 'cursor') {
          // Huỷ vẽ dở và về con trỏ (như TradingView).
          cancelPending();
          s.setTool('cursor');
        } else if (s.selectedId) s.select(null);
        else return;
        e.stopPropagation();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && s.selectedId && !drag) {
        e.preventDefault();
        if (s.deleteSelected(symbolRef.current) === 'locked') toast('Hình đang khoá — mở khoá hoặc xoá bằng chuột phải');
      }
    };

    // Đổi công cụ từ thanh công cụ → huỷ vẽ dở, cập nhật con trỏ.
    const unsub = useDrawingsStore.subscribe((s, prev) => {
      if (s.tool !== prev.tool) {
        cancelPending();
        endStroke(false);
        setHover(s.tool === 'cursor' ? null : 'tool');
      }
    });

    cancelRef.current = () => {
      endDrag(false);
      endStroke(false);
      cancelPending();
      store().select(null);
    };
    el.addEventListener('mousedown', onDown, true);
    el.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      endDrag(false);
      endStroke(false);
      cancelPending();
      unsub();
      setHover(null);
      el.removeEventListener('mousedown', onDown, true);
      el.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [containerRef, controllerRef]);

  useEffect(() => () => cancelRef.current(), [resetKey]);

  return null;
}
