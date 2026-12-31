import { EventEmitter } from 'node:events';
import { chartAlertUserNote, type Candle, type ChartAlert, type ProgressEvent } from '@wca/shared';
import type { ChartAlertRepo } from './chartAlertRepo.ts';
import { checkCandles, checkFrom, floorMinute, isPriceHit, type WatchedChartAlert } from './chartAlertLogic.ts';
import type { PriceFeed } from './priceFeed.ts';
import type { GetKlinesOptions } from '../market/klineService.ts';
import type { SendOptions } from '../notify/telegramClient.ts';
import { escapeHtml, fmtTime } from '../notify/telegramFormat.ts';

// Canh alert giá thủ công: giá realtime (PriceFeed nếu symbol có, không thì lấy giá mỗi vài giây)
// + lưới an toàn mỗi phút trên nến 1m đã đóng (bắt râu nến, mất kết nối, kiểm bù sau restart).

export interface ChartAlertSender {
  sendMessage(chatId: string, text: string, send?: SendOptions): Promise<unknown>;
}

export interface ChartAlertWatcherOptions {
  repo: ChartAlertRepo;
  priceFeed?: PriceFeed;
  /** Thiếu → chỉ canh qua `priceFeed` (test). */
  klines?: { getKlines(opts: GetKlinesOptions): Promise<{ candles: Candle[]; source?: string }> };
  sender?: ChartAlertSender | null;
  telegramChatId?: string;
  telegramThreadId?: number;
  timeZone?: string;
  cooldownSec?: number;
  /** Chu kỳ lấy giá của symbol không có feed (ms); lớn hơn cache nến trong RAM (5s) để luôn lấy giá mới. */
  pollMs?: number;
  /** Trễ sau khi đóng nến 1m (ms). */
  checkDelayMs?: number;
  /** Kiểm bù tối đa bấy nhiêu giờ nến 1m sau restart. */
  catchUpH?: number;
  /** unix giây. */
  now?: () => number;
  log?: (msg: string) => void;
}

/** Giá trước đó cũ hơn lúc đặt mức quá bấy nhiêu giây → không dùng để xét cắt mức. */
const STALE_PREV_SEC = 15;
/** Nến chạm đóng cách hiện tại quá bấy nhiêu giây → báo bù, ghi rõ giờ chạm. */
const LATE_SEC = 90;
const ERROR_LOG_SEC = 600;

export class ChartAlertWatcher {
  private readonly bus = new EventEmitter();
  private stopped = true;
  private feeds = new Map<string, () => void>();
  private lastPrices = new Map<string, { price: number; at: number }>();
  private errorLoggedAt = new Map<string, number>();
  private cooldownSec: number;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private polling: Promise<void> | null = null;
  private checking: Promise<void> | null = null;

  constructor(private readonly opts: ChartAlertWatcherOptions) {
    this.bus.setMaxListeners(100);
    this.cooldownSec = opts.cooldownSec ?? 60;
  }

  private get nowSec(): number {
    return (this.opts.now ?? (() => Math.floor(Date.now() / 1000)))();
  }

  start(): () => void {
    if (!this.stopped) return () => {};
    this.stopped = false;
    // Alert tạo trước khi có canh theo nến: canh từ bây giờ, không báo bù các lần chạm cũ.
    this.opts.repo.armLegacy(this.nowSec);
    this.refreshFeeds();
    if (this.opts.klines) {
      void this.check();
      this.scheduleCheck();
      this.pollTimer = setInterval(() => void this.poll(), this.opts.pollMs ?? 6000);
      this.pollTimer.unref?.();
    }
    return () => this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.pollTimer = null;
    this.checkTimer = null;
    for (const off of this.feeds.values()) off();
    this.feeds.clear();
    this.lastPrices.clear();
  }

  /** Chờ lượt lấy giá / kiểm nến đang chạy (trước khi đóng DB). */
  async idle(): Promise<void> {
    await Promise.all([this.polling, this.checking]);
  }

  subscribe(listener: (e: ProgressEvent) => void): () => void {
    this.bus.on('event', listener);
    return () => this.bus.off('event', listener);
  }

  /** Làm mới feed giá realtime cho các symbol có alert ACTIVE. */
  refreshFeeds(): void {
    if (this.stopped) return;
    const neededSymbols = this.activeSymbols();

    for (const sym of [...this.lastPrices.keys()]) if (!neededSymbols.has(sym)) this.lastPrices.delete(sym);
    if (!this.opts.priceFeed) return;

    // Huỷ symbol không còn alert hoặc không còn nguồn realtime (coin vừa bị tắt order flow)
    for (const [sym, off] of this.feeds.entries()) {
      if (!neededSymbols.has(sym) || !this.opts.priceFeed.has(sym)) {
        off();
        this.feeds.delete(sym);
      }
    }

    // Đăng ký symbol mới
    for (const sym of neededSymbols) {
      if (!this.feeds.has(sym) && this.opts.priceFeed.has(sym)) {
        const off = this.opts.priceFeed.subscribe(sym, (price: number) => {
          this.onPriceTick(sym, price);
        });
        this.feeds.set(sym, off);
      }
    }
  }

  private activeSymbols(): Set<string> {
    return new Set(this.opts.repo.listActive().map(a => a.symbol));
  }

  // ---------- Giá realtime ----------

  /** Xử lý tick giá realtime (từ feed order flow hoặc lấy giá định kỳ). */
  onPriceTick(symbol: string, currentPrice: number): void {
    if (this.stopped) return;
    const now = this.nowSec;
    const prev = this.lastPrices.get(symbol);
    this.lastPrices.set(symbol, { price: currentPrice, at: now });

    for (const alert of this.opts.repo.listWatched(symbol)) {
      const prevPrice = prev && prev.at >= alert.armedAt - STALE_PREV_SEC ? prev.price : undefined;
      if (isPriceHit(alert.price, currentPrice, prevPrice)) this.trigger(alert, currentPrice);
    }
  }

  /** Symbol không có feed: lấy giá mới nhất (close nến 1m đang chạy). Lượt trước chưa xong → bỏ lượt này. */
  poll(): Promise<void> {
    if (!this.opts.klines || this.stopped) return Promise.resolve();
    this.polling ??= this.pollAll().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async pollAll(): Promise<void> {
    const { klines, priceFeed } = this.opts;
    const symbols = [...this.activeSymbols()].filter(s => !priceFeed?.has(s));
    await Promise.all(
      symbols.map(async symbol => {
        try {
          const { candles, source } = await klines!.getKlines({ symbol, tf: '1m', limit: 1 });
          const price = candles.at(-1)?.close;
          // Nguồn lỗi → KlineService trả nến cũ từ cache: không phải giá hiện tại.
          if (price !== undefined && source !== 'cache') this.onPriceTick(symbol, price);
        } catch (err) {
          this.logError(symbol, err as Error);
        }
      }),
    );
  }

  // ---------- Nến 1m đã đóng ----------

  private scheduleCheck(): void {
    if (this.stopped) return;
    const delay = this.opts.checkDelayMs ?? 3000;
    const now = Date.now();
    const next = Math.floor((now - delay) / 60_000) * 60_000 + 60_000 + delay;
    this.checkTimer = setTimeout(() => {
      void this.check();
      this.scheduleCheck();
    }, next - now);
    this.checkTimer.unref?.();
  }

  /** Kiểm nến 1m đã đóng cho mọi alert ACTIVE (gom theo symbol); bù tối đa `catchUpH` giờ. */
  check(): Promise<void> {
    if (!this.opts.klines || this.stopped) return Promise.resolve();
    this.checking ??= this.checkAll().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async checkAll(): Promise<void> {
    await Promise.all([...this.activeSymbols()].map(s => this.checkSymbol(s)));
  }

  private async checkSymbol(symbol: string): Promise<void> {
    try {
      const now = this.nowSec;
      const lastClosed = floorMinute(now) - 60;
      const earliest = Math.min(...this.opts.repo.listWatched(symbol).map(checkFrom));
      const from = Math.max(earliest, floorMinute(now) - (this.opts.catchUpH ?? 6) * 3600);
      if (from > lastClosed) return;
      const limit = Math.min((lastClosed - from) / 60 + 1, 1500);
      const { candles } = await this.opts.klines!.getKlines({ symbol, tf: '1m', limit, closedOnly: true });
      if (this.stopped) return;
      const recent = candles.filter(c => c.time >= from);
      // Đọc lại: trong lúc tải nến alert có thể đã bị dời, xoá hoặc kích hoạt.
      for (const alert of this.opts.repo.listWatched(symbol)) {
        const { hit, checkedUntil } = checkCandles(alert, recent);
        if (checkedUntil !== null) this.opts.repo.setCheckedUntil(alert.id, checkedUntil);
        if (hit) this.trigger(alert, hit.close, hit.time + 60 < this.nowSec - LATE_SEC ? hit.time : undefined);
      }
    } catch (err) {
      this.logError(symbol, err as Error);
    }
  }

  private logError(symbol: string, err: Error): void {
    const now = this.nowSec;
    if (now - (this.errorLoggedAt.get(symbol) ?? -Infinity) < ERROR_LOG_SEC) return;
    this.errorLoggedAt.set(symbol, now);
    this.opts.log?.(`[chart-alert] ${symbol}: không lấy được giá: ${err.message}`);
  }

  // ---------- Báo ----------

  /** `touchedAt`: giờ nến chạm khi báo bù. */
  private trigger(alert: WatchedChartAlert, price: number, touchedAt?: number): void {
    const now = this.nowSec;
    if (alert.type === 'every' && alert.triggeredAt && now - alert.triggeredAt < this.cooldownSec) return;
    // UPDATE … WHERE status = 'ACTIVE': chỉ một đường (tick / nến) báo được loại once.
    const updated = this.opts.repo.markTriggered(alert.id, now, alert.type === 'once');
    if (!updated) return;

    this.opts.log?.(`[chart-alert] ${alert.symbol} chạm alert giá ${alert.price} (giá: ${price}, loại: ${alert.type}${touchedAt !== undefined ? ', báo bù' : ''})`);
    this.bus.emit('event', { kind: 'chart_alert', alert: updated, triggerPrice: price } satisfies ProgressEvent);
    this.notifyTelegram(updated, price, touchedAt);
    if (alert.type === 'once') this.refreshFeeds();
  }

  private notifyTelegram(alert: ChartAlert, triggerPrice: number, touchedAt?: number): void {
    const { sender, telegramChatId, telegramThreadId } = this.opts;
    if (!sender || !telegramChatId) return;

    const typeStr = alert.type === 'once' ? 'Chỉ 1 lần' : 'Mỗi lần';
    const note = chartAlertUserNote(alert);
    const late = touchedAt !== undefined ? `\n🕓 Chạm lúc ${fmtTime(touchedAt * 1000, this.opts.timeZone)} (báo bù)` : '';
    const text = `🔔 <b>${alert.symbol}</b>: Giá đã chạm alert <b>${alert.price}</b> (giá: ${triggerPrice}, loại: ${typeStr})${note ? `\n📝 ${escapeHtml(note)}` : ''}${late}`;

    sender
      .sendMessage(telegramChatId, text, {
        ...(telegramThreadId ? { threadId: telegramThreadId } : {}),
      })
      .catch(err => {
        this.opts.log?.(`[chart-alert] lỗi gửi Telegram: ${(err as Error).message}`);
      });
  }
}
