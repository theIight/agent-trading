import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

const MAIN_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS klines (
     symbol TEXT NOT NULL,
     tf TEXT NOT NULL,
     open_time INTEGER NOT NULL,
     open REAL NOT NULL,
     high REAL NOT NULL,
     low REAL NOT NULL,
     close REAL NOT NULL,
     volume REAL NOT NULL,
     PRIMARY KEY (symbol, tf, open_time)
   ) WITHOUT ROWID;`,
  `CREATE TABLE IF NOT EXISTS analyses (
     id TEXT PRIMARY KEY,
     symbol TEXT NOT NULL,
     primary_tf TEXT NOT NULL,
     tfs TEXT NOT NULL,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     finished_at INTEGER,
     result TEXT,
     error TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_analyses_symbol ON analyses(symbol, created_at DESC);`,
  // Alert chạm vùng entry của setup (crypto). Thời gian: unix giây.
  `CREATE TABLE IF NOT EXISTS price_alerts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     analysis_id TEXT NOT NULL,
     symbol TEXT NOT NULL,
     setup_index INTEGER NOT NULL,
     direction TEXT NOT NULL,
     entry_type TEXT NOT NULL,
     tf TEXT NOT NULL,
     entry_low REAL NOT NULL,
     entry_high REAL NOT NULL,
     stop_loss REAL NOT NULL,
     take_profits TEXT NOT NULL,
     risk_reward REAL,
     valid_until INTEGER NOT NULL,
     armed_at INTEGER NOT NULL,
     checked_until INTEGER,
     status TEXT NOT NULL,
     status_at INTEGER NOT NULL,
     trigger_price REAL,
     note TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_price_alerts_status ON price_alerts(status, symbol);`,
  `CREATE INDEX IF NOT EXISTS idx_price_alerts_analysis ON price_alerts(analysis_id);`,
  // Tin Telegram đã gửi cho phân tích (album kết quả) để alert trả lời vào. thread_id: NULL = topic mặc định, 0 = không topic.
  `CREATE TABLE IF NOT EXISTS telegram_messages (
     analysis_id TEXT NOT NULL,
     chat_id TEXT NOT NULL,
     thread_id INTEGER,
     message_id INTEGER NOT NULL,
     sent_at INTEGER NOT NULL
   );`,
  `CREATE INDEX IF NOT EXISTS idx_telegram_messages ON telegram_messages(analysis_id, sent_at);`,
  // Alert giá thủ công trên biểu đồ (chuột phải).
  `CREATE TABLE IF NOT EXISTS chart_alerts (
     id TEXT PRIMARY KEY,
     symbol TEXT NOT NULL,
     price REAL NOT NULL,
     type TEXT NOT NULL,
     color TEXT NOT NULL,
     opacity REAL NOT NULL,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     triggered_at INTEGER,
     note TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_chart_alerts_status_symbol ON chart_alerts(status, symbol);`,
  // Lịch sử lệnh và đánh giá hiệu quả setup (khớp entry, chạm TP, chạm SL).
  `CREATE TABLE IF NOT EXISTS setup_history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     alert_id INTEGER NOT NULL,
     analysis_id TEXT NOT NULL,
     symbol TEXT NOT NULL,
     setup_index INTEGER NOT NULL,
     direction TEXT NOT NULL,
     entry_type TEXT NOT NULL,
     tf TEXT NOT NULL,
     entry_price REAL NOT NULL,
     entry_at INTEGER NOT NULL,
     stop_loss REAL NOT NULL,
     take_profits TEXT NOT NULL,
     hit_tps TEXT NOT NULL,
     exit_price REAL,
     exit_at INTEGER,
     status TEXT NOT NULL,
     realized_rr REAL,
     pnl_pct REAL,
     note TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_setup_history_symbol ON setup_history(symbol, status);`,
  `CREATE INDEX IF NOT EXISTS idx_setup_history_alert ON setup_history(alert_id);`,
  // Entry tinh chỉnh theo nến đảo chiều 1m (shadow): 1 dòng / alert gốc; `data` = RefinedTrade JSON.
  `CREATE TABLE IF NOT EXISTS refined_trades (
     alert_id INTEGER PRIMARY KEY,
     symbol TEXT NOT NULL,
     status TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     data TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
  `CREATE INDEX IF NOT EXISTS idx_refined_trades_status ON refined_trades(status, symbol);`,
  // Auto scan: kế hoạch theo dõi mỗi lane mỗi ngày (từ phân tích htf-scan) + trigger / điều kiện huỷ. Thời gian: unix giây.
  `CREATE TABLE IF NOT EXISTS auto_plans (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     lane_id TEXT NOT NULL,
     symbol TEXT NOT NULL,
     scan_date TEXT NOT NULL,
     htf_analysis_id TEXT NOT NULL,
     decision TEXT,
     reason TEXT,
     status TEXT NOT NULL,
     status_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     active_at INTEGER,
     ltf_runs INTEGER NOT NULL DEFAULT 0,
     htf_reruns INTEGER NOT NULL DEFAULT 0,
     last_ltf_at INTEGER,
     note TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_auto_plans_lane ON auto_plans(lane_id, symbol, scan_date);`,
  `CREATE INDEX IF NOT EXISTS idx_auto_plans_htf ON auto_plans(htf_analysis_id);`,
  `CREATE TABLE IF NOT EXISTS auto_triggers (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     plan_id INTEGER NOT NULL,
     role TEXT NOT NULL,
     kind TEXT NOT NULL,
     low REAL NOT NULL,
     high REAL NOT NULL,
     close_tf TEXT,
     side TEXT,
     note TEXT,
     status TEXT NOT NULL,
     status_at INTEGER NOT NULL,
     checked_until INTEGER,
     fired_price REAL,
     ltf_analysis_id TEXT,
     skip_reason TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_auto_triggers_plan ON auto_triggers(plan_id, status);`,
  // Lane tạm dừng do hết hạn mức (unix giây) + việc hoãn tới khi hết dừng (HTF / LTF).
  `CREATE TABLE IF NOT EXISTS auto_lane_pauses (
     lane_id TEXT PRIMARY KEY,
     until INTEGER NOT NULL,
     reason TEXT,
     created_at INTEGER NOT NULL
   );`,
  `CREATE TABLE IF NOT EXISTS auto_deferred (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     lane_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     symbol TEXT NOT NULL,
     scan_date TEXT NOT NULL,
     plan_id INTEGER,
     trigger_id INTEGER,
     rerun INTEGER NOT NULL DEFAULT 0,
     retry INTEGER NOT NULL DEFAULT 0,
     not_before INTEGER NOT NULL,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     note TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_auto_deferred_status ON auto_deferred(status, not_before);`,
  // Phiên "Canh & phân tích lại" (unix giây). triggers / checked_until: JSON, cùng thứ tự.
  `CREATE TABLE IF NOT EXISTS reanalysis_watches (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     analysis_id TEXT NOT NULL,
     symbol TEXT NOT NULL,
     primary_tf TEXT NOT NULL,
     tfs TEXT NOT NULL,
     triggers TEXT NOT NULL,
     checked_until TEXT NOT NULL,
     status TEXT NOT NULL,
     status_at INTEGER NOT NULL,
     active_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     fired_at INTEGER,
     fired_trigger INTEGER,
     fired_price REAL,
     new_analysis_id TEXT,
     retry_at INTEGER,
     retried INTEGER NOT NULL DEFAULT 0,
     note TEXT
   );`,
  `CREATE INDEX IF NOT EXISTS idx_reanalysis_watches_status ON reanalysis_watches(status);`,
  `CREATE INDEX IF NOT EXISTS idx_reanalysis_watches_analysis ON reanalysis_watches(analysis_id);`,
  // Coin theo dõi order flow chọn trên UI (ghi đè danh sách env) + ngưỡng tự đo (NULL = chưa đo).
  `CREATE TABLE IF NOT EXISTS orderflow_symbols (
     symbol TEXT PRIMARY KEY,
     enabled INTEGER NOT NULL,
     bucket REAL,
     big_trade REAL,
     absorb REAL,
     wall_min REAL,
     calibrated_at INTEGER,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
];

// Dữ liệu order flow tạm thời (giữ vài chục giờ, ghi liên tục) nằm ở file riêng, gắn vào kết nối chính bằng
// `ATTACH ... AS of`. Truy vấn không ghi schema: SQLite tìm bảng ở main → temp → of, nên code đọc/ghi không đổi.
// Nhờ vậy DB chính nhỏ, sao lưu được; file order flow dùng auto_vacuum INCREMENTAL để không phình sau khi xoá theo hạn.
export const ORDERFLOW_SCHEMA = 'of';
/** Bảng từng nằm trong DB chính (cần chuyển); bảng tạo sau khi tách file (`book_heat_cols`) không thuộc danh sách. */
export const ORDERFLOW_TABLES = ['book_samples', 'big_trades', 'liquidations', 'open_interest', 'venue_volume'] as const;

const ORDERFLOW_MIGRATIONS: string[] = [
  // Order flow Binance: mẫu sổ lệnh gom theo bucket (BLOB `sampleCodec`) + lệnh khớp lớn.
  // Bảng rowid (không WITHOUT ROWID): blob 1–3KB nằm gọn trong trang; WITHOUT ROWID chỉ giữ ~1KB/dòng trong trang,
  // phần còn lại tràn sang overflow page lấp dở → file to gấp đôi dữ liệu (đo 2026-11-28: 569MB vs 310MB).
  `CREATE TABLE IF NOT EXISTS of.book_samples (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (symbol, t)
   );`,
  // Cột heatmap sổ lệnh gộp sẵn 5 phút (`orderflow/heatStore.ts`), giữ lâu hơn cửa sổ mẫu thô nằm trong RAM.
  `CREATE TABLE IF NOT EXISTS of.book_heat_cols (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     n INTEGER NOT NULL,
     shift REAL NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (symbol, t)
   );`,
  `CREATE TABLE IF NOT EXISTS of.big_trades (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     price REAL NOT NULL,
     qty REAL NOT NULL,
     side TEXT NOT NULL
   );`,
  `CREATE INDEX IF NOT EXISTS of.idx_big_trades ON big_trades(symbol, t);`,
  // Thanh lý thật (đã gộp theo giây/sàn/phía) + open interest 5 phút cho heatmap thanh lý ước tính.
  `CREATE TABLE IF NOT EXISTS of.liquidations (
     symbol TEXT NOT NULL,
     venue TEXT NOT NULL,
     t INTEGER NOT NULL,
     side TEXT NOT NULL,
     price REAL NOT NULL,
     qty REAL NOT NULL
   );`,
  `CREATE INDEX IF NOT EXISTS of.idx_liquidations ON liquidations(symbol, t);`,
  `CREATE TABLE IF NOT EXISTS of.open_interest (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     oi REAL NOT NULL,
     PRIMARY KEY (symbol, t)
   ) WITHOUT ROWID;`,
  // Volume nến đã đóng từng sàn (volume gộp).
  `CREATE TABLE IF NOT EXISTS of.venue_volume (
     symbol TEXT NOT NULL,
     venue TEXT NOT NULL,
     tf TEXT NOT NULL,
     t INTEGER NOT NULL,
     volume REAL NOT NULL,
     PRIMARY KEY (symbol, venue, tf, t)
   ) WITHOUT ROWID;`,
];

export interface OpenDbOptions {
  /** File DB order flow; mặc định `orderflow.db` cạnh DB chính (`:memory:` khi DB chính là `:memory:`). */
  orderflowPath?: string;
}

/** Đường dẫn DB order flow mặc định cho một DB chính. */
export function defaultOrderflowPath(dbPath: string): string {
  return dbPath === ':memory:' ? ':memory:' : path.join(path.dirname(dbPath), 'orderflow.db');
}

function attachOrderflow(db: Db, orderflowPath: string): void {
  db.prepare(`ATTACH DATABASE ? AS ${ORDERFLOW_SCHEMA}`).run(orderflowPath);
}

export function openDb(dbPath: string, opts: OpenDbOptions = {}): Db {
  const ofPath = opts.orderflowPath ?? defaultOrderflowPath(dbPath);
  for (const p of [dbPath, ofPath]) if (p !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // WAL + NORMAL: không fsync mỗi giao dịch; mất điện chỉ có thể mất giao dịch cuối, không hỏng DB.
  db.pragma('synchronous = NORMAL');
  attachOrderflow(db, ofPath);
  // page_size / auto_vacuum chỉ có hiệu lực khi file còn rỗng (trước WAL và trước khi tạo bảng); file cũ giữ nguyên.
  // Trang 16KB: mẫu sổ lệnh 1–3KB xếp kín trang hơn trang 4KB.
  db.pragma(`${ORDERFLOW_SCHEMA}.page_size = 16384`);
  db.pragma(`${ORDERFLOW_SCHEMA}.auto_vacuum = INCREMENTAL`);
  db.pragma(`${ORDERFLOW_SCHEMA}.journal_mode = WAL`);
  db.pragma(`${ORDERFLOW_SCHEMA}.synchronous = NORMAL`);
  for (const sql of MAIN_MIGRATIONS) db.exec(sql);
  for (const sql of ORDERFLOW_MIGRATIONS) db.exec(sql);
  addColumnIfMissing(db, 'analyses', 'runner', 'TEXT');
  addColumnIfMissing(db, 'analyses', 'model', 'TEXT');
  addColumnIfMissing(db, 'analyses', 'bookmap', 'INTEGER');
  addColumnIfMissing(db, 'analyses', 'orderflow_source', 'TEXT');
  addColumnIfMissing(db, 'price_alerts', 'arm_price', 'REAL');
  addColumnIfMissing(db, 'price_alerts', 'entry_price', 'REAL');
  addColumnIfMissing(db, 'price_alerts', 'entry_at', 'INTEGER');
  addColumnIfMissing(db, 'price_alerts', 'hit_tps', 'TEXT');
  addColumnIfMissing(db, 'price_alerts', 'realized_rr', 'REAL');
  // Alert theo nguồn: 'manual' (phân tích tay) | 'auto:<laneId>' — chỉ thay alert cùng scope.
  addColumnIfMissing(db, 'price_alerts', 'scope', "TEXT NOT NULL DEFAULT 'manual'");
  addColumnIfMissing(db, 'analyses', 'mode', 'TEXT');
  addColumnIfMissing(db, 'analyses', 'auto_json', 'TEXT');
  addColumnIfMissing(db, 'analyses', 'context', 'TEXT');
  addColumnIfMissing(db, 'analyses', 'cost_usd', 'REAL');
  addColumnIfMissing(db, 'analyses', 'error_kind', 'TEXT');
  addColumnIfMissing(db, 'analyses', 'retry_at', 'INTEGER');
  addColumnIfMissing(db, 'analyses', 'reanalysis_of', 'TEXT');
  // Tự canh tiếp: chuỗi phiên canh nối nhau (hạn canh giữ nguyên qua các phiên).
  addColumnIfMissing(db, 'reanalysis_watches', 'auto_continue', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'reanalysis_watches', 'run_no', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'reanalysis_watches', 'not_before', 'INTEGER');
  // Heatmap sổ lệnh theo coin; NULL = theo ORDERFLOW_HEATMAP_SYMBOLS.
  addColumnIfMissing(db, 'orderflow_symbols', 'heatmap', 'INTEGER');
  // Alert giá thủ công: lúc đặt / dời mức + nến 1m cuối đã kiểm (canh theo nến).
  addColumnIfMissing(db, 'chart_alerts', 'armed_at', 'INTEGER');
  addColumnIfMissing(db, 'chart_alerts', 'checked_until', 'INTEGER');
  return db;
}

/** Kết nối chỉ đọc (worker thread): DB chính + DB order flow (ATTACH dùng cùng cờ chỉ đọc của kết nối). */
export function openReadonlyDb(dbPath: string, orderflowPath = defaultOrderflowPath(dbPath)): Db {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  attachOrderflow(db, orderflowPath);
  return db;
}

/** Bảng order flow còn nằm trong DB chính (chưa chạy `scripts/orderflow-migrate.ts`) và còn dữ liệu. */
export function legacyOrderflowTables(db: Db): string[] {
  const names = new Set(
    (db.prepare(`SELECT name FROM main.sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name),
  );
  return ORDERFLOW_TABLES.filter(t => names.has(t) && db.prepare(`SELECT 1 FROM main.${t} LIMIT 1`).get() !== undefined);
}

/** Trả trang trống của DB order flow về hệ điều hành (từng phần, để không chặn event loop lâu). Lỗi bỏ qua. */
export function incrementalVacuumOrderflow(db: Db, pages = 2000): void {
  try {
    db.pragma(`${ORDERFLOW_SCHEMA}.incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
  } catch {
    /* DB không gắn schema order flow (vd test tự dựng) */
  }
}

function addColumnIfMissing(db: Db, table: string, column: string, type: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
