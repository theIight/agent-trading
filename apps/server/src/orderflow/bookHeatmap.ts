import { cleanPrice } from '@wca/shared';
import type { BookSample } from './localBook.ts';

// Heatmap sổ lệnh: gom mẫu sổ lệnh (đã gom bucket) thành cột thời gian, mỗi ô = khối lượng lệnh chờ trung bình.

export interface HeatColumn {
  /** Unix giây mở cột. */
  t: number;
  /** Basis nguồn − chart của cột. */
  shift: number;
  /** Phẳng [ix, qty, ...], ix tăng dần. */
  data: number[];
}

export interface BuildHeatmapOptions {
  colSec: number;
  bucket: number;
  /** Basis tại thời điểm `t` (giây). */
  basisAt: (t: number) => number;
  /** Bỏ ô < tỷ lệ này × ô lớn nhất của cột (mặc định 0.1 %). */
  minFrac?: number;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Mở cột chứa `t`. */
export const colStart = (t: number, colSec: number) => Math.floor(t / colSec) * colSec;

/**
 * Gom `samples` (tăng dần theo t) thành cột: trung bình qty (bid + ask cộng chung) theo số mẫu trong cột;
 * bucket vắng trong một mẫu tính là 0. Cột không có mẫu thì không xuất hiện.
 * `shift` = basis tại cuối cột (cột đang chạy: tại thời điểm mẫu cuối).
 */
export function buildHeatColumns(samples: readonly BookSample[], o: BuildHeatmapOptions): HeatColumn[] {
  const { colSec, bucket, basisAt, minFrac = 0.001 } = o;
  if (!(colSec > 0) || !(bucket > 0)) return [];
  const out: HeatColumn[] = [];
  let cur: { t: number; n: number; lastT: number; sum: Map<number, number> } | null = null;
  const flush = () => {
    if (!cur || !cur.n) return;
    let max = 0;
    for (const q of cur.sum.values()) max = Math.max(max, q);
    const min = max * minFrac;
    const cells = [...cur.sum.entries()].filter(([, q]) => q > 0 && q >= min).sort((a, b) => a[0] - b[0]);
    const data: number[] = [];
    for (const [ix, q] of cells) {
      const avg = r3(q / cur.n);
      if (avg > 0) data.push(ix, avg);
    }
    out.push({ t: cur.t, shift: cleanPrice(basisAt(Math.min(cur.t + colSec, cur.lastT))), data });
  };
  for (const s of samples) {
    const t = colStart(s.t, colSec);
    if (!cur || cur.t !== t) {
      flush();
      cur = { t, n: 0, lastT: s.t, sum: new Map() };
    }
    cur.n++;
    cur.lastT = s.t;
    for (const side of [s.bids, s.asks]) {
      for (const [p, q] of side) {
        const ix = Math.round(p / bucket);
        cur.sum.set(ix, (cur.sum.get(ix) ?? 0) + q);
      }
    }
  }
  flush();
  return out;
}

export interface LiveCells {
  /** Unix giây mẫu mới nhất. */
  t: number;
  /** Phẳng [ix, qty, lastSeen, ...], ix tăng dần. */
  data: number[];
}

/**
 * Mức giá còn hiện hữu: duyệt mẫu trong `graceSec` giây tính tới mẫu mới nhất (≤ `now`), từ mới về cũ; mỗi bucket lấy lần
 * xuất hiện gần nhất (qty của mẫu đó, bid + ask cộng chung, bỏ ô < `minFrac` × ô lớn nhất của mẫu). Không có mẫu → null.
 */
export function buildLiveCells(
  samples: readonly BookSample[],
  o: { bucket: number; now: number; graceSec: number; minFrac?: number },
): LiveCells | null {
  const { bucket, now, graceSec, minFrac = 0.001 } = o;
  if (!(bucket > 0)) return null;
  let end = samples.length;
  while (end > 0 && samples[end - 1]!.t > now) end--;
  const latest = samples[end - 1];
  if (!latest) return null;
  const seen = new Map<number, [number, number]>();
  for (let i = end - 1; i >= 0 && samples[i]!.t >= latest.t - graceSec; i--) {
    const s = samples[i]!;
    const sum = new Map<number, number>();
    for (const side of [s.bids, s.asks]) {
      for (const [p, q] of side) {
        const ix = Math.round(p / bucket);
        sum.set(ix, (sum.get(ix) ?? 0) + q);
      }
    }
    let max = 0;
    for (const q of sum.values()) max = Math.max(max, q);
    const min = max * minFrac;
    for (const [ix, q] of sum) {
      if (seen.has(ix) || !(q > 0) || q < min) continue;
      const r = r3(q);
      if (r > 0) seen.set(ix, [r, s.t]);
    }
  }
  const data: number[] = [];
  for (const ix of [...seen.keys()].sort((a, b) => a - b)) {
    const [q, t] = seen.get(ix)!;
    data.push(ix, q, t);
  }
  return { t: latest.t, data };
}
