# Công cụ vẽ tay trên chart (lưu localStorage)

## Bối cảnh
`lightweight-charts` v5 không có công cụ vẽ. Người dùng cần tự đánh dấu trading range, trendline, mức giá… như TradingView. Hình vẽ **chỉ dành cho người dùng**: không gửi cho agent, không lưu server, không xuất hiện ở ảnh snapshot Telegram.

## Requirements / Spec

### R1. Công cụ (MVP)
| Công cụ | Điểm neo | Mô tả |
|---|---|---|
| Đường ngang | 1 (giá) | Ngang toàn chart, nhãn giá trên trục giá |
| Trendline | 2 | Đoạn thẳng giữa 2 điểm |
| Ray | 2 | Bắt đầu tại điểm 1, kéo dài vô hạn qua điểm 2 |
| Hộp chữ nhật | 2 (góc đối) | Viền + nền mờ (vẽ trading range Wyckoff) |

Ngoài phạm vi (giai đoạn sau): Fibonacci, kênh song song, text, đo khoảng giá/thời gian, vẽ trên điện thoại.

### R2. Thanh công cụ vẽ
* Cột dọc nhỏ ở mép trái chart (desktop): `↖ Con trỏ` · `— Đường ngang` · `╱ Trendline` · `↗ Ray` · `▭ Hộp` · `🧲 Nam châm` · `👁 Ẩn/hiện hình vẽ` · `🗑 Xoá tất cả (symbol này)` (hỏi xác nhận).
* Chọn công cụ → con trỏ `crosshair`; vẽ xong tự về `Con trỏ`. Bấm lại công cụ đang chọn → về `Con trỏ`.
* Trên thiết bị cảm ứng / màn hình ≤ 768px: **ẩn thanh công cụ**, hình vẽ vẫn hiển thị, không chọn/kéo được (tránh vẽ nhầm khi vuốt chart).
* Không có ở chế độ snapshot.

### R3. Tạo hình
* Đường ngang: click 1 lần.
* Trendline / Ray / Hộp: click điểm 1 → di chuột xem trước → click điểm 2. (Kéo giữ chuột từ điểm 1 tới điểm 2 rồi thả cũng được.)
* `Esc` khi đang vẽ → huỷ. Trong lúc vẽ chart **không pan**; lăn chuột zoom vẫn hoạt động.
* Điểm neo bắt thời gian về **mốc mở nến** của khung đang xem. Nam châm bật → giá bắt vào O/H/L/C gần nhất của nến đó nếu cách ≤ 10 px.
* Có thể vẽ vào vùng tương lai bên phải nến cuối.

### R4. Chọn, sửa, xoá
* Click trúng hình (≤ 5 px tới nét, hoặc bên trong hộp) → chọn: hiện tay nắm ở các điểm neo.
* Kéo tay nắm → dời điểm neo đó; kéo thân → dời cả hình (giữ nguyên hình dạng). Thả → lưu. `Esc` khi đang kéo → về vị trí cũ.
* `Delete` / `Backspace` → xoá hình đang chọn. Click chỗ trống → bỏ chọn.
* Chuột phải trúng hình → menu riêng: chọn màu (6 màu có sẵn), `🗑️ Xoá hình vẽ`. Chỗ trống → menu cũ (copy giá, đặt alert).
* Ưu tiên khi chồng nhau: tay nắm của hình đang chọn > line alert giá > thân hình vẽ.

### R5. Lưu trữ & phạm vi hiển thị
* `localStorage` khoá `wca:drawings:v1` = `{ [SYMBOL]: Drawing[] }`, mỗi symbol tối đa 200 hình. Dữ liệu sai kiểu / phần tử lạ bị bỏ khi đọc (`sanitizeDrawings`); lỗi ghi (đầy, private mode) → toast, không vỡ app.
* Hình gắn theo **symbol, dùng chung mọi khung** (kiểu TradingView): neo lưu bằng thời gian thật (giây UTC) + giá, nên vẽ ở 4h vẫn hiện đúng chỗ ở 15m/1D.
* Trạng thái ẩn/hiện nhớ trong `wca:drawingsVisible`.
* Chỉ lưu trên trình duyệt hiện tại (không đồng bộ giữa máy) — chấp nhận.

### R6. Không đổi
`analysis.ts`, validator, prompt, MCP, server, snapshot agent, alert giá.

## Technical Design

### Mô hình (`apps/web/src/drawing/model.ts`, chỉ web — không phải contract agent ↔ server nên **không** đặt trong `packages/shared`)
```ts
type DrawingKind = 'hline' | 'trend' | 'ray' | 'rect';
interface Anchor { time: number; price: number } // time: giây UTC
interface Drawing {
  id: string;
  kind: DrawingKind;
  points: Anchor[];   // hline: 1, còn lại: 2
  color: string;      // hex
  createdAt: number;
}
```

### Quy đổi thời gian ↔ toạ độ (`drawing/geometry.ts`, thuần, có test)
`timeToCoordinate` trả `null` ngoài vùng có nến → dùng **logical index phân số**:
* `timeToLogical(t, candles, tfSec)`: trong dữ liệu → `i + (t − candles[i].time) / tfSec` (i = nến at-or-before, khớp cả khoảng nghỉ cuối tuần của vàng); sau nến cuối → ngoại suy `last + (t − lastTime) / tfSec`; trước nến đầu → ngoại suy tương tự.
* `logicalToTime(l, …)` ngược lại; snap về mốc nến khi tạo/kéo.
* x = `timeScale().logicalToCoordinate(l)`, y = `series.priceToCoordinate(price)` (đúng cả thang log). Đường vẽ thẳng trong không gian màn hình giữa 2 điểm đã quy đổi (như TradingView).
* `hitTest(drawing, px, py)` → `'handle:0' | 'handle:1' | 'body' | null`: khoảng cách điểm–đoạn / điểm–tia (tia cắt ở mép khung) / viền + trong hộp / đường ngang.
* `magnetPrice(price → y, candle, tol)`, `moveDrawing(d, dt, dp)`.

### Vẽ (`drawing/DrawingsPrimitive.ts`)
Series primitive gắn vào `candleSeries`, `zOrder: 'top'` (trên heatmap/overlay/tường). Vẽ hình, hình xem trước, tay nắm của hình đang chọn; `priceAxisViews` cho nhãn giá của đường ngang và của điểm đang kéo. Nhận `candles` + `tf` từ `ChartController` mỗi lần dữ liệu đổi.

### Store (`store/useDrawingsStore.ts`, zustand)
`drawings` (theo symbol), `tool`, `magnet`, `visible`, `selectedId`; `add / update / remove / clearSymbol / setTool…`; đọc/ghi localStorage bọc try/catch.

### Tương tác (`components/DrawingInteraction.tsx`)
Theo mẫu `ChartAlertInteraction`: nghe `mousedown/mousemove` ở **capture phase** trên container; khi đang vẽ / trúng hình thì `stopPropagation + preventDefault` để lightweight-charts không pan; theo dõi `mousemove/mouseup/keydown/blur` trên window khi kéo. Trước khi nhận click vào thân hình, kiểm `controller.alertAt` để nhường line alert (R4). Phím `Delete/Backspace/Esc` chỉ khi focus không ở ô nhập.

### Tích hợp
* `ChartController`: `attachDrawings()`, `drawingAt(x, y)`, quy đổi toạ độ dùng chung.
* `ChartView`: render `DrawingToolbar` + `DrawingInteraction` khi `!snapshot`; đổi symbol → bỏ chọn, huỷ vẽ dở.
* `ChartContextMenu`: thêm nhánh menu hình vẽ.
* CSS: thanh công cụ dọc, trạng thái nút.

## Implementation Steps
1. `drawing/model.ts` + `geometry.ts` + `sanitizeDrawings` + test (`tests/drawingGeometry.test.ts`, `tests/drawingStore.test.ts`).
2. `useDrawingsStore` (localStorage).
3. `DrawingsPrimitive` + gắn vào `ChartController`.
4. `DrawingToolbar`, `DrawingInteraction`, nhánh menu chuột phải, CSS.
5. `SPEC.md` mục 9: thêm dòng "Hình vẽ tay".
6. Kiểm chứng.

## Tests / Acceptance
* Unit: `timeToLogical`/`logicalToTime` (trong dữ liệu, khoảng nghỉ, tương lai, quá khứ, khung khác); snap mốc nến; hitTest từng loại (trúng nét, ngoài ngưỡng, tay nắm ưu tiên hơn thân, trong hộp); tia cắt mép; nam châm; `moveDrawing`; `sanitizeDrawings` (JSON hỏng, kind lạ, thiếu điểm, số không hữu hạn, > 200 hình).
* `npm run typecheck`, `npm run lint`, `npm test`.
* Thủ công + ảnh chụp `scripts/screenshot.ts`: vẽ đủ 4 loại; đổi khung 4h → 1h → 1D hình đúng vị trí; vẽ sang tương lai; kéo tay nắm/thân; xoá bằng Delete và chuột phải; Esc huỷ; chart không pan khi vẽ; kéo alert vẫn hoạt động; reload còn hình; đổi symbol chỉ hiện hình của symbol đó; thang log; trang snapshot không có hình.

## Giai đoạn 2: Brush, Long position, Short position, Price range

Giai đoạn 1 (4 công cụ trên) đã code xong, chưa commit. Giai đoạn 2 mở rộng trên cùng nền: cùng store, localStorage, primitive, tương tác. Desktop vẫn sửa được; điện thoại chỉ xem.

### R7. Brush (vẽ tự do)
* Giữ chuột trái và kéo → nét vẽ theo chuột; thả → lưu. Click không kéo → không tạo gì.
* Điểm **không** bắt về mốc nến (giữ thời gian phân số để nét mượt), nam châm không áp dụng.
* Lúc thả, đơn giản hoá nét (Ramer–Douglas–Peucker, sai số 1,5 px trên màn hình) và giới hạn **≤ 300 điểm** mỗi nét, để localStorage không đầy.
* Chọn: trúng khi cách nét ≤ 5 px. Không có tay nắm; chỉ kéo cả nét, đổi màu và xoá.

### R8. Long position / Short position (kiểu TradingView)
* 1 click → đặt **entry** tại con trỏ. Mặc định: rộng 20 nến; khoảng SL = 8% chiều cao khung giá đang nhìn (quy ra giá); TP = 2R. Long: TP trên, SL dưới; Short ngược lại.
* Vẽ: vùng xanh entry→TP và vùng đỏ entry→SL, từ thời điểm entry tới mép phải; đường entry xám.
* Nhãn:
  * Mép TP: `Mục tiêu <giá> (+x.xx%)`.
  * Mép SL: `Dừng lỗ <giá> (−x.xx%)`.
  * Giữa, trên đường entry: `Long R:R 2.00` hoặc `Short R:R 2.00`.
  * R:R tính tại client từ 3 mức giá. Đây là hình vẽ của người dùng, không liên quan R:R của agent.
* Tay nắm và cách kéo:
  * Entry (góc trái): dời thời điểm bắt đầu + giá entry.
  * Mép TP / mép SL: đổi giá.
  * Mép phải: đổi độ rộng.
  * Thân: dời cả hình.
  * Kéo không thể làm sai thứ tự giá: Long luôn giữ TP > entry > SL, Short ngược lại (kẹp cách entry tối thiểu 1 tick). Mép phải luôn sau điểm bắt đầu ≥ 1 nến.
* Không có số lượng / vốn / rủi ro tiền (để sau nếu cần).

### R9. Price range (đo khoảng giá)
* 2 điểm như trendline (click-click hoặc giữ kéo). Thời gian bắt về mốc nến; nam châm áp dụng.
* Vẽ 2 đường ngang tại 2 mức giá trong khoảng x của 2 điểm, nền mờ giữa chúng, mũi tên dọc ở giữa chỉ từ điểm 1 sang điểm 2.
* Nhãn cạnh mũi tên: `+1,234.5 (+2.10%)` (Δ = giá 2 − giá 1, % so với giá 1). Xanh khi tăng, đỏ khi giảm, bất kể màu đã chọn cho hình.
* Tay nắm ở 2 điểm, kéo thân dời cả hình, giống trendline.

### Thanh công cụ
Thêm 4 nút theo thứ tự: Con trỏ · Đường ngang · Trendline · Ray · Hộp · **Brush** · **Long** · **Short** · **Price range** · │ · Nam châm · Ẩn/hiện · Xoá tất cả.

### Technical Design (bổ sung)
* `model.ts`:
  * `DrawingKind` thêm `'brush' | 'long' | 'short' | 'priceRange'`.
  * Số điểm: brush 2–300; long/short đúng 3 điểm `[entry{time: bắt đầu}, tp{time: mép phải}, sl{time: mép phải}]`; priceRange 2.
  * `sanitizeDrawings` kiểm: số điểm, thứ tự giá của long/short, mép phải > bắt đầu.
* `geometry.ts` (thuần, có test):
  * `simplifyPath` (RDP), `distToPolyline`.
  * `positionStats(kind, entry, tp, sl)` trả về % lên/xuống và R:R.
  * `clampPosition` giữ thứ tự giá và tối thiểu 1 tick.
  * `defaultPosition`.
  * `hitBody` / `hitHandle` cho 4 loại mới. Long/short có 4 tay nắm: entry, mép TP, mép SL, mép phải.
* `ChartController`: `pointToAnchor` thêm tuỳ chọn không bắt về mốc nến (cho brush); hàm quy giá ↔ px cho mặc định SL.
* `DrawingsPrimitive`: hàm vẽ cho 4 loại mới + nhãn (cỡ chữ theo `overlayFontPx` trong ⚙).
* `DrawingInteraction`:
  * Chế độ brush: giữ–kéo–thả.
  * Long/short: 1 click tạo.
  * Kéo tay nắm long/short qua `clampPosition`.
* `ChartContextMenu`: thêm tên của 4 loại mới.
* `SPEC.md` mục 9: cập nhật dòng "Hình vẽ tay".

### Tests / Acceptance (bổ sung)
* Unit: `simplifyPath` (đường thẳng còn 2 điểm, giữ góc gấp, cắt ≤ 300); `distToPolyline`; `positionStats` (Long/Short, %, R:R); `clampPosition` (kéo TP qua entry, kéo SL qua entry, mép phải trước bắt đầu); `defaultPosition`; hitHandle long/short; `sanitizeDrawings` cho 4 loại mới (sai thứ tự giá, brush > 300 điểm hoặc < 2 điểm).
* `npm run typecheck`, `npm run lint`, `npm test`.
* Playwright trên dev server riêng: vẽ đủ 4 loại mới, kéo tay nắm TP/SL/mép phải của Long, kéo thân brush, đổi khung vẫn đúng chỗ, reload còn hình; chụp ảnh.

## Giai đoạn 3: Hoàn tác / làm lại, copy / paste, khoá hình vẽ

Chỉ desktop (điện thoại vẫn chỉ xem). Không đổi contract agent ↔ server.

### R10. Hoàn tác / làm lại
* `Ctrl+Z` (macOS `⌘Z`) → hoàn tác; `Ctrl+Shift+Z` / `Ctrl+Y` (`⌘⇧Z`) → làm lại.
* Thao tác được ghi lịch sử: tạo hình, kéo thả (tay nắm / thân), đổi màu, xoá (phím hoặc chuột phải), **xoá tất cả**, paste, khoá / mở khoá.
* Lịch sử **theo symbol**, giữ trong bộ nhớ (mất khi reload), tối đa **100 bước** mỗi symbol. Thao tác mới sau khi hoàn tác → xoá nhánh làm lại.
* Hoàn tác/làm lại cũng lưu localStorage như thao tác thường. Bỏ chọn nếu hình đang chọn không còn.
* Bỏ qua khi: đang vẽ dở / đang kéo, focus ở ô nhập, trang snapshot, màn hình cảm ứng.
* Không ảnh hưởng alert giá (alert có luồng riêng).

### R11. Copy / paste
* `Ctrl+C` (`⌘C`) khi đang chọn hình → copy vào clipboard **nội bộ của tab** (không ghi clipboard hệ điều hành để không đè giá đã copy bằng chuột phải). Toast `Đã copy hình vẽ`.
* `Ctrl+V` (`⌘V`) → dán bản sao: id mới, **không khoá**, dời xuống-phải **20 px** so với bản gốc (quy ra thời gian/giá theo chart đang xem). Dán nhiều lần liên tiếp → mỗi bản dời thêm 20 px. Bản vừa dán được chọn.
* Dán được sang symbol khác (giữ nguyên giá, như TradingView). Nếu toàn bộ hình nằm ngoài khung giá đang nhìn → dời theo chiều dọc vào giữa màn hình.
* Không có gì trong clipboard → bỏ qua. Không chặn copy/paste trong ô nhập.
* Có thêm mục `📋 Copy` ở menu chuột phải hình vẽ.

### R12. Khoá hình vẽ
* **Khoá từng hình**: menu chuột phải → `🔒 Khoá` / `🔓 Mở khoá`.
  * Hình khoá vẫn click chọn được (để mở menu, copy) nhưng **không hiện tay nắm, không kéo được** tay nắm hay thân; chart pan bình thường khi kéo trên hình khoá.
  * Phím `Delete/Backspace` **không xoá** hình khoá (toast `Hình đang khoá`); xoá qua menu chuột phải vẫn được. Đổi màu vẫn được.
  * Khi chọn hình khoá, vẽ biểu tượng 🔒 nhỏ cạnh điểm neo đầu.
* **Khoá tất cả** (nút `🔒` trên thanh công cụ, như "Lock all drawings" của TradingView): bật → mọi hình của mọi symbol không kéo được (hiệu lực như từng hình khoá, nhưng không đổi cờ của từng hình). Vẫn vẽ hình mới được. Nhớ trong `wca:drawingsLocked`.
* `Xoá tất cả` vẫn xoá cả hình khoá (đã có hỏi xác nhận; câu hỏi ghi rõ số hình khoá nếu có). Có thể hoàn tác.

### Technical Design (bổ sung)
* `model.ts`: `Drawing.locked?: boolean`; `sanitizeDrawing` giữ `locked` khi là `true`. `wca:drawings:v1` tương thích ngược (thiếu trường = không khoá).
* `drawing/history.ts` (thuần, có test): `pushHistory(h, before)`, `undo(h, current)`, `redo(h, current)` trên stack snapshot `Drawing[]` (≤ 200 hình × 100 bước, đủ nhẹ); giới hạn độ sâu.
* `drawing/geometry.ts`: `offsetDrawing(d, dxPx, dyPx, toAnchor)` dùng cho paste (thuần qua hàm quy đổi truyền vào).
* `useDrawingsStore`:
  * `commit` nhận cờ `record` → đẩy snapshot trước vào `history[symbol]`; `undo(symbol)`, `redo(symbol)`, `canUndo/canRedo`.
  * Kéo thả: chỉ ghi 1 bước lúc thả (giữ snapshot lúc bắt đầu kéo), không ghi từng mousemove.
  * `clipboard: Drawing | null`, `pasteCount`; `copy()`, `paste(symbol, offsetFn)`.
  * `toggleLock(symbol, id)`, `lockAll` + `toggleLockAll()`.
* `DrawingInteraction`: phím tắt Ctrl/⌘ + Z/Y/C/V; `isLocked(d) = d.locked || lockAll` → không trả tay nắm, không bắt drag thân (cho lightweight-charts pan), chặn Delete.
* `DrawingsPrimitive`: không vẽ tay nắm cho hình khoá, vẽ 🔒.
* `DrawingToolbar`: nút `🔒 Khoá tất cả`; nút `↶` / `↷` (hoàn tác / làm lại, mờ khi không có bước) để dùng bằng chuột.
* `ChartContextMenu`: thêm `📋 Copy`, `🔒 Khoá / 🔓 Mở khoá`.
* `SPEC.md` mục 9: cập nhật dòng "Hình vẽ tay".

### Tests / Acceptance (bổ sung)
* Unit: history (push/undo/redo, xoá nhánh redo khi có bước mới, giới hạn 100, undo khi rỗng); `offsetDrawing` cho 1 điểm / 2 điểm / long-short / brush; `sanitizeDrawings` giữ `locked`, bỏ giá trị lạ; store: kéo thả chỉ ghi 1 bước, lịch sử tách theo symbol, Delete không xoá hình khoá.
* `npm run typecheck`, `npm run lint`, `npm test`.
* Playwright: vẽ → Ctrl+Z mất → Ctrl+Shift+Z hiện lại; kéo rồi Ctrl+Z về chỗ cũ; Ctrl+C/Ctrl+V tạo bản dời 20 px; khoá → kéo không dời (chart pan), Delete không xoá; Khoá tất cả; reload giữ cờ khoá; chụp ảnh.

## Approval Status
* Giai đoạn 1: **Đã duyệt** (2026-11-30), đã code.
* Giai đoạn 2: **Đã duyệt** (2026-11-30).
* Giai đoạn 3: **Đã duyệt** (2026-12-03).
