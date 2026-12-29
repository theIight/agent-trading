# Nút ẩn / hiện line alert giá trên chart

Mở rộng `plans/chart-price-alerts.md`, `plans/chart-alert-drag.md`. Chỉ đụng alert thủ công (`chart_alerts`).

## Requirements / Spec

* Cạnh nút `🔔 N` (góc trên chart) thêm nút mắt `👁` / `🙈`. Bấm → ẩn / hiện **toàn bộ** line alert của chart: line nét đứt, ký hiệu `>` trên trục giá.
* Khi ẩn:
  * Không hover, không kéo, chuột phải không hiện menu xoá alert (coi như không có line).
  * Alert **vẫn chạy** ở server: vẫn báo Telegram, âm báo, toast khi chạm giá. Chỉ tắt phần vẽ.
  * Danh sách trong popover 🔔 vẫn xem và xoá được.
  * Nút `🔔 N` mờ đi để biết đang ẩn.
* Tạo alert mới (chuột phải → Đặt alert giá) khi đang ẩn → tự bật hiện lại để thấy line vừa đặt.
* Trạng thái nhớ trong localStorage `wca:showChartAlerts` (mặc định hiện), dùng chung mọi symbol. Đọc/ghi bọc try/catch.
* Trang snapshot không đổi (vốn không có alert).

## Technical Design

* `store/useChartAlertsStore.ts`: thêm `visible: boolean` (đọc từ localStorage), `setVisible(v)` (ghi localStorage). `createAlert` thành công → `setVisible(true)`.
* `components/ChartView.tsx`: effect gọi `setChartAlerts(visible ? alertsCủaSymbol : [])`. Vì `alertAt` dò trên `chartAlerts` của controller nên hover / kéo / menu xoá / `DrawingInteraction` tự tắt theo, không cần sửa từng nơi.
* `components/ChartAlertsBadge.tsx`: thêm nút mắt cạnh `🔔 N` (title "Ẩn alert trên chart" / "Hiện alert trên chart"), class `is-hidden` cho nút 🔔 khi ẩn.
* `styles.css`: style nút mắt, trạng thái mờ.
* Không đổi contract `packages/shared`, server, DB.

## Implementation Steps

1. Store `visible` + localStorage, `createAlert` bật lại.
2. ChartView truyền `[]` khi ẩn.
3. Nút trong `ChartAlertsBadge` + CSS.
4. `SPEC.md` mục alert giá.
5. Kiểm chứng.

## Tests / Acceptance

* Test store (`tests/`): mặc định hiện; `setVisible(false)` ghi localStorage, khởi tạo lại đọc đúng; localStorage ném lỗi vẫn chạy (mặc định hiện); tạo alert khi ẩn → `visible = true`.
* `npm run typecheck`, `npm run lint`, `npm test`.
* Ảnh `scripts/screenshot.ts` hai trạng thái hiện / ẩn trên BTC có alert.

## Approval Status

Đã duyệt (2026-12-03).
