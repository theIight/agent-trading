# Chọn coin theo dõi order flow trên UI

## Bối cảnh

Danh sách symbol thu order flow nằm ở `ORDERFLOW_BINANCE_SYMBOLS`, ngưỡng theo mã nằm trong `config.ts` / env. Muốn thêm hoặc bỏ coin phải sửa env, tự chạy `scripts/orderflow-calibrate.ts` rồi restart server.

## Requirements / Spec

* **R1.** Bảng ⚙ có mục **"Order flow"**: danh sách coin đang theo dõi, mỗi dòng có trạng thái (`đang đo ngưỡng` / `đang kết nối` / `đang chạy` / `lỗi: …`), số giờ dữ liệu đã có và công tắc bật/tắt.
* **R2.** Ô thêm coin: gõ mã, gợi ý từ các mã đang giao dịch trên Binance USDⓈ-M futures. Có nút thêm nhanh symbol đang xem nếu chưa theo dõi.
* **R3.** Bật/tắt có hiệu lực ngay, **không restart server**. Lựa chọn lưu ở server, dùng chung cho mọi trình duyệt và còn nguyên sau restart.
* **R4.** Coin chưa có ngưỡng → server tự đo (bucket, lệnh lớn, hấp thụ, tường tối thiểu) theo đúng quy tắc của script calibrate, cửa sổ 10 phút aggTrade, rồi mới thu dữ liệu. Đo lỗi → báo lý do, có nút thử lại, không chạy với ngưỡng đoán.
* **R5.** Coin mới dùng nguồn futures cùng tên, lấy mẫu ±3%, snapshot lại 5 phút/lần, giữ theo `ORDERFLOW_RETAIN_H`.
* **R6. Tắt coin**: ngừng thu ngay. Dữ liệu cũ không xoá liền mà tự hết hạn theo thời gian giữ; bật lại trong thời gian đó thì dùng tiếp phần còn lại.
* **R7.** Trước khi tắt, UI nói rõ hệ quả: phân tích mới của coin đó không có order flow; alert giá chuyển từ giá khớp tức thời sang nến 1m. Đang có phiên "Canh & phân tích lại" dùng order flow của coin → nêu trong hộp xác nhận.
* **R8.** Tối đa **20** coin (`ORDERFLOW_MAX_SYMBOLS`). Ước tính 6–10 MB/coin/ngày → khoảng 45–70 MB/coin khi giữ 7 ngày.
* **R9.** Env là danh sách mặc định; lựa chọn trên UI được ưu tiên hơn. Ngưỡng đặt bằng env ưu tiên hơn ngưỡng tự đo.

**Ngoài phạm vi:** heatmap sổ lệnh (vẫn theo `ORDERFLOW_HEATMAP_SYMBOLS`, hiện chỉ BTC), thanh lý, volume gộp, sửa ngưỡng bằng tay trên UI. Contract agent (`analysis.ts`) và quyền runner không đổi.

## Technical Design

* **Shared** `packages/shared/src/orderflowSymbols.ts`: kiểu `OrderflowSymbolInfo` (symbol, enabled, nguồn, trạng thái, historyMin, lỗi) và request/response.
* **DB chính**, bảng `orderflow_symbols(symbol PK, enabled, bucket, big_trade, absorb, wall_min, calibrated_at, updated_at)`: chỉ lưu phần khác mặc định env.
* **`orderflow/calibrate.ts`**: tách phần tính trong script thành hàm thuần + hàm tải có thể thay `fetch`; script gọi lại hàm này. Đo tuần tự từng coin, giữ khoảng nghỉ 1s giữa các request như hiện tại.
* **`orderflow/registry.ts`** (`OrderflowRegistry`): nguồn duy nhất của danh sách collector đang chạy; `enable` / `disable` / `list` / `subscribe`, chạy nối tiếp để bấm nhanh không tạo hai collector cho một coin. `app.ts` bỏ mảng `collectors` cố định.
* **Các nơi đang chụp danh sách lúc khởi động** phải theo registry:
  * `BinanceOrderflow`: thêm/bỏ collector và ngưỡng, xoá cache của coin khi bỏ; luôn được tạo kể cả khi danh sách rỗng;
  * `LiveWorkerClient`: dựng lại worker với cấu hình mới;
  * hai `CollectorPriceFeed` (alert entry, alert giá trên chart): gắn/bỏ nguồn, coin bị tắt rơi về nến 1m.
* **Dọn dữ liệu**: hiện mỗi collector tự dọn coin của mình nên coin đã tắt sẽ không bao giờ được dọn. Registry dọn thêm các coin không còn collector, mỗi 10 phút, theo đúng thời gian giữ của coin.
* **API** `routes/orderflowSymbols.ts`:
  * `GET /api/orderflow-symbols` → danh sách, giới hạn;
  * `GET /api/orderflow-symbols/available` → mã futures đang `TRADING` (cache 1 giờ);
  * `PUT /api/orderflow-symbols/:symbol` `{enabled}` → 400 nếu mã không tồn tại, 409 nếu vượt giới hạn.
* **Web**: `OrderflowSymbolsSection.tsx` trong bảng ⚙; poll 3s khi bảng đang mở. Thay đổi xong cập nhật `orderflowSymbols` trong store để chart và panel phân tích đổi ngay.

## Implementation Steps

1. Shared types; tách `calibrate.ts` + test.
2. Bảng DB, repo, registry + test.
3. Nối `BinanceOrderflow`, worker, price feed, dọn dữ liệu, `app.ts`.
4. API + test.
5. UI, ảnh desktop và mobile bằng `scripts/screenshot.ts`.
6. Cập nhật `SPEC.md`, `.env.example`; typecheck, lint, test; build web, restart pm2.

## Tests / Acceptance

* Calibrate: dữ liệu mẫu cho đúng ngưỡng như script hiện tại; lỗi mạng / thiếu giao dịch → báo lỗi, không bật.
* Registry: bật/tắt, bấm nhanh liên tiếp, vượt giới hạn, khôi phục sau restart, ưu tiên env.
* Tắt coin: socket đóng, `/levels` và phân tích không còn order flow, alert vẫn khớp qua nến 1m, dữ liệu cũ được dọn đúng hạn.
* Bật coin: chart có tường, worker và alert tức thời nhận coin mới mà không restart.
* Thực tế: thêm một coin mới từ UI, chờ có mẫu trong DB, tắt đi, restart server, trạng thái vẫn đúng.

## Approval Status

**Đã duyệt** (31/12/2026, "ok"). Làm trên nhánh `feat/orderflow-symbol-picker`, sau khi phần `feat/reanalysis-watch` đang dở được commit (cùng sửa `app.ts`, `db/index.ts`, `client.ts`, `SPEC.md`).

## Ghi chú triển khai

* Thêm so với thiết kế: tắt coin khi đang có phân tích `RUNNING` dùng order flow của coin → 409, chờ xong rồi tắt (tránh phân tích lỗi giữa chừng).
* Chạy thử trên server tạm (DB riêng): ADAUSDT đo ngưỡng + đồng bộ xong sau ~3,4 giây, chart nhận ngay; tắt ETHUSDT → `/levels` 404; restart giữ đúng lựa chọn, không đo lại.

---

# Bổ sung: công tắc heatmap cho từng coin

## Requirements / Spec

* **H1.** Trong ⚙ → Order flow, mỗi coin đang bật có thêm công tắc **Heatmap**. Bật/tắt có hiệu lực ngay, không restart, lưu ở server.
* **H2.** `ORDERFLOW_HEATMAP_SYMBOLS` là mặc định; lựa chọn trên UI được ưu tiên hơn. Coin **thêm mới từ UI** được bật heatmap sẵn.
* **H3.** Bật heatmap → dựng ngay từ mẫu sổ lệnh còn giữ. Tắt → chart bỏ ô "Heatmap sổ lệnh", ngừng ghi cột mới; cột đã có tự hết hạn sau 30 ngày. Bật lại trong thời gian giữ mẫu thô thì phần bị ngắt được dựng bù.
* **H4. Đổi thời gian giữ mẫu thô 10 giây:** mọi coin dùng `ORDERFLOW_RETAIN_H` (hiện 7 ngày), kể cả coin có heatmap (trước đây 30 ngày). Cột heatmap 5 phút vẫn giữ `ORDERFLOW_HEATMAP_RETAIN_H` (30 ngày).
  * Lý do: heatmap khung ≥ 5m đọc từ cột 5 phút, khung 1m/3m chỉ dùng 24 giờ mẫu thô; không nơi nào đọc mẫu thô cũ hơn 24 giờ ngoài lần dựng cột đầu tiên / dựng bù. Nhờ vậy công tắc heatmap không kéo theo việc xoá hay giữ thêm mẫu thô.
  * Mất: mẫu thô và lệnh lớn cũ hơn 7 ngày của coin có heatmap. Lúc lập plan BTC mới có 4,9 ngày nên chưa mất gì ngay.

## Technical Design

* `orderflow_symbols` thêm cột `heatmap INTEGER` (NULL = theo env). `OrderflowSymbolInfo` thêm `heatmap: boolean`.
* `PUT /api/orderflow-symbols/:symbol` nhận `{enabled?, heatmap?}` (cần ít nhất một); chỉ đổi heatmap thì không đụng collector, không bị chặn khi có phân tích đang chạy.
* `OrderflowRegistry` giữ tập coin có heatmap; `BinanceOrderflow.heatmapSymbols` đọc từ đó thay cho danh sách cố định; bật xong gọi `persistHeatCols` ngay.
* Dọn cột quá hạn chuyển hẳn về registry cho mọi coin (hiện chỉ dọn khi đang ghi).
* Web: công tắc trên từng dòng; store so thêm danh sách heatmap để chart cập nhật ngay.
* `SPEC.md`, `.env.example`.

## Tests / Acceptance

* Ưu tiên UI hơn env, coin mới bật sẵn, còn nguyên sau restart, bật/tắt không tạo lại collector.
* Tắt rồi bật lại → cột bù đủ, không trùng; cột cũ của coin đã tắt heatmap được dọn đúng 30 ngày; mẫu thô coin có heatmap dọn theo 7 ngày.
* API: body rỗng → 400; `/heatmap` của coin đã tắt → 404.
* Thực tế trên server tạm: bật/tắt từ UI, chụp ảnh heatmap một altcoin (chưa từng xem bằng mắt), ảnh mobile.

## Approval Status (bổ sung)

**Đã duyệt** (31/12/2026, "ok"), giữ mẫu thô 7 ngày.

## Ghi chú triển khai (bổ sung)

* Test "xoá cột quá hạn giữ" chuyển từ `bookHeatmapStore.test.ts` sang test của registry (nơi dọn mới).
* Chạy thử trên bản sao DB thật: heatmap SOLUSDT vẽ đúng ở khung 5m; tắt/bật từ ⚙ → lớp trên chart mất/hiện lại ngay.
