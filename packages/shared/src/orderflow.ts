// Heatmap sổ lệnh (liquidity heatmap): khối lượng lệnh chờ trung bình theo bucket giá × cột thời gian.

/** Độ dài lịch sử tối đa của heatmap sổ lệnh (giờ): 30 ngày; khung nhỏ bị giới hạn bởi số cột. */
export const BOOK_HEATMAP_HOURS = 720;
/** Số cột tối đa một heatmap. */
export const BOOK_HEATMAP_MAX_COLS = 720;
/** Mức giá vắng khỏi sổ lệnh quá bấy nhiêu giây thì thôi kéo dài sang phải. */
export const BOOK_HEAT_LIVE_GRACE_SEC = 30;
/** Mẫu sổ lệnh mới nhất cũ hơn bấy nhiêu giây (collector mất dữ liệu) → bỏ hẳn phần kéo dài. */
export const BOOK_HEAT_LIVE_MAX_AGE_SEC = 60;

export interface BookHeatmap {
  symbol: string;
  /** Độ dài mỗi cột (giây) = độ dài nến khung đang xem (≥ 60). */
  colSec: number;
  /** Bucket giá nguồn (BTC 10, vàng 1). */
  bucket: number;
  /** Unix giây mở cột, tăng dần. */
  cols: number[];
  /** Basis (nguồn − chart) của từng cột: giá chart của ô = ix × bucket − shift[i]. */
  shift: number[];
  /** data[i] = phẳng [ix, qty, ix, qty, ...]; giá nguồn ô = ix × bucket; qty theo đơn vị nguồn. */
  data: number[][];
  /** Đơn vị khối lượng (BTC, oz). */
  unit: string;
  /** Cột cuối là cột đang chạy (chưa đóng). */
  partialLast: boolean;
  asOf: number;
  /** Sổ lệnh còn hiện hữu, vẽ kéo dài sang phải cột cuối. Thiếu = không kéo dài. */
  live?: BookHeatLive;
}

/**
 * Mức giá còn lệnh trong `graceSec` giây gần nhất (tính tới mẫu sổ lệnh mới nhất `t`).
 * `data` phẳng [ix, qty, lastSeen, ...]: qty = khối lượng ở mẫu gần nhất có mặt, lastSeen = Unix giây mẫu đó.
 * Giá chart = ix × bucket − shift (basis hiện tại).
 */
export interface BookHeatLive {
  t: number;
  shift: number;
  graceSec: number;
  data: number[];
}

/**
 * Số chữ số thập phân đủ cho giá cỡ `ref` (~6 chữ số có nghĩa, tối thiểu 2, tối đa 10):
 * BTC/ETH/BNB/vàng 2, SOL 3, LINK 4, NEAR 5, SUI/XRP 6. Thay cho làm tròn cố định 2 chữ số kiểu BTC.
 */
export function priceDecimals(ref: number): number {
  const a = Math.abs(ref);
  if (!Number.isFinite(a) || a === 0) return 2;
  return Math.min(10, Math.max(2, 5 - Math.floor(Math.log10(a))));
}

/** Làm tròn giá theo độ lớn của `ref` (mặc định chính nó); hiệu giá (basis, chênh lệch) truyền `ref` = giá tham chiếu. */
export function roundPrice(x: number, ref = x): number {
  const k = 10 ** priceDecimals(ref);
  return Math.round(x * k) / k;
}

/** Cận dưới bucket giá, không lệch do sai số dấu phẩy động (0.7702 / 0.0002 → 3851, không phải 3850.9999…). */
export function bucketFloor(price: number, bucket: number): number {
  return Number((Math.floor(price / bucket + 1e-9) * bucket).toPrecision(12));
}

/** Bỏ nhiễu dấu phẩy động của phép cộng/nhân giá (0.7702 + 0.0002 → 0.7704). */
export function cleanPrice(x: number): number {
  return Number(x.toPrecision(12));
}
