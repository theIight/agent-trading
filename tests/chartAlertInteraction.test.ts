import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { describeChartAlert, type ChartAlert } from '@wca/shared';
import { openDb } from '../apps/server/src/db/index.ts';
import { ChartAlertRepo } from '../apps/server/src/alerts/chartAlertRepo.ts';
import { ChartAlertWatcher } from '../apps/server/src/alerts/chartAlertWatcher.ts';
import { registerChartAlertRoutes } from '../apps/server/src/routes/chartAlerts.ts';
import { clampY, hitAlert, isDragging, roundAlertPrice } from '../apps/web/src/chart/alertInteraction.ts';

const base = { symbol: 'BTCUSDT', price: 100, type: 'once' as const, color: '#f59e0b', opacity: 1 };

describe('hitAlert', () => {
  const items = [{ id: 'a', y: 100 }, { id: 'b', y: 106 }];
  it('trong ngưỡng 5px lấy line gần nhất, ngoài ngưỡng → null', () => {
    expect(hitAlert(items, 102)?.id).toBe('a');
    expect(hitAlert(items, 104)?.id).toBe('b');
    expect(hitAlert(items, 95)?.id).toBe('a'); // đúng 5px
    expect(hitAlert(items, 94)).toBeNull();
    expect(hitAlert([], 100)).toBeNull();
  });
  it('trùng giá → alert đứng trước', () => {
    expect(hitAlert([{ id: 'new', y: 50 }, { id: 'old', y: 50 }], 51)?.id).toBe('new');
  });
});

describe('kéo line', () => {
  it('ngưỡng kéo, kẹp mép, làm tròn giá', () => {
    expect(isDragging(100, 103)).toBe(false);
    expect(isDragging(100, 104)).toBe(true);
    expect(clampY(-20, 400)).toBe(0);
    expect(clampY(500, 400)).toBe(400);
    expect(roundAlertPrice(58145.26, 1)).toBe(58145.3);
    expect(roundAlertPrice(0.00012347, 7)).toBe(0.0001235);
    expect(roundAlertPrice(-1, 1)).toBeNull();
    expect(roundAlertPrice(null, 1)).toBeNull();
  });
});

describe('describeChartAlert', () => {
  const a: ChartAlert = { ...base, id: 'x', price: 58709, status: 'ACTIVE', createdAt: 0, note: 'test Creek' };
  it('tiêu đề, tần suất, khoảng cách, ghi chú', () => {
    expect(describeChartAlert(a, { lastPrice: 58139.2, precision: 1 })).toEqual({
      title: 'BTCUSDT giao cắt 58,709.0',
      lines: ['Chỉ 1 lần · cách giá +0.98%', 'test Creek'],
    });
  });
  it('bỏ ghi chú tự sinh của bản cũ; loại every đã báo → báo gần nhất', () => {
    const d = describeChartAlert({ ...a, type: 'every', note: 'chạm giá 57985.39', triggeredAt: 1_795_000_000 });
    expect(d.lines[0]).toBe('Mỗi lần');
    expect(d.lines).toHaveLength(2);
    expect(d.lines[1]).toMatch(/^Báo gần nhất \d\d:\d\d \d\d\/\d\d$/);
  });
});

describe('dời giá alert (server)', () => {
  it('updatePrice: ACTIVE → đổi giá, xoá triggeredAt, giữ note; TRIGGERED / không có → null', () => {
    const repo = new ChartAlertRepo(openDb(':memory:'));
    const e = repo.create({ ...base, type: 'every', note: 'n' });
    repo.markTriggered(e.id, 500, false);
    expect(repo.get(e.id)).toMatchObject({ triggeredAt: 500, note: 'n' });
    expect(repo.updatePrice(e.id, 120)).toMatchObject({ price: 120, triggeredAt: null, note: 'n', status: 'ACTIVE' });
    const o = repo.create({ ...base, note: 'giữ' });
    expect(repo.markTriggered(o.id, 1, true)).toMatchObject({ status: 'TRIGGERED', note: 'giữ' });
    expect(repo.updatePrice(o.id, 120)).toBeNull();
    expect(repo.get(o.id)?.price).toBe(100);
    expect(repo.updatePrice('khong-co', 1)).toBeNull();
  });

  it('PATCH /api/chart-alerts/:id: 200 / 400 / 404 / 409', async () => {
    const repo = new ChartAlertRepo(openDb(':memory:'));
    const app = Fastify();
    registerChartAlertRoutes(app, repo);
    const a = repo.create(base);
    const patch = (id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/chart-alerts/${id}`, payload });
    const ok = await patch(a.id, { price: 130.5 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().alert).toMatchObject({ id: a.id, price: 130.5 });
    for (const price of [0, -1, 'x', null]) expect((await patch(a.id, { price })).statusCode).toBe(400);
    expect((await patch('khong-co', { price: 1 })).statusCode).toBe(404);
    repo.markTriggered(a.id, 1, true);
    expect((await patch(a.id, { price: 140 })).statusCode).toBe(409);
    await app.close();
  });

  it('sau khi dời: mức cũ không báo, mức mới báo; Telegram kèm ghi chú đã escape', () => {
    const repo = new ChartAlertRepo(openDb(':memory:'));
    const sendMessage = vi.fn().mockResolvedValue({});
    const watcher = new ChartAlertWatcher({ repo, sender: { sendMessage }, telegramChatId: '1', now: () => 1000 });
    watcher.start();
    const a = repo.create({ ...base, note: 'a<b' }, 1000);
    watcher.onPriceTick('BTCUSDT', 95);
    repo.updatePrice(a.id, 110, 1000);
    watcher.onPriceTick('BTCUSDT', 105); // qua 100 (mức cũ)
    expect(sendMessage).not.toHaveBeenCalled();
    watcher.onPriceTick('BTCUSDT', 111);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toContain('a&lt;b');
    watcher.stop();
  });

  it('dời mức qua phía bên kia giá hiện tại không tự kích hoạt khi giá chưa cắt', () => {
    const repo = new ChartAlertRepo(openDb(':memory:'));
    const watcher = new ChartAlertWatcher({ repo, now: () => 1000 });
    const events: unknown[] = [];
    watcher.subscribe(e => events.push(e));
    watcher.start();
    const a = repo.create({ ...base, price: 110 }, 1000);
    watcher.onPriceTick('BTCUSDT', 100);
    repo.updatePrice(a.id, 90, 1000);
    watcher.onPriceTick('BTCUSDT', 101);
    expect(events).toHaveLength(0);
    watcher.stop();
  });
});
