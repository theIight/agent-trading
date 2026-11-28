// Chuyển dữ liệu order flow cũ (book_samples, big_trades, liquidations, open_interest, venue_volume) từ DB chính
// sang DB order flow riêng, mã hoá lại mẫu sổ lệnh, rồi VACUUM DB chính. Chạy khi server ĐÃ DỪNG.
// Dùng: npx tsx --env-file-if-exists=.env scripts/orderflow-migrate.ts [--dry-run] [--force]
//   --dry-run  chỉ in số dòng và dung lượng ước tính, không sửa gì
//   --force    bỏ qua kiểm tra server đang chạy
import fs from 'node:fs';
import { config } from '../apps/server/src/config.ts';
import { openDb } from '../apps/server/src/db/index.ts';
import { migrateOrderflow } from '../apps/server/src/db/orderflowMigrate.ts';
import { fromRoot } from '../apps/server/src/paths.ts';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const dbPath = fromRoot(config.dbPath);
const ofPath = fromRoot(config.orderflowDbPath);

const mb = (b: number) => `${(b / 1048576).toFixed(1)}MB`;
const size = (p: string) => (fs.existsSync(p) ? fs.statSync(p).size : 0);

if (!dryRun && !args.includes('--force')) {
  const up = await fetch(`http://127.0.0.1:${config.port}/api/health`, { signal: AbortSignal.timeout(1500) }).then(
    r => r.ok,
    () => false,
  );
  if (up) {
    console.error(`Server đang chạy ở cổng ${config.port}. Dừng server trước (npm run pm2:stop), hoặc thêm --force.`);
    process.exit(1);
  }
}
if (!fs.existsSync(dbPath)) {
  console.error(`Không thấy DB: ${dbPath}`);
  process.exit(1);
}

console.log(`DB chính: ${dbPath} (${mb(size(dbPath))})`);
console.log(`DB order flow: ${ofPath} (${mb(size(ofPath))})${dryRun ? ' — DRY RUN' : ''}`);
const started = Date.now();
const db = openDb(dbPath, { orderflowPath: ofPath });
try {
  const report = migrateOrderflow(db, { dryRun, log: m => console.log(m) });
  if (!report.tables.length) console.log('Không còn bảng order flow trong DB chính — không có gì để chuyển.');
  for (const t of report.tables) {
    const bytes = t.bytesBefore !== undefined ? ` · data ${mb(t.bytesBefore)} → ${mb(t.bytesAfter ?? 0)}${dryRun ? ' (ước tính)' : ''}` : '';
    console.log(`${t.table}: ${t.rows} dòng${bytes}`);
  }
} finally {
  db.close();
}
if (!dryRun) {
  console.log(`Xong sau ${((Date.now() - started) / 1000).toFixed(0)}s. DB chính ${mb(size(dbPath))}, DB order flow ${mb(size(ofPath))}.`);
}
