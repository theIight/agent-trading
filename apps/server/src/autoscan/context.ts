import type { AnalysisResult, AutoTrigger, WatchPlan } from '@wca/shared';

// Khối "Bối cảnh khung lớn" cho phân tích LTF (ltf-followup): server dựng từ kết quả HTF đã validate.

export const FOLLOWUP_CONTEXT_MAX = 1500;

const fmt = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: x >= 1000 ? 1 : x >= 1 ? 3 : 6 });
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function describeTrigger(t: Pick<AutoTrigger, 'kind' | 'low' | 'high' | 'closeTf' | 'side'>): string {
  const where =
    t.kind === 'ZONE_TOUCH'
      ? `chạm vùng ${t.low === t.high ? fmt(t.low) : `${fmt(t.low)}–${fmt(t.high)}`}`
      : `nến ${t.closeTf ?? '1h'} đóng ${t.kind === 'CLOSE_ABOVE' ? 'trên' : 'dưới'} ${fmt(t.low)}`;
  return t.side ? `${where} (${t.side})` : where;
}

/**
 * Chuỗi ≤ FOLLOWUP_CONTEXT_MAX ký tự: kết luận HTF, range/mức chính, trigger đã kích hoạt, điều kiện huỷ.
 * `trigger` null = ANALYZE_NOW (phân tích ngay sau quét).
 */
export function buildFollowupContext(
  htf: Pick<AnalysisResult, 'bias' | 'currentPhase' | 'schematic' | 'confidence' | 'summary' | 'topDown' | 'ranges' | 'levels' | 'asOf'> & { watchPlan?: WatchPlan },
  trigger: (Pick<AutoTrigger, 'kind' | 'low' | 'high' | 'closeTf' | 'side' | 'note'> & { firedPrice?: number }) | null,
): string {
  const wp = htf.watchPlan;
  const head = [
    `Kết luận HTF (giá lúc ${new Date(htf.asOf * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC): ${htf.bias} · pha ${htf.currentPhase ?? '?'} · ${htf.schematic} · tin cậy ${Math.round(htf.confidence * 100)}%.`,
    `Từng khung: ${htf.topDown.map(s => `${s.tf} ${s.bias}${s.phase ? `/${s.phase}` : ''}`).join(' → ')}.`,
  ];
  const trig = trigger
    ? [`Lý do chạy: ${describeTrigger(trigger)}${trigger.firedPrice !== undefined ? ` tại ${fmt(trigger.firedPrice)}` : ''}.${trigger.note ? ` Ghi chú HTF: ${clip(trigger.note, 220)}` : ''}`]
    : [`Lý do chạy: HTF chọn ANALYZE_NOW — ${clip(wp?.reason ?? '', 220)}`];
  const ranges = htf.ranges.slice(0, 2).map(r => `${r.label} ${r.tf} ${fmt(r.bottom)}–${fmt(r.top)}${r.creek ? ` creek ${fmt(r.creek)}` : ''}${r.ice ? ` ice ${fmt(r.ice)}` : ''}`);
  const levels = htf.levels.slice(0, 5).map(l => `${l.kind}${l.tf ? ` ${l.tf}` : ''} ${fmt(l.price)}`);
  const struct = [...(ranges.length ? [`Range: ${ranges.join('; ')}.`] : []), ...(levels.length ? [`Mức: ${levels.join('; ')}.`] : [])];
  const inv = wp?.invalidations.length
    ? [`Huỷ kế hoạch khi: ${wp.invalidations.map(i => `nến ${i.closeTf} đóng ${i.kind === 'CLOSE_ABOVE' ? 'trên' : 'dưới'} ${fmt(i.price)}`).join('; ')}.`]
    : [];
  const fixed = [...head, ...trig, ...struct, ...inv].join('\n');
  const room = FOLLOWUP_CONTEXT_MAX - fixed.length - 12;
  const summary = room > 80 ? `\nTóm tắt HTF: ${clip(htf.summary, room)}` : '';
  return clip(fixed + summary, FOLLOWUP_CONTEXT_MAX);
}
