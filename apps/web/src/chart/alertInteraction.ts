// Logic thuần cho tương tác chuột với line alert giá: trúng line, ngưỡng kéo, toạ độ khi kéo.

/** Khoảng cách tối đa (px) từ con trỏ tới line để coi là trỏ đúng line. */
export const ALERT_HIT_PX = 5;
/** Di chuyển dọc quá bấy nhiêu px mới tính là kéo (click thường không đổi giá). */
export const ALERT_DRAG_PX = 3;

/** Line gần con trỏ nhất trong ngưỡng; cùng khoảng cách → phần tử đứng trước (alert mới hơn). */
export function hitAlert<T extends { y: number }>(items: readonly T[], y: number, tol = ALERT_HIT_PX): T | null {
  let best: T | null = null;
  let bestDist = tol;
  for (const it of items) {
    const d = Math.abs(it.y - y);
    if (d < bestDist || (best === null && d === bestDist)) {
      best = it;
      bestDist = d;
    }
  }
  return best;
}

export function isDragging(startY: number, y: number): boolean {
  return Math.abs(y - startY) > ALERT_DRAG_PX;
}

/** Giữ toạ độ trong khung giá. */
export function clampY(y: number, paneHeight: number): number {
  return Math.min(Math.max(y, 0), Math.max(paneHeight, 0));
}

/** Làm tròn giá theo số lẻ của mã; không hợp lệ / ≤ 0 → null. */
export function roundAlertPrice(price: number | null, precision: number): number | null {
  if (price === null || !Number.isFinite(price)) return null;
  const p = Number(price.toFixed(precision));
  return p > 0 ? p : null;
}
