# Entry tinh chỉnh theo nến đảo chiều + chốt 70/30 (runner)

Độc lập với [tp-effectiveness-metrics.md](tp-effectiveness-metrics.md) (MFE/MAE, mô hình thoát khác để plan đó). Bản này chỉ làm A70 @2R ở chế độ shadow.

## Bối cảnh & kết quả backtest

Backtest trên 53 lệnh thật (`setup_history`, 18/11 → 10/12/2026), nến 1m Binance đã đóng, phí 0.02%/vị thế (mở + đóng), R tính theo **SL mới**. Script: `scratchpad/a70.mjs` (sẽ đưa vào repo ở bước 6).

Quy tắc đã chọn (A70, mục tiêu 2R — người dùng chọn 11/12/2026):

1. Giá chạm vùng entry của setup → canh nến **1m đầu tiên đóng cửa theo hướng lệnh** (LONG: nến xanh, SHORT: nến đỏ) có râu chạm vùng entry.
2. Vào ở giá đóng của nến đó. SL = đáy (LONG) / đỉnh (SHORT) nến đó ± 0.02%.
3. Tính lại R theo SL mới. Chốt **70% tại 2R**, dời SL về entry, **30% chạy tới TP cuối** agent đặt (nếu TP cuối < 2R thì chốt 100% tại 2R). Hết 72h đóng theo giá.

| Cách | Lệnh | R/lệnh | Tổng | Win | Max DD | H1 → H2 | Bỏ top 3 | P(Exp>0) |
|---|---|---|---|---|---|---|---|---|
| Hiện tại (SL gốc, TP1) | 53 | −0.07 | −3.8 | 45% | 11.2 | +0.08 → −0.21 | −0.17 | 31% |
| 100% @2R (SL mới) | 48 | +0.28 | +13.5 | 46% | 4.9 | +0.39 → +0.17 | +0.17 | 90% |
| A70 @2.5R (phương án ban đầu): 70% @2.5R, 30% → TP cuối, BE | 48 | **+0.65** | **+31.0** | 38% | 6.8 | +1.32 → −0.02 | −0.12 | 88% |
| **A70 @2R (đã chọn): 70% @2R, 30% → TP cuối, BE** | 48 | +0.71 | +34.3 | 46% | 5.5 | +1.37 → +0.06 | −0.03 | 92% |

* Phân phối R (A70 @2.5R): 30 lệnh −1R, 14 lệnh +1–2R, 4 lệnh lớn (ZEC +23.3R, BTC +8.2R, BTC +5.0R, SUI +4.1R). Chuỗi thua dài nhất 4. Bản @2R: win 46%, lớn nhất ZEC +23R.
* @2R: BTC 0.42R/lệnh, altcoin 1.09R/lệnh (@2.5R: 0.18 / 1.24).
* Trượt giá SL 0.03% / 0.05% (@2.5R) → 0.58 / 0.53R/lệnh; cần chạy lại cho @2R ở bước 6.
* Rủi ro đã chấp nhận: kỳ vọng dương dựa vào vài lệnh chạy xa (kiểu "vé số"); nửa sau giai đoạn ≈ 0; SL rất hẹp (trung vị 0.31%) → khối lượng ~7× nếu giữ rủi ro cố định. Vì vậy chạy **song song (shadow)** trước, không thay setup gốc.

## Requirements / Spec

### R1. Theo dõi entry tinh chỉnh (shadow)

* Mỗi `PriceAlert` chuyển `TRIGGERED` → mở phiên canh tinh chỉnh. Phiên **không** ảnh hưởng alert gốc, TP/SL gốc, thông báo hiện có.
* Mỗi nến 1m đã đóng (đường kiểm định kỳ hiện có, `closedOnly`): nếu nến thoả điều kiện R1.1 → tạo lệnh tinh chỉnh.
  * R1.1 LONG: `close > open` và `low ≤ entryHigh`. SHORT: `close < open` và `high ≥ entryLow`.
  * Huỷ phiên (không vào) khi: chạm SL gốc; chạm TP1 gốc trước khi có tín hiệu (lỡ); quá `REFINED_MAX_WAIT_H` (mặc định 6h) hoặc `validUntil`; R:R tới TP1 gốc theo SL mới < 1; khoảng cách SL < `REFINED_MIN_SL_PCT` (mặc định 0 = tắt).
* Lệnh tinh chỉnh: `entry = close`, `sl = low·(1 − buf)` / `high·(1 + buf)`, `buf = REFINED_SL_BUFFER_PCT` (0.02%). Server tự tính `risk`, R:R mới của từng TP gốc, `target1 = entry ± REFINED_TARGET_R·risk` (2), `runnerTarget = TP cuối gốc` (nếu không xa hơn target1 thì chốt 100% tại target1).
* Quản lý: chạm target1 → chốt `REFINED_TARGET_WEIGHT` (0.7), SL → entry. Runner chạm TP cuối → đóng. Chạm SL → đóng phần còn lại. Quá 72h → đóng theo giá đóng nến cuối. Nến chạm cả SL và mục tiêu → SL trước.
* Khối lượng gợi ý (chỉ hiển thị): `REFINED_RISK_USD / |entry − sl|` khi có cấu hình.

### R2. Ghi nhận & thống kê

* Lưu vào bảng riêng `refined_trades` (1 dòng / alert gốc), **không** đụng `setup_history` → thống kê setup gốc giữ nguyên. Gồm trạng thái phiên (`WATCHING` → `OPEN` → `RUNNER` → `CLOSED`, hoặc `SKIPPED`), entry/SL/target tinh chỉnh, R gộp (đã trừ phí `SETUP_FEE_PCT` = 0.02%/vị thế), PnL%, lý do thoát (`SL` | `BE` | `TARGET_FULL` | `RUNNER_TP` | `TIMEOUT`).
* Lý do huỷ phiên (`skipped_reason`: `SL_FIRST` | `MISSED_TP1` | `TIMEOUT` | `LOW_RR` | `MIN_SL`; `LOW_RR`/`MIN_SL` = hết giờ mà tín hiệu cuối bị loại vì lý do đó).
* API `/api/setups/refined` (danh sách + tóm tắt: số lệnh, đã đóng, win, tổng R, R/lệnh, PF, max DD, số phiên bị huỷ theo lý do). Modal "📊 Hiệu quả setup" thêm tab "Entry tinh chỉnh (shadow)".

### R3. Thông báo

* `REFINED_NOTIFY` (mặc định bật): Telegram (trả lời vào tin phân tích như alert gốc) + sự kiện SSE `refined` khi có tín hiệu vào tinh chỉnh:
  `🎯 <SYMBOL> vào tinh chỉnh <LONG/SHORT> @<entry> · SL <sl> (<risk%>) · 70% @<target1> (2R) · 30% → <TP cuối> (<R>R)[ · KL gợi ý <qty>]`
  và khi chạm target1 / SL / runner, ghi rõ `[shadow]`.

### R4. Backtest tái chạy

* `scripts/backtest-exits.ts`: đọc `setup_history` + `price_alerts`, tải nến 1m (phân trang `endTime`), chạy lại bảng trên với tham số dòng lệnh. Dùng để kiểm tra lại khi đủ dữ liệu mới. Không ghi DB.

### Ngoài phạm vi

Tự đặt lệnh lên sàn; vẽ entry/SL tinh chỉnh lên chart (làm sau nếu cần); thay đổi prompt/agent.

## Technical Design

* **Contract** (`packages/shared/src/alerts.ts`): `RefinedTrade`, `RefinedTradeStatus`, `RefinedSkipReason`, `RefinedExitReason`, `RefinedPerformanceSummary`; `ProgressEvent` thêm `{ kind: 'refined', trade, event }`.
* **DB**: bảng `refined_trades (alert_id PK, …, status, checked_until, …)` — vừa là phiên canh vừa là lệnh, sống qua restart (tiếp tục từ `checked_until`).
* **Pure logic** `apps/server/src/alerts/refinedEntry.ts`: `startRefined(alert)`, `advanceRefined(trade, alert, candles, opts, nowSec) → { trade, events }` (máy trạng thái theo nến 1m đã đóng; dùng chung cho live và backtest), `summarizeRefined(trades)`.
* **Tích hợp** `alertWatcher`: alert `TRIGGERED` → tạo phiên; mỗi vòng `check()` gom thêm symbol có phiên đang mở, chạy `advanceRefined`, lưu, phát SSE, gửi Telegram. Đường giá nhanh không dùng cho tinh chỉnh.
* **Config** (`config.ts`): `REFINED_ENTRY` (mặc định 1), `REFINED_MAX_WAIT_H=6`, `REFINED_SL_BUFFER_PCT=0.02`, `REFINED_MIN_SL_PCT=0`, `REFINED_MIN_RR=1`, `REFINED_TARGET_R=2`, `REFINED_TARGET_WEIGHT=0.7`, `REFINED_RUN_WINDOW_H=72`, `REFINED_RISK_USD` (tuỳ chọn), `REFINED_NOTIFY=1`, `SETUP_FEE_PCT=0.02`.

## Implementation Steps

1. Contract + bảng `refined_trades`.
2. `refinedEntry.ts` + `tests/refinedEntry.test.ts`.
3. `refinedTradeRepo` + tích hợp `alertWatcher` + thông báo Telegram/SSE.
4. API `/api/setups/refined` + tab UI; chụp ảnh `scripts/screenshot.ts`.
5. `SPEC.md`.
6. `scripts/backtest-exits.ts`; chạy lại trên dữ liệu hiện có, đối chiếu khớp bảng ở trên (±0.01R).
7. `npm run typecheck`, `npm run lint`, `npm test`; restart `wca-server`, build + restart `wca-web`, kiểm `pm2 logs`.

## Tests / Acceptance

* `detectSignal`: LONG/SHORT; nến cùng màu nhưng không chạm vùng → bỏ qua; chạm SL gốc trước → `SL_FIRST`; chạm TP1 trước → `MISSED_TP1`; quá 6h → `TIMEOUT`; R:R TP1 < 1 → `LOW_RR` và tiếp tục chờ nến sau.
* `buildRefinedTrade`: SL có buffer đúng chiều; target1 = entry ± 2·risk; TP cuối < target1 → 1 mục tiêu 100%.
* `stepRefinedTrade`: chạm target1 → R = 0.7·2, SL về entry từ nến sau; runner về entry → tổng 1.4R; runner chạm TP cuối; nến chạm cả SL và target → SL; hết 72h đóng theo giá; trừ phí theo R.
* Hồi quy: alert gốc, thông báo gốc, `setup_history` không đổi khi bật/tắt `REFINED_ENTRY`.
* Restart server giữa phiên canh / lệnh đang mở → tiếp tục đúng, không báo trùng.
* Backtest script tái tạo A70 @2R trên 53 lệnh: Exp 0.71R ± 0.01 (48 lệnh vào).

## Quyết định

* Mục tiêu phần 70%: **2R** (`REFINED_TARGET_R=2`), theo backtest: 0.71R/lệnh, win 46%, nửa sau +0.06, BTC 0.42R/lệnh.

## Sửa đổi v2 — chốt 70/15/15 (2R · 5R · TP cuối)

Người dùng chọn 17/12/2026. Thay phần "30% chạy tới TP cuối" ở R1 bằng 2 nấc; các phần khác giữ nguyên.

### Lý do (backtest 62 setup, 57 lệnh vào, 18/11 → 16/12/2026, đã trừ phí 0.02%, chưa tính trượt giá)

| Cách | BTC (36 lệnh): R/lệnh · tổng · bỏ top 3 | Mọi coin (57 lệnh): R/lệnh · tổng · bỏ top 3 |
|---|---|---|
| 70% @2R, 30% TP cuối (v1) | +0.45 · +16.2 · −0.02 | +0.69 · +39.1 · +0.07 |
| **70% @2R, 15% @5R, 15% TP cuối (v2)** | +0.44 · +15.8 · +0.10 | +0.51 · +28.9 · +0.13 |

* Runner ở v1 chỉ chạm TP cuối 3/18 lần (BTC); mốc 5R chạm 8/18. TP gần cuối không dễ hơn: trung vị ~14R, cũng 3/18.
* Đánh đổi: kỳ vọng thấp hơn một chút để bớt phụ thuộc vài lệnh lớn. Altcoin giảm +1.09 → +0.63R/lệnh, gần như do một lệnh ZEC (+23R). Mẫu nhỏ, chênh 4R/5R là nhiễu.

### Spec

* Áp dụng **mọi symbol** (một bộ tham số chung).
* Chạm 2R → chốt 70%, SL về entry từ nến sau (như v1). Chạm 5R → chốt 15%, SL giữ ở entry. Chạm TP cuối → đóng 15% còn lại. Về entry / hết 72h → đóng phần còn lại.
* TP cuối ≤ 5R → bỏ nấc giữa, 30% ở TP cuối. TP cuối ≤ 2R → chốt 100% tại 2R (như v1).
* Một nến chạm nhiều nấc → chốt lần lượt trong nến đó; SL vẫn xét trước.
* Lệnh đã đóng giữ kết quả v1, không tính lại. Lệnh đang mở khi nâng cấp chạy tiếp theo mục tiêu đã lưu (không có nấc giữa). Tóm tắt gộp cả lệnh v1 và v2.

### Technical design

* **Contract** `RefinedTrade` thêm (tuỳ chọn): `midTarget`, `midR`, `midWeight` (tỉ trọng trên toàn lệnh), `midAt`. Không đổi trạng thái: vẫn `RUNNER` sau 2R, `midAt` cho biết đã chốt nấc giữa. Bảng DB không đổi (cột `data` JSON).
* **Config**: `REFINED_MID_R=5`, `REFINED_MID_WEIGHT=0.15` (0 = tắt, quay về v1; giới hạn ≤ 1 − `REFINED_TARGET_WEIGHT`).
* **`refinedEntry.ts`**: `RefinedOptions` thêm `midR`, `midWeight`; `enter` đặt nấc giữa; `advanceRefined` chốt nấc giữa và tính phần còn lại theo `midAt`; sự kiện mới `target2`.
* **SSE/Telegram**: `ProgressEvent` nhận `target2`. Tin vào lệnh ghi đủ 3 nấc; thêm tin `✅ [shadow] … chạm 5R · chốt 15%`.
* **UI** tab "Entry tinh chỉnh": hiện 3 nấc, nhãn "Đã chốt 85%" sau `midAt`, sửa dòng mô tả.
* **Backtest** `scripts/backtest-exits.ts`: thêm `--mid-r`, `--mid-weight`.

### Implementation steps

1. Contract + config + `.env.example`.
2. `refinedEntry.ts` + test.
3. Nối `app.ts`, SSE, UI; chụp ảnh `scripts/screenshot.ts`.
4. Script backtest; `SPEC.md`.
5. `npm run typecheck`, `npm run lint`, `npm test`; restart `wca-server`, build + restart `wca-web`, xem log.

### Tests / acceptance

* Chạm 2R → 5R → về entry = 0.7·2 + 0.15·5 = 2.15R − phí; chạm đủ 3 nấc; một nến chạm cả 3 nấc; hết 72h sau khi chốt 5R.
* TP cuối ≤ 5R → không có nấc giữa; TP cuối ≤ 2R → 100% tại 2R.
* `midWeight=0` → kết quả giống hệt v1; lệnh v1 đang mở chạy tiếp đúng; restart giữa chừng không báo trùng.
* Backtest tái tạo: BTC +0.44R/lệnh, mọi coin +0.51R/lệnh (±0.01) trên cùng 62 setup.

## Approval Status

✅ Duyệt 14/12/2026 ("làm phương án: bóp SL theo nến 1m, 70% ở 2R + 30% tới TP cuối"). Ngoài phạm vi bản này: MFE/MAE, toast web.

✅ **v2 (70/15/15, mọi symbol)**: duyệt 17/12/2026 ("Ok").
