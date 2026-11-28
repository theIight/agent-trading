import { decodeSample, encodeSample } from '../orderflow/sampleCodec.ts';
import { ORDERFLOW_SCHEMA, ORDERFLOW_TABLES, type Db } from './index.ts';

// Chuyển bảng order flow cũ từ DB chính sang DB order flow (đã ATTACH bởi `openDb`), mã hoá lại `book_samples`
// sang BLOB v2 (giữ nguyên nội dung mẫu: không cắt vùng giá, giữ cả bucket qty 0 vì trung vị ngưỡng tường có đếm chúng), rồi xoá bảng cũ và VACUUM DB chính.
// Chỉ chạy khi server đã dừng (`scripts/orderflow-migrate.ts`).

export interface MigrateTableReport {
  table: string;
  rows: number;
  /** Byte cột `data` (chỉ book_samples) trước / sau khi mã hoá lại. */
  bytesBefore?: number;
  bytesAfter?: number;
}

export interface MigrateReport {
  tables: MigrateTableReport[];
  dryRun: boolean;
}

export interface MigrateOptions {
  dryRun?: boolean;
  /** Số dòng mỗi giao dịch khi chép book_samples. */
  batch?: number;
  /** Dry run: số mẫu dùng để ước tính kích thước sau mã hoá. */
  estimateRows?: number;
  log?: (msg: string) => void;
}

const OF = ORDERFLOW_SCHEMA;

function mainTables(db: Db): Set<string> {
  return new Set((db.prepare(`SELECT name FROM main.sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name));
}

function reencode(data: Buffer | string): Buffer {
  return encodeSample(decodeSample(data));
}

type SampleRow = { symbol: string; t: number; data: Buffer | string };

function copyBookSamples(db: Db, batch: number, log?: (msg: string) => void): MigrateTableReport {
  const total = (db.prepare('SELECT COUNT(*) AS n FROM main.book_samples').get() as { n: number }).n;
  const first = db.prepare('SELECT symbol, t, data FROM main.book_samples ORDER BY symbol, t LIMIT ?');
  const next = db.prepare('SELECT symbol, t, data FROM main.book_samples WHERE (symbol, t) > (?, ?) ORDER BY symbol, t LIMIT ?');
  const ins = db.prepare(`INSERT OR REPLACE INTO ${OF}.book_samples (symbol, t, data) VALUES (?, ?, ?)`);
  const write = db.transaction((rows: SampleRow[]) => {
    let before = 0;
    let after = 0;
    for (const r of rows) {
      const enc = reencode(r.data);
      before += typeof r.data === 'string' ? Buffer.byteLength(r.data) : r.data.length;
      after += enc.length;
      ins.run(r.symbol, r.t, enc);
    }
    return { before, after };
  });
  let rows = first.all(batch) as SampleRow[];
  let done = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let lastPct = -1;
  while (rows.length) {
    const r = write(rows);
    bytesBefore += r.before;
    bytesAfter += r.after;
    done += rows.length;
    const pct = Math.floor((done / Math.max(1, total)) * 10) * 10;
    if (pct !== lastPct) {
      log?.(`  book_samples ${done}/${total} (${pct}%)`);
      lastPct = pct;
    }
    const last = rows.at(-1)!;
    rows = next.all(last.symbol, last.t, batch) as SampleRow[];
  }
  return { table: 'book_samples', rows: done, bytesBefore, bytesAfter };
}

function columns(db: Db, table: string): string[] {
  return (db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map(c => c.name);
}

function estimateBookSamples(db: Db, sampleRows: number): MigrateTableReport {
  const agg = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM main.book_samples').get() as { n: number; bytes: number };
  const sample = db.prepare('SELECT data FROM main.book_samples ORDER BY t DESC LIMIT ?').all(sampleRows) as { data: Buffer | string }[];
  let before = 0;
  let after = 0;
  for (const r of sample) {
    before += typeof r.data === 'string' ? Buffer.byteLength(r.data) : r.data.length;
    after += reencode(r.data).length;
  }
  return { table: 'book_samples', rows: agg.n, bytesBefore: agg.bytes, bytesAfter: before ? Math.round((agg.bytes * after) / before) : 0 };
}

export function migrateOrderflow(db: Db, opts: MigrateOptions = {}): MigrateReport {
  const dryRun = opts.dryRun ?? false;
  const present = mainTables(db);
  const tables = ORDERFLOW_TABLES.filter(t => present.has(t));
  const report: MigrateReport = { tables: [], dryRun };
  if (!tables.length) return report;

  for (const table of tables) {
    if (table === 'book_samples') {
      report.tables.push(dryRun ? estimateBookSamples(db, opts.estimateRows ?? 500) : copyBookSamples(db, opts.batch ?? 2000, opts.log));
      continue;
    }
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM main.${table}`).get() as { n: number }).n;
    if (!dryRun) {
      const cols = columns(db, table).join(', ');
      db.prepare(`INSERT OR IGNORE INTO ${OF}.${table} (${cols}) SELECT ${cols} FROM main.${table}`).run();
      opts.log?.(`  ${table} ${n} dòng`);
    }
    report.tables.push({ table, rows: n });
  }
  if (dryRun) return report;

  // Kiểm tra trước khi xoá bảng cũ: DB mới phải có ít nhất số dòng đã chép.
  for (const r of report.tables) {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${OF}.${r.table}`).get() as { n: number }).n;
    if (n < r.rows) throw new Error(`${r.table}: DB order flow có ${n} dòng < ${r.rows} dòng cũ — không xoá bảng cũ`);
  }
  for (const table of tables) db.exec(`DROP TABLE main.${table}`);
  opts.log?.('  VACUUM DB chính…');
  db.pragma('main.wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM main');
  return report;
}
