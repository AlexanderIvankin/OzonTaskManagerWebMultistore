const { S3Client } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

/**
 * Основной S3-клиент — модели (и любой общий трафик).
 */
const s3 = new S3Client({
  endpoint: process.env.MODELS_S3_ENDPOINT,
  region: process.env.MODELS_S3_REGION || 'ru-1',
  credentials: {
    accessKeyId: process.env.MODELS_S3_ACCESS_KEY,
    secretAccessKey: process.env.MODELS_S3_SECRET_KEY,
  },
  forcePathStyle: true, // Beget требует path-style
  // Явный таймаут на операции — если S3 висит, мы узнаем через 60 сек,
  // а не через «сколько-то минут» (OS-level TCP timeout).
  requestHandler: {
    connectionTimeout: 10000,   // 10 сек на установку соединения
    socketTimeout: 60000,       // 60 сек между чанками чтения/записи
  },
});

// Префикс ключей моделей внутри бакета — по умолчанию ПУСТО.
const MODELS_PREFIX = process.env.MODELS_S3_PREFIX || '';

/**
 * ─── Бэкапы ────────────────────────────────────────────────────────────────
 *
 * Два сценария:
 *
 * 1. Bucket бэкапов в ТОМ ЖЕ аккаунте, что и модели (обычный случай).
 *    Достаточно указать BACKUP_S3_BUCKET — используем тот же S3-клиент.
 *
 * 2. Bucket бэкапов у ДРУГОГО провайдера / другого аккаунта.
 *    Задаём BACKUP_S3_ENDPOINT + BACKUP_S3_ACCESS_KEY + BACKUP_S3_SECRET_KEY —
 *    создаётся отдельный клиент. Если они не заданы, переиспользуем основной.
 *
 * Достаточно задавать BACKUP_S3_BUCKET. Остальное — опционально.
 */

const BACKUP_BUCKET = process.env.BACKUP_S3_BUCKET || '';
const BACKUP_PREFIX = process.env.BACKUP_S3_PREFIX || 'backups/';

let s3Backup = s3; // по умолчанию — тот же клиент

const hasSeparateBackupCreds =
  Boolean(process.env.BACKUP_S3_ENDPOINT) ||
  Boolean(process.env.BACKUP_S3_ACCESS_KEY) ||
  Boolean(process.env.BACKUP_S3_SECRET_KEY);

if (hasSeparateBackupCreds) {
  // Если задан хотя бы один параметр — считаем, что провайдер/аккаунт
  // отдельный. Остальные значения берём из основных, чтобы не падать
  // при частичном заполнении (например, задан только access key — secret
  // возьмём общий; endpoint оставим общий).
  const backupEndpoint = process.env.BACKUP_S3_ENDPOINT || process.env.MODELS_S3_ENDPOINT;
  const backupRegion = process.env.BACKUP_S3_REGION || process.env.MODELS_S3_REGION || 'ru-1';
  const backupKey = process.env.BACKUP_S3_ACCESS_KEY || process.env.MODELS_S3_ACCESS_KEY;
  const backupSecret = process.env.BACKUP_S3_SECRET_KEY || process.env.MODELS_S3_SECRET_KEY;

  s3Backup = new S3Client({
    endpoint: backupEndpoint,
    region: backupRegion,
    credentials: { accessKeyId: backupKey, secretAccessKey: backupSecret },
    forcePathStyle: true,
    // Явный таймаут на операции — если S3 висит, мы узнаем через 60 сек,
    // а не через «сколько-то минут» (OS-level TCP timeout).
    requestHandler: {
      connectionTimeout: 10000,   // 10 сек на установку соединения
      socketTimeout: 60000,       // 60 сек между чанками чтения/записи
    },
  });

  // accessKey НЕ печатаем даже префиксом — он мелькает в pm2-логах,
  // скриншотах, баг-репортах. Достаточно факта «креды заданы».
  console.log(
    `[S3] Бэкапы: отдельный клиент — endpoint=${backupEndpoint}, ` +
    `bucket=${BACKUP_BUCKET || '—'}, credentials=${backupKey ? 'set' : 'NOT SET'}`
  );
} else {
  console.log(
    `[S3] Бэкапы: используется основной клиент — endpoint=${process.env.MODELS_S3_ENDPOINT || '—'}, ` +
    `bucket=${BACKUP_BUCKET || '—'}`
  );
}

/**
 * ─── Фото-подтверждение заказов ────────────────────────────────────────────
 *
 * Приоритет:
 *   1. ORDER_PHOTOS_S3_BUCKET задан → используем его.
 *      Если также заданы ORDER_PHOTOS_S3_* creds — отдельный клиент.
 *      Иначе — основной клиент, но с бакетом фото.
 *   2. ORDER_PHOTOS_S3_BUCKET пуст → fallback на основной бакет моделей
 *      с префиксом 'order-photos/' (MVP, не рекомендуется для прод).
 *   3. Ни моделей, ни фото bucket не заданы → s3OrderPhotos = null,
 *      фича отключена (OrderPhotoService кидает 503).
 */
const ORDER_PHOTOS_BUCKET = process.env.ORDER_PHOTOS_S3_BUCKET || '';
const ORDER_PHOTOS_PREFIX = 'order-photos/';

let s3OrderPhotos = null;
let orderPhotosBucketResolved = null;
let orderPhotosPrefixResolved = '';

const hasSeparateOrderPhotoCreds =
  Boolean(process.env.ORDER_PHOTOS_S3_ENDPOINT) ||
  Boolean(process.env.ORDER_PHOTOS_S3_ACCESS_KEY) ||
  Boolean(process.env.ORDER_PHOTOS_S3_SECRET_KEY);

if (ORDER_PHOTOS_BUCKET) {
  orderPhotosBucketResolved = ORDER_PHOTOS_BUCKET;
  orderPhotosPrefixResolved = ''; // свой bucket — без префикса (или задать вручную)

  if (hasSeparateOrderPhotoCreds) {
    const endpoint = process.env.ORDER_PHOTOS_S3_ENDPOINT || process.env.MODELS_S3_ENDPOINT;
    const region = process.env.ORDER_PHOTOS_S3_REGION || process.env.MODELS_S3_REGION || 'ru-1';
    const key = process.env.ORDER_PHOTOS_S3_ACCESS_KEY || process.env.MODELS_S3_ACCESS_KEY;
    const secret = process.env.ORDER_PHOTOS_S3_SECRET_KEY || process.env.MODELS_S3_SECRET_KEY;

    s3OrderPhotos = new S3Client({
      endpoint,
      region,
      credentials: { accessKeyId: key, secretAccessKey: secret },
      forcePathStyle: true,
      // Явный таймаут на операции — если S3 висит, мы узнаем через 60 сек,
      // а не через «сколько-то минут» (OS-level TCP timeout).
      requestHandler: {
        connectionTimeout: 10000,   // 10 сек на установку соединения
        socketTimeout: 60000,       // 60 сек между чанками чтения/записи
      },
    });
    console.log(
      `[S3] Фото: отдельный клиент — endpoint=${endpoint}, bucket=${ORDER_PHOTOS_BUCKET}, ` +
      `credentials=${key ? 'set' : 'NOT SET'}`
    );
  } else {
    s3OrderPhotos = s3; // основной клиент, но бакет фото
    console.log(
      `[S3] Фото: основной клиент + bucket=${ORDER_PHOTOS_BUCKET}`
    );
  }
} else if (process.env.MODELS_S3_BUCKET) {
  // Fallback: пишем в бакет моделей, но с префиксом 'order-photos/'
  s3OrderPhotos = s3;
  orderPhotosBucketResolved = process.env.MODELS_S3_BUCKET;
  orderPhotosPrefixResolved = `${MODELS_PREFIX}${ORDER_PHOTOS_PREFIX}`;
  console.warn(
    `[S3] Фото: ORDER_PHOTOS_S3_BUCKET не задан — fallback на бакет моделей ` +
    `(${orderPhotosBucketResolved}) с префиксом "${orderPhotosPrefixResolved}". ` +
    `Для прода рекомендуется отдельный bucket.`
  );
} else {
  console.warn(
    '[S3] Фото: не задан ни ORDER_PHOTOS_S3_BUCKET, ни MODELS_S3_BUCKET — ' +
    'функция фото-подтверждения заказов отключена (upload → 503).'
  );
}

module.exports = {
  s3,
  BUCKET: process.env.MODELS_S3_BUCKET,
  MODELS_PREFIX,

  // Бэкапы
  s3Backup,
  BACKUP_BUCKET,
  BACKUP_PREFIX,

  // Фото-подтверждение заказов
  s3OrderPhotos,
  ORDER_PHOTOS_BUCKET: orderPhotosBucketResolved,
  ORDER_PHOTOS_PREFIX: orderPhotosPrefixResolved,
  // Хелпер: presigned URL для просмотра фото
  getSignedUrl,
};