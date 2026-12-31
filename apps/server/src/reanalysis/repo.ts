import type { AnalysisRecord, ReanalysisWatch, ReanalysisWatchStatus, ReconsiderTrigger } from '@wca/shared';
import type { Db } from '../db/index.ts';

interface Row {
  id: number;
  analysis_id: string;
  symbol: string;
  primary_tf: string;
  tfs: string;
  triggers: string;
  checked_until: string;
  status: ReanalysisWatchStatus;
  status_at: number;
  active_at: number;
  expires_at: number;
  fired_at: number | null;
  fired_trigger: number | null;
  fired_price: number | null;
  new_analysis_id: string | null;
  retry_at: number | null;
  retried: number;
  auto_continue: number;
  run_no: number;
  not_before: number | null;
  note: string | null;
}

/** Phiên canh kèm trạng thái nội bộ của server. */
export interface StoredWatch extends ReanalysisWatch {
  /** open time nến cuối đã xét của từng điều kiện (cùng thứ tự `triggers`). */
  checkedUntil: (number | null)[];
  /** Đã dùng lượt chạy lại sau hạn mức. */
  retried: boolean;
  /** Khớp trước giờ này thì chờ tới đây mới chạy (giãn cách trong chuỗi). */
  notBefore?: number;
}

function toWatch(r: Row): StoredWatch {
  return {
    id: r.id,
    analysisId: r.analysis_id,
    symbol: r.symbol,
    primaryTf: r.primary_tf,
    tfs: JSON.parse(r.tfs) as string[],
    triggers: JSON.parse(r.triggers) as ReconsiderTrigger[],
    status: r.status,
    statusAt: r.status_at,
    activeAt: r.active_at,
    expiresAt: r.expires_at,
    ...(r.fired_at !== null ? { firedAt: r.fired_at } : {}),
    ...(r.fired_trigger !== null ? { firedTrigger: r.fired_trigger } : {}),
    ...(r.fired_price !== null ? { firedPrice: r.fired_price } : {}),
    ...(r.new_analysis_id !== null ? { newAnalysisId: r.new_analysis_id } : {}),
    ...(r.retry_at !== null ? { retryAt: r.retry_at } : {}),
    ...(r.note !== null ? { note: r.note } : {}),
    checkedUntil: JSON.parse(r.checked_until) as (number | null)[],
    retried: r.retried === 1,
    autoContinue: r.auto_continue === 1,
    runNo: r.run_no,
    ...(r.not_before !== null ? { notBefore: r.not_before } : {}),
  };
}

/** Bỏ trạng thái nội bộ trước khi gửi ra UI. */
export function publicWatch({ checkedUntil: _c, retried: _r, notBefore: _n, ...w }: StoredWatch): ReanalysisWatch {
  return w;
}

export class ReanalysisRepo {
  constructor(private readonly db: Db) {}

  create(
    rec: Pick<AnalysisRecord, 'id' | 'symbol' | 'primaryTf' | 'tfs'>,
    triggers: readonly ReconsiderTrigger[],
    nowSec: number,
    expiresAt: number,
    chain: { autoContinue?: boolean; runNo?: number; notBefore?: number } = {},
  ): StoredWatch {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO reanalysis_watches (analysis_id, symbol, primary_tf, tfs, triggers, checked_until, status, status_at, active_at, expires_at, auto_continue, run_no, not_before)
         VALUES (?, ?, ?, ?, ?, ?, 'ARMED', ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.symbol, rec.primaryTf, JSON.stringify(rec.tfs), JSON.stringify(triggers), JSON.stringify(triggers.map(() => null)), nowSec, nowSec, expiresAt, chain.autoContinue ? 1 : 0, chain.runNo ?? 1, chain.notBefore ?? null);
    return this.get(Number(lastInsertRowid))!;
  }

  get(id: number): StoredWatch | null {
    const row = this.db.prepare(`SELECT * FROM reanalysis_watches WHERE id = ?`).get(id) as Row | undefined;
    return row ? toWatch(row) : null;
  }

  /** Phiên mới nhất của một phân tích gốc. */
  latest(analysisId: string): StoredWatch | null {
    const row = this.db.prepare(`SELECT * FROM reanalysis_watches WHERE analysis_id = ? ORDER BY id DESC LIMIT 1`).get(analysisId) as Row | undefined;
    return row ? toWatch(row) : null;
  }

  byStatus(status: ReanalysisWatchStatus): StoredWatch[] {
    return (this.db.prepare(`SELECT * FROM reanalysis_watches WHERE status = ? ORDER BY id`).all(status) as Row[]).map(toWatch);
  }

  byNewAnalysis(id: string): StoredWatch | null {
    const row = this.db.prepare(`SELECT * FROM reanalysis_watches WHERE new_analysis_id = ?`).get(id) as Row | undefined;
    return row ? toWatch(row) : null;
  }

  setChecked(id: number, checkedUntil: readonly (number | null)[]): void {
    this.db.prepare(`UPDATE reanalysis_watches SET checked_until = ? WHERE id = ?`).run(JSON.stringify(checkedUntil), id);
  }

  /** ARMED → FIRED; null nếu phiên không còn ARMED (đã huỷ / thay) → không chạy. */
  fire(id: number, trigger: number, price: number, nowSec: number): StoredWatch | null {
    const { changes } = this.db
      .prepare(`UPDATE reanalysis_watches SET status = 'FIRED', status_at = ?, fired_at = ?, fired_trigger = ?, fired_price = ? WHERE id = ? AND status = 'ARMED'`)
      .run(nowSec, nowSec, trigger, price, id);
    return changes ? this.get(id) : null;
  }

  /** Chuyển trạng thái khi còn ở `from`; null nếu đã đổi. */
  close(id: number, from: ReanalysisWatchStatus, to: ReanalysisWatchStatus, nowSec: number, note?: string): StoredWatch | null {
    const { changes } = this.db
      .prepare(`UPDATE reanalysis_watches SET status = ?, status_at = ?, retry_at = NULL, note = ? WHERE id = ? AND status = ?`)
      .run(to, nowSec, note ?? null, id, from);
    return changes ? this.get(id) : null;
  }

  setNewAnalysis(id: number, analysisId: string, note?: string): void {
    this.db.prepare(`UPDATE reanalysis_watches SET new_analysis_id = ?, retry_at = NULL, note = ? WHERE id = ?`).run(analysisId, note ?? null, id);
  }

  /** Hẹn chạy lại sau hạn mức (một lần duy nhất). */
  scheduleRetry(id: number, retryAt: number, note: string): void {
    this.db.prepare(`UPDATE reanalysis_watches SET retry_at = ?, retried = 1, note = ? WHERE id = ?`).run(retryAt, note, id);
  }

  /** Đã khớp nhưng chưa đủ giãn cách: hẹn giờ chạy lần đầu. */
  defer(id: number, runAt: number, note: string): void {
    this.db.prepare(`UPDATE reanalysis_watches SET retry_at = ?, note = ? WHERE id = ?`).run(runAt, note, id);
  }

  setAutoContinue(id: number, on: boolean): StoredWatch {
    this.db.prepare(`UPDATE reanalysis_watches SET auto_continue = ? WHERE id = ?`).run(on ? 1 : 0, id);
    return this.get(id)!;
  }

  /** Gộp nhiều lệnh ghi: server chết giữa chừng không để lại chuỗi dở. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
