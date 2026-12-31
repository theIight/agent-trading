import { BINANCE_FUTURES_REST } from './collector.ts';

// Đo ngưỡng order flow cho một symbol Binance USDⓈ-M futures từ dữ liệu công khai (không cần key, không ghi DB).
// Quy tắc (plans/orderflow-top-coins.md):
//   bucket   ≈ 0,02% giá, làm tròn về 1/2/5 × 10ⁿ và ≥ tick size;
//   bigTrade ≈ phân vị 99,5 của tổng lệnh chủ động cùng phía trong 1 giây (aggTrade);
//   absorb   ≈ 8 × bigTrade;
//   wallMin  ≈ phân vị 95 khối lượng mỗi bucket trong ±2% quanh giá (depth 1000 mức).

/** Nghỉ giữa các request REST (aggTrades weight 20) để giữ tốc độ vừa phải. */
const DELAY_MS = 1000;
const MAX_TRADE_PAGES = 40;
/** Ít nhóm (giây, phía) hơn mức này thì phân vị 99,5 chỉ là lệnh lớn nhất, không dùng được. */
export const MIN_TRADE_GROUPS = 20;

export interface OrderflowThresholds {
  bucket: number;
  bigTrade: number;
  absorb: number;
  wallMin: number;
}

export interface FuturesSymbol {
  symbol: string;
  tick: number;
}

export interface AggTrade {
  a: number;
  p: string;
  q: string;
  T: number;
  m: boolean;
}

export interface DepthLevels {
  bids: [string, string][];
  asks: [string, string][];
}

export interface CalibrationResult extends OrderflowThresholds {
  mid: number;
  measured: {
    aggTrades: number;
    coveredMin: number;
    secSideGroups: number;
    p995SecQty: number;
    bigTradeUsd: number;
    bookRangePct: [number, number];
    wallBuckets: number;
    wallMinUsd: number;
  };
}

/** Làm tròn về 1/2/5 × 10ⁿ gần nhất (theo thang log). */
function niceStep(x: number): number {
  const e = Math.floor(Math.log10(x));
  const cands = [1, 2, 5, 10].map(m => m * 10 ** e);
  return cands.reduce((best, c) => (Math.abs(Math.log(c / x)) < Math.abs(Math.log(best / x)) ? c : best));
}
/** Làm tròn 2 chữ số có nghĩa. */
const sig2 = (x: number) => (x > 0 ? Number(x.toPrecision(2)) : 0);
/** Bỏ nhiễu dấu phẩy động (0.30000000000000004 → 0.3). */
const clean = (x: number) => Number(x.toPrecision(12));

function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]!;
}

/** Tính ngưỡng từ sổ lệnh + aggTrade đã tải. */
export function computeThresholds(depth: DepthLevels, trades: readonly AggTrade[], tick: number): CalibrationResult {
  if (!depth.bids.length || !depth.asks.length) throw new Error('sổ lệnh trống');
  const mid = (Number(depth.bids[0]![0]) + Number(depth.asks[0]![0])) / 2;
  const bucket = clean(Math.max(tick, niceStep(mid * 0.0002)));

  // Gom sổ lệnh theo bucket (giống collector: cận dưới = floor(price / bucket) × bucket), chỉ trong ±2% quanh giá.
  const perBucket = new Map<string, number>();
  for (const [side, levels] of [['B', depth.bids], ['A', depth.asks]] as const) {
    for (const [p, q] of levels) {
      const price = Number(p);
      if (Math.abs(price - mid) > mid * 0.02) continue;
      const key = `${side}${Math.floor(price / bucket + 1e-9)}`;
      perBucket.set(key, (perBucket.get(key) ?? 0) + Number(q));
    }
  }
  const wallMin = sig2(quantile([...perBucket.values()], 0.95));

  // Tổng lệnh chủ động cùng phía mỗi giây (m=true → bên mua là maker → chủ động bán).
  const perSec = new Map<string, number>();
  for (const t of trades) {
    const key = `${Math.floor(t.T / 1000)}${t.m ? 'S' : 'B'}`;
    perSec.set(key, (perSec.get(key) ?? 0) + Number(t.q));
  }
  if (perSec.size < MIN_TRADE_GROUPS) throw new Error('quá ít giao dịch để đo ngưỡng');
  const p995 = quantile([...perSec.values()], 0.995);
  const bigTrade = sig2(p995);
  if (!(bigTrade > 0) || !(wallMin > 0)) throw new Error('khối lượng đo được bằng 0');

  const pct = (price: string) => Math.round(((Number(price) - mid) / mid) * 10_000) / 100;
  return {
    bucket,
    bigTrade,
    absorb: sig2(8 * bigTrade),
    wallMin,
    mid: clean(mid),
    measured: {
      aggTrades: trades.length,
      coveredMin: Math.round(((trades.at(-1)!.T - trades[0]!.T) / 60_000) * 10) / 10,
      secSideGroups: perSec.size,
      p995SecQty: clean(p995),
      bigTradeUsd: Math.round(bigTrade * mid),
      bookRangePct: [pct(depth.bids.at(-1)![0]), pct(depth.asks.at(-1)![0])],
      wallBuckets: perBucket.size,
      wallMinUsd: Math.round(wallMin * mid),
    },
  };
}

async function getJson<T>(path: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(15_000);
  const res = await fetchImpl(`${BINANCE_FUTURES_REST}${path}`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw new Error(`Binance futures HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Hợp đồng perp USDT đang giao dịch (tên chỉ gồm A-Z, 0-9 như symbol trên chart). */
export async function fetchFuturesSymbols(fetchImpl: typeof fetch = fetch): Promise<FuturesSymbol[]> {
  type Info = { symbol: string; status: string; quoteAsset: string; contractType: string; filters: { filterType: string; tickSize?: string }[] };
  const { symbols } = await getJson<{ symbols: Info[] }>('/fapi/v1/exchangeInfo', fetchImpl);
  return symbols
    .filter(s => s.status === 'TRADING' && s.quoteAsset === 'USDT' && s.contractType.includes('PERPETUAL') && /^[A-Z0-9]+$/.test(s.symbol))
    .map(s => ({ symbol: s.symbol, tick: Number(s.filters.find(f => f.filterType === 'PRICE_FILTER')?.tickSize ?? 0) }));
}

export interface CalibrateOptions {
  windowMin?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  delayMs?: number;
  now?: () => number;
}

/** Tải depth + aggTrade của `windowMin` phút gần nhất (tối đa 40 trang) rồi tính ngưỡng. */
export async function calibrate({ symbol, tick }: FuturesSymbol, opts: CalibrateOptions = {}): Promise<CalibrationResult> {
  const { windowMin = 10, fetchImpl = fetch, signal, delayMs = DELAY_MS } = opts;
  const get = <T>(path: string) => getJson<T>(path, fetchImpl, signal);
  const pause = async () => {
    await new Promise(r => setTimeout(r, delayMs));
    signal?.throwIfAborted();
  };
  const depth = await get<DepthLevels>(`/fapi/v1/depth?symbol=${symbol}&limit=1000`);

  // aggTrades: lấy trang mới nhất rồi lùi theo fromId tới khi phủ đủ cửa sổ.
  const until = (opts.now ?? Date.now)() - windowMin * 60_000;
  await pause();
  let page = await get<AggTrade[]>(`/fapi/v1/aggTrades?symbol=${symbol}&limit=1000`);
  let trades = page;
  for (let i = 1; i < MAX_TRADE_PAGES && page.length && page[0]!.T > until; i++) {
    const first = trades[0]!.a;
    await pause();
    page = (await get<AggTrade[]>(`/fapi/v1/aggTrades?symbol=${symbol}&fromId=${Math.max(0, first - 1000)}&limit=1000`)).filter(t => t.a < first);
    trades = [...page, ...trades];
  }
  return computeThresholds(depth, trades.filter(t => t.T >= until), tick);
}
