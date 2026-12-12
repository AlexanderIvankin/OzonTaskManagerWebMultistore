const fs = require('fs');
const path = require('path');
const config = require('../config');

/**
 * Локальный дисковый кэш PDF-этикеток Ozon.
 *
 * Зачем: tryFetchLabelWithNotification после finishOrder (через 60 сек)
 * фетчит PDF из Ozon, но раньше выбрасывал. Кэш позволяет:
 *   • ручному клику «Скачать этикетку» отдавать файл мгновенно (диск vs Ozon);
 *   • не дёргать Ozon повторно (rate-limit);
 *   • переживать рестарты сервера.
 *
 * Структура: backend/labels-cache/{storeId}/{orderId}.pdf
 * TTL:       LABELS_CACHE_TTL_DAYS (по умолчанию 7 дней).
 * Cleanup:   scheduler → orderCacheCleanupRunner.
 *
 * Атомарная запись через .tmp + rename — обрыв процесса оставит сироту
 * .tmp-*, но НЕ битый {orderId}.pdf, который TTL-проверка сочла бы «свежим».
 */
class LabelCacheService {
  static CACHE_DIR = path.join(__dirname, '../../labels-cache');
  static TMP_ORPHAN_TTL_MS = 5 * 60 * 1000;

  static _ttlDays() {
    return config.labelsCache?.ttlDays || 7;
  }
  static _ttlMs() {
    return this._ttlDays() * 24 * 60 * 60 * 1000;
  }
  static _storeDir(storeId) {
    return path.join(this.CACHE_DIR, String(storeId));
  }
  static _filePath(storeId, orderId) {
    const safe = String(orderId).replace(/[^\w.-]/g, '_');
    return path.join(this._storeDir(storeId), `${safe}.pdf`);
  }
  static _ensureStoreDir(storeId) {
    const dir = this._storeDir(storeId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Читает PDF из кэша. TTL: файл старше N дней → удаляем и возвращаем null.
   * @returns {Buffer|null}
   */
  static get(storeId, orderId) {
    const filePath = this._filePath(storeId, orderId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs + this._ttlMs() <= Date.now()) {
        try { fs.unlinkSync(filePath); } catch { }
        return null;
      }
      return fs.readFileSync(filePath);
    } catch (err) {
      console.warn(`[LABELS-CACHE] read ${filePath}: ${err.message}`);
      return null;
    }
  }

  /** Запись атомарно (.tmp → rename). */
  static set(storeId, orderId, buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return;
    this._ensureStoreDir(storeId);
    const filePath = this._filePath(storeId, orderId);
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { }
      throw err;
    }
  }

  /** Удалить один файл (best effort). */
  static invalidate(storeId, orderId) {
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
   * @returns {{ deleted: number, orphans: number }}
   */
  static cleanupOlderThan(storeId, days = this._ttlDays()) {
    const dir = this._storeDir(storeId);
    if (!fs.existsSync(dir)) return { deleted: 0, orphans: 0 };

    const ttlMs = days * 24 * 60 * 60 * 1000;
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
      if (!f.endsWith('.pdf')) continue;
      if (st.mtimeMs + ttlMs <= now) {
        try { fs.unlinkSync(fp); deleted++; } catch { }
      }
    }
    return { deleted, orphans };
  }
}

module.exports = LabelCacheService;