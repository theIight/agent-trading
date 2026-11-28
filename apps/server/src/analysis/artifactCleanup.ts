import fs from 'node:fs';
import path from 'node:path';
import type { AnalysisStatus } from '@wca/shared';

// Dọn file tạm của phân tích trong `data/screenshots` (`<id>.png`, `<id>-orderflow.json`, `<id>-bookmap*.{json,png,…}`).
// Các file này chỉ được agent đọc trong lúc chạy job (qua `/internal/analyses/:id/*`); ảnh kết quả đã gửi Telegram.

const ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[-.]|$)/i;

export interface ArtifactEntry {
  name: string;
  mtimeMs: number;
}

/** id phân tích từ tên file; tên lạ → null (không đụng tới). */
export function artifactId(name: string): string | null {
  return ID_RE.exec(name)?.[1] ?? null;
}

/**
 * File cần xoá: tên đúng dạng `<uuid>…`, cũ hơn `retainH` giờ, phân tích không còn chạy
 * (DONE / FAILED / CANCELED hoặc đã bị xoá khỏi DB). `retainH <= 0` → không xoá gì.
 */
export function staleArtifacts(
  entries: readonly ArtifactEntry[],
  statusOf: (id: string) => AnalysisStatus | null,
  nowMs: number,
  retainH: number,
): string[] {
  if (!(retainH > 0)) return [];
  const cutoff = nowMs - retainH * 3_600_000;
  return entries
    .filter(e => {
      if (e.mtimeMs >= cutoff) return false;
      const id = artifactId(e.name);
      return id !== null && statusOf(id) !== 'RUNNING';
    })
    .map(e => e.name);
}

export interface ArtifactCleanerOptions {
  dir: string;
  retainH: number;
  statusOf: (id: string) => AnalysisStatus | null;
  intervalMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Chạy dọn lúc khởi động và mỗi giờ. */
export class ArtifactCleaner {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: ArtifactCleanerOptions) {}

  start(): () => void {
    if (!(this.opts.retainH > 0)) return () => {};
    this.runOnce();
    this.timer = setInterval(() => this.runOnce(), this.opts.intervalMs ?? 3_600_000);
    this.timer.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    };
  }

  /** Xoá file cũ; trả số file đã xoá. Lỗi từng file bỏ qua. */
  runOnce(): number {
    const { dir } = this.opts;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    const entries: ArtifactEntry[] = [];
    for (const name of names) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) entries.push({ name, mtimeMs: st.mtimeMs });
      } catch {
        /* file vừa bị xoá */
      }
    }
    const stale = staleArtifacts(entries, this.opts.statusOf, this.opts.now?.() ?? Date.now(), this.opts.retainH);
    let removed = 0;
    let bytes = 0;
    for (const name of stale) {
      const file = path.join(dir, name);
      try {
        bytes += fs.statSync(file).size;
        fs.rmSync(file);
        removed++;
      } catch {
        /* bỏ qua */
      }
    }
    if (removed) this.opts.log?.(`[cleanup] xoá ${removed} file phân tích cũ trong ${path.basename(dir)} (${(bytes / 1048576).toFixed(1)}MB)`);
    return removed;
  }
}
