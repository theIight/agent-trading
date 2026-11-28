import fs from 'node:fs';
import path from 'node:path';
import { nextScanAt } from '../autoscan/triggerLogic.ts';
import type { Db } from './index.ts';

// Sao lưu DB chính (schema `main`, không gồm DB order flow) mỗi ngày bằng SQLite online backup → `app-YYYYMMDD.db`.

const NAME_RE = /^app-(\d{8})\.db$/;
const DAY_MS = 86_400_000;

/** Tên file sao lưu theo ngày UTC. */
export function backupFileName(nowMs: number): string {
  return `app-${new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, '')}.db`;
}

/** File sao lưu cần xoá để chỉ giữ `keep` bản mới nhất. */
export function backupsToDelete(names: readonly string[], keep: number): string[] {
  const ours = names.filter(n => NAME_RE.test(n)).sort();
  return ours.slice(0, Math.max(0, ours.length - Math.max(1, keep)));
}

/** Bản sao lưu mới nhất đã cũ hơn 24h (hoặc chưa có) → cần chạy bù lúc khởi động. */
export function needsCatchUp(names: readonly string[], nowMs: number): boolean {
  const days = names.map(n => NAME_RE.exec(n)?.[1]).filter((d): d is string => Boolean(d)).sort();
  const last = days.at(-1);
  if (!last) return true;
  const lastMs = Date.UTC(Number(last.slice(0, 4)), Number(last.slice(4, 6)) - 1, Number(last.slice(6, 8)));
  // Tên chỉ có ngày: coi bản đó tạo cuối ngày để không chạy bù khi vừa sao lưu hôm qua.
  return nowMs - (lastMs + DAY_MS) > DAY_MS;
}

export interface DbBackupOptions {
  db: Db;
  dir: string;
  keep: number;
  /** Phút trong ngày (UTC) chạy sao lưu. */
  minuteUtc: number;
  /** Trễ trước khi chạy bù lúc khởi động (ms). */
  catchUpDelayMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
  notify?: (text: string) => Promise<unknown> | void;
}

export class DbBackup {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<string | null> | null = null;

  constructor(private readonly opts: DbBackupOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private list(): string[] {
    try {
      return fs.readdirSync(this.opts.dir);
    } catch {
      return [];
    }
  }

  start(): () => void {
    const catchUp = needsCatchUp(this.list(), this.now());
    this.schedule(catchUp ? this.now() + (this.opts.catchUpDelayMs ?? 60_000) : nextScanAt(this.now(), this.opts.minuteUtc));
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Đợi lần sao lưu đang chạy (nếu có) xong. */
  async idle(): Promise<void> {
    await this.running;
  }

  private schedule(atMs: number): void {
    this.stop();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce().finally(() => this.schedule(nextScanAt(this.now(), this.opts.minuteUtc)));
    }, Math.max(0, atMs - this.now()));
    this.timer.unref?.();
  }

  /** Sao lưu ngay; trả đường dẫn file hoặc null khi lỗi (không throw). */
  runOnce(): Promise<string | null> {
    this.running ??= this.doBackup().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doBackup(): Promise<string | null> {
    const { dir, db } = this.opts;
    const file = path.join(dir, backupFileName(this.now()));
    const tmp = `${file}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.rmSync(tmp, { force: true });
      const started = Date.now();
      await db.backup(tmp); // mặc định chỉ schema main (không gồm DB order flow đã ATTACH)
      fs.renameSync(tmp, file);
      for (const old of backupsToDelete(this.list(), this.opts.keep)) fs.rmSync(path.join(dir, old), { force: true });
      const mb = (fs.statSync(file).size / 1048576).toFixed(1);
      this.opts.log?.(`[backup] ${path.basename(file)} (${mb}MB, ${Date.now() - started}ms)`);
      return file;
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* thư mục đích hỏng: không có gì để dọn */
      }
      const msg = `[backup] lỗi sao lưu DB: ${(err as Error).message}`;
      this.opts.log?.(msg);
      try {
        await this.opts.notify?.(msg);
      } catch {
        /* bỏ qua lỗi gửi thông báo */
      }
      return null;
    }
  }
}
