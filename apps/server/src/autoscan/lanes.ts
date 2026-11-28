import { isRunnerId, type RunnerId } from '@wca/shared';

// Lane = một runner (+ model) chạy độc lập trong auto scan: kế hoạch, trigger, phân tích LTF, alert riêng.

export interface AutoLane {
  /** Khoá DB + tag hiển thị, vd `claude`, `agy-argon-medium`. */
  id: string;
  runner: RunnerId;
  model?: string;
}

const MODEL_RE = /^[\w.:/-]{1,80}$/;

/** Rút gọn tên model cho id lane: bỏ tiền tố `gemini-4-` / `claude-`, chỉ giữ [a-z0-9-]. */
export function laneIdOf(runner: RunnerId, model?: string): string {
  const base = runner === 'claude-code' ? 'claude' : runner;
  if (!model) return base;
  const short = model
    .toLowerCase()
    .replace(/^gemini-[\d.]+-/, '')
    .replace(/^claude-/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return short ? `${base}-${short}` : base;
}

/**
 * `AUTOSCAN_LANES=claude-code,agy:gemini-4-argon-medium` → lane. Runner không bật / sai cú pháp / trùng id → bỏ, ghi vào `errors`.
 */
export function parseLanes(raw: string, enabled: readonly RunnerId[]): { lanes: AutoLane[]; errors: string[] } {
  const lanes: AutoLane[] = [];
  const errors: string[] = [];
  for (const part of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    const idx = part.indexOf(':');
    const runner = idx < 0 ? part : part.slice(0, idx);
    const model = idx < 0 ? undefined : part.slice(idx + 1).trim() || undefined;
    if (!isRunnerId(runner)) {
      errors.push(`lane "${part}": runner không hợp lệ`);
      continue;
    }
    if (!enabled.includes(runner)) {
      errors.push(`lane "${part}": runner ${runner} không nằm trong AGENT_RUNNERS`);
      continue;
    }
    if (model && !MODEL_RE.test(model)) {
      errors.push(`lane "${part}": tên model không hợp lệ`);
      continue;
    }
    const id = laneIdOf(runner, model);
    if (lanes.some(l => l.id === id)) {
      errors.push(`lane "${part}": trùng lane ${id}`);
      continue;
    }
    lanes.push({ id, runner, ...(model ? { model } : {}) });
  }
  return { lanes, errors };
}
