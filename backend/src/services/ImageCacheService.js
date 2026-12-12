const fs = require('fs');
const path = require('path');
const config = require('../config');

/**
 * Локальный дисковый кэш картинок товаров Ozon.
 *
 * Ключ — offer_id (а не sku): в Ozon у одного offer_id один sku,
 * но ключ по offer_id стабильнее и совпадает с productImagesCache.
 * SKU и сами URL храним в JSON — для диагностики и fallback.
 *
 * Структура: backend/images-cache/{storeId}/{offerId}.json
 * TTL:       IMAGES_CACHE_TTL_DAYS (по умолчанию 7 дней).
 * Cleanup:   scheduler → orderCacheCleanupRunner.
 */
class ImageCacheService {
  static CACHE_DIR = path.join(__dirname, '../../images-cache');
  static TMP_ORPHAN_TTL_MS = 5 * 60 * 1000;

  static _ttlDays() {
    return config.imagesCache?.ttlDays || 7;
  }
  static _ttlMs() {
    return this._ttlDays() * 24 * 60 * 60 * 1000;
  }
  static _storeDir(storeId) {
    return path.join(this.CACHE_DIR, String(storeId));
  }
  static _filePath(storeId, offerId) {
    const safe = String(offerId).replace(/[^\w.-]/g, '_');
    return path.join(this._storeDir(storeId), `${safe}.json`);
  }
  static _ensureStoreDir(storeId) {
    const dir = this._storeDir(storeId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * @returns {{ offer_id: string, sku: string|null, images: string[], updatedAt: number } | null}
   */
  static get(storeId, offerId) {
    const filePath = this._filePath(storeId, offerId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs + this._ttlMs() <= Date.now()) {
        try { fs.unlinkSync(filePath); } catch { }
        return null;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.images) || !parsed.images.length) {
        return null;
      }
      return parsed;
    } catch (err) {
      console.warn(`[IMAGES-CACHE] read ${filePath}: ${err.message}`);
      return null;
    }
  }

  static set(storeId, offerId, { sku = null, images = [] } = {}) {
    if (!Array.isArray(images) || !images.length) return;
    this._ensureStoreDir(storeId);
    const filePath = this._filePath(storeId, offerId);
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const payload = {
      offer_id: String(offerId),
      sku: sku != null ? String(sku) : null,
      images,
      updatedAt: Date.now(),
    };
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { }
      throw err;
    }
  }

  static invalidate(storeId, offerId) {
    const filePath = this._filePath(storeId, offerId);
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        return true;
      }
    } catch { }
    return false;
  }

  /**
   * Cleanup: JSON старше TTL + сироты .tmp-* старше 5 мин.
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
      if (!f.endsWith('.json')) continue;
      if (st.mtimeMs + ttlMs <= now) {
        try { fs.unlinkSync(fp); deleted++; } catch { }
      }
    }
    return { deleted, orphans };
  }
}

module.exports = ImageCacheService;