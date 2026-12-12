const { getLocalTimestamp, normalizeRootDomain } = require('./src/utils');
require('dotenv').config();

// ============================================================
//  ДОБАВЛЕНИЕ ВРЕМЕННЫХ МЕТОК КО ВСЕМ ЛОГАМ
// ============================================================
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

function withTimestamp(originalFn) {
  return function (...args) {
    const timestamp = getLocalTimestamp();
    originalFn(`[${timestamp}]`, ...args);
  };
}

console.log = withTimestamp(originalLog);
console.error = withTimestamp(originalError);
console.warn = withTimestamp(originalWarn);

const express = require('express');
const cors = require('cors');
const http = require('http');
const helmet = require('helmet');

const config = require('./src/config');
const stores = require('./src/config/stores');
const { initDB, closeAll } = require('./src/config/database');
const { initReturnsDB, closeAllReturnsDB } = require('./src/config/returnsDatabase');
const { initNotificationsDB, closeNotificationsDB } = require('./src/config/notificationsDatabase');
const { initChatDB, closeChatDB } = require('./src/config/chatDatabase');
const { storeResolver, resolveStoreId } = require('./src/middlewares/storeResolver');
const scheduler = require('./src/scheduler');
const OrderService = require('./src/services/OrderService');
const authRoutes = require('./src/routes/auth');
const userRoutes = require('./src/routes/user');
const adminRoutes = require('./src/routes/admin');
const notificationsRoutes = require('./src/routes/notifications');
const modelsRoutes = require('./src/routes/models');
const chatRoutes = require('./src/routes/chat');
const NotificationService = require('./src/services/NotificationService');
const { initSocket, getIO } = require('./src/socket');
const { apiLimiter, authLimiter } = require('./src/middlewares/rateLimiters');

const app = express();
const PORT = config.port;

// Если сервер стоит за reverse proxy (nginx и т.п.) — rate-limit и req.ip
// иначе видят IP прокси, а не клиента, и все пользователи делят один общий лимит.
if (config.trustProxy) {
  app.set('trust proxy', config.trustProxy);
}

// Страховка от прод-мисконфига
if (process.env.NODE_ENV === 'production' && !process.env.TRUST_PROXY) {
  console.warn(
    '⚠️  [PROD] TRUST_PROXY не задан: за reverse proxy все пользователи будут ' +
    'делить одну корзину rate-limit (массовые 429). Добавьте TRUST_PROXY=1 в .env.'
  );
}
console.log(`[RATE LIMIT] trust proxy = ${app.get('trust proxy')}`);

// Security middleware
app.use(helmet());

// ============================================================
//  CORS (per-store + глобальный домен)
// ============================================================
const DEV_ORIGINS = ['http://localhost:3000', 'http://localhost:5173'];

function hostnameFromHostHeader(hostHeader) {
  if (!hostHeader) return null;
  return String(hostHeader).split(':')[0].trim().toLowerCase();
}

function hostnameFromOrigin(origin) {
  if (!origin) return null;
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function dynamicCors(req, res, next) {
  const hostname = hostnameFromHostHeader(req.headers.host);
  const rootDomain = normalizeRootDomain(process.env.ROOT_DOMAIN);

  const storeId = resolveStoreId(hostname);
  const store = storeId ? stores[storeId] : null;

  cors({
    origin: function (origin, callback) {
      // Запросы без Origin (curl, Postman) — пропускаем
      if (!origin) return callback(null, true);

      // Dev-порты
      if (DEV_ORIGINS.includes(origin)) return callback(null, true);

      const actual = hostnameFromOrigin(origin);

      // Prod: clientOrigin конкретного магазина
      if (store && store.clientOrigin) {
        const allowed = hostnameFromOrigin(store.clientOrigin);
        if (allowed && actual === allowed) return callback(null, true);
      }

      // Prod: корневой домен (глобальный профиль)
      if (rootDomain && (actual === rootDomain || actual === `www.${rootDomain}`)) {
        return callback(null, true);
      }

      // Prod: любой clientOrigin из реестра магазинов
      // (на случай, если host — не поддомен, а сам clientOrigin)
      for (const sid of stores.getStoreIds()) {
        const co = stores.getStore(sid).clientOrigin;
        if (!co) continue;
        const coHost = hostnameFromOrigin(co);
        if (coHost && actual === coHost) return callback(null, true);
      }

      console.warn(
        `[CORS] Отклонён origin: ${origin} (host: ${req.headers.host}, store: ${storeId || '—'})`
      );
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Disposition'],
  })(req, res, next);
}

app.use(dynamicCors);
app.use(express.static('public'));
app.use(express.json());

// ============================================================
//  РЕЗОЛВЕР МАГАЗИНА + ЛИМИТЫ
// ============================================================
app.use('/api', storeResolver);

app.use('/api', apiLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/verify-email', authLimiter);
app.use('/api/auth/resend-code', authLimiter);
app.use('/api/auth/forgot-password', authLimiter);
app.use('/api/auth/reset-password', authLimiter);

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/models', modelsRoutes);
app.use('/api/chat', chatRoutes);

// Error handler
app.use((err, req, res, _next) => {
  // Известные «клиентские» ошибки — не логируем как server error.
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Файл слишком большой' });
  }

  if (err.code === 'LIMIT_FILE_COUNT') {
    return res.status(413).json({
      error: `Слишком много файлов. Максимум ${config.orderPhotos.maxFiles} на заказ.`,
      code: 'LIMIT_FILE_COUNT',
    });
  }
  if (err.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({
      error: 'Неожиданное поле с файлом. Ожидается "photos".',
      code: 'LIMIT_UNEXPECTED_FILE',
    });
  }

  // multer "Request aborted" — клиент отменил upload. Не ошибка сервера.
  if (err.message === 'Request aborted' || err.code === 'ECONNABORTED') {
    console.warn(`[Express] Client aborted request: ${req.method} ${req.path}`);
    if (!res.headersSent) {
      res.status(499).json({ error: 'Request aborted' });
    }
    return;
  }

  console.error(err.stack);
  NotificationService.logServerError(
    'express',
    err,
    req.storeId ? { storeId: req.storeId } : null
  );
  res.status(500).json({ error: 'Internal Server Error' });
});

// HTTP-сервер + Socket.IO
const server = http.createServer(app);
initSocket(server);

// ============================================================
//  ЗАПУСК
// ============================================================
(async () => {
  try {
    await initDB();
    console.log('✅ Подключение к БД установлено');

    await initReturnsDB();
    console.log('✅ БД возвратов установлены');

    await initNotificationsDB();
    await initChatDB();

    // ---------- ПЛАНИРОВЩИКИ ----------
    // ГЛОБАЛЬНЫЕ (одни на всё приложение)
    scheduler.startCooldownCleaner();
    scheduler.startDailyBackupChecker();
    scheduler.startNotificationsCleanup();
    scheduler.startOrderPhotosCleanupChecker();
    scheduler.startOrderCacheCleanupChecker();
    scheduler.startModelsMaintenanceChecker();
    scheduler.startBulkAssignCleanupChecker();
    scheduler.startGuestCleanupChecker();
    scheduler.startChatOrphanCleanup();
    scheduler.startChatAutoClose();
    scheduler.stopUploadsCleanup();

    // PER-STORE заполнение БД возвратов
    scheduler.startReturnsReportSyncChecker();

    // PER-STORE (проходят циклом по всем магазинам последовательно)
    const SYNC_ORDERS_TIME = parseInt(process.env.SYNC_ORDERS_TIME, 10) || 60;
    scheduler.startOrderChecker(SYNC_ORDERS_TIME);

    // Ежедневная очистка акций — per-store, флаг CLEAN_PROMOTIONS в .env.storeN
    scheduler.startDailyPromotionCleaner();
    // Ежемесячный экспорт заработка — per-store
    scheduler.startMonthlyExportChecker();

    if (process.env.DELIVER_REMINDER_ENABLED === 'true') {
      scheduler.startAwaitingDeliverReminderChecker();
      console.log('✅ Проверка awaiting_deliver включена');
    } else {
      console.log('⏭️ Проверка awaiting_deliver отключена (DELIVER_REMINDER_ENABLED != true)');
    }

    if (process.env.CANCEL_SYNC_ENABLED === 'true') {
      scheduler.startCancelledOrdersChecker();
      console.log('✅ Сверка отменённых заказов включена');
    } else {
      console.log('⏭️ Сверка отменённых заказов отключена (CANCEL_SYNC_ENABLED != true)');
    }

    if (process.env.ORDER_STATUS_SYNC_ENABLED === 'true') {
      scheduler.startOrderStatusSyncChecker();
      console.log('✅ Синхронизация статусов заказов включена');
    } else {
      console.log('⏭️ Синхронизация статусов заказов отключена (ORDER_STATUS_SYNC_ENABLED != true)');
    }

    console.log('✅ Планировщик запущен');

    // Первоначальная загрузка очереди — ЦИКЛ ПО МАГАЗИНАМ
    setTimeout(async () => {
      for (const storeId of stores.getStoreIds()) {
        try {
          await OrderService.checkNewOrders(storeId);
          console.log(`✅ Первоначальная загрузка очереди заказов для store ${storeId} выполнена`);
        } catch (err) {
          console.error(`❌ Ошибка первоначальной загрузки очереди для store ${storeId}:`, err);
        }
      }
    }, 5000);

    // ---------- GRACEFUL SHUTDOWN ----------
    // PM2 / systemd / docker посылают SIGTERM при рестарте/деплое.
    // SIGINT — Ctrl+C в dev. По умолчанию Node просто выходит, не завершив
    // in-flight операции (backup, order check, push) и не сделав WAL checkpoint.
    let shuttingDown = false;

    async function shutdown(signal) {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[Shutdown] Получен ${signal}, начинаю graceful shutdown...`);

      // Форс-выход через 10 сек, если что-то зависло
      const forceTimer = setTimeout(() => {
        console.error('[Shutdown] Таймаут, принудительный выход');
        process.exit(1);
      }, 10_000);
      forceTimer.unref();

      // 1. Останавливаем планировщики — новые тики больше не запустятся
      try {
        scheduler.stopAll();
      } catch (err) {
        console.warn('[Shutdown] scheduler.stopAll:', err.message);
      }

      // 2. Закрываем Socket.IO (он же закроет HTTP-сервер, если io.close)
      try {
        const io = getIO();
        await new Promise((resolve) => io.close(resolve));
        console.log('[Shutdown] Socket.IO закрыт');
      } catch (err) {
        console.warn('[Shutdown] io.close:', err.message);
      }

      // 3. Добиваем HTTP-сервер (на случай, если io.close его не закрыл,
      //    или если io не был инициализирован)
      try {
        await new Promise((resolve) => {
          server.close(() => resolve());
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
        });
        console.log('[Shutdown] HTTP-сервер закрыт');
      } catch (err) {
        console.warn('[Shutdown] server.close:', err.message);
      }

      // 4. Закрываем БД (внутри — PRAGMA wal_checkpoint(TRUNCATE))
      try {
        await closeAll();
        console.log('[Shutdown] Основные БД закрыты');
      } catch (err) {
        console.warn('[Shutdown] closeAll:', err.message);
      }
      try {
        await closeAllReturnsDB();
        console.log('[Shutdown] БД возвратов закрыты');
      } catch (err) {
        console.warn('[Shutdown] closeAllReturnsDB:', err.message);
      }
      try {
        await closeChatDB();
      } catch (err) {
        console.warn('[Shutdown] closeChatDB:', err.message);
      }
      try {
        await closeNotificationsDB();
      } catch (err) {
        console.warn('[Shutdown] closeNotificationsDB:', err.message);
      }

      clearTimeout(forceTimer);
      console.log('[Shutdown] Готово, выходим');

      // 1. Явно отпускаем stdin — если есть активные листенеры (readline,
      //    devtools и т.п.), они могут удерживать event loop.
      try { process.stdin.pause(); } catch { /* ignore */ }

      // 2. Даём стеку логов сброситься (важно на Windows/Git Bash, где
      //    process.exit сразу после console.log иногда теряет хвост лога).
      setImmediate(() => {
        // 3. Last-resort: если process.exit() по какой-то причине не
        //    убивает процесс через 200 мс — жёсткий SIGKILL.
        const killTimer = setTimeout(() => {
          try { process.kill(process.pid, 'SIGKILL'); } catch { /* ignore */ }
        }, 200);
        killTimer.unref();

        process.exit(0);
      });
    }

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    server.listen(PORT, () => {
      console.log(`🚀 Сервер запущен на порту ${PORT}`);
    });
  } catch (err) {
    console.error('❌ Ошибка инициализации БД:', err);
    process.exit(1);
  }
})();