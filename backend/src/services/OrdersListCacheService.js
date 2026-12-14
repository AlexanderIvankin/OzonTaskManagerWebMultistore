const config = require('../config');

/**
 * In-memory кэш списка заказов (fetchAwaitingOrders).
 *
 * Зачем: getAwaitingOrders дёргает Ozon за списком на каждую загрузку
 * страницы (F5, смена фильтра, socket-событие). При частой работе со
 * страницей это 1–3 сек лишних каждый раз.
 *
 * TTL — 2 минуты (ORDERS_LIST_CACHE_TTL_SEC). Только для UI-контроллера
 * getAwaitingOrders (useCache: true). Scheduler checkNewOrders, все прочие
 * вызовы — мимо кэша (useCache: false по умолчанию).
 *
 * Ключ: `${storeId}:${warehouseId || '__all__'}` — разные фильтры
 * кэшируются раздельно.
 *
 * Память: небольшая (store × warehouse × 10–50 заказов). Self-clean
 * по TTL на чтении. При рестарте теряется — ок (следующий запрос
 * прогреет заново).
 */
class OrdersListCacheService {
  static _cache = new Map();   // key → { orders, expiresAt }

  static _ttlMs() {
    const sec = config.ordersListCache?.ttlSec || 120;
    return sec * 1000;
  }

  static _key(storeId, warehouseId) {
    const w = warehouseId ? String(warehouseId) : '__all__';
    return `${storeId}:${w}`;
  }

  /** @returns {Array|null} orders или null (промах/истёк TTL) */
  static get(storeId, warehouseId) {
    const key = this._key(storeId, warehouseId);
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this._cache.delete(key);
      return null;
    }
    return entry.orders;
  }

  static set(storeId, warehouseId, orders) {
    if (!Array.isArray(orders)) return;
    const key = this._key(storeId, warehouseId);
    this._cache.set(key, {
      orders,
      expiresAt: Date.now() + this._ttlMs(),
    });
  }

  /** Явная инвалидация — например, после массовых изменений. */
  static invalidate(storeId, warehouseId = null) {
    if (warehouseId) {
      this._cache.delete(this._key(storeId, warehouseId));
    } else {
      // все склады этого магазина
      const prefix = `${storeId}:`;
      for (const k of Array.from(this._cache.keys())) {
        if (k.startsWith(prefix)) this._cache.delete(k);
      }
    }
  }

  /** Периодическая чистка (можно звать из scheduler, но не обязательно). */
  static cleanup() {
    const now = Date.now();
    let removed = 0;
    for (const [k, entry] of this._cache) {
      if (entry.expiresAt <= now) {
        this._cache.delete(k);
        removed++;
      }
    }
    return removed;
  }
}

module.exports = OrdersListCacheService;