# Heatmap sổ lệnh: chỉnh độ dày dải

## Bối cảnh
Mỗi ô heatmap sổ lệnh hiện cao đúng 1 bucket giá (`h.bucket`), không chỉnh được. Khi zoom xa các dải dính liền thành mảng; khi zoom gần mỗi dải rất dày, khó thấy mức giá chính xác. Cần cài đặt độ dày trong ⚙, giống "Độ dày tường order flow".

## Requirements / Spec
1. Cài đặt mới trong ⚙: **"Độ dày dải heatmap sổ lệnh"**, thanh trượt `0.2× – 2×`, bước `0.1`, mặc định `1×` (= hành vi hiện tại, không đổi giao diện khi chưa chỉnh).
2. Độ cao vẽ mỗi ô = `chiều cao bucket (px) × hệ số`, **căn giữa** quanh tâm bucket; tối thiểu 1px. `< 1×` → dải mỏng hơn, có khe giữa các mức; `> 1×` → dải dày, chồng lên mức kề (ô cường độ cao vẽ sau nên nằm trên).
3. Áp dụng cho cả phần lịch sử và phần sổ lệnh còn hiện hữu kéo dài sang phải. Nhãn khối lượng không đổi vị trí (vẫn ở tâm bucket).
4. Chung cho mọi symbol (không theo symbol). Lưu cùng cài đặt hiển thị (`wca:chartSettings`), giá trị sai → kẹp / mặc định qua `sanitizeDisplay`. Snapshot Telegram dùng mặc định `1×`.
5. Chỉ đổi web. Không đổi server, API, bucket giá, contract agent, dữ liệu agent nhận.

## Technical Design
- `displaySettings.ts`: thêm `bookHeatThickX: number` (mặc định 1) vào `DisplaySettings` + `DISPLAY_RANGES` (`0.2–2`, step `0.1`, unit `×`) — `sanitizeDisplay` và bảng ⚙ tự xử lý vì bảng duyệt `DISPLAY_RANGES`.
- `bookHeatmapModel.ts`: hàm pure `heatRowRect(yLow, yHigh, k) → { y, h }` (căn giữa, `h ≥ 1`).
- `BookHeatmapPrimitive.ts`: thay `yHigh, max(1, yLow - yHigh)` bằng `heatRowRect` ở 2 chỗ vẽ (lịch sử + live). Không đổi khoá cache thang màu (độ dày không ảnh hưởng thang).
- `SPEC.md`: thêm dòng cài đặt vào mục heatmap sổ lệnh.

## Implementation Steps
1. `displaySettings` + test sanitize (kẹp 0.2–2, mặc định 1).
2. `heatRowRect` + test (`tests/bookHeatmapModel.test.ts`): k=1 giữ nguyên, k=0.5 căn giữa, k=2 phủ ra 2 phía, tối thiểu 1px.
3. Primitive + kiểm tra bảng ⚙ hiện thanh trượt.
4. `npm run typecheck`, `npm run lint`, `npm test`; ảnh BTC ở 1× / 0.4× / 2× bằng `scripts/screenshot.ts`; `npm run build:web && pm2 restart wca-web`.

## Tests / Acceptance
- Unit như trên.
- Thủ công: kéo thanh trượt → dải mỏng / dày tức thì, căn giữa đúng mức giá, phần live kéo dài sang phải cùng độ dày.

## Approval Status
Bản 1 đã duyệt (2026-12-05, "ok"), đã làm; xem thay đổi phạm vi bên dưới.

## Thay đổi phạm vi (2026-12-05, sau phản hồi)
Người dùng muốn dải **to lên** như "Độ dày tường order flow" (tường tính theo px), không cần làm mảnh. Bản 1 (× chiều cao bucket) không đạt khi zoom xa: bucket chỉ ~1px nên 2× cũng chỉ 2px.

Spec mới (thay mục 1–2):
1. Thanh trượt **"Độ dày dải heatmap sổ lệnh"** `1 – 8 px`, bước `0.5`, mặc định `1` (= như cũ).
2. Cao mỗi ô = `max(chiều cao bucket px, độ dày px)`, căn giữa tâm bucket. Zoom gần (bucket đã cao hơn độ dày) → giữ đúng bucket; zoom xa → dải phình tới N px, chồng lên mức kề (ô mạnh vẽ sau nằm trên).
3. Đổi key `bookHeatThickX` → `bookHeatThickPx` vì đơn vị đổi sang px (giá trị `bookHeatThickX` cũ trong localStorage bị bỏ qua; bản 1 chưa commit).
4. `heatRowRect(yLow, yHigh, minPx)` → `h = max(bucketPx, minPx)`.

Approval: đã duyệt lại (2026-12-05, "ok"), đã làm.
