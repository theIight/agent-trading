import type { RefinedTrade } from '@wca/shared';
import type { Db } from '../db/index.ts';

// Lưu phiên/lệnh entry tinh chỉnh (bảng `refined_trades`, 1 dòng / alert gốc). Không đụng `setup_history`.

interface Row {
  data: string;
}

const parse = (r: Row) => JSON.parse(r.data) as RefinedTrade;

export class RefinedTradeRepo {
  constructor(private readonly db: Db) {}

  get(alertId: number): RefinedTrade | null {
    const row = this.db.prepare(`SELECT data FROM refined_trades WHERE alert_id = ?`).get(alertId) as Row | undefined;
    return row ? parse(row) : null;
  }

  /** Tạo phiên nếu alert chưa có; trả true khi tạo mới. */
  insertIfAbsent(t: RefinedTrade): boolean {
    const res = this.db
      .prepare(`INSERT OR IGNORE INTO refined_trades (alert_id, symbol, status, started_at, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(t.alertId, t.symbol, t.status, t.startedAt, JSON.stringify(t), t.updatedAt);
    return res.changes > 0;
  }

  save(t: RefinedTrade): void {
    this.db.prepare(`UPDATE refined_trades SET status = ?, data = ?, updated_at = ? WHERE alert_id = ?`).run(t.status, JSON.stringify(t), t.updatedAt, t.alertId);
  }

  /** Phiên đang canh / lệnh đang mở. */
  active(symbol?: string): RefinedTrade[] {
    const sql = `SELECT data FROM refined_trades WHERE status IN ('WATCHING', 'OPEN', 'RUNNER')${symbol ? ' AND symbol = ?' : ''} ORDER BY alert_id`;
    const rows = (symbol ? this.db.prepare(sql).all(symbol) : this.db.prepare(sql).all()) as Row[];
    return rows.map(parse);
  }

  list(opts: { symbol?: string; limit?: number } = {}): RefinedTrade[] {
    const where = opts.symbol ? 'WHERE symbol = ?' : '';
    const params = opts.symbol ? [opts.symbol.toUpperCase()] : [];
    const limit = opts.limit ? `LIMIT ${Math.floor(opts.limit)}` : '';
    const rows = this.db.prepare(`SELECT data FROM refined_trades ${where} ORDER BY started_at DESC, alert_id DESC ${limit}`).all(...params) as Row[];
    return rows.map(parse);
  }
}
