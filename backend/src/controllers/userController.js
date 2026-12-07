const { Assignment, UserStats, Earnings, ProductStat, UserStore, User } = require('../models');
const { getUsersDB, getStoreDB } = require('../config/database');
const stores = require('../config/stores');
const UserMaterial = require('../models/UserMaterial');
const MaterialsService = require('../services/MaterialsService');
const Notification = require('../models/Notification');
const OrderService = require('../services/OrderService');
const OrderPhotoService = require('../services/OrderPhotoService');
const OzonService = require('../services/OzonService');
const NotificationService = require('../services/NotificationService');
const CooldownService = require('../services/CooldownService');
const PushService = require('../services/PushService');
const { getLocalDate, disableCache } = require('../utils');
const fs = require('fs');
const path = require('path');

// Строгое ограничение веса пластика в граммах (10 кг) — как в бот-версии
const MAX_WEIGHT_GRAMS = 10000;

// ============================================================================
// Все методы userController — store-scoped.
// storeId всегда берётся из req.storeId (резолвится по Host в server.js).
// Глобальные данные (users, notifications, push_subscriptions) — из общих БД;
// рабочие данные магазина — из store-N.db.
// ============================================================================

/**
 * Профиль текущего пользователя В КОНТЕКСТЕ МАГАЗИНА.
 * Глобальные поля users + per-store статус (роль, is_fired, коэф.) + статистика
 * магазина (user_stats, активные/завершённые назначения).
 */
exports.getProfile = async (req, res) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;

    const storeRecord = await UserStore.get(userId, storeId);
    const stats = await UserStats.getStats(storeId, userId);
    const activeOrders = await Assignment.getActiveOrders(storeId, userId);
    const completedOrders = await Assignment.getCompletedOrders(storeId, userId);

    res.json({
      ...req.user,
      // per-store блок — фронт показывает/скрывает разделы по этой роли
      store: storeRecord
        ? {
          role: storeRecord.role,
          is_fired: !!storeRecord.is_fired,
          earnings_factor: storeRecord.earnings_factor,
          was_employee: !!storeRecord.was_employee,
        }
        : null,
      stats,
      activeOrders,
      completedOrders,
    });
  } catch (err) {
    console.error(`[getProfile][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Отображаемое имя — глобальное поле users.display_name (своё у пользователя
 * во всех магазинах сразу).
 */
exports.updateDisplayName = async (req, res) => {
  try {
    const { displayName } = req.body;
    if (typeof displayName !== 'string' || displayName.trim().length < 1) {
      return res.status(400).json({ error: 'Укажите отображаемое имя' });
    }
    if (displayName.trim().length > 100) {
      return res.status(400).json({ error: 'Отображаемое имя: максимум 100 символов' });
    }
    const user = await User.update(req.user.id, { display_name: displayName.trim() });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    console.error(`[updateDisplayName][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/user/my-materials
 * Возвращает объединённый справочник (materials, colors) и текущее
 * состояние пользователя (material -> [colors]). Один round-trip
 * для страницы «Мои материалы».
 */
exports.getMyMaterials = async (req, res, next) => {
  try {
    const reference = MaterialsService.getMergedReference();
    const mine = await UserMaterial.listByUser(req.user.id);
    res.json({
      reference,
      mine,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/user/my-materials/:material
 * body: { colors: string[] } — заменяет цвета ОДНОГО материала.
 * Валидация: material ∈ reference.materials, colors ⊆ reference.colors.
 */
exports.updateMyMaterial = async (req, res, next) => {
  try {
    const material = String(req.params.material || '').trim();
    if (!material) {
      return res.status(400).json({ error: 'Не указан материал' });
    }

    const reference = MaterialsService.getMergedReference();
    if (!reference.materials.includes(material)) {
      return res.status(400).json({ error: `Неизвестный материал: ${material}` });
    }

    const rawColors = Array.isArray(req.body?.colors) ? req.body.colors : [];
    const colors = rawColors
      .map((c) => String(c || '').trim())
      .filter(Boolean);

    const bad = colors.filter((c) => !reference.colors.includes(c));
    if (bad.length) {
      return res.status(400).json({
        error: `Неизвестные цвета: ${bad.join(', ')}`,
      });
    }

    await UserMaterial.replaceMaterial(req.user.id, material, colors);

    res.json({
      ok: true,
      material,
      colors: Array.from(new Set(colors)),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Активные заказы сотрудника (с составом, фото, статусом статистики).
 */
exports.getActiveOrders = async (req, res, next) => {
  try {
    const orders = await OrderService.buildActiveOrders(req.storeId, req.user.id);
    res.json(orders);
  } catch (err) {
    console.error(`[getActiveOrders][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Завершённые заказы, ещё ожидающие отправки (awaiting_deliver).
 */
exports.getCompletedOrders = async (req, res, next) => {
  try {
    const orders = await OrderService.buildCompletedOrdersAwaitingDeliver(
      req.storeId,
      req.user.id
    );
    res.json(orders);
  } catch (err) {
    console.error(`[getCompletedOrders][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Обновить статусы всех заказов сотрудника (активные + завершённые).
 * Кулдаун 1 минута (middlewares/cooldown → CooldownService.touch).
 */
exports.refreshOrders = async (req, res, next) => {
  const storeId = req.storeId;
  const userId = req.user.id;
  try {
    const sync = await OrderService.syncOrderStatuses(storeId);
    await OrderService.cleanExpiredAssignments(storeId, sync.activeOrderIds, { userId });

    const [active, completed] = await Promise.all([
      OrderService.buildActiveOrders(storeId, userId),
      OrderService.buildCompletedOrdersAwaitingDeliver(storeId, userId),
    ]);

    // Кулдаун ставится ТОЛЬКО после успешной синхронизации
    CooldownService.touch('refreshOrders', storeId, userId);
    res.json({ active, completed, syncedAt: Date.now(), removed: sync.removed });
  } catch (err) {
    console.error(`[refreshOrders][store ${storeId}] Ошибка:`, err);
    res.status(400).json({ error: err.message });
  }
};

/**
 * Завершить заказ (требуется статистика по всем товарам).
 */
exports.finishOrder = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId } = req.params;
    const result = await OrderService.finishOrder(storeId, orderId, userId);
    res.json({
      message: 'Order finished',
      earnings: result.earnings,
      label: result.labelAvailable ? 'label available' : 'no label',
    });
  } catch (err) {
    console.error(`[finishOrder][store ${req.storeId}] Ошибка:`, err);
    res.status(400).json({ error: err.message });
  }
};

/**
 * Отменить заказ (с подтверждением на фронте).
 */
exports.cancelOrder = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId } = req.params;
    await OrderService.cancelOrder(storeId, orderId, userId);
    res.json({ message: 'Order cancelled' });
  } catch (err) {
    console.error(`[cancelOrder][store ${req.storeId}] Ошибка:`, err);
    res.status(400).json({ error: err.message });
  }
};

/**
 * Этикетка завершённого заказа.
 */
exports.getLabel = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId } = req.params;

    const labelBuffer = await OrderService.getLabel(storeId, orderId, userId);
    if (!labelBuffer) {
      return res.status(404).json({ error: 'Label not available' });
    }

    // Кулдаун ставится только после успешной выдачи
    // opts с orderId → кулдаун per-order 60 сек + global 15 сек
    CooldownService.touch('label', storeId, userId, { orderId });

    disableCache(res);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=label_${orderId}.pdf`);
    res.send(labelBuffer);
  } catch (err) {
    console.error(`[getLabel][store ${req.storeId}] Ошибка:`, err);
    res.status(400).json({ error: err.message });
  }
};

/**
 * Все этикетки для завершённых заказов сотрудника (склейка на стороне Ozon).
 */
exports.getAllLabels = async (req, res, next) => {
  const storeId = req.storeId;
  const userId = req.user.id;
  try {
    const pdfBuffer = await OrderService.getAllLabels(storeId, userId);
    if (!pdfBuffer) {
      CooldownService.touch('allLabels', storeId, userId, 1);
      return res.status(404).json({
        error: 'Нет этикеток для скачивания: нет завершённых заказов в статусе awaiting_deliver',
      });
    }
    CooldownService.touch('allLabels', storeId, userId, 0);
    disableCache(res);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=all_labels.pdf');
    res.send(pdfBuffer);
  } catch (err) {
    CooldownService.touch('allLabels', storeId, userId, 1);
    console.error(`[getAllLabels][store ${storeId}] Ошибка:`, err);
    res.status(400).json({ error: err.message });
  }
};

/**
 * Скачать этикетку, отправленную сотруднику администратором (label_sent).
 * Доступ: только если сотруднику отправляли оповещение с этим orderId
 * ИЗ ЭТОГО МАГАЗИНА. Файл: outputs/store-<id>/labels/<orderId>.pdf.
 */
exports.getSentLabel = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId } = req.params;

    if (!/^[\w-]+$/.test(orderId)) {
      return res.status(400).json({ error: 'Некорректный номер заказа' });
    }
    const notification = await Notification.findLatestByTypeAndOrder(
      userId,
      'label_sent',
      orderId,
      storeId
    );
    if (!notification) {
      return res.status(403).json({ error: 'Этикетка этого заказа не отправлялась вам' });
    }

    const filePath = path.join(
      __dirname,
      '../../outputs',
      `store-${storeId}`,
      'labels',
      `${orderId}.pdf`
    );
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({
        error: 'Файл этикетки не найден на сервере. Попросите администратора отправить её заново.',
      });
    }
    disableCache(res);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=label_${orderId}.pdf`);
    res.send(fs.readFileSync(filePath));
  } catch (err) {
    console.error(`[getSentLabel][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

// ============================================================================
// ФОТО-ПОДТВЕРЖДЕНИЕ ЗАКАЗОВ (per-store флаг user_stores.require_order_photo)
// ============================================================================

/**
 * POST /api/user/orders/:orderId/photos
 * multipart/form-data, поле photos[] (1–3 файла).
 * Загружает фото собранного заказа в S3. Разрешено только к заказу
 * в статусе 'assigned' (до завершения). После завершения — нельзя.
 */
exports.uploadOrderPhotos = async (req, res, next) => {
  // console.log('[uploadOrderPhotos] Content-Type:', req.headers['content-type']);
  // console.log('[uploadOrderPhotos] files type:', Array.isArray(req.files) ? `array(${req.files.length})` : typeof req.files);
  // console.log('[uploadOrderPhotos] body keys:', Object.keys(req.body || {}));
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId } = req.params;
    const files = Array.isArray(req.files) ? req.files : [];

    if (!files.length) {
      return res.status(400).json({ error: 'Не передано ни одного файла (поле photos)' });
    }

    const db = getStoreDB(storeId);
    const assignment = await db.get(
      `SELECT status FROM assignments
       WHERE order_id = ? AND user_id = ? AND status = 'assigned'`,
      orderId, userId
    );
    if (!assignment) {
      return res.status(404).json({
        error: 'Заказ не назначен вам или уже завершён — фото не принимаются',
      });
    }

    const uploaded = [];
    const errors = [];
    for (const f of files) {
      try {
        const photo = await OrderPhotoService.uploadPhoto(
          storeId, orderId, userId,
          { buffer: f.buffer, mime: f.mimetype, originalName: f.originalname }
        );
        uploaded.push(photo);
      } catch (err) {
        errors.push({ fileName: f.originalname, error: err.message });
      }
    }

    if (!uploaded.length) {
      return res.status(400).json({
        error: errors.map((e) => `${e.fileName}: ${e.error}`).join('; '),
        errors,
      });
    }

    console.log(
      `[USER][store ${storeId}] ${req.user?.name || userId} загрузил ` +
      `${uploaded.length}/${files.length} фото для заказа ${orderId}`
    );
    res.json({
      message:
        `Загружено ${uploaded.length} фото` +
        (errors.length ? ` (ошибок: ${errors.length})` : ''),
      uploaded,
      errors: errors.length ? errors : undefined,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
};

/**
 * GET /api/user/orders/:orderId/photos
 * Список СВОИХ фото по заказу + presigned URL для просмотра + лимиты.
 * Доступно для assigned и completed (сотрудник может посмотреть,
 * что он приложил к заказу).
 */
exports.listMyOrderPhotos = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId } = req.params;

    const db = getStoreDB(storeId);
    const assignment = await db.get(
      `SELECT status FROM assignments WHERE order_id = ? AND user_id = ?`,
      orderId, userId
    );
    if (!assignment) {
      return res.status(404).json({ error: 'Заказ не найден у вас' });
    }

    const photos = await OrderPhotoService.listByOrder(storeId, orderId, {
      ownOnly: true,
      ownUserId: userId,
    });
    res.json({
      orderId,
      photos,
      limits: {
        maxFiles: OrderPhotoService.MAX_FILES,
        maxSizeMb: OrderPhotoService.MAX_SIZE_MB,
        allowedMimes: OrderPhotoService.ALLOWED_MIMES,
      },
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
};

/**
 * DELETE /api/user/orders/:orderId/photos/:photoId
 * Удалить СВОЁ фото. Разрешено только до завершения заказа.
 * При удалении сбрасывается assignments.photo_approved_at (если был).
 */
exports.deleteMyOrderPhoto = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { orderId, photoId } = req.params;

    const db = getStoreDB(storeId);
    const assignment = await db.get(
      `SELECT status FROM assignments
       WHERE order_id = ? AND user_id = ? AND status = 'assigned'`,
      orderId, userId
    );
    if (!assignment) {
      return res.status(400).json({
        error: 'Нельзя удалять фото у завершённого заказа',
      });
    }

    await OrderPhotoService.deletePhoto(storeId, orderId, parseInt(photoId, 10), { userId });
    res.json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
};

/**
 * История заработка за месяц.
 */
exports.getMonthlyEarnings = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { month } = req.query;

    let fromDate, toDate;
    if (month) {
      if (!/^\d{4}-\d{2}$/.test(month)) {
        return res.status(400).json({ error: 'Invalid month format. Use YYYY-MM' });
      }
      const [year, m] = month.split('-').map(Number);
      fromDate = new Date(year, m - 1, 1).getTime();
      toDate = new Date(year, m, 1).getTime() - 1;
    } else {
      const now = getLocalDate();
      const year = now.getFullYear();
      const m = now.getMonth();
      fromDate = new Date(year, m, 1).getTime();
      toDate = new Date(year, m + 1, 1).getTime() - 1;
    }

    const history = await Earnings.getHistory(storeId, userId, fromDate, toDate);
    const total = history.reduce((sum, h) => sum + h.amount, 0);
    res.json({
      period: { from: fromDate, to: toDate },
      earnings: history,
      total,
      count: history.length,
    });
  } catch (err) {
    console.error(`[getMonthlyEarnings][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Активный заработок (с последнего расчёта).
 */
exports.getActiveEarnings = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const active = await Earnings.getActive(storeId, userId, 0, Date.now());
    const totalBase = active.reduce((sum, a) => sum + a.amount, 0);
    const adjustments = await Earnings.getActiveAdjustmentsSum(storeId, userId, 0, Date.now());
    res.json({
      baseEarnings: totalBase,
      adjustments,
      total: totalBase + adjustments,
      orders: active,
    });
  } catch (err) {
    console.error(`[getActiveEarnings][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Переключить приём заказов.
 * taking_orders — глобальное поле users (принимает ли человек заказы вообще,
 * во всех магазинах сразу). Кулдаун и оповещение — per-store.
 */
exports.toggleOrders = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const user = await User.getById(userId);
    if (!user) throw new Error('User not found');

    const newStatus = user.taking_orders === 1 ? 0 : 1;
    await User.update(userId, { taking_orders: newStatus });

    // Кулдаун: если запрос пришёл с магазинного домена — с ключом
    // 'storeId:userId'; если с глобального — 'null:userId' (единый для
    // всех магазинов, но отдельный от магазинных).
    CooldownService.touch('toggleOrders', req.storeId, userId);

    // Оповещение персоналу. Если контекст магазина известен — только ему.
    // Если нет (глобальный домен) — во ВСЕ магазины, где пользователь
    // числится сотрудником: каждый магазин получит свою запись в журнале.
    const payload = {
      userId,
      userName: user.name,
      takingOrders: newStatus === 1,
    };
    if (req.storeId) {
      NotificationService.notifyStaff('taking_orders_changed', payload, {
        storeId: req.storeId,
      });
    } else {
      const UserStore = require('../models/UserStore');
      const rows = await UserStore.listByUser(userId);
      for (const r of rows) {
        if (r.is_fired) continue;
        NotificationService.notifyStaff('taking_orders_changed', payload, {
          storeId: r.store_id,
        });
      }
    }

    res.json({ taking_orders: newStatus });
  } catch (err) {
    console.error(`[toggleOrders][store ${req.storeId || '—'}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Заполнить статистику товара (материал, цвет, вес).
 */
exports.fillStats = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const { offerId, material, color, weight } = req.body;
    if (!offerId || !material || !color || !weight) {
      return res.status(400).json({ error: 'Missing fields' });
    }

    const weightNormalized = String(weight).trim().replace(',', '.');
    const weightNum = Number(weightNormalized);
    if (!Number.isFinite(weightNum) || weightNum <= 0) {
      return res.status(400).json({ error: 'Вес должен быть положительным числом (например, 12.5)' });
    }
    if (!/^\d+(\.\d)?$/.test(weightNormalized)) {
      return res.status(400).json({ error: 'Вес указывается с точностью до 0.1 г (одна цифра после запятой)' });
    }
    if (weightNum > MAX_WEIGHT_GRAMS) {
      return res.status(400).json({ error: `Вес не может быть больше ${MAX_WEIGHT_GRAMS} г (10 кг)` });
    }

    await ProductStat.upsert(storeId, offerId, material, color, weightNum, userId);

    NotificationService.notifyStaff('stats_filled', {
      userId,
      userName: req.user.name,
      offerId,
      material,
      color,
      weight: weightNum,
    }, { storeId });

    res.json({ message: 'Stats saved' });
  } catch (err) {
    console.error(`[fillStats][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

// ============================================================================
// WEB PUSH: подписки устройства — ГЛОБАЛЬНЫЕ (не store-scoped).
// Одно устройство = одна подписка. Если пользователь подписан на push,
// он получает оповещения всех магазинов, где у него есть роль (вкладки
// на разных поддоменах → одна push-подписка на браузер). NotificationService
// сам решает, кому и на какой storeId слать (см. socket + push).
// ============================================================================

exports.getPushPublicKey = (req, res) => {
  const publicKey = PushService.publicKey;
  if (!publicKey) {
    return res.status(503).json({ error: 'Web Push не настроен на сервере' });
  }
  res.json({ publicKey });
};

exports.pushSubscribe = async (req, res) => {
  try {
    const { subscription } = req.body || {};
    if (!PushService.isValidSubscription(subscription)) {
      return res.status(400).json({ error: 'Некорректная подписка' });
    }
    const origin = req.headers.origin || null;
    const result = await PushService.subscribe(
      req.user.id,
      subscription,
      req.headers['user-agent'] || null,
      origin
    );

    // `dead_endpoint` и `push_disabled` — не ошибка сервера, а сигнал
    // клиенту: «не восстанавливай эту подписку». Клиент отпишется и создаст новую.
    if (result && result.ok === false) {
      return res.json({ ok: false, reason: result.reason || 'unknown' });
    }
    if (!result || !result.ok) {
      return res.status(500).json({ error: 'Не удалось сохранить подписку' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(`[pushSubscribe][store ${req.storeId}] Ошибка:`, err);
    NotificationService.logServerError('user.pushSubscribe', err, {
      storeId: req.storeId,
      userId: req.user?.id,
    });
    res.status(500).json({ error: err.message });
  }
};

exports.pushUnsubscribe = async (req, res) => {
  try {
    const { endpoint, all, device } = req.body || {};
    let removed;

    if (all) {
      // Полное отключение push для пользователя: флаг push_disabled=1
      // + удаление всех подписок (все устройства × все origin'ы).
      removed = await PushService.disableForUser(req.user.id);
    } else if (device) {
      // Logout: удаляем подписки ЭТОГО устройства (по user_agent).
      // Так push не «утечёт» на origin'ы, с которых юзер уже вышел.
      const ua = req.headers['user-agent'] || null;
      removed = await PushService.unsubscribeAllForDevice(req.user.id, ua);
    } else {
      // Точечное удаление одной подписки (endpoint текущего origin).
      if (typeof endpoint !== 'string' || !endpoint.trim()) {
        return res.status(400).json({ error: 'Укажите endpoint подписки' });
      }
      removed = await PushService.unsubscribe(req.user.id, endpoint.trim());
    }

    res.json({ ok: true, removed });
  } catch (err) {
    console.error(`[pushUnsubscribe][store ${req.storeId}] Ошибка:`, err);
    NotificationService.logServerError('user.pushUnsubscribe', err, {
      storeId: req.storeId,
      userId: req.user?.id,
    });
    res.status(500).json({ error: err.message });
  }
};

exports.getPushStatus = async (req, res) => {
  try {
    const count = await PushService.countForUser(req.user.id);
    const status = await PushService.getGlobalStatus(req.user.id);
    res.json({
      enabled: PushService.enabled,
      count,
      globallyDisabled: status.disabled,
    });
  } catch (err) {
    console.error(`[getPushStatus][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

exports.pushEnable = async (req, res) => {
  try {
    await PushService.enableForUser(req.user.id);
    res.json({ ok: true });
  } catch (err) {
    console.error(`[pushEnable][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Товары без заполненной статистики среди активных заказов сотрудника.
 */
exports.getMissingStats = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const activeOrders = await Assignment.getActiveOrders(storeId, userId);
    const missingOffers = new Set();

    for (const order of activeOrders) {
      const details = await OzonService.getOrderDetails(storeId, order.order_id);
      if (details && details.products) {
        for (const p of details.products) {
          if (!p.offer_id) continue;
          const stat = await ProductStat.get(storeId, p.offer_id);
          if (!stat) missingOffers.add(p.offer_id);
        }
      }
    }
    res.json({ missingOffers: Array.from(missingOffers) });
  } catch (err) {
    console.error(`[getMissingStats][store ${req.storeId}] Ошибка:`, err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Список магазинов, доступных текущему пользователю.
 *
 * Используется страницей «Глобальный профиль» (корневой домен): показывает
 * карточки магазинов, где пользователь имеет запись в user_stores, и
 * магазины без записи (можно предложить «запросить доступ»).
 *
 * Работает БЕЗ магазина в запросе (req.storeId = null) — это разрешено
 * резолвером для пути /user/stores.
 *
 * Ответ для каждого магазина реестра:
 *   {
 *     store_id, name, subdomain, client_origin,
 *     role: 'employee' | 'moderator' | 'admin' | 'god' | null,
 *     is_fired: boolean | null,       // null — записи нет
 *     earnings_factor: number | null,
 *     was_employee: boolean | null,
 *     has_access: boolean,            // есть ли доступ к сотрудническим фичам
 *   }
 */
exports.getUserStores = async (req, res) => {
  try {
    const userId = req.user.id;
    const UserStore = require('../models/UserStore');
    const stores = require('../config/stores');

    // Per-store записи пользователя
    const userStoreRows = await UserStore.listByUser(userId);
    const byStoreId = new Map(
      userStoreRows.map((r) => [String(r.store_id), r])
    );

    // Обходим ВСЕ зарегистрированные магазины (порядок — по STORE_ID)
    const allStoreIds = stores.getStoreIds();
    const result = allStoreIds.map((sid) => {
      const store = stores.getStore(sid);
      const record = byStoreId.get(sid);

      return {
        store_id: sid,
        name: store.name,
        subdomain: store.subdomain,
        client_origin: store.clientOrigin,
        // Записи может не быть — пользователь «глобальный», к магазину
        // отношения не имеет
        role: record ? record.role : null,
        is_fired: record ? !!record.is_fired : null,
        earnings_factor: record ? record.earnings_factor : null,
        was_employee: record ? !!record.was_employee : null,
        // Может ли пользователь войти в магазин как сотрудник/staff
        has_access: !!(record && !record.is_fired),
      };
    });

    res.json(result);
  } catch (err) {
    console.error('[getUserStores] Ошибка:', err);
    res.status(500).json({ error: err.message });
  }
};

/**
 * Глобальный заработок пользователя по всем магазинам, где он активен
 * (is_fired = 0). Для god — по всем магазинам реестра.
 *
 * GET /api/user/global-earnings?month=YYYY-MM
 *
 * Ответ:
 *   {
 *     month: '2026-10',
 *     active:  { baseEarnings, adjustments, total },
 *     monthly: { total, count },
 *     perStore: [{ storeId, storeName, active, monthly, count }]
 *   }
 */
exports.getGlobalEarnings = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const isGod = req.user.role === 'god';

    // Месяц
    const now = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const month = String(req.query.month || defaultMonth).trim();

    const m = /^(\d{4})-(\d{2})$/.exec(month);
    if (!m) return res.status(400).json({ error: 'Формат месяца: YYYY-MM' });
    const year = parseInt(m[1], 10);
    const monthIdx = parseInt(m[2], 10) - 1;
    if (monthIdx < 0 || monthIdx > 11) {
      return res.status(400).json({ error: 'Неверный месяц' });
    }
    // Границы месяца в локальном tz приложения (как TIMEZONE в config)
    const startMs = new Date(year, monthIdx, 1, 0, 0, 0, 0).getTime();
    const endMs = new Date(year, monthIdx + 1, 1, 0, 0, 0, 0).getTime();

    // Магазины с доступом
    let storeIds;
    if (isGod) {
      storeIds = stores.getStoreIds();
    } else {
      const usersDb = getUsersDB();
      const rows = await usersDb.all(
        'SELECT store_id FROM user_stores WHERE user_id = ? AND is_fired = 0',
        userId
      );
      storeIds = rows
        .map((r) => String(r.store_id))
        .filter((id) => stores[id]); // отсеиваем невалидные/удалённые
    }

    let totalBase = 0;
    let totalAdj = 0;
    let totalMonthly = 0;
    let totalCount = 0;
    const perStore = [];

    for (const storeId of storeIds) {
      try {
        const db = getStoreDB(storeId);
        const [activeRow, adjRow, monthlyRow] = await Promise.all([
          db.get(
            'SELECT COALESCE(SUM(amount), 0) AS total FROM earnings_active WHERE user_id = ?',
            userId
          ),
          db.get(
            'SELECT COALESCE(SUM(amount), 0) AS total FROM earnings_adjustments_active WHERE user_id = ?',
            userId
          ),
          db.get(
            `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt
             FROM earnings_history
             WHERE user_id = ? AND calculated_at >= ? AND calculated_at < ?`,
            userId, startMs, endMs
          ),
        ]);

        const base = Number(activeRow?.total) || 0;
        const adj = Number(adjRow?.total) || 0;
        const monthly = Number(monthlyRow?.total) || 0;
        const cnt = Number(monthlyRow?.cnt) || 0;

        if (base !== 0 || adj !== 0 || monthly !== 0) {
          perStore.push({
            storeId: String(storeId),
            storeName: stores[storeId].name,
            active: base + adj,
            monthly,
            count: cnt,
          });
        }

        totalBase += base;
        totalAdj += adj;
        totalMonthly += monthly;
        totalCount += cnt;
      } catch (err) {
        // Магазин может быть недоступен — пропускаем, но не роняем запрос
        console.warn(`[getGlobalEarnings] store ${storeId}:`, err.message);
      }
    }

    perStore.sort((a, b) => b.active - a.active);

    res.json({
      month,
      active: {
        baseEarnings: totalBase,
        adjustments: totalAdj,
        total: totalBase + totalAdj,
      },
      monthly: {
        total: totalMonthly,
        count: totalCount,
      },
      perStore,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Тонкий набор для формы «Заполнить статистику»:
 * только названия материалов (без цен за грамм) и цвета текущего магазина.
 *
 * Отдаём сотруднику (employee+) — до этого фронт бился в /admin/materials и
 * получал 403, показывая fallback. Цены за грамм — служебные данные магазина,
 * сотруднику не нужны; остаются в /admin/materials (персонал).
 *
 * Работает в контексте магазина (req.storeId) — на глобальном домене
 * маршрут не зарегистрирован (резолвер его не пропускает).
 */
exports.getMaterialsForForm = async (req, res, next) => {
  try {
    const storeId = req.storeId;
    const materials = MaterialsService.getMaterials(storeId);
    res.json({
      materialNames: Object.keys(materials || {}),
      colors: MaterialsService.getColors(storeId) || [],
    });
  } catch (err) {
    console.error(`[user.getMaterialsForForm][store ${req.storeId}] Ошибка:`, err);
    next(err);
  }
};

exports.getOrdersBundle = async (req, res) => {
  try {
    const storeId = req.storeId;
    const userId = req.user.id;
    const [a, c] = await Promise.allSettled([
      OrderService.buildActiveOrders(storeId, userId),
      OrderService.buildCompletedOrdersAwaitingDeliver(storeId, userId),
    ]);
    res.json({
      active: a.status === 'fulfilled' ? a.value : [],
      completed: c.status === 'fulfilled' ? c.value : [],
      errors: {
        active: a.status === 'rejected' ? a.reason.message : null,
        completed: c.status === 'rejected' ? c.reason.message : null,
      },
    });
  } catch (err) { next(err); }
};