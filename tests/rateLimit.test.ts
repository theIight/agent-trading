import { describe, expect, it } from 'vitest';
import { detectRateLimit, nextLocalTime, OVERLOADED_PAUSE_MS } from '../apps/server/src/runner/limits.ts';

const NOW = Date.UTC(2026, 10, 19, 1, 0); // 08:00 giờ VN

describe('detectRateLimit', () => {
  it('lỗi thường → null', () => {
    expect(detectRateLimit(undefined)).toBeNull();
    expect(detectRateLimit('Agent kết thúc mà chưa nộp kết quả')).toBeNull();
    expect(detectRateLimit('Quá thời gian 300s')).toBeNull();
    expect(detectRateLimit('giá 94290 chạm vùng')).toBeNull();
  });

  it('Claude: epoch sau dấu |', () => {
    expect(detectRateLimit('Claude AI usage limit reached|1795064400', NOW)).toEqual({ resetAt: 1795064400_000 });
  });

  it('Claude: "resets 3pm (Asia/Saigon)" → lần kế tiếp theo múi giờ', () => {
    const r = detectRateLimit("You've hit your limit · resets 3pm (Asia/Saigon)", NOW);
    expect(r?.resetAt).toBe(Date.UTC(2026, 10, 19, 8, 0)); // 15:00 VN = 08:00 UTC
    const r2 = detectRateLimit('5-hour limit reached ∙ resets 7:30am (Asia/Ho_Chi_Minh)', NOW);
    expect(r2?.resetAt).toBe(Date.UTC(2026, 10, 20, 0, 30)); // 07:30 VN đã qua → ngày mai
  });

  it('Gemini / agy: RESOURCE_EXHAUSTED, 429, retry after', () => {
    expect(detectRateLimit('agy kết thúc: ERROR — 429 RESOURCE_EXHAUSTED: Quota exceeded', NOW)).toEqual({});
    expect(detectRateLimit('Too Many Requests, retry after 90s', NOW)).toEqual({ resetAt: NOW + 90_000 });
    expect(detectRateLimit('rate_limit_error: please try again in 5 minutes', NOW)).toEqual({ resetAt: NOW + 300_000 });
  });

  it('quá tải tạm thời → 10 phút', () => {
    expect(detectRateLimit('overloaded_error: Overloaded', NOW)).toEqual({ resetAt: NOW + OVERLOADED_PAUSE_MS });
  });

  it('nextLocalTime: múi giờ sai → null', () => {
    expect(nextLocalTime(NOW, 15, 0, 'Mars/Base')).toBeNull();
    expect(nextLocalTime(NOW, 0, 0, 'UTC')).toBe(Date.UTC(2026, 10, 20));
  });
});
