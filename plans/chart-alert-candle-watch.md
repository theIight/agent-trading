# Sửa lỗi: alert giá thủ công không báo với symbol không có order flow

## Hiện trạng (kiểm 26/11/2026)

`ChartAlertWatcher` chỉ nhận giá qua `PriceFeed` (collector order flow). `onCandle` có code + test nhưng **không được gọi ở đâu** → symbol không có collector đặt được alert mà không ai canh; symbol có collector thì mất kết nối / restart là lỡ, không kiểm bù. Trái SPEC 5.3 ("realtime qua WebSocket / nến").

4/7 alert `ACTIVE` ngoài BTC đã bị giá chạm mà chưa báo lần nào:

| Alert | Tạo | Nến 15m chạm |
|---|---|---|
| AVAXUSDT 6.9772 (1 lần) | 19/11 00:12 | 47 |
| INJUSDT 5.8659 (mỗi lần) | 22/11 09:42 | 15 |
| INJUSDT 6.3589 (mỗi lần) | 22/11 23:39 | 5 |
| INJUSDT 6.3596 (mỗi lần) | 22/11 23:39 | 5 |

(ENA, PONS cũng không có feed nhưng giá chưa chạm. ETH có feed, giá chưa chạm. Có feed: BTC, XAU, ETH, SOL, SUI, GRAM, XRP, BNB, NEAR, LINK.)

## Requirements / Spec

* **R1. Symbol không có feed**: mỗi 5 giây lấy giá mới nhất (close nến 1m đang chạy) → xét cắt mức như tick (`onPriceTick`). Chỉ lấy khi symbol có alert `ACTIVE`.
* **R2. Lưới an toàn cho mọi symbol**: mỗi phút (đóng nến + 3s) xét nến 1m **đã đóng** (`low ≤ giá ≤ high`), bắt râu nến giữa 2 lần lấy giá. Khởi động lại → kiểm bù từ nến đã kiểm, tối đa 6h.
* **R3. Không báo sai**
  * Chỉ xét nến mở từ lúc đặt / dời mức (`armedAt`) trở đi; phút đang dở lúc đặt do R1 / feed lo.
  * Nến không mở sau lần báo gần nhất thì bỏ (tick đã báo phút đó → nến không báo lại). Cooldown 60s của `every` giữ nguyên.
  * Một lượt kiểm (kể cả kiểm bù) mỗi alert báo tối đa 1 lần; giá báo = close của nến chạm. Báo bù ghi rõ giờ chạm.
* **R4. Alert đang có**: canh từ lúc cập nhật, **không** báo bù các lần chạm cũ ở bảng trên.
* **R5. Lỗi nguồn giá**: 1 symbol lỗi (vd đã huỷ niêm yết) không ảnh hưởng symbol khác; log tối đa 1 lần / 10 phút / symbol.

Không đổi: UI, cách tạo, nội dung Telegram (trừ giờ chạm khi báo bù), alert setup của agent (`AlertWatcher`).

## Technical Design

* **DB**: `chart_alerts` thêm `armed_at`, `checked_until` (ALTER TABLE, NULL được). Lần chạy đầu: `armed_at IS NULL` → gán giờ hiện tại (R4).
* **`alerts/chartAlertLogic.ts`** (thuần): `firstCandleHit(alert, candles)` → nến chạm gần nhất hợp lệ + `checkedUntil` mới.
* **`chartAlertRepo`**: `create` / `updatePrice` đặt `armed_at = now`, `checked_until = NULL`; `setCheckedUntil`. `markTriggered` giữ `UPDATE … WHERE status = 'ACTIVE'` (chống báo trùng).
* **`ChartAlertWatcher`**: nhận `klines`; timer 5s (symbol không có feed) và timer mỗi phút; xử lý nối tiếp, không chạy chồng lượt; `stop()` dọn timer. Bỏ `onCandle` cũ, thay bằng đường nến mới.
* **`app.ts`**: truyền `klines`; tắt được trong test như `priceAlerts: false`.
* Tải hiện tại: 4 symbol (AVAX, ENA, INJ, PONS) × 12 lần/phút ≈ 48 request/phút, weight 1, giới hạn Binance 2.400/phút.

## Implementation Steps

1. Logic thuần + test → 2. DB, repo → 3. watcher + `app.ts` → 4. SPEC 5.3 → 5. kiểm chứng.

## Tests / Acceptance

* Nến trước `armedAt` không báo; râu nến báo; dời mức rồi nến cũ không báo; tick đã báo thì nến cùng phút không báo lại; `every` qua nhiều nến kiểm bù chỉ báo 1 lần; restart kiểm bù đúng 1 lần; alert cũ (`armed_at` NULL) không báo bù.
* Symbol không có feed: poll 2 giá hai phía mức → báo; symbol lỗi không chặn symbol khác; symbol có feed không bị poll; `stop()` không còn timer.
* `npm run typecheck`, `npm run lint`, `npm test`.
* Chạy thật: server + DB tạm (không Telegram), alert quanh giá một altcoin không có feed → nhận sự kiện `chart_alert`.

## Approval Status

✅ **Đã duyệt** (26/11/2026), không báo bù các lần chạm cũ.

## Trạng thái triển khai (26/11/2026)

Đã code; typecheck, lint, test (47 file, 468 test) đạt. Chạy thật 200 giây bằng giá Binance (DB trong RAM, không Telegram) với AVAX, INJ, ENA, PONS: 10 lần báo, cả đường lấy giá lẫn nến đóng. Migration thử trên bản sao bảng `chart_alerts`. Đã restart `wca-server` 26/11 08:05: 18 alert ACTIVE đều có `armed_at`, 12 TRIGGERED giữ nguyên, lượt kiểm nến 1m đầu tiên đã chạy (checked_until 08:06), log không lỗi mới.

Khác plan:
* Chu kỳ lấy giá **6 giây** (không phải 5): cache nến RAM 5 giây khiến lấy mỗi 5 giây có lượt trúng giá cũ.
* Bỏ luật "chưa có giá trước thì lệch < 0.05% coi là chạm" (báo sai khi đặt alert sát giá); giá trước cũ hơn lúc đặt mức > 15s cũng không dùng (R3).
