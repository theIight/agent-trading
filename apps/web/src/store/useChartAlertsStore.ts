import { create } from 'zustand';
import type { ChartAlert, ChartAlertPatch } from '@wca/shared';
import { createChartAlert, deleteChartAlert, fetchChartAlerts, updateChartAlert, updateChartAlertPrice } from '../api/client.ts';
import { playAlertSound } from '../chart/sound.ts';

const VISIBLE_KEY = 'wca:showChartAlerts';

/** Đọc trạng thái hiện line alert trên chart (mặc định hiện; localStorage lỗi → hiện). */
export function loadAlertsVisible(): boolean {
  try {
    return localStorage.getItem(VISIBLE_KEY) !== '0';
  } catch {
    return true;
  }
}

function saveAlertsVisible(v: boolean): void {
  try {
    localStorage.setItem(VISIBLE_KEY, v ? '1' : '0');
  } catch {
    // Không lưu được: chỉ mất lựa chọn.
  }
}

interface ChartAlertsState {
  currentSymbol: string | null;
  alerts: ChartAlert[];
  loading: boolean;
  error: string | null;
  dialogPrice: number | null;
  /** Alert đang mở form sửa (null = không sửa). */
  editingAlert: ChartAlert | null;
  toast: { text: string; error?: boolean } | null;
  /** Vẽ line alert trên chart; ẩn chỉ tắt phần vẽ, alert vẫn chạy ở server. */
  visible: boolean;

  setVisible: (visible: boolean) => void;
  setToast: (toast: { text: string; error?: boolean } | null) => void;
  openDialog: (price: number) => void;
  closeDialog: () => void;
  openEdit: (alert: ChartAlert) => void;
  loadAlerts: (symbol: string) => Promise<void>;
  addAlert: (data: {
    symbol: string;
    price: number;
    type: 'once' | 'every';
    color: string;
    opacity: number;
    note?: string;
  }) => Promise<ChartAlert>;
  /** Dời giá: cập nhật ngay trên chart, lỗi → về giá cũ và ném lỗi. */
  moveAlert: (id: string, price: number) => Promise<void>;
  /** Sửa alert (form / đổi màu nhanh); lỗi → tải lại danh sách và ném lỗi. */
  editAlert: (id: string, patch: ChartAlertPatch) => Promise<ChartAlert>;
  removeAlert: (id: string) => Promise<void>;
  onTriggered: (alert: ChartAlert, triggerPrice: number) => void;
}

/** Lượt dời mới nhất của từng alert: bỏ phản hồi của lượt cũ khi kéo liên tiếp. */
const moveSeq = new Map<string, number>();

export const useChartAlertsStore = create<ChartAlertsState>((set, get) => ({
  currentSymbol: null,
  alerts: [],
  loading: false,
  error: null,
  dialogPrice: null,
  editingAlert: null,
  toast: null,
  visible: loadAlertsVisible(),

  setVisible: visible => {
    saveAlertsVisible(visible);
    set({ visible });
  },
  setToast: toast => set({ toast }),
  openDialog: price => set({ dialogPrice: price, editingAlert: null }),
  closeDialog: () => set({ dialogPrice: null, editingAlert: null }),
  openEdit: alert => set({ editingAlert: alert, dialogPrice: null }),

  loadAlerts: async (symbol: string) => {
    set({ currentSymbol: symbol, loading: true, error: null });
    try {
      const alerts = await fetchChartAlerts(symbol);
      if (get().currentSymbol === symbol) {
        set({ alerts, loading: false });
      }
    } catch (err) {
      if (get().currentSymbol === symbol) {
        set({ error: (err as Error).message, loading: false });
      }
    }
  },

  addAlert: async data => {
    const alert = await createChartAlert(data);
    // Đặt alert mới khi đang ẩn → hiện lại để thấy line vừa đặt.
    if (!get().visible) get().setVisible(true);
    if (get().currentSymbol === data.symbol.toUpperCase()) {
      set(s => ({
        alerts: [alert, ...s.alerts.filter(a => a.id !== alert.id)],
      }));
    }
    return alert;
  },

  moveAlert: async (id, price) => {
    const prev = get().alerts.find(a => a.id === id);
    if (!prev) return;
    const seq = (moveSeq.get(id) ?? 0) + 1;
    moveSeq.set(id, seq);
    const put = (alert: ChartAlert) => set(s => ({ alerts: s.alerts.map(a => (a.id === id ? alert : a)) }));
    put({ ...prev, price, triggeredAt: null });
    try {
      const saved = await updateChartAlertPrice(id, price);
      if (moveSeq.get(id) === seq) put(saved);
    } catch (err) {
      if (moveSeq.get(id) === seq) {
        put(prev);
        // Đồng bộ lại với server (alert đã kích hoạt / bị xoá ở tab khác).
        if (get().currentSymbol === prev.symbol) void get().loadAlerts(prev.symbol);
      }
      throw err;
    }
  },

  editAlert: async (id, patch) => {
    try {
      const saved = await updateChartAlert(id, patch);
      set(s => ({ alerts: s.alerts.map(a => (a.id === id ? saved : a)) }));
      return saved;
    } catch (err) {
      const sym = get().currentSymbol;
      if (sym) void get().loadAlerts(sym);
      throw err;
    }
  },

  removeAlert: async (id: string) => {
    await deleteChartAlert(id);
    set(s => ({
      alerts: s.alerts.filter(a => a.id !== id),
    }));
  },

  onTriggered: (alert: ChartAlert, triggerPrice: number) => {
    playAlertSound();
    const typeLabel = alert.type === 'once' ? 'Chỉ 1 lần' : 'Mỗi lần';
    set({
      toast: {
        text: `🔔 Alert ${alert.symbol}: Giá đã chạm ${alert.price} (${typeLabel}, giá khớp: ${triggerPrice})`,
      },
    });

    if (alert.type === 'once') {
      // Bỏ alert 'once' khỏi danh sách active trên chart
      set(s => ({
        alerts: s.alerts.filter(a => a.id !== alert.id),
      }));
    } else {
      // Cập nhật alert 'every'
      set(s => ({
        alerts: s.alerts.map(a => (a.id === alert.id ? alert : a)),
      }));
    }
  },
}));
