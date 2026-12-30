# Heatmap sổ lệnh: giữ 1 tháng, chỉ BTC

## Requirements / Spec

1. Heatmap sổ lệnh BTCUSDT xem được lịch sử tối đa **30 ngày** (hiện chỉ 24h hiển thị, mẫu thô giữ 72h).
2. Các mã khác (XAUUSD, ETH, SOL, SUI, GRAM, XRP, BNB, NEAR, LINK) **không còn heatmap sổ lệnh**: không lưu lịch sử phục vụ heatmap, UI ẩn toggle "Heatmap sổ lệnh", endpoint trả 404.
3. Các chức năng order flow khác của các mã này (tường, lịch sử tường 24h, hấp thụ, lệnh lớn, `get_orderflow` cho agent) **giữ nguyên** — chúng cần mẫu sổ lệnh 24h gần nhất.
4. Không làm tăng RAM server tương ứng với 30 ngày (không nạp 259k mẫu thô vào bộ nhớ).

### Hiện trạng (đo 29/12)

- `orderflowRetainH` = 72 (mặc định, `.env` không ghi đè), dùng chung mọi mã; `book_samples` BTC ~2,76 KB/mẫu, 10s/mẫu → ~24 MB/ngày.
- 10 mã × 70h ≈ 224 MB trong `data/orderflow.db` (BTC 66 MB, còn lại ~158 MB).
- Hiển thị bị chặn bởi `BOOK_HEATMAP_HOURS = 24` và `BOOK_HEATMAP_MAX_COLS = 720` (`packages/shared/src/orderflow.ts`); `bookHeatmap()` gọi `historySamples(…, 24h)` → toàn bộ mẫu 24h đã decode nằm trong RAM (`sampleCache`). Nếu chỉ tăng retention thì chart **không** hiện thêm gì; nếu tăng `BOOK_HEATMAP_HOURS` lên 720 theo cách cũ thì RAM/CPU bùng nổ.
- Basis (nguồn − chart) chỉ tính được trong khoảng nến chart/spot đang có trong bộ nhớ; ngoài khoảng đó rơi về basis hiện tại.

## Technical Design

### 1. Config (`apps/server/src/config.ts`, `.env.example`, `SPEC.md`)

- `ORDERFLOW_HEATMAP_SYMBOLS` (mặc định `BTCUSDT`): mã có heatmap sổ lệnh. Phải là tập con của `ORDERFLOW_BINANCE_SYMBOLS`.
- `ORDERFLOW_HEATMAP_RETAIN_H` (mặc định `720` = 30 ngày): thời gian giữ mẫu thô + cột heatmap đã gộp của mã có heatmap.
- `ORDERFLOW_RETAIN_H` (mặc định đổi 72 → `24` = `WALL_HISTORY_H`): mã **không** có heatmap chỉ giữ đủ cho lịch sử tường. Giá trị < 24 bị nâng lên 24.
- `BookCollector` nhận `retainH` theo mã: mã heatmap → `orderflowHeatmapRetainH`, còn lại → `orderflowRetainH`.

### 2. Bảng cột heatmap đã gộp sẵn (DB order flow)

- Bảng mới `book_heat_cols(symbol TEXT, t INTEGER, n INTEGER, shift REAL, data BLOB, PRIMARY KEY(symbol, t))`: mỗi dòng = 1 cột **5 phút** (`t` = mở cột, `n` = số mẫu, `shift` = basis tại cuối cột tính **lúc cột đóng**, `data` = deflateRaw JSON phẳng `[ix, qtyTrungBình, …]` như `HeatColumn.data`).
- `BinanceOrderflow.persistHeatCols(symbol, now)` chạy mỗi 60s trong main thread (chỉ mã heatmap): lấy `t` lớn nhất đã lưu, đọc mẫu thô từ đó tới cột 5m đã đóng gần nhất (+60s trễ như `stable`), `buildHeatColumns` với `colSec = 300`, ghi các cột mới. Lần đầu chạy **backfill** từ toàn bộ mẫu thô còn trong DB (BTC hiện có ~70h) — cột cũ ngoài vùng có nến basis dùng basis hiện tại (giống hành vi hôm nay khi xem 24h).
- Dọn: `DELETE FROM book_heat_cols WHERE symbol=? AND t < now − ORDERFLOW_HEATMAP_RETAIN_H` cùng nhịp `prune()`. Dung lượng ước tính ~8.640 dòng × vài KB ≈ 30–50 MB / 30 ngày.

### 3. Dựng heatmap theo khung (`bookHeatmap`)

- `BOOK_HEATMAP_HOURS` 24 → **720**; giữ `BOOK_HEATMAP_MAX_COLS = 720`. Cửa sổ thực tế = min(30 ngày, 720 cột): 1m → 12h, 3m → 24h (giữ như cũ vì nguồn thô), 5m → 60h, 15m → 7,5 ngày, 30m → 15 ngày, 1h/2h/4h/1d → 30 ngày.
- Khung **< 5m hoặc không chia hết cho 5m** (1m, 3m): giữ đường cũ — mẫu thô trong RAM, tối đa 24h (`WALL_HISTORY_H`), không đổi bộ nhớ.
- Khung **≥ 5m**: đọc `book_heat_cols` trong cửa sổ, gộp các cột 5m thành cột `colSec`: qty = Σ(qty_i × n_i) / Σn_i theo `ix`, `shift` = shift của cột 5m cuối, rồi lọc `minFrac` như `buildHeatColumns`. Cột 5m đang chạy (chưa lưu) dựng từ mẫu thô trong RAM như hiện nay. Cache cột đã đóng theo `symbol:colSec` như `heatCache` hiện có → poll 15s chỉ đọc phần mới.
- Hàm gộp `mergeHeatCols(cols5m, colSec, minFrac)` là pure function trong `orderflow/bookHeatmap.ts` (test được).
- `historySamples` / `sampleCache` không đổi cửa sổ (24h) → RAM không tăng.

### 4. Ẩn heatmap cho mã khác

- `/api/config` thêm `orderflow.heatmapSymbols`; store web lưu `bookHeatmapSymbols`.
- `ChartView` / toggle "Heatmap sổ lệnh" chỉ hiện và chỉ poll khi symbol thuộc `bookHeatmapSymbols` (các lớp order flow khác giữ điều kiện `orderflowSymbols`).
- `service.orderflowHeatmap` trả 404 cho mã không nằm trong `heatmapSymbols`.
- Web `bookHeatmapModel` cắt theo `BOOK_HEATMAP_HOURS` (tự theo hằng mới).

### 5. Contract

- `packages/shared`: `BOOK_HEATMAP_HOURS = 720`; type config thêm `heatmapSymbols: string[]`. Không đổi `BookHeatmap`.
- Không đụng `analysis.ts`, prompt agent, MCP tools.

## Implementation Steps

1. Commit + PR `feat/drawing-tools` trước, rồi branch riêng `feat/book-heatmap-retention` tách từ đó.
2. Shared: hằng + type config.
3. Config server + `.env.example`.
4. Schema `book_heat_cols` (migration idempotent trong `db/index.ts` / phần DB order flow).
5. `mergeHeatCols` + codec cột + test.
6. `BinanceOrderflow`: `persistHeatCols`, prune, `bookHeatmap` đọc bảng gộp cho khung ≥ 5m; `app.ts` truyền retain theo mã + timer.
7. Service 404 + `/api/config`; web store + ẩn toggle.
8. `SPEC.md` mục 3.3 (lưu trữ) và bảng lớp chart (Heatmap sổ lệnh).
9. Kiểm chứng + restart pm2 (`wca-server`, build web + `wca-web`).

## Tests / Acceptance

- `tests/bookHeatmap*.test.ts`: `mergeHeatCols` (trung bình có trọng số `n`, shift lấy cột cuối, lọc `minFrac`, cột thiếu dữ liệu), gộp 12 cột 5m = dựng trực tiếp 1h từ cùng mẫu (sai số làm tròn r3).
- Test `persistHeatCols`: backfill từ mẫu thô, chạy lại không trùng, không lưu cột đang chạy, prune theo retain.
- Test config: retain theo mã (BTC 720h, mã khác 24h, giá trị < 24 bị nâng).
- Test service: heatmap mã không thuộc `heatmapSymbols` → 404.
- `npm run typecheck`, `npm run lint`, `npm test` xanh.
- Thực tế: sau restart, `book_heat_cols` có cột BTC từ ~26/12; chart BTC khung 1h/4h hiện heatmap ~3 ngày (tăng dần tới 30 ngày); mã khác không còn toggle; sau ≤ 10 phút `book_samples` các mã khác chỉ còn ≤ 24h; RSS `wca-server` không tăng đáng kể (`pm2 status`). Ảnh chụp bằng `scripts/screenshot.ts` cho BTC 1h và XAUUSD.

## Approval Status

**Đã duyệt** (2026-12-29, "làm theo hướng đề xuất"): chỉ BTC có heatmap; mã khác tắt heatmap, giữ order flow còn lại.
