import { WATCH_DECISIONS, type AutoLaneStats, type WatchDecision } from '@wca/shared';
import type { Db } from '../db/index.ts';
import type { AutoLane } from './lanes.ts';

// Số liệu so sánh lane (R8): kế hoạch, trigger, phân tích auto, kết quả setup từ setup_history.

const r2 = (x: number) => Math.round(x * 100) / 100;

export function laneStats(db: Db, lanes: readonly AutoLane[], days: number, nowMs = Date.now()): AutoLaneStats[] {
  const sinceMs = nowMs - days * 86_400_000;
  const sinceDate = new Date(sinceMs).toISOString().slice(0, 10);
  return lanes.map(lane => {
    const plans = db
      .prepare(`SELECT status, decision FROM auto_plans WHERE lane_id = ? AND scan_date >= ?`)
      .all(lane.id, sinceDate) as { status: string; decision: WatchDecision | null }[];
    const decisions = Object.fromEntries(WATCH_DECISIONS.map(d => [d, 0])) as Record<WatchDecision, number>;
    for (const p of plans) if (p.decision) decisions[p.decision]++;

    const trig = db
      .prepare(
        `SELECT
           SUM(CASE WHEN t.role = 'TRIGGER' AND t.status = 'FIRED' AND t.skip_reason IS NULL THEN 1 ELSE 0 END) AS fired,
           SUM(CASE WHEN t.role = 'TRIGGER' AND t.status = 'FIRED' AND t.skip_reason IS NOT NULL THEN 1 ELSE 0 END) AS skipped,
           SUM(CASE WHEN t.role = 'INVALIDATION' AND t.status = 'FIRED' THEN 1 ELSE 0 END) AS inval
         FROM auto_triggers t JOIN auto_plans p ON p.id = t.plan_id
         WHERE p.lane_id = ? AND p.scan_date >= ?`,
      )
      .get(lane.id, sinceDate) as { fired: number | null; skipped: number | null; inval: number | null };

    // Phân tích auto của lane: lọc theo laneId trong auto_json.
    const analyses = db
      .prepare(
        `SELECT id, mode, status, created_at, finished_at, cost_usd, error_kind FROM analyses
         WHERE auto_json IS NOT NULL AND json_extract(auto_json, '$.laneId') = ? AND created_at >= ?`,
      )
      .all(lane.id, sinceMs) as { id: string; mode: string | null; status: string; created_at: number; finished_at: number | null; cost_usd: number | null; error_kind: string | null }[];
    const ltf = analyses.filter(a => a.mode === 'ltf-followup');
    const done = analyses.filter(a => a.status === 'DONE' && a.finished_at);
    const avgDurationSec = done.length ? Math.round(done.reduce((s, a) => s + (a.finished_at! - a.created_at), 0) / done.length / 1000) : null;
    const totalCostUsd = Math.round(analyses.reduce((s, a) => s + (a.cost_usd ?? 0), 0) * 10_000) / 10_000;

    const paused = db.prepare(`SELECT until FROM auto_lane_pauses WHERE lane_id = ?`).get(lane.id) as { until: number } | undefined;
    const scope = `auto:${lane.id}`;
    const setups = (db.prepare(`SELECT COUNT(*) AS n FROM price_alerts WHERE scope = ? AND armed_at >= ?`).get(scope, Math.floor(sinceMs / 1000)) as { n: number }).n;
    const trades = db
      .prepare(
        `SELECT h.status, h.realized_rr FROM setup_history h JOIN price_alerts a ON a.id = h.alert_id
         WHERE a.scope = ? AND h.entry_at >= ? AND h.status != 'OPEN'`,
      )
      .all(scope, Math.floor(sinceMs / 1000)) as { status: string; realized_rr: number | null }[];
    const wins = trades.filter(t => t.status === 'TP_FULL' || t.status === 'TP_PARTIAL').length;
    const losses = trades.filter(t => t.status === 'SL_HIT').length;
    const totalR = r2(trades.reduce((s, t) => s + (t.realized_rr ?? 0), 0));

    return {
      laneId: lane.id,
      runner: lane.runner,
      ...(lane.model ? { model: lane.model } : {}),
      plans: plans.length,
      failedPlans: plans.filter(p => p.status === 'FAILED').length,
      decisions,
      triggersFired: trig.fired ?? 0,
      triggersSkipped: trig.skipped ?? 0,
      invalidations: trig.inval ?? 0,
      ltfRuns: ltf.length,
      ltfFailed: ltf.filter(a => a.status === 'FAILED').length,
      setups,
      closedTrades: trades.length,
      wins,
      losses,
      winRate: trades.length ? r2(wins / trades.length) : null,
      totalR,
      avgR: trades.length ? r2(totalR / trades.length) : null,
      avgDurationSec,
      totalCostUsd,
      rateLimited: analyses.filter(a => a.error_kind === 'RATE_LIMIT').length,
      ...(paused && paused.until * 1000 > nowMs ? { pausedUntil: paused.until * 1000 } : {}),
    };
  });
}
