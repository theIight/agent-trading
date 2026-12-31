# Nút "Canh & phân tích lại" cho kết quả Đứng ngoài

## Hiện trạng (31/12/2026)

`tradePlan.reconsiderWhen` là văn bản tự do, chỉ để hiển thị (panel, Telegram). Không có gì canh các mức trong đó. Auto scan đã có trigger có cấu trúc (`watchPlan`) và phần xét trigger (`evalTrigger`), nhưng chỉ cho chế độ `htf-scan` và symbol trong `AUTOSCAN_SYMBOLS`.

## Requirements / Spec

* **R1. Điều kiện có cấu trúc**: phân tích `standard` kết luận `STAND_ASIDE` nộp thêm `tradePlan.reconsiderTriggers` (1–4 mục), khớp với `reconsiderWhen`:
  * `ZONE_TOUCH`: nến 1m đã đóng chạm vùng `[low, high]`.
  * `CLOSE_ABOVE` / `CLOSE_BELOW`: nến `closeTf` (`5m`, `15m`, `1h`, `4h`, `1d`) đã đóng vượt mức.
  * Volume, Spring, CHoCH… ghi ở `note`: server không xét, agent đánh giá khi phân tích lại.
* **R2. Nút** trong thẻ quyết định, dưới "Xem lại khi": liệt kê điều kiện sẽ canh, khung sẽ dùng, hạn canh. Người dùng phải bấm, server không tự bật.
* **R3. Dùng lại cấu hình của phân tích gốc**, không lấy lựa chọn đang có trên toolbar:
  * cùng khung chính + toàn bộ khung bối cảnh (vd MAGMAUSDT: chính `1m`, bối cảnh `4h, 1h, 15m`);
  * cùng runner, model và nguồn order flow (Bookmap giữ offset cũ). Nguồn order flow không còn dùng được → chạy không có, ghi rõ trong tin báo.
  * Ảnh chụp chart không dùng lại vì đã cũ; agent đọc nến mới.
* **R4. Khớp một điều kiện bất kỳ → phân tích lại đúng 1 lần**, rồi phiên canh kết thúc. Kết quả mới vẫn `STAND_ASIDE` → bấm nút lại nếu muốn canh tiếp (không tự lặp, tránh tốn hạn mức).
* **R5. Hạn canh** theo khung chính: ≤ `5m` → 24 giờ; `15m`–`1h` → 3 ngày; ≥ `4h` → 7 ngày. Hết hạn → dừng, báo Telegram, không phân tích.
* **R6. Trùng / giới hạn**: bật phiên mới cùng symbol + khung chính → thay phiên cũ. Tối đa 10 phiên đang canh. Huỷ được bất cứ lúc nào trước khi khớp.
* **R7. Bền**: chạy ở server, không cần mở web. Restart → kiểm bù nến tối đa 6 giờ; không chạy trùng.
* **R8. Lỗi**: phân tích lại bị chặn hạn mức → thử lại một lần lúc hạn mức mở (không rõ giờ → sau 60 phút). Lỗi khác → báo Telegram, không thử lại.
* **R9. Bản ghi cũ** không có `reconsiderTriggers` (gồm kết quả MAGMAUSDT hiện tại): nút mờ + "Phân tích lại một lần để có điều kiện canh". Không suy mức giá từ văn bản.

Ngoài phạm vi: bật từ Telegram, sửa điều kiện bằng tay, kết quả `WAIT_FOR_SETUP` (đã có alert entry), kết quả của auto scan (có cơ chế riêng).

## Technical Design

* **Contract** (`packages/shared/src/analysis.ts`): `reconsiderTriggerSchema` = `{kind, low, high, closeTf?, side, note}`; `tradePlan.reconsiderTriggers` max 4, default `[]`. File mới `reanalysis.ts`: `ReanalysisWatch` với `status ∈ ARMED | FIRED (đang phân tích lại) | DONE | FAILED | EXPIRED | CANCELED | REPLACED`. `AnalysisRecord` thêm `reanalysisOf?` (id phân tích gốc). Sự kiện SSE `reanalysis_watch`.
* **Validator**: tách phần chuẩn hoá trigger trong `watchPlan.ts` thành hàm chung có tham số giới hạn; auto scan giữ 12% / 3%.
  * `reconsiderTriggers`: cách giá ≤ 30%, vùng rộng ≤ 8% giá (giới hạn auto scan sẽ loại vùng 5.65–6.00 của MAGMAUSDT).
  * Agent nộp `STAND_ASIDE` ở chế độ `standard` mà danh sách rỗng → lỗi để agent sửa. Có nộp nhưng bị lọc hết, hoặc server tự hạ xuống `STAND_ASIDE` → chỉ warning, nút mờ.
  * Quyết định cuối khác `STAND_ASIDE` → bỏ danh sách.
* **Prompt / MCP**: cập nhật `prompts/wyckoff.md`, mô tả tool ở `apps/mcp`, `agyFormat.ts`, `submissionExample.ts`.
* **DB**: bảng `reanalysis_watches` (id, analysis_id, symbol, primary_tf, triggers JSON kèm `checkedUntil`, status, active_at, expires_at, fired_at, fired_trigger, new_analysis_id, retry_at, note).
* **`apps/server/src/reanalysis/`**: `repo.ts`, `watcher.ts`.
  * Mỗi phút (đóng nến + 3s) nạp nến **đã đóng** rồi dùng lại `evalTrigger`; chỉ tính nến đóng sau `active_at`. Xét nến trước, xét hết hạn sau.
  * Khớp → `UPDATE … WHERE status = 'ARMED'` rồi `AnalysisService.start(...)` từ bản ghi gốc. Khởi động lại mà `FIRED` chưa có `new_analysis_id` → chạy tiếp.
  * Lỗi một symbol không chặn symbol khác.
* **Bối cảnh cho lần chạy lại**: prompt thêm điều kiện vừa khớp (giá, giờ) và `reconsiderWhen` cũ, kèm yêu cầu đánh giá độc lập, không mặc định có lệnh. Chế độ vẫn là `standard`.
* **API**: `POST /api/analyses/:id/watch`, `GET /api/analyses/:id/watch`, `DELETE /api/analyses/:id/watch`. Khung, runner, điều kiện do server đọc từ bản ghi gốc, client không gửi.
* **UI** (`AnalysisPanel.tsx`): nút → `👁 Đang canh tới HH:mm dd/MM` + `Huỷ` → `✅ Đã khớp … · Xem phân tích mới`. Không tự chuyển chart đang xem.
* **Telegram**: báo khi khớp (điều kiện, khung chạy lại) và khi hết hạn / lỗi. Kết quả mới gửi qua luồng hiện có.

## Implementation Steps

1. Nhánh `feat/reanalysis-watch`, tách khỏi thay đổi heatmap đang dở trên `feat/book-heatmap-retention`.
2. Contract → validator + test → prompt / MCP / agy.
3. DB, repo, watcher + test → API, SSE, Telegram.
4. UI → `SPEC.md` → kiểm chứng.

## Tests / Acceptance

* Validator: vùng 5.65–6.00 được giữ với giá quanh 7; quá xa / quá rộng / sai phía / vùng đang chứa giá bị bỏ; `STAND_ASIDE` rỗng → lỗi; `htf-scan` giữ nguyên hành vi.
* Watcher: râu nến 1m chạm vùng → khớp; râu 15m vượt mức nhưng đóng dưới → không khớp; nến đóng trước lúc bật → bỏ; hai điều kiện cùng khớp → chạy 1 lần; hết hạn; huỷ; thay phiên; restart không chạy trùng; hạn mức thử lại đúng 1 lần.
* Lần chạy lại có đúng khung chính, khung bối cảnh, runner, model, order flow của bản gốc, kể cả khi toolbar đang chọn khác.
* Bản ghi cũ vẫn mở được, nút mờ.
* `npm run typecheck`, `npm run lint`, `npm test`; ảnh UI (chưa bật / đang canh / đã khớp / bản ghi cũ) bằng `scripts/screenshot.ts`.
* Chạy thật với DB tạm, không Telegram: một altcoin, vùng sát giá → tự tạo phân tích mới đúng khung.

## Approval Status

**Đã duyệt** (31/12/2026, "Commit heatmap rồi làm").

---

# Bổ sung: tự canh tiếp

## Requirements / Spec

* **B1.** Ô **"Tự canh tiếp"** cạnh nút, mặc định bật, nhớ lựa chọn. Tắt → như R4 (chạy một lần).
* **B2.** Phân tích lại xong vẫn `STAND_ASIDE` và có điều kiện → server tự bật canh trên kết quả **mới** (điều kiện mới, cùng khung / runner / model / order flow), không cần mở web.
* **B3. Dừng chuỗi** khi gặp một trong các trường hợp, luôn báo Telegram lý do:
  * có setup (`ENTER` / `WAIT_FOR_SETUP`) → alert entry hiện có tiếp quản;
  * đủ **5 lần** phân tích lại;
  * hết hạn: tính từ lúc bấm, theo R5, **không** gia hạn sau mỗi lần chạy;
  * kết quả mới không có điều kiện canh được; phân tích lỗi; người dùng huỷ.
* **B4. Giãn cách** ≥ 15 phút giữa hai lần chạy. Khớp sớm hơn → chờ đủ 15 phút rồi chạy, không bỏ lần khớp.
* **B5.** UI hiện `lần 2/5 · tới HH:mm`; Huỷ dừng cả chuỗi. Phiên bấm tay cùng mã + khung vẫn thay chuỗi cũ.

## Technical Design

* `reanalysis_watches` thêm `auto_continue`, `run_no`, `not_before`; hạn của chuỗi = `expires_at` chép sang phiên kế tiếp. `POST …/watch` nhận `{autoContinue?: boolean}`.
* `ReanalysisWatcher.onResult` (`DONE`) → xét B3 → tạo phiên kế tiếp. Restart giữa lúc này → `recover()` làm tiếp, không tạo trùng.

## Tests / Acceptance

* Chuỗi đi tiếp với điều kiện mới; dừng đúng ở từng trường hợp B3; hạn không bị gia hạn; khớp trong 15 phút → chạy trễ đúng 1 lần; huỷ dừng cả chuỗi; restart không tạo trùng; tắt ô → chỉ một lần.

## Approval Status (bổ sung)

**Đã duyệt** (31/12/2026, "Ok").
