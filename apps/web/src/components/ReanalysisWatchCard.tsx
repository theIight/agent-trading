import { useEffect, useState } from 'react';
import {
  describeWatchTrigger,
  REANALYSIS_MAX_RUNS,
  reanalysisTtlSec,
  sortTopDown,
  type AnalysisRecord,
  type ReanalysisWatch,
  type ReconsiderTrigger,
  type Timeframe,
} from '@wca/shared';
import { armReanalysisWatch, cancelReanalysisWatch, fetchReanalysisWatch } from '../api/client.ts';
import { onReanalysisWatchEvent, useAnalysisStore } from '../store/useAnalysisStore.ts';

const fmtAt = (sec: number) =>
  new Date(sec * 1000).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });

const AUTO_KEY = 'wca:reanalysisAuto';
const loadAuto = () => {
  try {
    return localStorage.getItem(AUTO_KEY) !== '0';
  } catch {
    return true;
  }
};

const ENDED: Partial<Record<ReanalysisWatch['status'], string>> = {
  EXPIRED: '⌛ Hết hạn canh, chưa điều kiện nào khớp',
  CANCELED: '✖ Đã huỷ canh',
  REPLACED: '↻ Đã thay bằng phiên canh mới cùng mã và khung',
};

/** Nút "Canh & phân tích lại" dưới "Xem lại khi" của kết quả Đứng ngoài. */
export function ReanalysisWatchCard({ record, triggers }: { record: AnalysisRecord; triggers: ReconsiderTrigger[] }) {
  const openAnalysis = useAnalysisStore(s => s.openAnalysis);
  const [watch, setWatch] = useState<ReanalysisWatch | null>(null);
  const [autoPref, setAutoPref] = useState(loadAuto);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = record.id;

  useEffect(() => {
    let alive = true;
    // Sự kiện SSE tới trước khi tải xong thì mới hơn → không ghi đè.
    let live = false;
    fetchReanalysisWatch(id)
      .then(w => alive && !live && setWatch(w))
      .catch(() => {});
    const off = onReanalysisWatchEvent(w => {
      if (w.analysisId !== id) return;
      live = true;
      setWatch(w);
    });
    return () => {
      alive = false;
      off();
    };
  }, [id]);

  const act = async (fn: () => Promise<ReanalysisWatch>) => {
    setBusy(true);
    setError(null);
    try {
      setWatch(await fn());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!triggers.length) {
    return (
      <div className="rewatch">
        <button type="button" disabled>
          👁 Canh &amp; phân tích lại
        </button>
        <div className="muted note">Kết quả này không có điều kiện canh được. Phân tích lại một lần để có.</div>
      </div>
    );
  }

  const status = watch?.status;
  const running = status === 'ARMED' || status === 'FIRED' || status === 'DONE';
  const active = status === 'ARMED' || status === 'FIRED';
  const auto = active ? watch!.autoContinue : autoPref;
  const setAuto = (on: boolean) => {
    setAutoPref(on);
    try {
      localStorage.setItem(AUTO_KEY, on ? '1' : '0');
    } catch {
      /* private mode */
    }
    if (active) void act(() => armReanalysisWatch(id, on));
  };
  const cancel = () => void act(() => cancelReanalysisWatch(id));
  const run = watch?.autoContinue ? ` · lần ${watch.runNo}/${REANALYSIS_MAX_RUNS}` : '';
  const fired = watch?.firedTrigger;
  const tfs = sortTopDown(record.tfs as Timeframe[]).join(' → ');
  const days = reanalysisTtlSec(record.primaryTf as Timeframe) / 86_400;
  return (
    <div className="rewatch">
      <ul>
        {triggers.map((t, i) => (
          <li key={i} className={fired === i ? 'hit' : ''} title={t.note || undefined}>
            {fired === i ? '✅ ' : ''}
            {describeWatchTrigger(t)}
          </li>
        ))}
      </ul>
      {status === 'ARMED' && (
        <div className="alert-line armed rewatch-row">
          <span>👁 Đang canh{run} · tới {fmtAt(watch!.expiresAt)}</span>
          <button type="button" disabled={busy} onClick={cancel}>
            Huỷ
          </button>
        </div>
      )}
      {status === 'FIRED' && (
        <div className="alert-line triggered rewatch-row">
          <span>
            ✅ Đã khớp {fmtAt(watch!.firedAt!)}
            {run} · {watch!.retryAt ? `${watch!.note ?? 'đang chờ'} · chạy lúc ${fmtAt(watch!.retryAt)}` : 'đang phân tích lại…'}
          </span>
          {watch!.retryAt && (
            <button type="button" disabled={busy} onClick={cancel}>
              Huỷ
            </button>
          )}
        </div>
      )}
      {status === 'DONE' && (
        <div className="alert-line triggered rewatch-row">
          <span>
            ✅ Đã khớp {fmtAt(watch!.firedAt!)}
            {watch!.note && ` · ${watch!.note}`}
          </span>
          <button type="button" onClick={() => void openAnalysis(watch!.newAnalysisId!)}>
            Xem phân tích mới
          </button>
        </div>
      )}
      {status === 'FAILED' && <div className="alert-line sl-hit">⚠ Đã khớp nhưng phân tích lại lỗi: {watch!.note}</div>}
      {status && ENDED[status] && <div className="alert-line canceled">{ENDED[status]}</div>}
      {!running && (
        <button type="button" disabled={busy} onClick={() => void act(() => armReanalysisWatch(id, autoPref))}>
          👁 Canh &amp; phân tích lại
        </button>
      )}
      {status !== 'DONE' && (
        <label className="check" title="Phân tích lại xong vẫn Đứng ngoài thì tự canh tiếp bằng điều kiện mới, tới khi có setup">
          <input type="checkbox" checked={auto} disabled={busy} onChange={e => setAuto(e.target.checked)} />
          Tự canh tiếp
        </label>
      )}
      <div className="muted note">
        Khớp một điều kiện → phân tích lại {auto ? `tối đa ${REANALYSIS_MAX_RUNS} lần tới khi có setup` : '1 lần'}, khung {tfs}
        {!running && ` · canh ${days === 1 ? '24 giờ' : `${days} ngày`}`}
      </div>
      {error && <div className="alert-line sl-hit">{error}</div>}
    </div>
  );
}
