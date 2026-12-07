import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { RootState, AppDispatch } from "../../store";
import { updateUser } from "../../store/authSlice";
import { userApi } from "../../api/user";
import { returnsStorageApi } from "../../api/returns";
import { usePushSubscription } from "../../hooks/usePushSubscription";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { ToastPositionPicker } from "../../components/ToastPositionPicker";
import { toast } from "sonner";

export const GlobalSettings = () => {
  const user = useSelector((s: RootState) => s.auth.user);
  const dispatch = useDispatch<AppDispatch>();

  const [takingOrders, setTakingOrders] = useState(
    Boolean(user?.taking_orders),
  );
  const [loadingToggle, setLoadingToggle] = useState(false);
  const [returnsEnabled, setReturnsEnabled] = useState<boolean | null>(null);
  const [loadingReturnsToggle, setLoadingReturnsToggle] = useState(false);

  const {
    status: pushStatus,
    globallyDisabled,
    deviceCount,
    serverEnabled,
    enable: enablePush,
    disable: disablePush,
  } = usePushSubscription();

  useEffect(() => {
    setTakingOrders(Boolean(user?.taking_orders));
  }, [user?.taking_orders]);

  useEffect(() => {
    if (!user?.has_store_access) return;
    returnsStorageApi
      .getSettings()
      .then((s) => setReturnsEnabled(s.enabled))
      .catch(() => setReturnsEnabled(false));
  }, [user?.has_store_access]);

  const handleToggleOrders = async () => {
    if (loadingToggle) return;
    setLoadingToggle(true);
    try {
      const result = await userApi.toggleTakingOrders();
      const next = Boolean(result.taking_orders);
      setTakingOrders(next);
      if (user) dispatch(updateUser({ ...user, taking_orders: next }));
      toast.success(`Приём заказов ${next ? "включён" : "выключен"}`);
    } catch (err: any) {
      if (err?.response?.data?.cooldown) {
        const d = err.response.data;
        toast.info(d.error || `Подождите ${d.retryAfterSec ?? 60} секунд.`);
        return;
      }
      toast.error(
        err?.response?.data?.error || err.message || "Ошибка переключения",
      );
    } finally {
      setLoadingToggle(false);
    }
  };

  const handleToggleReturns = async () => {
    if (loadingReturnsToggle || returnsEnabled === null) return;
    const next = !returnsEnabled;
    setLoadingReturnsToggle(true);
    try {
      const res = await returnsStorageApi.setEnabled(next);
      setReturnsEnabled(res.enabled);
      toast.success(
        `Хранилище возвратов ${res.enabled ? "включено" : "выключено"}`,
      );
    } catch (err: any) {
      if (err?.response?.data?.cooldown) {
        const d = err.response.data;
        toast.info(d.error || `Подождите ${d.retryAfterSec ?? 60} секунд.`);
        return;
      }
      toast.error(
        err?.response?.data?.error ||
          err.message ||
          "Не удалось переключить хранилище",
      );
    } finally {
      setLoadingReturnsToggle(false);
    }
  };

  const handleDisablePush = async () => {
    await disablePush();
    toast.success("Push-уведомления отключены на всех устройствах");
  };

  function pluralDevices(n: number): string {
    const m10 = n % 10,
      m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return `${n} устройство`;
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20))
      return `${n} устройства`;
    return `${n} устройств`;
  }

  return (
    <div className="container mx-auto py-10 max-w-5xl space-y-6">
      <div className="text-center md:text-start">
        <h1 className="text-2xl font-bold">⚙️ Настройки</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Действуют во всех магазинах, где вы работаете.
        </p>
      </div>

      {/* === Работа с заказами === */}
      <Card>
        <CardHeader className="flex flex-col items-center justify-center text-center">
          <CardTitle className="text-lg">📦 Работа с заказами</CardTitle>
          <CardDescription>
            Сквозные настройки для всех магазинов.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <Separator />
          <div className="flex flex-wrap items-center justify-center gap-x-4">
            <div className="flex flex-wrap justify-center items-center space-x-2 gap-y-3">
              <Switch
                checked={takingOrders}
                onCheckedChange={handleToggleOrders}
                disabled={loadingToggle}
                id="taking-orders"
              />
              <Label
                htmlFor="taking-orders"
                className={
                  loadingToggle ? "cursor-not-allowed" : "cursor-pointer"
                }
              >
                {takingOrders ? "✅ Принимаю заказы" : "❌ Не принимаю заказы"}
              </Label>
            </div>
            {loadingToggle && (
              <span className="text-sm text-muted-foreground">
                Сохранение...
              </span>
            )}
          </div>

          {user?.has_store_access && (
            <>
              <Separator />
              <div className="flex flex-col items-center gap-2 text-center">
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Switch
                    checked={!!returnsEnabled}
                    onCheckedChange={handleToggleReturns}
                    disabled={returnsEnabled === null || loadingReturnsToggle}
                    id="returns-storage-enabled"
                  />
                  <Label
                    htmlFor="returns-storage-enabled"
                    className={
                      loadingReturnsToggle
                        ? "cursor-not-allowed"
                        : "cursor-pointer"
                    }
                  >
                    {returnsEnabled
                      ? "🏠 Хранилище возвратов включено"
                      : "🏠 Хранилище возвратов выключено"}
                  </Label>
                </div>
                {loadingReturnsToggle && (
                  <span className="text-sm text-muted-foreground">
                    Сохранение...
                  </span>
                )}
                <p className="text-xs text-muted-foreground max-w-md">
                  Складывайте возвращённые товары в коробки — при назначении
                  заказов модератор увидит, что товар уже готов у вас, а при
                  завершении заказа он спишется автоматически.
                </p>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* === ОПОВЕЩЕНИЯ: Push + Toast в одной карточке === */}
      <Card>
        <CardHeader className="flex flex-col items-center justify-center text-center">
          <CardTitle className="text-lg">🔔 Оповещения</CardTitle>
          <CardDescription>
            Push — на всех устройствах, позиция toast — только на этом.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <Separator />
          {/* -- Push -- */}
          <div className="flex flex-col items-center gap-3 text-center">
            <p className="font-medium text-balance">
              <span className="text-lg mr-2 inline-block" aria-hidden="true">
                📲
              </span>
              Push-уведомления
            </p>
            <p className="text-sm text-muted-foreground max-w-md">
              Настройка действует на всех устройствах, где вы вошли в аккаунт.
              Отключение уберёт push со всех устройств сразу.
            </p>

            {pushStatus === "unsupported" && (
              <p className="text-sm text-muted-foreground">
                Браузер не поддерживает push-уведомления.
              </p>
            )}

            {pushStatus === "not-root" && (
              <p className="text-sm text-muted-foreground">
                Управление push доступно в настройках на главном домене.
              </p>
            )}

            {pushStatus === "denied" && (
              <div className="flex flex-col items-center gap-1 max-w-md">
                <p className="text-sm text-destructive">
                  Уведомления запрещены в настройках этого браузера.
                </p>
                <p className="text-xs text-muted-foreground">
                  Разрешите их в настройках сайта — тогда push снова придут на
                  это устройство.
                </p>
              </div>
            )}

            {pushStatus !== "unsupported" && pushStatus !== "denied" && (
              <>
                {!serverEnabled && (
                  <p className="text-sm text-destructive">
                    Push-сервер не настроен. Обратитесь к администратору.
                  </p>
                )}

                {serverEnabled && globallyDisabled && (
                  <>
                    <span className="text-sm text-muted-foreground">
                      ❌ Push-уведомления отключены
                    </span>
                    <Button
                      size="sm"
                      onClick={() => void enablePush()}
                      disabled={pushStatus === "subscribing"}
                      className="min-w-0 w-full sm:w-auto"
                    >
                      <span className="truncate">
                        {pushStatus === "subscribing"
                          ? "Подключаем..."
                          : "🔔 Включить push"}
                      </span>
                    </Button>
                  </>
                )}

                {serverEnabled && !globallyDisabled && (
                  <>
                    <div className="flex flex-col items-center gap-1">
                      <span className="text-sm text-green-600">
                        ✅ Push-уведомления включены
                      </span>
                      {deviceCount > 0 && (
                        <span className="text-xs text-muted-foreground">
                          {pluralDevices(deviceCount)}
                        </span>
                      )}
                    </div>
                    <div className="flex w-full flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-center">
                      {pushStatus === "prompt" && (
                        <Button
                          size="sm"
                          onClick={() => void enablePush()}
                          className="min-w-0 w-full sm:w-auto"
                        >
                          <span className="truncate">
                            Подключить это устройство
                          </span>
                        </Button>
                      )}
                      {pushStatus === "subscribing" && (
                        <span className="text-xs text-muted-foreground text-center sm:text-left">
                          Подключаем это устройство...
                        </span>
                      )}
                      {pushStatus === "error" && (
                        <p className="text-sm text-destructive text-center sm:text-left">
                          Не удалось подписать это устройство — попробуйте ещё
                          раз.
                        </p>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void handleDisablePush()}
                        className="min-w-0 w-full sm:w-auto"
                      >
                        <span className="truncate">
                          Отключить на всех устройствах
                        </span>
                      </Button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          <Separator />

          {/* -- Toast -- */}
          <div className="space-y-2">
            <p className="font-medium text-center text-balance">
              <span className="text-lg mr-2 inline-block" aria-hidden="true">
                ℹ️
              </span>
              Всплывающие оповещения
            </p>
            <p className="text-sm text-muted-foreground text-center max-w-md mx-auto">
              Позиция toast-уведомлений. Настройка хранится{" "}
              <b>только на этом устройстве</b> — на другом браузере или телефоне
              можно выбрать другую.
            </p>
            <ToastPositionPicker />
          </div>
        </CardContent>
      </Card>
    </div>
  );
};
