import type { Db } from '../db/index.ts';
import type { OrderflowThresholds } from './calibrate.ts';

/** Lựa chọn trên UI + ngưỡng tự đo của một coin (bảng `orderflow_symbols`). */
export interface OrderflowSymbolRow {
  symbol: string;
  enabled: boolean;
  /** null = theo mặc định env. */
  heatmap: boolean | null;
  thresholds: OrderflowThresholds | null;
}

interface Row {
  symbol: string;
  enabled: number;
  heatmap: number | null;
  bucket: number | null;
  big_trade: number | null;
  absorb: number | null;
  wall_min: number | null;
}

export class OrderflowSymbolRepo {
  constructor(private readonly db: Db) {}

  list(): OrderflowSymbolRow[] {
    return (this.db.prepare('SELECT * FROM orderflow_symbols ORDER BY created_at, symbol').all() as Row[]).map(r => ({
      symbol: r.symbol,
      enabled: r.enabled === 1,
      heatmap: r.heatmap === null ? null : r.heatmap === 1,
      thresholds:
        r.bucket !== null && r.big_trade !== null && r.absorb !== null && r.wall_min !== null
          ? { bucket: r.bucket, bigTrade: r.big_trade, absorb: r.absorb, wallMin: r.wall_min }
          : null,
    }));
  }

  setEnabled(symbol: string, enabled: boolean, nowSec: number): void {
    this.db
      .prepare(
        `INSERT INTO orderflow_symbols (symbol, enabled, created_at, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(symbol, enabled ? 1 : 0, nowSec, nowSec);
  }

  /** Coin đang bật mà chỉ có trong env (chưa có dòng) thì tạo dòng đang bật. */
  setHeatmap(symbol: string, on: boolean, nowSec: number): void {
    this.db
      .prepare(
        `INSERT INTO orderflow_symbols (symbol, enabled, heatmap, created_at, updated_at) VALUES (?, 1, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET heatmap = excluded.heatmap, updated_at = excluded.updated_at`,
      )
      .run(symbol, on ? 1 : 0, nowSec, nowSec);
  }

  /** Lưu ngưỡng đo được; coin chỉ có trong env (chưa có dòng) thì tạo dòng đang bật. */
  setThresholds(symbol: string, t: OrderflowThresholds, nowSec: number): void {
    this.db
      .prepare(
        `INSERT INTO orderflow_symbols (symbol, enabled, bucket, big_trade, absorb, wall_min, calibrated_at, created_at, updated_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET bucket = excluded.bucket, big_trade = excluded.big_trade, absorb = excluded.absorb,
           wall_min = excluded.wall_min, calibrated_at = excluded.calibrated_at, updated_at = excluded.updated_at`,
      )
      .run(symbol, t.bucket, t.bigTrade, t.absorb, t.wallMin, nowSec, nowSec, nowSec);
  }
}
