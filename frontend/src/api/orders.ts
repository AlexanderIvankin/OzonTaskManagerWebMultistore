import api from ".";
import type { OrderPhoto, OrderPhotoState } from "./admin";

// Ошибка при responseType: "blob" тело ошибки приходит Blob-ом, а не JSON-ом —
// достаём из него { error, cooldown } (см. Orders.tsx для исторического контекста).
export interface ApiErrorPayload {
  error?: string;
  /** true — сервер ответил 429: сработал кулдаун команды (live-тост уже ушёл) */
  cooldown?: boolean;
  retryAfterSec?: number;
}

/**
 * Разбирает тело ошибки API (JSON или Blob) в { error, cooldown }.
 * Возвращает null, если тело не JSON (обрыв соединения и т.п.).
 */
export async function readApiErrorPayload(
  err: unknown,
): Promise<ApiErrorPayload | null> {
  try {
    const data = (err as { response?: { data?: unknown } })?.response?.data;
    if (data instanceof Blob) {
      const parsed = JSON.parse(await data.text());
      if (parsed && typeof parsed === "object") {
        return parsed as ApiErrorPayload;
      }
    } else if (
      typeof data === "object" &&
      data !== null &&
      typeof (data as { error?: unknown }).error === "string"
    ) {
      return data as ApiErrorPayload;
    }
  } catch {
    // Не-JSON ответ (обрыв соединения и т.п.) — переходим к общему сообщению
  }
  return null;
}

/** Человекочитаемый текст ошибки или null. */
export async function readApiErrorMessage(
  err: unknown,
): Promise<string | null> {
  const payload = await readApiErrorPayload(err);
  return typeof payload?.error === "string" ? payload.error : null;
}

export interface ProductModel {
  /** Артикул, по которому лежит zip (может отличаться: родитель -NR/-NL) */
  offerId: string;
  fileName: string;
  fileSize: number | null;
}

export interface StoredMatch {
  offer_id: string | null;
  sku: string | null;
  user_id: number;
  user_name: string;
  box_number: string;
  quantity: number;
  lozon_ids?: string[];
}

export interface ConsumedStoredReturn {
  order_id: string;
  box_number: string;
  lozon_id: string;
  offer_id: string | null;
  sku: string | null;
  quantity: number;
  consumed_at: number;
}

export interface Order {
  orderId: string;
  assignedAt: number;
  statsStatus: "filled" | "missing";
  missingStats: string[];
  products: OrderProduct[];
  storedMatches?: StoredMatch[];
  labelDownloadedAt?: number | null;
  /** Фото-подтверждение сборки (snapshot на момент назначения) */
  photoState?: OrderPhotoState | null;
  // images убраны с верхнего уровня — фото теперь привязаны к каждому товару (products[].images)
}

/**
 * Завершённый заказ, который ещё ожидает отправки (awaiting_deliver) —
 * вкладка «🗳️ Завершённые заказы»: тот же состав с фотографиями, но
 * единственное действие — скачать этикетку (getPackageLabel).
 */
export interface CompletedOrder {
  orderId: string;
  completedAt: number;
  products: OrderProduct[];
  consumedStoredReturns?: ConsumedStoredReturn[];
  /** ms-таймстемп первого скачивания этикетки этим сотрудником, либо null. */
  labelDownloadedAt?: number | null;
  photoState?: OrderPhotoState | null;
}

/** Ответ POST /user/orders/refresh: оба списка после синхронизации с Ozon */
export interface OrdersSnapshot {
  active: Order[];
  completed: CompletedOrder[];
  syncedAt: number;
  /** Сколько заказов убрано из кэша (вышли из awaiting_packaging/awaiting_deliver) */
  removed: number;
}

/** Статистика товара из product_stats (материал, цвет, вес) */
export interface ProductStats {
  material: string;
  color: string;
  weight_grams: number;
}

/** Цена товара в данных Ozon: строка/число или объект { amount, currency } */
export type ProductPrice =
  | string
  | number
  | { amount?: string | number; currency?: string };

export interface OrderProduct {
  name: string;
  quantity: number;
  offer_id?: string;
  sku?: string;
  price?: ProductPrice;
  currency_code?: string;
  images?: Array<{ url: string; name: string }>;
  // 3D-модель (zip в S3) — если есть, клиент показывает кнопку «Скачать модель»
  model?: ProductModel | null;
  // Статистика товара (материал, цвет, вес); null — статистика не заполнена
  stats?: ProductStats | null;
}

export interface FinishOrderResponse {
  message: string;
  earnings: number;
  label: "available" | "not available";
}

export interface OrderPhotosListResponse {
  orderId: string;
  photos: OrderPhoto[];
  limits: {
    maxFiles: number;
    maxSizeMb: number;
    allowedMimes: string[];
  };
}

export interface UploadOrderPhotosResponse {
  message: string;
  uploaded: OrderPhoto[];
  errors?: Array<{ fileName: string; error: string }>;
}

export const ordersApi = {
  // Получить активные заказы текущего пользователя
  getActiveOrders: () =>
    api.get<Order[]>("/user/orders/active").then((res) => res.data),

  // Получить завершённые заказы, ещё ожидающие отправки (вкладка «Завершённые»)
  getCompletedOrders: () =>
    api.get<CompletedOrder[]>("/user/orders/completed").then((res) => res.data),

  // Обновить статусы всех заказов (активные + завершённые) и получить оба списка.
  // Кулдаун 1 минута: сервер отвечает 429 { cooldown: true, retryAfterSec }
  refreshOrders: () =>
    api.post<OrdersSnapshot>("/user/orders/refresh").then((res) => res.data),

  // Завершить заказ
  finishOrder: (orderId: string) =>
    api
      .post<FinishOrderResponse>(`/user/orders/${orderId}/finish`)
      .then((res) => res.data),

  // Отменить заказ
  cancelOrder: (orderId: string) =>
    api.post(`/user/orders/${orderId}/cancel`).then((res) => res.data),

  // Скачать этикетку (возвращает Blob)
  getLabel: (orderId: string) =>
    api
      .get(`/user/orders/${orderId}/label`, { responseType: "blob" })
      .then((res) => res.data),

  // Скачать все этикетки
  getAllLabels: () =>
    api
      .get("/user/orders/labels/all", { responseType: "blob" })
      .then((res) => res.data),

  // Скачать этикетку, отправленную администратором (оповещение label_sent)
  getSentLabel: (orderId: string) =>
    api
      .get(`/user/labels/${encodeURIComponent(orderId)}/sent`, {
        responseType: "blob",
      })
      .then((res) => res.data),

  // === Фото-подтверждение сборки заказа (S3) ===
  // Загрузка 1–3 фото перед завершением. Разрешено только для assigned.
  uploadOrderPhotos: (
    orderId: string,
    files: File[],
    onProgress?: (loaded: number, total: number) => void,
  ) => {
    const formData = new FormData();
    for (const f of files) formData.append("photos", f);
    return api
      .post<UploadOrderPhotosResponse>(
        `/user/orders/${encodeURIComponent(orderId)}/photos`,
        formData,
        {
          // ⚠️ Обязательно: дефолт из api/index.ts (application/json)
          // не перезаписывается при FormData в axios этой версии.
          // Значение `undefined` сбрасывает дефолт — axios сам поставит
          // multipart/form-data с boundary.
          headers: { "Content-Type": undefined },
          timeout: 180000, // 3 файла × 15 МБ на медленном канале
          onUploadProgress: (e) => {
            if (onProgress && typeof e.total === "number" && e.total > 0) {
              onProgress(e.loaded, e.total);
            }
          },
        },
      )
      .then((res) => res.data);
  },

  listMyOrderPhotos: (orderId: string) =>
    api
      .get<OrderPhotosListResponse>(
        `/user/orders/${encodeURIComponent(orderId)}/photos`,
      )
      .then((res) => res.data),

  deleteMyOrderPhoto: (orderId: string, photoId: number) =>
    api
      .delete<{
        ok: true;
      }>(`/user/orders/${encodeURIComponent(orderId)}/photos/${photoId}`)
      .then((res) => res.data),
};
