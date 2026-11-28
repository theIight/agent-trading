# Heatmap sổ lệnh lag trên điện thoại: giảm việc vẽ mỗi khung + nén dữ liệu

## Bối cảnh (đo 2026-11-21, Chrome headless giả lập điện thoại 390×844, DPR 3, `vite preview`)
Kịch bản: BTCUSDT 1m, bật heatmap sổ lệnh, kéo (pan) biểu đồ ~1s; so tắt/bật heatmap.

| Kịch bản | Heatmap tắt | Heatmap bật |
|---|---|---|
| CPU chậm 4×, khung mặc định | khung 16,7ms, mượt | p95 33ms (tụt ~30fps), 0 tác vụ dài |
| CPU chậm 6×, **zoom ra** | khung 16,7ms, mượt | **p50 66,7ms, p95 200ms, max 250ms; 136 tác vụ dài ≈ 13s** |

- Dữ liệu tải: `GET /api/orderflow/BTCUSDT/heatmap?tf=1m` = **3,77MB, không nén** (gzip chỉ 0,40MB, nhỏ hơn ~9×). 720 cột × ~468 ô = 337k ô. Heap trình duyệt 24MB → 39MB. Tác vụ dài lúc tải trang: 366ms → 586ms (6×).
- CPU profile lúc kéo ở kịch bản nặng (14,1s bận, đã nhân hệ số throttle). Tên hàm bị minify, đối chiếu mã trong bundle:

| Thời gian | Hàm | Việc |
|---|---|---|
| ~4,3s (31%) | hàm nội bộ lightweight-charts (3 khung, nhiều khả năng là chuyển giá → toạ độ Y) | `series.priceToCoordinate` gọi **2 lần cho mỗi ô** trong `drawBackground` (`BookHeatmapPrimitive.ts`), kể cả ô ngoài màn hình (kiểm tra `y < 0` làm sau khi đã chuyển) |
| ~2,3s | thân `drawBackground` + `fillRect` | vòng lặp theo ô; `fillStyle` đổi mỗi ô |
| 1,4s | `cellQtys` (`bookHeatmapModel.ts`) | gom + sort toàn bộ ô trong vùng nhìn mỗi khi vùng nhìn đổi (mỗi khung khi kéo); gọi **2 lần** (cho `heatScale` và `heatStats`) |
| 1,1s | `heatBands` | tính lại dải nhãn mỗi khi khoá thang đổi |
| 0,4s | `intensityOf` | tìm nhị phân trên 101 mốc cho từng ô |

- Gốc của việc nặng khi zoom ra: 720 cột trên ~390px nghĩa là mỗi cột < 1px nhưng vẫn vẽ cả 720 cột × 468 ô (≈ 337k lần `fillRect` + 674k lần `priceToCoordinate` mỗi khung). `w = Math.max(1, x2 − x1)` làm phần lớn các cột chồng lên nhau.
- `/api/orderflow/.../heatmap` phía server không phải vấn đề của FE (poll `after=` chỉ vài chục ms). Việc nén gzip còn thiếu ở tầng server.

## Requirements / Spec
1. **Không đổi dữ liệu hay giao diện nhìn thấy** ở mức thông thường (cùng thang màu, cùng nhãn). Chỉ giảm công việc mỗi khung vẽ.
2. Mục tiêu (cùng bài đo: CPU 6×, zoom ra, bật heatmap, kéo): p95 khung ≤ 50ms, không còn chuỗi tác vụ dài > 100ms liên tục khi kéo; tải ban đầu của heatmap 1m ≤ 0,6MB trên đường truyền.
3. Các bước, từ ít rủi ro đến nhiều:
   - **A. Nén gzip** cho các response lớn của server (heatmap, liquidations, klines, volume-agg). Không đổi schema.
   - **B. Vẽ**: (1) lọc ô ngoài vùng nhìn bằng so sánh giá (trước khi gọi `priceToCoordinate`); (2) lấy Y bằng ánh xạ tuyến tính (2 điểm mẫu, kiểm tra tuyến tính; thang log/% thì giữ đường chính xác cũ); (3) khi cột rộng < ~1,5px: bỏ bớt cột (vẽ mỗi k-th cột, k theo bề rộng) hoặc gộp k cột lấy max — không vẽ chồng; (4) gom ô theo mức cường độ, đặt `fillStyle` một lần mỗi mức; (5) LUT cường độ thay cho tìm nhị phân.
   - **C. Thang màu / thống kê / dải nhãn khi kéo**: dùng một mảng `Float32Array` đã sort chung cho `heatScale` + `heatStats`; **chỉ tính lại sau khi ngừng kéo** (debounce ~120ms) và dùng thang cũ trong lúc kéo; `heatBands` cũng vậy.
   - **D. (tuỳ chọn, hỏi lại)**: trên màn hình nhỏ chỉ tải 12h thay vì 24h hoặc tự dùng cột 5m khi zoom ra rất xa.
4. Không đổi: contract `packages/shared` (`BookHeatmap`), API, tần suất poll, logic server tính heatmap.

## Technical Design
- `apps/server/src/app.ts` (hoặc plugin): bật nén (ưu tiên `@fastify/compress`; nếu không muốn thêm dependency thì tự nén bằng `node:zlib` cho route nặng). Cần xác nhận `vite preview` proxy chuyển tiếp `Content-Encoding` đúng cho trình duyệt.
- `apps/web/src/overlays/BookHeatmapPrimitive.ts`: viết lại vòng vẽ theo B(1–5); tách phần thuần (chọn cột vẽ, ánh xạ Y, LUT) sang `bookHeatmapModel.ts` để test được.
- `apps/web/src/overlays/bookHeatmapModel.ts`: `cellQtys` trả `Float32Array` đã sort một lần; `heatScale`/`heatStats` nhận mảng đó; thêm hàm chọn cột vẽ `pickDrawCols(xs, minPx)`.
- `Renderer`: giữ thang cũ khi đang kéo; đặt timer tính lại sau debounce rồi `requestUpdate()`.

## Implementation Steps
1. Test trước (`tests/`): `pickDrawCols`, ánh xạ Y tuyến tính ≡ gọi chính xác trong dung sai < 0,5px, `heatScale`/`heatStats` cùng kết quả khi dùng mảng chung, LUT ≡ `intensityOf`.
2. A (nén) + đo kích thước/thời gian.
3. B, rồi C; sau mỗi bước chạy lại bài đo trong mục "Tests/Acceptance".
4. Cập nhật `SPEC.md` (mục heatmap sổ lệnh: nén, vẽ tối ưu khi zoom ra, thang cập nhật sau khi ngừng kéo).
5. Kiểm chứng: `npm run typecheck`, `npm run lint`, `npm test`; chụp ảnh giao diện bằng `scripts/screenshot.ts` (desktop + mobile) so với trước để chắc không đổi hình.

## Tests / Acceptance
- Unit cho các hàm thuần ở trên.
- Bài đo lại (script Playwright, cùng cấu hình): p95 khung ≤ 50ms ở CPU 6× + zoom ra; tải heatmap 1m ≤ 0,6MB; tác vụ dài lúc tải giảm.
- Ảnh chụp trước/sau khớp nhau (cùng thang màu, nhãn).
- Hạn chế đã biết của phép đo: giả lập CPU bằng throttle, chưa chạy trên điện thoại thật.

## Kết quả (2026-11-21)
Đã làm A + B + C (D chưa làm). Phần B đổi nhẹ so với plan: bỏ LUT cường độ (không cần: số ô sau gộp nhóm đã giảm mạnh); thêm bù độ đậm theo số cột có mặt trong nhóm (`heatLayers`) vì bản đầu gộp cột làm nền heatmap nhạt đi rõ khi zoom ra.
- **Sửa lỗi do mình gây ra trong lúc làm:** (1) cộng thừa offset bucket ở nhóm gộp; (2) debounce kiểu "đặt lại" bị giá live làm đói (biểu đồ vẽ lại mỗi ~100ms) → thang kẹt ở vùng nhìn cũ, nhãn sai; đổi sang throttle (hẹn một lần, chạy sau tối đa 150ms).
- Đo A/B với bản cũ (build từ HEAD, chạy song song, cùng thao tác, Chrome giả lập điện thoại 390×844 DPR 3):

| Kịch bản | Bản cũ | Bản mới |
|---|---|---|
| CPU 6×, zoom ra, kéo: khung p50 / p95 / max | 66,5 / 166,6 / 200 ms | **16,7 / 33,4 / 66,7 ms** |
| — tác vụ dài khi kéo | 113 (10,2 s) | 12 (0,7 s) |
| CPU 4×, khung mặc định: p95 | 33,3 ms | 16,7 ms |
| Tải heatmap 1m qua proxy 5173 (gzip) | 3,77 MB | **432 KB** |

- So ảnh bản cũ / bản mới (cùng thời điểm, cùng thao tác): desktop và mobile mặc định gần như trùng (khác trung bình 0,06–0,08, 0% điểm ảnh lệch > 40); zoom 12 bước 0,24 (0%); zoom 20 bước khác trung bình 4,0, 0,9% điểm ảnh lệch > 40, độ sáng thấp hơn ~3,7% (nhãn và các đường tường vẫn khớp). Đây là phần khác biệt nhìn thấy duy nhất, chỉ ở zoom rất xa.
- Chưa giải quyết: tải ban đầu vẫn có ~0,55s tác vụ dài (CPU 6×) do parse 3,7MB JSON + dựng cột — nén gzip chỉ giảm byte trên đường truyền, không giảm chi phí parse. Cải thiện tiếp là bước D (mobile chỉ tải 12h / cột thưa) hoặc rút gọn JSON; chưa làm.
- Hạn chế: giả lập CPU bằng throttle của Chrome, chưa chạy trên điện thoại thật.
- Kiểm chứng: `npm run typecheck`, `npm run lint`, `npm test` (45 file / 441 test) đều pass; test mới `tests/httpCompress.test.ts` (nén gzip) và các test thêm trong `tests/bookHeatmapModel.test.ts`.

## Approval Status
**Đã duyệt (2026-11-21, "ok"):** A + B + C — đã xong. D chưa làm, cần hỏi lại.
