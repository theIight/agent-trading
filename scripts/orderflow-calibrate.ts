// Gợi ý ngưỡng order flow cho một symbol Binance USDⓈ-M futures từ dữ liệu công khai (không cần key, không ghi DB).
// Dùng: npx tsx scripts/orderflow-calibrate.ts <SYMBOL> [phút aggTrade, mặc định 10]
// Quy tắc tính: apps/server/src/orderflow/calibrate.ts (server dùng chung khi thêm coin từ UI).
import { calibrate, fetchFuturesSymbols } from '../apps/server/src/orderflow/calibrate.ts';

const symbol = (process.argv[2] ?? '').toUpperCase();
const windowMin = Number(process.argv[3] ?? 10);
if (!/^[A-Z0-9]+$/.test(symbol)) {
  console.error('Dùng: npx tsx scripts/orderflow-calibrate.ts <SYMBOL> [phút]');
  process.exit(1);
}

const meta = (await fetchFuturesSymbols()).find(s => s.symbol === symbol);
if (!meta) throw new Error(`${symbol} không có trên Binance futures`);
const { mid, measured, ...thresholds } = await calibrate(meta, { windowMin });
console.log(JSON.stringify({ symbol, mid, tick: meta.tick, ...thresholds, offset: 0, measured }, null, 2));
