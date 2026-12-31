import { useEffect, useState, type FormEvent } from 'react';
import { normalizeSymbol, type OrderflowSymbolInfo } from '@wca/shared';
import { useAppStore } from '../store/useAppStore.ts';
import { useOrderflowSymbolsStore } from '../store/useOrderflowSymbolsStore.ts';

// Bảng ⚙ → "Order flow": chọn coin server thu sổ lệnh. Áp dụng cho mọi trình duyệt, không cần restart.

const STATE_LABEL: Record<OrderflowSymbolInfo['state'], string> = {
  off: 'tắt',
  calibrating: 'đang đo ngưỡng…',
  connecting: 'đang kết nối…',
  running: 'đang chạy',
  error: 'lỗi',
};

function fmtHistory(min: number): string {
  if (min <= 0) return 'chưa có dữ liệu';
  if (min < 60) return `${min} phút`;
  return min < 48 * 60 ? `${Math.round(min / 60)} giờ` : `${Math.round(min / 1440)} ngày`;
}

function SymbolRow({ info }: { info: OrderflowSymbolInfo }) {
  const { busy, change } = useOrderflowSymbolsStore();
  const [confirm, setConfirm] = useState(false);
  const { symbol, state } = info;
  const off = async () => {
    await change(symbol, { enabled: false });
    setConfirm(false);
  };
  return (
    <li>
      <div className="of-row">
      <label className="of-sym">
        <input
          type="checkbox"
          checked={info.enabled}
          disabled={busy !== null}
          onChange={() => (info.enabled ? setConfirm(c => !c) : void change(symbol, { enabled: true }))}
        />
        <b>{symbol}</b>
        <span className={`of-state ${state}`}>{STATE_LABEL[state]}</span>
        {state !== 'calibrating' && state !== 'error' && <small className="muted">{fmtHistory(info.historyMin)}</small>}
      </label>
      {info.enabled && (
        <label className="of-heat" title="Ghi và hiện heatmap sổ lệnh trên chart (lịch sử tối đa 30 ngày)">
          <input
            type="checkbox"
            aria-label={`Heatmap ${symbol}`}
            checked={info.heatmap}
            disabled={busy !== null}
            onChange={e => void change(symbol, { heatmap: e.target.checked })}
          />
          Heatmap
        </label>
      )}
      </div>
      {info.error && (
        <small className="of-error">
          {info.error}{' '}
          {state === 'error' && (
            <button type="button" className="link-btn" disabled={busy !== null} onClick={() => void change(symbol, { enabled: true })}>
              Thử lại
            </button>
          )}
        </small>
      )}
      {confirm && info.enabled && (
        <div className="of-confirm" role="alertdialog" aria-label={`Tắt order flow ${symbol}`}>
          <span>
            Ngừng thu ngay. Phân tích mới của {symbol} không có order flow, alert giá báo chậm hơn. Dữ liệu cũ tự hết hạn.
            {info.watches > 0 && ` ${info.watches} phiên canh & phân tích lại đang dùng order flow của coin này sẽ chạy không có order flow.`}
          </span>
          <span className="of-confirm-actions">
            <button type="button" className="chip" disabled={busy !== null} onClick={() => void off()}>
              Tắt {symbol}
            </button>
            <button type="button" className="chip ghost" onClick={() => setConfirm(false)}>
              Giữ lại
            </button>
          </span>
        </div>
      )}
    </li>
  );
}

export function OrderflowSymbolsSection() {
  const { data, available, error, busy, open, close, change } = useOrderflowSymbolsStore();
  const current = useAppStore(s => s.symbol);
  const [draft, setDraft] = useState('');
  useEffect(() => {
    open();
    return close;
  }, [open, close]);

  const enabled = new Set(data?.symbols.filter(s => s.enabled).map(s => s.symbol));
  const full = data !== null && enabled.size >= data.max;
  const known = data?.symbols.some(s => s.symbol === current) || available.includes(current);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const symbol = normalizeSymbol(draft);
    if (symbol && (await change(symbol, { enabled: true }))) setDraft('');
  };

  return (
    <div className="settings-row of-symbols">
      <span>
        Order flow: coin theo dõi{' '}
        {data && (
          <small className="muted">
            ({enabled.size}/{data.max})
          </small>
        )}
      </span>
      {data && (
        <ul>
          {data.symbols.map(s => (
            <SymbolRow key={s.symbol} info={s} />
          ))}
        </ul>
      )}
      <form className="settings-ctrl" onSubmit={e => void add(e)}>
        <input
          type="text"
          list="of-available"
          aria-label="Thêm coin theo dõi order flow"
          placeholder="Thêm coin, vd ADAUSDT"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          disabled={full}
          onChange={e => setDraft(e.target.value.toUpperCase())}
        />
        <datalist id="of-available">
          {available.filter(s => !enabled.has(s)).map(s => (
            <option key={s} value={s} />
          ))}
        </datalist>
        <button type="submit" className="chip" disabled={full || busy !== null || !draft.trim()}>
          Thêm
        </button>
      </form>
      {data && !full && known && !enabled.has(current) && (
        <button type="button" className="chip ghost" disabled={busy !== null} onClick={() => void change(current, { enabled: true })}>
          + Theo dõi {current} đang xem
        </button>
      )}
      {full && <small className="muted">Đã đủ {data.max} coin, tắt bớt để thêm coin khác.</small>}
      {error && <small className="of-error" role="alert">{error}</small>}
      {data && (
        <small className="muted">
          Lưu ở server, áp dụng ngay. Coin mới cần vài giây tới một phút để đo ngưỡng; giữ {fmtHistory(data.retainH * 60)} dữ liệu.
        </small>
      )}
    </div>
  );
}
