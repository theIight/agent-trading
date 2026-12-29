import crypto from 'node:crypto';
import type { ChartAlert, ChartAlertPatch, ChartAlertStatus, ChartAlertType } from '@wca/shared';
import type { Db } from '../db/index.ts';
import type { WatchedChartAlert } from './chartAlertLogic.ts';

interface Row {
  id: string;
  symbol: string;
  price: number;
  type: ChartAlertType;
  color: string;
  opacity: number;
  status: ChartAlertStatus;
  created_at: number;
  triggered_at: number | null;
  note: string | null;
  armed_at: number | null;
  checked_until: number | null;
}

function toChartAlert(r: Row): ChartAlert {
  return {
    id: r.id,
    symbol: r.symbol,
    price: r.price,
    type: r.type,
    color: r.color,
    opacity: r.opacity,
    status: r.status,
    createdAt: r.created_at,
    triggeredAt: r.triggered_at,
    note: r.note,
  };
}

export interface NewChartAlertData {
  id?: string;
  symbol: string;
  price: number;
  type: ChartAlertType;
  color: string;
  opacity: number;
  note?: string | null;
}

export class ChartAlertRepo {
  constructor(private readonly db: Db) {}

  get(id: string): ChartAlert | null {
    const row = this.db.prepare(`SELECT * FROM chart_alerts WHERE id = ?`).get(id) as Row | undefined;
    return row ? toChartAlert(row) : null;
  }

  listActive(symbol?: string): ChartAlert[] {
    const rows = (
      symbol
        ? this.db.prepare(`SELECT * FROM chart_alerts WHERE status = 'ACTIVE' AND symbol = ? ORDER BY created_at DESC`).all(symbol)
        : this.db.prepare(`SELECT * FROM chart_alerts WHERE status = 'ACTIVE' ORDER BY created_at DESC`).all()
    ) as Row[];
    return rows.map(toChartAlert);
  }

  /** Alert ACTIVE của symbol kèm mốc canh (watcher). */
  listWatched(symbol: string): WatchedChartAlert[] {
    const rows = this.db.prepare(`SELECT * FROM chart_alerts WHERE status = 'ACTIVE' AND symbol = ?`).all(symbol) as Row[];
    return rows.map(r => ({ ...toChartAlert(r), armedAt: r.armed_at ?? r.created_at, checkedUntil: r.checked_until }));
  }

  /** Alert có từ trước khi lưu `armed_at`: coi như đặt lúc `nowSec` (không báo bù lần chạm cũ). */
  armLegacy(nowSec: number): void {
    this.db.prepare(`UPDATE chart_alerts SET armed_at = ? WHERE armed_at IS NULL AND status = 'ACTIVE'`).run(nowSec);
  }

  setCheckedUntil(id: string, time: number): void {
    this.db.prepare(`UPDATE chart_alerts SET checked_until = ? WHERE id = ?`).run(time, id);
  }

  listAll(symbol?: string): ChartAlert[] {
    const rows = (
      symbol
        ? this.db.prepare(`SELECT * FROM chart_alerts WHERE symbol = ? ORDER BY created_at DESC`).all(symbol)
        : this.db.prepare(`SELECT * FROM chart_alerts ORDER BY created_at DESC`).all()
    ) as Row[];
    return rows.map(toChartAlert);
  }

  create(data: NewChartAlertData, nowSec = Math.floor(Date.now() / 1000)): ChartAlert {
    const id = data.id || crypto.randomUUID();
    const opacity = Math.min(1, Math.max(0.1, Number(data.opacity) || 1));
    this.db
      .prepare(
        `INSERT INTO chart_alerts (id, symbol, price, type, color, opacity, status, created_at, triggered_at, note, armed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, NULL, ?, ?)`
      )
      .run(id, data.symbol.toUpperCase(), data.price, data.type, data.color, opacity, nowSec, data.note ?? null, nowSec);
    return this.get(id)!;
  }

  delete(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM chart_alerts WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  /** Dời mức giá (kéo line); xoá `triggered_at` (cooldown thuộc mức cũ) và canh lại từ bây giờ. Không còn ACTIVE → null. */
  updatePrice(id: string, price: number, nowSec = Math.floor(Date.now() / 1000)): ChartAlert | null {
    return this.update(id, { price }, nowSec);
  }

  /**
   * Sửa alert ACTIVE, chỉ các trường có mặt. Đổi giá → như `updatePrice` (canh lại từ bây giờ); đổi tần suất / màu /
   * độ đậm / ghi chú không đụng mốc canh. `note` rỗng / null → bỏ ghi chú. Không còn ACTIVE / patch rỗng → null.
   */
  update(id: string, patch: ChartAlertPatch, nowSec = Math.floor(Date.now() / 1000)): ChartAlert | null {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.price !== undefined) {
      sets.push('price = ?', 'triggered_at = NULL', 'armed_at = ?', 'checked_until = NULL');
      args.push(patch.price, nowSec);
    }
    const put = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      args.push(v);
    };
    if (patch.type !== undefined) put('type', patch.type);
    if (patch.color !== undefined) put('color', patch.color);
    if (patch.opacity !== undefined) put('opacity', Math.min(1, Math.max(0.1, patch.opacity)));
    if (patch.note !== undefined) put('note', patch.note?.trim() || null);
    if (!sets.length) return null;
    const res = this.db.prepare(`UPDATE chart_alerts SET ${sets.join(', ')} WHERE id = ? AND status = 'ACTIVE'`).run(...args, id);
    return res.changes > 0 ? this.get(id) : null;
  }

  /**
   * Đánh dấu khi giá chạm mức alert.
   * - Nếu type === 'once': chuyển status sang 'TRIGGERED' (hoàn thành).
   * - Nếu type === 'every': giữ 'ACTIVE', cập nhật `triggered_at` để cooldown.
   * Không đụng `note` (ghi chú của người dùng).
   */
  markTriggered(id: string, triggeredAt: number, isOnce: boolean): ChartAlert | null {
    if (isOnce) {
      const res = this.db
        .prepare(`UPDATE chart_alerts SET status = 'TRIGGERED', triggered_at = ? WHERE id = ? AND status = 'ACTIVE'`)
        .run(triggeredAt, id);
      return res.changes > 0 ? this.get(id) : null;
    }
    const res = this.db
      .prepare(`UPDATE chart_alerts SET triggered_at = ? WHERE id = ? AND status = 'ACTIVE'`)
      .run(triggeredAt, id);
    return res.changes > 0 ? this.get(id) : null;
  }
}
