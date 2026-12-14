const fs = require('fs');
const path = require('path');
const config = require('../config');

/**
 * Локальный дисковый кэш деталей заказа (getOrderDetails).
 *
 * Зачем: getAwaitingOrders / getActiveOrdersAll делают N последовательных
 * вызовов getOrderDetails — на 10+ заказах это 10–100 сек (rate-limit Ozon).
 * Кэш деталей на 10 минут превращает повторный F5 в ~1–2 сек.
 *
 * Стратегия (см. OzonService.getOrderDetails):
 *   • useCache: false (по умолчанию, бизнес-логика: finish, assign, getLabel,
 *     scheduler) — всегда свежие из Ozon, но результат пишется в кэш.
 *     Это «обновление кэша» свежими данными.
 *   • useCache: true (UI-контроллеры: getAwaitingOrders, getActiveOrdersAll,
 *     resolveOrderDetails для юзера) — сначала memory/disk, при промахе Ozon.
 *
 * Инвалидация:
 *   • После confirmPostingShip (finishOrder) — статус изменился, кэш сбрасываем.
 *   • null (заказ не найден) — НЕ кэшируем (следующий запрос попробует снова).
 *
 * Структура: backend/order-details-cache/{storeId}/{orderId}.json
 * TTL:       ORDER_DETAILS_CACHE_TTL_MIN (по умолчанию 10 минут).
 * Cleanup:   scheduler → orderCacheCleanupRunner.
 *
 * Двухуровневый: memory Map (самый быстрый) + disk JSON (переживает рестарт).
 */
class OrderDetailsCacheService {
  static CACHE_DIR = path.join(__dirname, '../../order-details-cache');
  static TMP_ORPHAN_TTL_MS = 5 * 60 * 1000;

  // memory: ключ `${storeId}:${orderId}` → { details, cachedAt }
  static _memory = new Map();

  static _ttlMs() {
    const min = config.orderDetailsCache?.ttlMin || 10;
    return min * 60 * 1000;
  }
  static _storeDir(storeId) {
    return path.join(this.CACHE_DIR, String(storeId));
  }
  static _filePath(storeId, orderId) {
    const safe = String(orderId).replace(/[^\w.-]/g, '_');
    return path.join(this._storeDir(storeId), `${safe}.json`);
  }
  static _memKey(storeId, orderId) {
    return `${storeId}:${orderId}`;
  }
  static _ensureStoreDir(storeId) {
    const dir = this._storeDir(storeId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * @returns {object|null} details (без обёртки) или null
   */
  static get(storeId, orderId) {
    const now = Date.now();
    const ttlMs = this._ttlMs();

    // 1. memory
    const memKey = this._memKey(storeId, orderId);
    const mem = this._memory.get(memKey);
    if (mem) {
      if (now - mem.cachedAt < ttlMs) return mem.details;
      this._memory.delete(memKey);
    }

    // 2. disk
    const filePath = this._filePath(storeId, orderId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs + ttlMs <= now) {
        try { fs.unlinkSync(filePath); } catch { }
        return null;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.details) return null;
      // прогреваем memory
      this._memory.set(memKey, {
        details: parsed.details,
        cachedAt: parsed.cachedAt || stat.mtimeMs,
      });
      return parsed.details;
    } catch (err) {
      console.warn(`[ORDER-DETAILS-CACHE] read ${filePath}: ${err.message}`);
      return null;
    }
  }

  /**
   * @param {object} details — результат OzonService.getOrderDetails (не null)
   */
  static set(storeId, orderId, details) {
    if (!details || typeof details !== 'object') return;
    const now = Date.now();
    this._memory.set(this._memKey(storeId, orderId), { details, cachedAt: now });

    this._ensureStoreDir(storeId);
    const filePath = this._filePath(storeId, orderId);
    const tmp = `${filePath}.tmp-${process.pid}-${now}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ orderId: String(orderId), details, cachedAt: now }));
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { }
      // disk-ошибка не должна ломать основной flow
      console.warn(`[ORDER-DETAILS-CACHE] disk write ${orderId}: ${err.message}`);
    }
  }

  /** Явная инвалидация (после ship — статус изменился). */
  static invalidate(storeId, orderId) {
    this._memory.delete(this._memKey(storeId, orderId));
    const filePath = this._filePath(storeId, orderId);
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        return true;
      }
    } catch { }
    return false;
  }

  /**
   * Cleanup: файлы старше TTL + сироты .tmp-* старше 5 мин.
   * TTL деталей — 10 минут, но disk-cleanup идёт раз в день (как labels/images).
   * Это ок: при чтении TTL проверяется, файлы старше просто не используются
   * и удаляются при следующем cleanup.
   */
  static cleanupOlderThan(storeId, ttlMin = (config.orderDetailsCache?.ttlMin || 10)) {
    const dir = this._storeDir(storeId);
    if (!fs.existsSync(dir)) return { deleted: 0, orphans: 0 };

    const ttlMs = ttlMin * 60 * 1000;
    const now = Date.now();
    let deleted = 0;
    let orphans = 0;

    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      let st;
      try { st = fs.statSync(fp); } catch { continue; }

      if (f.includes('.tmp-')) {
        if (st.mtimeMs + this.TMP_ORPHAN_TTL_MS <= now) {
          try { fs.unlinkSync(fp); orphans++; } catch { }
        }
        continue;
      }
      if (!f.endsWith('.json')) continue;
      if (st.mtimeMs + ttlMs <= now) {
        try { fs.unlinkSync(fp); deleted++; } catch { }
      }
    }
    return { deleted, orphans };
  }
}

module.exports = OrderDetailsCacheService;