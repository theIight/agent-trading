// Nhận diện lỗi hết hạn mức / rate limit của runner từ thông báo lỗi (Claude Code, agy/Gemini) và đọc giờ mở lại nếu có.

const LIMIT_RE =
  /usage limit|hit your limit|limit reached|rate[ _-]?limit|\b429\b|too many requests|resource[_ ]exhausted|quota (?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|overloaded/i;

/** Quá tải tạm thời (không có giờ mở lại) → thử lại sau 10 phút. */
export const OVERLOADED_PAUSE_MS = 10 * 60_000;

export interface RateLimitInfo {
  /** Giờ mở lại (ms) nếu đọc được. */
  resetAt?: number;
}

/** Offset (ms) của múi giờ `tz` tại thời điểm `utcMs` (giờ địa phương − UTC). Múi giờ sai → null. */
function tzOffsetMs(utcMs: number, tz: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(utcMs));
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return asUtc - Math.floor(utcMs / 1000) * 1000;
  } catch {
    return null;
  }
}

/** Lần kế tiếp (sau `nowMs`) của giờ `h:m` theo múi giờ `tz` (thiếu = múi giờ máy). */
export function nextLocalTime(nowMs: number, h: number, m: number, tz?: string): number | null {
  const zone = tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const off = tzOffsetMs(nowMs, zone);
  if (off === null) return null;
  const local = new Date(nowMs + off);
  let cand = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, m) - off;
  if (cand <= nowMs) cand += 86_400_000;
  // Đổi giờ mùa hè giữa chừng: hiệu chỉnh theo offset tại thời điểm ứng viên.
  const off2 = tzOffsetMs(cand, zone);
  if (off2 !== null && off2 !== off) cand += off - off2;
  return cand;
}

function parseReset(text: string, nowMs: number): number | undefined {
  // Claude cũ: "Claude AI usage limit reached|1795030000"
  const epoch = /\|\s*(\d{10})(?:\D|$)/.exec(text);
  if (epoch) {
    const ms = Number(epoch[1]) * 1000;
    if (ms > nowMs - 3600_000) return ms;
  }
  // "resets 3pm", "resets at 3:30 am (Asia/Saigon)"
  const at = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?|UTC)\))?/i.exec(text);
  if (at) {
    let h = Number(at[1]);
    const m = at[2] ? Number(at[2]) : 0;
    const ap = at[3]?.toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h < 24 && m < 60 && (ap || at[2])) {
      const ms = nextLocalTime(nowMs, h, m, at[4]);
      if (ms !== null) return ms;
    }
  }
  // "retry after 30s", "retry in 5 minutes", "try again in 2h"
  const rel = /(?:retry|try again)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hours?)\b/i.exec(text);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult = unit.startsWith('h') ? 3600_000 : unit.startsWith('m') ? 60_000 : 1000;
    return nowMs + n * mult;
  }
  return undefined;
}

/** Lỗi có phải hết hạn mức / rate limit không; có thì kèm giờ mở lại (nếu đọc được). */
export function detectRateLimit(error: string | undefined, nowMs = Date.now()): RateLimitInfo | null {
  if (!error || !LIMIT_RE.test(error)) return null;
  const resetAt = parseReset(error, nowMs);
  if (resetAt !== undefined) return { resetAt };
  // Quá tải tạm thời (529 overloaded) thường hết sau vài phút.
  return /overloaded/i.test(error) && !/limit|quota|exhausted|429/i.test(error) ? { resetAt: nowMs + OVERLOADED_PAUSE_MS } : {};
}
