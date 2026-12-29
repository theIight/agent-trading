import { useEffect, useState } from 'react';
import type { RefinedExitReason, RefinedPerformanceSummary, RefinedSkipReason, RefinedTrade, RefinedTradeStatus } from '@wca/shared';
import { fetchRefinedTrades } from '../api/client.ts';

// Tab "Entry tinh chỉnh (shadow)" trong modal hiệu quả setup: nến đảo chiều 1m, 70% @2R + 15% @5R + 15% → TP cuối.

const fmtPrice = (p?: number) => (p === undefined ? '—' : p.toLocaleString('en-US', { maximumFractionDigits: p >= 1000 ? 1 : 6 }));
const fmtDateTime = (sec?: number) =>
  sec ? new Date(sec * 1000).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const signed = (x: number, d = 2) => `${x >= 0 ? '+' : ''}${x.toFixed(d)}`;

const STATUS_LABEL: Record<RefinedTradeStatus, { label: string; cls: string }> = {
  WATCHING: { label: 'Đang canh nến', cls: 'running' },
  OPEN: { label: 'Đang chạy', cls: 'running' },
  RUNNER: { label: 'Đã chốt một phần', cls: 'partial' },
  CLOSED: { label: 'Đã đóng', cls: 'win' },
  SKIPPED: { label: 'Không vào', cls: 'loss' },
};
const SKIP_LABEL: Record<RefinedSkipReason, string> = {
  SL_FIRST: 'chạm SL gốc trước',
  MISSED_TP1: 'chạm TP1 gốc trước',
  TIMEOUT: 'hết thời gian chờ',
  LOW_RR: 'R:R tới TP1 < 1',
  MIN_SL: 'SL quá hẹp',
};
const EXIT_LABEL: Record<RefinedExitReason, string> = {
  SL: 'chạm SL',
  BE: 'runner hoà vốn',
  TARGET_FULL: 'chốt hết tại mục tiêu',
  RUNNER_TP: 'runner chạm TP cuối',
  TIMEOUT: 'hết 72h',
};

const pct = (w: number) => `${Math.round(w * 100)}%`;
/** Tỉ trọng đã chốt của lệnh đang chạy runner. */
const takenWeight = (t: RefinedTrade) => (t.targetWeight ?? 1) + (t.midAt !== undefined ? (t.midWeight ?? 0) : 0);
/** Các nấc chốt: 2R · nấc giữa (nếu có) · TP cuối. */
function targetsText(t: RefinedTrade): string {
  const w = t.targetWeight ?? 1;
  const mid = t.midTarget !== undefined ? (t.midWeight ?? 0) : 0;
  const parts = [`${pct(w)} @ ${fmtPrice(t.target1)} (${t.targetR}R)`];
  if (mid > 0) parts.push(`${pct(mid)} @ ${fmtPrice(t.midTarget)} (${t.midR}R)`);
  if (t.runnerTarget !== undefined && 1 - w - mid > 1e-9) parts.push(`${pct(1 - w - mid)} → ${fmtPrice(t.runnerTarget)} (${t.runnerR?.toFixed(1)}R)`);
  return parts.join(' · ');
}

export function RefinedTradesView({ symbol }: { symbol?: string }) {
  const [data, setData] = useState<{ trades: RefinedTrade[]; summary: RefinedPerformanceSummary } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchRefinedTrades(symbol)
      .then(d => alive && setData(d))
      .catch(err => console.error('Lỗi tải entry tinh chỉnh:', err))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [symbol]);

  const s = data?.summary;
  const skipped = s ? Object.entries(s.skippedByReason).map(([k, v]) => `${SKIP_LABEL[k as RefinedSkipReason]} ${v}`) : [];

  return (
    <>
      {s && (
        <div className="setup-perf-grid refined">
          <div className="perf-card">
            <div className="perf-label">Tổng lãi (đã trừ phí)</div>
            <div className={`perf-value ${!s.closed ? '' : s.totalR >= 0 ? 'up' : 'down'}`}>{signed(s.totalR)}R</div>
            <div className="perf-sub muted">
              TB {signed(s.avgR)}R/lệnh · bỏ top 3: {s.avgRExTop3 === null ? '—' : `${signed(s.avgRExTop3)}R/lệnh`}
            </div>
          </div>
          <div className="perf-card">
            <div className="perf-label">Tỉ lệ thắng</div>
            <div className={`perf-value ${!s.closed ? '' : s.winRate >= 40 ? 'up' : 'down'}`}>{s.winRate}%</div>
            <div className="perf-sub muted">
              {s.wins} thắng / {s.losses} thua ({s.closed} lệnh đã đóng)
            </div>
          </div>
          <div className="perf-card">
            <div className="perf-label">Profit factor · Max DD</div>
            <div className="perf-value">
              {s.profitFactor ?? '—'} · {s.maxDrawdownR}R
            </div>
            <div className="perf-sub muted">
              Đang canh {s.watching} · đang chạy {s.open}
            </div>
          </div>
          <div className="perf-card">
            <div className="perf-label">Không vào</div>
            <div className="perf-value">{s.skipped}</div>
            <div className="perf-sub muted">{skipped.length ? skipped.join(' · ') : `trên ${s.sessions} setup khớp entry`}</div>
          </div>
        </div>
      )}
      <div className="refined-note muted">
        Chế độ shadow: sau khi setup khớp vùng entry, chờ nến 1m đóng theo hướng lệnh có râu chạm vùng → vào ở giá đóng, SL đáy/đỉnh nến ±0.02%. Chốt 70% tại 2R, dời SL về entry,
        15% tại 5R, 15% chạy tới TP cuối (lệnh cũ: 30% tới TP cuối). Không ảnh hưởng setup gốc.
      </div>
      <div className="history-table-container">
        {loading ? (
          <div className="loading-state muted">Đang tải...</div>
        ) : !data?.trades.length ? (
          <div className="empty-state muted">Chưa có setup nào khớp entry kể từ khi bật entry tinh chỉnh.</div>
        ) : (
          <table className="setup-history-table">
            <thead>
              <tr>
                <th>Khớp vùng</th>
                <th>Cặp & Chiều</th>
                <th>Entry tinh chỉnh</th>
                <th>SL / Mục tiêu</th>
                <th>Trạng thái</th>
                <th>R thực tế</th>
                <th>Thoát</th>
              </tr>
            </thead>
            <tbody>
              {data.trades.map(t => {
                const st = STATUS_LABEL[t.status];
                const cls = t.status === 'CLOSED' ? ((t.realizedR ?? 0) > 0 ? 'win' : 'loss') : st.cls;
                return (
                  <tr key={t.alertId}>
                    <td className="time-col">{fmtDateTime(t.startedAt)}</td>
                    <td>
                      <b>{t.symbol}</b> <span className={t.direction === 'LONG' ? 'up' : 'down'}>{t.direction}</span>
                    </td>
                    <td>
                      {t.entryPrice !== undefined ? (
                        <>
                          <b>{fmtPrice(t.entryPrice)}</b>
                          <div className="time-col">{fmtDateTime(t.entryAt)}</div>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="levels-col">
                      {t.stopLoss !== undefined ? (
                        <>
                          <span className="down">
                            SL: {fmtPrice(t.stopLoss)} ({t.riskPct?.toFixed(2)}%)
                          </span>
                          <br />
                          <span className="up">
                            {targetsText(t)}
                          </span>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      <span className={`outcome-badge ${cls}`}>{t.status === 'RUNNER' ? `Đã chốt ${pct(takenWeight(t))}` : st.label}</span>
                      {(t.exitReason || t.skippedReason) && (
                        <div className="hit-tps-note muted">{t.exitReason ? EXIT_LABEL[t.exitReason] : SKIP_LABEL[t.skippedReason!]}</div>
                      )}
                    </td>
                    <td>
                      {t.realizedR !== undefined ? (
                        <b className={t.realizedR >= 0 ? 'up' : 'down'}>
                          {signed(t.realizedR)}R{t.pnlPct !== undefined && <span className="muted"> ({signed(t.pnlPct)}%)</span>}
                        </b>
                      ) : t.status === 'RUNNER' ? (
                        <span className="muted">≥ {signed(t.grossR ?? 0)}R</span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="time-col">{t.status === 'CLOSED' ? fmtDateTime(t.exitAt) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
