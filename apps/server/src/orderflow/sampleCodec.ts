import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { BookSample } from './localBook.ts';

// Mã hoá mẫu sổ lệnh lưu SQLite (`book_samples.data`).
// v2 (BLOB): byte 0 = 0x02, phần còn lại = deflateRaw(JSON [t, mid, coverLow, coverHigh, pd, qd, bids, asks]),
//   pd / qd = số chữ số thập phân của giá / khối lượng; bids / asks = dãy phẳng [Δgiá, qty, …] dạng số nguyên
//   (giá × 10^pd, delta so với mức trước; qty × 10^qd). Mẫu cũ (TEXT JSON) vẫn đọc được.

const V2 = 0x02;
const MAX_DECIMALS = 8;

/** Số chữ số thập phân nhỏ nhất (≤ 8) biểu diễn đúng mọi giá trị. */
function decimalsOf(values: Iterable<number>): number {
  let d = 0;
  for (const v of values) {
    while (d < MAX_DECIMALS) {
      const k = 10 ** d;
      if (Math.round(v * k) / k === v) break;
      d++;
    }
    if (d === MAX_DECIMALS) break;
  }
  return d;
}

function flatten(levels: [number, number][], pk: number, qk: number): number[] {
  const out: number[] = new Array(levels.length * 2);
  let prev = 0;
  for (let i = 0; i < levels.length; i++) {
    const p = Math.round(levels[i]![0] * pk);
    out[2 * i] = p - prev;
    out[2 * i + 1] = Math.round(levels[i]![1] * qk);
    prev = p;
  }
  return out;
}

function unflatten(flat: number[], pk: number, qk: number): [number, number][] {
  const out: [number, number][] = new Array(flat.length / 2);
  let p = 0;
  for (let i = 0; i < out.length; i++) {
    p += flat[2 * i]!;
    out[i] = [p / pk, flat[2 * i + 1]! / qk];
  }
  return out;
}

export function encodeSample(s: BookSample): Buffer {
  const pd = decimalsOf((function* () {
    for (const l of s.bids) yield l[0];
    for (const l of s.asks) yield l[0];
  })());
  const qd = decimalsOf((function* () {
    for (const l of s.bids) yield l[1];
    for (const l of s.asks) yield l[1];
  })());
  const pk = 10 ** pd;
  const qk = 10 ** qd;
  const body = JSON.stringify([s.t, s.mid, s.coverLow ?? null, s.coverHigh ?? null, pd, qd, flatten(s.bids, pk, qk), flatten(s.asks, pk, qk)]);
  const z = deflateRawSync(body);
  const out = Buffer.allocUnsafe(z.length + 1);
  out[0] = V2;
  z.copy(out, 1);
  return out;
}

type V2Body = [number, number, number | null, number | null, number, number, number[], number[]];

export function decodeSample(data: Buffer | Uint8Array | string): BookSample {
  if (typeof data === 'string') return JSON.parse(data) as BookSample;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf[0] !== V2) throw new Error(`book_samples: phiên bản mã hoá không hỗ trợ (${buf[0]})`);
  const [t, mid, coverLow, coverHigh, pd, qd, bids, asks] = JSON.parse(inflateRawSync(buf.subarray(1)).toString('utf8')) as V2Body;
  const pk = 10 ** pd;
  const qk = 10 ** qd;
  const s: BookSample = { t, mid, bids: unflatten(bids, pk, qk), asks: unflatten(asks, pk, qk) };
  if (coverLow !== null) s.coverLow = coverLow;
  if (coverHigh !== null) s.coverHigh = coverHigh;
  return s;
}
