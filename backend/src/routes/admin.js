const express = require('express');
const router = express.Router();
const { authenticate, authorize, STAFF_ROLES } = require('../middlewares/auth');
const { requireModelsEnabled } = require('../middlewares/requireModelsEnabled');
const adminController = require('../controllers/adminController');
const storedReturnsController = require('../controllers/storedReturnsController');
const multer = require('multer');
const path = require('path');

// Настройка multer для загрузки файлов (временное хранилище)
const upload = multer({ dest: 'uploads/' });

// PDF-акты приёма-передачи (шаг 2 пайплайна возвратов).
// Один запрос — до 10 PDF-файлов, лимит 10 МБ каждый.
const returnsPdfUpload = multer({
  dest: 'uploads/',
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 10,
  },
  fileFilter: (_req, file, cb) => {
    if (!/\.pdf$/i.test(file.originalname || '')) {
      return cb(new Error('Ожидается PDF-файл (.pdf)'));
    }
    cb(null, true);
  },
});

// Все маршруты требуют аутентификации и роли персонала (admin/moderator/god).
// Модератор = Администратор по правам.
router.use(authenticate);
router.use(authorize(...STAFF_ROLES));

// --- Управление пользователями ---
router.get('/users', adminController.getUsers);
router.get('/users/:id', adminController.getUserById);
// Создание аккаунта администратором (в обход подтверждения email)
router.post('/users', adminController.createUserByAdmin);
router.put('/users/:id', adminController.updateUser);
router.delete('/users/:id', adminController.fireUser);
router.post('/users/:id/restore', adminController.restoreUser);


// Хранилище возвратов: список записей сотрудников ЭТОГО магазина.
// ?userId=&status=stored&resolutionStatus=pending|resolved|unresolved
router.get('/stored-returns', storedReturnsController.listForStaff);

// --- Возвраты: шаг 1 — синхронизация отчёта Ozon + диагностика ---
router.post('/returns/sync', authorize(...STAFF_ROLES), adminController.syncReturnsReport);
router.get('/returns/count', authorize(...STAFF_ROLES), adminController.getReturnsCount);
router.get('/returns/list', authorize(...STAFF_ROLES), adminController.listReturns);

// --- Возвраты: PDF-акты (шаг 2 пайплайна) ---
router.post(
  '/returns-pdf/upload',
  authorize(...STAFF_ROLES),
  returnsPdfUpload.array('files', 10),
  adminController.uploadReturnsPdf
);

// --- Статистика персонала (вкладка «Статистика», только персонал) ---
router.get('/stats', adminController.getStaffStats);
// 🎃 Пасхалка: редактирование фейковой статистики Создателя — только god
router.put('/stats/god', authorize('god'), adminController.updateGodFakeStats);

// --- Синхронизация из Excel ---
router.post('/sync/employees', upload.single('file'), adminController.syncEmployees);
// Синхронизация из серверного файла team-info.xlsx (кнопка «Обновить»)
router.post('/sync/server-file', adminController.syncEmployeesServerFile);
// Актуальное (версионированное) имя файла сотрудников — для строгой
// проверки имени при загрузке файла на странице «Пользователи»
router.get('/sync/expected-filename', adminController.getSyncExpectedFileName);
// --- Экспорт данных ---
router.get('/export/team-info', adminController.exportTeamInfo);
router.get('/export/product-stats', adminController.exportProductStats);

// --- Экспорт БД ---
// Текущий магазин (store-N.db) — как раньше
router.get('/export/database', authorize(...STAFF_ROLES), adminController.downloadDatabase);
// Глобальные БД
router.get('/export/database/users', authorize(...STAFF_ROLES), adminController.downloadUsersDb);
router.get('/export/database/models', authorize(...STAFF_ROLES), adminController.downloadModelsDb);
router.get('/export/database/notifications', authorize(...STAFF_ROLES), adminController.downloadNotificationsDb);
// Единая БД чата поддержки (глобальная)
router.get('/export/database/chat', authorize(...STAFF_ROLES), adminController.downloadChatDb);
// БД возвратов текущего магазина (per-store)
router.get('/export/database/returns', authorize(...STAFF_ROLES), adminController.downloadReturnsDb);
// ZIP: контекст одного магазина (store-N + 3 глобальные)
router.get('/export/database/store-all', authorize(...STAFF_ROLES), adminController.downloadStoreAllDatabases);
// ZIP: всё приложение (все store-N + 3 глобальные)
router.get('/export/database/all', authorize(...STAFF_ROLES), adminController.downloadAllDatabases);

// --- Backup БД ---
router.post('/backup', authorize(...STAFF_ROLES), adminController.createBackup); // ручной бэкап, персонал

// --- Конфигурация materials-prices.json ---
router.get('/materials', adminController.getMaterials);
router.get('/materials/download', adminController.downloadMaterials);
router.post('/materials/upload', upload.single('file'), adminController.uploadMaterials);

// --- Склады ---
router.get('/warehouses', adminController.getWarehouses);
router.post('/warehouses/sync', adminController.syncWarehouses);

// --- Заказы ---
router.get('/orders/awaiting', adminController.getAwaitingOrders);
router.get('/orders/active', adminController.getActiveOrdersAll);

// --- Массовое назначение заказов (in-memory queue, per-admin) ---
// ВАЖНО: маршруты должны идти ДО /orders/:orderId/* — иначе 'bulk-assign'
// будет воспринят как :orderId.
router.post('/orders/bulk-assign', adminController.startBulkAssign);
router.get('/orders/bulk-assign/active', adminController.getActiveBulkAssign);
router.post('/orders/bulk-assign/:batchId/retry-failed', adminController.retryBulkAssignFailed);
router.get('/orders/bulk-assign/:batchId', adminController.getBulkAssignStatus);

router.get('/orders/:orderId/details', adminController.getOrderDetails);
router.post('/orders/:orderId/assign', adminController.assignOrder);
router.post('/orders/:orderId/unassign', adminController.unassignOrder);
// Этикетка заказа (аналог /admin_send_label): без сотрудника — скачать себе,
// с сотрудником — отправить ему оповещение с кнопкой скачивания
router.get('/orders/:orderId/label', adminController.downloadOrderLabel);
router.post('/orders/:orderId/label/send', adminController.sendOrderLabelToEmployee);
router.get('/users/:id/orders', adminController.getUserOrders);
// Завершённые заказы: query userId (опционально — все сотрудники), days (период),
// limit (размер страницы или 'all' — полная выгрузка), offset (пагинация),
// orderId (подстрока номера заказа), offerId (подстрока артикула)
router.get('/orders/completed', adminController.getCompletedOrders);
// Фото-подтверждение сборки заказа (просмотр в «Завершённых заказах»)
router.get('/orders/:orderId/photos', adminController.getOrderPhotosForAdmin);
router.get('/users/:id/stats', adminController.getUserStats);

// --- Заработок ---
router.get('/earnings/monthly', adminController.exportMonthlyEarnings);
router.get('/earnings/active', adminController.getActiveEarningsAll);
router.get('/earnings/adjustments/:userId', adminController.getActiveAdjustments);
router.post('/earnings/adjust', adminController.addEarningsAdjustment);
router.post('/earnings/settle/:id', adminController.settleEarnings);
router.post('/earnings/reset', authorize(...STAFF_ROLES), adminController.resetAllEarnings); // персонал (admin/moderator/god)

// --- Административные команды ---
router.post('/assignments/clear', authorize(...STAFF_ROLES), adminController.clearAssignments);
router.post('/orders/reload-queue', authorize(...STAFF_ROLES), adminController.reloadQueue);

// --- Статистика товара: удаление (аналог /clear_product_stats) ---
router.delete('/product-stats/:offerId', adminController.deleteProductStats);

// --- Чёрный список клиентов (глобальный, users.db) ---
// client_id извлекается из posting_number: "91703548-0052-1" → "91703548".
// Вредитель один — магазинов много, поэтому общий список.
router.get('/client-blacklist', adminController.listClientBlacklist);
router.post('/client-blacklist', adminController.addToClientBlacklist);
router.delete('/client-blacklist/:clientId', adminController.removeFromClientBlacklist);

// --- 3D-модели (zip-архивы в S3, раздел «Модели») ---
// Модель на артикул — ОДИН zip-архив в корне бакета: s3://<bucket>/{offer_id}.zip.
// Лимит размера zip — MODELS_MAX_UPLOAD_MB (по умолчанию 1024 МБ = 1 ГБ).
// Жёсткая проверка «только .zip» выполняется в adminController.uploadModel
// (расширение имени файла + magic-байты архива): при отказе загрузивший
// получает live-оповещение, а запись в историю не создаётся.
const modelsUpload = multer({
  dest: 'uploads/',
  limits: {
    fileSize: (parseInt(process.env.MODELS_MAX_UPLOAD_MB, 10) || 1024) * 1024 * 1024,
  },
});
router.get('/models', requireModelsEnabled, adminController.listModels);
router.post('/models/upload', requireModelsEnabled, modelsUpload.single('file'), adminController.uploadModel);
router.delete('/models/:offerId', requireModelsEnabled, adminController.deleteModel);

// --- Планировщик: пауза/возобновление авто-проверки очереди (аналог /pause, /resume) ---
router.get('/scheduler/status', adminController.getSchedulerStatus);
router.post('/scheduler/pause', adminController.pauseScheduler);
router.post('/scheduler/resume', adminController.resumeScheduler);

module.exports = router;