import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { Db } from '../db/index.ts';
import type { BaseHeatColumn } from './bookHeatmap.ts';

// Cột heatmap sổ lệnh gộp sẵn 5 phút (`book_heat_cols`): xem lịch sử dài mà không phải giải mã lại mẫu thô 10 giây.
// `data` = deflateRaw(JSON phẳng `[Δix, qty × 1000, …]`), số nguyên.

export function encodeHeatCells(data: readonly number[]): Buffer {
  const out: number[] = new Array(data.length);
  let prev = 0;
  for (let i = 0; i < data.length; i += 2) {
    out[i] = data[i]! - prev;
    out[i + 1] = Math.round(data[i + 1]! * 1000);
    prev = data[i]!;
  }
  return deflateRawSync(JSON.stringify(out));
}

export function decodeHeatCells(buf: Buffer): number[] {
  const out = JSON.parse(inflateRawSync(buf).toString('utf8')) as number[];
  let ix = 0;
  for (let i = 0; i < out.length; i += 2) {
    ix += out[i]!;
    out[i] = ix;
    out[i + 1] = out[i + 1]! / 1000;
  }
  return out;
}

export class HeatColumnStore {
  constructor(
    private readonly db: Db,
    /** Thời gian giữ cột (giờ). */
    readonly retainH: number,
  ) {}

  /** Mở cột của cột mới nhất đã lưu. */
  lastT(symbol: string): number | null {
    return (this.db.prepare('SELECT MAX(t) AS t FROM book_heat_cols WHERE symbol = ?').get(symbol) as { t: number | null }).t;
  }

  insert(symbol: string, cols: readonly BaseHeatColumn[]): void {
    const ins = this.db.prepare('INSERT OR REPLACE INTO book_heat_cols (symbol, t, n, shift, data) VALUES (?, ?, ?, ?, ?)');
    this.db.transaction(() => {
      for (const c of cols) ins.run(symbol, c.t, c.n, c.shift, encodeHeatCells(c.data));
    })();
  }

  /** Cột có `from <= t < to`, tăng dần. */
  read(symbol: string, from: number, to: number): BaseHeatColumn[] {
    const rows = this.db
      .prepare('SELECT t, n, shift, data FROM book_heat_cols WHERE symbol = ? AND t >= ? AND t < ? ORDER BY t')
      .all(symbol, from, to) as { t: number; n: number; shift: number; data: Buffer }[];
    return rows.map(r => ({ t: r.t, n: r.n, shift: r.shift, data: decodeHeatCells(r.data) }));
  }

  prune(symbol: string, now: number): void {
    this.db.prepare('DELETE FROM book_heat_cols WHERE symbol = ? AND t < ?').run(symbol, now - this.retainH * 3600);
  }
}
