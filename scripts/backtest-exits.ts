// Backtest entry tinh chỉnh (nến đảo chiều 1m, chốt 70% @2R · 15% @5R · 15% TP cuối) trên lịch sử setup thật — dùng đúng logic live (`advanceRefined`).
// Đọc `setup_history` + `price_alerts` (chỉ đọc), tải nến 1m đã đóng từ Binance Futures (cache JSON), in bảng kết quả. Không ghi DB.
// Dùng: npx tsx scripts/backtest-exits.ts [--db data/app.db] [--cache data/backtest-1m.json] [--symbol BTCUSDT]
//        [--target-r 2] [--weight 0.7] [--mid-r 5] [--mid-weight 0.15 (0 = tắt)] [--buffer 0.02] [--wait-h 6] [--min-rr 1] [--fee 0.02] [--slip 0.03] [--no-valid-until] [--list]
import fs from 'node:fs';
import Database from 'better-sqlite3';
import type { Candle, RefinedTrade } from '@wca/shared';
import { advanceRefined, DEFAULT_REFINED_OPTIONS, startRefined, summarizeRefined, type RefinedAlert, type RefinedOptions } from '../apps/server/src/alerts/refinedEntry.ts';

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const numArg = (name: string, fallback: number) => (arg(name) !== undefined ? Number(arg(name)) : fallback);

const dbPath = arg('--db') ?? 'data/app.db';
const cachePath = arg('--cache') ?? 'data/backtest-1m.json';
const symbolFilter = arg('--symbol')?.toUpperCase();
const opts: RefinedOptions = {
  ...DEFAULT_REFINED_OPTIONS,
  targetR: numArg('--target-r', DEFAULT_REFINED_OPTIONS.targetR),
  targetWeight: numArg('--weight', DEFAULT_REFINED_OPTIONS.targetWeight),
  midR: numArg('--mid-r', DEFAULT_REFINED_OPTIONS.midR),
  midWeight: numArg('--mid-weight', DEFAULT_REFINED_OPTIONS.midWeight),
  slBufferPct: numArg('--buffer', DEFAULT_REFINED_OPTIONS.slBufferPct),
  maxWaitH: numArg('--wait-h', DEFAULT_REFINED_OPTIONS.maxWaitH),
  minRr: numArg('--min-rr', DEFAULT_REFINED_OPTIONS.minRr),
  feePct: numArg('--fee', DEFAULT_REFINED_OPTIONS.feePct),
};

interface Row {
  id: number;
  alert_id: number;
  analysis_id: string;
  symbol: string;
  setup_index: number;
  direction: 'LONG' | 'SHORT';
  entry_at: number;
  stop_loss: number;
  take_profits: string;
  entry_low: number;
  entry_high: number;
  valid_until: number;
}

const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const rows = db
  .prepare(
    `SELECT h.id, h.alert_id, h.analysis_id, h.symbol, h.setup_index, h.direction, h.entry_at, h.stop_loss, h.take_profits,
            a.entry_low, a.entry_high, a.valid_until
     FROM setup_history h JOIN price_alerts a ON a.id = h.alert_id
     ${symbolFilter ? 'WHERE h.symbol = ?' : ''} ORDER BY h.entry_at`,
  )
  .all(...(symbolFilter ? [symbolFilter] : [])) as Row[];
db.close();

// ---------- Nến 1m (cache theo id setup_history) ----------
type Raw = [number, number, number, number, number];
const cache: Record<string, Raw[]> = fs.existsSync(cachePath) ? (JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, Raw[]>) : {};
const windowSec = (opts.maxWaitH + opts.runWindowH) * 3600 + 3600;
const nowSec = Math.floor(Date.now() / 1000);
let fetched = 0;
for (const r of rows) {
  const start = Math.floor(r.entry_at / 60) * 60;
  const end = Math.min(start + windowSec, Math.floor(nowSec / 60) * 60 - 120);
  const have = cache[r.id];
  if (have?.length && have.at(-1)![0] >= end - 60) continue;
  const out: Raw[] = [];
  let cur = start;
  while (cur <= end) {
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${r.symbol}&interval=1m&limit=1500&startTime=${cur * 1000}&endTime=${end * 1000}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${r.symbol}: HTTP ${res.status} ${await res.text()}`);
    const list = (await res.json()) as [number, string, string, string, string][];
    if (!list.length) break;
    for (const k of list) out.push([k[0] / 1000, +k[1], +k[2], +k[3], +k[4]]);
    cur = list.at(-1)![0] / 1000 + 60;
    await new Promise(res2 => setTimeout(res2, 120));
  }
  cache[r.id] = out;
  fetched++;
}
if (fetched) fs.writeFileSync(cachePath, JSON.stringify(cache));

// ---------- Mô phỏng ----------
const noValidUntil = args.includes('--no-valid-until');
const trades: RefinedTrade[] = [];
for (const r of rows) {
  const alert: RefinedAlert = {
    id: r.alert_id,
    analysisId: r.analysis_id,
    symbol: r.symbol,
    setupIndex: r.setup_index,
    direction: r.direction,
    entryLow: r.entry_low,
    entryHigh: r.entry_high,
    stopLoss: r.stop_loss,
    takeProfits: JSON.parse(r.take_profits) as number[],
    validUntil: noValidUntil ? Number.MAX_SAFE_INTEGER : r.valid_until,
  };
  const candles: Candle[] = (cache[r.id] ?? []).map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 0 }));
  const lastTime = candles.at(-1)?.time ?? r.entry_at;
  const { trade } = advanceRefined(startRefined(alert, r.entry_at, r.entry_at), alert, candles, opts, lastTime + 60);
  // Trượt giá khi dính SL (%): trừ thêm slip/riskPct R cho lệnh thoát SL.
  const slip = numArg('--slip', 0);
  trades.push(slip && trade.exitReason === 'SL' ? { ...trade, realizedR: trade.realizedR! - slip / trade.riskPct! } : trade);
}

const s = summarizeRefined(trades);
const closed = trades.filter(t => t.status === 'CLOSED').sort((a, b) => a.entryAt! - b.entryAt!);
const half = Math.floor(closed.length / 2);
const avg = (xs: RefinedTrade[]) => (xs.length ? Math.round((xs.reduce((a, t) => a + t.realizedR!, 0) / xs.length) * 100) / 100 : 0);
const by = (pred: (t: RefinedTrade) => boolean) => {
  const xs = closed.filter(pred);
  return `${xs.length} lệnh, ${avg(xs)}R/lệnh`;
};

console.log(
  `Tham số: ${Math.round(opts.targetWeight * 100)}% @${opts.targetR}R${opts.midWeight > 0 ? `, ${Math.round(opts.midWeight * 100)}% @${opts.midR}R` : ''}, còn lại → TP cuối, BE · buffer ${opts.slBufferPct}% · chờ ${opts.maxWaitH}h · minRR ${opts.minRr} · phí ${opts.feePct}%${numArg('--slip', 0) ? ` · trượt SL ${numArg('--slip', 0)}%` : ''}${noValidUntil ? ' · bỏ validUntil' : ''}`,
);
console.log(`Setup: ${rows.length} · vào: ${closed.length + s.open} · đóng: ${s.closed} · đang mở: ${s.open} · bỏ: ${s.skipped} ${JSON.stringify(s.skippedByReason)}`);
console.log(
  `Exp ${s.avgR}R · tổng ${s.totalR}R · win ${s.winRate}% · PF ${s.profitFactor ?? '—'} · max DD ${s.maxDrawdownR}R · bỏ top 3 ${s.avgRExTop3 ?? '—'}R · H1 ${avg(closed.slice(0, half))} → H2 ${avg(closed.slice(half))}`,
);
console.log(`BTC: ${by(t => t.symbol === 'BTCUSDT')} · altcoin: ${by(t => t.symbol !== 'BTCUSDT')}`);
const reasons = new Map<string, number>();
for (const t of closed) reasons.set(t.exitReason!, (reasons.get(t.exitReason!) ?? 0) + 1);
console.log(`Thoát: ${[...reasons].map(([k, v]) => `${k} ${v}`).join(' · ')}`);
if (args.includes('--list')) {
  for (const t of closed) {
    console.log(`  #${t.alertId} ${t.symbol} ${t.direction} SL ${t.riskPct!.toFixed(2)}% ${t.exitReason} ${t.realizedR}R`);
  }
}
