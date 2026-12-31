import fs from 'node:fs';
import { tfLabel } from '@wca/shared';
import { fromRoot } from '../paths.ts';
import type { AgentRunRequest } from './types.ts';

export function loadSystemPrompt(): string {
  return fs.readFileSync(fromRoot('prompts/wyckoff.md'), 'utf8');
}

/** Tin nhắn người dùng gửi cho agent headless. */
export function buildUserPrompt(req: AgentRunRequest): string {
  const order = req.plan.map(p => `${tfLabel(p.tf)} (${p.tf}, ${p.role})`).join(' → ');
  return [
    `Phân tích Wyckoff cho ${req.instrument?.displayName ?? req.symbol} — symbol \`${req.symbol}\`, nguồn ${req.instrument?.sourceLabel ?? 'Binance Futures'}.`,
    ...(req.instrument?.volumeType === 'tick'
      ? ['Lưu ý: volume là TICK VOLUME (số lần đổi giá), không có nến cuối tuần — xem mục "Vàng / forex" trong system prompt.']
      : req.instrument?.volumeType === 'proxy'
        ? ['Lưu ý: giá vàng giao ngay (Tiingo), volume ghép từ hợp đồng OKX XAU-USDT-SWAP; volume = 0 là KHÔNG CÓ DỮ LIỆU (trước 04/2025) — xem mục "Vàng / forex" trong system prompt.']
        : []),
    `analysisId: ${req.analysisId}`,
    `Khung chính: ${req.primaryTf}`,
    `Thứ tự phân tích top-down (bắt buộc): ${order}`,
    `Số nến mặc định mỗi khung: ${req.barsPerTf}`,
    req.hasScreenshot ? 'Có ảnh chart: gọi get_chart_screenshot để đối chiếu.' : 'Không có ảnh chart.',
    ...(req.hasBookmap
      ? ['Có ảnh Bookmap (order flow): gọi get_bookmap_images sau khi đã phân tích khung lớn, làm theo mục "Bookmap (order flow)" trong system prompt và nộp trường `orderflow`.']
      : []),
    ...(req.hasBinanceOrderflow
      ? ['Có order flow Binance (server tự tính từ sổ lệnh/lệnh khớp): gọi get_orderflow sau khi đã phân tích khung lớn, làm theo mục "Order flow Binance" trong system prompt và nộp `orderflow` chỉ gồm summary + cvd.']
      : []),
    ...(req.mode === 'htf-scan'
      ? [
          'CHẾ ĐỘ htf-scan (auto scan hằng ngày): làm theo mục "Chế độ quét khung lớn (htf-scan)" trong system prompt. Bắt buộc nộp `watchPlan` (ANALYZE_NOW / WATCH / NO_TRADE + triggers + invalidations); server dùng nó để quyết định khi nào phân tích khung nhỏ.',
        ]
      : []),
    ...(req.mode === 'ltf-followup'
      ? [
          'CHẾ ĐỘ ltf-followup (auto scan): làm theo mục "Chế độ khung nhỏ có bối cảnh (ltf-followup)" trong system prompt. Không phân tích lại 1W/1D; bối cảnh khung lớn đã có bên dưới.',
          '--- Bối cảnh khung lớn ---',
          req.followupContext ?? '(không có)',
          '--- Hết bối cảnh ---',
        ]
      : []),
    ...(req.reanalysis && req.followupContext
      ? [
          'PHÂN TÍCH LẠI: một điều kiện "xem lại khi" của lần phân tích trước vừa khớp. Đọc lại dữ liệu mới và đánh giá độc lập từ đầu; điều kiện khớp KHÔNG có nghĩa là phải có lệnh.',
          '--- Lý do chạy lại ---',
          req.followupContext,
          '--- Hết lý do ---',
        ]
      : []),
    '',
    `Làm theo quy trình trong system prompt rồi gọi submit_analysis với analysisId="${req.analysisId}".`,
  ].join('\n');
}
