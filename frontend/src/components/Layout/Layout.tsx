import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useSelector, useDispatch } from "react-redux";
import { RootState } from "../../store";
import { logout } from "../../store/authSlice";
import {
  getMyStoresUrl,
  getRootOrigin,
  buildCrossOriginUrl,
} from "../../lib/urls";
import { AppDispatch } from "../../store";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Toaster, toast } from "sonner";
import { notificationsApi } from "../../api/notifications";
import { getStoredTheme, toggleTheme, Theme } from "../../lib/theme";
import { getStoredToastPosition } from "../../lib/toastPosition";
import { setToastPosition as setToastPositionAction } from "../../store/preferencesSlice";
import {
  disconnectSocket,
  onNotificationNew,
  onNotificationsChanged,
  onSocketConnect,
  onChatMessageNew,
  onChatRead,
} from "../../lib/socket";
import {
  disablePush,
  usePushSubscription,
} from "../../hooks/usePushSubscription";
import { useTabBadge } from "../../hooks/useTabBadge";
import {
  playNotificationSound,
  showSystemNotification,
  vibrate,
} from "../../lib/notify";
import { chatApi } from "../../api/chat";
import { ChatWidget } from "../Chat/ChatWidget";

export const Layout = () => {
  const user = useSelector((state: RootState) => state.auth.user);
  const toastPosition = useSelector(
    (s: RootState) => s.preferences.toastPosition,
  );
  const dispatch = useDispatch<AppDispatch>();

  // Глобальный контекст — корневой домен без магазина (store_id null или
  // undefined, если у пользователя старая сессия без поля).
  const isGlobalContext = !user?.store_id;

  // Непрочитанные личные оповещения для бейджа в сайдбаре
  const [unreadCount, setUnreadCount] = useState(0);

  // Непрочитанные сообщения поддержки для бейджа в сайдбаре
  const [chatUnread, setChatUnread] = useState(0);

  // Тема: значение уже применено к <html> (inline-скрипт в index.html)
  const [theme, setTheme] = useState<Theme>(() => getStoredTheme() ?? "light");

  // Ссылка на скроллируемый nav — для fade-подсказок сверху/снизу
  const navRef = useRef<HTMLElement>(null);
  const topFadeRef = useRef<HTMLDivElement>(null);
  const bottomFadeRef = useRef<HTMLDivElement>(null);

  const handleToggleTheme = () => {
    setTheme(toggleTheme(theme));
  };

  // Общие классы пунктов сайдбара: активная вкладка подсвечивается,
  // чтобы было видно, где находишься (end — точное совпадение пути,
  // нужно для /admin, иначе он «активен» на всех разделах админки).
  const navClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center justify-center md:justify-start px-2 md:px-3 py-2 rounded-md transition-colors ${
      isActive ? "bg-primary/10 font-medium text-primary" : "hover:bg-accent"
    }`;

  // Web Push: подписка этого устройства на оповещения (офлайн-доставка).
  // Попап разрешения здесь НЕ показывается — включение вынесено в «Профиль»,
  // иначе пользователи отклоняют запрос на старте и теряют возможность
  // включить уведомления навсегда.
  usePushSubscription();

  useTabBadge(unreadCount);

  // Непрочитанные личные оповещения для бейджа в сайдбаре. Вынесено в
  // useCallback: перезагружается по сокету и при переподключении (офлайн -> онлайн).
  const loadUnread = useCallback(async () => {
    try {
      const data = await notificationsApi.unreadCount("mine");
      setUnreadCount(data.count);
    } catch {
      // счётчик некритичен
    }
  }, []);

  const loadChatUnread = useCallback(async () => {
    try {
      const data = await chatApi.unreadCount();
      setChatUnread(data.total);
    } catch {
      // счётчик некритичен
    }
  }, []);

  // Разблокировка звука и системных уведомлений вынесена в main.tsx
  // (initNotificationSoundUnlock) — она должна работать ещё на странице логина,
  // до монтирования Layout, иначе первый жест пользователя не засчитывается.
  useEffect(() => {
    loadUnread();

    // Живое обновление бейджа: новое оповещение или изменение (прочитано/удалено)
    const offNew = onNotificationNew((n) => {
      // Live-тост о новом оповещении ГЛОБАЛЬНО (на любой странице,
      // не только во вкладке «Оповещения»). События журнала персонала
      // сервер шлёт только модераторам, но дополнительно проверяем роль.
      const isStaff = ["moderator", "admin", "god"].includes(user?.role || "");
      if (n.audience === "staff" && !isStaff) return;
      toast(n.title, { description: n.message || undefined });

      // Звук и вибрация: событие дошло по сокету, но вкладка может быть в фоне
      // (сценарий 1) — пользователь всё равно должен «услышать» оповещение.
      // В фоне дополнительно показываем системное уведомление: его видно вне
      // браузера, и оно даёт системный звук (то же, что и Web Push).
      playNotificationSound();
      vibrate();
      if (document.hidden) {
        void showSystemNotification(n.title, n.message || "", {
          url: "/notifications",
          tag: n.id != null ? `notification-${n.id}` : `notification-${n.type}`,
          type: n.type,
        });
      }

      loadUnread();
    });
    const offChanged = onNotificationsChanged(loadUnread);
    // Сценарий 2: пользователь вернулся после офлайна — сокет переподключился
    // (или это первый коннект). Подтягиваем непрочитанные, накопившиеся, пока
    // приложение было закрыто: их мог доставить Web Push в системный центр.
    const offConnect = onSocketConnect(loadUnread);

    return () => {
      offNew();
      offChanged();
      offConnect();
    };
  }, [user?.role, loadUnread]);

  useEffect(() => {
    loadChatUnread();
    const offChat = onChatMessageNew((d) => {
      console.log("[Layout] chat_message_new", d);
      loadChatUnread();
    });
    const offRead = onChatRead(() => loadChatUnread());
    const offConnectChat = onSocketConnect(loadChatUnread);
    return () => {
      offChat();
      offRead();
      offConnectChat();
    };
  }, [loadChatUnread]);

  // Push, доставленный пока приложение открыто (вкладка в фоне): sw.js шлёт
  // postMessage — проигрываем свой звук/вибрацию и обновляем бейдж.
  // (Сам Service Worker звук воспроизводить не может: у него нет DOM.)
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string } | undefined;
      if (data?.type !== "push-received") return;
      playNotificationSound();
      vibrate();
      loadUnread();
    };

    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [loadUnread]);

  // Синхронизация позиции toast между вкладками и поддоменами.
  // Cookie общая на .na3d.ru — при возврате на вкладку (focus) и при
  // появлении из фона (visibilitychange) подтягиваем актуальное значение
  // и обновляем Redux → Toaster и Picker перерисуются.
  useEffect(() => {
    const sync = () => {
      const fresh = getStoredToastPosition();
      dispatch(setToastPositionAction(fresh));
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    // storage-event работает только внутри одного origin (другие вкладки
    // того же поддомена) — тоже полезно, дёшево.
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("storage", sync);
    };
  }, [dispatch]);

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden) loadUnread();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [loadUnread]);

  // Fade-подсказка о скролле: высота растёт/уменьшается в зависимости от
  // позиции. В самом верху topFade = 0, bottomFade = MAX (сильно намекает
  // «ниже есть ещё»), в самом низу наоборот. Сумма высот всегда ≤ max,
  // так что два слоя никогда не перекрывают друг друга и не «съедают»
  // всё пространство при малом overflow.
  // Пишем напрямую в style.height (не через state), чтобы не ре-рендерить
  // Layout с <Outlet /> на каждом кадре скролла. rAF схлопывает серии
  // scroll-событий в один апдейт за кадр.
  useLayoutEffect(() => {
    const el = navRef.current;
    if (!el) return;

    const MAX_FADE = 72; // подберите под высоту одного пункта меню

    let raf = 0;
    const apply = () => {
      raf = 0;
      const top = el.scrollTop;
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      const topH = Math.min(top, MAX_FADE);
      const botH = Math.min(max - top, MAX_FADE);

      if (topFadeRef.current) topFadeRef.current.style.height = `${topH}px`;
      if (bottomFadeRef.current)
        bottomFadeRef.current.style.height = `${botH}px`;
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(apply);
    };

    apply();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);

    return () => {
      el.removeEventListener("scroll", schedule);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
    // Пересчёт при смене роли/контекста — тогда меняется набор ссылок,
    // а значит и scrollHeight (сам nav при этом может не менять размер,
    // поэтому ResizeObserver один бы это не поймал).
  }, [user?.role, isGlobalContext]);

  const handleLogout = async () => {
    await disablePush();
    disconnectSocket();
    await dispatch(logout());
    // Hard-redirect на login КОРНЕВОГО домена. localStorage привязан к origin:
    // при выходе с магазинного поддомена токены на корне остаются, поэтому
    // флаг logout=1 — Login.tsx очистит их при монтировании.
    window.location.href = `${getRootOrigin()}/login?logout=1`;
  };

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* Sidebar: на мобилке — узкая колонка со значками, с md — полный сайдбар */}
      <aside className="w-14 md:w-64 shrink-0 border-r bg-card p-2 md:p-4 flex flex-col h-full min-h-0">
        {/* Header — фиксирован, не скроллится */}
        <div className="shrink-0 mb-6 flex flex-col items-center md:items-stretch text-center">
          {/* На мобилке логотип = значок; подсказка показывает, где мы */}
          <span
            className="md:hidden size-9 grid place-items-center rounded-lg bg-primary/10 text-lg"
            title={
              isGlobalContext
                ? user?.root_name || "Global"
                : user?.store_name || "Магазин"
            }
          >
            {user?.role === "god"
              ? "👻"
              : user?.role === "moderator"
                ? "🕵️"
                : user?.role === "admin"
                  ? "🧑‍💻"
                  : user?.role === "employee"
                    ? "👷"
                    : "👤"}
          </span>

          {/* Бренд — мелким eyebrow */}
          <p className="hidden md:block text-[10px] uppercase tracking-wider text-muted-foreground mb-2">
            Ozon Manager
          </p>

          {/* Имя контекста: ROOT_NAME (глобальный домен) или STORE_NAME
              (поддомен магазина). Fallback — технический. */}
          <h1 className="hidden md:block text-xl font-bold leading-tight mb-2">
            {isGlobalContext
              ? user?.root_name || "Global"
              : user?.store_name || "Магазин"}
          </h1>

          <p className="hidden md:block text-sm text-muted-foreground mb-[5px]">
            {user?.display_name}
          </p>
          <p className="hidden md:block text-xs text-muted-foreground">
            Роль:{" "}
            <span
              className={`font-bold ${user?.role === "god" ? "text-halloween-text" : user?.role === "admin" || user?.role === "moderator" ? "text-blue-600" : ""}`}
            >
              {user?.role}
            </span>
          </p>
        </div>

        {/* Nav — скроллится. min-h-0 — ключ к тому, чтобы flex-элемент
            реально дал себя сжать и выпустил overflow в scroll; без него
            overflow-y-auto не сработает (min-height: auto у flex-item).
            Скрытый скроллбар — как в чате (единый стиль). */}
        <div className="relative flex-1 min-h-0">
          <nav
            ref={navRef}
            className="h-full overflow-y-auto space-y-1 pb-2
               [scrollbar-width:none] [-ms-overflow-style:none]
               [&::-webkit-scrollbar]:hidden"
          >
            {/* «Мои магазины» — отдельная вкладка.
              • В глобальном контексте: NavLink на /stores (та же вкладка).
              • В магазинном: cross-origin ссылка на корень (/stores) с
                токеном в URL-хэше. */}
            {isGlobalContext ? (
              <NavLink to="/stores" className={navClass}>
                <span aria-hidden="true" className="inline-block align-middle">
                  🏬
                </span>
                <span className="hidden md:inline md:ml-2">Магазины</span>
              </NavLink>
            ) : (
              <a
                href={buildCrossOriginUrl(getMyStoresUrl())}
                className="flex items-center justify-center md:justify-start px-2 md:px-3 py-2 rounded-md transition-colors hover:bg-accent"
              >
                <span aria-hidden="true" className="inline-block align-middle">
                  🏬
                </span>
                <span className="hidden md:inline md:ml-2">Магазины</span>
              </a>
            )}
            {/* «Профиль» — всегда. В глобальном контексте: GlobalProfile
              (личные данные + настройки). В магазинном: StoreProfile. */}
            <NavLink to="/profile" className={navClass}>
              <span
                aria-hidden="true"
                className="inline-block align-middle -translate-y-[3px]"
              >
                🪪
              </span>
              <span className="hidden md:inline md:ml-2">Профиль</span>
            </NavLink>

            {/* «Настройки» - одинаково на любом домене */}
            {user?.role !== "guest" && (
              <NavLink to="/settings" className={navClass}>
                <span aria-hidden="true">⚙️</span>
                <span className="hidden md:inline md:ml-2">Настройки</span>
              </NavLink>
            )}

            {/* «Материалы» — личный набор сотрудника (какие цвета каких материалов
    у него есть). Глобальная настройка: данные общие для всех магазинов,
    поэтому ссылка только в глобальном контексте (root-домен).
    На поддомене — скрыта (страница доступна только с root, см. MyMaterials). */}
            {isGlobalContext &&
              (user?.role === "god" || user?.has_store_access === true) && (
                <NavLink to="/my-materials" className={navClass}>
                  <span aria-hidden="true">🎨</span>
                  <span className="hidden md:inline md:ml-2">Материалы</span>
                </NavLink>
              )}
            {/* «Заказы» — только в магазинном контексте */}
            {!isGlobalContext &&
              ["employee", "moderator", "admin", "god"].includes(
                user?.role || "",
              ) && (
                <NavLink to="/orders" className={navClass}>
                  <span aria-hidden="true">📦</span>
                  <span className="hidden md:inline md:ml-2">Мои заказы</span>
                </NavLink>
              )}
            {/* Мой склад — только в магазинном контексте */}
            {!isGlobalContext &&
              ["employee", "moderator", "admin", "god"].includes(
                user?.role || "",
              ) && (
                <NavLink to="/my-storage" className={navClass}>
                  <span aria-hidden="true">🏠</span>
                  <span className="hidden md:inline md:ml-2">Мой склад</span>
                </NavLink>
              )}
            {/* «Оповещения» — всегда */}
            <NavLink
              to="/notifications"
              className={({ isActive }) =>
                `relative flex items-center justify-center md:justify-between px-2 md:px-3 py-2 rounded-md transition-colors ${
                  isActive
                    ? "bg-primary/10 font-medium text-primary"
                    : "hover:bg-accent"
                }`
              }
            >
              <span className="flex items-center">
                <span aria-hidden="true">🔔</span>
                <span className="hidden md:inline md:ml-2">Оповещения</span>
              </span>
              {unreadCount > 0 && (
                <Badge className="absolute top-0 right-0 h-4 min-w-4 px-1 text-[10px] leading-none md:static md:h-auto md:min-w-0 md:px-2 md:py-0.5 md:text-xs md:ml-2">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </Badge>
              )}
            </NavLink>
            {/* «Поддержка» — сквозная, доступна всем (user + staff) */}
            {user?.role !== "guest" && (
              <NavLink
                to="/support"
                className={({ isActive }) =>
                  `relative flex items-center justify-center md:justify-between px-2 md:px-3 py-2 rounded-md transition-colors ${
                    isActive
                      ? "bg-primary/10 font-medium text-primary"
                      : "hover:bg-accent"
                  }`
                }
              >
                <span className="flex items-center">
                  <span aria-hidden="true">💬</span>
                  <span className="hidden md:inline md:ml-2">Поддержка</span>
                </span>
                {chatUnread > 0 && (
                  <Badge className="absolute top-0 right-0 h-4 min-w-4 px-1 text-[10px] leading-none md:static md:h-auto md:min-w-0 md:px-2 md:py-0.5 md:text-xs md:ml-2">
                    {chatUnread > 99 ? "99+" : chatUnread}
                  </Badge>
                )}
              </NavLink>
            )}
            {/* Админка — только в магазинном контексте */}
            {!isGlobalContext &&
              ["moderator", "admin", "god"].includes(user?.role || "") && (
                <NavLink to="/admin" end className={navClass}>
                  <span aria-hidden="true">🛠️</span>
                  <span className="hidden md:inline md:ml-2">Админка</span>
                </NavLink>
              )}
            {!isGlobalContext &&
              ["moderator", "admin", "god"].includes(user?.role || "") && (
                <>
                  <NavLink to="/admin/users" className={navClass}>
                    <span
                      aria-hidden="true"
                      className="inline-block align-middle -translate-y-[2px]"
                    >
                      👥
                    </span>
                    <span className="hidden md:inline md:ml-2">
                      Пользователи
                    </span>
                  </NavLink>
                  <NavLink to="/admin/warehouses" className={navClass}>
                    <span aria-hidden="true">🏭</span>
                    <span className="hidden md:inline md:ml-2">Склады</span>
                  </NavLink>
                  <NavLink to="/admin/orders" className={navClass}>
                    <span aria-hidden="true">⏳</span>
                    <span className="hidden md:inline md:ml-2">
                      Очередь заказов
                    </span>
                  </NavLink>
                  <NavLink to="/admin/active-orders" className={navClass}>
                    <span aria-hidden="true">📋</span>
                    <span className="hidden md:inline md:ml-2">
                      Активные заказы
                    </span>
                  </NavLink>
                  <NavLink to="/admin/completed-orders" className={navClass}>
                    <span aria-hidden="true">📜</span>
                    <span className="hidden md:inline md:ml-2">
                      Завершённые заказы
                    </span>
                  </NavLink>
                  <NavLink to="/admin/returns" className={navClass}>
                    <span aria-hidden="true">🗳️</span>
                    <span className="hidden md:inline md:ml-2">
                      Кэш возвратов
                    </span>
                  </NavLink>
                  <NavLink to="/admin/stored-returns" className={navClass}>
                    <span aria-hidden="true">🎁</span>
                    <span className="hidden md:inline md:ml-2">Хранилище</span>
                  </NavLink>
                  <NavLink to="/admin/materials" className={navClass}>
                    <span aria-hidden="true">📁</span>
                    <span className="hidden md:inline md:ml-2">Материалы</span>
                  </NavLink>
                  {!user?.store?.features?.disableModels && (
                    <NavLink to="/admin/models" className={navClass}>
                      <span aria-hidden="true">🧊</span>
                      <span className="hidden md:inline md:ml-2">Модели</span>
                    </NavLink>
                  )}
                  <NavLink to="/admin/export" className={navClass}>
                    <span aria-hidden="true">📤</span>
                    <span className="hidden md:inline md:ml-2">
                      Экспорт данных
                    </span>
                  </NavLink>
                  <NavLink to="/admin/earnings" className={navClass}>
                    <span aria-hidden="true">🏦</span>
                    <span className="hidden md:inline md:ml-2">Заработок</span>
                  </NavLink>
                  <NavLink to="/admin/stats" className={navClass}>
                    <span aria-hidden="true">📊</span>
                    <span className="hidden md:inline md:ml-2">Статистика</span>
                  </NavLink>
                </>
              )}
          </nav>

          {/* Сверху: сплошной card на верхних 40%, дальше — в прозрачность цвета card */}
          <div
            ref={topFadeRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0
             bg-gradient-to-b from-card from-40% to-card/0"
          />

          {/* Снизу: симметрично — сплошной card на нижних 40% */}
          <div
            ref={bottomFadeRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0
             bg-gradient-to-t from-card from-40% to-card/0"
          />
        </div>

        {/* Footer — фиксирован снизу, не скроллится */}
        <div className="shrink-0 border-t pt-2 md:pt-4 space-y-2">
          <Button
            variant="outline"
            className="w-full"
            onClick={handleToggleTheme}
            title="Переключить тему"
          >
            {theme === "dark" ? "☀️" : "🌙"}
            <span className="hidden md:inline">
              {theme === "dark" ? "Светлая тема" : "Тёмная тема"}
            </span>
          </Button>
          <Button
            variant="destructive"
            className="w-full"
            onClick={handleLogout}
            title="Выйти"
          >
            ➜]
            <span className="hidden md:inline">Выйти</span>
          </Button>
        </div>
      </aside>

      {/* Main content – здесь рендерятся вложенные маршруты */}
      <main className="flex-1 min-w-0 overflow-auto p-3 md:p-6">
        <Outlet />
      </main>

      {/* Floating-виджет поддержки: FAB в правом нижнем углу (только user) */}
      <ChatWidget />

      {/* Toaster для уведомлений (стиль подстраивается под тему) */}
      <Toaster
        position={toastPosition}
        theme={theme}
        closeButton // ручной крестик — на случай, если toast перекрывает кнопку
        richColors // чуть более контрастные цвета success/error (опционально)
      />
    </div>
  );
};
