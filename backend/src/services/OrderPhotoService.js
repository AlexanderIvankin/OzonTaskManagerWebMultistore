const crypto = require('crypto');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');

const config = require('../config');
const {
  s3OrderPhotos,
  ORDER_PHOTOS_BUCKET,
  ORDER_PHOTOS_PREFIX,
  getSignedUrl,
} = require('../config/s3');
const { getStoreDB } = require('../config/database');

// Разрешённые MIME-типы: HEIC/HEIF не читаются в <img> в большинстве браузеров,
// поэтому отклоняем на бэке с понятной ошибкой «Сфотографируйте в JPEG».
const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const MAX_FILES = config.orderPhotos.maxFiles || 3;
const MAX_SIZE_MB = config.orderPhotos.maxSizeMb || 10;
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
const TTL_DAYS = config.orderPhotos.ttlDays || 365;
const VIEW_DAYS = config.orderPhotos.viewDays || 365;
const PRESIGN_TTL_SEC = config.orderPhotos.presignTtlSec || 300;

/**
 * Сервис фото-подтверждения заказов.
 *
 * Хранит 1–3 фото собранного заказа в S3 (отдельный bucket или fallback
 * на бакет моделей с префиксом order-photos/). Метаданные — в order_photos
 * (store-N.db).
 *
 * Фотографии — CRUD через backend (multer → память → S3), не presigned PUT:
 *   • валидация MIME по magic-байтам возможна,
 *   • нет orphan-объектов при обрыве загрузки,
 *   • не нужен CORS на бакете.
 *
 * Просмотр — через presigned GET (TTL ~5 мин). Frontend подставляет URL
 * в <img src>, S3 отдаёт напрямую — Node не занят на 5 МБ × 3.
 */
class OrderPhotoService {
  /**
   * Проверить, что сервис настроен (bucket задан).
   */
  static isEnabled() {
    return !!s3OrderPhotos && !!ORDER_PHOTOS_BUCKET;
  }

  static _assertEnabled() {
    if (!this.isEnabled()) {
      const err = new Error(
        'Фото-подтверждение заказов не настроено: задайте ORDER_PHOTOS_S3_BUCKET ' +
        '(или MODELS_S3_BUCKET для fallback) в .env и перезапустите backend.'
      );
      err.status = 503;
      throw err;
    }
  }

  /**
   * Детерминированный S3-ключ: {prefix}{storeId}/{orderId}/{ts}-{rand}.{ext}
   * Порядок внутри одного заказа не важен — сортировка по uploaded_at в БД.
   */
  static _buildKey(storeId, orderId, mime) {
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const rand = crypto.randomBytes(6).toString('hex');
    const ts = Date.now();
    return `${ORDER_PHOTOS_PREFIX}${storeId}/${orderId}/${ts}-${rand}.${ext}`;
  }

  /**
   * Проверка magic-байтов: JPEG (FF D8 FF), PNG (89 50 4E 47 0D 0A 1A 0A),
   * WebP (RIFF....WEBP). Защищает от подмены расширения.
   */
  static _checkMagic(buffer, mime) {
    if (!buffer || buffer.length < 12) return false;
    if (mime === 'image/jpeg') {
      return buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
    }
    if (mime === 'image/png') {
      return (
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E &&
        buffer[3] === 0x47 && buffer[4] === 0x0D && buffer[5] === 0x0A &&
        buffer[6] === 0x1A && buffer[7] === 0x0A
      );
    }
    if (mime === 'image/webp') {
      // RIFF <4 bytes size> WEBP
      return (
        buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 &&
        buffer[3] === 0x46 && buffer[8] === 0x57 && buffer[9] === 0x45 &&
        buffer[10] === 0x42 && buffer[11] === 0x50
      );
    }
    return false;
  }

  /**
   * Загрузить одно фото. Валидирует, кладёт в S3, пишет запись в БД.
   * @returns {Promise<{ id, s3_key, file_name, mime, size, uploaded_at }>}
   */
  static async uploadPhoto(storeId, orderId, userId, { buffer, mime, originalName }) {
    this._assertEnabled();

    if (!buffer || !buffer.length) {
      const err = new Error('Пустой файл');
      err.status = 400;
      throw err;
    }
    if (!ALLOWED_MIMES.has(mime)) {
      const err = new Error(
        `Недопустимый тип файла: ${mime || '—'}. ` +
        `Принимаются только JPEG, PNG, WebP. ` +
        `Если это фото с iPhone (HEIC) — в настройках камеры выберите «Наиболее совместимый» формат.`
      );
      err.status = 400;
      throw err;
    }
    if (buffer.length > MAX_SIZE_BYTES) {
      const err = new Error(
        `Файл слишком большой: ${(buffer.length / 1024 / 1024).toFixed(1)} МБ. ` +
        `Максимум ${MAX_SIZE_MB} МБ на фото.`
      );
      err.status = 400;
      throw err;
    }
    if (!this._checkMagic(buffer, mime)) {
      const err = new Error('Содержимое файла не соответствует типу изображения');
      err.status = 400;
      throw err;
    }

    const db = getStoreDB(storeId);
    const existing = await db.get(
      'SELECT COUNT(*) AS cnt FROM order_photos WHERE order_id = ? AND user_id = ?',
      orderId, userId
    );
    if (existing && existing.cnt >= MAX_FILES) {
      const err = new Error(
        `Максимум ${MAX_FILES} фото на заказ. Удалите лишнее перед загрузкой нового.`
      );
      err.status = 400;
      throw err;
    }

    const s3Key = this._buildKey(storeId, orderId, mime);
    const fileName = originalName || path.basename(s3Key);

    const t0 = Date.now();
    try {
      await s3OrderPhotos.send(new PutObjectCommand({
        Bucket: ORDER_PHOTOS_BUCKET,
        Key: s3Key,
        Body: buffer,
        ContentType: mime,
      }));
      console.log(`[S3] PutObject ${s3Key}: ${Date.now() - t0}ms (${buffer.length} bytes)`);
    } catch (err) {
      console.error(`[S3] PutObject ${s3Key} FAILED after ${Date.now() - t0}ms:`, err.message);
      throw err;
    }

    const uploadedAt = Date.now();
    const result = await db.run(
      `INSERT INTO order_photos (order_id, user_id, s3_key, file_name, mime, size, uploaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      orderId, userId, s3Key, fileName, mime, buffer.length, uploadedAt
    );

    const photoId = result.lastID;
    console.log(
      `[ORDER-PHOTO][store ${storeId}] ${orderId}: загружено фото ${photoId} ` +
      `(${mime}, ${(buffer.length / 1024).toFixed(0)} КБ, key=${s3Key})`
    );

    return {
      id: photoId,
      s3_key: s3Key,
      file_name: fileName,
      mime,
      size: buffer.length,
      uploaded_at: uploadedAt,
    };
  }

  /**
   * Список фото заказа + presigned URL для каждого.
   * @param {object} [opts]
   * @param {boolean} [opts.ownOnly=false] — true: только фото конкретного пользователя
   * @param {number}  [opts.ownUserId]   — чьи фото (если ownOnly)
   * @param {number}  [opts.viewDays]    — окно «последние N дней» (по умолчанию config)
   */
  static async listByOrder(storeId, orderId, opts = {}) {
    this._assertEnabled();
    const db = getStoreDB(storeId);
    const days = opts.viewDays ?? VIEW_DAYS;
    const cutoff = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;

    const params = [orderId];
    let sql = `SELECT id, order_id, user_id, s3_key, file_name, mime, size, uploaded_at
               FROM order_photos WHERE order_id = ?`;
    if (opts.ownOnly && opts.ownUserId) {
      sql += ' AND user_id = ?';
      params.push(opts.ownUserId);
    }
    if (cutoff > 0) {
      sql += ' AND uploaded_at >= ?';
      params.push(cutoff);
    }
    sql += ' ORDER BY uploaded_at ASC';

    const rows = await db.all(sql, ...params);

    const withUrls = await Promise.all(rows.map(async (r) => {
      let url = null;
      try {
        url = await getSignedUrl(
          s3OrderPhotos,
          new GetObjectCommand({ Bucket: ORDER_PHOTOS_BUCKET, Key: r.s3_key }),
          { expiresIn: PRESIGN_TTL_SEC }
        );
      } catch (err) {
        console.error(
          `[ORDER-PHOTO] presign failed для ${r.s3_key}:`, err.message
        );
      }
      return { ...r, url, urlExpiresInSec: PRESIGN_TTL_SEC };
    }));

    return withUrls;
  }

  /**
   * Удалить одно фото. Сбрасывает photo_approved_at у assignment
   * (STAFF должен подтвердить заново — состав фото изменился).
   */
  static async deletePhoto(storeId, orderId, photoId, { userId = null } = {}) {
    this._assertEnabled();
    const db = getStoreDB(storeId);

    const params = [photoId, orderId];
    let sql = 'SELECT id, user_id, s3_key FROM order_photos WHERE id = ? AND order_id = ?';
    if (userId) {
      sql += ' AND user_id = ?';
      params.push(userId);
    }
    const row = await db.get(sql, ...params);
    if (!row) {
      const err = new Error('Фото не найдено');
      err.status = 404;
      throw err;
    }

    // S3 — best effort: если упало, БД всё равно чистим (иначе мёртвая запись)
    try {
      await s3OrderPhotos.send(new DeleteObjectCommand({
        Bucket: ORDER_PHOTOS_BUCKET,
        Key: row.s3_key,
      }));
    } catch (err) {
      console.error(
        `[ORDER-PHOTO] S3 delete failed для ${row.s3_key}:`, err.message
      );
    }

    await db.run('DELETE FROM order_photos WHERE id = ?', photoId);
    // Сбрасываем подтверждение (состав фото изменился)
    await db.run(
      'UPDATE assignments SET photo_approved_at = NULL, photo_approved_by = NULL WHERE order_id = ?',
      orderId
    );

    console.log(
      `[ORDER-PHOTO][store ${storeId}] ${orderId}: удалено фото ${photoId} ` +
      `(user=${row.user_id}), подтверждение сброшено`
    );
    return { ok: true };
  }

  /**
   * Удалить ВСЕ фото заказа (вызывается при cancel/unassign/cleanExpired).
   * Best effort — не блокирует основной flow, ошибки логируются.
   */
  static async deleteAllForOrder(storeId, orderId) {
    if (!this.isEnabled()) return { deleted: 0 };
    const db = getStoreDB(storeId);
    const rows = await db.all(
      'SELECT id, s3_key FROM order_photos WHERE order_id = ?', orderId
    );
    if (!rows.length) return { deleted: 0 };

    let deleted = 0;
    for (const r of rows) {
      try {
        await s3OrderPhotos.send(new DeleteObjectCommand({
          Bucket: ORDER_PHOTOS_BUCKET,
          Key: r.s3_key,
        }));
      } catch (err) {
        console.error(
          `[ORDER-PHOTO] deleteAllForOrder: S3 delete ${r.s3_key}:`, err.message
        );
      }
      try {
        await db.run('DELETE FROM order_photos WHERE id = ?', r.id);
        deleted++;
      } catch (err) {
        console.error(
          `[ORDER-PHOTO] deleteAllForOrder: DB delete ${r.id}:`, err.message
        );
      }
    }
    console.log(
      `[ORDER-PHOTO][store ${storeId}] ${orderId}: удалено ${deleted}/${rows.length} фото`
    );
    return { deleted };
  }

  /**
   * Cleanup: удаляет фото старше TTL_DAYS из S3 и БД.
   * Запускается раз в день из scheduler.
   * @returns {{ deleted: number, errors: number }}
   */
  static async cleanupOlderThan(storeId, days = TTL_DAYS) {
    if (!this.isEnabled()) return { deleted: 0, errors: 0 };
    const db = getStoreDB(storeId);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const rows = await db.all(
      'SELECT id, s3_key FROM order_photos WHERE uploaded_at < ?',
      cutoff
    );
    if (!rows.length) return { deleted: 0, errors: 0 };

    let deleted = 0;
    let errors = 0;
    for (const r of rows) {
      try {
        await s3OrderPhotos.send(new DeleteObjectCommand({
          Bucket: ORDER_PHOTOS_BUCKET,
          Key: r.s3_key,
        }));
      } catch (err) {
        console.error(
          `[ORDER-PHOTO] cleanup: S3 delete ${r.s3_key}:`, err.message
        );
        errors++;
        continue;
      }
      try {
        await db.run('DELETE FROM order_photos WHERE id = ?', r.id);
        deleted++;
      } catch (err) {
        console.error(
          `[ORDER-PHOTO] cleanup: DB delete ${r.id}:`, err.message
        );
        errors++;
      }
    }
    if (deleted || errors) {
      console.log(
        `[ORDER-PHOTO][store ${storeId}] cleanup: удалено ${deleted}, ошибок ${errors} ` +
        `(TTL ${days} дн.)`
      );
    }
    return { deleted, errors };
  }

  // Экспорт констант для использования в других модулях
  static get MAX_FILES() { return MAX_FILES; }
  static get MAX_SIZE_MB() { return MAX_SIZE_MB; }
  static get ALLOWED_MIMES() { return Array.from(ALLOWED_MIMES); }
  static get TTL_DAYS() { return TTL_DAYS; }
  static get VIEW_DAYS() { return VIEW_DAYS; }
}

module.exports = OrderPhotoService;