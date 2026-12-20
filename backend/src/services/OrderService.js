const OzonService = require('./OzonService');
const { Assignment, UserStats, Earnings, ProductStat } = require('../models');
const User = require('../models/User');
const UserStore = require('../models/UserStore');
const { getStoreDB } = require('../config/database');
const NotificationService = require('./NotificationService');
const {
  finishingOrders,
  pendingFinishConfirmations,
  pendingForms,
  processingOrders,
  productImagesCache,
  orderStateCache,
  downloadedLabels,
} = require('../state');
const EarningsService = require('./EarningsService');
const ModelService = require('./ModelService');
const StoredReturnsService = require('./StoredReturnsService');
const LabelCacheService = require('./LabelCacheService');
const ImageCacheService = require('./ImageCacheService');
const OrderDetailsCacheService = require('./OrderDetailsCacheService');
const OrderPhotoService = require('./OrderPhotoService');
const { mergeLabelBuffersIfNeeded } = require('../utils');

// Статусы Ozon, в которых заказ считается «живым» для сотрудника:
//   awaiting_packaging — активный заказ (в работе);
//   awaiting_deliver   — завершён, но этикетка ещё доступна (см. вкладку
//                        «Завершённые заказы»).
const ORDER_STATUS_PACKAGING = 'awaiting_packaging';
const ORDER_STATUS_DELIVER = 'awaiting_deliver';

// Страховочный TTL кэша фотографий (24 часа): записи, которые давно никто не
// запрашивал и которые не принадлежат ни одному «живому» заказу из кэша,
// вычищаются при синхронизации.
const PRODUCT_IMAGES_TTL_MS = 24 * 60 * 60 * 1000;

// ============================================================================
//  Глобальное состояние очереди — per-store.
//  Каждый магазин имеет свой список «новых заказов» и свой флаг «идёт
//  назначение». Ключ — строка storeId.
// ============================================================================
const pendingNewOrdersByStore = new Map();       // storeId -> []
const currentOrderProcessingByStore = new Map(); // storeId -> { order, timestamp } | undefined
const orderAssignRetriesByStore = new Map();     // storeId -> Map<orderId, count>

function getPendingList(storeId) {
  const key = String(storeId);
  if (!pendingNewOrdersByStore.has(key)) pendingNewOrdersByStore.set(key, []);
  return pendingNewOrdersByStore.get(key);
}

function getRetries(storeId) {
  const key = String(storeId);
  if (!orderAssignRetriesByStore.has(key)) orderAssignRetriesByStore.set(key, new Map());
  return orderAssignRetriesByStore.get(key);
}

// ============================================================================
//  Составные ключи in-memory кэшей (state.js): одна и та же строка orderId
//  теоретически может встретиться в двух магазинах — префиксуем storeId.
// ============================================================================
function stateKey(storeId, id) {
  return `${storeId}:${id}`;
}

const LABEL_DOWNLOADED_KEY = (storeId, userId, orderId) =>
  `${storeId}:${userId}:${orderId}`;

/**
 * Формирует компактный JSON-слепок деталей заказа для payload оповещения.
 */
function buildOrderNotificationDetails(details) {
  if (!details) return null;
  return {
    order_number: details.order_number || null,
    substatus: details.substatus || null,
    delivery_method: details.delivery_method
      ? {
        name: details.delivery_method.name || null,
        warehouse_id: details.delivery_method.warehouse_id || null,
      }
      : null,
    products: (details.products || []).map((p) => ({
      name: p.name || null,
      sku: p.sku || null,
      offer_id: p.offer_id || null,
      quantity: p.quantity || 1,
      price: p.price?.amount || null,
      currency: p.price?.currency || 'RUB',
    })),
    in_process_at: details.in_process_at || null,
    tracking_number: details.tracking_number || null,
  };
}

class OrderService {
  // =================================================================
  // 1. ОЧИСТКА УСТАРЕВШИХ НАЗНАЧЕНИЙ
  // =================================================================
  static async cleanExpiredAssignments(storeId, activeOrderIds, { userId = null } = {}) {
    console.log(`[OrderService][store ${storeId}] cleanExpiredAssignments начата`);
    const activeSet = new Set(activeOrderIds);
    const db = getStoreDB(storeId);

    // Забираем активные назначения + per-store статус сотрудника (is_fired
    // лежит в user_stores, не в users).
    const assignments = await db.all(
      `SELECT a.order_id, a.user_id, u.tg_user_id, u.name AS employee_name,
              COALESCE(us.is_fired, 0) AS is_fired,
              a.status AS local_status
       FROM assignments a
       LEFT JOIN usersdb.users u ON a.user_id = u.id
       LEFT JOIN usersdb.user_stores us ON us.user_id = a.user_id AND us.store_id = ?
       WHERE a.status = "assigned"${userId ? ' AND a.user_id = ?' : ''}`,
      ...(userId ? [storeId, userId] : [storeId])
    );

    for (const assignment of assignments) {
      const orderId = assignment.order_id;
      const compositeKey = stateKey(storeId, orderId);

      // === 1. Проверка зависших состояний завершения ===
      const finishState = finishingOrders.get(compositeKey);
      if (finishState) {
        const elapsed = Date.now() - finishState.startedAt;
        if (elapsed < 10 * 60 * 1000) {
          console.log(`[CLEAN][store ${storeId}] Заказ ${orderId} в процессе завершения (${Math.round(elapsed / 1000)} сек.), пропускаем`);
          continue;
        }
        console.warn(`[CLEAN][store ${storeId}] Заказ ${orderId} завис в finishingOrders на ${Math.round(elapsed / 60000)} мин. Принудительно удаляем.`);
        finishingOrders.delete(compositeKey);
        pendingFinishConfirmations.delete(compositeKey);
      }

      const confirmState = pendingFinishConfirmations.get(compositeKey);
      if (confirmState) {
        if (!confirmState.startedAt) {
          console.warn(`[CLEAN][store ${storeId}] Заказ ${orderId} имеет pendingFinishConfirmations без startedAt. Удаляем.`);
          pendingFinishConfirmations.delete(compositeKey);
        } else {
          const elapsed = Date.now() - confirmState.startedAt;
          if (elapsed > 10 * 60 * 1000) {
            console.warn(`[CLEAN][store ${storeId}] Заказ ${orderId} имеет зависшее pendingFinishConfirmations (${Math.round(elapsed / 60000)} мин), удаляем.`);
            pendingFinishConfirmations.delete(compositeKey);
          } else {
            console.log(`[CLEAN][store ${storeId}] Заказ ${orderId} ожидает подтверждения, пропускаем`);
            continue;
          }
        }
      }

      // === 2. Если заказ всё ещё в awaiting_packaging — пропускаем ===
      if (activeSet.has(orderId)) continue;

      // === 3. Если заказ уже завершён в БД — пропускаем ===
      if (assignment.local_status === 'completed') {
        console.log(`[CLEAN][store ${storeId}] Заказ ${orderId} уже завершён (status=completed), пропускаем`);
        continue;
      }

      const freshStatus = await db.get(
        'SELECT status FROM assignments WHERE order_id = ?',
        orderId
      );
      if (freshStatus && freshStatus.status === 'completed') {
        console.log(`[CLEAN][store ${storeId}] Заказ ${orderId} уже завершён (повторная проверка), пропускаем`);
        continue;
      }

      // === 4. Если сотрудник отсутствует или уволен — снимаем заказ ===
      if (!assignment.employee_name || assignment.is_fired === 1) {
        console.warn(`[CLEAN][store ${storeId}] Заказ ${orderId} назначен на некорректного сотрудника (user_id=${assignment.user_id}), снимаем`);
        await db.run('DELETE FROM assignments WHERE order_id = ?', orderId);

        NotificationService.notifyStaff('order_unassigned', {
          orderId,
          auto: true,
          reason: 'Сотрудник отсутствует или уволен',
          userName: assignment.employee_name || 'не найден',
        }, { storeId });
        NotificationService.notifyUser(assignment.user_id, 'order_unassigned', {
          orderId,
          auto: true,
          reason: 'Сотрудник отсутствует или уволен',
        }, { storeId });
        this.forgetOrderState(storeId, orderId, { prunePhotos: true });
        // Удаляем фото заказа из S3
        try {
          await OrderPhotoService.deleteAllForOrder(storeId, orderId);
        } catch (photoErr) {
          console.warn(
            `[CLEAN][store ${storeId}] Не удалось удалить фото ${orderId}:`,
            photoErr.message
          );
        }
        continue;
      }

      // === 5. Стандартное удаление: заказ больше не в awaiting_packaging ===
      console.log(`[CLEAN][store ${storeId}] Заказ ${orderId} больше не в awaiting_packaging, отменяем назначение у ${assignment.employee_name}`);
      await db.run('DELETE FROM assignments WHERE order_id = ?', orderId);

      NotificationService.notifyStaff('order_unassigned', {
        orderId,
        auto: true,
        reason: 'Заказ более не актуален (не в awaiting_packaging)',
        userName: assignment.employee_name,
      }, { storeId });
      NotificationService.notifyUser(assignment.user_id, 'order_unassigned', {
        orderId,
        auto: true,
        reason: 'Заказ более не актуален',
      }, { storeId });
      this.forgetOrderState(storeId, orderId, { prunePhotos: true });
      // Удаляем фото заказа из S3
      try {
        await OrderPhotoService.deleteAllForOrder(storeId, orderId);
      } catch (photoErr) {
        console.warn(
          `[CLEAN][store ${storeId}] Не удалось удалить фото ${orderId}:`,
          photoErr.message
        );
      }
    }

    console.log(`[OrderService][store ${storeId}] cleanExpiredAssignments завершена`);
  }

  // =================================================================
  // 2. ПРОВЕРКА НОВЫХ ЗАКАЗОВ
  // =================================================================
  static async checkNewOrders(storeId) {
    console.log(`[OrderService][store ${storeId}] Проверка новых заказов...`);
    try {
      const allOrders = await OzonService.fetchAwaitingOrders(storeId);
      const activeOrderIds = allOrders.map(o => o.posting_number);
      await OrderService.cleanExpiredAssignments(storeId, activeOrderIds);

      const pending = getPendingList(storeId);
      const storeKey = String(storeId);

      if (!allOrders.length) {
        if (pending.length === 0) {
          currentOrderProcessingByStore.delete(storeKey);
        }
        return;
      }

      const db = getStoreDB(storeId);
      // ВАЖНО: completed тоже исключаем. Ozon после ship-подтверждения не сразу
      // переводит заказ в awaiting_deliver (propagation delay 30с–5мин). В этот
      // промежуток /v4/posting/fbs/list всё ещё возвращает awaiting_packaging, и
      // без completed в фильтре заказ «возвращается» в очередь как новый.
      const knownOrderIds = (await db.all(
        `SELECT order_id FROM assignments WHERE status IN ('assigned', 'completed')`
      )).map(r => r.order_id);
      const knownSet = new Set(knownOrderIds);
      const newOrders = allOrders.filter(order => !knownSet.has(order.posting_number));
      if (!newOrders.length) return;

      // Текущий обрабатываемый заказ: если он больше не в списке — сбрасываем
      const current = currentOrderProcessingByStore.get(storeKey);
      const currentOrderId = current?.order?.posting_number;
      if (currentOrderId && !newOrders.some(o => o.posting_number === currentOrderId)) {
        console.log(`[CHECK][store ${storeId}] Текущий заказ ${currentOrderId} больше не в awaiting_packaging, сбрасываем`);
        currentOrderProcessingByStore.delete(storeKey);
      }

      // Обновляем per-store очередь
      pendingNewOrdersByStore.set(storeKey, newOrders);
      console.log(`[CHECK][store ${storeId}] Очередь обновлена, заказов: ${newOrders.length}`);

      // === ХРАНИЛИЩЕ ВОЗВРАТОВ: матчинг по offer_id/sku ===
      // Ищем готовые возвраты у сотрудников ЭТОГО магазина. Не блокируем
      // основной поток, если что-то упадёт: логируем и шлём как обычно.
      let storedMatchesByOrder = new Map();
      try {
        storedMatchesByOrder = await StoredReturnsService.findMatchesForOrders(
          storeId,
          newOrders.map((o) => ({
            orderId: o.posting_number,
            products: o.products || [],
          })),
        );
      } catch (storedErr) {
        console.error(`[CHECK][store ${storeId}] findMatchesForOrders:`, storedErr.message);
        NotificationService.logServerError(
          'OrderService.checkNewOrders.storedReturns',
          storedErr,
          { storeId }
        );
      }

      const ordersPayload = newOrders.map(o => ({
        posting_number: o.posting_number,
        products_count: o.products?.length || 0,
        stored_matches_count: (storedMatchesByOrder.get(o.posting_number) || []).length,
      }));

      NotificationService.notifyStaff(
        'new_orders_available',
        {
          count: newOrders.length,
          orders: ordersPayload,
          storedMatches: Array.from(storedMatchesByOrder.entries()).map(([orderId, ms]) => ({
            orderId,
            matches: ms,
          })),
        },
        { storeId, roles: ['moderator'], replaceUnreadType: 'new_orders_available', push: false },
      );

      // Отдельное «жирное» оповещение — только если есть совпадения.
      if (storedMatchesByOrder.size > 0) {
        NotificationService.notifyStaff(
          'stored_return_available',
          {
            count: storedMatchesByOrder.size,
            orders: Array.from(storedMatchesByOrder.entries()).map(([orderId, ms]) => ({
              orderId,
              matches: ms,
            })),
          },
          {
            storeId,
            roles: ['moderator'],
            replaceUnreadType: 'stored_return_available',
            push: false,
          }
        );
      }

      // Если нет активного заказа и есть заказы – берём первый
      if (!currentOrderProcessingByStore.has(storeKey) && newOrders.length) {
        currentOrderProcessingByStore.set(storeKey, { order: newOrders[0], timestamp: Date.now() });
      }

    } catch (err) {
      console.error(`[OrderService][store ${storeId}] Ошибка checkNewOrders:`, err);
      throw err;
    }
  }

  // =================================================================
  // 3. НАЗНАЧЕНИЕ ЗАКАЗА
  // =================================================================
  static async assignOrder(storeId, orderId, userId, adminId = null) {
    const compositeKey = stateKey(storeId, orderId);
    const storeKey = String(storeId);
    const pending = getPendingList(storeId);

    // Блокировка
    if (processingOrders.has(compositeKey)) {
      console.log(`[ASSIGN][store ${storeId}] Заказ ${orderId} уже обрабатывается, пропускаем.`);
      throw new Error('Заказ уже обрабатывается');
    }
    processingOrders.add(compositeKey);

    let queuedOrder = null;
    const queueIndex = pending.findIndex(o => o.posting_number === orderId);
    if (queueIndex !== -1) {
      queuedOrder = pending.splice(queueIndex, 1)[0];
      console.log(`[ASSIGN][store ${storeId}] Заказ ${orderId} удалён из очереди`);
    }
    const current = currentOrderProcessingByStore.get(storeKey);
    if (current?.order?.posting_number === orderId) {
      currentOrderProcessingByStore.delete(storeKey);
    }

    let assignedInDb = false;
    let employee = null;
    let orderDetails = null;

    try {
      // Проверка сотрудника
      employee = await User.getById(userId);
      if (!employee) throw new Error(`Сотрудник с ID ${userId} не найден.`);

      // Per-store статус: запись в user_stores обязательна (иначе человек не
      // числится сотрудником этого магазина) и is_fired должен быть 0.
      const storeRecord = await UserStore.get(userId, storeId);
      if (!storeRecord) {
        throw new Error(`Пользователь ${employee.name} не привязан к магазину ${storeId}.`);
      }
      if (storeRecord.is_fired) {
        throw new Error(`Сотрудник ${employee.name} уволен в магазине ${storeId}.`);
      }

      // Snapshot флагов фото-подтверждения — чтобы включение флага
      // после назначения не «догоняло» уже выданный заказ.
      const photoRequired = storeRecord.require_order_photo ? 1 : 0;
      const photoStaffApprovalRequired = storeRecord.require_order_photo_staff_approval ? 1 : 0;

      // Создателю ('god') заказы не назначаются — он вне списков сотрудников.
      // Исключение: Создатель может назначить заказ самому себе (для тестов).
      if (employee.role === 'god') {
        if (!adminId || adminId !== userId) {
          throw new Error(`Заказ нельзя назначить Создателю.`);
        }
      }

      // Получение деталей заказа (per-store клиент Ozon)
      orderDetails = await OzonService.getOrderDetails(storeId, orderId);
      if (!orderDetails) throw new Error(`Не удалось получить детали заказа ${orderId}.`);

      // Очистка старых состояний
      await this.clearOrderState(storeId, orderId);

      // Защита от повторного назначения уже завершённого заказа.
      // Инцидент 86447867-0233-3 (20.12): заказ завершён → кэш списка
      // отдал его снова → админ назначил повторно → UPSERT перезаписал
      // completed → assigned → cleanExpired снял assignment. Заработок
      // остался без assignment. Двойная защита (эта + CASE в SQL выше).
      const existingAssignment = await Assignment.getByOrderId(storeId, orderId);
      if (existingAssignment && existingAssignment.status === 'completed') {
        throw new Error(
          `Заказ ${orderId} уже завершён — повторное назначение невозможно`
        );
      }

      // Назначение в БД (store-N.db)
      await Assignment.assign(storeId, orderId, userId, {
        photoRequired,
        photoStaffApprovalRequired,
      });
      assignedInDb = true;
      console.log(`[ASSIGN][store ${storeId}] Заказ ${orderId} записан в БД за сотрудником ${employee.name}`);

      // Снимок заказа в кэше
      this.cacheOrderState(storeId, orderId, {
        userId,
        status: orderDetails.status || ORDER_STATUS_PACKAGING,
        details: orderDetails,
        assignedAt: Date.now(),
        completedAt: null,
      });

      // === ПРОВЕРКА СТАТИСТИКИ (per-store product_stats) ===
      const missingStats = [];
      for (const product of orderDetails.products || []) {
        const offerId = product.offer_id;
        if (!offerId) continue;
        const stats = await ProductStat.get(storeId, offerId);
        if (!stats) missingStats.push(offerId);
      }

      // === ОПОВЕЩЕНИЕ О НАЗНАЧЕНИИ ===
      const adminUser = adminId ? await User.getById(adminId) : null;
      const assignPayload = {
        orderId,
        userId,
        userName: employee.name,
        adminId: adminId || null,
        adminName: adminUser?.name || (adminId ? String(adminId) : null),
        missingStats,
        details: buildOrderNotificationDetails(orderDetails),
      };
      NotificationService.notifyUser(userId, 'order_assigned', assignPayload, { storeId });
      NotificationService.notifyStaff('order_assigned', assignPayload, { storeId });

      // === 3D-МОДЕЛИ ===
      // Модели и их выдача глобальны (models.db), но если магазин отключил
      // модели (DISABLE_MODELS=true) — пропускаем выдачу.
      let modelsSummary = null;
      const store = require('../config/stores').getStore(storeId);
      if (!store.features.disableModels) {
        try {
          modelsSummary = await ModelService.issueForAssignment(
            orderId,
            userId,
            employee,
            orderDetails,
            { storeId },
          );
        } catch (modelsErr) {
          console.error(`[ASSIGN][store ${storeId}] Ошибка выдачи 3D-моделей для ${orderId}:`, modelsErr);
          NotificationService.notifyStaff('order_assign_error', {
            orderId,
            error: `Выдача 3D-моделей: ${modelsErr.message}`,
            userName: employee.name,
          }, { storeId });
        }
      }

      getRetries(storeId).delete(orderId);
      console.log(`[ASSIGN][store ${storeId}] Заказ ${orderId} успешно назначен сотруднику ${employee.name} (ID ${employee.id})`);
      return { success: true, employee };

    } catch (err) {
      console.error(`[ASSIGN][store ${storeId}] Ошибка назначения заказа ${orderId}:`, err);

      if (assignedInDb) {
        console.error(`[ASSIGN][store ${storeId}] Заказ ${orderId} уже назначен в БД, в очередь не возвращаем.`);
        NotificationService.notifyStaff('order_assign_error', {
          orderId,
          error: err.message,
          userName: employee?.name || userId,
        }, { storeId });
        NotificationService.logServerError('OrderService.assignOrder', err, {
          storeId, orderId, phase: 'after_db_write',
        });
      } else {
        const retriesMap = getRetries(storeId);
        let retries = retriesMap.get(orderId) || 0;
        retries++;
        retriesMap.set(orderId, retries);

        if (retries <= 3) {
          if (!pending.some(o => o.posting_number === orderId)) {
            if (!queuedOrder) {
              try {
                queuedOrder = await OzonService.fetchAwaitingOrdersById(storeId, orderId);
              } catch (e) {
                queuedOrder = { posting_number: orderId, products: [] };
              }
            }
            if (queuedOrder) {
              pending.unshift(queuedOrder);
              console.log(`[ASSIGN][store ${storeId}] Заказ ${orderId} возвращён в очередь (попытка ${retries}/3).`);
            }
          }
        } else {
          console.error(`[ASSIGN][store ${storeId}] Заказ ${orderId} не удалось назначить после 3 попыток.`);
          NotificationService.notifyStaff('order_assign_failed', {
            orderId,
            error: err.message,
            attempts: retries,
          }, { storeId });
          NotificationService.logServerError('OrderService.assignOrder', err, {
            storeId, orderId, attempts: retries,
          });
          retriesMap.delete(orderId);
        }
      }
      throw err;
    } finally {
      processingOrders.delete(compositeKey);
      console.log(`[ASSIGN][store ${storeId}] Блокировка для ${orderId} снята.`);
    }
  }

  // =================================================================
  // 4. ЗАВЕРШЕНИЕ ЗАКАЗА
  // =================================================================
  static async finishOrder(storeId, orderId, userId) {
    console.log(`[FINISH][store ${storeId}] === Начало завершения заказа ${orderId} сотрудником ${userId} ===`);
    let transactionCompleted = false;
    let consumedStoredReturns = [];
    const compositeKey = stateKey(storeId, orderId);

    // Блокировка от параллельных завершений (двойной клик, оба девайса).
    // assignOrder уже использует processingOrders — расширяем на finishOrder.
    // Это гарантирует: пока идёт ship-запрос к Ozon, второй finishOrder
    // получит понятную ошибку «уже обрабатывается», а не 400 от Ozon.
    if (processingOrders.has(compositeKey)) {
      throw new Error(`Заказ ${orderId} уже обрабатывается (завершается)`);
    }
    processingOrders.add(compositeKey);

    try {
      const db = getStoreDB(storeId);
      const assignment = await db.get(
        `SELECT status, photo_required, photo_staff_approval_required, photo_approved_at
         FROM assignments
         WHERE order_id = ? AND user_id = ? AND status = "assigned"`,
        orderId, userId
      );
      if (!assignment) {
        // Идемпотентность: если заказ УЖЕ завершён этим же сотрудником —
        // возвращаем успех вместо ошибки. Пользователь мог кликнуть повторно,
        // не увидев обновления UI (или это retry после сетевого сбоя).
        const completed = await db.get(
          'SELECT status FROM assignments WHERE order_id = ? AND user_id = ?',
          orderId, userId
        );
        if (completed?.status === 'completed') {
          console.log(`[FINISH][store ${storeId}] Заказ ${orderId} уже завершён — возвращаю успех`);
          return { success: true, alreadyCompleted: true, earnings: 0, labelAvailable: false };
        }
        throw new Error(`Заказ ${orderId} уже завершён или не найден.`);
      }

      // === GATE: фото-подтверждение сборки ===
      // Snapshot на момент назначения: если флаг был выключен — заказ
      // можно завершить без фото, даже если сейчас флаг включён.
      if (assignment.photo_required) {
        const photoRow = await db.get(
          'SELECT COUNT(*) AS cnt FROM order_photos WHERE order_id = ? AND user_id = ?',
          orderId, userId
        );
        if (!photoRow || photoRow.cnt === 0) {
          throw new Error(
            'Перед завершением заказа загрузите 1–3 фото собранного заказа.'
          );
        }
        if (assignment.photo_staff_approval_required && !assignment.photo_approved_at) {
          throw new Error(
            'Фотографии ожидают подтверждения персонала — завершение пока недоступно.'
          );
        }
      }

      const user = await User.getById(userId);
      if (!user) throw new Error('Пользователь не найден');

      // Для расчёта заработка нужен per-store коэффициент
      const storeRecord = await UserStore.get(userId, storeId);
      const earningsFactor = storeRecord?.earnings_factor ?? 1.0;

      // 1. Сумма заказа
      console.log(`[FINISH][store ${storeId}] Запрашиваем сумму заказа ${orderId}`);
      const orderAmount = await OzonService.getOrderTotalAmount(storeId, orderId);
      console.log(`[FINISH][store ${storeId}] Сумма заказа: ${orderAmount}`);

      // 2. Расчёт заработка
      console.log(`[FINISH][store ${storeId}] Запрашиваем детали заказа ${orderId}`);
      const orderDetails = await OzonService.getOrderDetails(storeId, orderId);
      console.log(`[FINISH][store ${storeId}] Детали заказа получены`);

      let earningsData = null;
      if (orderDetails && orderDetails.products) {
        earningsData = await EarningsService.calculateOrderEarnings(
          storeId, orderDetails, { ...user, earnings_factor: earningsFactor }
        );
        if (!earningsData.allHaveStats) {
          console.warn(`[FINISH][store ${storeId}] Не все товары имеют статистику для заказа ${orderId}`);
        }
      }
      console.log(`[FINISH][store ${storeId}] Заработок рассчитан`);

      // 3. Подтверждение сборки
      try {
        const shipResult = await OzonService.confirmPostingShip(storeId, orderId);
        console.log(`[SHIP][store ${storeId}] ${orderId} — OK, result=${JSON.stringify(shipResult?.result || [])}`);
        // Статус в Ozon изменился (awaiting_packaging → awaiting_deliver).
        // Сбрасываем кэш деталей — следующий getOrderDetails (sync после ship,
        // или UI) получит свежие данные, а не устаревший снимок.
        OrderDetailsCacheService.invalidate(storeId, orderId);
      } catch (shipError) {
        if (shipError.message && shipError.message.includes('не в статусе awaiting_packaging')) {
          console.warn(`[FINISH][store ${storeId}] Заказ ${orderId} уже подтверждён (статус не awaiting_packaging)`);
        } else if (shipError.response?.status === 400 && shipError.response?.data?.code === 3) {
          // Ozon вернул HAS_INCORRECT_STATUS. Перепроверяем реальный статус:
          // — awaiting_deliver → заказ уже отправлен (параллельно или ранее) → ОК
          // — cancelled       → заказ отменён → ошибка с понятным текстом
          // — awaiting_packaging → странно, Ozon непоследователен → ошибка
          const fresh = await OzonService.getOrderDetails(storeId, orderId);
          const s = fresh?.status;
          console.warn(
            `[FINISH][store ${storeId}] Заказ ${orderId}: Ozon вернул HAS_INCORRECT_STATUS, ` +
            `фактический статус: ${s || '—'}`
          );
          if (s === 'awaiting_deliver' || s === 'delivering' || s === 'delivered') {
            // Уже отправлен — считаем подтверждённым, продолжаем к COMMIT
            console.log(`[FINISH][store ${storeId}] Заказ ${orderId}: уже отправлен, фиксируем как завершённый`);
          } else if (s === 'cancelled') {
            throw new Error(`Заказ ${orderId} отменён Ozon — завершение невозможно`);
          } else {
            throw shipError;
          }
        } else {
          if (shipError.response?.data) {
            console.error(
              `[FINISH][store ${storeId}] ship ${orderId} упал: HTTP ${shipError.response.status}, ` +
              `data=${JSON.stringify(shipError.response.data)}`
            );
          }
          throw shipError;
        }
      }

      // Этикетка запрашивается клиентом отдельно (GET /api/user/orders/:orderId/label),
      // когда status перейдёт в "awaiting_deliver" (см. их рекомендацию: 45–60 сек после сборки).

      // let labelBuffer = await OzonService.getPackageLabel(storeId, orderId);

      // ========== ТРАНЗАКЦИЯ БД (store-N.db) ==========
      await db.run('BEGIN TRANSACTION');

      try {
        await UserStats.incrementStats(storeId, userId, orderAmount);

        if (earningsData && earningsData.total > 0) {
          const existing = await db.get(
            'SELECT id FROM earnings_history WHERE order_id = ?',
            orderId
          );

          if (!existing) {
            await Earnings.saveHistory(storeId, userId, orderId, earningsData.total);
            await Earnings.saveActive(storeId, userId, orderId, earningsData.total);
          }
        }

        await Assignment.complete(storeId, orderId, {
          orderAmount,
          products: orderDetails?.products || null,
        });

        await db.run('COMMIT');
        transactionCompleted = true;

        console.log(
          `[FINISH][store ${storeId}] Транзакция закоммичена для заказа ${orderId}`
        );

      } catch (txError) {
        // Откатываем только если транзакция ещё не завершена.
        if (!transactionCompleted) {
          try {
            await db.run('ROLLBACK');
          } catch (rollbackError) {
            console.error(
              `[FINISH][store ${storeId}] Ошибка ROLLBACK для заказа ${orderId}:`,
              rollbackError
            );
          }
        }

        console.error(
          `[FINISH][store ${storeId}] Ошибка в транзакции для заказа ${orderId}:`,
          txError
        );

        throw txError;
      }

      // === СПИСАНИЕ ИЗ ХРАНИЛИЩА ВОЗВРАТОВ ===
      // Выполняется строго ПОСЛЕ успешного COMMIT.
      try {
        consumedStoredReturns = await StoredReturnsService.consumeForOrder(
          userId,
          orderId,
          storeId,
          orderDetails?.products || []
        );

        if (consumedStoredReturns.length) {
          console.log(
            `[FINISH][store ${storeId}] Списано из хранилища возвратов: ` +
            `${consumedStoredReturns.reduce((s, c) => s + c.quantity, 0)} шт. ` +
            `(${consumedStoredReturns.length} партий)`
          );
        }

      } catch (consumeErr) {
        console.error(
          `[FINISH][store ${storeId}] consumeForOrder упал:`,
          consumeErr
        );

        NotificationService.logServerError(
          'OrderService.finishOrder.storedReturns',
          consumeErr,
          { storeId, orderId, userId }
        );

        NotificationService.notifyStaff('stored_return_consume_failed', {
          orderId,
          userName: user.name,
          error: consumeErr.message,
        }, { storeId });
      }

      // === СИНХРОНИЗАЦИЯ С OZON ПОСЛЕ ЗАВЕРШЕНИЯ ===
      this.cacheOrderState(storeId, orderId, {
        userId,
        status: ORDER_STATUS_DELIVER,
        details: orderDetails || null,
        completedAt: Date.now(),
      });
      try {
        const freshDetails = await OzonService.getOrderDetails(storeId, orderId);
        if (freshDetails) {
          this.cacheOrderState(storeId, orderId, {
            status: freshDetails.status || ORDER_STATUS_DELIVER,
            details: freshDetails,
          });
          if (freshDetails.status && freshDetails.status !== ORDER_STATUS_DELIVER) {
            // console.warn(
            //   `[FINISH][store ${storeId}] Заказ ${orderId} после подтверждения сборки в статусе "${freshDetails.status}" ` +
            //   `(ожидался awaiting_deliver) — этикетка может быть недоступна`
            // );
          }
        }
      } catch (syncErr) {
        console.error(`[FINISH][store ${storeId}] Не удалось синхронизировать статус заказа ${orderId}:`, syncErr.message);
        NotificationService.logServerError('OrderService.finishOrder.sync', syncErr, { storeId, orderId });
      }

      const finishedPayload = {
        orderId,
        labelAvailable: false,
        labelPending: true,
        earnings: earningsData?.total || 0,
        earningsDetails: (earningsData?.details || []).map((item) => ({
          offerId: item.offerId,
          productName: item.productName,
          material: item.material,
          weight: item.weight,
          quantity: item.quantity,
          earningsPerUnit: item.earningsPerUnit,
          totalForProduct: item.totalForProduct,
          isSpecial: item.isSpecial,
        })),
        // NEW: что списали из хранилища возвратов (пойдёт в order_finished)
        consumedStoredReturns: consumedStoredReturns.map((c) => ({
          lozon_id: c.lozon_id,
          box_number: c.box_number,
          quantity: c.quantity,
          offer_id: c.offer_id,
          sku: c.sku,
        })),
      };
      NotificationService.notifyUser(userId, 'order_finished', finishedPayload, { storeId });
      NotificationService.notifyStaff('order_finished', {
        orderId,
        userId,
        userName: user.name,
        ...finishedPayload,
      }, { storeId });

      await this.clearOrderState(storeId, orderId);

      console.log(`[FINISH][store ${storeId}] === Заказ ${orderId} успешно завершён ===`);

      // Фоновая доготовка этикетки: Ozon переводит заказ в "awaiting_deliver" асинхронно.
      // Через ~60 сек пробуем получить этикетку и уведомить сотрудника,
      // чтобы ему не пришлось вручную жать «Обновить» в «Завершённых заказах».
      setTimeout(() => {
        this.tryFetchLabelWithNotification(storeId, orderId, userId)
          .catch((err) => console.warn(
            `[FINISH][store ${storeId}] Фоновая доготовка этикетки ${orderId}:`,
            err.message
          ));
      }, 60000);

      return { success: true, earnings: earningsData?.total || 0, labelAvailable: false };

    } catch (err) {
      console.error(`[FINISH][store ${storeId}] Ошибка при завершении заказа ${orderId}:`, err);
      throw err;
    } finally {
      processingOrders.delete(compositeKey);
      if (!transactionCompleted) {
        console.log(`[FINISH][store ${storeId}] Принудительно удаляем флаги для ${orderId}`);
        finishingOrders.delete(compositeKey);
        pendingFinishConfirmations.delete(compositeKey);
      }
    }
  }

  // =================================================================
  // 5. ОТМЕНА ЗАКАЗА
  // =================================================================
  static async cancelOrder(storeId, orderId, userId) {
    console.log(`[CANCEL][store ${storeId}] Отмена заказа ${orderId} пользователем ${userId}`);
    const db = getStoreDB(storeId);

    const assignment = await db.get(
      'SELECT * FROM assignments WHERE order_id = ? AND user_id = ? AND status = "assigned"',
      orderId, userId
    );
    if (!assignment) throw new Error('Заказ не найден или не назначен вам');

    await db.run('DELETE FROM assignments WHERE order_id = ?', orderId);
    this.forgetOrderState(storeId, orderId);
    // Удаляем фото заказа из S3 (best effort — не блокируем отмену)
    try {
      await OrderPhotoService.deleteAllForOrder(storeId, orderId);
    } catch (photoErr) {
      console.warn(
        `[CANCEL][store ${storeId}] Не удалось удалить фото ${orderId}:`,
        photoErr.message
      );
    }
    await UserStats.incrementCanceled(storeId, userId);

    const cancelledUser = await User.getById(userId);
    NotificationService.notifyUser(userId, 'order_cancelled', { orderId }, { storeId });
    NotificationService.notifyStaff('order_cancelled', {
      orderId,
      userId,
      userName: cancelledUser?.name || userId,
    }, { storeId });

    await this.reloadQueue(storeId);
    return { success: true };
  }

  static async unassignOrder(storeId, orderId, adminId) {
    console.log(`[UNASSIGN][store ${storeId}] Снятие заказа ${orderId} администратором ${adminId}`);
    const db = getStoreDB(storeId);

    const assignment = await db.get(
      'SELECT * FROM assignments WHERE order_id = ? AND status = "assigned"',
      orderId
    );
    if (!assignment) throw new Error('Заказ не назначен');

    const userId = assignment.user_id;
    await db.run('DELETE FROM assignments WHERE order_id = ?', orderId);
    this.forgetOrderState(storeId, orderId);
    // Удаляем фото заказа из S3 (best effort — не блокируем отмену)
    try {
      await OrderPhotoService.deleteAllForOrder(storeId, orderId);
    } catch (photoErr) {
      console.warn(
        `[UNASSIGN][store ${storeId}] Не удалось удалить фото ${orderId}:`,
        photoErr.message
      );
    }

    const unassignedUser = await User.getById(userId);
    NotificationService.notifyUser(userId, 'order_unassigned', {
      orderId,
      auto: false,
      reason: 'Снят администратором',
    }, { storeId });
    NotificationService.notifyStaff('order_unassigned', {
      orderId,
      userId,
      adminId,
      userName: unassignedUser?.name || userId,
      reason: 'Снят администратором',
    }, { storeId });

    await this.reloadQueue(storeId);
    return { success: true };
  }

  // =================================================================
  // 6. ПОЛУЧЕНИЕ ЭТИКЕТКИ
  // =================================================================
  static async getLabel(storeId, orderId, userId) {
    const db = getStoreDB(storeId);
    const assignment = await db.get(
      'SELECT * FROM assignments WHERE order_id = ? AND user_id = ? AND status = "completed"',
      orderId, userId
    );
    if (!assignment) {
      // Диагностика: что реально лежит в assignments по этому orderId?
      const any = await db.get(
        'SELECT user_id, status, completed_at, earnings_revoked_at FROM assignments WHERE order_id = ?',
        orderId
      );
      console.warn(
        `[getLabel][store ${storeId}] assignment не найден: orderId=${orderId}, userId=${userId}, ` +
        `что есть в БД по этому orderId: ${any ? JSON.stringify(any) : 'пусто'}`
      );
      throw new Error('Заказ не найден или не завершён');
    }

    // === FAST-PATH: кэш ===
    // Если PDF уже кэширован (после tryFetchLabelWithNotification или прошлого
    // ручного скачивания) — отдаём мгновенно, Ozon не дёргаем.
    // Это работает даже если заказ уже ушёл из awaiting_deliver — пользователь
    // просто перекачивает ранее полученную этикетку.
    const cached = LabelCacheService.get(storeId, orderId);
    if (cached) {
      console.log(
        `[getLabel][store ${storeId}] ${orderId}: served from cache (${(cached.length / 1024).toFixed(0)} КБ)`
      );
      this.markLabelDownloaded(storeId, userId, orderId);
      return cached;
    }

    // === MISS: идём в Ozon ===
    const details = await OzonService.getOrderDetails(storeId, orderId);
    if (!details) throw new Error('Не удалось получить данные заказа из Ozon');

    // ждём перехода заказа в статус "awaiting_deliver"
    if (details.status !== 'awaiting_deliver') {
      throw new Error(
        `Этикетка ещё не доступна: заказ в статусе "${details.status}". Повторите через минуту.`
      );
    }

    const labelBuffer = await OzonService.getPackageLabel(storeId, orderId, {
      pollDelays: [2000, 3000, 3000, 3000, 5000],
      taskRetries: 1,
    });

    // Кэшируем (best effort — ошибка записи не должна ломать скачивание)
    try {
      LabelCacheService.set(storeId, orderId, labelBuffer);
      console.log(
        `[getLabel][store ${storeId}] ${orderId}: fetched from Ozon + cached (${(labelBuffer.length / 1024).toFixed(0)} КБ)`
      );
    } catch (cacheErr) {
      console.warn(`[getLabel] cache write failed (${orderId}):`, cacheErr.message);
    }

    // пометить как скачано (и в памяти, и в orderStateCache)
    this.markLabelDownloaded(storeId, userId, orderId);

    return labelBuffer;
  }

  // =================================================================
  //  Пометка «этикетка скачана». Вызывается из getLabel / getAllLabels
  //  после успешной выдачи файла клиенту.
  //
  //  Для полной устойчивости к рестарту — добавить параллельно:
  //    await db.run(
  //      'UPDATE assignments SET label_downloaded_at = CURRENT_TIMESTAMP ' +
  //      'WHERE order_id = ? AND user_id = ?',
  //      orderId, userId
  //    );
  //  и при сборке списков читать это поле как fallback.
  // =================================================================
  static markLabelDownloaded(storeId, userId, orderId) {
    if (!orderId) return;
    const key = LABEL_DOWNLOADED_KEY(storeId, userId, orderId);
    if (!downloadedLabels.has(key)) {
      downloadedLabels.set(key, Date.now());
    }
    // зеркалим в orderStateCache — чтобы попало в buildActiveOrders /
    // buildCompletedOrdersAwaitingDeliver без отдельных запросов
    this.cacheOrderState(storeId, orderId, { labelDownloadedAt: Date.now() });
  }

  static isLabelDownloaded(storeId, userId, orderId) {
    return downloadedLabels.has(LABEL_DOWNLOADED_KEY(storeId, userId, orderId));
  }

  static getLabelDownloadedAt(storeId, userId, orderId) {
    const state = this.getOrderState(storeId, orderId);
    if (state && state.labelDownloadedAt) return state.labelDownloadedAt;
    return downloadedLabels.get(LABEL_DOWNLOADED_KEY(storeId, userId, orderId)) || null;
  }

  /**
   * Фоновая доготовка этикетки после finishOrder.
   * Вызывается через setTimeout (не блокирует HTTP-ответ).
   *
   * Теперь: не только шлёт label_ready, но и СОХРАНЯЕТ PDF в локальный кэш.
   * При ручном клике пользователь получит файл мгновенно — без ожидания Ozon.
   */
  static async tryFetchLabelWithNotification(storeId, orderId, userId) {
    // Уже в кэше? (например, от прошлого ручного клика) — не дёргаем Ozon
    const cached = LabelCacheService.get(storeId, orderId);
    if (cached) {
      console.log(
        `[LABEL-READY][store ${storeId}] ${orderId}: уже в кэше (${(cached.length / 1024).toFixed(0)} КБ), Ozon пропущен`
      );
      // Оповещать не нужно — если пользователь ещё не скачал, кнопка
      // при клике отдаст файл из кэша мгновенно. Toast не нужен (иначе
      // дубль после каждого рестарта).
      return;
    }

    const details = await OzonService.getOrderDetails(storeId, orderId);
    if (!details || details.status !== 'awaiting_deliver') {
      console.log(
        `[LABEL-READY][store ${storeId}] Заказ ${orderId} ещё не в awaiting_deliver (${details?.status || '—'}), фоновая доготовка пропущена`
      );
      return;
    }

    const labelBuffer = await OzonService.getPackageLabel(storeId, orderId, {
      pollDelays: [2000, 3000, 3000],
      taskRetries: 1,
    });
    if (!labelBuffer) {
      console.log(
        `[LABEL-READY][store ${storeId}] Заказ ${orderId}: этикетка ещё не готова, сотрудник повторит вручную`
      );
      return;
    }

    // Сохраняем в кэш (best effort)
    try {
      LabelCacheService.set(storeId, orderId, labelBuffer);
      console.log(
        `[LABEL-READY][store ${storeId}] Заказ ${orderId}: этикетка сохранена в кэш (${(labelBuffer.length / 1024).toFixed(0)} КБ)`
      );
    } catch (cacheErr) {
      console.warn(
        `[LABEL-READY] cache write failed (${orderId}):`, cacheErr.message
      );
    }

    await NotificationService.notifyUser(userId, 'label_ready', { orderId }, { storeId });
    console.log(
      `[LABEL-READY][store ${storeId}] Заказ ${orderId}: сотрудник ${userId} уведомлён`
    );
  }

  static async getAllLabels(storeId, userId) {
    const db = getStoreDB(storeId);
    const completed = await db.all(
      'SELECT order_id FROM assignments WHERE user_id = ? AND status = "completed"',
      userId
    );
    if (!completed.length) return null;

    let awaitingDeliver;
    try {
      awaitingDeliver = await OzonService.fetchAwaitingDeliverOrders(storeId);
    } catch (err) {
      console.error(`[getAllLabels][store ${storeId}] Не удалось получить заказы awaiting_deliver из Ozon:`, err.message);
      throw new Error(`Не удалось получить список заказов из Ozon: ${err.message}`);
    }

    const completedIds = new Set(completed.map((o) => o.order_id));
    const postingNumbers = awaitingDeliver
      .map((o) => o.posting_number)
      .filter((n) => completedIds.has(n))
      .slice(0, 1000);
    if (!postingNumbers.length) {
      console.log(`[getAllLabels][store ${storeId}] У сотрудника ${userId} нет завершённых заказов в статусе awaiting_deliver`);
      return null;
    }
    console.log(`[getAllLabels][store ${storeId}] Запрос склейки этикеток для ${postingNumbers.length} отправлений`);

    const raw = await OzonService.getPackageLabel(storeId, postingNumbers);

    // пометить все отправления как скачанные
    for (const pn of postingNumbers) {
      this.markLabelDownloaded(storeId, userId, pn);
    }

    // возможно, Ozon вернул ZIP с отдельными PDF — склеиваем
    return await mergeLabelBuffersIfNeeded(raw);
  }

  // =================================================================
  // 7. ВСПОМОГАТЕЛЬНЫЕ МЕТОДЫ ДЛЯ РАБОТЫ С ОЧЕРЕДЬЮ
  // =================================================================
  static getCurrentOrder(storeId) {
    const cur = currentOrderProcessingByStore.get(String(storeId));
    return cur?.order || null;
  }

  static getPendingOrders(storeId) {
    return pendingNewOrdersByStore.get(String(storeId)) || [];
  }

  static async reloadQueue(storeId) {
    console.log(`[OrderService][store ${storeId}] Принудительная перезагрузка очереди`);
    pendingNewOrdersByStore.set(String(storeId), []);
    currentOrderProcessingByStore.delete(String(storeId));
    await this.checkNewOrders(storeId);
  }

  /**
   * Предзагрузка картинок для набора заказов. Трёхуровневый кэш:
   *   1. memory (productImagesCache) — самый быстрый;
   *   2. disk (images-cache/{storeId}/{offerId}.json, 7 дней) — переживает рестарт;
   *   3. Ozon /v3/product/info/list — только для промахов.
   *
   * Ключ — offer_id (стабильнее sku, совпадает с memory-cache).
   * Товары без offer_id (редкий edge case) — идут в Ozon по sku, как раньше,
   * но на диск не кэшируются (нечего использовать как ключ).
   */
  static async prefetchProductImages(storeId, productLists) {
    if (!Array.isArray(productLists) || !productLists.length) return;

    // 1. Собираем offer_id (у кого есть) и sku-only (fallback)
    const offerIds = new Set();
    const skuOnly = new Set();
    const offerToSku = new Map();   // offer_id → sku (для записи в disk JSON)

    for (const products of productLists) {
      if (!Array.isArray(products)) continue;
      for (const p of products) {
        if (!p) continue;
        if (p.offer_id) {
          offerIds.add(String(p.offer_id));
          if (p.sku) offerToSku.set(String(p.offer_id), String(p.sku));
        } else if (p.sku) {
          skuOnly.add(String(p.sku));
        }
      }
    }

    // 2. Memory hits + список тех, кому нужен disk
    const needFromDisk = [];
    for (const oid of offerIds) {
      const key = stateKey(storeId, oid);
      const cached = productImagesCache.get(key);
      if (cached && Array.isArray(cached.images) && cached.images.length) {
        cached.updatedAt = Date.now();
      } else {
        needFromDisk.push(oid);
      }
    }

    // 3. Disk hits (параллельно) + список тех, кому нужен Ozon
    const diskMisses = [];
    await Promise.all(
      needFromDisk.map(async (oid) => {
        const disk = ImageCacheService.get(storeId, oid);
        if (disk) {
          productImagesCache.set(stateKey(storeId, oid), {
            sku: disk.sku || offerToSku.get(oid) || null,
            images: disk.images,
            updatedAt: Date.now(),
          });
        } else {
          diskMisses.push(oid);
        }
      })
    );

    // 4. Ozon по offer_id (только промахи disk)
    if (diskMisses.length > 0) {
      try {
        const imageMap = await OzonService.fetchProductsImages(
          storeId, diskMisses, { by: 'offer_id' }
        );
        let cachedToMemory = 0;
        let cachedToDisk = 0;
        for (const oid of diskMisses) {
          const urls = imageMap[oid];
          if (!urls || !urls.length) continue;
          const sku = offerToSku.get(oid) || null;

          productImagesCache.set(stateKey(storeId, oid), {
            sku,
            images: urls,
            updatedAt: Date.now(),
          });
          cachedToMemory++;

          try {
            ImageCacheService.set(storeId, oid, { sku, images: urls });
            cachedToDisk++;
          } catch (diskErr) {
            console.warn(
              `[prefetchProductImages] disk write failed (${oid}):`, diskErr.message
            );
          }
        }
        console.log(
          `[OrderService][store ${storeId}] prefetchProductImages: ` +
          `by offer_id — ${diskMisses.length} miss, +${cachedToMemory} memory, ` +
          `+${cachedToDisk} disk`
        );
      } catch (err) {
        console.error(
          `[OrderService][store ${storeId}] prefetchProductImages (by offer_id): ${err.message}`
        );
      }
    }

    // 5. SKU-only fallback (редкий кейс — товары без offer_id)
    if (skuOnly.size > 0) {
      try {
        const imageMap = await OzonService.fetchProductsImages(
          storeId, Array.from(skuOnly)
        );
        for (const products of productLists) {
          if (!Array.isArray(products)) continue;
          for (const p of products) {
            if (!p || p.offer_id || !p.sku) continue;
            const urls = imageMap[String(p.sku)];
            if (!urls || !urls.length) continue;
            p.images = urls.map((url) => ({ url, name: p.name }));
          }
        }
        console.log(
          `[OrderService][store ${storeId}] prefetchProductImages: ` +
          `by sku (fallback) — ${skuOnly.size} sku`
        );
      } catch (err) {
        console.error(
          `[OrderService][store ${storeId}] prefetchProductImages (by sku): ${err.message}`
        );
      }
    }
  }

  // =================================================================
  // 7.5 ПРИВЯЗКА ФОТОГРАФИЙ К ТОВАРАМ (per-store кэш)
  // =================================================================
  static async attachProductImages(storeId, products) {
    if (!Array.isArray(products) || !products.length) return products || [];

    // 1. Memory hits + список тех, кому нужен disk
    const needFromDisk = [];
    const needSkus = new Set();

    for (const p of products) {
      if (p.offer_id) {
        const key = stateKey(storeId, String(p.offer_id));
        const cached = productImagesCache.get(key);
        if (cached && cached.images && cached.images.length) {
          p.images = cached.images.map((url) => ({ url, name: p.name }));
          cached.updatedAt = Date.now();
        } else {
          needFromDisk.push(String(p.offer_id));
        }
      } else if (p.sku) {
        needSkus.add(String(p.sku));
      }
    }

    // 2. Disk hits (параллельно)
    const diskMisses = [];
    await Promise.all(
      needFromDisk.map(async (oid) => {
        const disk = ImageCacheService.get(storeId, oid);
        if (disk) {
          productImagesCache.set(stateKey(storeId, oid), {
            sku: disk.sku,
            images: disk.images,
            updatedAt: Date.now(),
          });
          const p = products.find((x) => String(x.offer_id) === oid);
          if (p) p.images = disk.images.map((url) => ({ url, name: p.name }));
        } else {
          diskMisses.push(oid);
        }
      })
    );

    // 3. Ozon по offer_id (только промахи disk+memory)
    if (diskMisses.length > 0) {
      try {
        const imageMap = await OzonService.fetchProductsImages(
          storeId, diskMisses, { by: 'offer_id' }
        );
        for (const oid of diskMisses) {
          const urls = imageMap[oid];
          if (!urls || !urls.length) continue;
          const p = products.find((x) => String(x.offer_id) === oid);
          const sku = p?.sku || null;

          productImagesCache.set(stateKey(storeId, oid), {
            sku,
            images: urls,
            updatedAt: Date.now(),
          });
          if (p) p.images = urls.map((url) => ({ url, name: p.name }));

          try {
            ImageCacheService.set(storeId, oid, { sku, images: urls });
          } catch (diskErr) {
            console.warn(
              `[attachProductImages] disk write failed (${oid}):`, diskErr.message
            );
          }
        }
      } catch (err) {
        console.error(
          `[attachProductImages][store ${storeId}] by offer_id: ${err.message}`
        );
      }
    }

    // 4. SKU-only fallback (товары без offer_id)
    if (needSkus.size > 0) {
      try {
        const imageMap = await OzonService.fetchProductsImages(
          storeId, Array.from(needSkus)
        );
        for (const p of products) {
          if (p.images && p.images.length) continue;
          if (!p.sku) continue;
          const urls = imageMap[String(p.sku)];
          if (!urls || !urls.length) continue;
          p.images = urls.map((url) => ({ url, name: p.name }));
        }
      } catch (err) {
        console.error(
          `[attachProductImages][store ${storeId}] by sku: ${err.message}`
        );
      }
    }

    for (const p of products) {
      if (!p.images) p.images = [];
    }
    return products;
  }

  // =================================================================
  // 7.5.1 ПРИВЯЗКА СТАТИСТИКИ ТОВАРА
  // =================================================================
  static async attachProductStats(storeId, products) {
    if (!Array.isArray(products) || !products.length) return products || [];
    for (const p of products) {
      if (!p || !p.offer_id) {
        if (p) p.stats = null;
        continue;
      }
      const stat = await ProductStat.get(storeId, p.offer_id);
      p.stats = stat
        ? {
          material: stat.material,
          color: stat.color,
          weight_grams: stat.weight_grams,
        }
        : null;
    }
    return products;
  }

  // =================================================================
  // 7.6 КЭШ СОСТОЯНИЯ ЗАКАЗОВ
  // =================================================================
  static cacheOrderState(storeId, orderId, patch = {}) {
    if (!orderId) return null;
    const key = stateKey(storeId, orderId);
    const prev = orderStateCache.get(key) || {};
    const next = { ...prev, ...patch, storeId: String(storeId), orderId: String(orderId), updatedAt: Date.now() };
    orderStateCache.set(key, next);
    return next;
  }

  static getOrderState(storeId, orderId) {
    if (!orderId) return null;
    return orderStateCache.get(stateKey(storeId, orderId)) || null;
  }

  static forgetOrderState(storeId, orderId, { prunePhotos = false } = {}) {
    if (!orderId) return;
    const key = stateKey(storeId, orderId);
    const state = orderStateCache.get(key);
    orderStateCache.delete(key);
    if (prunePhotos && state) {
      this.pruneProductImagesCache(storeId, new Set(this.offerIdsOfState(state)));
    }
  }

  static offerIdsOfState(state) {
    const products = state && state.details ? state.details.products : null;
    if (!Array.isArray(products)) return [];
    return products
      .map((p) => (p && p.offer_id ? String(p.offer_id) : null))
      .filter(Boolean);
  }

  static cloneProducts(products) {
    return (products || []).map((p) => ({ ...p }));
  }

  /**
   * Детали заказа с приоритетом memory (orderStateCache) → disk (order-details-cache).
   * forceFresh=true — всегда свежие из Ozon (например, после ship).
   *
   * Используется в buildActiveOrders / buildCompletedOrdersAwaitingDeliver
   * (юзер-side UI). Бизнес-логика (assign/finish/getLabel) сюда не ходит —
   * там прямой OzonService.getOrderDetails({ useCache: false }).
   */
  static async resolveOrderDetails(storeId, orderId, { forceFresh = false } = {}) {
    const cached = this.getOrderState(storeId, orderId);
    if (!forceFresh && cached && cached.details) return cached;
    const details = await OzonService.getOrderDetails(storeId, orderId, {
      useCache: !forceFresh,
    });
    if (!details) return cached;
    return this.cacheOrderState(storeId, orderId, {
      status: details.status || (cached ? cached.status : null),
      details,
    });
  }

  static async buildActiveOrders(storeId, userId) {
    const orders = await Assignment.getActiveOrders(storeId, userId);
    const result = [];
    for (const order of orders) {
      let state = await this.resolveOrderDetails(storeId, order.order_id);
      state = this.cacheOrderState(storeId, order.order_id, {
        userId,
        assignedAt: order.assigned_at,
        status: (state && state.status) || ORDER_STATUS_PACKAGING,
      });

      const details = state.details || null;
      let statsStatus = 'filled';
      const missingStats = [];
      if (details && Array.isArray(details.products)) {
        for (const p of details.products) {
          if (!p.offer_id) continue;
          const stat = await ProductStat.get(storeId, p.offer_id);
          if (!stat) {
            statsStatus = 'missing';
            missingStats.push(p.offer_id);
          }
        }
      }
      const products = await this.attachProductImages(storeId, this.cloneProducts(details?.products));

      // Модели: только если магазин не отключил их
      const store = require('../config/stores').getStore(storeId);
      if (!store.features.disableModels) {
        await ModelService.attachToProducts(products);
      } else {
        for (const p of products) p.model = null;
      }

      await this.attachProductStats(storeId, products);
      result.push({
        orderId: order.order_id,
        assignedAt: order.assigned_at,
        statsStatus,
        missingStats,
        products,
        labelDownloadedAt: this.getLabelDownloadedAt(storeId, userId, order.order_id),
      });
    }

    // Batch: готовые возвраты для активных заказов сотрудника.
    // Показываем ТОЛЬКО его собственные ящики — чужие ему не интересны.
    try {
      const matchesMap = await StoredReturnsService.findMatchesForOrders(
        storeId,
        result.map((r) => ({ orderId: r.orderId, products: r.products || [] })),
      );
      for (const r of result) {
        const ms = matchesMap.get(r.orderId) || [];
        r.storedMatches = ms.filter((m) => Number(m.user_id) === Number(userId));
      }
    } catch (storedErr) {
      console.error(`[buildActiveOrders][store ${storeId}] storedMatches:`, storedErr.message);
      for (const r of result) r.storedMatches = [];
    }

    // Blacklist клиентов (глобальный, users.db) — для employee view
    try {
      const ClientBlacklist = require('../models/ClientBlacklist');
      const { getClientIdFromPostingNumber } = require('../utils');
      const clientIds = result
        .map((r) => getClientIdFromPostingNumber(r.orderId))
        .filter(Boolean);
      const blMap = await ClientBlacklist.getBatch(clientIds);
      for (const r of result) {
        const cid = getClientIdFromPostingNumber(r.orderId);
        const bl = cid ? blMap.get(cid) : null;
        r.clientId = cid;
        r.clientBlacklisted = !!bl;
        r.clientBlacklistReason = bl?.reason || null;
      }
    } catch (blErr) {
      console.error(`[buildActiveOrders][store ${storeId}] blacklist:`, blErr.message);
      for (const r of result) {
        r.clientBlacklisted = false;
        r.clientBlacklistReason = null;
      }
    }

    // Фото-подтверждение: batch-обогащение (для gate на «Завершить»)
    try {
      const orderIds = result.map((r) => r.orderId);
      const photoStatesMap = await Assignment.getPhotoStatesBatch(storeId, orderIds);
      for (const r of result) {
        r.photoState = photoStatesMap.get(r.orderId) || null;
      }
    } catch (photoErr) {
      console.error(`[buildActiveOrders][store ${storeId}] photoStates:`, photoErr.message);
      for (const r of result) r.photoState = null;
    }

    return result;
  }

  static async buildCompletedOrdersAwaitingDeliver(storeId, userId) {
    const db = getStoreDB(storeId);
    const rows = await db.all(
      `SELECT order_id, completed_at FROM assignments
       WHERE user_id = ? AND status = 'completed'
         AND earnings_revoked_at IS NULL
       ORDER BY completed_at DESC`,
      userId
    );
    if (!rows.length) return [];

    const needsStatus = (orderId) => {
      const state = this.getOrderState(storeId, orderId);
      return !state || !state.status;
    };
    let awaitingDeliverSet = null;
    if (rows.some((row) => needsStatus(row.order_id))) {
      try {
        const postings = await OzonService.fetchAwaitingDeliverOrders(storeId);
        awaitingDeliverSet = new Set(
          (postings || []).map((p) => p && p.posting_number).filter(Boolean)
        );
      } catch (err) {
        console.error(`[COMPLETED][store ${storeId}] Не удалось получить заказы awaiting_deliver из Ozon:`, err.message);
      }
    }

    const result = [];
    for (const row of rows) {
      let state = this.getOrderState(storeId, row.order_id);
      let status = state ? state.status : null;
      if ((!state || !status) && awaitingDeliverSet) {
        status = awaitingDeliverSet.has(row.order_id) ? ORDER_STATUS_DELIVER : 'other';
      }
      if (!status) continue;

      state = this.cacheOrderState(storeId, row.order_id, {
        userId,
        status,
        completedAt: row.completed_at,
      });
      if (status !== ORDER_STATUS_DELIVER) continue;

      if (!state.details) {
        state = await this.resolveOrderDetails(storeId, row.order_id);
      }
      const products = await this.attachProductImages(storeId, this.cloneProducts(state?.details?.products));
      await this.attachProductStats(storeId, products);
      result.push({
        orderId: row.order_id,
        completedAt: row.completed_at,
        products,
        labelDownloadedAt: this.getLabelDownloadedAt(storeId, userId, row.order_id),
        consumedStoredReturns: [],
      });
    }

    // Что из хранилища сотрудника было списано под эти заказы.
    // Источник — users.db.stored_returns_consumptions (аудит-история).
    try {
      if (result.length > 0) {
        const dbUsers = require('../config/database').getUsersDB();
        const orderIds = result.map((r) => r.orderId);
        const placeholders = orderIds.map(() => '?').join(',');
        const rows = await dbUsers.all(
          `SELECT order_id, box_number, lozon_id, offer_id, sku, quantity, consumed_at
       FROM stored_returns_consumptions
       WHERE user_id = ? AND order_id IN (${placeholders}) AND restored_at IS NULL`,
          userId, ...orderIds,
        );
        const byOrder = new Map();
        for (const c of rows) {
          if (!byOrder.has(c.order_id)) byOrder.set(c.order_id, []);
          byOrder.get(c.order_id).push(c);
        }
        for (const r of result) {
          r.consumedStoredReturns = byOrder.get(r.orderId) || [];
        }
      }
    } catch (consumErr) {
      console.error(`[buildCompletedOrdersAwaitingDeliver][store ${storeId}] consumptions:`, consumErr.message);
      for (const r of result) r.consumedStoredReturns = [];
    }

    // Blacklist клиентов (глобальный, users.db) — для employee view
    try {
      const ClientBlacklist = require('../models/ClientBlacklist');
      const { getClientIdFromPostingNumber } = require('../utils');
      const clientIds = result
        .map((r) => getClientIdFromPostingNumber(r.orderId))
        .filter(Boolean);
      const blMap = await ClientBlacklist.getBatch(clientIds);
      for (const r of result) {
        const cid = getClientIdFromPostingNumber(r.orderId);
        const bl = cid ? blMap.get(cid) : null;
        r.clientId = cid;
        r.clientBlacklisted = !!bl;
        r.clientBlacklistReason = bl?.reason || null;
      }
    } catch (blErr) {
      console.error(`[buildCompletedOrdersAwaitingDeliver][store ${storeId}] blacklist:`, blErr.message);
      for (const r of result) {
        r.clientBlacklisted = false;
        r.clientBlacklistReason = null;
      }
    }

    // Фото-подтверждение: batch-обогащение
    try {
      const orderIds = result.map((r) => r.orderId);
      const photoStatesMap = await Assignment.getPhotoStatesBatch(storeId, orderIds);
      for (const r of result) {
        r.photoState = photoStatesMap.get(r.orderId) || null;
      }
    } catch (photoErr) {
      console.error(`[buildCompletedOrdersAwaitingDeliver][store ${storeId}] photoStates:`, photoErr.message);
      for (const r of result) r.photoState = null;
    }

    return result;
  }

  static async syncOrderStatuses(storeId) {
    const [pkgRes, delRes] = await Promise.allSettled([
      OzonService.fetchAwaitingOrders(storeId),
      OzonService.fetchAwaitingDeliverOrders(storeId),
    ]);

    const packaging = pkgRes.status === 'fulfilled' ? pkgRes.value : [];
    const deliver = delRes.status === 'fulfilled' ? delRes.value : [];

    if (pkgRes.status === 'rejected' && delRes.status === 'rejected') {
      // Оба упали — реальная проблема с Ozon, отдаём ошибку наверх.
      throw pkgRes.reason;
    }
    if (pkgRes.status === 'rejected') {
      console.warn(`[SYNC][store ${storeId}] fetchAwaitingOrders упал: ${pkgRes.reason.message}`);
    }
    if (delRes.status === 'rejected') {
      console.warn(`[SYNC][store ${storeId}] fetchAwaitingDeliverOrders упал: ${delRes.reason.message}`);
    }

    const statusByOrderId = new Map();
    for (const order of packaging || []) {
      if (order && order.posting_number) {
        statusByOrderId.set(String(order.posting_number), ORDER_STATUS_PACKAGING);
      }
    }
    for (const order of deliver || []) {
      if (order && order.posting_number) {
        statusByOrderId.set(String(order.posting_number), ORDER_STATUS_DELIVER);
      }
    }

    // Чистим только записи ЭТОГО магазина
    const prefix = `${storeId}:`;
    let checked = 0;
    let removed = 0;
    const removedOfferIds = new Set();
    for (const [key, state] of Array.from(orderStateCache.entries())) {
      if (!key.startsWith(prefix)) continue;
      checked++;
      const orderId = key.slice(prefix.length);
      const status = statusByOrderId.get(orderId);
      if (!status) {
        for (const offerId of this.offerIdsOfState(state)) removedOfferIds.add(offerId);
        orderStateCache.delete(key);
        removed++;
        continue;
      }
      if (state.status !== status) {
        this.cacheOrderState(storeId, orderId, { status });
      }
    }

    let photosRemoved = this.pruneProductImagesCache(storeId, removedOfferIds);
    photosRemoved += this.pruneStaleProductImages(storeId);

    const activeOrderIds = [];
    for (const [orderId, status] of statusByOrderId) {
      if (status === ORDER_STATUS_PACKAGING) activeOrderIds.push(orderId);
    }

    if (removed || photosRemoved) {
      console.log(
        `[SYNC][store ${storeId}] Статусы заказов: проверено ${checked}, убрано из кэша ${removed}, ` +
        `удалено фото ${photosRemoved}`
      );
    }

    return { checked, removed, photosRemoved, activeOrderIds };
  }

  static pruneProductImagesCache(storeId, candidateOfferIds) {
    if (!candidateOfferIds || candidateOfferIds.size === 0) return 0;
    const stillUsed = this.collectCachedOfferIds(storeId);
    let removed = 0;
    for (const offerId of candidateOfferIds) {
      if (stillUsed.has(offerId)) continue;
      if (productImagesCache.delete(stateKey(storeId, offerId))) removed++;
    }
    return removed;
  }

  static pruneStaleProductImages(storeId, now = Date.now()) {
    const stillUsed = this.collectCachedOfferIds(storeId);
    const prefix = `${storeId}:`;
    let removed = 0;
    for (const [key, entry] of Array.from(productImagesCache.entries())) {
      if (!key.startsWith(prefix)) continue;
      const offerId = key.slice(prefix.length);
      if (stillUsed.has(offerId)) continue;
      const updatedAt = entry && entry.updatedAt ? entry.updatedAt : 0;
      if (now - updatedAt < PRODUCT_IMAGES_TTL_MS) continue;
      productImagesCache.delete(key);
      removed++;
    }
    return removed;
  }

  static collectCachedOfferIds(storeId) {
    const offerIds = new Set();
    const prefix = `${storeId}:`;
    for (const [key, state] of orderStateCache.entries()) {
      if (!key.startsWith(prefix)) continue;
      for (const offerId of this.offerIdsOfState(state)) offerIds.add(offerId);
    }
    return offerIds;
  }

  // =================================================================
  // 8. ОЧИСТКА СОСТОЯНИЙ ЗАКАЗА
  // =================================================================
  static async clearOrderState(storeId, orderId, userId = null) {
    console.log(`[CLEAR][store ${storeId}] Начало очистки заказа ${orderId}${userId ? ` для пользователя ${userId}` : ''}`);
    const compositeKey = stateKey(storeId, orderId);

    if (userId) {
      const key = `${storeId}_${userId}_${orderId}`;
      if (pendingForms.has(key)) pendingForms.delete(key);
    } else {
      const prefix = `${storeId}_`;
      for (const [key, state] of pendingForms) {
        if (key.startsWith(prefix) && state.orderId === orderId) {
          pendingForms.delete(key);
          break;
        }
      }
    }

    if (pendingFinishConfirmations.has(compositeKey)) pendingFinishConfirmations.delete(compositeKey);
    if (finishingOrders.has(compositeKey)) finishingOrders.delete(compositeKey);

    console.log(`[CLEAR][store ${storeId}] Завершена очистка заказа ${orderId}`);
  }
}

module.exports = OrderService;