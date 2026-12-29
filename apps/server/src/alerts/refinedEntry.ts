import type { Candle, PriceAlert, RefinedExitReason, RefinedPerformanceSummary, RefinedSkipReason, RefinedTrade } from '@wca/shared';
import { escapeHtml, fmtPrice } from '../notify/telegramFormat.ts';

// Entry tinh chỉnh theo nến đảo chiều 1m + chốt 70/15/15 (shadow, plans/reversal-entry-runner.md). Pure: không gọi mạng / DB.
// Dùng chung cho live (alertWatcher) và backtest (scripts/backtest-exits.ts). Thời gian: unix giây; nến 1m ĐÃ ĐÓNG, tăng dần.

export interface RefinedOptions {
  /** Chờ tín hiệu tối đa bấy nhiêu giờ kể từ lúc alert gốc khớp. */
  maxWaitH: number;
  /** Buffer SL ngoài đáy/đỉnh nến tín hiệu (%). */
  slBufferPct: number;
  /** Khoảng cách SL tối thiểu (%); 0 = tắt. */
  minSlPct: number;
  /** R:R tối thiểu tới TP1 gốc theo SL mới. */
  minRr: number;
  /** Mục tiêu phần chốt đầu (R). */
  targetR: number;
  /** Tỉ trọng chốt tại targetR (0–1). */
  targetWeight: number;
  /** Nấc chốt giữa (R); không lớn hơn targetR → bỏ. */
  midR: number;
  /** Tỉ trọng chốt tại midR, tính trên toàn lệnh; 0 = tắt. */
  midWeight: number;
  /** Thời gian giữ lệnh tối đa (giờ). */
  runWindowH: number;
  /** Phí mở + đóng một vị thế (% giá trị). */
  feePct: number;
  /** Rủi ro mỗi lệnh (USD) để gợi ý khối lượng; thiếu = không gợi ý. */
  riskUsd?: number;
}

export const DEFAULT_REFINED_OPTIONS: RefinedOptions = {
  maxWaitH: 6,
  slBufferPct: 0.02,
  minSlPct: 0,
  minRr: 1,
  targetR: 2,
  targetWeight: 0.7,
  midR: 5,
  midWeight: 0.15,
  runWindowH: 72,
  feePct: 0.02,
};

export type RefinedAlert = Pick<
  PriceAlert,
  'id' | 'analysisId' | 'symbol' | 'setupIndex' | 'direction' | 'scope' | 'entryLow' | 'entryHigh' | 'stopLoss' | 'takeProfits' | 'validUntil'
>;

export type RefinedEvent = 'entry' | 'target1' | 'target2' | 'closed' | 'skipped';

const MINUTE = 60;
/** Không có nến phủ tới hạn (sàn lỗi) quá bấy nhiêu giây → vẫn kết thúc. */
const GRACE_SEC = 10 * MINUTE;
const floorMinute = (sec: number) => Math.floor(sec / MINUTE) * MINUTE;
const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

/** Phiên canh mới khi alert gốc khớp vùng entry lúc `startedAt`. */
export function startRefined(alert: RefinedAlert, startedAt: number, nowSec: number): RefinedTrade {
  return {
    alertId: alert.id,
    analysisId: alert.analysisId,
    symbol: alert.symbol,
    setupIndex: alert.setupIndex,
    direction: alert.direction,
    ...(alert.scope ? { scope: alert.scope } : {}),
    status: 'WATCHING',
    startedAt,
    updatedAt: nowSec,
  };
}

export const isRefinedActive = (t: Pick<RefinedTrade, 'status'>) => t.status === 'WATCHING' || t.status === 'OPEN' || t.status === 'RUNNER';

/** Hạn chờ tín hiệu: min(lúc bắt đầu + maxWaitH, validUntil của setup). */
export function refinedWatchDeadline(trade: Pick<RefinedTrade, 'startedAt'>, alert: Pick<RefinedAlert, 'validUntil'>, opts: RefinedOptions): number {
  return Math.min(floorMinute(trade.startedAt) + opts.maxWaitH * 3600, alert.validUntil);
}

/** R của giá `p` theo entry/SL của lệnh tinh chỉnh. */
function rOf(t: RefinedTrade, p: number): number {
  const risk = Math.abs(t.entryPrice! - t.stopLoss!);
  return (t.direction === 'LONG' ? p - t.entryPrice! : t.entryPrice! - p) / risk;
}

/** Tỉ trọng chưa chốt của lệnh. */
function remainingOf(t: RefinedTrade): number {
  if (t.status !== 'RUNNER') return 1;
  return 1 - t.targetWeight! - (t.midAt !== undefined ? t.midWeight! : 0);
}

function close(t: RefinedTrade, price: number, at: number, reason: RefinedExitReason, opts: RefinedOptions): RefinedTrade {
  const gross = t.grossR ?? 0;
  const riskPct = t.riskPct!;
  return {
    ...t,
    status: 'CLOSED',
    exitPrice: price,
    exitAt: at,
    exitReason: reason,
    grossR: round(gross),
    realizedR: round(gross - opts.feePct / riskPct),
    pnlPct: round(gross * riskPct - opts.feePct),
  };
}

/** Hết thời gian giữ: phần còn lại đóng theo `price`. */
function closeTimeout(t: RefinedTrade, price: number, at: number, opts: RefinedOptions): RefinedTrade {
  return close({ ...t, grossR: (t.grossR ?? 0) + remainingOf(t) * rOf(t, price) }, price, at, 'TIMEOUT', opts);
}

/** Lệnh tinh chỉnh từ nến tín hiệu `c` (đã qua bộ lọc). */
function enter(t: RefinedTrade, alert: RefinedAlert, c: Candle, opts: RefinedOptions): RefinedTrade {
  const long = t.direction === 'LONG';
  const entry = c.close;
  const sl = long ? c.low * (1 - opts.slBufferPct / 100) : c.high * (1 + opts.slBufferPct / 100);
  const risk = Math.abs(entry - sl);
  const target1 = long ? entry + opts.targetR * risk : entry - opts.targetR * risk;
  const lastTp = alert.takeProfits.at(-1)!;
  const runnerFurther = long ? lastTp > target1 : lastTp < target1;
  const base: RefinedTrade = {
    ...t,
    status: 'OPEN',
    entryPrice: entry,
    entryAt: c.time + MINUTE,
    stopLoss: sl,
    riskPct: round((risk / entry) * 100, 6),
    target1,
    targetR: opts.targetR,
    grossR: 0,
    lastPrice: c.close,
    ...(opts.riskUsd ? { suggestedQty: round(opts.riskUsd / risk, 6) } : {}),
  };
  if (!runnerFurther) return { ...base, targetWeight: 1 };
  const runnerR = rOf(base, lastTp);
  const midWeight = Math.min(opts.midWeight, round(1 - opts.targetWeight));
  const hasMid = midWeight > 0 && opts.midR > opts.targetR && runnerR > opts.midR;
  return {
    ...base,
    targetWeight: opts.targetWeight,
    ...(hasMid ? { midTarget: long ? entry + opts.midR * risk : entry - opts.midR * risk, midR: opts.midR, midWeight } : {}),
    runnerTarget: lastTp,
    runnerR: round(runnerR, 2),
  };
}

/**
 * Chạy phiên/lệnh tinh chỉnh qua các nến 1m đã đóng chưa xử lý (`time > checkedUntil`).
 * WATCHING: nến chạm SL gốc → SL_FIRST; chạm TP1 gốc → MISSED_TP1 (kiểm trước tín hiệu); nến đóng theo hướng lệnh có râu chạm vùng → vào
 * (bỏ qua nếu R:R tới TP1 < minRr / SL < minSlPct); quá hạn → TIMEOUT (hoặc lý do loại tín hiệu cuối).
 * OPEN/RUNNER (từ nến sau nến tín hiệu): SL trước; chạm target1 → chốt targetWeight, SL về entry từ nến sau; chạm midTarget (nếu có) → chốt midWeight; runner chạm TP cuối → đóng;
 * hết runWindowH → đóng theo giá đóng nến cuối.
 */
export function advanceRefined(
  trade: RefinedTrade,
  alert: RefinedAlert,
  candles: readonly Candle[],
  opts: RefinedOptions,
  nowSec: number,
): { trade: RefinedTrade; events: RefinedEvent[] } {
  let t: RefinedTrade = trade;
  const events: RefinedEvent[] = [];
  if (!isRefinedActive(t)) return { trade: t, events };
  const long = t.direction === 'LONG';
  const start = floorMinute(t.startedAt);
  const deadline = refinedWatchDeadline(t, alert, opts);
  const tp1 = alert.takeProfits[0];
  let lastReject: RefinedSkipReason | undefined;
  const skip = (reason: RefinedSkipReason, at: number) => {
    t = { ...t, status: 'SKIPPED', skippedReason: reason, exitAt: at };
    events.push('skipped');
  };

  for (const c of candles) {
    if (!isRefinedActive(t)) break;
    if (c.time < start || (t.checkedUntil !== undefined && c.time <= t.checkedUntil)) continue;

    if (t.status === 'WATCHING') {
      if (c.time >= deadline) {
        skip(lastReject ?? 'TIMEOUT', deadline);
        break;
      }
      if (long ? c.low <= alert.stopLoss : c.high >= alert.stopLoss) {
        skip('SL_FIRST', c.time);
        break;
      }
      if (tp1 === undefined || (long ? c.high >= tp1 : c.low <= tp1)) {
        skip('MISSED_TP1', c.time);
        break;
      }
      const touches = long ? c.low <= alert.entryHigh : c.high >= alert.entryLow;
      const color = long ? c.close > c.open : c.close < c.open;
      if (touches && color) {
        const cand = enter(t, alert, c, opts);
        const rr1 = rOf(cand, tp1);
        if (rr1 < opts.minRr) lastReject = 'LOW_RR';
        else if (opts.minSlPct > 0 && cand.riskPct! < opts.minSlPct) lastReject = 'MIN_SL';
        else {
          t = cand;
          events.push('entry');
        }
      }
      t = { ...t, checkedUntil: c.time };
      continue;
    }

    // OPEN / RUNNER
    const limit = t.entryAt! + opts.runWindowH * 3600;
    if (c.time >= limit) {
      t = closeTimeout(t, t.lastPrice!, limit, opts);
      events.push('closed');
      break;
    }
    const w = t.targetWeight!;
    const runner = t.status === 'RUNNER';
    const stop = runner ? t.entryPrice! : t.stopLoss!;
    t = { ...t, lastPrice: c.close, checkedUntil: c.time };
    if (long ? c.low <= stop : c.high >= stop) {
      t = { ...t, grossR: (t.grossR ?? 0) + remainingOf(t) * rOf(t, stop) };
      t = close(t, stop, c.time, runner ? 'BE' : 'SL', opts);
      events.push('closed');
      break;
    }
    if (!runner && rOf(t, long ? c.high : c.low) >= t.targetR!) {
      t = { ...t, status: 'RUNNER', target1At: c.time, grossR: (t.grossR ?? 0) + w * t.targetR! };
      if (w >= 1) {
        t = close(t, t.target1!, c.time, 'TARGET_FULL', opts);
        events.push('closed');
        break;
      }
      events.push('target1');
    }
    if (t.status === 'RUNNER' && t.midTarget !== undefined && t.midAt === undefined && (long ? c.high >= t.midTarget : c.low <= t.midTarget)) {
      t = { ...t, midAt: c.time, grossR: (t.grossR ?? 0) + t.midWeight! * t.midR! };
      if (remainingOf(t) < 1e-9) {
        t = close(t, t.midTarget!, c.time, 'TARGET_FULL', opts);
        events.push('closed');
        break;
      }
      events.push('target2');
    }
    const rt = t.runnerTarget;
    if (t.status === 'RUNNER' && rt !== undefined && (long ? c.high >= rt : c.low <= rt)) {
      t = { ...t, grossR: (t.grossR ?? 0) + remainingOf(t) * rOf(t, rt) };
      t = close(t, rt, c.time, 'RUNNER_TP', opts);
      events.push('closed');
      break;
    }
    if (c.time + MINUTE >= limit) {
      t = closeTimeout(t, c.close, limit, opts);
      events.push('closed');
      break;
    }
  }

  // Hết hạn mà không có nến phủ tới (sàn lỗi / tắt server lâu).
  if (t.status === 'WATCHING') {
    const covered = t.checkedUntil !== undefined ? t.checkedUntil + MINUTE : start;
    if (covered >= deadline || nowSec >= deadline + GRACE_SEC) skip(lastReject ?? 'TIMEOUT', deadline);
  } else if (isRefinedActive(t) && nowSec >= t.entryAt! + opts.runWindowH * 3600 + GRACE_SEC) {
    t = closeTimeout(t, t.lastPrice!, t.entryAt! + opts.runWindowH * 3600, opts);
    events.push('closed');
  }
  if (t !== trade) t = { ...t, updatedAt: nowSec };
  return { trade: t, events };
}

/** Tóm tắt hiệu quả lệnh tinh chỉnh (lệnh đã đóng xếp theo thời điểm vào). */
export function summarizeRefined(trades: readonly RefinedTrade[]): RefinedPerformanceSummary {
  const closed = trades.filter(t => t.status === 'CLOSED' && t.realizedR !== undefined).sort((a, b) => a.entryAt! - b.entryAt!);
  const rs = closed.map(t => t.realizedR!);
  const skippedByReason: RefinedPerformanceSummary['skippedByReason'] = {};
  for (const t of trades) if (t.status === 'SKIPPED' && t.skippedReason) skippedByReason[t.skippedReason] = (skippedByReason[t.skippedReason] ?? 0) + 1;
  const total = rs.reduce((a, b) => a + b, 0);
  const winSum = rs.filter(r => r > 0).reduce((a, b) => a + b, 0);
  const lossSum = rs.filter(r => r < 0).reduce((a, b) => a + b, 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const r of rs) {
    eq += r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  const exTop = [...rs].sort((a, b) => b - a).slice(3);
  const wins = rs.filter(r => r > 0).length;
  return {
    sessions: trades.length,
    watching: trades.filter(t => t.status === 'WATCHING').length,
    open: trades.filter(t => t.status === 'OPEN' || t.status === 'RUNNER').length,
    closed: closed.length,
    skipped: trades.filter(t => t.status === 'SKIPPED').length,
    skippedByReason,
    wins,
    losses: rs.length - wins,
    winRate: rs.length ? round((wins / rs.length) * 100, 1) : 0,
    totalR: round(total, 2),
    avgR: rs.length ? round(total / rs.length, 2) : 0,
    profitFactor: lossSum < 0 ? round(winSum / -lossSum, 2) : null,
    maxDrawdownR: round(dd, 2),
    avgRExTop3: exTop.length ? round(exTop.reduce((a, b) => a + b, 0) / exTop.length, 2) : null,
  };
}

const SETUP_MARKS = ['①', '②', '③'];
const EXIT_LABEL: Record<RefinedExitReason, string> = {
  SL: 'chạm SL',
  BE: 'runner về hoà vốn',
  TARGET_FULL: 'chốt hết tại mục tiêu',
  RUNNER_TP: 'runner chạm TP cuối',
  TIMEOUT: 'hết thời gian giữ',
};
const signed = (x: number, d = 2) => `${x >= 0 ? '+' : ''}${x.toFixed(d)}`;

/** Tin Telegram (HTML) cho sự kiện lệnh tinh chỉnh; `skipped` → null (không báo). */
export function formatRefined(t: RefinedTrade, event: RefinedEvent): string | null {
  const head = `[shadow] <b>${escapeHtml(t.symbol)}</b> tinh chỉnh ${SETUP_MARKS[t.setupIndex] ?? `${t.setupIndex + 1}.`} <b>${t.direction}</b>`;
  if (event === 'entry') {
    const w = t.targetWeight ?? 1;
    const parts = [
      `🎯 ${head} vào @ ${fmtPrice(t.entryPrice!)}`,
      `SL ${fmtPrice(t.stopLoss!)} (${t.riskPct!.toFixed(2)}%)`,
      `${Math.round(w * 100)}% @ ${fmtPrice(t.target1!)} (${t.targetR}R)`,
    ];
    const mid = t.midTarget !== undefined ? t.midWeight! : 0;
    if (mid > 0) parts.push(`${Math.round(mid * 100)}% @ ${fmtPrice(t.midTarget!)} (${t.midR}R)`);
    if (1 - w - mid > 1e-9 && t.runnerTarget !== undefined) parts.push(`${Math.round((1 - w - mid) * 100)}% → ${fmtPrice(t.runnerTarget)} (${t.runnerR?.toFixed(1)}R)`);
    if (t.suggestedQty !== undefined) parts.push(`KL gợi ý ${t.suggestedQty.toPrecision(3)}`);
    return parts.join(' · ');
  }
  if (event === 'target1') {
    return `✅ ${head} chạm ${t.targetR}R @ ${fmtPrice(t.target1!)} · chốt ${Math.round((t.targetWeight ?? 1) * 100)}%, SL về entry`;
  }
  if (event === 'target2') {
    return `✅ ${head} chạm ${t.midR}R @ ${fmtPrice(t.midTarget!)} · chốt ${Math.round(t.midWeight! * 100)}%, còn ${Math.round((1 - t.targetWeight! - t.midWeight!) * 100)}% → TP cuối`;
  }
  if (event === 'closed') {
    const emoji = (t.realizedR ?? 0) > 0 ? '🏁' : '🛑';
    return `${emoji} ${head} đóng: ${EXIT_LABEL[t.exitReason!]} @ ${fmtPrice(t.exitPrice!)} · ${signed(t.realizedR!)}R (${signed(t.pnlPct!)}%, đã trừ phí)`;
  }
  return null;
}
