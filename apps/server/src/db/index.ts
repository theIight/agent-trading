import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

const MIGRATIONS: string[] = [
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
  // Order flow Binance: mẫu sổ lệnh gom theo bucket (JSON) + lệnh khớp lớn.
  `CREATE TABLE IF NOT EXISTS book_samples (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     data TEXT NOT NULL,
     PRIMARY KEY (symbol, t)
   ) WITHOUT ROWID;`,
  `CREATE TABLE IF NOT EXISTS big_trades (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     price REAL NOT NULL,
     qty REAL NOT NULL,
     side TEXT NOT NULL
   );`,
  `CREATE INDEX IF NOT EXISTS idx_big_trades ON big_trades(symbol, t);`,
  // Thanh lý thật (đã gộp theo giây/sàn/phía) + open interest 5 phút cho heatmap thanh lý ước tính.
  `CREATE TABLE IF NOT EXISTS liquidations (
     symbol TEXT NOT NULL,
     venue TEXT NOT NULL,
     t INTEGER NOT NULL,
     side TEXT NOT NULL,
     price REAL NOT NULL,
     qty REAL NOT NULL
   );`,
  `CREATE INDEX IF NOT EXISTS idx_liquidations ON liquidations(symbol, t);`,
  `CREATE TABLE IF NOT EXISTS open_interest (
     symbol TEXT NOT NULL,
     t INTEGER NOT NULL,
     oi REAL NOT NULL,
     PRIMARY KEY (symbol, t)
   ) WITHOUT ROWID;`,
  // Volume nến đã đóng từng sàn (volume gộp).
  `CREATE TABLE IF NOT EXISTS venue_volume (
     symbol TEXT NOT NULL,
     venue TEXT NOT NULL,
     tf TEXT NOT NULL,
     t INTEGER NOT NULL,
     volume REAL NOT NULL,
     PRIMARY KEY (symbol, venue, tf, t)
   ) WITHOUT ROWID;`,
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
];

export function openDb(dbPath: string): Db {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  for (const sql of MIGRATIONS) db.exec(sql);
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
  // Alert giá thủ công: lúc đặt / dời mức + nến 1m cuối đã kiểm (canh theo nến).
  addColumnIfMissing(db, 'chart_alerts', 'armed_at', 'INTEGER');
  addColumnIfMissing(db, 'chart_alerts', 'checked_until', 'INTEGER');
  return db;
}

function addColumnIfMissing(db: Db, table: string, column: string, type: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
