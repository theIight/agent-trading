import { create } from 'zustand';
import type { OrderflowSymbolInfo, OrderflowSymbolPatch, OrderflowSymbolsResponse } from '@wca/shared';
import { fetchOrderflowAvailable, fetchOrderflowSymbols, patchOrderflowSymbol } from '../api/client.ts';
import { useAnalysisStore } from './useAnalysisStore.ts';

// Coin theo dõi order flow (bảng ⚙). Poll khi bảng đang mở, và tiếp tục khi đã đóng nếu còn coin đang đo ngưỡng
// để chart nhận coin mới ngay lúc bắt đầu thu.

const POLL_MS = 3000;

/** Coin đang có collector (chart / phân tích dùng được). */
const collecting = (list: readonly OrderflowSymbolInfo[]) => list.filter(s => s.state === 'running' || s.state === 'connecting');
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(s => b.includes(s));

interface State {
  data: OrderflowSymbolsResponse | null;
  /** Mã Binance Futures chọn được (tải khi mở bảng lần đầu). */
  available: string[];
  error: string | null;
  /** Coin đang chờ server nhận thay đổi. */
  busy: string | null;
  open: () => void;
  close: () => void;
  /** true = server đã nhận. */
  change: (symbol: string, patch: OrderflowSymbolPatch) => Promise<boolean>;
}

let opened = false;
let timer: ReturnType<typeof setTimeout> | null = null;
/** Bỏ kết quả poll đã gửi trước lần bật / tắt gần nhất. */
let version = 0;

export const useOrderflowSymbolsStore = create<State>((set, get) => {
  const apply = (data: OrderflowSymbolsResponse) => {
    set({ data });
    const on = collecting(data.symbols);
    const { orderflowSymbols, bookHeatmapSymbols, loadConfig } = useAnalysisStore.getState();
    const same = sameSet(on.map(s => s.symbol), orderflowSymbols) && sameSet(on.filter(s => s.heatmap).map(s => s.symbol), bookHeatmapSymbols);
    if (!same) void loadConfig();
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (opened || get().data?.symbols.some(s => s.state === 'calibrating')) timer = setTimeout(() => void poll(), POLL_MS);
  };
  const poll = async () => {
    const v = version;
    try {
      const data = await fetchOrderflowSymbols();
      if (v === version) {
        apply(data);
        set({ error: null });
      }
    } catch (e) {
      if (v === version) set({ error: (e as Error).message });
    }
    schedule();
  };
  return {
    data: null,
    available: [],
    error: null,
    busy: null,
    open: () => {
      opened = true;
      void poll();
      if (!get().available.length) fetchOrderflowAvailable().then(r => set({ available: r.symbols }), () => undefined);
    },
    close: () => {
      opened = false;
    },
    change: async (symbol, patch) => {
      if (get().busy) return false;
      set({ busy: symbol, error: null });
      version++;
      try {
        apply(await patchOrderflowSymbol(symbol, patch));
        return true;
      } catch (e) {
        set({ error: (e as Error).message });
        return false;
      } finally {
        version++;
        set({ busy: null });
        schedule();
      }
    },
  };
});
