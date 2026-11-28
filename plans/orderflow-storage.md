# Lưu trữ order flow gọn + tách DB + sao lưu

## Bối cảnh (đo 2026-11-28 trên `data/app.db`)
- File DB **1.9GB**; `book_samples` chiếm **~1.66GB**, `klines` 66MB, `venue_volume` 10MB, `analyses` 3MB. Freelist 37k trang (~146MB) không được trả lại (`auto_vacuum = 0`).
- 10 symbol × ~25.9k mẫu (72h, 10s/mẫu). Trung bình mỗi mẫu: BTC **21–23KB**, XAUUSD 5–7KB, coin 1–5KB.
- Nguyên nhân:
  1. BTC/XAUUSD `orderflowSampleRangePct = 0` (không giới hạn) → mẫu BTC chứa bucket ở 34.000 khi giá 59.291. Coin phụ đã giới hạn ±3%.
  2. Bucket qty = 0 sau khi làm tròn vẫn được ghi (`[46160,0]`).
  3. Lưu JSON text, giá tuyệt đối lặp lại.
- Ước tính trên 200 mẫu gần nhất mỗi symbol (script đọc-chỉ, không sửa DB):

| Symbol | Hiện tại | Bỏ qty 0 (giữ toàn sổ) | + delta giá, qty nguyên, deflate |
|---|---|---|---|
| BTCUSDT | 22.6KB | 21.3KB | **3.3KB** |
| XAUUSD | 4.7KB | 4.7KB | **1.0KB** |
| ETHUSDT | 3.3KB | 3.3KB | **0.8KB** |
| SOLUSDT | 3.4KB | 3.4KB | **0.8KB** |

  → **Không giới hạn vùng giá** (theo yêu cầu, BTC giữ toàn bộ sổ), `book_samples` dự kiến **~1.66GB → ~280MB**; đọc nhanh hơn (inflate + parse JSON nhỏ thay cho parse 22KB).
- `data/screenshots`: 506 file / 51MB (PNG 49MB). Mọi file trong đó (`<id>.png`, `-orderflow.json`, `-bookmap*.{json,png}`) chỉ được agent đọc **trong lúc chạy job** qua `/internal/analyses/:id/*`; UI không dùng. Ảnh đã gửi Telegram.
- Không có sao lưu DB, trong khi `analyses`, `setup_history`, `price_alerts`, `auto_*` là dữ liệu không tái tạo được. DB chính bị phình bởi dữ liệu order flow tạm thời (72h) nên sao lưu nguyên file rất tốn.
- `openDb` chỉ bật WAL; better-sqlite3 mặc định `synchronous = FULL` → fsync mỗi lần ghi trong khi 10 collector ghi liên tục.

## Requirements / Spec
- **R1 — Mẫu sổ lệnh gọn**
  - **Giữ nguyên vùng lấy mẫu**: BTC/XAUUSD không giới hạn (đã chốt: BTC tối thiểu ±20k giá → giữ toàn sổ), coin phụ giữ ±3%. Không đổi default nào.
  - `sampleBook` bỏ bucket có qty (sau làm tròn) = 0.
  - Mẫu mới lưu dạng **BLOB v2**: `[t, mid, coverLow, coverHigh, bidsDelta, asksDelta]` → JSON → `deflateRaw`. `bidsDelta`/`asksDelta` là dãy phẳng `[Δgiá×100, qty×1000, …]` (số nguyên, Δ so với mức trước). Kết quả decode phải **bằng đúng** `BookSample` cũ (giá làm tròn 0.01, qty 0.001 như hiện tại).
  - Đọc được cả mẫu cũ (cột `data` dạng TEXT JSON) → không cần migrate dữ liệu cũ để chạy đúng.
- **R2 — Tách DB order flow**
  - File mới `data/orderflow.db` (`ORDERFLOW_DB_PATH`), gắn vào kết nối chính bằng `ATTACH ... AS of`. Chứa: `book_samples`, `big_trades`, `liquidations`, `open_interest`, `venue_volume`.
  - Truy vấn hiện có **không đổi** (tên bảng không qualify; SQLite tìm `main` → `temp` → DB attach). Chỉ phần tạo bảng (migration) chuyển sang `of.`.
  - `orderflow.db` tạo với `auto_vacuum = INCREMENTAL`; sau mỗi lần prune chạy `PRAGMA of.incremental_vacuum` → file không phình.
  - `:memory:` (test) attach `:memory:`.
- **R3 — Chuyển dữ liệu cũ**: script `scripts/orderflow-migrate.ts`, chạy khi **server đã dừng**: copy 5 bảng từ `main` sang `orderflow.db` (**giữ toàn bộ dữ liệu cũ**, đã chốt; mã hoá lại `book_samples` sang v2, bỏ bucket qty 0, không cắt vùng giá; copy theo lô để không giữ cả 1.6GB trong RAM), `DROP` bảng cũ ở `main`, `VACUUM` main. Có `--dry-run` in số dòng/dung lượng ước tính. Server khởi động mà thấy `main` vẫn còn bảng order flow có dữ liệu → log cảnh báo nhắc chạy script; vẫn chạy bình thường (truy vấn rơi vào bảng `main` cũ cho tới khi migrate — chấp nhận được).
- **R4 — Sao lưu DB chính**: `DB_BACKUP=1` (mặc định bật), mỗi ngày lúc `DB_BACKUP_TIME_UTC` (mặc định `20:00` = 03:00 VN) chạy `db.backup()` (online, không khoá ghi lâu) chỉ cho schema `main` → `data/backups/app-YYYYMMDD.db`; giữ `DB_BACKUP_KEEP=7` bản gần nhất. Khởi động mà bản mới nhất cũ hơn 24h → chạy bù. Lỗi → log + (nếu có) báo Telegram, không làm sập server.
- **R5 — `synchronous = NORMAL`** cho cả `main` và `of` (an toàn với WAL; chỉ có thể mất giao dịch cuối khi mất điện, không hỏng DB).
- **R6 — Dọn `data/screenshots`** (đã chốt: không cần giữ, ảnh đã có trên Telegram): xoá mọi file của phân tích đã kết thúc (`done`/`error`/`cancelled`) và cũ hơn `SCREENSHOT_RETAIN_H` giờ (mặc định **24**; `0` = tắt dọn). Bỏ qua phân tích `queued`/`running`. Chạy mỗi giờ + lúc khởi động (lần đầu sẽ dọn ~51MB hiện có). Không ảnh hưởng UI/Lịch sử.

### Ngoài phạm vi (plan riêng nếu muốn)
- Trần chi phí $/ngày cho lane autoscan (đã có `cost_usd`).
- Màn hình so sánh lane/model trên UI (đã có `laneStats` ở server).
- Hạn lưu `klines` (66MB, là cache dữ liệu lịch sử — giữ nguyên).

## Technical Design
- `apps/server/src/orderflow/sampleCodec.ts` (pure): `encodeSample(s: BookSample): Buffer`, `decodeSample(data: Buffer | string): BookSample`. Phân biệt bằng kiểu: `string` → `JSON.parse` (legacy); `Buffer` → inflate v2. Byte đầu của payload v2 là version (`0x02`) để mở rộng sau.
- `localBook.ts` `sampleBook`: lọc `q > 0` sau `roundQty`.
- `collector.ts`: `takeSample` ghi `encodeSample(s)`; `samples`/`rawSamples` dùng `decodeSample`; `prune` gọi thêm `incremental_vacuum` (giới hạn số trang mỗi lần, ví dụ 2000, để không chặn event loop lâu).
- `db/index.ts`: `openDb(dbPath, { orderflowPath })` → mở main, `ATTACH`, set `auto_vacuum` trên `of` **trước** khi tạo bảng, `pragma synchronous=NORMAL` cho cả hai, migration tách 2 danh sách `MAIN_MIGRATIONS` / `OF_MIGRATIONS`. Hàm `legacyOrderflowRows(db)` để cảnh báo R3.
- `config.ts`: `orderflowDbPath`, `dbBackup`, `dbBackupTimeUtc`, `dbBackupKeep`, `screenshotRetainH`.
- `apps/server/src/db/backup.ts`: lớp `DbBackup` (timer theo giờ UTC giống autoscan scheduler, `now`/`fs` inject được để test), dùng `db.backup(path, { attached: 'main' })`, xoá bản cũ theo tên file.
- `apps/server/src/analysis/artifactCleanup.ts`: hàm pure `staleArtifacts(files, statusById, nowMs, retainH)` → danh sách file cần xoá (tách id từ tên file `<uuid>[-suffix].ext`); `AnalysisService` (hoặc `app.ts`) chạy mỗi giờ, đọc trạng thái qua repo.
- Worker thread order flow (`liveWorker.ts`) nếu mở kết nối DB riêng → cũng dùng `openDb` với cùng `orderflowPath` (kiểm tra khi code).
- `.env.example`, `SPEC.md` §3.3 (lưu trữ order flow) và README cập nhật.

## Implementation Steps
1. `sampleCodec.ts` + `tests/sampleCodec.test.ts` (round-trip, legacy JSON, mẫu rỗng, giá lẻ XAU bucket 1, mẫu không có coverLow/High).
2. `sampleBook` bỏ qty 0 + test.
3. Collector ghi/đọc qua codec; cập nhật test order flow hiện có.
4. `openDb` + ATTACH + pragma + tách migration; test: bảng order flow nằm ở `of`, truy vấn không qualify vẫn chạy, `:memory:`.
5. `scripts/orderflow-migrate.ts` (`--dry-run`), cảnh báo khi khởi động.
6. `DbBackup` + test (đúng giờ, giữ N bản, chạy bù, lỗi không throw); `staleArtifacts` + test (giữ file của job đang chạy, giữ file < 24h, xoá đủ các hậu tố).
7. Cập nhật `.env.example`, `SPEC.md`, README.
8. Kiểm chứng (dưới), rồi chạy migrate trên DB thật theo hướng dẫn: `npm run pm2:stop` → sao lưu tay `data/app.db` → `--dry-run` → chạy thật → `npm run pm2:start`.

## Tests / Acceptance
- `npm run typecheck`, `npm run lint`, `npm test` pass.
- Heatmap/tường BTC 1m sau khi đổi hiển thị **giống hệt** trước (chụp `scripts/screenshot.ts` trước/sau); tường xa (±20k) vẫn còn.
- Sau migrate: `data/app.db` < 150MB; `data/orderflow.db` ~300MB và ổn định (không tăng mãi) sau 72h; mẫu BTC mới ≈ 3–4KB.
- `data/screenshots` chỉ còn file của phân tích < 24h.
- File sao lưu xuất hiện trong `data/backups/`, mở được bằng `sqlite3` và có đủ `analyses`/`setup_history`.

## Quyết định đã chốt (2026-11-28)
1. BTC không giới hạn vùng lấy mẫu (yêu cầu tối thiểu ±20k giá) → bỏ ý giới hạn ±10%, XAU cũng giữ nguyên.
2. Migrate: copy toàn bộ dữ liệu cũ sang DB mới.
3. Không giữ screenshot → dọn file của phân tích đã xong sau 24h.

## Approval Status
✅ **Đã duyệt** (2026-11-28, "ok").

## Trạng thái triển khai (2026-11-28)
Đã code R1–R6. Khác plan:
- **Giữ bucket qty 0** (không bỏ như dự kiến): `findWalls` / `WallTracker` lấy ngưỡng tường = k × **trung vị** khối lượng cùng phía, trung vị có đếm ô 0 → bỏ ô 0 làm đổi tường. Sau nén, ô 0 tốn rất ít.
- `book_samples` trong DB mới là **bảng rowid, trang 16KB**: bản WITHOUT ROWID trang 4KB làm blob tràn overflow page → 569MB cho 273MB dữ liệu; rowid + 16KB → 310MB.

Kiểm chứng:
- `npm run typecheck`, `npm run lint`, `npm test` (49 file, 487 test) pass.
- Mã hoá lại 20.000 mẫu thật (2.000/symbol, đọc chỉ từ `data/app.db`): lệch 0, 103MB → 20MB.
- Migrate trên bản sao `VACUUM INTO` của DB thật: 51s; `app.db` 1,73GB → **63MB**, `orderflow.db` **311MB** (page 16384, auto_vacuum incremental, WAL); `analyses` / `setup_history` đủ dòng.
- Server chạy thử (cổng 8899) trên bản sao đã migrate, worker bật: `/levels` 2833 tường vs server production (code cũ) 2834; `/heatmap` 200; log không lỗi.
- Chưa chạy migrate trên `data/app.db` thật (cần dừng server production).
- Lưu ý: `sqlite3 .backup` (CLI, tiến trình khác) khởi động lại liên tục khi server đang ghi → dùng `VACUUM INTO` để chụp bản sao tay. `DbBackup` trong server không bị vì backup chạy trên chính kết nối đang ghi.
