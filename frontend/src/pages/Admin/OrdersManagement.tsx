import { useEffect, useState, useCallback, useRef } from "react";
import { useSelector } from "react-redux";
import { RootState } from "../../store";
import { adminApi, Warehouse } from "../../api/admin";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BulkAssignProgressModal } from "../../components/BulkAssignProgressModal";
import { ProductImages } from "../../components/ProductImages";
import { ProductStatsBlock } from "../../components/ProductStatsBlock";
import { OrderTotalAmount } from "../../components/OrderTotalAmount";
import { onNotificationNew, onSocketConnect } from "../../lib/socket";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import type { ProductPrice, ProductStats } from "../../api/orders";

interface AwaitingOrder {
  posting_number: string;
  products: Array<{
    name: string;
    quantity: number;
    offer_id?: string;
    sku?: string;
    price?: ProductPrice;
    currency_code?: string;
    images?: Array<{ url: string; name: string }>;
    // Статистика товара (материал, цвет, вес); null — статистика не заполнена
    stats?: ProductStats | null;
  }>;
  warehouse_id?: string | number;
  analytics_data?: { warehouse?: string };
  // Полные детали заказа приходят из /admin/orders/awaiting (поле details)
  details?: {
    delivery_method?: { warehouse_id?: string | number | null };
  };
  storedMatches?: Array<{
    offer_id: string | null;
    sku: string | null;
    user_id: number;
    user_name: string;
    box_number: string;
    quantity: number;
    lozon_ids: string[];
  }>;
  // Blacklist клиента: clientId парсится из posting_number на бэке
  clientId?: string | null;
  clientBlacklisted?: boolean;
  clientBlacklistReason?: string | null;
}

interface EmployeeOption {
  id: number;
  name: string;
  capacity?: number;
  active_count?: number;
  // ID складов, на которых у сотрудника стоит приоритет (user_warehouses)
  warehouses: string[];
  // Выданные 3D-модели (offer_id из issued_models)
  issuedOfferIds: string[];
  /** Материалы в наличии (глобальные): material -> [colors] */
  materials: Record<string, string[]>;
  // Роль «Создатель» (god): виден в списке только самому Создателю
  isGod?: boolean;
}

type ListMode = "priority" | "all";

// === Индикатор наличия 3D-моделей у сотрудника по заказу ===
// Как в боте: 🟢 — все модели заказа уже выданы сотруднику, 🟡 — частично,
// 🔴 — ничего не выдано. Данные — issued_models (issued_offer_ids в getUsers).
// Родительские артикулы учитываются: выдача ARD000001-N покрывает -NR/-NL.
const modelCoverage = (emp: EmployeeOption, order: AwaitingOrder) => {
  const offers = (order.products || [])
    .map((p) => p.offer_id)
    .filter(Boolean) as string[];
  if (!offers.length) return { icon: "🔴", label: "нет моделей" };
  const issued = new Set(emp.issuedOfferIds || []);
  const hasIssued = (offerId: string) =>
    issued.has(offerId) ||
    (/-(NR|NL)$/.test(offerId) && issued.has(offerId.slice(0, -1)));
  const covered = offers.filter(hasIssued).length;
  if (covered === 0) return { icon: "🔴", label: "нет моделей" };
  if (covered === offers.length)
    return { icon: "🟢", label: "все модели выданы" };
  return { icon: "🟡", label: "часть моделей" };
};

// === Индикатор наличия материалов у сотрудника по заказу ===
// Сравниваем product_stats (material, color) с user_materials (глобальные).
// Считаем только продукты, у которых статистика заполнена — по остальным
// сравнивать нечего.
//   ⬛ — статистика ни у одного товара не заполнена
//   🟥 — нет материалов ни к одному товару (со stats)
//   🟨 — часть покрыта
//   🟩 — все покрыты
const materialCoverage = (emp: EmployeeOption, order: AwaitingOrder) => {
  const withStats = (order.products || []).filter(
    (p) => p.stats && p.stats.material && p.stats.color,
  );
  if (withStats.length === 0) {
    return { icon: "⬛", label: "материалы не заполнены" };
  }
  const covered = withStats.filter((p) => {
    const arr = emp.materials?.[p.stats!.material];
    return Array.isArray(arr) && arr.includes(p.stats!.color);
  }).length;
  if (covered === 0) return { icon: "🟥", label: "нет материалов" };
  if (covered < withStats.length)
    return { icon: "🟨", label: "часть материалов" };
  return { icon: "🟩", label: "все материалы" };
};

// ID склада заказа: сначала верхнеуровневый warehouse_id,
// затем из полных деталей (delivery_method.warehouse_id)
const getOrderWarehouseId = (order: AwaitingOrder): string | null => {
  if (order.warehouse_id) return String(order.warehouse_id);
  const dmWarehouseId = order.details?.delivery_method?.warehouse_id;
  return dmWarehouseId ? String(dmWarehouseId) : null;
};

// Сотрудники с приоритетом на складе заказа (аналог кнопки «priority_» в боте)
const filterPriorityEmployees = (
  employees: EmployeeOption[],
  order: AwaitingOrder,
): EmployeeOption[] => {
  const warehouseId = getOrderWarehouseId(order);
  if (!warehouseId) return [];
  return employees.filter((e) => e.warehouses.includes(warehouseId));
};

// Подпись сотрудника в стиле бота:
// 🔴 - индикатор наличия моделей к данному закаку
// Имя (ID: 123)
// 🟩 - идентификатор наличия материалов для данного заказа
// 📦: активные заказы | 🖨️: принтеры | 🗃️: всего выдано моделей для разных артикулов

const renderEmployeeLabel = (emp: EmployeeOption, order?: AwaitingOrder) => {
  const coverage = order
    ? modelCoverage(emp, order)
    : { icon: "🔴", label: "нет моделей" };

  const materials = order
    ? materialCoverage(emp, order)
    : { icon: "⬛", label: "—" };

  return (
    <div className="flex w-full min-w-0 flex-col items-center justify-center gap-y-0.5 text-center">
      {/* Первая строка: индикаторы и имя */}
      <div className="flex w-full min-w-0 flex-wrap items-center justify-center gap-x-1">
        <span
          aria-label={`Выданные 3D-модели: ${coverage.label}`}
          title={`Выданные 3D-модели: ${coverage.label}`}
        >
          {coverage.icon}
        </span>

        <b className="break-words">{emp.name}</b>

        <span>
          (ID: <code>{emp.id}</code>)
        </span>

        <span
          aria-label={`Материалы: ${materials.label}`}
          title={`Материалы: ${materials.label}`}
        >
          {materials.icon}
        </span>
      </div>

      {/* Вторая строка: статистика */}
      <div className="w-full min-w-0 text-center text-sm text-muted-foreground">
        📦: {emp.active_count ?? 0}
        {" | "}
        🖨️: {emp.capacity ?? "—"}
        {" | "}
        🗃️: {emp.isGod ? "♾️" : emp.issuedOfferIds.length}
      </div>
    </div>
  );
};

export const OrdersManagement = () => {
  // Текущий пользователь: Создатель виден в списке сотрудников только самому себе
  // (нужен для самоназначения заказов на тестах)
  const viewer = useSelector((state: RootState) => state.auth.user);
  const [orders, setOrders] = useState<AwaitingOrder[]>([]);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [assigning, setAssigning] = useState<{ [key: string]: boolean }>({});
  // === Фильтр по складу (аналог /orders [warehouse_id]) ===
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  // "all" — без фильтра, иначе ID склада из warehouses
  const [warehouseFilter, setWarehouseFilter] = useState("all");

  // Скрывать заказы клиентов из blacklist. Default ON — чтобы админ
  // не тратил время на заведомо мёртвые заказы. Выключить — посмотреть.
  const [hideBlacklisted, setHideBlacklisted] = useState(true);

  // === Массовое назначение (in-memory queue на бэке) ===
  const STORAGE_KEY = "bulk_assign_batch_id";
  const [bulkBatchId, setBulkBatchId] = useState<string | null>(() =>
    localStorage.getItem(STORAGE_KEY),
  );
  const [bulkStarting, setBulkStarting] = useState(false);

  // Защита от race conditions: при быстрых переключениях (W1 → all, W1 → W2
  // → all и т.п.) ответы могут прийти в произвольном порядке. Гард позволяет
  // применить только САМЫЙ СВЕЖИЙ запрос. Старые ответы игнорируются.
  const loadOrdersRequestIdRef = useRef(0);

  const loadOrders = useCallback(
    async (
      filterOverride?: string | null,
      forceRefresh = false,
      forceListRefresh = false,
    ) => {
      setLoading(true);
      const myRequestId = ++loadOrdersRequestIdRef.current;
      try {
        // filterOverride:
        //   undefined → взять текущий warehouseFilter из state (mount, socket, assign)
        //   null → "all" (явный сброс фильтра)
        //   string → конкретный ID склада
        // Раньше при смене фильтра с W1 на «all» передавался undefined,
        // а внутри loadOrders это трактовалось как «возьми warehouseFilter
        // из замыкания» — там был старый W1 (stale closure) → фильтр не
        // сбрасывался. Теперь передаём "all" явно.
        const targetFilter =
          filterOverride === undefined
            ? warehouseFilter
            : filterOverride === null
              ? "all"
              : filterOverride;
        const effectiveId = targetFilter !== "all" ? targetFilter : undefined;
        // forceRefresh=true → бэк идёт в Ozon за свежими деталями каждого
        //   заказа (кнопка «🔄 Обновить» — пользователь явно хочет актуальное).
        // forceRefresh=false → детали из memory/disk-кэша (TTL 10 мин),
        //   Ozon не дёргается → страница грузится за ~1–2 сек.
        const data = await adminApi.getAwaitingOrders(effectiveId, {
          forceRefresh,
          forceListRefresh,
        });

        // Stale check: пока запрос летел, пользователь мог переключить
        // фильтр ещё раз — тогда в стейт нужно положить ответ СВЕЖЕГО
        // запроса, а этот — проигнорировать.
        if (myRequestId !== loadOrdersRequestIdRef.current) {
          return;
        }

        setOrders(data);
      } catch (err: any) {
        if (myRequestId !== loadOrdersRequestIdRef.current) {
          return; // stale error — не показываем
        }
        toast.error(err.message || "Не удалось загрузить заказы");
      } finally {
        // loading=false только если мы всё ещё актуальный запрос.
        // Иначе (stale) — loading управляет более свежий.
        if (myRequestId === loadOrdersRequestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [warehouseFilter],
  );

  // Список складов для фильтра
  const loadWarehouses = async () => {
    try {
      const data = await adminApi.getWarehouses();
      setWarehouses(data);
    } catch {
      // Некритично: фильтр просто останется пустым
    }
  };

  // Смена фильтра по складу — перезагружаем очередь с новым складом
  const handleWarehouseFilterChange = (value: string | null) => {
    const next = value ?? "all";
    setWarehouseFilter(next);
    // Явно передаём "all" (не undefined) — loadOrders не будет читать
    // warehouseFilter из stale closure (setState ещё не применился).
    loadOrders(next);
  };

  // Фильтр «скрыть blacklisted»
  const hiddenByBlacklistCount = hideBlacklisted
    ? orders.filter((o) => o.clientBlacklisted).length
    : 0;
  const visibleOrders = hideBlacklisted
    ? orders.filter((o) => !o.clientBlacklisted)
    : orders;

  // ВАЖНО: selectedEmployee/listMode объявлены ВЫШЕ, чем assignableOrders,
  // который их использует. useState в JS — обычные const, TDZ ловит порядок.
  const [selectedEmployee, setSelectedEmployee] = useState<{
    [key: string]: string | null;
  }>({});
  // Какой список сотрудников показывать: приоритетные по складу или все
  const [listMode, setListMode] = useState<{ [key: string]: ListMode }>({});

  const assignableOrders = visibleOrders.filter(
    (o) => selectedEmployee[o.posting_number] && !assigning[o.posting_number],
  );
  const assignableCount = assignableOrders.length;

  const loadEmployees = async () => {
    try {
      const users = await adminApi.getUsers({
        includeAll: true,
        includeFired: false,
        // Запрашиваем склады (приоритеты) и число активных заказов
        withWarehouses: true,
      });
      const emp: EmployeeOption[] = users
        .filter((u) => u.role !== "user" && u.taking_orders)
        .map((u) => ({
          id: u.id,
          name: u.name,
          capacity: u.capacity,
          active_count: u.active_count ?? 0,
          warehouses: (u.warehouses || []).map((w) => String(w.warehouse_id)),
          issuedOfferIds: u.issued_offer_ids || [],
          materials: (u as any).materials || {},
          isGod: u.role === "god",
        }));
      setEmployees(emp);
    } catch (err: any) {
      toast.error("Не удалось загрузить сотрудников");
    }
  };

  // Список сотрудников, доступный текущему зрителю: Создатель (роль 'god')
  // показывается в списке только самому себе — для остальных он скрыт,
  // чтобы не мешал при обычной выдаче заказов (у Создателя есть свои тестовые
  // заказы, которые он сам себе и назначает)
  const visibleEmployees = employees.filter(
    (e) => viewer?.role === "god" || !e.isGod,
  );

  // Переключение списка сотрудников для заказа. Если выбранный сотрудник
  // не входит в новый список — сбрасываем выбор (как «🔙 Назад» в боте)
  const changeListMode = (order: AwaitingOrder, mode: ListMode) => {
    setListMode((prev) => ({ ...prev, [order.posting_number]: mode }));
    const current = selectedEmployee[order.posting_number];
    if (!current) return;
    const targetList =
      mode === "priority"
        ? filterPriorityEmployees(visibleEmployees, order)
        : visibleEmployees;
    if (!targetList.some((e) => String(e.id) === String(current))) {
      setSelectedEmployee((prev) => ({
        ...prev,
        [order.posting_number]: null,
      }));
    }
  };

  useEffect(() => {
    loadOrders();
    loadEmployees();
    loadWarehouses();

    (async () => {
      try {
        // 1. Идёт batch в магазине (мой или другого админа) — открываем модалку
        const { batch } = await adminApi.getActiveBulkAssign();
        if (batch) {
          localStorage.setItem(STORAGE_KEY, batch.id);
          setBulkBatchId(batch.id);
          return;
        }
        // 2. Нет running. Может, localStorage помнит недавно завершённый batch
        //    (пользователь не нажал «Закрыть» до перезагрузки страницы).
        const staleId = localStorage.getItem(STORAGE_KEY);
        if (staleId) {
          try {
            await adminApi.getBulkAssignStatus(staleId);
            // Нашли (статус done) — показываем результаты
            setBulkBatchId(staleId);
          } catch (err: any) {
            localStorage.removeItem(STORAGE_KEY);
            if (err?.response?.status === 404) {
              toast.error(
                "Процесс назначения был прерван (возможно, рестарт сервера). " +
                  "Назначенные заказы уже в работе.",
              );
            }
          }
        }
      } catch {
        // /active может временно упасть — не критично
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const off = onNotificationNew((n) => {
      if (
        [
          "new_orders_available",
          "order_finished",
          "order_cancelled",
          "order_unassigned",
        ].includes(n.type)
      ) {
        loadOrders(); // кэш
      }
    });
    const offConnect = onSocketConnect(() => loadOrders());
    const onVis = () => {
      if (!document.hidden) loadOrders();
    };
    document.addEventListener("visibilitychange", onVis);

    return () => {
      off();
      offConnect();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loadOrders]);

  const handleAssign = async (orderId: string, employeeId: string) => {
    if (!employeeId) {
      toast.error("Выберите сотрудника");
      return;
    }
    setAssigning((prev) => ({ ...prev, [orderId]: true }));
    try {
      await adminApi.assignOrder(orderId, parseInt(employeeId));
      toast.success(`Заказ ${orderId} назначен`);

      // === ОПТИМИСТИЧНОЕ ОБНОВЛЕНИЕ UI ===
      // Убираем заказ из списка + чистим его выбор сотрудника/режима списка.
      // Бэк уже записал assignment в БД, а getAwaitingOrders фильтрует по
      // status='assigned' → фоновый loadOrders НЕ вернёт заказ обратно.
      //
      // assignableCount (для bulk-кнопки) пересчитается автоматически:
      //   assignableOrders = visibleOrders.filter(o =>
      //     selectedEmployee[o.posting_number] && !assigning[o.posting_number]
      //   )
      // — заказа больше нет в visibleOrders → счётчик уменьшился мгновенно.
      setOrders((prev) => prev.filter((o) => o.posting_number !== orderId));

      setSelectedEmployee((prev) => {
        if (!(orderId in prev)) return prev;
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
      setListMode((prev) => {
        if (!(orderId in prev)) return prev;
        const next = { ...prev };
        delete next[orderId];
        return next;
      });

      // Фоновое обновление — подтянет свежие статусы/детали для ОСТАЛЬНЫХ
      // заказов (не блокирует UI, счётчик и список уже корректны).
      // forceRefresh=false → кэш. Для остальных заказов детали не менялись.
      void loadOrders();
    } catch (err: any) {
      toast.error(err.message || "Ошибка назначения");
    } finally {
      setAssigning((prev) => ({ ...prev, [orderId]: false }));
    }
  };

  const handleBulkAssign = async () => {
    if (bulkStarting) return;
    const items = assignableOrders.map((o) => ({
      orderId: o.posting_number,
      userId: parseInt(selectedEmployee[o.posting_number]!, 10),
      userName:
        visibleEmployees.find(
          (e) => String(e.id) === selectedEmployee[o.posting_number],
        )?.name || undefined,
    }));
    if (!items.length) return;

    setBulkStarting(true);
    try {
      const { batch } = await adminApi.startBulkAssign(items);
      localStorage.setItem(STORAGE_KEY, batch.id);
      setBulkBatchId(batch.id);
    } catch (err: any) {
      // 409: у этого админа уже идёт batch — открываем существующий
      if (err?.response?.status === 409 && err.response.data?.batchId) {
        const id = err.response.data.batchId as string;
        localStorage.setItem(STORAGE_KEY, id);
        setBulkBatchId(id);
        toast.info(
          "В магазине уже идёт процесс назначения заказов — открываем его",
        );
      } else {
        toast.error(
          err?.response?.data?.error ||
            err?.message ||
            "Не удалось запустить массовое назначение",
        );
      }
    } finally {
      setBulkStarting(false);
    }
  };

  const handleBulkModalClose = () => {
    localStorage.removeItem(STORAGE_KEY);
    setBulkBatchId(null);
  };

  const handleBulkCompleted = () => {
    // После bulk-assign много заказов назначено разом — список мог
    // измениться (новые заказы, назначенные исчезли). Детали оставшихся
    // не менялись → берём из кэша (forceRefresh=false).
    // forceListRefresh=true → свежий список из Ozon.
    loadOrders(undefined, false, true);
  };

  return (
    <div
      className={`space-y-6 ${assignableCount > 0 && !bulkBatchId ? "pb-24" : ""}`}
    >
      <div className="flex flex-col items-center justify-center gap-3 text-center xl:flex-row xl:justify-between">
        <h1 className="text-2xl font-bold text-center">
          ⏳ Очередь заказов (awaiting_packaging)
          <span className="block text-muted-foreground mt-1">
            Число заказов в очереди:{" "}
            <span className="text-blue-600">{orders.length}</span>
          </span>
        </h1>
        <div className="flex flex-col items-center gap-2 xl:flex-row xl:items-end">
          {/* Фильтр по складу (аналог /orders [warehouse_id]) */}
          <div className="flex flex-col items-center xl:items-start">
            <Label className="mb-[8px]">Склад</Label>
            <Select
              value={warehouseFilter}
              onValueChange={handleWarehouseFilterChange}
            >
              <SelectTrigger className="w-full sm:w-64">
                <SelectValue placeholder="Все склады">
                  {(val) =>
                    !val || val === "all"
                      ? "🌐 Все склады"
                      : warehouses.find(
                          (w) => String(w.warehouse_id) === String(val),
                        )?.name || String(val)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">🌐 Все склады</SelectItem>
                {warehouses.map((wh) => (
                  <SelectItem
                    key={wh.warehouse_id}
                    value={String(wh.warehouse_id)}
                  >
                    {wh.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* 🚫 Скрыть blacklist — default ON */}
          <div className="flex flex-col items-center gap-1.5 sm:flex-row md:h-8 md:rounded-md md:border md:border-input md:bg-background md:px-2.5">
            <Switch
              id="hide-blacklisted"
              checked={hideBlacklisted}
              onCheckedChange={setHideBlacklisted}
            />
            <Label
              htmlFor="hide-blacklisted"
              className="cursor-pointer select-none whitespace-nowrap text-sm leading-none"
              title="Скрыть заказы клиентов из чёрного списка"
            >
              🚫 Скрыть blacklist
              {hiddenByBlacklistCount > 0 && (
                <span className="ml-1 text-destructive">
                  ({hiddenByBlacklistCount})
                </span>
              )}
            </Label>
          </div>

          <Button
            onClick={() => loadOrders(undefined, true)}
            disabled={loading}
            title="Загрузить свежий список и детали из Ozon (без кэша)"
          >
            🔄 Обновить
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-10 text-muted-foreground">
          Загрузка заказов...
        </div>
      ) : visibleOrders.length === 0 ? (
        <div className="text-center py-10 text-muted-foreground">
          {orders.length > 0 && hiddenByBlacklistCount > 0
            ? `Все заказы (${orders.length}) от клиентов из чёрного списка — выключите фильтр, чтобы увидеть`
            : "Нет заказов в очереди"}
        </div>
      ) : (
        <div className="grid gap-4">
          {visibleOrders.map((order) => {
            const warehouseId = getOrderWarehouseId(order);
            const priorityEmployees = filterPriorityEmployees(
              visibleEmployees,
              order,
            );
            // По умолчанию показываем приоритетных по складу (как в боте),
            // если склад заказа известен
            const mode: ListMode =
              listMode[order.posting_number] ??
              (warehouseId ? "priority" : "all");
            const list =
              mode === "priority" ? priorityEmployees : visibleEmployees;
            return (
              <Card key={order.posting_number}>
                <CardHeader>
                  <CardTitle className="flex text-center justify-center lg:text-start lg:justify-start">
                    Заказ{" "}
                    <span className="font-bold">
                      <code>{order.posting_number}</code>
                    </span>
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {/* 🚫 Клиент из blacklist — крупный красный баннер */}
                  {order.clientBlacklisted && (
                    <div className="rounded-md border-2 border-red-500 bg-red-50 dark:bg-red-950/30 p-3 text-center">
                      <div className="text-lg font-bold text-red-700 dark:text-red-300 uppercase tracking-wide">
                        🚫 Клиент в чёрном списке
                      </div>
                      <div className="text-sm text-red-600 dark:text-red-400 mt-1">
                        <code className="font-mono font-semibold">
                          {order.clientId}
                        </code>
                        {order.clientBlacklistReason && (
                          <span> — {order.clientBlacklistReason}</span>
                        )}
                      </div>
                      <div className="text-xs text-red-600/80 dark:text-red-400/80 mt-1">
                        Заказ, скорее всего, будет отменён. Назначайте
                        осознанно.
                      </div>
                    </div>
                  )}
                  <div>
                    <div className="font-semibold mb-1 text-center lg:text-start">
                      Склад:
                    </div>
                    <div className="text-center lg:text-start">
                      {order.analytics_data?.warehouse || "не указан"}
                      {warehouseId && (
                        <span className="text-sm text-muted-foreground">
                          {" "}
                          (ID:{" "}
                          <span className="font-bold">
                            <code>{warehouseId}</code>
                          </span>
                          )
                        </span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="font-semibold text-l text-center lg:text-start">
                      Состав:
                    </div>
                    <ul className="text-sm space-y-5">
                      {order.products?.map((p, idx) => {
                        // Совпадения именно по ЭТОМУ товару
                        const productMatches = (
                          order.storedMatches || []
                        ).filter(
                          (m) =>
                            (m.offer_id &&
                              p.offer_id &&
                              m.offer_id === p.offer_id) ||
                            (m.sku && p.sku && m.sku === p.sku),
                        );

                        return (
                          <li key={idx}>
                            <div className="mb-1 text-center lg:text-start">
                              <span className="font-bold">{idx + 1}. </span>
                              {p.name} — {p.quantity} шт.
                              {p.offer_id && (
                                <span className="text-l text-muted-foreground">
                                  <br />
                                  (offer_id:{" "}
                                  <span className="font-bold">
                                    <code>{p.offer_id}</code>
                                  </span>
                                  )
                                </span>
                              )}
                            </div>

                            {/* 🎁 Бейдж «есть готовый возврат у сотрудника» — именно к этому товару */}
                            {productMatches.length > 0 && (
                              <div className="text-center lg:text-start my-2 rounded-md border border-emerald-200 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-900 p-2">
                                <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-300 mb-1">
                                  🎁 Готовый товар в хранилище:
                                </div>
                                <div className="flex justify-center lg:justify-start flex-wrap gap-1">
                                  {productMatches.map((m, i) => (
                                    <Badge
                                      key={`${m.user_id}-${m.box_number}-${i}`}
                                      className={cn(
                                        "h-auto max-w-full whitespace-normal break-words [overflow-wrap:anywhere]",
                                        "py-1 px-2 text-center text-xs font-semibold",
                                        "bg-blue-600 hover:bg-blue-700 text-white",
                                        "border border-blue-700/30",
                                        "shadow-sm shadow-blue-600/20",
                                        "transition-colors",
                                      )}
                                    >
                                      {m.user_name} — ящик «{m.box_number}» (
                                      {m.quantity} шт.)
                                    </Badge>
                                  ))}
                                </div>
                              </div>
                            )}

                            <ProductStatsBlock stats={p.stats} />
                            {p.images && p.images.length > 0 && (
                              <ProductImages
                                productName={p.name}
                                images={p.images}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    <OrderTotalAmount products={order.products || []} />
                  </div>
                  <div className="flex items-center gap-4">
                    <div className="flex-1 space-y-2">
                      {/* Выбор списка: приоритетные по складу / все (как в боте) */}
                      <div className="flex flex-wrap items-center gap-2 justify-center lg:justify-start">
                        <span className="text-sm font-medium text-muted-foreground">
                          Список:
                        </span>
                        <div className="flex flex-wrap justify-center items-center gap-2 lg:justify-start">
                          {" "}
                          <Button
                            size="sm"
                            variant={
                              mode === "priority" ? "default" : "outline"
                            }
                            onClick={() => changeListMode(order, "priority")}
                            disabled={!warehouseId}
                            title={
                              warehouseId
                                ? "Сотрудники с приоритетом по складу заказа"
                                : "Склад заказа не указан"
                            }
                          >
                            <span className="inline-block align-middle -translate-y-[2px]">
                              👑
                            </span>{" "}
                            По складу ({priorityEmployees.length})
                          </Button>
                          <Button
                            size="sm"
                            variant={mode === "all" ? "default" : "outline"}
                            onClick={() => changeListMode(order, "all")}
                          >
                            <span className="inline-block align-middle -translate-y-[2px]">
                              👥
                            </span>{" "}
                            Все ({visibleEmployees.length})
                          </Button>
                          <span className="text-xs text-muted-foreground block">
                            <div className="flex flex-col lg:flex-row text-center sm:text-start">
                              <div>
                                🗃️ — выданные 3D-модели (🟢 все · 🟡 часть · 🔴
                                нет)
                              </div>

                              {/* Точка покажется на lg и скроется на экранах поменьше */}
                              <span className="hidden lg:inline mx-1">·</span>

                              <div>
                                🎨 — материалы (⬛ не заполнены · 🟩 все · 🟨
                                часть · 🟥 нет)
                              </div>
                            </div>
                          </span>
                        </div>
                      </div>
                      <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-5">
                        {/* Select + кнопка очистки — рядом */}
                        <div className="flex flex-1 items-center gap-2 min-w-0">
                          <Select
                            value={selectedEmployee[order.posting_number] || ""}
                            onValueChange={(val) =>
                              setSelectedEmployee((prev) => ({
                                ...prev,
                                [order.posting_number]: val,
                              }))
                            }
                          >
                            <SelectTrigger className="w-full h-auto! min-h-10 text-base max-lg:py-1.5 max-lg:text-sm [&>span]:flex-1 [&>span]:min-w-0">
                              <SelectValue
                                className="text-base text-center justify-center font-medium"
                                placeholder="Выберите сотрудника"
                              >
                                {(val) => {
                                  if (!val) return "Выберите сотрудника";
                                  const emp = visibleEmployees.find(
                                    (e) => String(e.id) === String(val),
                                  );
                                  return emp
                                    ? renderEmployeeLabel(emp, order)
                                    : String(val);
                                }}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent
                              align="start"
                              alignItemWithTrigger={false}
                              sideOffset={4}
                              className="
          w-(--anchor-width) min-w-0 max-w-[calc(100vw-2rem)]
          [mask-image:linear-gradient(to_bottom,transparent,black_8px,black_calc(100%_-_8px),transparent)]
        "
                            >
                              {list.length === 0 ? (
                                <div className="px-2 py-3 text-sm text-muted-foreground">
                                  {mode === "priority"
                                    ? warehouseId
                                      ? "Нет сотрудников с приоритетом на этом складе — переключитесь на «Все»"
                                      : "Склад заказа не указан — выберите список «Все»"
                                    : "Нет доступных сотрудников"}
                                </div>
                              ) : (
                                list.map((emp) => (
                                  <SelectItem
                                    key={emp.id}
                                    value={String(emp.id)}
                                  >
                                    {renderEmployeeLabel(emp, order)}
                                  </SelectItem>
                                ))
                              )}
                            </SelectContent>
                          </Select>

                          {/* Кнопка очистки — появляется только когда сотрудник выбран */}
                          {selectedEmployee[order.posting_number] && (
                            <Button
                              variant="outline"
                              size="icon"
                              className="shrink-0 h-10 w-10"
                              onClick={() => {
                                setSelectedEmployee((prev) => {
                                  const next = { ...prev };
                                  delete next[order.posting_number];
                                  return next;
                                });
                              }}
                              title="Очистить выбор"
                              aria-label="Очистить выбор сотрудника"
                            >
                              ✕
                            </Button>
                          )}
                        </div>

                        <Button
                          size="lg"
                          className="h-10 px-5 text-base w-full sm:w-auto"
                          onClick={() =>
                            handleAssign(
                              order.posting_number,
                              selectedEmployee[order.posting_number] || "",
                            )
                          }
                          disabled={
                            assigning[order.posting_number] ||
                            !selectedEmployee[order.posting_number]
                          }
                        >
                          {assigning[order.posting_number]
                            ? "Назначение..."
                            : "Назначить"}
                        </Button>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Плавающая кнопка массового назначения (pill-стиль, по центру main-области) */}
      {assignableCount > 0 && !bulkBatchId && (
        <div
          className="fixed bottom-6 left-14 md:left-64 right-0 z-40 flex justify-center pointer-events-none px-4"
          aria-live="polite"
        >
          <Button
            size="lg"
            onClick={handleBulkAssign}
            disabled={bulkStarting}
            className={cn(
              "pointer-events-auto rounded-full h-12 sm:h-14 px-5 sm:px-7",
              "text-sm sm:text-base font-semibold",
              "bg-blue-600 hover:bg-blue-700 text-white",
              "border border-blue-700/30",
              "shadow-2xl shadow-blue-600/30 hover:shadow-blue-600/50",
              "transition-all active:scale-[0.98]",
            )}
          >
            {bulkStarting ? (
              <>
                <span className="animate-pulse mr-1">⏳</span>
                <span className="hidden sm:inline">Запуск...</span>
              </>
            ) : (
              <>
                <span className="sm:hidden">
                  🚀 Назначить ({assignableCount})
                </span>
                <span className="hidden sm:inline">
                  🚀 Назначить выбранных ({assignableCount})
                </span>
              </>
            )}
          </Button>
        </div>
      )}

      {/* Модалка прогресса */}
      <BulkAssignProgressModal
        batchId={bulkBatchId}
        onClose={handleBulkModalClose}
        onCompleted={handleBulkCompleted}
      />
    </div>
  );
};
