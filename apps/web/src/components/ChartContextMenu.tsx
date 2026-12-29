import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { describeChartAlert, type ChartAlert } from '@wca/shared';
import type { ChartController } from '../chart/ChartController.ts';
import { clampMenuPosition } from '../chart/copyPrice.ts';
import { useChartAlertsStore } from '../store/useChartAlertsStore.ts';
import { ALERT_COLORS } from '../chart/alertInteraction.ts';
import { useDrawingsStore } from '../store/useDrawingsStore.ts';
import { useAppStore } from '../store/useAppStore.ts';
import { DRAWING_COLORS, type Drawing } from '../drawing/model.ts';

const DRAWING_NAMES: Record<Drawing['kind'], string> = {
  hline: 'Đường ngang',
  trend: 'Trendline',
  ray: 'Ray',
  rect: 'Hộp chữ nhật',
  brush: 'Brush',
  long: 'Long position',
  short: 'Short position',
  priceRange: 'Price range',
};
/** Loại có màu cố định (xanh/đỏ) → không có chọn màu. */
const FIXED_COLOR = new Set<Drawing['kind']>(['long', 'short', 'priceRange']);

interface Props {
  containerRef: RefObject<HTMLDivElement | null>;
  controllerRef: RefObject<ChartController | null>;
  /** Đổi symbol/khung → đóng menu. */
  resetKey: string;
}

interface MenuState {
  x: number;
  y: number;
  price: string;
  close: string | null;
  /** Chuột phải đúng line alert → menu riêng của alert. */
  alert: ChartAlert | null;
  /** Chuột phải đúng hình vẽ (khi không trúng line alert) → menu của hình. */
  drawing: Drawing | null;
  last: number | null;
  precision: number;
}

/** Ghi clipboard; ngoài secure context (mở qua IP LAN) dùng execCommand dự phòng. */
async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('copy failed');
}

/** Menu chuột phải trên chart: copy giá tại con trỏ / giá đóng nến dưới con trỏ. */
export function ChartContextMenu({ containerRef, controllerRef, resetKey }: Props) {
  const { openDialog, removeAlert } = useChartAlertsStore();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const ctrl = controllerRef.current;
      const at = ctrl?.priceAt(x, y) ?? null;
      setPos(null);
      const alert = ctrl?.alertAt(x, y) ?? null;
      const drawing = !alert ? (ctrl?.drawingAt(x, y)?.drawing ?? null) : null;
      if (drawing) useDrawingsStore.getState().select(drawing.id);
      setMenu(ctrl && at ? { x, y, ...at, alert, drawing, last: ctrl.lastPrice(), precision: ctrl.getPrecision() } : null);
    };
    el.addEventListener('contextmenu', onContext);
    return () => el.removeEventListener('contextmenu', onContext);
  }, [containerRef, controllerRef]);

  useEffect(() => setMenu(null), [resetKey]);

  // Đóng khi click ngoài menu, Esc, cuộn/zoom chart, đổi kích thước cửa sổ.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('wheel', close, { passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('wheel', close);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  // Đo menu sau khi render rồi lật vào trong khung chart.
  useLayoutEffect(() => {
    const box = containerRef.current;
    const m = menuRef.current;
    if (!menu || !box || !m) return;
    setPos(clampMenuPosition(menu.x, menu.y, m.offsetWidth, m.offsetHeight, box.clientWidth, box.clientHeight));
  }, [menu, containerRef]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 1500);
    return () => clearTimeout(id);
  }, [toast]);

  const copy = async (text: string) => {
    setMenu(null);
    try {
      await writeClipboard(text);
      setToast({ text: `Đã copy ${text}`, error: false });
    } catch {
      setToast({ text: 'Không copy được', error: true });
    }
  };

  const recolorAlert = async (alert: ChartAlert, color: string) => {
    setMenu(null);
    if (color === alert.color.toLowerCase()) return;
    try {
      await useChartAlertsStore.getState().editAlert(alert.id, { color });
    } catch (err) {
      setToast({ text: `Lỗi đổi màu alert: ${(err as Error).message}`, error: true });
    }
  };

  const deleteAlert = async (alert: ChartAlert) => {
    setMenu(null);
    try {
      await removeAlert(alert.id);
      setToast({ text: `Đã xoá alert giá ${alert.price}`, error: false });
    } catch (err) {
      setToast({ text: `Lỗi xoá alert: ${(err as Error).message}`, error: true });
    }
  };

  const desc = menu?.alert ? describeChartAlert(menu.alert, { lastPrice: menu.last, precision: menu.precision }) : null;

  return (
    <>
      {menu && (
        <div
          ref={menuRef}
          className="chart-menu"
          role="menu"
          style={{ left: pos?.left ?? menu.x, top: pos?.top ?? menu.y, visibility: pos ? 'visible' : 'hidden' }}
          onContextMenu={e => e.preventDefault()}
        >
          {menu.drawing ? (
            <>
              <div className="menu-head">
                <b>{DRAWING_NAMES[menu.drawing.kind]}</b>
              </div>
              {!FIXED_COLOR.has(menu.drawing.kind) && (
                <div className="menu-colors" role="group" aria-label="Màu hình vẽ">
                  {DRAWING_COLORS.map(color => (
                    <button
                      key={color}
                      type="button"
                      className={color === menu.drawing!.color ? 'active' : ''}
                      style={{ background: color }}
                      title={color}
                      aria-label={`Màu ${color}`}
                      onClick={() => {
                        setMenu(null);
                        useDrawingsStore.getState().update(useAppStore.getState().symbol, { ...menu.drawing!, color });
                      }}
                    />
                  ))}
                </div>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  useDrawingsStore.getState().copy(menu.drawing!);
                  useChartAlertsStore.getState().setToast({ text: 'Đã copy hình vẽ — Ctrl+V để dán' });
                }}
              >
                📋 Copy <span className="menu-hint">Ctrl+C</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  useDrawingsStore.getState().toggleLock(useAppStore.getState().symbol, menu.drawing!.id);
                }}
              >
                {menu.drawing.locked ? '🔓 Mở khoá' : '🔒 Khoá'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="menu-danger"
                onClick={() => {
                  setMenu(null);
                  useDrawingsStore.getState().remove(useAppStore.getState().symbol, menu.drawing!.id);
                }}
              >
                🗑️ Xoá hình vẽ
              </button>
            </>
          ) : menu.alert && desc ? (
            <>
              <div className="menu-head">
                <b>{desc.title}</b>
                {desc.lines.map(line => (
                  <span key={line}>{line}</span>
                ))}
              </div>
              <div className="menu-colors" role="group" aria-label="Màu alert">
                {ALERT_COLORS.map(c => (
                  <button
                    key={c.hex}
                    type="button"
                    className={c.hex === menu.alert!.color.toLowerCase() ? 'active' : ''}
                    style={{ background: c.hex }}
                    title={c.name}
                    aria-label={`Màu ${c.name}`}
                    onClick={() => void recolorAlert(menu.alert!, c.hex)}
                  />
                ))}
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  useChartAlertsStore.getState().openEdit(menu.alert!);
                }}
              >
                ✏️ Sửa alert
              </button>
              <button type="button" role="menuitem" onClick={() => void copy(String(menu.alert!.price))}>
                Copy giá <b>{menu.alert.price}</b>
              </button>
              <button type="button" role="menuitem" className="menu-danger" onClick={() => void deleteAlert(menu.alert!)}>
                🗑️ Xoá alert
              </button>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" onClick={() => void copy(menu.price)}>
                Copy giá <b>{menu.price}</b>
              </button>
              {menu.close !== null && (
                <button type="button" role="menuitem" onClick={() => void copy(menu.close!)}>
                  Copy giá đóng <b>{menu.close}</b>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  openDialog(parseFloat(menu.price));
                }}
              >
                🔔 Đặt alert giá <b>{menu.price}</b>
              </button>
            </>
          )}
        </div>
      )}
      {toast && <div className={`chart-toast${toast.error ? ' error' : ''}`}>{toast.text}</div>}
    </>
  );
}
