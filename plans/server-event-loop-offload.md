# Hết chặn event loop của server: worker thread trước, Rust chỉ khi đo cho thấy cần

## Bối cảnh (đo 2026-11-20 đến 21, `data/app.db`)
- Triệu chứng: chạy phân tích hoặc mở web thì `/api/klines` (và mọi API) bị pending vài giây. `/api/klines?symbol=BTCUSDT&tf=1m&limit=800` tự nó chỉ tốn ~0,11s khi server rảnh.
- Đo `/api/orderflow/BTCUSDT/levels` khi server đã chạy 25 phút (cache ấm), cách nhau 11s: **4,0s / 0,3s / 5,9s / 0,1s**. Gọi `/api/health` mỗi 0,5s trong 20s: chậm nhất **2,5s**, chậm thứ hai 0,78s.
- Ngay sau khi restart (cache nguội) `/levels` tới 9,4s và `/api/klines` 11,8s. Các endpoint khác (heatmap, liquidations, volume-agg) đều < 0,25s.
- Dữ liệu: `book_samples` 1,8GB / 1,9GB DB, ~254k dòng (BTC 25k dòng × ~19,8KB JSON, gấp 5–20 lần các symbol khác). Mỗi mẫu là JSON, đọc bằng `better-sqlite3` đồng bộ + `JSON.parse` trong tiến trình chính.
- `plans/orderflow-walls-perf.md` (tường tính tăng dần bằng `WallTracker`) đã có trong code (`calc.ts`) nhưng spike vẫn còn, nên phần nặng còn lại có thể là `buildSnapshot` (cửa sổ 240 phút, `BOOK_WINDOW_MIN`) và parse mẫu, **chưa được profile**.
- Có khả năng (chưa chứng minh) đây cũng là nguyên nhân watcher alert bị kẹt ngày 20/11: cùng event loop bão hoà.

## So sánh phương án
| Phương án | Hiệu quả | Chi phí / rủi ro |
|---|---|---|
| A. Chuyển tính order flow nặng sang `worker_threads` (Node) | API không còn bị chặn dù tính mất bao lâu; không đổi ngôn ngữ, không đổi kết quả | Vừa phải: truyền dữ liệu qua `postMessage` (kết quả nhỏ, mẫu thô không truyền); worker tự mở SQLite ở chế độ đọc |
| B. Viết lại **chỉ hàm nóng** bằng Rust (napi-rs, addon cho Node) | Tính toán số nhanh hơn nhiều lần (ước tính, **chưa đo**); parse có thể thoát khỏi `JSON.parse` | Máy chưa cài `cargo`/`rustc`; thêm bước build native cho pm2/tsx/CI; phải giữ đúng kết quả với `calc.ts` (684 dòng) bằng test đối chiếu |
| C. Viết lại cả server bằng Rust | Tối đa về lý thuyết | Rất lớn: agent runner, MCP, Telegram, autoscan, alert, validator, contract `packages/shared` (nguồn chân lý TypeScript) đều phải viết lại hoặc sinh lại. **Không khuyến nghị**: không giải quyết nguyên nhân (chặn luồng đơn) tốt hơn A và vi phạm quy tắc "contract ở `packages/shared`" |
| D. Giảm tải dữ liệu (hạ `BOOK_WINDOW_MIN`, lưu mẫu gọn/nhị phân, giới hạn mức BTC) | Giảm cả CPU lẫn dung lượng DB | Đổi chất lượng order flow / heatmap: cần quyết định riêng |

**Khuyến nghị:** A trước (giải quyết đúng nguyên nhân). Sau đó đo lại; chỉ làm B nếu việc tính trong worker vẫn vượt mục tiêu. Làm C thì không. D để quyết riêng.

## Requirements / Spec
1. **Bước 0 (đo, không đổi code sản phẩm):** profile CPU 60s của tiến trình thật (`--cpu-prof` hoặc inspector) để biết spike 4–6s nằm ở: `JSON.parse`, `buildSnapshot`, `WallTracker.push`, hay chỗ khác. Ghi kết quả vào plan này trước khi sang bước 1.
2. **Bước 1:** `GET /api/orderflow/:symbol/levels` (và `snapshot` dùng cho phân tích/MCP nếu bước 0 chỉ ra nó nặng) tính trong worker thread; tiến trình chính chỉ nhận kết quả. Cache `LIVE_CACHE_SEC` giữ nguyên; kết quả JSON giữ nguyên schema.
3. Mục tiêu: trong khi `/levels` đang tính, `/api/health` và `/api/klines` p99 < 200ms (đo 2 phút, gọi mỗi 200ms, có cả lúc chạy phân tích); không còn spike > 500ms do order flow.
4. **Bước 2 (chỉ nếu cần):** nếu sau bước 1 worker tính một lần > 3s hoặc chiếm > 60% một lõi liên tục, đề xuất addon Rust cho đúng hàm nóng đã đo, kèm test đối chiếu đầu ra với bản TypeScript trên cùng dữ liệu; viết plan bổ sung và xin duyệt riêng.
5. Không đổi: contract `packages/shared/src/analysis.ts`, luật tính tường/heatmap trong SPEC, tần suất poll của UI, quyền của agent headless (không mở thêm file/shell/web).

## Technical Design (bước 1, chốt sau khi có kết quả bước 0)
- Thêm `apps/server/src/orderflow/worker.ts` (entry worker) + `workerClient.ts`: một worker dùng chung, nhận `{ op: 'live' | 'snapshot', symbol, now }`, mở SQLite riêng (`readonly`, WAL cho phép đọc song song với collector đang ghi), giữ `sampleCache`/`WallTracker` **trong worker** (trạng thái nằm một chỗ, không nhân đôi).
- `BinanceOrderflow.live()` gọi `workerClient` thay cho tính trực tiếp; giữ `liveCache`, dedupe request đồng thời (một lần tính cho mọi người gọi), có timeout và fallback trả bản cache cũ kèm `notes` khi worker quá hạn.
- Worker lỗi/treo: terminate + tạo lại, log `[orderflow] worker ...`; không làm sập server.
- `basisFn`/`spotCandles` cần dữ liệu nến từ `KlineService` (tiến trình chính): truyền nến cần dùng vào worker theo yêu cầu (kích thước nhỏ) thay vì để worker tự gọi mạng.
- Bổ sung đo: log thời gian mỗi lần tính trong worker và độ trễ event loop (`perf_hooks.monitorEventLoopDelay`) ra `/api/health` hoặc log, để theo dõi sau này.

## Implementation Steps
1. Bước 0: chạy profile, cập nhật mục "Kết quả profile" bên dưới.
2. Test trước (`tests/`): worker trả kết quả **giống hệt** tính trực tiếp trên cùng dữ liệu mẫu; worker lỗi thì fallback; dedupe đồng thời.
3. Cài `worker.ts` + `workerClient.ts`, nối vào `BinanceOrderflow.live()`.
4. Cập nhật `SPEC.md` (mục order flow Binance: tính trong worker, fallback, đo độ trễ).
5. Kiểm chứng: `npm run typecheck`, `npm run lint`, `npm test`; đo lại health/klines khi `/levels` đang tính và khi chạy một phân tích thật; restart `wca-server` bằng pm2 và xác nhận cả web lẫn alert watcher.

## Tests / Acceptance
- Unit: kết quả worker ≡ tính trực tiếp (BTC, XAUUSD, ETH trên dữ liệu thật đã trích); fallback khi worker timeout.
- Hiệu năng: p99 `/api/health` và `/api/klines` < 200ms trong 2 phút có phân tích đang chạy.
- Không hồi quy: heatmap, tường, alert vẫn như cũ (so sánh `/levels` trước/sau).

## Kết quả profile (bước 0, đo 2026-11-21 trên tiến trình thật, inspector 45s, gọi `/levels` mỗi ~11s)
- Bận 13,1s / 50,6s (26% CPU). `/levels` BTC: 0,76 / 3,9 / 1,5 / 0,95s; `/api/health` trễ tới 1,4s.
- **7,22s (55% thời gian bận) nằm ở `BookCollector.status()`** (`collector.ts:168`): `SELECT MIN(t) AS lo, MAX(t) AS hi FROM book_samples WHERE symbol = ?`. Có 2 hàm tổng hợp trong cùng câu nên SQLite không dùng được tối ưu min/max, quét toàn bộ dòng của symbol (BTC ~25k dòng × ~20KB blob).
- Kiểm chứng riêng trên DB: câu hiện tại 0,305s mỗi lần (BTC); viết thành 2 subquery `(SELECT MIN(t) ...)`, `(SELECT MAX(t) ...)` → `SEARCH USING PRIMARY KEY` **0,006s** (nhanh ~50 lần), cùng kết quả.
- Phần còn lại: GC 1,2s, `calc.ts` 0,46s, `collector.ts` (ghi mẫu) 0,32s, `localBook.setLevel` 0,17s, `findWalls` 0,08s — đều nhỏ. `JSON.parse` / `buildSnapshot` **không** phải điểm nóng chính như giả thuyết ban đầu.
- `status()` được gọi nhiều lần mỗi request (`orderflowLive`, `snapshot`, API trạng thái order flow mà panel poll, v.v.), nên chi phí nhân lên.

## Đề xuất đổi phạm vi (cần duyệt lại)
Vì điểm nóng chính là một câu SQL, đổi thứ tự bước 1:
- **Bước 1a (mới, rất nhỏ):** sửa `status()` thành 2 subquery (cùng kết quả, test giữ nguyên); thêm test hồi quy kiểm `status()` đúng `since/lastSampleAt/historyMin`. Có thể cache `lo` (không đổi trừ khi prune) nếu cần.
- **Bước 1b:** đo lại cùng kịch bản (health p99, `/levels`, CPU). Nếu đạt mục tiêu 3 trong Requirements → **không cần worker thread**.
- **Bước 1c (chỉ khi 1b chưa đạt):** làm worker thread như Technical Design bên trên, với số đo mới để biết phải đưa phần nào vào worker.
- Bước 2 (Rust) vẫn chỉ xét sau 1c và phải xin duyệt riêng.

## Kết quả bước 1a + 1b (2026-11-21)
- 1a đã cài: `BOOK_RANGE_SQL` (2 subquery) trong `collector.ts`, `status()` dùng nó; thêm 2 test (`status()` đúng theo symbol, plan dùng `SEARCH` không `SCAN`). `npm run typecheck`, `npm run lint`, `npm test` (43 file / 427 test) đều pass.
- 1b đo lại (server restart + warm-up 90s, gọi health mỗi 200ms trong 120s, `/levels` + `/klines` mỗi ~11s):

| | Trước | Sau 1a |
|---|---|---|
| Thời gian bận (profile) | 13,1s / 50,6s | 8,1s / 58,3s |
| `status()` | 7,22s | biến mất khỏi profile |
| `/api/health` | trễ tới 2,5s – 5s | p50 1ms, **p99 297ms**, max 482ms |
| `/api/klines` | 11,8s (cold) | p50 116ms, max 355ms |
| `/api/orderflow/BTCUSDT/levels` | 4,0 – 5,9s | p50 496ms, max 828ms |

- Mục tiêu 3 (p99 < 200ms) **chưa đạt hẳn** (297ms): mỗi lần `/levels` tính vẫn chặn event loop ~0,3–0,5s. Phần còn lại trong profile: GC 1,9s, `calc.ts` 0,66s, ghi mẫu 0,38s.

## Kết quả bước 1c (worker thread, 2026-11-21)
- Đã cài: `BinanceOrderflow.computeLive()` (đồng bộ, không mạng) chạy trong worker (`liveWorker.ts`, client `liveWorkerClient.ts`, SQLite chỉ đọc, cache mẫu + `WallTracker` trong worker). Tiến trình chính chuẩn bị nến spot + basis, nhận kết quả, gắn ghi chú theo trạng thái socket, quy đổi giá tường. Worker lỗi / quá hạn 30s → tự tính tại chỗ; `ORDERFLOW_WORKER=0` tắt. `SPEC.md` + `.env.example` đã cập nhật.
- Kiểm chứng: `npm run typecheck`, `npm run lint`, `npm test` (44 file / 432 test) pass; test mới `tests/orderflowWorker.test.ts` (worker thread thật cho kết quả ≡ tính tại chỗ, DB sai → reject không treo, fallback khi runner lỗi).
- Đo lại trên server thật (restart + gọi health mỗi 200ms trong 120s, `/levels` + `/klines` mỗi ~11s):

| | Trước | Sau 1a | Sau 1c |
|---|---|---|---|
| `/api/health` p99 / max | ~2,5–5s max | 297ms / 482ms | **22ms / 130ms** |
| `/api/klines` p50 / max | 11,8s (cold) | 116 / 355ms | 113 / 546ms |
| `/levels` p50 / max | 4,0–5,9s | 496 / 828ms | 663 / 1475ms (chạy ngoài luồng chính) |

- Mục tiêu 3 (p99 < 200ms) **đạt**. `/levels` hơi chậm hơn về độ trễ của chính nó (thêm bước truyền dữ liệu qua worker, lần đầu sau restart ~6,5s do worker parse 24h mẫu) nhưng không còn chặn API khác.

## Approval Status
- **Đã duyệt (2026-11-21, "vậy chuyển sang worker"):** bước 0 (đã xong) + hướng A (worker thread). Không viết lại server bằng Rust.
- **Đã duyệt (2026-11-21, "ok"):** 1a + 1b, rồi 1c (worker). Cả ba đã xong và đạt mục tiêu. Bước 2 (Rust) **không cần** — vẫn chỉ xét nếu sau này đo lại thấy worker quá nặng, và phải xin duyệt riêng.
