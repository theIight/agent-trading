// Lịch sử hoàn tác / làm lại cho hình vẽ của 1 symbol: stack snapshot danh sách hình (thuần, có test).

import type { Drawing } from './model.ts';

/** Số bước hoàn tác tối đa mỗi symbol. */
export const MAX_HISTORY = 100;

export interface DrawingHistory {
  past: readonly (readonly Drawing[])[];
  future: readonly (readonly Drawing[])[];
}

export const emptyHistory = (): DrawingHistory => ({ past: [], future: [] });

/** Ghi trạng thái trước thao tác; thao tác mới xoá nhánh làm lại. */
export function pushHistory(h: DrawingHistory, before: readonly Drawing[], max = MAX_HISTORY): DrawingHistory {
  return { past: [...h.past, before].slice(-max), future: [] };
}

/** Hoàn tác: trả danh sách mới + lịch sử mới; không có bước → null. */
export function undoHistory(h: DrawingHistory, current: readonly Drawing[]): { list: readonly Drawing[]; history: DrawingHistory } | null {
  const list = h.past.at(-1);
  if (!list) return null;
  return { list, history: { past: h.past.slice(0, -1), future: [...h.future, current] } };
}

/** Làm lại: ngược với `undoHistory`. */
export function redoHistory(h: DrawingHistory, current: readonly Drawing[]): { list: readonly Drawing[]; history: DrawingHistory } | null {
  const list = h.future.at(-1);
  if (!list) return null;
  return { list, history: { past: [...h.past, current], future: h.future.slice(0, -1) } };
}
