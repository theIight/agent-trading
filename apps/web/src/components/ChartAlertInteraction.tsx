import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { describeChartAlert, type ChartAlert } from '@wca/shared';
import type { ChartController } from '../chart/ChartController.ts';
import { isDragging } from '../chart/alertInteraction.ts';
import { useChartAlertsStore } from '../store/useChartAlertsStore.ts';
import { useDrawingsStore } from '../store/useDrawingsStore.ts';

interface Props {
  containerRef: RefObject<HTMLDivElement | null>;
  controllerRef: RefObject<ChartController | null>;
  /** Đổi symbol/khung → huỷ kéo, ẩn mô tả. */
  resetKey: string;
}

interface Tip {
  alert: ChartAlert;
  x: number;
  y: number;
  dragging: boolean;
  lastPrice: number | null;
  precision: number;
}

interface Drag {
  id: string;
  startY: number;
  from: number;
  price: number;
  moved: boolean;
}

const RECHECK_MS = 250;
const TIP_GAP = 10;

/** Trỏ line alert → mô tả; giữ chuột trái trên line → kéo đổi giá (kiểu TradingView). */
export function ChartAlertInteraction({ containerRef, controllerRef, resetKey }: Props) {
  const alerts = useChartAlertsStore(s => s.alerts);
  const [tip, setTip] = useState<Tip | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const cancelRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let mouse: { x: number; y: number } | null = null;

    const local = (e: MouseEvent) => {
      const rect = el.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    const show = (alert: ChartAlert, x: number, dragging: boolean) => {
      const ctrl = controllerRef.current;
      const y = ctrl?.priceToY(alert.price) ?? null;
      if (!ctrl || y === null) return hide();
      ctrl.setHoveredAlert(alert.id);
      el.classList.add('alert-hover');
      setTip({ alert, x, y, dragging, lastPrice: ctrl.lastPrice(), precision: ctrl.getPrecision() });
    };
    const hide = () => {
      controllerRef.current?.setHoveredAlert(null);
      el.classList.remove('alert-hover');
      setTip(null);
    };
    const recheck = () => {
      if (dragRef.current) return;
      // Đang dùng công cụ vẽ → không hiện mô tả alert.
      if (useDrawingsStore.getState().tool !== 'cursor') return hide();
      const hit = mouse ? controllerRef.current?.alertAt(mouse.x, mouse.y) : null;
      if (hit && mouse) show(hit, mouse.x, false);
      else hide();
    };

    const endDrag = (commit: boolean) => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      window.removeEventListener('mousemove', onDragMove, true);
      window.removeEventListener('mouseup', onDragUp, true);
      window.removeEventListener('keydown', onDragKey, true);
      window.removeEventListener('blur', onDragBlur);
      const { moveAlert, setToast } = useChartAlertsStore.getState();
      if (commit && d.moved && d.price !== d.from) {
        // moveAlert cập nhật store ngay (đồng bộ) nên line không nháy về giá cũ khi bỏ bản xem trước.
        void moveAlert(d.id, d.price).then(
          () => setToast({ text: `Đã dời alert tới ${d.price}` }),
          (err: Error) => setToast({ text: `Lỗi dời alert: ${err.message}`, error: true }),
        );
      }
      controllerRef.current?.previewAlertPrice(d.id, null);
      hide();
    };
    const onDragMove = (e: MouseEvent) => {
      const d = dragRef.current;
      const ctrl = controllerRef.current;
      if (!d || !ctrl) return;
      // Nhả chuột ngoài cửa sổ (không nhận được mouseup) → huỷ.
      if (!(e.buttons & 1)) return endDrag(false);
      e.preventDefault();
      mouse = local(e);
      if (!d.moved && !isDragging(d.startY, mouse.y)) return;
      d.moved = true;
      const price = ctrl.alertPriceAtY(mouse.y);
      if (price !== null) d.price = price;
      ctrl.previewAlertPrice(d.id, d.price);
      const alert = useChartAlertsStore.getState().alerts.find(a => a.id === d.id);
      if (alert) show({ ...alert, price: d.price }, Math.min(Math.max(mouse.x, 0), el.clientWidth), true);
    };
    const onDragUp = (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      endDrag(true);
    };
    const onDragKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      endDrag(false);
    };
    const onDragBlur = () => endDrag(false);

    const onMove = (e: MouseEvent) => {
      if (dragRef.current) return;
      // Đang giữ chuột (pan chart) → không hiện mô tả.
      mouse = e.buttons ? null : local(e);
      recheck();
    };
    const onLeave = () => {
      mouse = null;
      recheck();
    };
    const onDown = (e: MouseEvent) => {
      // ctrl + click trên macOS là chuột phải.
      if (e.button !== 0 || e.ctrlKey) {
        mouse = null;
        recheck();
        return;
      }
      const { x, y } = local(e);
      const hit = controllerRef.current?.alertAt(x, y);
      if (!hit) return;
      // Chặn trước lightweight-charts: kéo line không pan chart.
      e.stopPropagation();
      e.preventDefault();
      dragRef.current = { id: hit.id, startY: y, from: hit.price, price: hit.price, moved: false };
      window.addEventListener('mousemove', onDragMove, true);
      window.addEventListener('mouseup', onDragUp, true);
      window.addEventListener('keydown', onDragKey, true);
      window.addEventListener('blur', onDragBlur);
    };
    const onWheel = () => requestAnimationFrame(recheck);
    // Nhấp đúp đúng line → form sửa.
    const onDbl = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const { x, y } = local(e);
      const hit = controllerRef.current?.alertAt(x, y);
      if (!hit) return;
      e.stopPropagation();
      e.preventDefault();
      hide();
      useChartAlertsStore.getState().openEdit(hit);
    };

    cancelRef.current = () => {
      endDrag(false);
      mouse = null;
      hide();
    };
    el.addEventListener('mousedown', onDown, true);
    el.addEventListener('dblclick', onDbl, true);
    el.addEventListener('mousemove', onMove, true);
    el.addEventListener('mouseleave', onLeave);
    el.addEventListener('wheel', onWheel, { passive: true });
    // Trục giá tự co giãn / giá live đổi trong lúc chuột đứng yên → xét lại line dưới con trỏ.
    const timer = setInterval(() => mouse && recheck(), RECHECK_MS);
    return () => {
      cancelRef.current();
      clearInterval(timer);
      el.removeEventListener('mousedown', onDown, true);
      el.removeEventListener('dblclick', onDbl, true);
      el.removeEventListener('mousemove', onMove, true);
      el.removeEventListener('mouseleave', onLeave);
      el.removeEventListener('wheel', onWheel);
    };
  }, [containerRef, controllerRef]);

  useEffect(() => () => cancelRef.current(), [resetKey]);

  // Alert đang kéo bị kích hoạt / xoá → huỷ kéo.
  useEffect(() => {
    const d = dragRef.current;
    if (d && !alerts.some(a => a.id === d.id)) cancelRef.current();
  }, [alerts]);

  useLayoutEffect(() => {
    const box = containerRef.current;
    const t = tipRef.current;
    if (!tip || !box || !t) return;
    const left = Math.max(0, Math.min(tip.x + TIP_GAP, box.clientWidth - t.offsetWidth - 80));
    const above = tip.y - TIP_GAP - t.offsetHeight;
    setPos({ left, top: above >= 0 ? above : tip.y + TIP_GAP });
  }, [tip, containerRef]);

  if (!tip) return null;
  const d = describeChartAlert(tip.alert, { lastPrice: tip.lastPrice, precision: tip.precision });
  return (
    <div
      ref={tipRef}
      className={`chart-alert-tip${tip.dragging ? ' dragging' : ''}`}
      role="tooltip"
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden', borderLeftColor: tip.alert.color }}
    >
      <b>{d.title}</b>
      {d.lines.map(line => (
        <span key={line}>{line}</span>
      ))}
    </div>
  );
}
