import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { openReadonlyDb } from '../db/index.ts';
import { BinanceOrderflow, type LiveComputeRequest, type OrderflowSource, type OrderflowSourceRef } from './binanceOrderflow.ts';
import { BookCollector } from './collector.ts';

// Worker thread: tính phần nặng của /api/orderflow/:symbol/levels (parse mẫu sổ lệnh, snapshot, lịch sử tường)
// ngoài event loop chính. Mở SQLite riêng ở chế độ chỉ đọc (WAL cho phép đọc song song với collector đang ghi) và
// giữ cache mẫu / WallTracker riêng. Không mạng, không ghi DB.

export interface LiveWorkerData {
  dbPath: string;
  /** DB order flow (ATTACH); mặc định `orderflow.db` cạnh `dbPath`. */
  orderflowDbPath?: string;
  symbols: string[];
  sources: Record<string, OrderflowSourceRef>;
  buckets: Record<string, number>;
  absorptionQty: Record<string, number>;
  wallMin: Record<string, number>;
}

export interface LiveWorkerRequest {
  id: number;
  req: LiveComputeRequest;
}

export type LiveWorkerResponse = { id: number; ok: true; res: ReturnType<BinanceOrderflow['computeLive']> } | { id: number; ok: false; error: string };

/** Dựng BinanceOrderflow chỉ đọc từ SQLite (collector không start → không mở socket). */
export function createReadonlyOrderflow(cfg: LiveWorkerData, db: Database.Database): BinanceOrderflow {
  const collectors: Record<string, OrderflowSource> = {};
  for (const symbol of cfg.symbols) {
    collectors[symbol] = new BookCollector({ symbol, bucket: cfg.buckets[symbol] ?? 10, sampleSec: 10, retainH: 24, resyncMin: 30, bigTradeQty: Number.POSITIVE_INFINITY, db });
  }
  return new BinanceOrderflow({ collectors, sources: cfg.sources, buckets: cfg.buckets, absorptionQty: cfg.absorptionQty, wallMin: cfg.wallMin });
}

if (parentPort) {
  const cfg = workerData as LiveWorkerData;
  const db = openReadonlyDb(cfg.dbPath, cfg.orderflowDbPath);
  const orderflow = createReadonlyOrderflow(cfg, db);
  const port = parentPort;
  port.on('message', (m: LiveWorkerRequest) => {
    try {
      port.postMessage({ id: m.id, ok: true, res: orderflow.computeLive(m.req) } satisfies LiveWorkerResponse);
    } catch (err) {
      port.postMessage({ id: m.id, ok: false, error: (err as Error).message } satisfies LiveWorkerResponse);
    }
  });
}
