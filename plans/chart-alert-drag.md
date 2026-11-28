# Line alert giá: kéo thả, hover xem mô tả, xoá bằng chuột phải đúng line

Mở rộng `plans/chart-price-alerts.md` (chỉ alert thủ công `chart_alerts`; alert setup của agent không đổi).

## Hiện trạng

* Không kéo được; server không có API sửa alert. `setChartAlerts` bỏ qua line đã vẽ nên đổi giá cũng không vẽ lại.
* Menu xoá tìm alert trong **±1% giá** (BTC ≈ ±580 USD) và lấy alert **đầu danh sách** chứ không phải gần nhất → bấm chỗ trống vẫn hiện xoá, có thể xoá nhầm line.
* Không có hover. Form không có ô ghi chú dù DB có `note`; lúc kích hoạt `note` bị ghi đè bằng "chạm giá …".

## Requirements / Spec

**R1. Hover**
* Trỏ chuột cách line ≤ 5 px (toạ độ màn hình) trong khung giá → line đậm/nét dày hơn, con trỏ `ns-resize`, hiện nhãn mô tả cạnh con trỏ, bám theo line:
  * Dòng 1: `BTCUSDT giao cắt 58,709.0`
  * Dòng 2: `Chỉ 1 lần` | `Mỗi lần` · cách giá hiện tại `+0.98%`
  * Dòng 3 (nếu có): ghi chú người dùng; loại `Mỗi lần` đã báo thì thêm `Báo gần nhất 14:05 25/11`.
* Nhiều line chồng nhau → lấy line gần con trỏ nhất. Nhãn lật vào trong khi sát mép, không chặn thao tác chuột.
* Rời line / đang pan chart / mở menu → ẩn. Trang snapshot không có.

**R2. Kéo thả**
* Giữ chuột trái trên line rồi kéo (> 3 px) → line chạy theo chuột, trục giá hiện giá mới, nhãn mô tả cập nhật; chart không pan/zoom. Thả → lưu. Click không kéo → không đổi gì.
* `Esc` khi đang kéo → về giá cũ. Thả ngoài khung giá → giới hạn ở mép khung. Giá làm tròn theo số lẻ của mã.
* Lưu lỗi → line về giá cũ + toast lỗi. Alert kích hoạt / bị xoá lúc đang kéo → huỷ kéo.
* Dời giá → xoá mốc `triggeredAt` (bỏ cooldown của mức cũ). Server chỉ báo khi giá thật sự cắt mức **mới** sau khi lưu.
* Cảm ứng: **không kéo** (tránh dời nhầm khi vuốt chart).

**R3. Xoá**
* Mục `🗑️ Xoá alert` chỉ hiện khi chuột phải **đúng line** (≤ 5 px, line gần nhất). Bỏ luật ±1%.
* Chuột phải đúng line → menu riêng của alert: mô tả, `Copy giá`, `🗑️ Xoá alert`. Chỗ trống → menu cũ, không có mục xoá.
* Nút `✕` trong danh sách 🔔 giữ nguyên (cần cho điện thoại).

**R4. Ghi chú**
* Form thêm ô "Ghi chú" (tuỳ chọn, ≤ 200 ký tự), hiện ở hover và tin Telegram (escape HTML).
* Kích hoạt **không** ghi đè `note` nữa (giá chạm đã có trong sự kiện/Telegram). Ghi chú cũ dạng "chạm giá …" / "nến chạm …" không hiện ở hover.

**Không đổi**: cách tạo, màu/độ đậm, ký hiệu `>`, âm báo, luật cooldown 60s.

## Technical Design

* **shared** `alerts.ts`: `describeChartAlert(alert, lastPrice?)` thuần (dùng chung web).
* **server**
  * `chartAlertRepo.updatePrice(id, price)`: `UPDATE … SET price, triggered_at = NULL WHERE id = ? AND status = 'ACTIVE'`.
  * `PATCH /api/chart-alerts/:id {price}` → `{alert}`; sai giá 400, không có 404, không còn `ACTIVE` 409.
  * `markTriggered` không đụng `note`; `notifyTelegram` thêm ghi chú đã escape. Không đổi schema DB.
* **web**
  * `chart/alertInteraction.ts` (thuần): `hitAlert(items, y, tol)`, `isDragging(dy)`, `dragPrice(y, …)` (kẹp mép, làm tròn).
  * `ChartController`: `alertAt(x, y)`, `previewAlertPrice(id, price | null)`, `setHoveredAlert(id)`; `setChartAlerts` gọi `applyOptions` khi giá/màu đổi.
  * `components/ChartAlertInteraction.tsx`: nghe chuột trên khung chart ở **capture phase**; trúng line thì chặn `mousedown` trước lightweight-charts (không pan), theo dõi `mousemove`/`mouseup`/`blur` trên window; vẽ nhãn mô tả.
  * `useChartAlertsStore.moveAlert(id, price)`: cập nhật lạc quan, lỗi thì hoàn lại. `api/client.ts`: `updateChartAlertPrice`.
  * `ChartContextMenu`: dùng `alertAt`. `ChartAlertDialog`: ô ghi chú.

## Implementation Steps

1. Contract + logic thuần + test.
2. Repo, route PATCH, Telegram/note + test.
3. ChartController, store, client.
4. Tương tác hover/kéo, menu, ô ghi chú, CSS.
5. `SPEC.md` 5.3.
6. Kiểm chứng.

## Tests / Acceptance

* Unit: `hitAlert` (trong/ngoài ngưỡng, gần nhất, trùng giá), `dragPrice` (kẹp mép, làm tròn), `describeChartAlert`; repo `updatePrice` (ACTIVE / TRIGGERED / không có, xoá `triggeredAt`, giữ `note`); route PATCH 200/400/404/409; watcher sau khi dời: mức cũ không báo, mức mới báo.
* Trình duyệt (Playwright, server tạm + DB tạm, không đụng alert thật): hover hiện mô tả; kéo đổi giá và còn sau F5; chart không pan khi kéo; `Esc` hoàn lại; chuột phải chỗ trống không có mục xoá, đúng line thì xoá được; 2 line gần nhau xoá đúng line. Chụp ảnh hover và khi kéo.
* `npm run typecheck`, `npm run lint`, `npm test`.

## Ngoài phạm vi (phát hiện khi đọc code)

`ChartAlertWatcher.onCandle` **không được gọi ở đâu**: alert thủ công chỉ được canh khi symbol có `PriceFeed` (collector order flow). Symbol khác đặt được alert nhưng sẽ không báo, trái với SPEC 5.3. Đề xuất sửa riêng.

## Approval Status

✅ **Đã duyệt** (26/11/2026, mặc định: giữ nút ✕, chưa sửa `onCandle`, làm trên nhánh hiện tại, không commit).

## Trạng thái triển khai (26/11/2026)

Đã code bước 1–6; typecheck, lint, test đạt; Playwright (server + DB tạm) đạt 24/24. Đã build web và restart `wca-server`, `wca-web` (26/11/2026 00:39).
