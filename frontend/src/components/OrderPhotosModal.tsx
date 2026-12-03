import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { adminApi, OrderPhoto, OrderPhotoState } from "../api/admin";
import { toast } from "sonner";

interface OrderPhotosModalProps {
  /** ID заказа. null — модалка закрыта. */
  orderId: string | null;
  onClose: () => void;
  /**
   * Режим просмотра:
   *   'admin' — все фото заказа + состояние (required/approved) + автор
   *   'user'  — только свои фото (в batch 4 будет через ordersApi)
   * Пока в этом файле реализован только admin. Для user — отдельный loader
   * передаётся из OrderCard (см. batch 4), но компонент общий.
   */
  mode?: "admin" | "user";
}

const formatSize = (bytes: number | null | undefined) => {
  if (!bytes) return "—";
  const kb = bytes / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} МБ` : `${kb.toFixed(0)} КБ`;
};

const formatDateTime = (ts: number | null) =>
  ts ? new Date(ts).toLocaleString("ru-RU") : "—";

export const OrderPhotosModal = ({
  orderId,
  onClose,
  mode = "admin",
}: OrderPhotosModalProps) => {
  const [loading, setLoading] = useState(false);
  const [photos, setPhotos] = useState<OrderPhoto[]>([]);
  const [state, setState] = useState<OrderPhotoState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!orderId) {
      setPhotos([]);
      setState(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    adminApi
      .getOrderPhotos(orderId)
      .then((res) => {
        if (cancelled) return;
        setPhotos(res.photos || []);
        setState(res.state || null);
      })
      .catch((err: any) => {
        if (cancelled) return;
        const msg =
          err?.response?.data?.error ||
          err?.message ||
          "Не удалось загрузить фото";
        setError(msg);
        toast.error(msg);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [orderId]);

  return (
    <Dialog open={!!orderId} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center justify-center gap-2 text-center sm:justify-start sm:text-start">
            <span>
              {" "}
              <span
                aria-hidden="true"
                className="inline-block align-middle -translate-y-[2px]"
              >
                📷
              </span>{" "}
              Фото сборки
            </span>
            {orderId && (
              <code className="text-sm font-normal text-muted-foreground break-all">
                {orderId}
              </code>
            )}
          </DialogTitle>
          <DialogDescription className="text-center sm:text-start">
            {mode === "admin" &&
              "Фото, загруженные сотрудником перед завершением заказа."}
            {mode === "user" && "Ваши фото, приложенные к заказу."}
          </DialogDescription>
        </DialogHeader>

        {/* State — только для админа */}
        {mode === "admin" && state && (
          <div className="flex flex-wrap justify-center gap-2 text-xs sm:justify-start">
            {state.required ? (
              <Badge
                variant="secondary"
                title="Фото обязательны для этого заказа"
              >
                ✅ Фото требуются
              </Badge>
            ) : (
              <Badge
                variant="outline"
                title="Фото не требовались при назначении"
              >
                ⚪ Фото не требовались
              </Badge>
            )}
            {state.staffApprovalRequired &&
              (state.approvedAt ? (
                <Badge
                  variant="default"
                  title={`Подтверждено: ${formatDateTime(state.approvedAt)}`}
                >
                  ✅ Подтверждено STAFF
                </Badge>
              ) : (
                <Badge variant="destructive" title="Ожидает подтверждения">
                  ⏳ Ожидает подтверждения
                </Badge>
              ))}
            <Badge variant="outline">Всего: {state.photoCount}</Badge>
          </div>
        )}

        {/* Content */}
        {loading ? (
          <div className="text-center py-10 text-muted-foreground">
            Загрузка фото...
          </div>
        ) : error ? (
          <div className="text-center py-10 text-destructive">{error}</div>
        ) : photos.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground">
            {mode === "admin"
              ? "К заказу не прикреплено ни одного фото."
              : "Вы не загружали фото к этому заказу."}
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {photos.map((p) => (
              <div
                key={p.id}
                className="rounded-lg border overflow-hidden bg-muted/30 flex flex-col"
              >
                {p.url ? (
                  <a
                    href={p.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block aspect-square overflow-hidden bg-black/5"
                  >
                    <img
                      src={p.url}
                      alt={p.file_name || `Фото ${p.id}`}
                      className="w-full h-full object-cover transition-transform hover:scale-105"
                      loading="lazy"
                    />
                  </a>
                ) : (
                  <div className="aspect-square flex items-center justify-center text-xs text-muted-foreground">
                    URL истёк
                  </div>
                )}
                <div className="p-2 text-xs space-y-0.5">
                  <div className="text-muted-foreground">
                    {formatDateTime(p.uploaded_at)}
                  </div>
                  <div className="text-muted-foreground">
                    {formatSize(p.size)}
                    {mode === "admin" && (
                      <>
                        {" · "}
                        <span title="ID сотрудника, загрузившего фото">
                          👤 {p.user_id}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="flex justify-end pt-2">
          <Button variant="outline" onClick={onClose}>
            Закрыть
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
