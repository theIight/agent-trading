import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../apps/server/src/app.ts';
import { config } from '../apps/server/src/config.ts';
import { openDb } from '../apps/server/src/db/index.ts';
import type { AgentRunner } from '../apps/server/src/runner/types.ts';

const fake = (id: 'claude-code' | 'agy'): AgentRunner => ({
  id, label: id, supportsScreenshot: false, supportsBookmap: false,
  availability: () => ({ available: true }), listModels: async () => [],
  run: async () => ({ ok: false, error: 'smoke' }),
});

it('app khởi động với AUTOSCAN=1, API trả cấu hình/kế hoạch/thống kê', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wca-smoke-'));
  const { app } = await buildApp({
    config: { ...config, autoscan: true, telegramBotToken: undefined, telegramChatId: undefined, volAggSymbols: [], liqSymbols: [] },
    db: openDb(':memory:'), runners: [fake('claude-code'), fake('agy')], logger: false, dataDir, orderflow: false, priceAlerts: false,
  });
  const cfg = (await app.inject({ method: 'GET', url: '/api/autoscan/config' })).json();
  expect(cfg).toMatchObject({ enabled: true, symbols: ['BTCUSDT'], lanes: [{ id: 'claude' }, { id: 'agy-argon-medium', model: 'gemini-4-argon-medium' }], scanTimeUtc: '00:02' });
  const scan = await app.inject({ method: 'POST', url: '/internal/autoscan/scan', remoteAddress: '127.0.0.1', headers: { 'x-wca-token': fs.readFileSync(path.join(dataDir, 'internal-token'), 'utf8') } });
  expect(scan.statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/internal/autoscan/scan', remoteAddress: '127.0.0.1' })).statusCode).toBe(403);
  const plans = (await app.inject({ method: 'GET', url: '/api/autoscan/plans?days=1' })).json().plans;
  expect(plans.length).toBeGreaterThanOrEqual(2);
  const stats = (await app.inject({ method: 'GET', url: '/api/autoscan/stats' })).json();
  expect(stats.lanes.map((l: { laneId: string }) => l.laneId)).toEqual(['claude', 'agy-argon-medium']);
  await app.close();
});
