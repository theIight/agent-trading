import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type { BookmapUiConfig } from '@wca/shared';
import { AnalysisRepo } from './analysis/repo.ts';
import { AnalysisService } from './analysis/service.ts';
import { config, type AppConfig } from './config.ts';
import { legacyOrderflowTables, openDb, type Db } from './db/index.ts';
import { DbBackup } from './db/backup.ts';
import { escapeHtml } from './notify/telegramFormat.ts';
import { ArtifactCleaner } from './analysis/artifactCleanup.ts';
import { BinanceFuturesProvider } from './market/binanceFutures.ts';
import { LivePoller } from './market/livePoller.ts';
import { OandaProvider } from './market/oanda.ts';
import { OkxVolumeClient } from './market/okx.ts';
import { RoutingProvider } from './market/router.ts';
import { RequestQuota, TiingoFxClient } from './market/tiingo.ts';
import { TiingoOkxLive, TiingoOkxProvider } from './market/tiingoOkx.ts';
import { KlineService } from './market/klineService.ts';
import type { MarketDataProvider } from './market/provider.ts';
import { fromRoot, ROOT } from './paths.ts';
import { registerAnalysisRoutes } from './routes/analyses.ts';
import { registerKlineRoutes } from './routes/klines.ts';
import { AgyRunner } from './runner/agyRunner.ts';
import { ClaudeCodeRunner } from './runner/claudeCodeRunner.ts';
import type { AgentRunner } from './runner/types.ts';
import { BinanceOrderflow } from './orderflow/binanceOrderflow.ts';
import { HeatColumnStore } from './orderflow/heatStore.ts';
import { OrderflowRegistry } from './orderflow/registry.ts';
import { LiquidationCollector } from './liquidation/collector.ts';
import { LiquidationService } from './liquidation/service.ts';
import { parseLeverage } from './liquidation/model.ts';
import { VolumeAggService } from './volumeAgg/service.ts';
import { makeVolumeFetcher } from './volumeAgg/sources.ts';
import { ChartSnapshotter } from './notify/chartSnapshot.ts';
import { TelegramClient } from './notify/telegramClient.ts';
import { TelegramNotifier } from './notify/telegramNotifier.ts';
import { TelegramBot } from './notify/telegramBot.ts';
import { TelegramMessageStore } from './notify/telegramMessages.ts';
import { registerCompression } from './http/compress.ts';
import { LiveWorkerClient } from './orderflow/liveWorkerClient.ts';
import { AlertRepo } from './alerts/alertRepo.ts';
import { AlertWatcher } from './alerts/alertWatcher.ts';
import { CollectorPriceFeed } from './alerts/priceFeed.ts';
import { ChartAlertRepo } from './alerts/chartAlertRepo.ts';
import { ChartAlertWatcher } from './alerts/chartAlertWatcher.ts';
import { ReanalysisRepo } from './reanalysis/repo.ts';
import { ReanalysisWatcher } from './reanalysis/watcher.ts';
import { registerReanalysisRoutes } from './routes/reanalysis.ts';
import { SetupHistoryRepo } from './alerts/setupHistoryRepo.ts';
import { RefinedTradeRepo } from './alerts/refinedTradeRepo.ts';
import { registerChartAlertRoutes } from './routes/chartAlerts.ts';
import { registerOrderflowSymbolRoutes } from './routes/orderflowSymbols.ts';
import { registerSetupRoutes } from './routes/setups.ts';
import { registerAutoscanRoutes } from './routes/autoscan.ts';
import { AutoscanRepo } from './autoscan/autoscanRepo.ts';
import { parseLanes } from './autoscan/lanes.ts';
import { AutoscanService } from './autoscan/scheduler.ts';
import { parseTimeUtc } from './autoscan/triggerLogic.ts';

export interface AppDeps {
  config?: AppConfig;
  db?: Db;
  provider?: MarketDataProvider;
  /** Thay runner thật (test). */
  runners?: AgentRunner[];
  logger?: boolean;
  dataDir?: string;
  /** false = không chạy collector order flow Binance (test). */
  orderflow?: boolean;
  /** false = không dùng worker thread tính order flow live (test). */
  orderflowWorker?: boolean;
  /** false = không chạy watcher alert chạm entry (test). */
  priceAlerts?: boolean;
  /** false = không chạy auto scan dù config bật (test). */
  autoscan?: boolean;
}

/** Token cho API nội bộ (MCP ↔ server); lưu file để MCP chạy từ Claude Code tương tác cũng đọc được. */
function ensureInternalToken(dataDir: string): string {
  const file = path.join(dataDir, 'internal-token');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

/** Đổi tên symbol trước khi gọi provider (vd XAUUSD → XAUUSDT khi XAUUSD_SOURCE=binance). */
function aliasProvider(p: MarketDataProvider, alias: Record<string, string>): MarketDataProvider {
  return { name: p.name, maxLimit: p.maxLimit, fetchKlines: params => p.fetchKlines({ ...params, symbol: alias[params.symbol] ?? params.symbol }) };
}

export async function buildApp(deps: AppDeps = {}) {
  const cfg = deps.config ?? config;
  const dataDir = deps.dataDir ?? fromRoot('data');
  const db = deps.db ?? openDb(fromRoot(cfg.dbPath), { orderflowPath: fromRoot(cfg.orderflowDbPath) });
  const legacyOf = legacyOrderflowTables(db);
  if (legacyOf.length)
    console.warn(`[db] bảng order flow vẫn nằm trong DB chính (${legacyOf.join(', ')}): dừng server rồi chạy \`npx tsx scripts/orderflow-migrate.ts\` để chuyển sang ${cfg.orderflowDbPath}`);
  const tiingoOkx = new TiingoOkxProvider({
    tiingo: new TiingoFxClient({ token: cfg.tiingoApiToken, quota: new RequestQuota(cfg.tiingoMaxPerHour, cfg.tiingoMaxPerDay) }),
    okx: new OkxVolumeClient({ instId: cfg.okxVolumeInst }),
    tickerOf: s => (s === 'XAUUSD' ? cfg.tiingoXauTicker : s.toLowerCase()),
  });
  const binance = deps.provider ?? new BinanceFuturesProvider();
  const router = new RoutingProvider({
    binance: cfg.xauusdSource === 'binance' ? aliasProvider(binance, { XAUUSD: 'XAUUSDT' }) : binance,
    oanda: new OandaProvider({ token: cfg.oandaApiToken, env: cfg.oandaEnv, price: cfg.oandaPrice }),
    tiingoOkx,
    oandaSymbols: cfg.oandaSymbols.filter(s => s !== 'XAUUSD' || cfg.xauusdSource === 'oanda'),
    tiingoOkxSymbols: cfg.xauusdSource === 'tiingo-okx' ? ['XAUUSD'] : [],
    oandaPrice: cfg.oandaPrice,
  });
  const provider: MarketDataProvider = router;
  const lives = {
    oanda: new LivePoller(router, cfg.livePollMs),
    'tiingo-okx': new TiingoOkxLive(tiingoOkx),
  };
  const klines = new KlineService(db, provider, cfg.klineMemoryTtlMs);
  const repo = new AnalysisRepo(db);
  repo.failStaleRunning();
  const internalToken = ensureInternalToken(dataDir);
  const serverUrl = `http://127.0.0.1:${cfg.port}`;
  const mcpEnv = { WCA_SERVER_URL: serverUrl, WCA_INTERNAL_TOKEN: internalToken };
  const runners =
    deps.runners ??
    cfg.agentRunners.map((id): AgentRunner =>
      id === 'agy'
        ? new AgyRunner({ agyBin: cfg.agyBin, model: cfg.agyModel, timeoutMs: cfg.agyTimeoutMs, env: mcpEnv, root: ROOT, serverUrl })
        : new ClaudeCodeRunner({ claudeBin: cfg.claudeBin, model: cfg.agentModel, timeoutMs: cfg.agentTimeoutMs, env: mcpEnv }),
    );
  const orderflowRegistry =
    deps.orderflow === false
      ? null
      : new OrderflowRegistry({
          db,
          defaults: cfg.orderflowBinanceSymbols,
          max: cfg.orderflowMaxSymbols,
          sources: cfg.orderflowSources,
          buckets: cfg.orderflowBuckets,
          bigTrade: cfg.orderflowBigTrade,
          absorb: cfg.orderflowAbsorb,
          wallMin: cfg.orderflowWallMin,
          sampleSec: cfg.orderflowSampleSec,
          sampleRangePct: cfg.orderflowSampleRangePct,
          sampleRangePctBySymbol: cfg.orderflowSampleRangePctBySymbol,
          resyncMin: cfg.orderflowResyncMin,
          resyncMinBySymbol: cfg.orderflowResyncMinBySymbol,
          edgeResyncPct: cfg.orderflowEdgeResyncPct,
          edgeResyncMinSec: cfg.orderflowEdgeResyncMinSec,
          retainH: cfg.orderflowRetainH,
          heatmapRetainH: cfg.orderflowHeatmapRetainH,
          heatmapDefaults: cfg.orderflowHeatmapSymbols,
          log: msg => console.log(msg),
        });
  // Phần tính nặng của /levels chạy trong worker thread (DB thật mới dùng được: worker mở file riêng, chỉ đọc).
  const liveWorker =
    orderflowRegistry && cfg.orderflowWorker && deps.orderflowWorker !== false && !deps.db
      ? new LiveWorkerClient({
          data: () => ({
            dbPath: path.resolve(fromRoot(cfg.dbPath)),
            orderflowDbPath: path.resolve(fromRoot(cfg.orderflowDbPath)),
            symbols: Object.keys(orderflowRegistry.collectors),
            sources: orderflowRegistry.sources,
            buckets: orderflowRegistry.buckets,
            absorptionQty: orderflowRegistry.absorb,
            wallMin: orderflowRegistry.wallMin,
          }),
          log: msg => app.log.warn(msg),
        })
      : null;
  const binanceOrderflow = orderflowRegistry
    ? new BinanceOrderflow({
        ...(liveWorker ? { liveRunner: liveWorker } : {}),
        log: msg => app.log.warn(msg),
        collectors: orderflowRegistry.collectors,
        sources: orderflowRegistry.sources,
        buckets: orderflowRegistry.buckets,
        absorptionQty: orderflowRegistry.absorb,
        wallMin: orderflowRegistry.wallMin,
        offsets: cfg.orderflowOffsets,
        heatmapSymbols: () => orderflowRegistry.heatmapSymbols(),
        heatStore: new HeatColumnStore(db, cfg.orderflowHeatmapRetainH),
        chartCandles: symbol => klines.getKlines({ symbol, tf: '1m', limit: 1440, closedOnly: true }).then(r => r.candles),
      })
    : undefined;
  orderflowRegistry?.start();
  // Cột heatmap 5 phút: ghi dần cả khi không ai mở chart.
  const persistHeat = (only?: string) => {
    for (const s of (binanceOrderflow?.heatmapSymbols ?? []).filter(x => !only || x === only))
      binanceOrderflow?.persistHeatCols(s).catch((err: Error) => app.log.warn(`[orderflow] ${s}: ghi cột heatmap lỗi: ${err.message}`));
  };
  const heatTimer = binanceOrderflow ? setInterval(() => persistHeat(), 60_000) : null;

  const liqCollectors =
    deps.orderflow === false
      ? []
      : cfg.liqSymbols.map(
          symbol =>
            new LiquidationCollector({ symbol, okxInst: cfg.liqOkxInst[symbol], retainH: cfg.liqRetainH, db, log: msg => console.log(msg) }),
        );
  const liquidation = liqCollectors.length
    ? new LiquidationService({
        db,
        collectors: Object.fromEntries(liqCollectors.map(c => [c.symbol, c])),
        buckets: cfg.liqBuckets,
        minQty: cfg.liqMinQty,
        tiers: parseLeverage(cfg.liqLeverage),
        mmr: cfg.liqMmr,
        retainH: cfg.liqRetainH,
        log: msg => console.log(msg),
      })
    : undefined;
  for (const c of liqCollectors) c.start();
  liquidation?.start();

  const volumeAgg = cfg.volAggSymbols.length
    ? new VolumeAggService({
        db,
        // BTCUSDT → OKX BTC-USDT-SWAP; Binance/Bybit cùng tên.
        symbols: Object.fromEntries(
          cfg.volAggSymbols.map(s => [s, { binanceFut: s, binanceSpot: s, bybit: s, okx: `${s.replace(/USDT$/, '')}-USDT-SWAP` }]),
        ),
        spikeX: cfg.volAggSpikeX,
        fetcher: makeVolumeFetcher(),
        log: msg => console.log(msg),
      })
    : undefined;

  const service = new AnalysisService(repo, klines, runners, {
    defaultRunner: cfg.agentRunner,
    instrumentOf: symbol => router.instrument(symbol),
    maxTfs: cfg.agentMaxTfs,
    barsPerTf: cfg.agentBarsPerTf,
    screenshotDir: path.join(dataDir, 'screenshots'),
    minRiskReward: cfg.setupMinRr,
    bookmap: { images: cfg.bookmapImages, offsets: cfg.bookmapOffsets, tolerances: cfg.bookmapTolerances, maxAgeMin: cfg.bookmapMaxAgeMin },
    binanceOrderflow,
    liquidation,
    volumeAgg,
    parallelRunners: cfg.agentParallelRunners,
    watchMaxDistPct: cfg.autoscanMaxDistPct,
  });

  const app: FastifyInstance = Fastify({ logger: deps.logger ?? true, bodyLimit: 15 * 1024 * 1024 });
  await app.register(cors, { origin: [/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/] });
  registerCompression(app);

  app.get('/api/health', async () => ({ ok: true, provider: provider.name, defaultRunner: service.defaultRunnerId, busy: service.isBusy() }));
  app.get('/api/runners', async () => ({ defaultRunner: service.defaultRunnerId, runners: await service.runnerInfos() }));
  app.get('/api/config', async () => ({
    defaultSymbol: cfg.defaultSymbol,
    defaultTf: cfg.defaultTf,
    supportedTfs: cfg.supportedTfs,
    defaultContextTfs: cfg.defaultContextTfs,
    setupMinRr: cfg.setupMinRr,
    oandaSymbols: cfg.oandaSymbols,
    oandaConfigured: Boolean(cfg.oandaApiToken),
    xauusdSource: cfg.xauusdSource,
    tiingoConfigured: Boolean(cfg.tiingoApiToken),
    agentMaxTfs: cfg.agentMaxTfs,
    bookmap: {
      symbols: service.bookmapSymbols,
      offsets: Object.fromEntries(service.bookmapSymbols.map(s => [s, cfg.bookmapOffsets[s] ?? 0])),
    } satisfies BookmapUiConfig,
    orderflow: { binanceSymbols: service.orderflowSymbols, heatmapSymbols: binanceOrderflow?.heatmapSymbols ?? [] },
    liquidation: { symbols: liquidation?.symbols ?? [] },
    volumeAgg: { symbols: volumeAgg?.symbols ?? [] },
  }));
  registerKlineRoutes(app, klines, router, lives);

  // Telegram: phân tích kết thúc → chụp chart (Chrome headless) + gửi tóm tắt. Thiếu token / chat id → tắt.
  const snapshotter = cfg.telegramBotToken && cfg.telegramChatId ? new ChartSnapshotter({ webUrl: cfg.snapshotWebUrl, channel: cfg.snapshotChromeChannel }) : null;
  const tgClient = snapshotter && cfg.telegramBotToken ? new TelegramClient({ token: cfg.telegramBotToken, threadId: cfg.telegramThreadId }) : null;
  const tgMessages = new TelegramMessageStore(db);
  const notifier =
    snapshotter && tgClient && cfg.telegramChatId
      ? new TelegramNotifier({
          chatId: cfg.telegramChatId,
          sender: tgClient,
          capture: snapshotter.capture,
          tfs: cfg.telegramTfs,
          notifyFailed: cfg.telegramNotifyFailed,
          messages: tgMessages,
          log: msg => app.log.info(msg),
        })
      : null;
  const stopTelegram = notifier?.start(listener => service.subscribe(listener)) ?? null;
  if (stopTelegram) app.log.info(`[telegram] bật: gửi kết quả phân tích, chụp chart từ ${cfg.snapshotWebUrl}`);
  // Alert chạm vùng entry (crypto): chạy cả khi không có Telegram (web vẫn thấy trạng thái).
  const alertRepo = new AlertRepo(db);
  const setupHistoryRepo = new SetupHistoryRepo(db);
  const refinedTradeRepo = new RefinedTradeRepo(db);
  const watcher =
    cfg.priceAlerts && deps.priceAlerts !== false
      ? new AlertWatcher({
          repo: alertRepo,
          historyRepo: setupHistoryRepo,
          refined: cfg.refinedEntry
            ? {
                repo: refinedTradeRepo,
                notify: cfg.refinedNotify,
                options: {
                  maxWaitH: cfg.refinedMaxWaitH,
                  slBufferPct: cfg.refinedSlBufferPct,
                  minSlPct: cfg.refinedMinSlPct,
                  minRr: cfg.refinedMinRr,
                  targetR: cfg.refinedTargetR,
                  targetWeight: cfg.refinedTargetWeight,
                  midR: cfg.refinedMidR,
                  midWeight: cfg.refinedMidWeight,
                  runWindowH: cfg.refinedRunWindowH,
                  feePct: cfg.setupFeePct,
                  ...(cfg.refinedRiskUsd ? { riskUsd: cfg.refinedRiskUsd } : {}),
                },
              }
            : undefined,
          klines,
          isCrypto: symbol => router.sourceOf(symbol) === 'binance-futures',
          getRecord: id => repo.get(id),
          maxAgeH: cfg.priceAlertMaxAgeH,
          sender: tgClient && cfg.telegramChatId ? tgClient : null,
          destinationOf: id => {
            const sent = tgMessages.first(id);
            if (sent) return { chatId: sent.chatId, ...(sent.threadId !== undefined ? { threadId: sent.threadId } : {}), replyTo: sent.messageId };
            return cfg.telegramChatId ? { chatId: cfg.telegramChatId } : undefined;
          },
          beforeSend: notifier ? () => notifier.idle() : undefined,
          // Đường nhanh: giá khớp của collector order flow Binance (giá nguồn − basis).
          priceFeed:
            binanceOrderflow && orderflowRegistry
              ? new CollectorPriceFeed({
                  sources: orderflowRegistry.collectors,
                  basisOf: async (symbol, nowSec) => (await binanceOrderflow.basisFn(symbol, nowSec)).current,
                  log: msg => app.log.warn(msg),
                })
              : undefined,
          log: msg => app.log.info(msg),
        })
      : null;
  const stopWatcher = watcher?.start(listener => service.subscribe(listener)) ?? null;

  // Alert giá thủ công trên biểu đồ (chuột phải)
  const chartAlertRepo = new ChartAlertRepo(db);
  const chartPriceFeed =
    binanceOrderflow && orderflowRegistry
      ? new CollectorPriceFeed({
          sources: orderflowRegistry.collectors,
          basisOf: async (symbol, nowSec) => (await binanceOrderflow.basisFn(symbol, nowSec)).current,
          log: msg => app.log.warn(msg),
        })
      : undefined;
  const chartAlertWatcher = new ChartAlertWatcher({
    repo: chartAlertRepo,
    priceFeed: chartPriceFeed,
    // Symbol không có feed + lưới an toàn nến 1m cho mọi symbol.
    ...(deps.priceAlerts !== false ? { klines } : {}),
    sender: tgClient && cfg.telegramChatId ? tgClient : null,
    telegramChatId: cfg.telegramChatId,
    telegramThreadId: cfg.telegramThreadId,
    log: msg => app.log.info(msg),
  });
  const stopChartAlertWatcher = chartAlertWatcher.start();
  registerChartAlertRoutes(app, chartAlertRepo, chartAlertWatcher);
  registerSetupRoutes(app, setupHistoryRepo, refinedTradeRepo);

  // Bật / tắt coin order flow lúc đang chạy: bỏ cache, dựng lại worker, gắn lại giá realtime cho alert.
  const reanalysisRepo = new ReanalysisRepo(db);
  if (orderflowRegistry) {
    orderflowRegistry.subscribe((symbol, change) => {
      // Vừa bật heatmap: dựng ngay từ mẫu còn giữ, không chờ lượt ghi kế tiếp.
      if (change === 'heatmap') return persistHeat(symbol);
      binanceOrderflow?.forget(symbol);
      liveWorker?.refresh();
      watcher?.refreshFeeds();
      chartAlertWatcher.refreshFeeds();
    });
    const inUse = db.prepare(`SELECT 1 FROM analyses WHERE status = 'RUNNING' AND symbol = ? AND orderflow_source = 'binance' LIMIT 1`);
    registerOrderflowSymbolRoutes(app, orderflowRegistry, {
      max: cfg.orderflowMaxSymbols,
      retainH: cfg.orderflowRetainH,
      watchesOf: symbol =>
        reanalysisRepo.byStatus('ARMED').filter(w => w.symbol === symbol && repo.get(w.analysisId)?.orderflowSource === 'binance').length,
      inUse: symbol => inUse.get(symbol) !== undefined,
    });
  }

  // Nút "Canh & phân tích lại" của kết quả Đứng ngoài.
  const reanalysis = new ReanalysisWatcher({
    repo: reanalysisRepo,
    analyses: service,
    getRecord: id => repo.get(id),
    klines,
    hasOrderflow: sym => service.orderflowSymbols.includes(sym),
    hasBookmap: sym => service.bookmapSymbols.includes(sym) && service.bookmapStatus(sym).some(s => s.available),
    notify:
      tgClient && cfg.telegramChatId
        ? html => tgClient.sendMessage(cfg.telegramChatId!, html, cfg.telegramThreadId ? { threadId: cfg.telegramThreadId } : {})
        : undefined,
    log: msg => app.log.info(msg),
  });
  const stopReanalysis = deps.priceAlerts !== false ? reanalysis.start() : null;
  registerReanalysisRoutes(app, reanalysis);

  registerAnalysisRoutes(app, service, repo, internalToken, {
    byAnalysis: id => alertRepo.byAnalysis(id),
    subscribe: listener => {
      const offWatcher = watcher?.subscribe(listener);
      const offChart = chartAlertWatcher.subscribe(listener);
      const offReanalysis = reanalysis.subscribe(listener);
      return () => {
        offWatcher?.();
        offChart();
        offReanalysis();
      };
    },
  });

  // Auto scan: quét khung lớn theo lịch + phân tích khung nhỏ khi trigger kích hoạt, mỗi lane (runner/model) độc lập.
  const autoscanRepo = new AutoscanRepo(db);
  const { lanes: autoLanes, errors: laneErrors } = parseLanes(cfg.autoscanLanes, runners.map(r => r.id));
  for (const e of laneErrors) app.log.warn(`[autoscan] ${e}`);
  const scanMinute = parseTimeUtc(cfg.autoscanTimeUtc);
  if (scanMinute === null) app.log.warn(`[autoscan] AUTOSCAN_TIME_UTC không hợp lệ: ${cfg.autoscanTimeUtc} → 00:02`);
  const autoSymbols = cfg.autoscanSymbols.filter(sym => {
    const ok = router.sourceOf(sym) === 'binance-futures';
    if (!ok) app.log.warn(`[autoscan] bỏ ${sym}: giai đoạn này chỉ hỗ trợ crypto Binance Futures`);
    return ok;
  });
  const autoscan =
    cfg.autoscan && deps.autoscan !== false && autoLanes.length && autoSymbols.length
      ? new AutoscanService({
          repo: autoscanRepo,
          analyses: service,
          getRecord: id => repo.get(id),
          klines,
          lanes: autoLanes,
          symbols: autoSymbols,
          scanMinuteUtc: scanMinute ?? 2,
          hasOrderflow: sym => Boolean(binanceOrderflow?.has(sym)),
          maxLtfPerDay: cfg.autoscanLtfMaxPerDay,
          cooldownMin: cfg.autoscanLtfCooldownMin,
          htfRerunMax: cfg.autoscanHtfRerunMax,
          limitPauseMin: cfg.autoscanLimitPauseMin,
          notify: tgClient && cfg.telegramChatId ? html => tgClient.sendMessage(cfg.telegramChatId!, html) : undefined,
          log: msg => app.log.info(msg),
        })
      : null;
  const stopAutoscan = autoscan?.start() ?? null;
  registerAutoscanRoutes(app, {
    db,
    repo: autoscanRepo,
    lanes: autoLanes,
    symbols: autoSymbols,
    scanTimeUtc: cfg.autoscanTimeUtc,
    service: autoscan,
    internalToken,
  });

  // Sao lưu DB chính hằng ngày (chỉ DB thật; test tự truyền db thì bỏ qua) + dọn file tạm của phân tích.
  const backupMinute = parseTimeUtc(cfg.dbBackupTimeUtc);
  if (cfg.dbBackup && backupMinute === null) app.log.warn(`[backup] DB_BACKUP_TIME_UTC không hợp lệ: ${cfg.dbBackupTimeUtc} → 20:00`);
  const backup =
    cfg.dbBackup && !deps.db
      ? new DbBackup({
          db,
          dir: path.join(dataDir, 'backups'),
          keep: cfg.dbBackupKeep,
          minuteUtc: backupMinute ?? 20 * 60,
          log: msg => app.log.info(msg),
          notify: tgClient && cfg.telegramChatId ? text => tgClient.sendMessage(cfg.telegramChatId!, escapeHtml(text)) : undefined,
        })
      : null;
  const stopBackup = backup?.start() ?? null;
  const stopCleaner = new ArtifactCleaner({
    dir: path.join(dataDir, 'screenshots'),
    retainH: cfg.screenshotRetainH,
    statusOf: id => repo.get(id)?.status ?? null,
    log: msg => app.log.info(msg),
  }).start();

  // Bot nhận lệnh trong group (long polling). Chỉ chat trong whitelist.
  const stopBot =
    notifier && tgClient && cfg.telegramChatId && cfg.telegramBotCommands
      ? new TelegramBot({
          api: tgClient,
          service,
          repo,
          notifier,
          allowedChats: [...new Set([cfg.telegramChatId, ...cfg.telegramAllowedChats])],
          allowedUsers: cfg.telegramAllowedUsers,
          mainChatId: cfg.telegramChatId,
          mainThreadId: cfg.telegramThreadId,
          defaults: { primaryTf: cfg.telegramBotDefaultTf, contextTfs: cfg.telegramBotDefaultContext },
          ...(watcher ? { alerts: watcher } : {}),
          maxPendingPerChat: cfg.telegramBotMaxPending,
          log: msg => app.log.info(msg),
        }).start()
      : null;

  app.addHook('onClose', async () => {
    stopBackup?.();
    await backup?.idle();
    stopCleaner();
    stopAutoscan?.();
    await autoscan?.idle();
    stopReanalysis?.();
    await reanalysis.idle();
    stopChartAlertWatcher();
    await chartAlertWatcher.idle();
    stopWatcher?.();
    await watcher?.idle();
    stopTelegram?.();
    await stopBot?.();
    await snapshotter?.close();
    if (heatTimer) clearInterval(heatTimer);
    await orderflowRegistry?.stop();
    await liveWorker?.close();
    for (const c of liqCollectors) c.stop();
    liquidation?.stop();
    db.close();
  });
  return { app, klines, db, service, repo, internalToken };
}
