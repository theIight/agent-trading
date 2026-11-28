import { describe, expect, it } from 'vitest';
import { decodeSample, encodeSample } from '../apps/server/src/orderflow/sampleCodec.ts';
import type { BookSample } from '../apps/server/src/orderflow/localBook.ts';

const btc: BookSample = {
  t: 1_795_879_652,
  mid: 59291.35,
  bids: [[34000, 12.824], [35000, 50.253], [59280, 0.001], [59290, 3.5]],
  asks: [[59300, 1.25], [59310, 0.007], [90000, 1234.567]],
  coverLow: 58000.12,
  coverHigh: 61000,
};

describe('sampleCodec', () => {
  it('round-trip BTC (bucket 10, qty 3 chữ số)', () => {
    const enc = encodeSample(btc);
    expect(enc[0]).toBe(2);
    expect(decodeSample(enc)).toEqual(btc);
  });

  it('round-trip giá lẻ (coin bucket 0.0002 / 0.001, XAU bucket 1)', () => {
    const coin: BookSample = {
      t: 1, mid: 0.9645,
      bids: [[0.936, 13145.3], [0.937, 13448.8], [0.9644, 0.1]],
      asks: [[0.9646, 7], [0.9702, 29841.4]],
    };
    const sui: BookSample = { t: 2, mid: 3.1234, bids: [[3.1232, 100], [3.1234, 5]], asks: [[3.1236, 1e6]] };
    const xau: BookSample = { t: 3, mid: 4012.5, bids: [[4000, 1.5], [4012, 0.25]], asks: [[4013, 12]], coverLow: 3999, coverHigh: 4026 };
    for (const s of [coin, sui, xau]) expect(decodeSample(encodeSample(s))).toEqual(s);
  });

  it('mẫu không có coverLow/coverHigh → decode không thêm trường', () => {
    const s: BookSample = { t: 5, mid: 100, bids: [[99, 1]], asks: [[101, 2]] };
    const d = decodeSample(encodeSample(s));
    expect(d).toEqual(s);
    expect('coverLow' in d).toBe(false);
  });

  it('mẫu rỗng một phía', () => {
    const s: BookSample = { t: 6, mid: 100, bids: [], asks: [[101, 2]] };
    expect(decodeSample(encodeSample(s))).toEqual(s);
  });

  it('đọc mẫu cũ dạng TEXT JSON', () => {
    expect(decodeSample(JSON.stringify(btc))).toEqual(btc);
  });

  it('đọc từ Uint8Array (không phải Buffer)', () => {
    const enc = encodeSample(btc);
    expect(decodeSample(new Uint8Array(enc))).toEqual(btc);
  });

  it('phiên bản lạ → báo lỗi', () => {
    expect(() => decodeSample(Buffer.from([9, 1, 2]))).toThrow(/phiên bản/);
  });

  it('nhỏ hơn JSON nhiều lần trên sổ lệnh dày', () => {
    const levels = (from: number, n: number, step: number): [number, number][] =>
      Array.from({ length: n }, (_, i) => [from + i * step, Math.round(((i * 7919) % 5000) + 1) / 1000]);
    const s: BookSample = { t: 7, mid: 60000, bids: levels(30000, 1500, 10), asks: levels(60010, 1500, 10) };
    const enc = encodeSample(s);
    expect(decodeSample(enc)).toEqual(s);
    expect(enc.length * 4).toBeLessThan(JSON.stringify(s).length);
  });
});
