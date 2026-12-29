# Bộ chỉ số hiệu quả chốt lời (TP effectiveness)

## Bối cảnh

Hiện `setup_history` + `getSummary` chỉ cho win rate / tổng R / avg R, và cách tính lạc quan:

* `realized_rr` = R của TP cao nhất đã chạm (coi như thoát 100% ở đó, không chia khối lượng).
* `TP_PARTIAL` (chạm TP rồi về SL) vẫn giữ R dương của TP, không trừ phần lỗ, và tính là thắng.
* TP và SL cùng nến 1m → TP luôn được tính trước.
* `pnl_pct` để trống khi `TP_FULL`, âm khi `TP_PARTIAL` dù R dương.

Dữ liệu thật (`data/app.db`, 11/12/2026): 50 lệnh đóng: 29 `SL_HIT` (−29R), 9 `TP_FULL` (+24.53R), 12 `TP_PARTIAL` (+15.54R). Nhóm `TP_PARTIAL` chiếm phần lớn lợi nhuận báo cáo nhưng có thể âm nếu tính đúng → số hiện tại chưa trả lời được câu hỏi "chốt ở đâu là tối ưu".

Mục tiêu: một bộ chỉ số trả lời được (1) setup có kỳ vọng dương không, (2) TP nào đáng giữ, (3) nên chốt/dời SL thế nào, (4) đang bỏ lỡ bao nhiêu lợi nhuận.

## Requirements / Spec

### R1. Theo dõi hành trình giá trong lệnh (MFE / MAE)

Ghi thêm cho mỗi lệnh (cập nhật mỗi lần kiểm nến 1m đã đóng, cả đường nhanh):

| Trường | Ý nghĩa |
|---|---|
| `mfeR`, `mfeAt` | Lợi nhuận tối đa đạt được (theo R) trước khi thoát, và thời điểm |
| `maeR`, `maeAt` | Mức âm sâu nhất (R, ≤ 0) trước khi thoát |
| `runR` | MFE **tiềm năng**: tiếp tục theo dõi sau khi chạm TP cuối, tới khi chạm SL gốc hoặc hết cửa sổ `SETUP_RUN_WINDOW_H` (mặc định 72h). Đo được "đáng lẽ đi xa đến đâu" |
| `runEndReason` | `SL` \| `WINDOW` \| `OPEN` |
| `ambiguous` | Có nến 1m chạm cả TP và SL → kết quả không chắc chắn |

### R2. Mô hình thoát lệnh (tính R thực tế thay cho "max TP")

R của mỗi lệnh được tính đồng thời theo nhiều mô hình để so sánh:

| Mã | Mô tả |
|---|---|
| `ALL_TP1` | Thoát 100% ở TP1 |
| `ALL_LAST` | Thoát 100% ở TP cuối (không chốt từng phần) |
| `SPLIT` | Chia đều khối lượng cho các TP, SL giữ nguyên |
| `SPLIT_BE` | Chia đều, sau TP1 dời SL về entry (hoà vốn) |
| `SPLIT_TRAIL` | Chia đều, sau TP(n) dời SL về TP(n−1) (TP1 → entry) |
| `TP1_RUNNER` | **Mặc định.** Chốt 70% ở TP1, 30% chạy tới TP cuối, sau TP1 dời SL về entry (tỷ trọng cấu hình được) |

* R của lệnh = Σ (tỷ trọng phần × R tại điểm thoát của phần đó).
* Nến chạm cả TP và SL: **tính SL trước** (bảo thủ), gắn `ambiguous`.
* `realized_rr` (cột cũ) = R theo mô hình mặc định `SETUP_PERF_MODEL` (mặc định `TP1_RUNNER`, xem mục Backtest). Các mô hình khác lưu trong `rr_models` (JSON).
* Win/Loss phân loại theo R của mô hình mặc định: thắng nếu R > 0, thua nếu R < 0, hoà nếu = 0. `status` giữ nguyên ý nghĩa sự kiện (`TP_FULL`/`TP_PARTIAL`/`SL_HIT`) và **không** còn quyết định thắng/thua.
* `pnl_pct` tính theo cùng mô hình mặc định cho mọi trạng thái.

### R3. Chỉ số tổng hợp (`GET /api/setups/performance`)

**A. Hiệu quả tổng (theo mô hình mặc định, chọn được `model=`)**

* Expectancy (R trung bình / lệnh), tổng R
* Win rate, Profit factor (Σ R thắng / |Σ R thua|), Payoff (avg win / avg loss)
* Max drawdown (R) trên đường cộng dồn theo thời gian thoát, chuỗi thua dài nhất
* Thời gian giữ lệnh trung vị, thời gian tới TP1 trung vị

**B. Bậc thang TP (TP ladder)**: mỗi TP k:

* Tỷ lệ chạm `P(TPk)` trên số lệnh đã vào, và tỷ lệ có điều kiện `P(TPk | TPk−1)`
* R kế hoạch trung bình của TPk
* Expectancy nếu thoát 100% tại TPk = `P(TPk)·R̄k − P(SL trước TPk)·1` (lệnh còn mở/hết cửa sổ loại khỏi mẫu)
* Đánh dấu TP có expectancy cao nhất → "TP tối ưu"

**C. So sánh mô hình thoát**: bảng 6 mô hình ở R2 với Expectancy, Win rate, PF, Max DD.

**D. Phân tích MFE (chốt sớm / chốt muộn)**

* MFE trung vị, % lệnh đạt ≥ 1R / 2R / 3R trước SL
* Giveback = MFE − R thực tế (trung bình); TP efficiency = Σ R thực tế / Σ MFE (lệnh thắng)
* % lệnh `SL_HIT` từng đạt ≥ 1R (gợi ý dời hoà vốn)
* MAE trung vị của lệnh thắng (gợi ý SL có rộng thừa không)

**E. Đường cong mục tiêu R cố định**: với k ∈ {0.5, 1, 1.5, …, 5}: thắng nếu `runR ≥ k` trước SL, thua −1 nếu chạm SL, hết cửa sổ thì lấy R lúc đóng cửa sổ → expectancy(k). Cho biết mức chốt R cố định tối ưu so với TP agent đặt.

**F. Lọc / chia nhóm**: tham số `symbol`, `direction`, `tf`, `scope` (`manual` | `auto:<lane>`), `setupIndex`, `days`. Trả thêm bảng breakdown theo `groupBy` (một trong các khoá trên) với Expectancy, PF, số lệnh.

Mẫu < 10 lệnh trả cờ `lowSample: true` để UI làm mờ.

### R4. UI: modal "📊 Hiệu quả setup"

* Thanh lọc: khoảng ngày, symbol, hướng, scope, mô hình thoát.
* Hàng KPI: Expectancy, Win rate, PF, Max DD, số lệnh.
* Bảng TP ladder (đánh dấu TP tối ưu), bảng so sánh mô hình.
* Biểu đồ: đường R cộng dồn; đường cong expectancy theo mục tiêu R (E); histogram MFE.
* Bảng lịch sử thêm cột MFE, MAE, R theo mô hình, cờ ⚠ ambiguous.

### R5. Backfill

Script `scripts/backfill-setup-metrics.ts`: với lệnh trong `setup_history`, lấy nến 1m đã đóng từ `entry_at` (phân trang `endTime`, ≤ 1500 nến/lần) → tính lại MFE/MAE/runR, `rr_models`, `realized_rr`, `pnl_pct`. Chạy idempotent, có `--dry-run` in so sánh R cũ / mới.

### Ngoài phạm vi

Phí/funding/trượt giá; thay đổi cách agent đặt TP (có thể làm sau dựa trên kết quả); thông báo Telegram (giữ nguyên nội dung).

## Technical Design

**Contract (`packages/shared/src/alerts.ts`)**

* `EXIT_MODELS = ['TP1_RUNNER','ALL_TP1','ALL_LAST','SPLIT','SPLIT_BE','SPLIT_TRAIL'] as const`
* `SetupHistoryRecord` thêm `mfeR?`, `mfeAt?`, `maeR?`, `maeAt?`, `runR?`, `runEndReason?`, `ambiguous?`, `rrModels?: Partial<Record<ExitModel, number>>`.
* `SetupPerformanceSummary` giữ các trường cũ (tương thích) + `expectancy`, `profitFactor`, `payoff`, `maxDrawdownR`, `maxLossStreak`, `medianHoldSec`, `medianTimeToTp1Sec`, `tpLadder[]`, `models[]`, `mfe{}`, `targetCurve[]`, `breakdown?[]`, `lowSample`, `model`.

**DB**: `ALTER TABLE setup_history ADD COLUMN` các cột `mfe_r, mfe_at, mae_r, mae_at, run_r, run_end_reason, ambiguous, rr_models` (migration idempotent kiểu hiện có).

**Pure logic, mới: `apps/server/src/alerts/setupMetrics.ts`**

* `simulateExit(trade, candles, model) → { r, pnlPct, exits[] }`: mô phỏng theo từng nến, SL trước khi nến mơ hồ.
* `trackExcursion(state, candles) → state` (MFE/MAE/runR tăng dần, dùng cho cả live và backfill).
* `summarize(records, opts) → SetupPerformanceSummary`: tính trong JS (vài trăm lệnh, không cần SQL phức tạp).

**Tích hợp**

* `alertWatcher`: sau mỗi lần kiểm nến 1m cho alert in-trade → cập nhật excursion. Khi lệnh đóng → `simulateExit` cho mọi mô hình → ghi `rr_models`, `realized_rr`, `pnl_pct`. Sau khi đóng vẫn tiếp tục theo dõi `runR` tới SL gốc / hết cửa sổ (danh sách "run tracking" riêng, không gửi thông báo).
* `setupHistoryRepo.recordTpHit/recordSlHit`: bỏ logic "max TP"; R tính bằng `simulateExit`.
* `autoscan/stats.ts`: dùng `realized_rr` mới và phân loại thắng/thua theo dấu R.
* Route `/api/setups/performance` nhận query mới (zod).
* Config (`config.ts`): `SETUP_PERF_MODEL` (mặc định `TP1_RUNNER`), `SETUP_PERF_WEIGHTS` (mặc định `0.7,0,0.3`), `SETUP_RUN_WINDOW_H` (mặc định 72).
* `GET /api/setups/performance/optimize` (R3.G): lưới tỷ trọng (bước 10%) × {không dời, BE sau TP1, trail, BE khi đạt 0.5/1/1.5R}, trả top 10 + nửa đầu/nửa sau + bootstrap.

## Implementation Steps

1. Contract + migration DB.
2. `setupMetrics.ts` + test `tests/setupMetrics.test.ts`.
3. Sửa `setupHistoryRepo` + `alertWatcher` (excursion live, run tracking, ghi R mô hình) + `stats.ts`.
4. Route performance + client API.
5. Script backfill; chạy `--dry-run` để xem chênh lệch rồi mới chạy thật.
6. UI modal + chụp ảnh `scripts/screenshot.ts`.
7. Cập nhật `SPEC.md`; `npm run typecheck`, `npm run lint`, `npm test`; restart `wca-server`, build + restart `wca-web`.

## Tests / Acceptance

* `simulateExit`: LONG/SHORT × 5 mô hình; ví dụ TP1 (1.5R) rồi SL với 3 TP: `SPLIT` = 1.5/3 − 2/3 = −0.17R; `SPLIT_BE` = +0.5R; `ALL_TP1` = +1.5R.
* Nến chạm cả TP và SL → SL trước, `ambiguous = true`.
* `trackExcursion`: MFE/MAE đúng chiều cho SHORT; `runR` dừng khi chạm SL gốc / hết cửa sổ.
* `summarize`: PF khi không có lệnh thua (∞ → `null`), max DD, chuỗi thua, TP ladder và expectancy từng bậc, target curve, `lowSample`.
* Hồi quy `setupHistory.test.ts`: `TP_PARTIAL` với `SPLIT` cho R âm thì tính là thua.
* Backfill dry-run trên `data/app.db` chạy không lỗi và in chênh lệch tổng R.

## Backtest trên dữ liệu lịch sử (11/12/2026) → lựa chọn

53 lệnh `setup_history` (18/11 → 10/12/2026), nến 1m Binance đã đóng, cửa sổ 72h. Kết quả **giống hệt** khi đổi giả định nến mơ hồ (SL trước / TP trước), và số lệnh chạm TP khớp DB (24/53) → kết luận không phụ thuộc giả định mô phỏng.

| Mô hình | Expectancy | Tổng R | Win | PF | Max DD |
|---|---|---|---|---|---|
| Cách tính hiện tại (max TP, nhìn lại) | +0.30 | +15.65 | 45% | 1.54 | 5.1 |
| `ALL_TP1` | **−0.06** | −3.2 | 45% | 0.89 | 10.7 |
| 70% TP1 / 30% TP cuối, BE sau TP1 | −0.07 | −3.9 | 45% | 0.87 | 11.4 |
| 50/30/20 + BE | −0.09 | −4.6 | 45% | 0.84 | 11.6 |
| `SPLIT_BE` | −0.09 | −5.0 | 45% | 0.83 | 12.1 |
| `SPLIT` | −0.18 | −9.7 | 28% | 0.70 | 15.1 |
| `ALL_LAST` | −0.26 | −13.6 | 23% | 0.67 | 17.7 |
| Chốt cố định 1.5R (tốt nhất trong 0.5–5R) | −0.06 | −3.0 | 38% | 0.91 | 12.0 |

* TP ladder: P(TP1) = 45% (R̄ 1.2), P(TP2) = 25% (R̄ 2.27), P(TP3) = 12.5% (R̄ 3.39). Đã chạm TP1 thì ~50% đi tiếp lên TP kế. TP2/TP3 không bù được rủi ro nếu giữ cả vị thế.
* 55% lệnh (29/53) chạm SL **chưa chạm TP1**; MFE trung vị trước SL chỉ 0.72R → vấn đề lớn nhất nằm ở chất lượng entry/SL, không phải cách chốt.
* Lưới 66 tỷ trọng × 6 kiểu dời SL: mọi phương án đều ≤ −0.06R. Nhóm chốt nặng ở TP1 (70–100%) cao nhất; khác biệt trong nhóm (≤ 0.03R) là nhiễu (bootstrap CI 90% ≈ ±0.24R, P(Exp > 0) ≈ 32%).
* Theo nhóm (`ALL_TP1` / `SPLIT_BE`): BTC 15m +0.03 / −0.03, altcoin −0.18 / −0.18; SHORT 0 / +0.06, LONG −0.16 / −0.33.

**Quyết định (theo dữ liệu)**

1. Mô hình mặc định `TP1_RUNNER`: chốt **70% ở TP1**, 30% chạy tới TP cuối, **dời SL về entry ngay sau TP1**. Expectancy gần bằng phương án tốt nhất (−0.07 so với −0.06) nhưng giữ được phần lời lớn khi giá chạy xa. Thêm mã này vào `EXIT_MODELS`; tỷ trọng cấu hình bằng `SETUP_PERF_WEIGHTS` (mặc định `0.7,0,0.3`).
2. Luôn dời SL về hoà vốn sau TP1: so với `SPLIT`, cách này cải thiện +0.09R/lệnh, mức cải thiện rõ nhất trong dữ liệu.
3. Cửa sổ `runR` = 72h: chỉ 4/53 lệnh còn chạy sau 72h.
4. Bổ sung **R3.G – Bộ tối ưu tỷ trọng**: endpoint tính lưới tỷ trọng × kiểu dời SL trên mẫu đang lọc, trả top phương án kèm Exp nửa đầu/nửa sau và bootstrap P(Exp > 0). UI chỉ gợi ý đổi mô hình khi mẫu ≥ 100 lệnh **và** phương án mới hơn mặc định ≥ 0.1R ở cả hai nửa. Lý do: với 53 lệnh, mọi khác biệt hiện tại đều nằm trong nhiễu.

Script backtest dùng lại làm test cố định (fixture) cho `simulateExit`.

## Approval Status

⏳ Chờ duyệt.
