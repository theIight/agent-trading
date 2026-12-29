import type { ReactNode } from 'react';
import type { DrawingTool } from '../drawing/model.ts';
import { useDrawingsStore } from '../store/useDrawingsStore.ts';

const svg = (children: ReactNode) => (
  <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
    {children}
  </svg>
);

const TOOLS: { tool: DrawingTool; label: string; icon: ReactNode }[] = [
  {
    tool: 'cursor',
    label: 'Con trỏ (Esc)',
    icon: svg(<path d="M5 3l10 6-4.5 1.2L13 16l-2 1-2.5-5.7L5 15z" />),
  },
  {
    tool: 'hline',
    label: 'Đường ngang',
    icon: svg(
      <>
        <path d="M2 10h16" />
        <circle cx="10" cy="10" r="1.6" fill="currentColor" />
      </>,
    ),
  },
  {
    tool: 'trend',
    label: 'Trendline',
    icon: svg(
      <>
        <path d="M4 16L16 4" />
        <circle cx="4" cy="16" r="1.6" fill="currentColor" />
        <circle cx="16" cy="4" r="1.6" fill="currentColor" />
      </>,
    ),
  },
  {
    tool: 'ray',
    label: 'Ray (tia)',
    icon: svg(
      <>
        <path d="M4 16L19 1" />
        <circle cx="4" cy="16" r="1.6" fill="currentColor" />
        <circle cx="11" cy="9" r="1.6" fill="currentColor" />
      </>,
    ),
  },
  {
    tool: 'rect',
    label: 'Hộp chữ nhật',
    icon: svg(<rect x="3" y="5" width="14" height="10" rx="1" />),
  },
  {
    tool: 'brush',
    label: 'Brush (giữ chuột để vẽ)',
    icon: svg(<path d="M3 14c2-4 4 1 6-2s2-6 4-6 2 5 4 3" />),
  },
  {
    tool: 'long',
    label: 'Long position',
    icon: svg(
      <>
        <rect x="3" y="3" width="14" height="7" fill="#26a69a" fillOpacity="0.35" stroke="none" />
        <rect x="3" y="10" width="14" height="5" fill="#ef5350" fillOpacity="0.35" stroke="none" />
        <path d="M3 10h14M10 8V4M8 6l2-2 2 2" />
      </>,
    ),
  },
  {
    tool: 'short',
    label: 'Short position',
    icon: svg(
      <>
        <rect x="3" y="5" width="14" height="5" fill="#ef5350" fillOpacity="0.35" stroke="none" />
        <rect x="3" y="10" width="14" height="7" fill="#26a69a" fillOpacity="0.35" stroke="none" />
        <path d="M3 10h14M10 12v4M8 14l2 2 2-2" />
      </>,
    ),
  },
  {
    tool: 'priceRange',
    label: 'Price range (đo khoảng giá)',
    icon: svg(<path d="M4 4h12M4 16h12M10 6v8M7.5 8.5L10 6l2.5 2.5M7.5 11.5L10 14l2.5-2.5" />),
  },
];

/** Thanh công cụ vẽ dọc ở mép trái chart (desktop). */
export function DrawingToolbar({ symbol }: { symbol: string }) {
  const { tool, magnet, visible, lockAll, setTool, toggleMagnet, toggleVisible, toggleLockAll, clear, undo, redo } = useDrawingsStore();
  const k = symbol.toUpperCase();
  const count = useDrawingsStore(s => s.all[k]?.length ?? 0);
  const lockedCount = useDrawingsStore(s => s.all[k]?.filter(d => d.locked).length ?? 0);
  const canUndo = useDrawingsStore(s => (s.history[k]?.past.length ?? 0) > 0);
  const canRedo = useDrawingsStore(s => (s.history[k]?.future.length ?? 0) > 0);
  return (
    <div className="drawing-toolbar" role="toolbar" aria-label="Công cụ vẽ">
      {TOOLS.map(t => (
        <button
          key={t.tool}
          type="button"
          className={tool === t.tool ? 'active' : ''}
          title={t.label}
          aria-label={t.label}
          aria-pressed={tool === t.tool}
          onClick={() => setTool(tool === t.tool ? 'cursor' : t.tool)}
        >
          {t.icon}
        </button>
      ))}
      <span className="sep" />
      <button type="button" title="Hoàn tác (Ctrl+Z)" aria-label="Hoàn tác" disabled={!canUndo} onClick={() => undo(symbol)}>
        {svg(<path d="M7 5L3 9l4 4M3 9h9a5 5 0 010 10h-2" />)}
      </button>
      <button type="button" title="Làm lại (Ctrl+Shift+Z / Ctrl+Y)" aria-label="Làm lại" disabled={!canRedo} onClick={() => redo(symbol)}>
        {svg(<path d="M13 5l4 4-4 4M17 9H8a5 5 0 000 10h2" />)}
      </button>
      <span className="sep" />
      <button
        type="button"
        className={magnet ? 'active' : ''}
        title="Nam châm: bắt giá vào O/H/L/C của nến"
        aria-label="Nam châm"
        aria-pressed={magnet}
        onClick={toggleMagnet}
      >
        {svg(<path d="M5 3v7a5 5 0 0010 0V3h-3v7a2 2 0 01-4 0V3z" />)}
      </button>
      <button
        type="button"
        className={visible ? '' : 'active'}
        title={visible ? 'Ẩn hình vẽ' : 'Hiện hình vẽ'}
        aria-label={visible ? 'Ẩn hình vẽ' : 'Hiện hình vẽ'}
        aria-pressed={!visible}
        onClick={toggleVisible}
      >
        {visible
          ? svg(
              <>
                <path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" />
                <circle cx="10" cy="10" r="2.2" />
              </>,
            )
          : svg(
              <>
                <path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" />
                <path d="M3 17L17 3" />
              </>,
            )}
      </button>
      <button
        type="button"
        className={lockAll ? 'active' : ''}
        title={lockAll ? 'Mở khoá tất cả hình vẽ' : 'Khoá tất cả hình vẽ (không kéo được)'}
        aria-label="Khoá tất cả hình vẽ"
        aria-pressed={lockAll}
        onClick={toggleLockAll}
      >
        {svg(
          <>
            <rect x="4.5" y="9" width="11" height="8" rx="1.5" />
            <path d={lockAll ? 'M7 9V6.5a3 3 0 016 0V9' : 'M7 9V6.5a3 3 0 015.8-1'} />
          </>,
        )}
      </button>
      <button
        type="button"
        title={`Xoá tất cả hình vẽ của ${symbol}`}
        aria-label="Xoá tất cả hình vẽ"
        disabled={count === 0}
        onClick={() => {
          const locked = lockedCount ? ` (gồm ${lockedCount} hình đang khoá)` : '';
          if (window.confirm(`Xoá ${count} hình vẽ của ${symbol}${locked}? Có thể hoàn tác bằng Ctrl+Z.`)) clear(symbol);
        }}
      >
        {svg(<path d="M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11" />)}
      </button>
    </div>
  );
}
