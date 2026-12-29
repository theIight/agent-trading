import { create } from 'zustand';
import { emptyHistory, pushHistory, redoHistory, undoHistory, type DrawingHistory } from '../drawing/history.ts';
import {
  isLocked,
  MAX_DRAWINGS_PER_SYMBOL,
  newDrawingId,
  sanitizeDrawings,
  type Drawing,
  type DrawingTool,
  type DrawingsBySymbol,
} from '../drawing/model.ts';
import { useChartAlertsStore } from './useChartAlertsStore.ts';

// Hình vẽ tay theo symbol (dùng chung mọi khung), lưu localStorage theo trình duyệt.

const KEY = 'wca:drawings:v1';
const VISIBLE_KEY = 'wca:drawingsVisible';
const MAGNET_KEY = 'wca:drawingsMagnet';
const LOCK_ALL_KEY = 'wca:drawingsLocked';

function load(): DrawingsBySymbol {
  try {
    const raw = localStorage.getItem(KEY);
    return sanitizeDrawings(raw ? JSON.parse(raw) : {});
  } catch {
    return {};
  }
}

function loadFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function saveFlag(key: string, v: boolean): void {
  try {
    localStorage.setItem(key, v ? '1' : '0');
  } catch {
    // Không lưu được: chỉ mất lựa chọn.
  }
}

function save(all: DrawingsBySymbol): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    useChartAlertsStore.getState().setToast({ text: 'Không lưu được hình vẽ (bộ nhớ trình duyệt đầy hoặc bị chặn)', error: true });
  }
}

/** Thêm hình; quá giới hạn → bỏ hình cũ nhất. */
export function appendDrawing(list: readonly Drawing[], d: Drawing, max = MAX_DRAWINGS_PER_SYMBOL): Drawing[] {
  return [...list, d].slice(-max);
}

interface DrawingsState {
  all: DrawingsBySymbol;
  /** Hoàn tác / làm lại theo symbol (chỉ trong bộ nhớ). */
  history: Record<string, DrawingHistory>;
  /** Hình đã copy (clipboard nội bộ của tab). */
  clipboard: Drawing | null;
  /** Số lần đã paste bản copy hiện tại (mỗi lần dời thêm). */
  pasteCount: number;
  tool: DrawingTool;
  magnet: boolean;
  visible: boolean;
  /** Khoá tất cả: không kéo được hình nào. */
  lockAll: boolean;
  selectedId: string | null;
  setTool: (tool: DrawingTool) => void;
  toggleMagnet: () => void;
  toggleVisible: () => void;
  toggleLockAll: () => void;
  select: (id: string | null) => void;
  add: (symbol: string, d: Drawing) => void;
  update: (symbol: string, d: Drawing) => void;
  remove: (symbol: string, id: string) => void;
  /** Xoá hình đang chọn bằng phím; hình khoá → không xoá, trả 'locked'. */
  deleteSelected: (symbol: string) => 'removed' | 'locked' | null;
  clear: (symbol: string) => void;
  toggleLock: (symbol: string, id: string) => void;
  undo: (symbol: string) => boolean;
  redo: (symbol: string) => boolean;
  copy: (d: Drawing) => void;
  /** Dán bản copy: `place(bản copy, lần paste thứ n)` trả hình đã dời; id mới, không khoá, được chọn. */
  paste: (symbol: string, place: (d: Drawing, n: number) => Drawing | null) => Drawing | null;
}

const key = (symbol: string) => symbol.toUpperCase();

export const useDrawingsStore = create<DrawingsState>((set, get) => {
  /** Lưu danh sách mới của symbol; `record` → ghi bước hoàn tác (trạng thái trước). */
  const commit = (symbol: string, list: readonly Drawing[], record = true) => {
    const k = key(symbol);
    const before = get().all[k] ?? [];
    const all = { ...get().all };
    if (list.length) all[k] = [...list];
    else delete all[k];
    save(all);
    const patch: Partial<DrawingsState> = { all };
    if (record) patch.history = { ...get().history, [k]: pushHistory(get().history[k] ?? emptyHistory(), before) };
    const sel = get().selectedId;
    if (sel && !list.some(d => d.id === sel)) patch.selectedId = null;
    set(patch);
  };
  const listOf = (symbol: string) => get().all[key(symbol)] ?? [];
  const travel = (symbol: string, dir: 'undo' | 'redo') => {
    const k = key(symbol);
    const h = get().history[k];
    if (!h) return false;
    const r = (dir === 'undo' ? undoHistory : redoHistory)(h, listOf(symbol));
    if (!r) return false;
    commit(symbol, r.list, false);
    set({ history: { ...get().history, [k]: r.history } });
    return true;
  };
  return {
    all: load(),
    history: {},
    clipboard: null,
    pasteCount: 0,
    tool: 'cursor',
    magnet: loadFlag(MAGNET_KEY, false),
    visible: loadFlag(VISIBLE_KEY, true),
    lockAll: loadFlag(LOCK_ALL_KEY, false),
    selectedId: null,
    setTool: tool => {
      // Chọn công cụ khi đang ẩn hình vẽ → hiện lại.
      if (tool !== 'cursor' && !get().visible) {
        saveFlag(VISIBLE_KEY, true);
        set({ visible: true });
      }
      set({ tool, selectedId: tool === 'cursor' ? get().selectedId : null });
    },
    toggleMagnet: () => {
      const magnet = !get().magnet;
      saveFlag(MAGNET_KEY, magnet);
      set({ magnet });
    },
    toggleVisible: () => {
      const visible = !get().visible;
      saveFlag(VISIBLE_KEY, visible);
      set({ visible, selectedId: null, tool: visible ? get().tool : 'cursor' });
    },
    toggleLockAll: () => {
      const lockAll = !get().lockAll;
      saveFlag(LOCK_ALL_KEY, lockAll);
      set({ lockAll });
    },
    select: id => {
      if (id !== get().selectedId) set({ selectedId: id });
    },
    add: (symbol, d) => commit(symbol, appendDrawing(listOf(symbol), d)),
    update: (symbol, d) => commit(symbol, listOf(symbol).map(x => (x.id === d.id ? d : x))),
    remove: (symbol, id) =>
      commit(
        symbol,
        listOf(symbol).filter(x => x.id !== id),
      ),
    deleteSelected: symbol => {
      const d = listOf(symbol).find(x => x.id === get().selectedId);
      if (!d) return null;
      if (isLocked(d, get().lockAll)) return 'locked';
      get().remove(symbol, d.id);
      return 'removed';
    },
    clear: symbol => {
      if (listOf(symbol).length) commit(symbol, []);
      set({ selectedId: null });
    },
    toggleLock: (symbol, id) => {
      const d = listOf(symbol).find(x => x.id === id);
      if (!d) return;
      const next: Drawing = { ...d };
      if (d.locked) delete next.locked;
      else next.locked = true;
      get().update(symbol, next);
    },
    undo: symbol => travel(symbol, 'undo'),
    redo: symbol => travel(symbol, 'redo'),
    copy: d => set({ clipboard: d, pasteCount: 0 }),
    paste: (symbol, place) => {
      const { clipboard, pasteCount } = get();
      if (!clipboard) return null;
      const n = pasteCount + 1;
      const placed = place(clipboard, n);
      if (!placed) return null;
      const d: Drawing = { ...placed, id: newDrawingId(), createdAt: Date.now() };
      delete d.locked;
      get().add(symbol, d);
      set({ pasteCount: n, selectedId: d.id, tool: 'cursor' });
      return d;
    },
  };
});
