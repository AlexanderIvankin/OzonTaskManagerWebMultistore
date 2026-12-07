const express = require('express');
const router = express.Router();
const { authenticate, requireEmployee, requireStoreAccess } = require('../middlewares/auth');
const { cooldown } = require('../middlewares/cooldown');
const userController = require('../controllers/userController');

const multer = require('multer');
const storedReturnsController = require('../controllers/storedReturnsController');
const config = require('../config');

// Импорт Excel: временное хранилище, лимит 5 МБ, только .xlsx/.xls
const storedReturnsUpload = multer({
  dest: 'uploads/',
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /\.(xlsx|xls)$/i.test(file.originalname || '');
    if (!ok) return cb(new Error('Ожидается Excel-файл (.xlsx / .xls)'));
    cb(null, true);
  },
});

// Фото-подтверждение заказов: до 3 файлов, до 15 МБ каждый, JPEG/PNG/WebP.
// memoryStorage — 45 МБ на заказ, прямая заливка в S3 без записи на диск.
const orderPhotosUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.orderPhotos.maxSizeMb * 1024 * 1024,
    files: config.orderPhotos.maxFiles,
  },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error(
        `Недопустимый тип файла: ${file.mimetype}. ` +
        `Разрешены JPEG, PNG, WebP.`
      ));
    }
    cb(null, true);
  },
});

// Аутентификация для всех маршрутов
router.use(authenticate);

// Профиль доступен всем авторизованным (даже с ролью 'user')
router.get('/profile', userController.getProfile);

// ===========================================================================
// Глобальные (не store-scoped) роуты — доступны ЛЮБОМУ авторизованному,
// в том числе на корневом домене без магазина (req.storeId = null).
// Размещены ДО requireEmployee.
// ===========================================================================

// Список магазинов пользователя (для страницы «Глобальный профиль»).
// Резолвер разрешает /user/stores без магазина — из него строится dashboard.
router.get('/stores', userController.getUserStores);

// Глобальный заработок сотрудника по всем магазинам
router.get('/global-earnings', userController.getGlobalEarnings);

// Заполнение/обновление наличия материалов для печати у сотрудника
router.get('/my-materials', requireStoreAccess, userController.getMyMaterials);
router.put('/my-materials/:material', requireStoreAccess, userController.updateMyMaterial);

// Web Push: подписки на оповещения.
// Подписаться может любой авторизованный (личные оповещения приходят всем
// ролям, включая 'user'). Канал доставки (Socket.IO или Web Push) выбирает
// NotificationService.
router.get('/push-public-key', userController.getPushPublicKey);
router.get('/push-status', userController.getPushStatus);
router.post('/push-subscribe', userController.pushSubscribe);
router.post('/push-unsubscribe', userController.pushUnsubscribe);

// Разрешить push обратно (снять глобальный флаг push_disabled).
// Браузер переподпишется при следующем входе, subscribe() увидит флаг=0.
router.post('/push-enable', userController.pushEnable);

// Приём заказов — сквозной флаг users.taking_orders (глобальный).
// Работает и на глобальном домене (req.storeId = null): сотрудник может
// отключить приём заказов сразу во всех магазинах, где он числится.
// Кулдаун — с ключом 'null:userId' (единый для всех магазинов).
router.post(
  '/toggle-orders',
  cooldown('toggleOrders', 'Переключение приёма заказов'),
  userController.toggleOrders,
);

// Отображаемое имя (display_name) — глобальное поле users.
// Редактируется ТОЛЬКО на странице GlobalProfile (корневой домен);
// в магазинах display_name показывается, но не редактируется.
// Работает без магазина (req.storeId = null на глобальном домене).
router.put('/display-name', userController.updateDisplayName);

// ===========================================================================
// ХРАНИЛИЩЕ ВОЗВРАТОВ (глобально, users.db)
// Доступно ЛЮБОМУ авторизованному (проверка «есть ли доступ хотя бы к одному
// магазину» — внутри controller.updateSettings). На store-домене эти же
// роуты работают — req.storeId используется как source_store_id.
// ===========================================================================
router.get('/returns-storage/settings', storedReturnsController.getSettings);
router.patch(
  '/returns-storage/settings',
  cooldown('toggleReturns', 'Переключение хранилища возвратов'),
  storedReturnsController.updateSettings,
);

router.get('/stored-returns', storedReturnsController.listMy);
router.post('/stored-returns', storedReturnsController.addManual);
router.post(
  '/stored-returns/import',
  storedReturnsUpload.single('file'),
  storedReturnsController.importExcel
);
router.delete('/stored-returns/:id', storedReturnsController.removeEntry);
// «Обнулить мой склад» (массовое soft-delete активных записей).
// POST (не DELETE) — это bulk-action, а не удаление ресурса по id.
router.post('/stored-returns/clear-all', storedReturnsController.clearAll);

// Для всех остальных маршрутов требуется роль сотрудника (employee, moderator, admin)
router.use(requireEmployee);

// ===========================================================================
// Роуты в контексте магазина (нужен сотрудник, req.storeId != null)
// ===========================================================================

// Названия материалов и цвета магазина — для формы «Заполнить статистику»
// (employee+; на /admin/materials у сотрудника не было доступа).
// Тонкий payload: без цен за грамм (они — только для персонала).
router.get('/materials', userController.getMaterialsForForm);

// Получить bundle "📮 Активных" и "🗳️ Завершённых" заказов сотрудника
router.get('/orders/bundle', userController.getOrdersBundle);

// "📮 Активные заказы"
router.get('/orders/active', userController.getActiveOrders);

// Завершённые заказы сотрудника, ещё ожидающие отправки (awaiting_deliver) —
// вкладка «🗳️ Завершённые заказы» (в каждой карточке кнопка «Скачать этикетку»)
router.get('/orders/completed', userController.getCompletedOrders);

// Обновить статусы всех заказов сотрудника (активные + завершённые) и получить
// оба списка: синхронизация с Ozon (2 запроса) + кулдаун 1 минута от спама
router.post(
  '/orders/refresh',
  cooldown('refreshOrders', 'Обновление заказов'),
  userController.refreshOrders
);


// Завершить заказ
router.post('/orders/:orderId/finish', userController.finishOrder);

// Отменить заказ
router.post('/orders/:orderId/cancel', userController.cancelOrder);

// Получить этикетку (кулдаун 1 мин после успеха — как /send_label в боте)
router.get(
  '/orders/:orderId/label',
  cooldown('label', 'Скачивание этикетки'),
  userController.getLabel
);

// Получить склейку всех этикеток (1 час после успеха / 1 мин после пустого ответа)
router.get(
  '/orders/labels/all',
  cooldown('allLabels', 'Скачивание всех этикеток'),
  userController.getAllLabels
);

// Скачать этикетку, отправленную администратором (label_sent)
router.get('/labels/:orderId/sent', userController.getSentLabel);

// === Фото-подтверждение сборки заказа (S3) ===
// Требование задаётся per-store (user_stores.require_order_photo).
// Разрешено только для заказов в статусе 'assigned' (до завершения).
router.post(
  '/orders/:orderId/photos',
  orderPhotosUpload.array('photos', config.orderPhotos.maxFiles),
  userController.uploadOrderPhotos,
);
router.get('/orders/:orderId/photos', userController.listMyOrderPhotos);
router.delete('/orders/:orderId/photos/:photoId', userController.deleteMyOrderPhoto);

// Заработок за месяц
router.get('/earnings/monthly', userController.getMonthlyEarnings);

// Активный заработок
router.get('/earnings/active', userController.getActiveEarnings);

// Заполнить статистику
router.post('/fill-stats', userController.fillStats);

// Получить не заполненные статистики
router.get('/missing-stats', userController.getMissingStats);

module.exports = router;