import type { AutoPlan, AutoPlanStatus, AutoTrigger, AutoTriggerRole, AutoTriggerStatus, WatchDecision, WatchPlan, WatchTriggerKind } from '@wca/shared';
import type { Db } from '../db/index.ts';

// Bảng auto_plans / auto_triggers. Đổi trạng thái chỉ khi còn ở trạng thái mong đợi → không xử lý trùng (kể cả sau restart).

interface PlanRow {
  id: number;
  lane_id: string;
  symbol: string;
  scan_date: string;
  htf_analysis_id: string;
  decision: WatchDecision | null;
  reason: string | null;
  status: AutoPlanStatus;
  status_at: number;
  created_at: number;
  active_at: number | null;
  ltf_runs: number;
  htf_reruns: number;
  last_ltf_at: number | null;
  note: string | null;
}

interface TriggerRow {
  id: number;
  plan_id: number;
  role: AutoTriggerRole;
  kind: WatchTriggerKind;
  low: number;
  high: number;
  close_tf: string | null;
  side: 'LONG' | 'SHORT' | null;
  note: string | null;
  status: AutoTriggerStatus;
  status_at: number;
  checked_until: number | null;
  fired_price: number | null;
  ltf_analysis_id: string | null;
  skip_reason: string | null;
}

function toTrigger(r: TriggerRow): AutoTrigger {
  return {
    id: r.id,
    planId: r.plan_id,
    role: r.role,
    kind: r.kind,
    low: r.low,
    high: r.high,
    ...(r.close_tf ? { closeTf: r.close_tf } : {}),
    ...(r.side ? { side: r.side } : {}),
    ...(r.note ? { note: r.note } : {}),
    status: r.status,
    statusAt: r.status_at,
    ...(r.checked_until !== null ? { checkedUntil: r.checked_until } : {}),
    ...(r.fired_price !== null ? { firedPrice: r.fired_price } : {}),
    ...(r.ltf_analysis_id ? { ltfAnalysisId: r.ltf_analysis_id } : {}),
    ...(r.skip_reason ? { skipReason: r.skip_reason } : {}),
  };
}

export type DeferredKind = 'HTF' | 'LTF';

export interface DeferredJob {
  id: number;
  laneId: string;
  kind: DeferredKind;
  symbol: string;
  scanDate: string;
  planId?: number;
  triggerId?: number;
  rerun: boolean;
  retry: boolean;
  notBefore: number;
  createdAt: number;
  note?: string;
}

interface DeferredRow {
  id: number;
  lane_id: string;
  kind: DeferredKind;
  symbol: string;
  scan_date: string;
  plan_id: number | null;
  trigger_id: number | null;
  rerun: number;
  retry: number;
  not_before: number;
  created_at: number;
  note: string | null;
}

const toDeferred = (r: DeferredRow): DeferredJob => ({
  id: r.id,
  laneId: r.lane_id,
  kind: r.kind,
  symbol: r.symbol,
  scanDate: r.scan_date,
  ...(r.plan_id !== null ? { planId: r.plan_id } : {}),
  ...(r.trigger_id !== null ? { triggerId: r.trigger_id } : {}),
  rerun: r.rerun === 1,
  retry: r.retry === 1,
  notBefore: r.not_before,
  createdAt: r.created_at,
  ...(r.note ? { note: r.note } : {}),
});

export interface LaneDayUsage {
  ltfRuns: number;
  lastLtfAt?: number;
  htfReruns: number;
}

export class AutoscanRepo {
  constructor(private readonly db: Db) {}

  private toPlan(r: PlanRow): AutoPlan {
    return {
      id: r.id,
      laneId: r.lane_id,
      symbol: r.symbol,
      scanDate: r.scan_date,
      htfAnalysisId: r.htf_analysis_id,
      ...(r.decision ? { decision: r.decision } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      status: r.status,
      statusAt: r.status_at,
      createdAt: r.created_at,
      ...(r.active_at !== null ? { activeAt: r.active_at } : {}),
      ltfRuns: r.ltf_runs,
      htfReruns: r.htf_reruns,
      ...(r.last_ltf_at !== null ? { lastLtfAt: r.last_ltf_at } : {}),
      ...(r.note ? { note: r.note } : {}),
      triggers: (this.db.prepare(`SELECT * FROM auto_triggers WHERE plan_id = ? ORDER BY id`).all(r.id) as TriggerRow[]).map(toTrigger),
    };
  }

  getPlan(id: number): AutoPlan | null {
    const r = this.db.prepare(`SELECT * FROM auto_plans WHERE id = ?`).get(id) as PlanRow | undefined;
    return r ? this.toPlan(r) : null;
  }

  planByHtf(analysisId: string): AutoPlan | null {
    const r = this.db.prepare(`SELECT * FROM auto_plans WHERE htf_analysis_id = ?`).get(analysisId) as PlanRow | undefined;
    return r ? this.toPlan(r) : null;
  }

  getTrigger(id: number): AutoTrigger | null {
    const r = this.db.prepare(`SELECT * FROM auto_triggers WHERE id = ?`).get(id) as TriggerRow | undefined;
    return r ? toTrigger(r) : null;
  }

  /** Kế hoạch của lane trong ngày (mọi trạng thái), mới nhất trước. */
  plansOfDay(laneId: string, symbol: string, scanDate: string): AutoPlan[] {
    return (
      this.db.prepare(`SELECT * FROM auto_plans WHERE lane_id = ? AND symbol = ? AND scan_date = ? ORDER BY id DESC`).all(laneId, symbol, scanDate) as PlanRow[]
    ).map(r => this.toPlan(r));
  }

  /** Tổng LTF / chạy lại HTF của lane trong ngày (quota tính theo ngày, không theo kế hoạch). */
  dayUsage(laneId: string, symbol: string, scanDate: string): LaneDayUsage {
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(ltf_runs), 0) AS ltf, MAX(last_ltf_at) AS last, COALESCE(SUM(htf_reruns), 0) AS reruns
         FROM auto_plans WHERE lane_id = ? AND symbol = ? AND scan_date = ?`,
      )
      .get(laneId, symbol, scanDate) as { ltf: number; last: number | null; reruns: number };
    return { ltfRuns: r.ltf, ...(r.last !== null ? { lastLtfAt: r.last } : {}), htfReruns: r.reruns };
  }

  activePlans(): AutoPlan[] {
    return (this.db.prepare(`SELECT * FROM auto_plans WHERE status = 'ACTIVE' ORDER BY id`).all() as PlanRow[]).map(r => this.toPlan(r));
  }

  pendingPlans(): AutoPlan[] {
    return (this.db.prepare(`SELECT * FROM auto_plans WHERE status = 'PENDING' ORDER BY id`).all() as PlanRow[]).map(r => this.toPlan(r));
  }

  list(opts: { sinceDate: string; laneId?: string; symbol?: string; limit?: number }): AutoPlan[] {
    const where = ['scan_date >= ?'];
    const args: (string | number)[] = [opts.sinceDate];
    if (opts.laneId) {
      where.push('lane_id = ?');
      args.push(opts.laneId);
    }
    if (opts.symbol) {
      where.push('symbol = ?');
      args.push(opts.symbol);
    }
    args.push(opts.limit ?? 200);
    return (this.db.prepare(`SELECT * FROM auto_plans WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args) as PlanRow[]).map(r =>
      this.toPlan(r),
    );
  }

  /** Kế hoạch mới (PENDING) gắn phân tích HTF; `htfReruns` = 1 nếu là lần chạy lại do invalidation. */
  createPlan(p: { laneId: string; symbol: string; scanDate: string; htfAnalysisId: string; nowSec: number; rerun?: boolean; note?: string }): AutoPlan {
    const r = this.db
      .prepare(
        `INSERT INTO auto_plans (lane_id, symbol, scan_date, htf_analysis_id, status, status_at, created_at, htf_reruns, note)
         VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`,
      )
      .run(p.laneId, p.symbol, p.scanDate, p.htfAnalysisId, p.nowSec, p.nowSec, p.rerun ? 1 : 0, p.note ?? null);
    return this.getPlan(Number(r.lastInsertRowid))!;
  }

  /**
   * HTF DONE: PENDING → ACTIVE, lưu decision + trigger; kế hoạch ACTIVE khác của lane/symbol → SUPERSEDED, trigger ARMED của chúng → EXPIRED.
   * Một transaction. Trả kế hoạch đã kích hoạt, null nếu không còn PENDING.
   */
  activatePlan(planId: number, wp: WatchPlan, nowSec: number): { plan: AutoPlan; superseded: AutoPlan[] } | null {
    return this.db.transaction(() => {
      const cur = this.getPlan(planId);
      if (!cur || cur.status !== 'PENDING') return null;
      const old = (
        this.db.prepare(`SELECT id FROM auto_plans WHERE lane_id = ? AND symbol = ? AND status = 'ACTIVE' AND id != ?`).all(cur.laneId, cur.symbol, planId) as { id: number }[]
      ).map(r => r.id);
      for (const id of old) {
        this.db.prepare(`UPDATE auto_plans SET status = 'SUPERSEDED', status_at = ? WHERE id = ? AND status = 'ACTIVE'`).run(nowSec, id);
        this.db.prepare(`UPDATE auto_triggers SET status = 'EXPIRED', status_at = ? WHERE plan_id = ? AND status = 'ARMED'`).run(nowSec, id);
      }
      this.db
        .prepare(`UPDATE auto_plans SET status = 'ACTIVE', status_at = ?, active_at = ?, decision = ?, reason = ? WHERE id = ? AND status = 'PENDING'`)
        .run(nowSec, nowSec, wp.decision, wp.reason, planId);
      const ins = this.db.prepare(
        `INSERT INTO auto_triggers (plan_id, role, kind, low, high, close_tf, side, note, status, status_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ARMED', ?)`,
      );
      for (const t of wp.triggers) ins.run(planId, 'TRIGGER', t.kind, t.low, t.high, t.closeTf ?? null, t.side, t.note || null, nowSec);
      for (const i of wp.invalidations) ins.run(planId, 'INVALIDATION', i.kind, i.price, i.price, i.closeTf, null, i.note || null, nowSec);
      return { plan: this.getPlan(planId)!, superseded: old.map(id => this.getPlan(id)!) };
    })();
  }

  /** Lần quét mới: kế hoạch ACTIVE của các ngày trước → SUPERSEDED, trigger ARMED → EXPIRED. Trả số kế hoạch đã đóng. */
  supersedeBefore(laneId: string, symbol: string, scanDate: string, nowSec: number): number {
    return this.db.transaction(() => {
      const ids = (
        this.db.prepare(`SELECT id FROM auto_plans WHERE lane_id = ? AND symbol = ? AND status = 'ACTIVE' AND scan_date < ?`).all(laneId, symbol, scanDate) as { id: number }[]
      ).map(r => r.id);
      for (const id of ids) {
        this.db.prepare(`UPDATE auto_plans SET status = 'SUPERSEDED', status_at = ? WHERE id = ? AND status = 'ACTIVE'`).run(nowSec, id);
        this.db.prepare(`UPDATE auto_triggers SET status = 'EXPIRED', status_at = ? WHERE plan_id = ? AND status = 'ARMED'`).run(nowSec, id);
      }
      return ids.length;
    })();
  }

  /** PENDING/ACTIVE → trạng thái kết thúc (FAILED / INVALIDATED); trigger ARMED → CANCELED. */
  closePlan(planId: number, status: 'FAILED' | 'INVALIDATED', nowSec: number, note?: string): AutoPlan | null {
    return this.db.transaction(() => {
      const r = this.db
        .prepare(`UPDATE auto_plans SET status = ?, status_at = ?, note = COALESCE(?, note) WHERE id = ? AND status IN ('PENDING', 'ACTIVE')`)
        .run(status, nowSec, note ?? null, planId);
      if (!r.changes) return null;
      this.db.prepare(`UPDATE auto_triggers SET status = 'CANCELED', status_at = ? WHERE plan_id = ? AND status = 'ARMED'`).run(nowSec, planId);
      return this.getPlan(planId);
    })();
  }

  /** ARMED → FIRED. Trả trigger mới nếu đổi được. */
  fireTrigger(id: number, nowSec: number, extra: { price: number; checkedUntil?: number; skipReason?: string }): AutoTrigger | null {
    const r = this.db
      .prepare(
        `UPDATE auto_triggers SET status = 'FIRED', status_at = ?, fired_price = ?, checked_until = COALESCE(?, checked_until), skip_reason = ?
         WHERE id = ? AND status = 'ARMED'`,
      )
      .run(nowSec, extra.price, extra.checkedUntil ?? null, extra.skipReason ?? null, id);
    return r.changes ? this.getTrigger(id) : null;
  }

  setCheckedUntil(id: number, checkedUntil: number): void {
    this.db
      .prepare(`UPDATE auto_triggers SET checked_until = ? WHERE id = ? AND status = 'ARMED' AND (checked_until IS NULL OR checked_until < ?)`)
      .run(checkedUntil, id, checkedUntil);
  }

  /** Gắn phân tích LTF vào trigger (null = ANALYZE_NOW, không có trigger) và tăng đếm LTF của kế hoạch; xoá ghi chú bỏ qua cũ (chạy lại sau hạn mức). */
  recordLtf(planId: number, triggerId: number | null, analysisId: string, nowSec: number): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE auto_plans SET ltf_runs = ltf_runs + 1, last_ltf_at = ? WHERE id = ?`).run(nowSec, planId);
      if (triggerId !== null) this.db.prepare(`UPDATE auto_triggers SET ltf_analysis_id = ?, skip_reason = NULL WHERE id = ?`).run(analysisId, triggerId);
    })();
  }

  /** LTF bị chặn hạn mức → hoàn lượt quota. */
  refundLtf(planId: number): void {
    this.db.prepare(`UPDATE auto_plans SET ltf_runs = MAX(0, ltf_runs - 1) WHERE id = ?`).run(planId);
  }

  // ---------- Tạm dừng lane (hết hạn mức) ----------

  /** Hạn tạm dừng (unix giây) của lane nếu còn hiệu lực. */
  pausedUntil(laneId: string, nowSec: number): number | null {
    const r = this.db.prepare(`SELECT until FROM auto_lane_pauses WHERE lane_id = ?`).get(laneId) as { until: number } | undefined;
    return r && r.until > nowSec ? r.until : null;
  }

  /** Đặt / kéo dài tạm dừng (không rút ngắn). Trả true nếu lane trước đó chưa bị dừng (để báo một lần). */
  setPause(laneId: string, untilSec: number, reason: string, nowSec: number): boolean {
    return this.db.transaction(() => {
      const was = this.pausedUntil(laneId, nowSec);
      this.db
        .prepare(
          `INSERT INTO auto_lane_pauses (lane_id, until, reason, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(lane_id) DO UPDATE SET until = MAX(CASE WHEN until > ? THEN until ELSE 0 END, excluded.until), reason = excluded.reason`,
        )
        .run(laneId, untilSec, reason, nowSec, nowSec);
      return was === null;
    })();
  }

  // ---------- Việc hoãn tới khi hết dừng ----------

  /** Thêm việc hoãn; đã có việc PENDING trùng (HTF cùng lane/symbol/ngày, LTF cùng kế hoạch + trigger) → không thêm, trả null. */
  addDeferred(j: Omit<DeferredJob, 'id' | 'createdAt'> & { nowSec: number }): DeferredJob | null {
    const dup =
      j.kind === 'HTF'
        ? this.db.prepare(`SELECT id FROM auto_deferred WHERE status = 'PENDING' AND kind = 'HTF' AND lane_id = ? AND symbol = ? AND scan_date = ?`).get(j.laneId, j.symbol, j.scanDate)
        : this.db
            .prepare(`SELECT id FROM auto_deferred WHERE status = 'PENDING' AND kind = 'LTF' AND plan_id = ? AND trigger_id IS ?`)
            .get(j.planId ?? null, j.triggerId ?? null);
    if (dup) return null;
    const r = this.db
      .prepare(
        `INSERT INTO auto_deferred (lane_id, kind, symbol, scan_date, plan_id, trigger_id, rerun, retry, not_before, status, created_at, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      )
      .run(j.laneId, j.kind, j.symbol, j.scanDate, j.planId ?? null, j.triggerId ?? null, j.rerun ? 1 : 0, j.retry ? 1 : 0, j.notBefore, j.nowSec, j.note ?? null);
    return toDeferred(this.db.prepare(`SELECT * FROM auto_deferred WHERE id = ?`).get(Number(r.lastInsertRowid)) as DeferredRow);
  }

  dueDeferred(nowSec: number): DeferredJob[] {
    return (this.db.prepare(`SELECT * FROM auto_deferred WHERE status = 'PENDING' AND not_before <= ? ORDER BY id`).all(nowSec) as DeferredRow[]).map(toDeferred);
  }

  pendingDeferred(): DeferredJob[] {
    return (this.db.prepare(`SELECT * FROM auto_deferred WHERE status = 'PENDING' ORDER BY id`).all() as DeferredRow[]).map(toDeferred);
  }

  /** PENDING → DONE (đã chạy) / DROPPED (bỏ). */
  finishDeferred(id: number, status: 'DONE' | 'DROPPED', note?: string): void {
    this.db.prepare(`UPDATE auto_deferred SET status = ?, note = COALESCE(?, note) WHERE id = ? AND status = 'PENDING'`).run(status, note ?? null, id);
  }

  setTriggerSkip(id: number, reason: string): void {
    this.db.prepare(`UPDATE auto_triggers SET skip_reason = ? WHERE id = ?`).run(reason, id);
  }

  setPlanNote(planId: number, note: string): void {
    this.db.prepare(`UPDATE auto_plans SET note = ? WHERE id = ?`).run(note, planId);
  }
}
