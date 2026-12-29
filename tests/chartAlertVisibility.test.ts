import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChartAlert } from '@wca/shared';

const alert: ChartAlert = {
  id: 'a1', symbol: 'BTCUSDT', price: 100, type: 'once', color: '#2962ff', opacity: 1,
  status: 'ACTIVE', createdAt: 1, triggeredAt: null, note: null,
} as ChartAlert;

vi.mock('../apps/web/src/api/client.ts', () => ({
  createChartAlert: vi.fn(async () => alert),
  deleteChartAlert: vi.fn(),
  fetchChartAlerts: vi.fn(async () => []),
  updateChartAlertPrice: vi.fn(),
}));
vi.mock('../apps/web/src/chart/sound.ts', () => ({ playAlertSound: vi.fn(), hexToRgba: (h: string) => h }));

function memoryStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), map: m };
}

async function freshStore() {
  vi.resetModules();
  return (await import('../apps/web/src/store/useChartAlertsStore.ts'));
}

describe('ẩn / hiện line alert trên chart', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('mặc định hiện; ẩn ghi localStorage, khởi tạo lại đọc đúng', async () => {
    const ls = memoryStorage();
    vi.stubGlobal('localStorage', ls);
    let { useChartAlertsStore } = await freshStore();
    expect(useChartAlertsStore.getState().visible).toBe(true);
    useChartAlertsStore.getState().setVisible(false);
    expect(ls.map.get('wca:showChartAlerts')).toBe('0');
    ({ useChartAlertsStore } = await freshStore());
    expect(useChartAlertsStore.getState().visible).toBe(false);
  });

  it('localStorage ném lỗi → vẫn hiện, setVisible không lỗi', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    });
    const { useChartAlertsStore, loadAlertsVisible } = await freshStore();
    expect(loadAlertsVisible()).toBe(true);
    expect(() => useChartAlertsStore.getState().setVisible(false)).not.toThrow();
    expect(useChartAlertsStore.getState().visible).toBe(false);
  });

  it('đặt alert mới khi đang ẩn → tự hiện lại', async () => {
    vi.stubGlobal('localStorage', memoryStorage({ 'wca:showChartAlerts': '0' }));
    const { useChartAlertsStore } = await freshStore();
    expect(useChartAlertsStore.getState().visible).toBe(false);
    await useChartAlertsStore.getState().addAlert({ symbol: 'BTCUSDT', price: 100, type: 'once', color: '#2962ff', opacity: 1 });
    expect(useChartAlertsStore.getState().visible).toBe(true);
  });
});
