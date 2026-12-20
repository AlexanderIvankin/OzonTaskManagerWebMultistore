import api from ".";
import type { AxiosResponse } from "axios";
import type { ProductPrice, ProductStats } from "./orders";
import type {
  ReturnsPdfUploadResult,
  ReturnsSyncResult,
  ReturnsCacheItem,
  StoredReturn,
} from "../types/returns";

export interface User {
  id: number;
  username: string;
  email: string;
  name: string;
  /** Отображаемое имя для самого пользователя (меняется в Профиле) */
  display_name?: string | null;
  phone: string;
  capacity: number;
  earnings_factor: number;
  role: "guest" | "user" | "employee" | "moderator" | "admin" | "god";
  is_fired: boolean;
  taking_orders: boolean;
  /** 0/1 из SQLite — подтверждён ли email (код из письма / создание админом) */
  email_verified?: number;
  /**
   * «Когда-либо был сотрудником/staff» (0/1 из SQLite). Выставляется
   * сервером автоматически: при создании со staff-ролью или при выдаче
   * staff-роли через updateUser. Клиентом НЕ меняется.
   * Уволенный ex-сотрудник (роль понижена до 'user') имеет was_employee = 1,
   * а зарегистрировавшийся, но ещё не принятый в команду — 0.
   */
  was_employee?: number;
  tg_user_id: string | null;
  created_at: number;
  updated_at: number;
  stats?: {
    total_orders: number;
    total_amount: number;
    canceled_orders: number;
  };
  activeOrders?: Array<{ order_id: string; assigned_at: number }>;
  warehouses?: Array<{
    warehouse_id: string;
    name: string;
    address: string;
    is_rfbs: boolean;
  }>;
  // Заполняется только при withWarehouses=true в getUsers
  active_count?: number;
  // Выданные 3D-модели (offer_id из issued_models) — при withWarehouses=true
  issued_offer_ids?: string[];
  /** Per-store: требовать 1–3 фото сборки перед завершением заказа */
  require_order_photo?: number; // 0 | 1
  /** Per-store: требовать подтверждения фото персоналом (UI пока нет) */
  require_order_photo_staff_approval?: number; // 0 | 1
}

/** Фото сборки заказа (S3, presigned URL). */
export interface OrderPhoto {
  id: number;
  order_id: string;
  user_id: number;
  s3_key: string;
  file_name: string | null;
  mime: string | null;
  size: number | null;
  uploaded_at: number;
  /** Presigned URL для <img src>. Живёт urlExpiresInSec секунд. */
  url: string | null;
  urlExpiresInSec?: number;
}

/** Состояние фото-подтверждения заказа (snapshot из assignments). */
export interface OrderPhotoState {
  required: boolean;
  staffApprovalRequired: boolean;
  approvedAt: number | null;
  approvedBy: number | null;
  photoCount: number;
  userId: number;
}

export interface OrderPhotosResponse {
  orderId: string;
  photos: OrderPhoto[];
  state: OrderPhotoState | null;
}

export type BulkAssignItemStatus =
  | "queued"
  | "processing"
  | "success"
  | "error";

export interface BulkAssignItem {
  orderId: string;
  userId: number;
  userName: string | null;
  status: BulkAssignItemStatus;
  error: string | null;
}

export interface BulkAssignBatch {
  id: string;
  storeId: string;
  adminId: number;
  createdAt: number;
  status: "running" | "done";
  items: BulkAssignItem[];
}

export interface OfferModelRow {
  offer_id: string;
  s3_key: string;
  file_name: string | null;
  /**
   * Версия модели — ETag объекта в S3. Заполняется при загрузке через админку,
   * при синхронизации с S3 (модель залили мимо приложения) и при сверке перед
   * скачиванием. По изменению ETag бэкенд понимает, что файл обновлён:
   * сбрасывает локальный кэш и оповещает сотрудников.
   */
  s3_etag: string | null;
  file_size: number | null;
  uploaded_at: number | null;
  uploaded_by: number | null;
  uploaded_by_name: string | null;
  /** Сколько активных сотрудников получили артикул (плюс дочерние -NR/-NL) */
  issued_count?: number;
  /** Файл лежит в локальном кэше сервера (модель активно раздают) */
  in_cache?: boolean;
  /** Файл в кэше и не просрочен по TTL */
  cache_fresh?: boolean;
  /** Когда файл попал в локальный кэш (мс) */
  cached_at?: number | null;
  /** «Модель в работе»: выдана сотрудникам или лежит в кэше сервера */
  in_work?: boolean;
  // Заполняются в ответе на загрузку zip (ModelService.uploadModel):
  // список файлов в архиве и файлов-моделей (мягкая проверка содержимого)
  entries?: string[];
  modelFiles?: string[];
  hasModelFiles?: boolean;
  totalUncompressed?: number;
}

export interface StaffStatsRow {
  id: number;
  name: string;
  username: string;
  role: User["role"];
  is_fired: boolean;
  /** Всего заказов (user_stats.total_orders) */
  total_orders: number;
  /** Отменённые заказы (user_stats.canceled_orders) */
  canceled_orders: number;
  /** Суммарная сумма всех заказов (user_stats.total_amount) */
  total_amount: number;
  /** Заработок за всё время (SUM(earnings_history.amount)) */
  earnings_total: number;
  /** true — строка Создателя с 🎃 фейковыми данными (не из БД) */
  fake: boolean;
}

export interface AdjustmentRow {
  id: number;
  amount: number;
  reason: string;
  adjusted_at: number;
}

/** Строка чёрного списка клиентов (глобальный, users.db). */
export interface ClientBlacklistItem {
  client_id: string;
  reason: string | null;
  added_by: number | null;
  added_by_name: string | null;
  added_at: number;
}

export interface Warehouse {
  warehouse_id: string;
  name: string;
  address: string | null;
  is_rfbs: boolean;
}

export interface AdminActiveOrder {
  orderId: string;
  userId: number;
  userName: string;
  assignedAt: number;
  warehouseName?: string | null;
  warehouseId?: string | null;
  statsStatus: "filled" | "missing";
  missingStats: string[];
  // Blacklist клиента: clientId парсится из posting_number на бэке
  // ("91703548-0052-1" → "91703548"). true → показать красный баннер.
  clientId?: string | null;
  clientBlacklisted?: boolean;
  clientBlacklistReason?: string | null;
  products: Array<{
    name: string;
    quantity: number;
    offer_id?: string;
    sku?: string;
    price?: ProductPrice;
    currency_code?: string;
    images?: Array<{ url: string; name: string }>;
    // 3D-модель (zip в S3): наличие = кнопка скачивания у сотрудника
    model?: {
      offerId: string;
      fileName: string;
      fileSize: number | null;
    } | null;
    // Статистика товара (материал, цвет, вес); null — статистика не заполнена
    stats?: ProductStats | null;
  }>;
  storedMatches?: Array<{
    offer_id: string | null;
    sku: string | null;
    user_id: number;
    user_name: string;
    box_number: string;
    quantity: number;
    lozon_ids?: string[];
  }>;
}

/** Товар в «слепке» завершённого заказа (сохраняется при завершении) */
export interface CompletedOrderProduct {
  offer_id?: string | null;
  name?: string | null;
  quantity?: number;
}

/** Строка таблицы «Завершённые заказы» */
export interface CompletedOrderRow {
  order_id: string;
  completed_at: number;
  user_id: number;
  user_name: string;
  /** Сумма заказа на момент завершения; null — заказ завершён до сохранения слепка */
  order_amount: number | null;
  /** Заработок по заказу (из earnings_history); 0, если не рассчитан */
  amount: number;
  /** Артикулы через пробел (для серверного поиска); null — слепка нет */
  offer_ids: string | null;
  /** Состав заказа; null — заказ завершён до сохранения слепка */
  products: CompletedOrderProduct[] | null;
  /** Количество фото сборки (для кнопки «📷 Фото» в таблице) */
  photo_count?: number;
}

/** Страница завершённых заказов (серверная пагинация) */
export interface CompletedOrdersPage {
  items: CompletedOrderRow[];
  total: number;
  hasMore: boolean;
}

export const adminApi = {
  // === Пользователи ===
  getUsers: (params?: {
    includeFired?: boolean;
    includeAll?: boolean;
    role?: string;
    // Когорта списка:
    //   'staff' — сотрудники и ex-сотрудники (в т.ч. уволенные с пониженной
    //   до 'user' ролью, был сотрудником: was_employee = 1);
    //   'users' — зарегистрированные, ещё НИКОГДА не бывшие сотрудниками
    //   (was_employee = 0) + гости (неподтверждённые регистрации, чтобы
    //   админ видел попытки и мог помочь). Без параметра — прежнее
    //   поведение (все, кроме гостей)
    cohort?: "staff" | "users";
    // Добавить к каждому пользователю склады (приоритеты) и active_count
    withWarehouses?: boolean;
  }) => api.get<User[]>("/admin/users", { params }).then((res) => res.data),

  getUserById: (id: number) =>
    api.get<User>(`/admin/users/${id}`).then((res) => res.data),

  // Создание аккаунта администратором (в обход подтверждения email):
  // аккаунт создаётся сразу подтверждённым и активным
  createUser: (data: {
    username: string;
    email: string;
    password: string;
    name?: string;
    phone?: string;
    capacity?: number;
    role?: "user" | "employee" | "moderator" | "admin";
  }) =>
    api
      .post<{ user: User; message: string }>("/admin/users", data)
      .then((res) => res.data),

  updateUser: (id: number, data: Partial<User>) =>
    api.put<User>(`/admin/users/${id}`, data).then((res) => res.data),

  deleteUser: (id: number) =>
    api.delete(`/admin/users/${id}`).then((res) => res.data),

  // Восстановление уволенного сотрудника в ТЕКУЩЕМ магазине:
  // is_fired=0, роль в user_stores сохраняется (не понижается/повышается)
  restoreUser: (id: number) =>
    api
      .post<{ message: string; role: string }>(`/admin/users/${id}/restore`)
      .then((res) => res.data),

  // === Статистика команды (вкладка «Статистика», только персонал) ===
  getStaffStats: (includeFired = false) =>
    api
      .get<StaffStatsRow[]>("/admin/stats", { params: { includeFired } })
      .then((res) => res.data),

  // 🎃 Пасхалка: редактирование фейковой статистики Создателя (только god).
  // Значения живут в памяти бэкенда до перезапуска сервера.
  updateGodFakeStats: (data: {
    total_orders?: number;
    canceled_orders?: number;
    total_amount?: number;
    earnings_total?: number;
  }) =>
    api
      .put<{ message: string; stats: StaffStatsRow }>("/admin/stats/god", data)
      .then((res) => res.data),

  // === Склады ===
  getWarehouses: () =>
    api.get<Warehouse[]>("/admin/warehouses").then((res) => res.data),

  syncWarehouses: () =>
    api.post("/admin/warehouses/sync").then((res) => res.data),

  // Синхронизация из серверного файла team-info.xlsx (кнопка «Обновить»
  // на странице «Пользователи»): выдаёт роль 👻 Создателю по GOD_EMAIL/GOD_ID
  syncFromServerFile: () =>
    api
      .post<{
        message: string;
        updated: number;
        created: number;
        skipped: number;
        /** Сотрудники, отсутствовавшие в Excel, — помечены уволенными */
        fired: number;
      }>("/admin/sync/server-file")
      .then((res) => res.data),

  // Актуальное (версионированное) имя файла сотрудников team-info-<версия>.xlsx —
  // для строгой проверки имени при загрузке файла на странице «Пользователи»
  getExpectedTeamInfoFileName: () =>
    api
      .get<{ fileName: string }>("/admin/sync/expected-filename")
      .then((res) => res.data),

  // Синхронизация сотрудников из загруженного Excel (team-info-<версия>.xlsx):
  // тот же syncBy=email, что и у кнопки «Обновить», но файл присылает клиент
  syncEmployeesFile: (file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    return api
      .post<{
        message: string;
        updated: number;
        created: number;
        skipped: number;
        /** Сотрудники, отсутствовавшие в Excel, — помечены уволенными */
        fired: number;
      }>("/admin/sync/employees", formData, {
        headers: { "Content-Type": "multipart/form-data" },
      })
      .then((res) => res.data);
  },

  // === Заказы (админ) ===

  // Список заказов в очереди (awaiting_packaging).
  // forceRefresh — свежие детали заказов (TTL 10 мин); также сбрасывает
  //   кэш списка (чтобы «🔄 Обновить» гарантированно получил свежак).
  // forceListRefresh — свежий список заказов (TTL 2 мин), но детали из кэша.
  //   Используется после bulk-assign (много заказов назначено разом —
  //   список мог измениться, а детали остальных заказов не поменялись).
  getAwaitingOrders: (
    warehouseId?: string,
    opts?: { forceRefresh?: boolean; forceListRefresh?: boolean },
  ) =>
    api
      .get("/admin/orders/awaiting", {
        params: {
          warehouseId,
          forceRefresh: opts?.forceRefresh ? "true" : undefined,
          forceListRefresh: opts?.forceListRefresh ? "true" : undefined,
        },
      })
      .then((res) => res.data),

  // Активные заказы (назначенные). forceRefresh — как у getAwaitingOrders:
  //   false (default) — детали из memory/disk-кэша (TTL 10 мин);
  //   true — свежие из Ozon (кнопка «Обновить»).
  getActiveOrders: (opts?: { forceRefresh?: boolean }) =>
    api
      .get<AdminActiveOrder[]>("/admin/orders/active", {
        params: {
          forceRefresh: opts?.forceRefresh ? "true" : undefined,
        },
      })
      .then((res) => res.data),

  getOrderDetails: (orderId: string) =>
    api.get(`/admin/orders/${orderId}/details`).then((res) => res.data),

  assignOrder: (orderId: string, userId: number) =>
    api
      .post(`/admin/orders/${orderId}/assign`, { userId })
      .then((res) => res.data),

  unassignOrder: (orderId: string) =>
    api.post(`/admin/orders/${orderId}/unassign`).then((res) => res.data),

  // Активные заказы сотрудника (аналог /employee_orders)
  getUserOrders: (userId: number) =>
    api
      .get<
        Array<{ order_id: string; assigned_at: number }>
      >(`/admin/users/${userId}/orders`)
      .then((res) => res.data),

  // Завершённые заказы (страница «Завершённые заказы»): серверная пагинация.
  // userId — опционально: null/undefined = все сотрудники.
  // limit — размер страницы (число) или 'all' (полная выгрузка).
  // Фильтры: days — период в днях, orderId — подстрока номера заказа,
  // offerId — подстрока артикула (offer_id).
  getCompletedOrders: (params?: {
    userId?: number | null;
    days?: number | null;
    limit?: number | "all";
    offset?: number;
    orderId?: string;
    offerId?: string;
  }) =>
    api
      .get<CompletedOrdersPage>("/admin/orders/completed", {
        params: {
          ...(params?.userId ? { userId: params.userId } : {}),
          ...(params?.days ? { days: params.days } : {}),
          limit: params?.limit ?? 25,
          ...(params?.offset ? { offset: params.offset } : {}),
          ...(params?.orderId ? { orderId: params.orderId } : {}),
          ...(params?.offerId ? { offerId: params.offerId } : {}),
        },
      })
      .then((res) => res.data),

  // === Массовое назначение заказов (in-memory queue) ===
  startBulkAssign: (
    items: Array<{ orderId: string; userId: number; userName?: string }>,
  ) =>
    api
      .post<{ batch: BulkAssignBatch }>("/admin/orders/bulk-assign", { items })
      .then((res) => res.data),

  getBulkAssignStatus: (batchId: string) =>
    api
      .get<{
        batch: BulkAssignBatch;
      }>(`/admin/orders/bulk-assign/${encodeURIComponent(batchId)}`)
      .then((res) => res.data),

  getActiveBulkAssign: () =>
    api
      .get<{
        batch: BulkAssignBatch | null;
      }>("/admin/orders/bulk-assign/active")
      .then((res) => res.data),

  retryBulkAssignFailed: (batchId: string) =>
    api
      .post<{
        batch: BulkAssignBatch;
      }>(
        `/admin/orders/bulk-assign/${encodeURIComponent(batchId)}/retry-failed`,
      )
      .then((res) => res.data),

  // Сброс ВСЕХ активных назначений (аналог /clear_assignments)
  clearAssignments: () =>
    api
      .post<{ message: string }>("/admin/assignments/clear")
      .then((res) => res.data),

  // === Фото-подтверждение сборки заказа (S3) ===
  // Просмотр в «Завершённых заказах»: gallery + state (required/approved).
  getOrderPhotos: (orderId: string) =>
    api
      .get<OrderPhotosResponse>(
        `/admin/orders/${encodeURIComponent(orderId)}/photos`,
      )
      .then((res) => res.data),

  // === Заработок ===
  // Blob-методы возвращают полный ответ axios, чтобы страница могла
  // взять версионированное имя файла из Content-Disposition.
  exportMonthlyEarnings: (month: string): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/earnings/monthly", {
      params: { month },
      responseType: "blob",
    }),

  getActiveAdjustments: (userId: number) =>
    api
      .get<AdjustmentRow[]>(`/admin/earnings/adjustments/${userId}`)
      .then((res) => res.data),

  getActiveEarningsAll: () =>
    api.get("/admin/earnings/active").then((res) => res.data),

  addEarningsAdjustment: (userId: number, amount: number, reason?: string) =>
    api
      .post("/admin/earnings/adjust", { userId, amount, reason })
      .then((res) => res.data),

  settleEarnings: (userId: number) =>
    api.post(`/admin/earnings/settle/${userId}`).then((res) => res.data),

  resetAllEarnings: () =>
    api.post("/admin/earnings/reset").then((res) => res.data),

  // === Материалы ===
  getMaterials: () => api.get("/admin/materials").then((res) => res.data),

  uploadMaterials: (file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    return api
      .post("/admin/materials/upload", formData, {
        headers: { "Content-Type": "multipart/form-data" },
      })
      .then((res) => res.data);
  },

  // === Экспорт team-info ===
  exportTeamInfo: (includeFired = false): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/team-info", {
      params: { includeFired },
      responseType: "blob",
    }),

  // === Экспорт статистики товаров (Excel) ===
  exportProductStats: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/product-stats", { responseType: "blob" }),

  // === Чёрный список клиентов (глобальный, users.db) ===
  // client_id = первая часть posting_number ("91703548-0052-1" → "91703548").
  // Вредитель один — магазинов много, поэтому список общий для всей системы.
  getClientBlacklist: () =>
    api
      .get<{ items: ClientBlacklistItem[] }>("/admin/client-blacklist")
      .then((res) => res.data),

  addToClientBlacklist: (clientId: string, reason?: string) =>
    api
      .post<{ item: ClientBlacklistItem }>("/admin/client-blacklist", {
        clientId,
        reason,
      })
      .then((res) => res.data),

  removeFromClientBlacklist: (clientId: string) =>
    api
      .delete<{
        ok: true;
      }>(`/admin/client-blacklist/${encodeURIComponent(clientId)}`)
      .then((res) => res.data),

  // === Скачивание файлов БД (только персонал) ===
  // MULTISTORE: у каждого магазина своя store-N.db, плюс три глобальные БД
  // (users / models / notifications) и два ZIP-варианта.
  downloadDatabase: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database", { responseType: "blob" }),
  downloadUsersDb: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/users", { responseType: "blob" }),
  downloadModelsDb: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/models", { responseType: "blob" }),
  downloadNotificationsDb: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/notifications", { responseType: "blob" }),
  // Единая БД чата поддержки (глобальная)
  downloadChatDb: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/chat", { responseType: "blob" }),
  // БД возвратов текущего магазина (per-store)
  downloadReturnsDb: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/returns", { responseType: "blob" }),
  downloadStoreAllDatabases: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/store-all", { responseType: "blob" }),
  downloadAllDatabases: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/export/database/all", { responseType: "blob" }),

  // === Создание бэкапа БД на сервере (только админ) ===
  createDbBackup: () => api.post("/admin/backup").then((res) => res.data),

  // === Скачивание текущих настроек materials-prices.json ===
  downloadMaterials: (): Promise<AxiosResponse<Blob>> =>
    api.get("/admin/materials/download", { responseType: "blob" }),

  // === Планировщик: пауза/возобновление авто-проверки очереди (аналог /pause, /resume) ===
  getSchedulerStatus: () =>
    api
      .get<{ paused: boolean }>("/admin/scheduler/status")
      .then((res) => res.data),

  pauseScheduler: () =>
    api
      .post<{ paused: boolean; message: string }>("/admin/scheduler/pause")
      .then((res) => res.data),

  resumeScheduler: () =>
    api
      .post<{ paused: boolean; message: string }>("/admin/scheduler/resume")
      .then((res) => res.data),

  // === Статистика товара: удаление (аналог /clear_product_stats) ===
  deleteProductStats: (offerId: string) =>
    api
      .delete(`/admin/product-stats/${encodeURIComponent(offerId)}`)
      .then((res) => res.data),

  // === Возвраты: шаг 2 — загрузка PDF-актов ===
  uploadReturnsPdf: (files: File[]) => {
    const fd = new FormData();
    for (const f of files) fd.append("files", f);
    return api
      .post<ReturnsPdfUploadResult>("/admin/returns-pdf/upload", fd, {
        headers: { "Content-Type": "multipart/form-data" },
        timeout: 60000, // парсинг до 10 PDF — до минуты
      })
      .then((res) => res.data);
  },

  // === Возвраты: шаг 1 — ручной запуск синхронизации отчёта ===
  syncReturnsReport: () =>
    api
      .post<ReturnsSyncResult>("/admin/returns/sync", {}, { timeout: 90000 })
      .then((r) => r.data),

  getReturnsCount: () =>
    api.get<{ count: number }>("/admin/returns/count").then((res) => res.data),

  listReturns: (params?: {
    limit?: number;
    offset?: number;
    filter?: "all" | "cargo" | "full" | "multi";
  }) =>
    api
      .get<{
        items: ReturnsCacheItem[];
        total: number;
        filter: string | null;
        limit: number;
        offset: number;
      }>("/admin/returns/list", { params, timeout: 15000 })
      .then((res) => res.data),

  // === Возвраты: список записей сотрудников магазина ===
  listStoredReturns: (params?: {
    userId?: number;
    status?: string;
    resolutionStatus?: string;
    source?: "lozon_id" | "barcode" | "offer_id";
  }) =>
    api
      .get<{
        items: StoredReturn[];
      }>("/admin/stored-returns", { params, timeout: 15000 })
      .then((res) => res.data),

  // === Этикетка заказа (аналог /admin_send_label) ===
  // Без сотрудника — скачать PDF себе (в браузер)
  downloadOrderLabel: (orderId: string): Promise<AxiosResponse<Blob>> =>
    api.get(`/admin/orders/${encodeURIComponent(orderId)}/label`, {
      responseType: "blob",
    }),

  // С сотрудником — отправить ему этикетку (оповещение + скачивание)
  sendOrderLabelToEmployee: (orderId: string, userId: number) =>
    api
      .post(`/admin/orders/${encodeURIComponent(orderId)}/label/send`, {
        userId,
      })
      .then((res) => res.data),

  // === 3D-модели (zip-архивы в S3, раздел «Модели») ===
  // Список всех моделей
  getModels: () =>
    api.get<OfferModelRow[]>("/admin/models").then((res) => res.data),

  // Загрузить/обновить zip для offer_id (offer_id можно не указывать —
  // тогда сервер возьмёт его из имени файла {offer_id}.zip)
  uploadModel: (
    file: File,
    offerId?: string,
    onProgress?: (loaded: number, total: number) => void,
  ) => {
    const formData = new FormData();
    formData.append("file", file);
    if (offerId) formData.append("offerId", offerId);
    return api
      .post<{
        message: string;
        model: OfferModelRow;
      }>("/admin/models/upload", formData, {
        headers: { "Content-Type": "multipart/form-data" },
        timeout: 0, // ← 500 МБ модель на медленном канале — без таймаута
        onUploadProgress: (e) => {
          if (onProgress && typeof e.total === "number" && e.total > 0) {
            onProgress(e.loaded, e.total);
          }
        },
      })
      .then((res) => res.data);
  },

  // Удалить модель (zip из S3 + метаданные)
  deleteModel: (offerId: string) =>
    api
      .delete<{
        message: string;
      }>(`/admin/models/${encodeURIComponent(offerId)}`)
      .then((res) => res.data),
};

/**
 * Извлекает имя файла из заголовка Content-Disposition.
 * Сервер отдаёт версионированные имена (materials-prices-1.json,
 * bot_web-1.db, team-info-1.xlsx и т.п.). Поддерживаются RFC 5987
 * (filename*=UTF-8'') и обычный filename="...".
 */
export const getDownloadFileName = (
  res: AxiosResponse,
  fallback: string,
): string => {
  const contentDisposition =
    (res.headers?.["content-disposition"] as string) || "";
  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].replace(/"/g, "").trim());
    } catch {
      // некорректный URL-encoding — пробуем обычный filename
    }
  }
  const plainMatch = contentDisposition.match(/filename="?([^";]+)"?/i);
  if (plainMatch?.[1]) return plainMatch[1].trim();
  return fallback;
};

/**
 * Извлекает текст ошибки из Blob-ответа (при responseType: "blob"
 * серверные ошибки приходят как Blob в err.response.data).
 */
export const getBlobErrorMessage = async (err: any, fallback: string) => {
  if (err.response?.data instanceof Blob) {
    try {
      const text = await err.response.data.text();
      const parsed = JSON.parse(text);
      if (parsed?.error) return parsed.error;
    } catch {
      // не JSON — используем fallback
    }
  }
  return err.message || fallback;
};
