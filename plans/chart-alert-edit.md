# Line alert giá: sửa alert đã đặt

Mở rộng `plans/chart-price-alerts.md` + `plans/chart-alert-drag.md` (chỉ alert thủ công `chart_alerts`).

## Hiện trạng
- Đã đặt alert thì chỉ **kéo** đổi giá hoặc **xoá**. Muốn đổi ghi chú, tần suất (1 lần / mỗi lần), màu, độ đậm, hoặc gõ giá chính xác → phải xoá rồi tạo lại.
- `PATCH /api/chart-alerts/:id` chỉ nhận `{price}`.

## Requirements / Spec
**R1. Mở form sửa** — dùng lại hộp thoại đặt alert, tiêu đề `✏️ Sửa alert · SYMBOL`, điền sẵn giá trị hiện tại, nút `Lưu`. Ba lối vào:
- Chuột phải đúng line → menu alert thêm mục `✏️ Sửa alert` (trên `🗑️ Xoá alert`).
- **Nhấp đúp** đúng line (chuột, ≤ 5 px như hover) → mở form sửa. Không ảnh hưởng kéo thả.
- Danh sách 🔔: mỗi dòng thêm nút `✏️` cạnh `✕` (cho điện thoại).

**R2. Sửa được**: mức giá, ghi chú (xoá trắng = bỏ ghi chú), tần suất, màu, độ đậm. Symbol không đổi.
- Chỉ gửi trường đã đổi; không đổi gì → đóng form, không gọi API.
- Đổi **giá** → giữ luật hiện tại của kéo thả: xoá `triggered_at`, canh lại từ lúc lưu (chỉ báo khi cắt mức mới).
- Đổi **tần suất / màu / độ đậm / ghi chú** → không reset canh. Đổi `every → once` khi đang trong cooldown: lần chạm kế tiếp báo và kết thúc như alert 1 lần.
- Line trên chart cập nhật ngay sau khi lưu (màu, độ đậm, giá).
- Alert đã kích hoạt / bị xoá trong lúc mở form → lưu báo lỗi (`409`/`404`), đóng form, tải lại danh sách.

**Không đổi**: cách tạo, kéo thả, xoá, âm báo, luật cooldown 60s, alert setup của agent.

## Technical Design
- **shared** `alerts.ts`: `ChartAlertPatch = Partial<Pick<ChartAlert, 'price' | 'type' | 'color' | 'opacity'>> & { note?: string | null }`.
- **server**
  - `chartAlertRepo.update(id, patch, nowSec)`: một câu `UPDATE … WHERE id = ? AND status = 'ACTIVE'` chỉ với trường có mặt; có `price` → thêm `triggered_at = NULL, armed_at = now, checked_until = NULL`; `note` rỗng / null → `NULL`. `updatePrice` gọi `update`.
  - `PATCH /api/chart-alerts/:id`: schema zod mọi trường optional (cùng ràng buộc như POST), yêu cầu ≥ 1 trường; 400 / 404 / 409 như cũ. Body `{price}` cũ vẫn chạy (kéo thả không đổi).
- **web**
  - `api/client.ts`: `updateChartAlert(id, patch)`; `updateChartAlertPrice` dùng lại nó.
  - `useChartAlertsStore`: `editingAlert: ChartAlert | null`, `openEdit(alert)`, `editAlert(id, patch)` (lỗi → tải lại + ném lỗi). Hộp thoại mở khi `dialogPrice !== null` (tạo) hoặc `editingAlert` (sửa).
  - `ChartAlertDialog`: chế độ sửa (điền sẵn, tiêu đề / nút khác, tính diff bằng hàm thuần `chartAlertPatch(old, form)` trong `chart/alertInteraction.ts`).
  - `ChartAlertInteraction`: `dblclick` trúng line → `openEdit`. `ChartContextMenu`: mục `✏️ Sửa alert`. `ChartAlertsBadge`: nút `✏️`.
- `SPEC.md` mục alert giá: cách sửa + API PATCH mới.

## Implementation Steps
1. Contract `ChartAlertPatch` + `chartAlertPatch` (diff) + test.
2. Repo `update` + route PATCH + test (`tests/chartAlert.test.ts`).
3. Client, store, hộp thoại, 3 lối vào, CSS nút ✏️.
4. `SPEC.md`.
5. `npm run typecheck`, `npm run lint`, `npm test`; ảnh form sửa bằng `scripts/screenshot.ts`; `pm2 restart wca-server`, `npm run build:web && pm2 restart wca-web`, xem log.

## Tests / Acceptance
- Unit: diff chỉ chứa trường đổi, ghi chú rỗng → `null`, không đổi → rỗng; repo đổi giá thì reset `triggered_at/armed_at/checked_until`, đổi màu/note/type thì giữ; PATCH thiếu trường → 400, alert TRIGGERED → 409, `{price}` cũ vẫn chạy.
- Thủ công: chuột phải line → Sửa → đổi màu + ghi chú → line đổi màu, hover hiện ghi chú mới; nhấp đúp line mở form; ✏️ trong 🔔 mở form.

## Approval Status
Đã duyệt (2026-12-05, "thêm nút chỉnh sửa để đổi màu"). Bổ sung theo phản hồi: menu chuột phải của alert có hàng màu bấm là đổi ngay (như menu hình vẽ), ngoài mục `✏️ Sửa alert`.
