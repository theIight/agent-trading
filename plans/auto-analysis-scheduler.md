# Tự động phân tích theo lịch + điều kiện (auto scan) — so sánh 2 model

## Bối cảnh

Người dùng muốn hệ thống tự phân tích mỗi sáng thay vì bấm tay:

1. **07:02 giờ VN (00:02 UTC)** — lúc nến 1D và 4H (và 1W vào thứ Hai) vừa đóng — chạy phân tích **khung lớn 1W > 1D > 4H**.
2. Tuỳ kết quả: phân tích **khung nhỏ** ngay, hoặc chờ giá tới vùng/điều kiện agent chỉ ra rồi mới phân tích, hoặc đứng ngoài cả ngày.
3. Giai đoạn đầu **chỉ BTCUSDT**, chạy **song song 2 model độc lập** để so sánh:
   * `claude-code` · model mặc định của Claude Code.
   * `agy` · `gemini-4-argon-medium` (Gemini 4 Argon (Medium)).

Mỗi model là một **lane** riêng: kế hoạch, điều kiện, phân tích khung nhỏ, alert setup và kết quả của lane nào thuộc lane đó, để so sánh công bằng.

---

## Requirements / Spec

### R1. Lịch quét khung lớn (HTF scan)

* Mỗi ngày lúc `AUTOSCAN_TIME_UTC` (mặc định `00:02`) tạo cho **mỗi lane** một phân tích HTF: khung chính `4h`, khung phụ `1w`, `1d` → thứ tự top-down `1W → 1D → 4H` (khung chính 4H theo yêu cầu người dùng 19/11/2026, thay 1D: 1W/1D là bối cảnh, `lastClose` và cấu trúc hành động đọc trên 4H). Không dùng order flow (dữ liệu sổ lệnh chỉ có 72h, vô nghĩa với 1W).
* Phân tích HTF chạy ở **chế độ `htf-scan`**: ngoài các trường hiện có, agent bắt buộc nộp `watchPlan` (R2).
* Server tắt đúng giờ quét → khi khởi động, nếu lane chưa có kế hoạch cho ngày UTC hiện tại và đang trước `12:00 UTC` thì chạy bù ngay. Sau 12:00 UTC thì bỏ qua, chờ ngày hôm sau.
* HTF `FAILED` → thử lại **1 lần** sau 10 phút; vẫn lỗi → lane đó nghỉ hết ngày, báo Telegram.

### R2. Contract `watchPlan` (agent → server)

Trường mới, **tuỳ chọn** trong `analysisSubmissionSchema`. Chỉ **bắt buộc** khi request ở chế độ `htf-scan` (validator kiểm tra), các chế độ khác gửi kèm thì bỏ qua và ghi warning.

```ts
watchPlan: {
  decision: 'ANALYZE_NOW' | 'WATCH' | 'NO_TRADE',
  reason: string,                 // ≤ 600 ký tự, tiếng Việt
  /** Điều kiện kích hoạt phân tích khung nhỏ; WATCH cần ≥ 1, ANALYZE_NOW/NO_TRADE thì rỗng. Tối đa 4. */
  triggers: Array<{
    kind: 'ZONE_TOUCH' | 'CLOSE_ABOVE' | 'CLOSE_BELOW',
    low: number, high: number,    // CLOSE_*: low = high = mức giá
    closeTf?: '15m' | '1h' | '4h',// bắt buộc với CLOSE_*, mặc định 1h
    side: 'LONG' | 'SHORT',       // hướng setup kỳ vọng khi kích hoạt
    note: string,                 // vd "test LPS trên Creek 4H, cần volume giảm"
  }>,
  /** Điều kiện huỷ kế hoạch: nến closeTf đóng vượt mức. Tối đa 2. */
  invalidations: Array<{ kind: 'CLOSE_ABOVE' | 'CLOSE_BELOW', price: number, closeTf: '1h' | '4h' | '1d', note: string }>,
}
```

Ý nghĩa của `decision`:

| decision | Khi nào | Server làm gì |
|---|---|---|
| `ANALYZE_NOW` | Giá đang ở sẵn vùng hành động | Xếp phân tích LTF ngay |
| `WATCH` | Giá còn xa vùng quan trọng | Canh `triggers` / `invalidations` |
| `NO_TRADE` | Giá ở giữa range / bối cảnh không rõ | Không làm gì tới lần quét sau (vẫn canh `invalidations` nếu có) |

**Validate trong `validateSubmission`** (không tin agent; giá tham chiếu = close nến 1m đóng gần nhất):

* Giá > 0, `low ≤ high`, độ rộng vùng ≤ 3% giá.
* Mọi mức giá cách giá hiện tại ≤ `AUTOSCAN_MAX_DIST_PCT` (mặc định 12%) → vượt thì **loại trigger đó** và ghi warning.
* `CLOSE_ABOVE` phải nằm trên giá hiện tại, `CLOSE_BELOW` nằm dưới; sai phía → loại.
* `ZONE_TOUCH` đã chứa giá hiện tại → đổi thành kích hoạt ngay (tương đương ANALYZE_NOW cho trigger đó), ghi warning.
* `WATCH` mà sau khi lọc không còn trigger nào → hạ xuống `NO_TRADE`, ghi warning.
* Invalidation phải nằm ngược hướng với `side` chính (LONG → invalidation `CLOSE_BELOW`), sai → loại + warning.

### R3. Theo dõi điều kiện (server, không dùng agent)

* Mỗi phút (nến 1m đóng + 3s, như alert chạm entry) kiểm các trigger `ARMED` của mọi lane:
  * `ZONE_TOUCH`: nến 1m đã đóng có `low ≤ high_zone && high ≥ low_zone`.
  * `CLOSE_ABOVE` / `CLOSE_BELOW`: nến `closeTf` **đã đóng** có close vượt mức (chống râu nến).
  * Chỉ xét nến bắt đầu từ lúc kế hoạch được tạo.
* Trigger kích hoạt → `FIRED`, xếp phân tích LTF (R4) kèm bối cảnh. **Mỗi trigger chỉ kích hoạt một lần.**
* Invalidation kích hoạt → kế hoạch `INVALIDATED`, mọi trigger còn `ARMED` → `CANCELED`, chạy lại HTF scan cho lane đó (nếu còn quota R5), không thì chờ ngày sau.
* Kế hoạch mới của lane (lần quét sau / chạy lại) → kế hoạch cũ `SUPERSEDED`, trigger cũ `EXPIRED`.
* Bền qua restart: trạng thái trong DB, mọi đổi trạng thái là `UPDATE … WHERE status = 'ARMED'`. Khởi động thì kiểm bù nến từ `checkedUntil` (tối đa 6h).

### R4. Phân tích khung nhỏ (LTF) có bối cảnh

* Khung chính `1h`, khung phụ `4h`, `15m`, `1m` → top-down `4H → 1H → 15m → 1m` (= `AGENT_MAX_TFS` 4). Không lặp 1W/1D: bối cảnh khung lớn lấy từ HTF scan. Khung nhỏ nhất **1m** (người dùng chọn 19/11/2026, thay 5m): cấu trúc đọc trên 1h/15m, 1m để tìm điểm vào.
* Bật order flow Binance (`orderflow: true`, BTCUSDT có collector).
* Cùng runner + model với lane.
* Prompt và `get_analysis_request` thêm khối **"Bối cảnh khung lớn"** (≤ 1.500 ký tự, server tự dựng từ kết quả HTF đã validate): bias, pha, schematic, tóm tắt rút gọn, các range/mức chính, trigger nào kích hoạt và lý do (`note`, `side`), các invalidation. Agent được dặn: khung lớn quyết định bối cảnh, setup ngược `side` phải có lý do rõ.
* Kết quả LTF đi luồng hiện có: `tradePlan` → alert chạm entry → theo dõi TP/SL → `setup_history`.

### R5. Giới hạn chi phí

Mỗi lane mỗi ngày UTC:

* LTF tối đa `AUTOSCAN_LTF_MAX_PER_DAY` (mặc định 4); `ANALYZE_NOW` cũng tính.
* Khoảng cách tối thiểu giữa 2 lần LTF: `AUTOSCAN_LTF_COOLDOWN_MIN` (60). Trigger kích hoạt trong lúc cooldown → vẫn `FIRED` nhưng ghi `skipped: cooldown`, không chạy.
* Chạy lại HTF do invalidation tối đa `AUTOSCAN_HTF_RERUN_MAX` (1).
* Hết quota → ghi lý do, báo Telegram một dòng.

### R6. Alert setup tách theo lane

Hiện tại phân tích `DONE` mới của symbol → alert `ARMED` cũ của symbol thành `REPLACED`. Với 2 lane, setup của Claude sẽ bị setup của agy ghi đè. Sửa:

* `price_alerts` thêm cột `scope` (`'manual'` mặc định | `'auto:<laneId>'`).
* Phân tích LTF auto → alert scope `auto:<laneId>`, chỉ thay alert `ARMED` **cùng scope**.
* Phân tích tay → scope `manual`, chỉ thay alert `manual` (**đổi hành vi**: trước đây thay mọi alert của symbol; nay không đụng alert auto).
* **Phân tích HTF scan không đặt alert** (setup suy từ 1W/1D/4H quá thô; việc của HTF là ra `watchPlan`).
* Trạng thái / Telegram alert giữ nguyên, thêm tag lane (vd `[claude]`, `[argon-m]`) vào tin.

### R7. Thông báo Telegram

* Album kết quả phân tích giữ nguyên, caption thêm dòng `🤖 auto · <lane> · HTF scan` hoặc `· LTF (trigger #n)`.
* Phân tích HTF xong → thêm vào caption: `decision`, danh sách trigger/invalidation rút gọn.
* Trigger kích hoạt: `⚡ [claude] BTCUSDT chạm vùng 91,200–91,600 (LONG) → đang phân tích LTF`. Bị bỏ do cooldown/quota → một dòng lý do.
* Invalidation: `❌ [argon-m] BTCUSDT đóng 4H dưới 88,500 → huỷ kế hoạch, quét lại HTF`.

### R8. API so sánh (chưa làm UI ở giai đoạn này)

* `GET /api/autoscan/plans?days=14&lane=` → danh sách kế hoạch (lane, ngày, decision, trigger + trạng thái, id phân tích HTF/LTF).
* `GET /api/autoscan/stats?days=30` → mỗi lane: số ngày quét, phân bố decision, số trigger kích hoạt, số LTF chạy, số setup, kết quả từ `setup_history` (win rate, tổng R, R trung bình), số lần FAILED, tổng chi phí (`costUsd` nếu runner trả về) và thời gian chạy trung bình.
* Giai đoạn 2 (plan riêng): tab so sánh trên web.

### R9. Cấu hình (`config.ts`)

| Env | Mặc định | Ý nghĩa |
|---|---|---|
| `AUTOSCAN` | `0` | Bật/tắt toàn bộ |
| `AUTOSCAN_SYMBOLS` | `BTCUSDT` | Giai đoạn 1 chỉ BTC (chỉ nhận symbol crypto có collector order flow) |
| `AUTOSCAN_LANES` | `claude-code,agy:gemini-4-argon-medium` | `runner[:model]`; runner phải nằm trong `AGENT_RUNNERS` |
| `AUTOSCAN_TIME_UTC` | `00:02` | Giờ quét HTF |
| `AUTOSCAN_LTF_MAX_PER_DAY` | `4` | R5 |
| `AUTOSCAN_LTF_COOLDOWN_MIN` | `60` | R5 |
| `AUTOSCAN_HTF_RERUN_MAX` | `1` | R5 |
| `AUTOSCAN_MAX_DIST_PCT` | `12` | R2 |
| `AUTOSCAN_LIMIT_PAUSE_MIN` | `60` | R11: tạm dừng khi không đọc được giờ mở lại |

Lane id = `runner` hoặc `runner:model` rút gọn (`claude`, `agy-argon-medium`), dùng làm khoá DB và tag hiển thị.

### Không đổi

* Quyền runner (`--tools ""`, `--strict-mcp-config`, 3 lớp khoá của agy). Agent không chạy liên tục; mọi việc canh giá do server làm.
* Agent chỉ đọc nến đã đóng. R:R vẫn do server tính.

### R10. Hàng đợi theo runner — 2 lane chạy song song

Hiện tại `AnalysisService` chạy **1 job/lần cho mọi agent**. Đổi thành **1 job/lần cho mỗi runner**: mỗi runner có hàng đợi riêng, các runner khác nhau chạy song song.

* Lần quét HTF và các lần kích hoạt trigger cùng lúc của 2 lane → job của `claude-code` và `agy` **bắt đầu cùng lúc**, cùng giá tham chiếu, cùng nến đã đóng → so sánh công bằng hơn luân phiên.
* Vẫn giữ tuần tự **trong cùng một runner**, vì:
  * agy ghi `data/agy-workspace/.agents/mcp_config.json` (chứa `analysisId` của lượt chạy) dùng chung — 2 job agy song song sẽ ghi đè nhau.
  * Tránh dồn giới hạn tốc độ / chi phí của cùng một tài khoản.
* Job tay cũng theo luật này: phân tích tay bằng Claude không phải chờ job agy auto đang chạy, và ngược lại.
* Cô lập giữa 2 tiến trình agent song song đã có sẵn: mỗi tiến trình nhận `analysisId` qua env riêng (`runContextEnv`), MCP gọi `/internal/analyses/:id/*` theo id.
* **Đổi hành vi / API** (cập nhật SPEC 5): `queueSnapshot()` → `{ running: string[]; queued: string[] }` (nhiều job đang chạy); `/api/health.busy` giữ nguyên ý nghĩa; Telegram `/status` liệt kê mọi job đang chạy kèm runner; bước tiến trình "Đang chờ: còn N phân tích phía trước" tính theo hàng của runner đó.
* Cấu hình `AGENT_PARALLEL_RUNNERS` (mặc định `1` = bật song song giữa các runner; `0` = quay lại 1 job/lần toàn cục).

### R11. Hết hạn mức token / rate limit (bổ sung 19/11/2026, người dùng duyệt)

* **Nhận diện** (`runner/limits.ts`, thuần): lỗi của phân tích `FAILED` khớp mẫu `usage limit`, `hit your limit`, `limit reached`, `rate limit`, `rate_limit`, `429`, `too many requests`, `RESOURCE_EXHAUSTED`, `quota`, `overloaded` → `errorKind: 'RATE_LIMIT'`. Đọc giờ mở lại nếu có: `…|<unix giây>`, `resets 3pm` / `resets 3:30am (Asia/Saigon)` (lần kế tiếp của giờ đó theo múi giờ nêu, thiếu = múi giờ máy), `retry after/in N s|m|h`. Lưu `AnalysisRecord.errorKind`, `retryAt` (ms) — cột `analyses.error_kind`, `retry_at`. Áp dụng mọi phân tích (kể cả tay), chỉ auto scan dùng để xử lý.
* **Tạm dừng lane** tới `retryAt + 2 phút`; không đọc được giờ → `AUTOSCAN_LIMIT_PAUSE_MIN` (60) phút; kẹp 1 phút – 24 giờ. Bền qua restart (bảng `auto_lane_pauses`). Bắt đầu tạm dừng → Telegram một lần: `⏳ [lane] hết hạn mức, tạm dừng tới HH:mm`.
* **Việc hoãn** (bảng `auto_deferred`, xét mỗi phút, bền qua restart):
  * HTF bị chặn (kể cả lúc tới giờ quét mà lane đang dừng): kế hoạch `FAILED` ("hết hạn mức"), hoãn quét HTF tới hết dừng. **Không tính** vào lượt thử lại 1 lần của lỗi thường. Quá 12:00 UTC của ngày quét mà chưa chạy được → bỏ, báo lane nghỉ ngày đó.
  * LTF bị chặn: **hoàn lại lượt quota**, hoãn chạy lại LTF cho cùng trigger (hoặc ANALYZE_NOW) tới hết dừng, chỉ khi kế hoạch còn `ACTIVE`; chạy lại vẫn xét quota/cooldown. Lần chạy lại cũng bị chặn → không hoãn nữa.
  * Trigger kích hoạt / ANALYZE_NOW trong lúc lane đang dừng → trigger `FIRED` + ghi chú, hoãn LTF tới hết dừng (chưa trừ quota).
* Thống kê lane thêm `rateLimited` (số phân tích auto bị chặn hạn mức).
* Lane kia không bị ảnh hưởng.

---

## Technical Design

### Contract (`packages/shared`)

* `analysis.ts`: `watchTriggerSchema`, `watchInvalidationSchema`, `watchPlanSchema`; `analysisSubmissionSchema.watchPlan` optional; `AnalysisResult.watchPlan?`.
* `analysis.ts` / `events.ts`: `ANALYSIS_MODES = ['standard', 'htf-scan', 'ltf-followup']`; `AnalysisRecord.mode?`, `AnalysisRecord.auto?: { laneId, planId?, triggerId? }`.
* File mới `autoscan.ts`: `AutoPlan`, `AutoTrigger`, các trạng thái (`ACTIVE | SUPERSEDED | INVALIDATED | FAILED`; trigger `ARMED | FIRED | EXPIRED | CANCELED`), `AutoscanStats`.

### Server

* `analysis/service.ts`:
  * Hàng đợi theo runner (R10): `queues: Map<RunnerId, Job[]>`, `running: Map<RunnerId, { id, abort }>`; `pump(runnerId)`; `cancel`, `queueSnapshot`, `isBusy` duyệt mọi runner.
  * `StartInput` thêm `mode?`, `followupContext?: string`, `auto?`.
  * `Job.req` mang `mode` + `followupContext` → `AgentRunRequest` → `buildUserPrompt` và payload `get_analysis_request`.
  * `submit`: `validateSubmission(..., { mode, refPrice })`.
* `validate/`: `validateWatchPlan(plan, refPrice, opts)` thuần, gọi từ `validateSubmission` khi `mode === 'htf-scan'`.
* Thư mục mới `apps/server/src/autoscan/`:
  * `lanes.ts`: parse `AUTOSCAN_LANES` → `{ id, runner, model? }`.
  * `triggerLogic.ts` (thuần): `evalTriggers(triggers, candlesByTf, since)` → các trigger/invalidation kích hoạt; `nextScanAt(now, timeUtc)`; `quotaCheck(...)`.
  * `context.ts` (thuần): `buildFollowupContext(htfResult, trigger)` → chuỗi ≤ 1.500 ký tự.
  * `autoscanRepo.ts`: bảng `auto_plans`, `auto_triggers`.
  * `scheduler.ts` (`AutoscanService`): timer theo `nextScanAt`, chạy bù khi khởi động, nghe sự kiện `result`/`status` của `AnalysisService` để tạo kế hoạch từ HTF `DONE` / xử lý `FAILED`, tick mỗi phút để kiểm trigger (dùng `KlineService` closedOnly), xếp LTF, áp quota.
* `alerts/alertRepo.ts` + `alertWatcher.ts`: cột `scope`, `replaceAndInsert(symbol, scope, …)`, bỏ qua phân tích `mode = 'htf-scan'`.
* `notify/`: caption thêm dòng auto/lane/watchPlan; tin ngắn cho trigger/invalidation/quota.
* `routes/autoscan.ts`: R8 + `GET /api/autoscan/config` + `POST /internal/autoscan/scan` (localhost + token nội bộ, cho `scripts/autoscan-run.ts` chạy thử ngay một vòng quét).
* `db/index.ts`: bảng mới + migration `ALTER TABLE price_alerts ADD COLUMN scope TEXT NOT NULL DEFAULT 'manual'`, `analyses` thêm `mode`, `auto_json`.

### DB

```sql
CREATE TABLE IF NOT EXISTS auto_plans (
  id INTEGER PRIMARY KEY, lane_id TEXT NOT NULL, symbol TEXT NOT NULL,
  scan_date TEXT NOT NULL,            -- YYYY-MM-DD (UTC)
  htf_analysis_id TEXT NOT NULL, decision TEXT, plan_json TEXT,
  status TEXT NOT NULL, status_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  ltf_runs INTEGER NOT NULL DEFAULT 0, htf_reruns INTEGER NOT NULL DEFAULT 0, note TEXT
);
CREATE TABLE IF NOT EXISTS auto_triggers (
  id INTEGER PRIMARY KEY, plan_id INTEGER NOT NULL, kind TEXT NOT NULL, role TEXT NOT NULL, -- TRIGGER | INVALIDATION
  low REAL NOT NULL, high REAL NOT NULL, close_tf TEXT, side TEXT, note TEXT,
  status TEXT NOT NULL, status_at INTEGER NOT NULL, checked_until INTEGER,
  fired_price REAL, ltf_analysis_id TEXT, skip_reason TEXT
);
```

### Prompt (`prompts/wyckoff.md`)

* Mục mới **"Chế độ quét khung lớn (htf-scan)"**: mục tiêu là ra `watchPlan`, tiêu chí chọn ANALYZE_NOW/WATCH/NO_TRADE (giữa range → NO_TRADE), cách chọn vùng (biên range, Creek/Ice, LPS/LPSY, vùng Spring/UTAD), ưu tiên `CLOSE_*` cho breakout, luôn nêu invalidation.
* Mục mới **"Chế độ khung nhỏ có bối cảnh (ltf-followup)"**: đọc khối bối cảnh, không phân tích lại 1W/1D, tìm setup xác nhận theo `side` trên 15m/1m.
* `apps/mcp`: mô tả `submit_analysis` thêm `watchPlan`; `get_analysis_request` trả `mode` + `followupContext`.

### So sánh công bằng giữa 2 lane

* Hai lane nhận cùng lịch, cùng bộ khung, cùng nguồn dữ liệu, cùng prompt; chỉ khác runner/model.
* Hai lane chạy **song song** (R10), bắt đầu cùng lúc. Agent tự gọi `get_klines` tại các thời điểm khác nhau trong lượt chạy (agy thường chậm hơn), nên ở LTF nến 1m có thể chênh vài cây; ghi `asOf` của từng phân tích để đối chiếu.
* Nếu một runner đang bận job tay khi tới giờ quét / trigger kích hoạt → job auto của lane đó chờ trong hàng runner đó, lane kia vẫn chạy; ghi độ trễ khởi động (`queuedMs`) vào kế hoạch.

---

## Implementation Steps

1. **Contract**: `watchPlan` + `ANALYSIS_MODES` + `autoscan.ts` trong `packages/shared`; test schema.
2. **Validator**: `validateWatchPlan` + tích hợp `validateSubmission` theo mode; test.
3. **Logic thuần** `autoscan/triggerLogic.ts`, `context.ts`, `lanes.ts`; test.
4. **DB + repo**: bảng `auto_plans`/`auto_triggers`, migration `price_alerts.scope`, `analyses.mode/auto_json`.
5. **Hàng đợi theo runner** (R10) + cập nhật `telegramBot` `/status`, `/api/health`; test.
6. **AnalysisService**: mode/followupContext/auto qua job → prompt → MCP `get_analysis_request`; MCP `submit_analysis` nhận `watchPlan`.
7. **Prompt** `prompts/wyckoff.md`: 2 mục mới.
8. **Alert scope** (R6): repo + watcher, HTF scan không đặt alert; cập nhật test alert.
9. **AutoscanService**: lịch, chạy bù, retry, tick trigger, quota, xếp HTF/LTF cho các lane cùng lúc.
10. **Telegram** (R7) + **routes** `/api/autoscan/*` (R8) + config (R9) + nối vào `app.ts`.
11. **SPEC.md**: mục mới "Auto scan", cập nhật 5 (hàng đợi theo runner), 5.2 (scope alert), contract `watchPlan`, env.
12. **Kiểm chứng**: `npm run typecheck`, `npm run lint`, `npm test`; chạy thử thật (dưới đây).

---

## Tests / Acceptance

**Unit (`tests/`)**

* `watchPlan.test.ts`: schema hợp lệ/không hợp lệ; validator loại trigger quá xa, sai phía, vùng quá rộng, invalidation sai hướng; ZONE_TOUCH chứa giá → kích hoạt ngay; WATCH rỗng → NO_TRADE; thiếu `watchPlan` ở `htf-scan` → lỗi; có `watchPlan` ở `standard` → bỏ + warning.
* `autoscanTrigger.test.ts`: ZONE_TOUCH bằng nến 1m; CLOSE_ABOVE chỉ tính nến closeTf đã đóng (râu vượt mà close không vượt → không kích hoạt); bỏ nến trước khi tạo kế hoạch; `nextScanAt` qua ranh giới ngày; quota/cooldown.
* `autoscanContext.test.ts`: bối cảnh ≤ 1.500 ký tự, có trigger + invalidation.
* `autoscanLanes.test.ts`: parse `AUTOSCAN_LANES`, runner không bật → bỏ + log.
* Alert: scope `auto:x` không thay alert `manual` và ngược lại; HTF scan không đặt alert.
* `analysisQueue.test.ts` (runner giả): 2 job khác runner chạy đồng thời; 2 job cùng runner chạy nối tiếp; huỷ job đang chạy của runner A không ảnh hưởng runner B; `AGENT_PARALLEL_RUNNERS=0` → tuần tự toàn cục; `queueSnapshot` đúng.

**Chạy thật (thủ công)**

* `scripts/autoscan-run.ts --now`: kích hoạt một vòng HTF cho cả 2 lane ngay, xác nhận:
  * 2 tiến trình `claude` và `agy` chạy **cùng lúc** (log thời điểm bắt đầu chênh < vài giây), mỗi bên nộp đúng `analysisId` của mình.
  * Cả 2 lane có phân tích `DONE` với `watchPlan` hợp lệ, kế hoạch lưu DB, Telegram nhận album + caption auto.
  * Đặt một trigger giả gần giá (script `--fake-trigger`) → kích hoạt → LTF chạy đúng runner/model, prompt có khối bối cảnh, alert scope đúng lane.
* Quyền runner không đổi: không chỉnh `--tools`, `agyRunner.ts` settings → không cần kiểm chứng lại quyền agy (nếu buộc phải đổi thì kiểm chứng như AGENTS.md).

**Acceptance**

* Bật `AUTOSCAN=1` → 00:02 UTC mỗi ngày có 2 phân tích HTF BTCUSDT (claude, argon-medium), kế hoạch và trigger hoạt động độc lập theo lane, LTF không vượt quota, `/api/autoscan/stats` trả số liệu so sánh.
* `AUTOSCAN=0` (mặc định) → hành vi hệ thống như cũ, ngoại trừ alert phân tích tay không còn thay alert auto (không có alert auto nên không khác biệt).

---

## Câu hỏi còn mở (mặc định đề xuất trong ngoặc)

1. Phân tích tay BTCUSDT có nên thay alert của lane auto không? (**Không**, tách scope như R6.)
2. Khung xác nhận cuối là 5m. (**Có**; muốn 15m thì đổi bộ LTF thành `4h,1h,15m` 3 khung.)
3. Quota 4 LTF/lane/ngày + 1 lần chạy lại HTF. (**Giữ**, chỉnh qua env sau khi có số liệu chi phí.)
4. UI so sánh để giai đoạn 2. (**Có**.)

## Approval Status

✅ **Đã duyệt** (18/11/2026), gồm R10 chạy song song theo runner.

## Trạng thái triển khai (18–19/11/2026)

* Đã code bước 1–11; `npm run typecheck`, `npm run lint`, `npm test` (42 file, 412 test) đạt.
* **Chưa chạy thật** với `claude` + `agy` (bước 12, phần thủ công): cần restart `wca-server` với `AUTOSCAN=1` rồi chạy `scripts/autoscan-run.ts`.
* Không đổi quyền runner (`--tools`, settings agy) → không cần kiểm chứng lại quyền agy.
* 19/11: khung nhỏ nhất LTF đổi 5m → 1m; thêm R11 (hết hạn mức): `runner/limits.ts`, bảng `auto_lane_pauses` / `auto_deferred`, test `tests/rateLimit.test.ts` + kịch bản trong `tests/autoscanService.test.ts`. Đã restart `wca-server` với `AUTOSCAN=1` (trước R11).
* 19/11: HTF scan đổi khung chính `1d` → `4h` (khung phụ `1w`, `1d`; thứ tự top-down giữ `1W → 1D → 4H`) theo yêu cầu người dùng. Ảnh 1W/1D thành vai trò `HTF` (ẩn lớp Setup/Mức giá), `lastClose` lấy nến 4H.

---

## Bổ sung 25/11/2026 — Giá tham chiếu sát thực tế (phương án A, đề xuất)

**Vấn đề** (người dùng nêu): LTF khung chính 1h nên `lastClose` / giá xét setup lấy từ nến 1h đã đóng trước đó. Đo trên 8 LTF `DONE` (20–25/11): lúc nộp kết quả giá đã cũ 39–59 phút ở 6/8 lượt, 1–2 phút ở 2/8 lượt. HTF scan và phân tích tay dùng chung code nên cũng bị (4H: tới 4 giờ).

**Requirements**: giữ khung chính LTF `1h`; tách **giá hiện tại** khỏi khung chính: giá = close nến **1m đã đóng** gần nhất (vẫn đúng luật chỉ dùng nến đã đóng), mọi chế độ. ATR (dung sai vùng entry), vai trò khung, ảnh Telegram, luật STAND_ASIDE: vẫn theo khung chính.

**Technical Design**
1. `analysis/service.ts`: `getRequest.lastClose` lấy nến 1m, kèm `lastCloseTime` (giờ đóng nến); `submit` lấy `refPrice` (giá + giờ đóng nến 1m) cho mọi mode. Không lấy được 1m → dùng close khung chính như cũ.
2. `validate/index.ts`: `validateTradePlan` dùng `lastClose = refPrice ?? close khung chính`, mốc xét `validUntil` = giờ đóng nến 1m.
3. `AnalysisResult.asOf` = giờ đóng nến 1m đó (nay là giờ **mở** nến khung chính nên hiển thị còn cũ hơn); kiểm tra lại nơi dùng: `AnalysisPanel`, position tool (`overlays/model.ts`), `buildFollowupContext`.
4. `prompts/wyckoff.md`, mô tả `get_analysis_request` trong `apps/mcp`: `lastClose` = giá hiện tại (1m đóng), dùng xét ENTER / LIMIT / STOP và làm điểm đầu `scenarios`; cấu trúc vẫn đọc trên nến đóng từng khung.
5. `SPEC.md` đồng bộ.

**Tests**: validator với close khung chính ≠ `refPrice` (MARKET/LIMIT/STOP, vượt SL/TP xét theo `refPrice`); fallback khi thiếu 1m; `getRequest.lastClose` lấy 1m; `asOf`. `npm run typecheck`, `npm run lint`, `npm test`.

**Approval Status**: ✅ **Đã duyệt** phương án A (25/11/2026).

**Trạng thái**: đã code; `npm run typecheck`, `npm run lint`, `npm test` (45 file, 446 test) đạt. Đã restart `wca-server` 25/11/2026 22:02; chưa chạy agent thật.

---

## Phương án B (25/11/2026) — LTF đổi khung chính `1h` → `1m` (R4b)

### Requirements / Spec

* LTF (`ltf-followup`): khung chính `1m`, khung phụ `4h`, `1h`, `15m`. Bộ khung và thứ tự top-down **không đổi**: `4H → 1H → 15m → 1m`.
* HTF scan (khung chính 4H), phân tích tay, quota, trigger, alert: không đổi.
* Phân tích LTF cũ giữ `primaryTf = 1h` đã lưu, không migration.

Hệ quả tự động của `roleOf` / `validateSubmission` (code dùng chung, không sửa):

| Chỗ | Trước (1h) | Sau (1m) |
|---|---|---|
| Vai trò | 4h HTF · 1h PRIMARY · 15m, 1m LTF | 4h, 1h, 15m HTF · 1m PRIMARY |
| `lastClose`, `asOf`, giá xét setup | nến 1h đóng (cũ tới 60 phút) | nến 1m đóng (cũ tới 1 phút) |
| Dung sai "giá trong vùng entry" (`0.25 × ATR` khung chính) | ATR 1h | ATR 1m (hẹp hơn nhiều) → MARKET dễ thành LIMIT/STOP, ENTER thành WAIT_FOR_SETUP |
| `refinedEntry.tf` | ≤ 1h | chỉ 1m |
| Cảnh báo "ngược bias khung lớn" | xét 4h | xét 4h, 1h, 15m |
| Ảnh Telegram: ẩn Setup + Mức giá | chỉ ảnh 4h | ảnh 4h, 1h, 15m; chỉ ảnh 1m có Setup |
| Mở phân tích trên web | chart chuyển sang 1h | chart chuyển sang 1m |

### Technical Design

1. `autoscan/scheduler.ts`: `DEFAULT_LTF = { primaryTf: '1m', contextTfs: ['4h', '1h', '15m'] }`.
2. `prompts/wyckoff.md`, mục ltf-followup. Luật chung bắt `STAND_ASIDE` khi "schematic khung chính `UNCLEAR`" hoặc "các khung HTF mâu thuẫn nhau"; giữ nguyên thì gần như mọi LTF 1m sẽ đứng ngoài (1m thường UNCLEAR; 15m hồi ngược 4h là bình thường). Thêm ngoại lệ chỉ cho chế độ này:
   * Khung chính 1m là khung **vào lệnh**; `currentPhase` / `schematic` / `bias` tổng lấy từ 1h/15m, không suy từ 1m.
   * Luật "schematic `UNCLEAR`" xét trên 1h/15m; "HTF mâu thuẫn" xét 4h với 1h, 15m hồi ngược không tính.
   * Setup: `tf` mặc định `1m`, vùng entry theo cấu trúc 1m; SL sau điểm vô hiệu của tín hiệu 1m (đệm theo ATR, tránh nằm trong nhiễu); TP theo cấu trúc 15m/1h. R:R tối thiểu giữ nguyên. SL đã theo 1m thì không cần `refinedEntry`.
   * `validUntil` nên đặt ngắn (vài giờ) vì setup 1m nhanh cũ.
   * `scenarios`: điểm đầu là nến 1m đóng gần nhất, path đủ dài tới TP (vài giờ).
3. `SPEC.md` mục Auto scan: `primaryTf 1m`, `contextTfs [4h, 1h, 15m]` và ngoại lệ ở trên.
4. Không đổi contract, validator, DB, env, quyền runner.

### Tests / Acceptance

* `tests/autoscanService.test.ts`: LTF nhận `{ primaryTf: '1m', contextTfs: ['4h', '1h', '15m'] }`; thêm test `buildTfPlan` cho bộ khung này ra `4h → 1h → 15m → 1m`, vai trò HTF/HTF/HTF/PRIMARY.
* `npm run typecheck`, `npm run lint`, `npm test`.
* Có hiệu lực sau khi restart `wca-server` (người dùng xác nhận trước khi restart).

### Câu hỏi mở (mặc định trong ngoặc)

1. Ảnh Telegram chỉ 1m có Setup; cần hiện Setup trên cả ảnh 15m cho LTF không? (**Không**, giữ luật chung.)
2. Nới dung sai vùng entry cho LTF? (**Không**, giữ 0.25 ATR 1m; xem số liệu ENTER bị hạ cấp rồi mới chỉnh.)

### Approval Status

❌ Không chọn (25/11/2026), dùng phương án A.
