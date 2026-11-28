// Chạy thử auto scan trên server đang chạy (AUTOSCAN=1): kích hoạt ngay một vòng quét HTF cho mọi lane,
// rồi theo dõi kế hoạch tới khi các lane có kết quả (hoặc hết thời gian).
// Dùng: npx tsx --env-file-if-exists=.env scripts/autoscan-run.ts [--watch-min 20] [--plans-only]
import fs from 'node:fs';
import path from 'node:path';
import type { AutoPlan } from '@wca/shared';
import { config } from '../apps/server/src/config.ts';
import { fromRoot } from '../apps/server/src/paths.ts';

const args = process.argv.slice(2);
const base = `http://127.0.0.1:${config.port}`;
const watchMin = Number(args[args.indexOf('--watch-min') + 1]) || 20;
const token = fs.readFileSync(path.join(fromRoot('data'), 'internal-token'), 'utf8').trim();

async function plans(): Promise<AutoPlan[]> {
  const res = await fetch(`${base}/api/autoscan/plans?days=1`);
  if (!res.ok) throw new Error(`GET plans: HTTP ${res.status}`);
  return ((await res.json()) as { plans: AutoPlan[] }).plans;
}

function show(list: AutoPlan[]): void {
  for (const p of list) {
    const trig = p.triggers.map(t => `${t.role === 'INVALIDATION' ? '✖' : '•'} ${t.kind} ${t.low}${t.high !== t.low ? `–${t.high}` : ''} ${t.closeTf ?? ''} ${t.side ?? ''} [${t.status}]`).join('\n    ');
    console.log(`#${p.id} ${p.laneId} ${p.symbol} ${p.status} ${p.decision ?? ''} · HTF ${p.htfAnalysisId.slice(0, 8)} · LTF ${p.ltfRuns}${p.note ? ` · ${p.note}` : ''}${trig ? `\n    ${trig}` : ''}`);
  }
}

if (args.includes('--plans-only')) {
  show(await plans());
  process.exit(0);
}

const before = new Set((await plans()).map(p => p.id));
const res = await fetch(`${base}/internal/autoscan/scan`, { method: 'POST', headers: { 'x-wca-token': token } });
if (!res.ok) throw new Error(`Không kích hoạt được: HTTP ${res.status} ${await res.text()}`);
const t0 = Date.now();
console.log(`Đã kích hoạt quét HTF lúc ${new Date(t0).toISOString()}, theo dõi tối đa ${watchMin} phút…`);
for (;;) {
  const mine = (await plans()).filter(p => !before.has(p.id));
  if (mine.length && mine.every(p => p.status !== 'PENDING')) {
    show(mine);
    break;
  }
  if (Date.now() - t0 > watchMin * 60_000) {
    console.log('Hết thời gian theo dõi; trạng thái hiện tại:');
    show(mine);
    break;
  }
  await new Promise(r => setTimeout(r, 15_000));
}
