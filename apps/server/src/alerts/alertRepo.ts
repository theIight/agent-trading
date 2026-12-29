import type { PriceAlert, PriceAlertStatus, SetupHitTp } from '@wca/shared';
import type { Db } from '../db/index.ts';
import type { NewPriceAlert } from './alertLogic.ts';

// Lưu alert chạm entry (bảng `price_alerts`). Mọi đổi trạng thái chỉ áp dụng khi alert còn ARMED → không báo trùng.

interface Row {
  id: number;
  analysis_id: string;
  symbol: string;
  setup_index: number;
  direction: 'LONG' | 'SHORT';
  entry_type: 'MARKET' | 'LIMIT' | 'STOP';
  tf: string;
  entry_low: number;
  entry_high: number;
  stop_loss: number;
  take_profits: string;
  risk_reward: number | null;
  valid_until: number;
  armed_at: number;
  checked_until: number | null;
  arm_price: number | null;
  status: PriceAlertStatus;
  status_at: number;
  trigger_price: number | null;
  entry_price: number | null;
  entry_at: number | null;
  hit_tps: string | null;
  realized_rr: number | null;
  note: string | null;
  scope: string | null;
}

function toAlert(r: Row): PriceAlert {
  return {
    id: r.id,
    analysisId: r.analysis_id,
    ...(r.scope && r.scope !== 'manual' ? { scope: r.scope } : {}),
    symbol: r.symbol,
    setupIndex: r.setup_index,
    direction: r.direction,
    entryType: r.entry_type,
    tf: r.tf,
    entryLow: r.entry_low,
    entryHigh: r.entry_high,
    stopLoss: r.stop_loss,
    takeProfits: JSON.parse(r.take_profits) as number[],
    ...(r.risk_reward !== null ? { riskReward: r.risk_reward } : {}),
    validUntil: r.valid_until,
    armedAt: r.armed_at,
    ...(r.arm_price !== null ? { armPrice: r.arm_price } : {}),
    ...(r.checked_until !== null ? { checkedUntil: r.checked_until } : {}),
    status: r.status,
    statusAt: r.status_at,
    ...(r.trigger_price !== null ? { triggerPrice: r.trigger_price } : {}),
    ...(r.entry_price !== null ? { entryPrice: r.entry_price } : {}),
    ...(r.entry_at !== null ? { entryAt: r.entry_at } : {}),
    ...(r.hit_tps ? { hitTps: JSON.parse(r.hit_tps) as SetupHitTp[] } : {}),
    ...(r.realized_rr !== null ? { realizedRr: r.realized_rr } : {}),
    ...(r.note !== null ? { note: r.note } : {}),
  };
}

export class AlertRepo {
  constructor(private readonly db: Db) {}

  get(id: number): PriceAlert | null {
    const row = this.db.prepare(`SELECT * FROM price_alerts WHERE id = ?`).get(id) as Row | undefined;
    return row ? toAlert(row) : null;
  }

  byAnalysis(analysisId: string): PriceAlert[] {
    return (this.db.prepare(`SELECT * FROM price_alerts WHERE analysis_id = ? ORDER BY setup_index`).all(analysisId) as Row[]).map(toAlert);
  }

  armed(symbol?: string): PriceAlert[] {
    const rows = symbol
      ? this.db.prepare(`SELECT * FROM price_alerts WHERE status = 'ARMED' AND symbol = ? ORDER BY id`).all(symbol)
      : this.db.prepare(`SELECT * FROM price_alerts WHERE status = 'ARMED' ORDER BY id`).all();
    return (rows as Row[]).map(toAlert);
  }

  /**
   * Phân tích DONE mới của symbol: alert ARMED cũ cùng `scope` (của phân tích khác) → REPLACED, rồi thêm alert mới. Một transaction.
   * `scope`: 'manual' (phân tích tay) | 'auto:<laneId>' — alert khác scope không bị đụng. Trả alert bị thay + alert mới.
   */
  replaceAndInsert(
    symbol: string,
    analysisId: string,
    fresh: readonly NewPriceAlert[],
    nowSec: number,
    scope = 'manual',
  ): { replaced: PriceAlert[]; inserted: PriceAlert[] } {
    return this.db.transaction(() => {
      // Cùng phân tích phát `result` lại → không đặt trùng, không thay alert của phân tích khác.
      if (this.db.prepare(`SELECT 1 FROM price_alerts WHERE analysis_id = ? LIMIT 1`).get(analysisId)) return { replaced: [], inserted: [] };
      const old = (
        this.db
          .prepare(`SELECT * FROM price_alerts WHERE status = 'ARMED' AND symbol = ? AND scope = ? AND analysis_id != ?`)
          .all(symbol, scope, analysisId) as Row[]
      ).map(r => r.id);
      const upd = this.db.prepare(`UPDATE price_alerts SET status = 'REPLACED', status_at = ?, note = 'có phân tích mới' WHERE id = ? AND status = 'ARMED'`);
      for (const id of old) upd.run(nowSec, id);
      const ins = this.db.prepare(
        `INSERT INTO price_alerts (analysis_id, symbol, setup_index, direction, entry_type, tf, entry_low, entry_high, stop_loss, take_profits,
           risk_reward, valid_until, armed_at, arm_price, status, status_at, scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ARMED', ?, ?)`,
      );
      const ids: number[] = [];
      for (const a of fresh) {
        const r = ins.run(
          a.analysisId,
          a.symbol,
          a.setupIndex,
          a.direction,
          a.entryType,
          a.tf,
          a.entryLow,
          a.entryHigh,
          a.stopLoss,
          JSON.stringify(a.takeProfits),
          a.riskReward ?? null,
          a.validUntil,
          a.armedAt,
          a.armPrice ?? null,
          a.armedAt,
          scope,
        );
        ids.push(Number(r.lastInsertRowid));
      }
      return { replaced: old.map(id => this.get(id)!), inserted: ids.map(id => this.get(id)!) };
    })();
  }

  /** ARMED → `status` (TRIGGERED / INVALIDATED / EXPIRED / CANCELED). Trả alert mới nếu đổi được, null nếu không còn ARMED. */
  transition(id: number, status: Exclude<PriceAlertStatus, 'ARMED'>, atSec: number, extra: { price?: number; note?: string; checkedUntil?: number } = {}): PriceAlert | null {
    return this.db.transaction(() => {
      const isTriggered = status === 'TRIGGERED';
      const r = this.db
        .prepare(
          `UPDATE price_alerts SET status = ?, status_at = ?, trigger_price = COALESCE(?, trigger_price), note = COALESCE(?, note),
             checked_until = COALESCE(?, checked_until),
             entry_price = CASE WHEN ? THEN COALESCE(?, trigger_price) ELSE entry_price END,
             entry_at = CASE WHEN ? THEN ? ELSE entry_at END
           WHERE id = ? AND status = 'ARMED'`,
        )
        .run(status, atSec, extra.price ?? null, extra.note ?? null, extra.checkedUntil ?? null, isTriggered ? 1 : 0, extra.price ?? null, isTriggered ? 1 : 0, atSec, id);
      return r.changes ? this.get(id) : null;
    })();
  }

  /** Lấy các alert đang chạy vị thế (đã khớp entry, chưa chạm SL hoặc full TP). */
  listInTrade(symbol?: string): PriceAlert[] {
    const rows = symbol
      ? this.db.prepare(`SELECT * FROM price_alerts WHERE status IN ('TRIGGERED', 'TP_HIT') AND symbol = ? ORDER BY id`).all(symbol)
      : this.db.prepare(`SELECT * FROM price_alerts WHERE status IN ('TRIGGERED', 'TP_HIT') ORDER BY id`).all();
    return (rows as Row[]).map(toAlert);
  }

  updateTpHit(id: number, hitTp: SetupHitTp, isFinal = false): PriceAlert | null {
    return this.db.transaction(() => {
      const curr = this.get(id);
      // Đã đóng vị thế / TP này đã ghi nhận (đường nhanh + nến 1m, tick dồn) → null để không báo lặp.
      if (!curr || (curr.status !== 'TRIGGERED' && curr.status !== 'TP_HIT')) return null;
      if (curr.hitTps?.some(h => h.index === hitTp.index)) return null;
      const hitTps = [...(curr.hitTps ?? []), hitTp].sort((a, b) => a.index - b.index);
      const maxRr = Math.max(...hitTps.map(h => h.riskReward));
      const nextStatus: PriceAlertStatus = isFinal ? 'CLOSED' : 'TP_HIT';

      this.db
        .prepare(
          `UPDATE price_alerts
           SET status = ?, status_at = ?, hit_tps = ?, realized_rr = ?, trigger_price = ?,
               note = ?
           WHERE id = ? AND status IN ('TRIGGERED', 'TP_HIT')`
        )
        .run(nextStatus, hitTp.time, JSON.stringify(hitTps), maxRr, hitTp.price, `chạm TP${hitTp.index + 1}`, id);

      return this.get(id);
    })();
  }

  updateSlHit(id: number, price: number, atSec: number, realizedRr: number): PriceAlert | null {
    return this.db.transaction(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE price_alerts
           SET status = 'SL_HIT', status_at = ?, trigger_price = ?, realized_rr = ?, note = 'chạm SL'
           WHERE id = ? AND status IN ('TRIGGERED', 'TP_HIT')`
        )
        .run(atSec, price, realizedRr, id);

      // Không đổi dòng nào = đã đóng (SL / TP cuối) trước đó → null để không báo lặp.
      return changes > 0 ? this.get(id) : null;
    })();
  }

  setCheckedUntil(id: number, checkedUntil: number): void {
    this.db.prepare(`UPDATE price_alerts SET checked_until = ? WHERE id = ? AND status = 'ARMED' AND (checked_until IS NULL OR checked_until < ?)`).run(checkedUntil, id, checkedUntil);
  }

  /** Tắt alert ARMED của symbol (lệnh bot). */
  cancelSymbol(symbol: string, nowSec: number): PriceAlert[] {
    return this.db.transaction(() => {
      const ids = (this.db.prepare(`SELECT id FROM price_alerts WHERE status = 'ARMED' AND symbol = ?`).all(symbol) as { id: number }[]).map(r => r.id);
      return ids.map(id => this.transition(id, 'CANCELED', nowSec, { note: 'tắt bằng lệnh bot' })).filter((a): a is PriceAlert => a !== null);
    })();
  }
}
