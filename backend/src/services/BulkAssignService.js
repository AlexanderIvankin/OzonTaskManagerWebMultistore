const crypto = require('crypto');
const OrderService = require('./OrderService');

/**
 * In-memory очередь массового назначения заказов.
 *
 * Ключевые решения:
 *   • Max 1 активный batch на администратора (в одном магазине).
 *     Второй POST от того же админа → 409 { batchId } (фронт откроет существующий).
 *   • Все staff магазина видят batch через GET /active (для баннера «идёт процесс»).
 *   • Цикл последовательный: assignOrder → next. Никакой параллельности —
 *     OrderService.assignOrder сам под rate-limit Ozon и processingOrders lock.
 *   • Рестарт сервера = потеря batch (by design — фронт получит 404 и покажет
 *     «процесс прерван, назначенные заказы в работе»).
 */
class BulkAssignService {
  static batches = new Map();   // batchId → batch
  static MAX_ITEMS = 100;
  static TASK_TTL_MS = 60 * 60 * 1000;   // 1 час после завершения

  /**
   * Самый свежий running batch в магазине — для баннера «идёт процесс».
   * @returns {object|null}
   */
  static getActiveForStore(storeId) {
    let newest = null;
    for (const batch of this.batches.values()) {
      if (batch.storeId === String(storeId) && batch.status === 'running') {
        if (!newest || batch.createdAt > newest.createdAt) newest = batch;
      }
    }
    return newest;
  }

  /**
   * Проверка: есть ли активный batch в этом магазине.
   */
  static _getStoreRunningBatch(storeId) {
    for (const batch of this.batches.values()) {
      if (batch.storeId === String(storeId) && batch.status === 'running') {
        return batch;
      }
    }
    return null;
  }

  /**
   * Запустить batch. Fire-and-forget: возвращает batch сразу, цикл идёт в фоне.
   * @param {string|number} storeId
   * @param {number} adminId
   * @param {Array<{orderId,userId,userName?}>} items
   * @returns {object} batch
   */
  static start(storeId, adminId, items) {
    const storeRunning = this._getStoreRunningBatch(storeId);
    if (storeRunning) {
      const err = new Error(
        'В магазине уже идёт процесс назначения заказов. ' +
        'Дождитесь завершения или присоединитесь к просмотру.'
      );
      err.status = 409;
      err.batchId = storeRunning.id;
      throw err;
    }

    if (!Array.isArray(items) || !items.length) {
      const err = new Error('Список заказов пуст');
      err.status = 400;
      throw err;
    }
    if (items.length > this.MAX_ITEMS) {
      const err = new Error(`Максимум ${this.MAX_ITEMS} заказов за раз`);
      err.status = 400;
      throw err;
    }

    const id = crypto.randomUUID();
    const batch = {
      id,
      storeId: String(storeId),
      adminId,
      createdAt: Date.now(),
      status: 'running',
      items: items.map((it) => ({
        orderId: String(it.orderId),
        userId: Number(it.userId),
        userName: it.userName || null,
        status: 'queued',          // queued | processing | success | error
        error: null,
      })),
    };
    this.batches.set(id, batch);
    console.log(
      `[BULK-ASSIGN][store ${storeId}] batch ${id} запущен админом ${adminId}: ` +
      `${items.length} заказов`
    );

    this._runLoop(batch).catch((err) => {
      console.error(`[BULK-ASSIGN][${id}] Критическая ошибка цикла:`, err);
      for (const it of batch.items) {
        if (it.status === 'queued' || it.status === 'processing') {
          it.status = 'error';
          it.error = 'Критическая ошибка процесса';
        }
      }
      batch.status = 'done';
    });

    return batch;
  }

  /**
   * Последовательный цикл назначения. Не бросает — все ошибки пишутся в item.
   */
  static async _runLoop(batch) {
    for (const item of batch.items) {
      if (item.status !== 'queued') continue;   // уже success/error (retry case)
      item.status = 'processing';
      item.error = null;
      try {
        await OrderService.assignOrder(
          batch.storeId, item.orderId, item.userId, batch.adminId
        );
        item.status = 'success';
        console.log(
          `[BULK-ASSIGN][${batch.id}] ✅ ${item.orderId} → ${item.userName || item.userId}`
        );
      } catch (err) {
        item.status = 'error';
        item.error = err.message || 'Ошибка назначения';
        console.warn(
          `[BULK-ASSIGN][${batch.id}] ❌ ${item.orderId}: ${item.error}`
        );
      }
    }
    batch.status = 'done';
    const ok = batch.items.filter((i) => i.status === 'success').length;
    const fail = batch.items.filter((i) => i.status === 'error').length;
    console.log(
      `[BULK-ASSIGN][${batch.id}] Завершено: ✅ ${ok}, ❌ ${fail}`
    );
  }

  static get(batchId) {
    return this.batches.get(String(batchId)) || null;
  }

  /**
   * Повторный запуск для упавших (error) заказов. Success не трогает.
   */
  static retryFailed(batchId) {
    const batch = this.batches.get(String(batchId));
    if (!batch) {
      const err = new Error('Batch не найден');
      err.status = 404;
      throw err;
    }
    if (batch.status === 'running') {
      const err = new Error('Процесс ещё идёт');
      err.status = 409;
      throw err;
    }
    const failed = batch.items.filter((i) => i.status === 'error');
    if (!failed.length) {
      const err = new Error('Нет упавших заказов для повтора');
      err.status = 400;
      throw err;
    }
    for (const it of failed) {
      it.status = 'queued';
      it.error = null;
    }
    batch.status = 'running';
    console.log(
      `[BULK-ASSIGN][${batch.id}] retry-failed: ${failed.length} заказов`
    );
    this._runLoop(batch).catch((err) => {
      console.error(`[BULK-ASSIGN][${batch.id}] retry fatal:`, err);
      for (const it of batch.items) {
        if (it.status === 'queued' || it.status === 'processing') {
          it.status = 'error';
          it.error = 'Критическая ошибка процесса';
        }
      }
      batch.status = 'done';
    });
    return batch;
  }

  /**
   * Чистка завершённых batch старше TTL (вызывается из scheduler раз в час).
   */
  static cleanup() {
    const now = Date.now();
    let removed = 0;
    for (const [id, batch] of this.batches) {
      if (batch.status === 'done' && now - batch.createdAt > this.TASK_TTL_MS) {
        this.batches.delete(id);
        removed++;
      }
    }
    if (removed) {
      console.log(`[BULK-ASSIGN] cleanup: удалено ${removed} batch(es)`);
    }
    return { removed };
  }
}

module.exports = BulkAssignService;