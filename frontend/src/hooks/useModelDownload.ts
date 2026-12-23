import { useCallback, useEffect, useState } from "react";
import { modelsApi } from "../api/models";
import { toast } from "sonner";

/**
 * Состояние скачивания одной модели (по offerId).
 *
 *   idle         → кнопка «Скачать модель»
 *   preparing    → POST /prepare → 202, ждём task готовности (S3→сервер)
 *   downloading  → GET /download/:token, стрим локальный кэш→клиент
 *   done         → blob сохранён (или нативный download инициирован)
 *   error        → показать текст, кнопка снова «Скачать»
 */
export type ModelDownloadState =
  | { phase: "idle" }
  | { phase: "preparing"; taskId?: string }
  | {
      phase: "downloading";
      progress: number; // 0..1
      loadedBytes: number;
      totalBytes: number;
    }
  | { phase: "done" }
  | { phase: "error"; message: string };

export interface UseModelDownloadResult {
  /** Состояния по offerId (ключ = артикул, по которому лежит zip). */
  states: Record<string, ModelDownloadState>;
  /** Отменить активную загрузку (preparing или downloading). */
  cancel: (offerId: string) => void;
  /** Запустить полный цикл скачивания. Резолвится по завершении (успех/ошибка). */
  download: (offerId: string, fallbackFileName?: string) => Promise<void>;
  /** Сбросить состояние (например, при повторной попытке после ошибки). */
  reset: (offerId: string) => void;
  /** Хелпер для UI: идёт ли сейчас какая-то фаза (кнопка disabled). */
  isBusy: (offerId: string) => boolean;
}

export interface UseModelDownloadOptions {
  /**
   * ID заказа. Если задан (OrderCard) — ключи store привязываются к заказу:
   *   • «скачал ARD в order1» ≠ «скачал ARD в order2» — разные статусы
   *   • cross-device cleanup корректен: после finish на устройстве B
   *     запись «order1:ARD» на устройстве A не влияет на order2:ARD
   * Если не задан (Models.tsx админа) — ключи плоские (по offer_id).
   */
  orderId?: string;
  /**
   * Сохранять «скачано» в localStorage (переживает F5).
   *   • true (default) — OrderCard сотрудника: «скачал модель к этому заказу».
   *   • false — Models.tsx админа: «скачал в этой сессии», F5 сбрасывает.
   */
  persistToStorage?: boolean;
}

// ============================================================================
// Global store (module-level)
// ============================================================================
// Загрузки моделей ЖИВУТ ВНЕ React-жизненного цикла компонента. Раньше
// состояние и AbortController держались в useState/useRef внутри хука —
// при размонтировании OrderCard (переключение вкладки с ре-рендером
// родителя, навигация, обновление списка заказов) cleanup-useEffect
// вызывал abort() и убивал загрузку. Пользователь видел «загрузка
// прервалась», на возврате — свежий idle-стейт и заново жать кнопку.
//
// Теперь загрузка — глобальная. Компонент лишь подписывается на изменения
// и показывает прогресс. Размонтирование компонента НЕ отменяет загрузку.
// State переживает unmount → при возврате OrderCard монтируется заново,
// читает текущий snapshot из GLOBAL_STATES → «⏳ Скачивание 45%» на месте.
//
// При полной перезагрузке страницы (F5) — состояние теряется (blob и XHR
// не переживают reload), это by design. Для F5-resume нужен Range + fetch
// + manual-stitch (отдельная задача).
// ============================================================================

const GLOBAL_STATES = new Map<string, ModelDownloadState>();
const GLOBAL_ABORTS = new Map<string, AbortController>();
const GLOBAL_LISTENERS = new Set<() => void>();

// Стабильная ссылка для «idle» — чтобы useSelector/re-render не считал
// каждый вызов getGlobalState(offerId) новым объектом (нужно если позже
// перейдём на per-offerId подписку через useSyncExternalStore).
// const IDLE_STATE: ModelDownloadState = { phase: "idle" };

function notifyListeners() {
  GLOBAL_LISTENERS.forEach((cb) => {
    try {
      cb();
    } catch (e) {
      console.error("[useModelDownload] listener error:", e);
    }
  });
}

function setGlobalState(offerId: string, state: ModelDownloadState) {
  GLOBAL_STATES.set(offerId, state);
  notifyListeners();
}

// function getGlobalState(offerId: string): ModelDownloadState {
//   return GLOBAL_STATES.get(offerId) || IDLE_STATE;
// }

// Ключ для GLOBAL_STATES/GLOBAL_ABORTS/localStorage:
//   • orderId задан (OrderCard сотрудника) → "orderId:offerId"
//   • не задан (Models.tsx админа) → просто "offerId"
// Привязка к orderId решает:
//   • коллизию offerId в разных заказах (скачал к order1 → не «✅» в order2)
//   • cross-device cleanup: на устройстве A запись «order1:ARD» после
//     завершения order1 на устройстве B не влияет на order2:ARD
function _makeKey(orderId: string | undefined, offerId: string): string {
  return orderId ? `${orderId}:${offerId}` : offerId;
}

// Возвращает словарь для конкретного контекста хука:
//   • orderId задан → только записи с префиксом `orderId:`, ключи без префикса
//   • orderId не задан → только плоские ключи (админ-контекст)
function getStatesForOrder(
  orderId?: string,
): Record<string, ModelDownloadState> {
  const result: Record<string, ModelDownloadState> = {};
  if (orderId) {
    const prefix = `${orderId}:`;
    GLOBAL_STATES.forEach((v, k) => {
      if (k.startsWith(prefix)) result[k.slice(prefix.length)] = v;
    });
  } else {
    GLOBAL_STATES.forEach((v, k) => {
      if (!k.includes(":")) result[k] = v;
    });
  }
  return result;
}

// ============================================================================
// localStorage: скачанные модели (переживают F5)
// ============================================================================
// Модели скачиваются на диск пользователя — на другом устройстве их нет.
// Поэтому localStorage (per-device) семантически правильнее БД: «на этом
// устройстве я скачал модель ARD003321-N». Аналогично toast_position.
//
// Структура: { "<offerId>": <timestamp>, ... }
// При инициализации модуля — подтягиваем в GLOBAL_STATES как done →
// OrderCard при монтировании сразу показывает «✅ Скачано» для ранее
// скачанных, без захода в preparing/downloading.
//
// Cross-tab sync: если скачал в одной вкладке — в другой (уже открытой)
// storage-event обновит состояние.

const STORAGE_KEY = "downloaded_models_v1";

// TTL для записей в localStorage — 30 дней.
// При следующем заходе на устройство (loadDoneFromStorage) записи старше
// TTL удаляются автоматически. Это единственный способ «чистить чужое
// устройство» — удалённо localStorage не синкается, чистим локально при
// заходе. Мёртвые записи от других устройств (order1 завершён на B, на A
// осталось order1:ARD) живут максимум 30 дней.
const STORAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function loadDoneFromStorage(): void {
  let changed = false;
  let needsStorageWrite = false;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const map = JSON.parse(raw);
    if (!map || typeof map !== "object") return;

    const now = Date.now();
    const cleaned: Record<string, number> = {};

    for (const [key, ts] of Object.entries(map)) {
      // TTL: запись старше 30 дней → удаляем (не переносим в cleaned).
      // Это «локальная очистка при следующем заходе» — единственный
      // способ почистить localStorage на устройстве пользователя.
      if (typeof ts === "number" && now - ts > STORAGE_TTL_MS) {
        needsStorageWrite = true;
        continue;
      }
      cleaned[key] = ts as number;
      if (!GLOBAL_STATES.has(key)) {
        GLOBAL_STATES.set(key, { phase: "done" });
        changed = true;
      }
    }

    // Если что-то удалили по TTL — перезаписываем localStorage без старых записей
    if (needsStorageWrite) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cleaned));
    }
  } catch {
    // malformed JSON / quota / disabled — ignore
  }
  if (changed) notifyListeners();
}

function markDownloadedInStorage(offerId: string): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const map: Record<string, number> = raw ? JSON.parse(raw) : {};
    map[offerId] = Date.now();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // quota / disabled — ignore
  }
}

// Storage-listener: только для persist-контекста (OrderCard).
// Refcount — чтобы не отвязать листенер, пока открыто несколько карточек
// (или несколько вкладок в одном табе). Модели.tsx (persist: false) не
// подписывается → storage-event от чужих скачек не «протекает» в UI админа.
let _storageListenerRefCount = 0;
let _storageListenerFn: ((e: StorageEvent) => void) | null = null;

function attachStorageListener(): void {
  if (typeof window === "undefined") return;
  _storageListenerRefCount++;
  if (_storageListenerRefCount === 1) {
    _storageListenerFn = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        loadDoneFromStorage();
        notifyListeners();
      }
    };
    window.addEventListener("storage", _storageListenerFn);
  }
}

function detachStorageListener(): void {
  _storageListenerRefCount = Math.max(0, _storageListenerRefCount - 1);
  if (_storageListenerRefCount === 0 && _storageListenerFn) {
    window.removeEventListener("storage", _storageListenerFn);
    _storageListenerFn = null;
  }
}

/**
 * Очистить «скачано» для ВСЕХ моделей конкретного заказа.
 * Вызывается из OrderCard при finishOrder / cancelOrder.
 *
 * Чистит:
 *   • localStorage — все записи с префиксом `orderId:`
 *   • GLOBAL_STATES — все done-состояния с префиксом `orderId:`
 *
 * На других устройствах записи остаются (localStorage не синкается), но они
 * привязаны к orderId → в новом заказе с тем же offer_id не влияют.
 */
export function clearDownloadedForOrder(orderId: string): void {
  if (!orderId) return;
  const prefix = `${orderId}:`;

  // localStorage
  let storageChanged = false;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const map: Record<string, number> = JSON.parse(raw);
      let changed = false;
      for (const k of Object.keys(map)) {
        if (k.startsWith(prefix)) {
          delete map[k];
          changed = true;
        }
      }
      if (changed) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
        storageChanged = true;
      }
    }
  } catch {
    // ignore
  }

  // GLOBAL_STATES
  let stateChanged = false;
  for (const k of Array.from(GLOBAL_STATES.keys())) {
    if (k.startsWith(prefix) && GLOBAL_STATES.get(k)?.phase === "done") {
      GLOBAL_STATES.delete(k);
      stateChanged = true;
    }
  }

  if (storageChanged || stateChanged) notifyListeners();
}

/**
 * Ручная очистка «скачано» для конкретной модели по ВСЕМ заказам.
 * Экспортируем для админских/дебаг-инструментов.
 * Ключи могут быть `orderId:offerId` (сотрудник) или `offerId` (админ).
 */
export function clearDownloadedFromStorage(offerId: string): void {
  if (!offerId) return;
  const suffix = `:${offerId}`;

  let storageChanged = false;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const map: Record<string, number> = JSON.parse(raw);
      let changed = false;
      for (const k of Object.keys(map)) {
        if (k === offerId || k.endsWith(suffix)) {
          delete map[k];
          changed = true;
        }
      }
      if (changed) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
        storageChanged = true;
      }
    }
  } catch {
    // ignore
  }

  let stateChanged = false;
  for (const k of Array.from(GLOBAL_STATES.keys())) {
    const matches = k === offerId || k.endsWith(suffix);
    if (matches && GLOBAL_STATES.get(k)?.phase === "done") {
      GLOBAL_STATES.delete(k);
      stateChanged = true;
    }
  }

  if (storageChanged || stateChanged) notifyListeners();
}

// ============================================================================
// beforeunload — предупреждение при закрытии/обновлении вкладки во время
// активной загрузки. Без этого F5 убивает 500 МБ XHR → пользователь теряет
// прогресс без предупреждения. Регистрируется ОДИН раз при импорте модуля,
// срабатывает только если hasActiveDownloads() → true.
// ============================================================================

function hasActiveDownloads(): boolean {
  for (const st of GLOBAL_STATES.values()) {
    if (st.phase === "preparing" || st.phase === "downloading") return true;
  }
  return false;
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (e) => {
    if (hasActiveDownloads()) {
      // Современные браузеры показывают СВОЙ generic-текст («Покинуть
      // страницу? Изменения могут не сохраниться»), кастомный текст
      // игнорируется — но preventDefault + returnValue нужны, чтобы
      // предупреждение вообще сработало.
      e.preventDefault();
      e.returnValue = "";
    }
  });
}

// ============================================================================
// Orchestration (module-level, no React deps)
// ============================================================================

const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 300;

async function pollTask(taskId: string, signal: AbortSignal) {
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    if (signal.aborted) throw new Error("Отменено");
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    if (signal.aborted) throw new Error("Отменено");

    let task;
    try {
      task = await modelsApi.getModelTask(taskId);
    } catch (err: any) {
      if (err?.response?.status === 404) {
        const e = new Error("Task lost");
        (e as any).code = "TASK_NOT_FOUND";
        throw e;
      }
      throw err;
    }

    if (task.status === "ready") return task;
    if (task.status === "failed") {
      throw new Error(task.error || "Не удалось подготовить модель");
    }
  }
  throw new Error("Подготовка заняла слишком много времени");
}

async function saveToDisk(
  key: string, // ← "orderId:offerId" или "offerId"
  token: string,
  fallbackFileName: string,
  signal: AbortSignal,
  persist: boolean,
) {
  setGlobalState(key, {
    phase: "downloading",
    progress: 0,
    loadedBytes: 0,
    totalBytes: 0,
  });

  let blob: Blob;
  try {
    blob = await modelsApi.downloadModelByToken(
      token,
      (loaded, total) => {
        if (signal.aborted) return;
        setGlobalState(key, {
          phase: "downloading",
          progress: total > 0 ? Math.min(loaded / total, 1) : 0,
          loadedBytes: loaded,
          totalBytes: total,
        });
      },
      signal,
    );
  } catch (err: any) {
    if (signal.aborted) throw new Error("Отменено");
    if (err?.response?.status === 409) {
      const e = new Error("MODEL_NOT_PREPARED");
      (e as any).code = "MODEL_NOT_PREPARED";
      throw e;
    }
    throw err;
  }

  if (signal.aborted) throw new Error("Отменено");

  const url = window.URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fallbackFileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => window.URL.revokeObjectURL(url), 1000);

  if (persist) {
    markDownloadedInStorage(key);
  }
  setGlobalState(key, { phase: "done" });
}

async function downloadModel(
  offerId: string,
  fallbackFileName?: string,
  persist = true,
  orderId?: string,
) {
  const key = _makeKey(orderId, offerId);

  // Отменяем предыдущую загрузку того же (orderId, offerId), если она ещё идёт
  GLOBAL_ABORTS.get(key)?.abort();
  const ctrl = new AbortController();
  GLOBAL_ABORTS.set(key, ctrl);
  const signal = ctrl.signal;

  const fallback = fallbackFileName || `${offerId}.zip`;

  try {
    setGlobalState(key, { phase: "preparing" });

    let prep = await modelsApi.prepareModel(offerId);

    if (prep.ready) {
      await saveToDisk(
        key,
        prep.token,
        prep.fileName || fallback,
        signal,
        persist,
      );
      return;
    }

    setGlobalState(key, { phase: "preparing", taskId: prep.taskId });

    let task;
    try {
      task = await pollTask(prep.taskId, signal);
    } catch (err: any) {
      if (err?.code === "TASK_NOT_FOUND") {
        const retry = await modelsApi.prepareModel(offerId);
        if (retry.ready) {
          await saveToDisk(
            key,
            retry.token,
            retry.fileName || fallback,
            signal,
            persist,
          );
          return;
        }
        const ready = await pollTask(retry.taskId, signal);
        await saveToDisk(
          key,
          ready.token,
          ready.fileName || fallback,
          signal,
          persist,
        );
        return;
      }
      throw err;
    }

    await saveToDisk(
      key,
      task.token,
      task.fileName || fallback,
      signal,
      persist,
    );
  } catch (err: any) {
    if (signal.aborted) {
      setGlobalState(key, { phase: "idle" });
      return;
    }
    const message = err?.message || "Не удалось скачать модель";
    setGlobalState(key, { phase: "error", message });
    toast.error(message);
  } finally {
    if (GLOBAL_ABORTS.get(key) === ctrl) {
      GLOBAL_ABORTS.delete(key);
    }
  }
}

function resetModelDownload(offerId: string, orderId?: string) {
  const key = _makeKey(orderId, offerId);
  GLOBAL_ABORTS.get(key)?.abort();
  GLOBAL_ABORTS.delete(key);
  GLOBAL_STATES.delete(key);
  notifyListeners();
}

/**
 * Отменить активную загрузку модели.
 *
 *   • downloading → abort() убивает XHR, state → idle (в catch по signal.aborted)
 *   • preparing   → abort() прекращает polling задачи; серверная задача
 *                    S3→диск продолжается в фоне (если вернуться и кликнуть
 *                    снова — при готовом кэше prepareModel вернёт ready:true
 *                    мгновенно, без повторного S3-fetch)
 *
 * После отмены state сбрасывается в idle, кнопка снова «⬇️ Скачать модель».
 */
function cancelModelDownload(offerId: string, orderId?: string) {
  const key = _makeKey(orderId, offerId);
  GLOBAL_ABORTS.get(key)?.abort();
}

// ============================================================================
// React hook — thin wrapper over the global store
// ============================================================================

export function useModelDownload(
  options: UseModelDownloadOptions = {},
): UseModelDownloadResult {
  const persist = options.persistToStorage ?? true;
  const orderId = options.orderId;

  const [states, setStates] = useState<Record<string, ModelDownloadState>>(() =>
    getStatesForOrder(orderId),
  );

  useEffect(() => {
    // 1. Сначала подписываем listener — чтобы любые notifyListeners
    //    (в т.ч. от loadDoneFromStorage ниже) были услышаны.
    const listener = () => setStates(getStatesForOrder(orderId));
    GLOBAL_LISTENERS.add(listener);

    // 2. Подгружаем done из localStorage (F5-resume). notifyListeners внутри
    //    loadDoneFromStorage обновит states, но на всякий случай делаем
    //    явный setStates ниже.
    if (persist) {
      loadDoneFromStorage();
      attachStorageListener();
    }

    // 3. Явная синхронизация локального snapshot — на случай если
    //    loadDoneFromStorage добавил записи ДО того, как listener был
    //    подписан (или если notifyListeners не сработал по какой-то причине).
    //    Гарантирует, что первый рендер после mount покажет ✅ для ранее
    //    скачанных моделей.
    setStates(getStatesForOrder(orderId));

    return () => {
      GLOBAL_LISTENERS.delete(listener);
      if (persist) detachStorageListener();
    };
  }, [persist, orderId]);

  const download = useCallback(
    (offerId: string, fallbackFileName?: string) =>
      downloadModel(offerId, fallbackFileName, persist, orderId),
    [orderId, persist],
  );

  const cancel = useCallback(
    (offerId: string) => cancelModelDownload(offerId, orderId),
    [orderId],
  );

  const reset = useCallback(
    (offerId: string) => resetModelDownload(offerId, orderId),
    [orderId],
  );

  const isBusy = useCallback(
    (offerId: string) => {
      const st = states[offerId];
      return st?.phase === "preparing" || st?.phase === "downloading";
    },
    [states],
  );

  return { states, download, cancel, reset, isBusy };
}
