# Heatmap sổ lệnh: kéo dài lệnh còn hiện hữu sang bên phải (kiểu Bookmap) + sửa chart tự nhảy về nến cuối

## Bối cảnh
1. Heatmap sổ lệnh dừng ở cột cuối (nến đang chạy). Vùng trống bên phải nến cuối không có gì, nên khó thấy tường nào **đang còn** trong sổ lệnh khi giá tiến tới. Bookmap vẽ sổ lệnh hiện tại kéo dài sang phải tới trục giá. Chỉ áp dụng cho lệnh **còn hiện hữu**; lệnh đã rút vẫn dừng tại cột lịch sử như hiện nay.
2. **Lỗi**: cuộn chart về quá khứ rồi đổi một cài đặt ⚙ bất kỳ → chart nhảy về nến mới nhất (đã tái hiện bằng Playwright: mở/đóng bảng ⚙ không nhảy, đổi slider / select / checkbox đều nhảy). Nguyên nhân: `OverlayManager.render()` luôn gọi `timeScale().applyOptions({ rightOffset })`. Với lightweight-charts, đặt `rightOffset` = **cuộn** tới vị trí đó, kể cả khi giá trị không đổi. `render()` còn chạy khi có nến mới, khi poll order flow live, khi đổi lớp / phân tích / theme, khi resize → cùng lỗi, chart tự nhảy về cuối định kỳ khi đang xem lịch sử.

## Requirements / Spec

### A. Kéo dài heatmap sang phải
1. Khi lớp "Heatmap sổ lệnh" bật, mức giá **còn hiện hữu** được vẽ thành dải ngang từ **mép phải cột cuối** tới **mép phải vùng vẽ** (sát trục giá).
2. "Còn hiện hữu" xét **theo từng mức giá** (bucket): server tính `lastSeen` = thời điểm mẫu sổ lệnh gần nhất (10 s/lần) mà bucket đó còn lệnh (bid + ask cộng chung, qua ngưỡng bỏ ô nhỏ 0.1 % như cột). Bucket được kéo dài nếu `now − lastSeen ≤ LIVE_GRACE_SEC = 30` (≈ 3 mẫu) → tường vắng 1 mẫu (rút rồi đặt lại, khớp một phần) không nhấp nháy.
3. Khối lượng = khối lượng ở **mẫu gần nhất có mặt** của bucket (tức thời, không trung bình cột — khung 15m/1h trung bình cột vẫn chứa lệnh đã rút).
4. **Mờ dần theo tuổi**: độ đậm = `1` khi tuổi ≤ 10 s, giảm tuyến tính về `0.35` khi tuổi = 30 s. Tuổi tính ở **client mỗi lần vẽ**: `age = nowClient − lastSeen` (trừ lệch đồng hồ bằng `asOf` của server lúc nhận response).
5. **Client tự kiểm thời gian**: dù không có response mới (server treo / mất mạng), quá `LIVE_GRACE_SEC` thì mức đó tự thôi kéo dài; toàn bộ snapshot cũ hơn 60 s thì bỏ hẳn.
6. Màu dùng **cùng thang** với heatmap đang hiển thị (`intensityOf(qty, scale)`), cùng ngưỡng ẩn (`scale.min`, khối lượng tối thiểu). Không ảnh hưởng thang màu. Không thêm nhãn khối lượng cho phần kéo dài.
7. Giá quy đổi bằng basis hiện tại (giống cột đang chạy).
8. Cập nhật theo chu kỳ poll heatmap hiện có (15 s); mờ dần chạy theo lần vẽ lại của chart (giá live vẽ lại ~100 ms).
9. Giới hạn: độ chính xác ~10 s (chu kỳ chụp sổ lệnh) + 15 s poll. Đẩy sổ lệnh realtime qua WS là ngoài phạm vi.
10. Chỉ UI/API hiển thị: **không** đổi `analysis.ts`, snapshot agent, validator, prompt.

### B. Sửa chart nhảy về nến cuối
11. Đổi cài đặt ⚙, có nến mới, poll order flow, đổi lớp / phân tích / theme, resize **không** làm đổi vị trí cuộn đang xem.
12. `rightOffset` chỉ áp khi **giá trị cần đặt thay đổi** so với lần áp trước (vd phân tích mới có overlay tương lai dài hơn) hoặc lần đầu sau khi tải symbol/khung. Đổi symbol/khung vẫn cuộn về nến cuối như cũ (`load()` → `scrollToRealTime`).

## Technical Design

### Contract (`packages/shared/src/orderflow.ts`)
```ts
export interface BookHeatmap {
  ...
  /**
   * Sổ lệnh còn hiện hữu (vẽ kéo dài sang phải). Thiếu = không kéo dài.
   * data phẳng [ix, qty, lastSeen, ...]: bucket có lệnh trong LIVE_GRACE_SEC giây gần nhất,
   * qty = khối lượng ở mẫu gần nhất có mặt, lastSeen = Unix giây mẫu đó.
   */
  live?: { t: number; shift: number; graceSec: number; data: number[] };
}
```
Trường tuỳ chọn → client/server cũ tương thích.

### Server
- Pure `bookHeatmap.ts`: `buildLiveCells(samples, { bucket, now, graceSec, minFrac })` → `{ t, data }`. Duyệt các mẫu trong `[now − graceSec, now]` từ mới về cũ; mỗi bucket lấy lần xuất hiện đầu tiên (qty mẫu đó, lastSeen = t mẫu). Bỏ ô < 0.1 % ô lớn nhất của từng mẫu (dùng chung helper gom bid + ask với `buildHeatColumns`). Làm tròn qty 3 số lẻ.
- `BinanceOrderflow.bookHeatmap`: mẫu cuối mới hơn 60 s mới gắn `live` (`shift = basis.current`). Gửi kể cả khi có `after` (vài KB).

### Web
- Pure `bookHeatmapModel.ts`: `liveAlpha(age, graceSec)` → `0` khi quá hạn, `1` khi ≤ 10 s, tuyến tính tới `0.35`. `mergeHeatmap`: `live` lấy theo `next`; store ghi kèm `clockSkew = Date.now()/1000 − asOf` khi nhận.
- `BookHeatmapPrimitive.Renderer.drawBackground`: sau khi vẽ cột, nếu `h.live`: `xStart` = mép phải cột cuối (cột cuối nằm ngoài mép phải màn hình → bỏ qua; < 0 → kẹp 0), `xEnd = mediaSize.width`. Mỗi ô `q ≥ scale.min`, trong dải giá nhìn thấy, `alpha > 0` → `fillRect` với màu `intensityOf(q, scale)` và `globalAlpha = alpha` (lượng tử 8 mức để gom fillStyle).
- `OverlayManager.render()`: lưu `lastRightOffset`; chỉ gọi `applyOptions({ rightOffset })` khi giá trị mới khác. Reset `lastRightOffset = null` khi đổi symbol/khung (chart đã `scrollToRealTime`).

### SPEC.md
Mục heatmap sổ lệnh: thêm trường `live`, hành vi kéo dài + mờ dần. Ghi chú vị trí cuộn được giữ khi đổi cài đặt.

## Implementation Steps
1. Contract `live?` trong `packages/shared`.
2. `buildLiveCells` + test trong `tests/bookHeatmap.test.ts`.
3. `BinanceOrderflow.bookHeatmap` gắn `live` (+ test: snapshot cũ > 60 s không gắn; có `after` vẫn gắn).
4. Web: `liveAlpha`, `mergeHeatmap` (+ test), vẽ trong primitive.
5. `OverlayManager` giữ vị trí cuộn (+ test pure nếu tách được hàm quyết định áp rightOffset).
6. SPEC.md.
7. `npm run typecheck`, `npm run lint`, `npm test`; chụp ảnh BTC 1m + 15m bằng `scripts/screenshot.ts`; chạy lại kịch bản Playwright cuộn về quá khứ → đổi cài đặt → vị trí giữ nguyên.

## Tests / Acceptance
- Unit server: bucket lấy mẫu mới nhất có mặt; bucket vắng ở mẫu cuối nhưng có trong 30 s vẫn có với lastSeen cũ; quá 30 s bị bỏ; bid + ask cộng chung; bỏ ô nhỏ; snapshot cũ → không có `live`.
- Unit web: `liveAlpha` 1 / tuyến tính / 0; merge thay `live` mới, `live` thiếu → không kéo dài.
- Thủ công: BTC 1m — tường lớn đang có kéo dài sáng tới trục giá; tường vừa rút mờ dần rồi biến mất trong ≤ 30 s; 15m tương tự; cuộn về quá khứ (cột cuối ngoài mép phải) → không vẽ dải.
- Thủ công lỗi B: cuộn về quá khứ, đổi slider / select / checkbox ⚙, chờ nến mới + vài lần poll order flow → vị trí không đổi; đổi symbol/khung vẫn về nến cuối.

## Approval Status
Đã duyệt (2026-11-30).
