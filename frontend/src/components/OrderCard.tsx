import { useState } from "react";
import { useSelector } from "react-redux";
import { RootState } from "../store";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ordersApi, Order, OrderProduct } from "../api/orders";
import { toast } from "sonner";
import { FillStatsDialog } from "./FillStatsDialog";
import { OrderProductsList } from "./OrderProductsList";
import { OrderPhotosUpload } from "./OrderPhotosUpload";
import {
  useModelDownload,
  clearDownloadedForOrder,
} from "../hooks/useModelDownload";

// Размер файла в человекочитаемом виде (МБ)
const formatSize = (bytes: number | null | undefined) => {
  if (!bytes) return "";
  const mb = bytes / (1024 * 1024);
  return ` · ${mb >= 1 ? `${mb.toFixed(1)} МБ` : `${(bytes / 1024).toFixed(0)} КБ`}`;
};

interface OrderCardProps {
  order: Order;
  onOrderUpdated: () => void;
}

export const OrderCard = ({ order, onOrderUpdated }: OrderCardProps) => {
  const [loading, setLoading] = useState(false);
  // Скачивание моделей: индикаторы по orderId (одноразовый токен + скачивание)
  const {
    states: modelStates,
    download: downloadModel,
    cancel: cancelModel,
    isBusy: isModelBusy,
  } = useModelDownload({ orderId: order.orderId });

  // DISABLE_MODELS=true в текущем магазине — скрываем блок моделей целиком.
  // Скачивание моделей доступно только там, где работа с моделями включена.
  const user = useSelector((s: RootState) => s.auth.user);
  const disableModels = !!user?.store?.features?.disableModels;

  // Фото-подтверждение: gate для кнопки «Завершить»
  const photoGate = (() => {
    const ps = order.photoState;
    if (!ps?.required) return { ok: true as const };
    if (ps.photoCount < 1) {
      return { ok: false as const, reason: "Загрузите 1–3 фото сборки" };
    }
    if (ps.staffApprovalRequired && !ps.approvedAt) {
      return { ok: false as const, reason: "Ожидает подтверждения персоналом" };
    }
    return { ok: true as const };
  })();

  const handleFinish = async () => {
    if (!confirm(`Завершить заказ ${order.orderId}?`)) return;
    setLoading(true);
    try {
      const result = await ordersApi.finishOrder(order.orderId);

      // Чистим localStorage от «скачан» для моделей этого заказа.
      // Заказ уйдёт в «Завершённые», модели там не показываются — но при
      // следующем заказе с тем же offer_id сотрудник не должен видеть
      // унаследованный «✅ Скачано». Семантика: статус «к этому заказу»,
      // а не «вообще».
      clearDownloadedForOrder(order.orderId);

      toast.success(
        `Заказ ${order.orderId} завершён! Заработок: ${result.earnings} руб.`,
        {
          description:
            "Этикетка будет готова через ~минуту — она появится в «Завершённых»",
        },
      );
      onOrderUpdated();
    } catch (err: any) {
      toast.error(err.message || "Ошибка завершения заказа");
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = async () => {
    if (!confirm(`Отменить заказ ${order.orderId}?`)) return;
    setLoading(true);
    try {
      await ordersApi.cancelOrder(order.orderId);

      // Заказ снят с сотрудника → модели больше не нужны.
      // Чистим «скачано» для их offer_id (симметрично handleFinish).
      clearDownloadedForOrder(order.orderId);

      toast.success(`Заказ ${order.orderId} отменён`);
      onOrderUpdated();
    } catch (err: any) {
      toast.error(err.message || "Ошибка отмены заказа");
    } finally {
      setLoading(false);
    }
  };

  // Скачивание 3D-модели товара: токен -> zip (прямых ссылок на S3 нет)
  const handleDownloadModel = (offerId: string, fileName: string) => {
    void downloadModel(offerId, fileName);
  };

  // Дополнительный блок под товаром в общем списке состава: кнопка «Скачать
  // 3D-модель» (если для артикула есть zip). Разметка состава и фото — в
  // OrderProductsList, она общая с карточками «Завершённых заказов».
  const renderProductExtra = (p: OrderProduct) => {
    // Совпадения именно по этому товару (только свои ящики — фильтр на бэке)
    const productMatches = (order.storedMatches || []).filter(
      (m) =>
        (m.offer_id && p.offer_id && m.offer_id === p.offer_id) ||
        (m.sku && p.sku && m.sku === p.sku),
    );

    const matchBlock =
      productMatches.length > 0 ? (
        <div className="my-2 w-full rounded-md border border-emerald-200 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-900 p-2">
          <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-300 mb-1">
            🎁 У вас в хранилище:
          </div>
          <div className="flex flex-wrap justify-center sm:justify-start gap-1">
            {productMatches.map((m, i) => (
              <Badge
                key={`${m.box_number}-${i}`}
                variant="secondary"
                className="h-auto max-w-full whitespace-normal break-words [overflow-wrap:anywhere] py-1 px-2 text-center text-xs"
              >
                ящик «{m.box_number}» × {m.quantity}
                <span className="hidden sm:inline">
                  {" "}
                  — будет списано при завершении
                </span>
              </Badge>
            ))}
          </div>
        </div>
      ) : null;

    const modelBlock = (() => {
      if (disableModels) return null;
      const offerId = p.offer_id;
      const model = p.model;
      if (!offerId || !model) return null;

      const st = modelStates[offerId];
      const isBusy = isModelBusy(offerId);

      const label =
        st?.phase === "preparing"
          ? "⏳ Готовим модель…"
          : st?.phase === "downloading"
            ? st.totalBytes > 0
              ? `⏳ Скачивание ${Math.round(st.progress * 100)}%`
              : "⏳ Скачивание…"
            : st?.phase === "done"
              ? "✅ Скачано"
              : "⬇️ Скачать модель";

      return (
        <div className="flex flex-col items-center mt-5 w-full min-w-0 px-2 gap-1">
          <div className="flex items-center justify-center gap-1 min-w-0">
            <Button
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={() => handleDownloadModel(offerId, model.fileName)}
              title={`Скачать 3D-модель: ${model.fileName}${formatSize(model.fileSize)}`}
              className="h-auto min-w-0 flex-initial whitespace-normal flex flex-wrap items-center justify-center gap-x-1 gap-y-0.5 text-center leading-tight py-1.5 px-3"
            >
              <span className="shrink-0">{label}</span>
              {!isBusy && st?.phase !== "done" && (
                <span className="text-muted-foreground [overflow-wrap:anywhere] min-w-0">
                  ({model.fileName}
                  {formatSize(model.fileSize)})
                </span>
              )}
            </Button>
            {isBusy && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => cancelModel(offerId)}
                title="Отменить загрузку"
                aria-label="Отменить загрузку"
                className="h-8 w-8 p-0 text-muted-foreground hover:text-destructive shrink-0"
              >
                ✕
              </Button>
            )}
          </div>

          {st?.phase === "error" && (
            <p className="text-xs text-red-500 text-center break-all [overflow-wrap:anywhere] max-w-full">
              {st.message}
            </p>
          )}

          {model.offerId !== offerId && (
            <p className="text-xs text-muted-foreground text-center break-all [overflow-wrap:anywhere] min-w-0 max-w-full">
              🧩 Модель родительского артикула{" "}
              <code className="break-all">{model.offerId}</code>
            </p>
          )}
        </div>
      );
    })();

    if (!matchBlock && !modelBlock) return null;
    return (
      <>
        {matchBlock}
        {modelBlock}
      </>
    );
  };

  const missingOfferIds = order.missingStats || [];

  return (
    <Card>
      <CardHeader>
        <CardTitle
          className="
    flex flex-wrap flex-col items-center justify-center gap-2 text-center

    sm:flex-row sm:items-start sm:justify-between sm:text-start

    md:flex-col md:items-center md:justify-center md:text-center

    xl:flex-row xl:items-start xl:justify-between xl:text-start
  "
        >
          <span>
            Заказ{" "}
            <span className="font-bold">
              <code>{order.orderId}</code>
            </span>
          </span>
          <Badge
            variant={order.statsStatus === "filled" ? "default" : "destructive"}
          >
            {order.statsStatus === "filled"
              ? "✅ Статистика заполнена"
              : "⚠️ Нужна статистика"}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-center sm:text-start md:text-center xl:text-start">
        <div className="text-sm text-muted-foreground">
          Назначен: {new Date(order.assignedAt).toLocaleString()}
        </div>
        {missingOfferIds.length > 0 && (
          <div className="text-sm text-red-500 space-y-1">
            <div>Отсутствует статистика для:</div>
            <div className="flex flex-wrap gap-1 justify-center sm:justify-start md:justify-center xl:justify-start">
              {missingOfferIds.map((id) => (
                <Badge key={id} variant="outline" className="cursor-pointer">
                  <code>{id}</code>
                </Badge>
              ))}
            </div>
          </div>
        )}
        <OrderProductsList
          products={order.products}
          renderProductExtra={renderProductExtra}
          alignClassName="text-center sm:text-start md:text-center xl:text-start justify-center sm:justify-start md:justify-center xl:justify-start"
        />
        {order.photoState?.required && (
          <OrderPhotosUpload
            orderId={order.orderId}
            photoState={order.photoState}
            onChanged={onOrderUpdated}
          />
        )}
      </CardContent>
      {/* mt-auto прижимает футер к низу карточки: в грид-раскладке
          (md:grid-cols-2) карточки растягиваются до высоты самой высокой в
          ряду, и без авто-отступа кнопки «повисают» посреди карточки. */}
      <CardFooter className="mt-auto flex flex-col gap-2 items-stretch sm:flex-row sm:items-center md:flex-col md:items-stretch xl:flex-row xl:items-center">
        <Button
          onClick={handleFinish}
          disabled={loading || order.statsStatus === "missing" || !photoGate.ok}
          title={!photoGate.ok ? photoGate.reason : undefined}
        >
          ✅ Завершить
        </Button>

        <Button variant="outline" onClick={handleCancel} disabled={loading}>
          ❌ Отменить
        </Button>

        {missingOfferIds.length > 0 && (
          <div
            className={`flex gap-2 justify-center items-stretch sm:items-center md:items-stretch xl:items-center sm:ml-auto md:ml-0 xl:ml-auto ${
              missingOfferIds.length === 1
                ? "flex-col text-center"
                : "flex-col text-center sm:flex-row sm:text-start md:flex-col md:text-center xl:flex-row xl:text-start"
            }`}
          >
            <FillStatsDialog
              offerId={missingOfferIds[0]}
              onSuccess={onOrderUpdated}
            >
              <Button
                variant="outline"
                className="w-full sm:w-auto md:w-full xl:w-auto"
              >
                📝 Заполнить статистику
              </Button>
            </FillStatsDialog>

            {missingOfferIds.length > 1 && (
              <span className="text-xs text-muted-foreground text-center sm:text-start md:text-center xl:text-start">
                + ещё {missingOfferIds.length - 1} товаров без статистики
              </span>
            )}
          </div>
        )}
      </CardFooter>
    </Card>
  );
};
