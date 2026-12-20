import { useEffect, useRef, useState } from "react";
import { ordersApi } from "../api/orders";
import type { OrderPhoto, OrderPhotoState } from "../api/admin";
import { compressImage } from "../lib/imageCompress";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

interface OrderPhotosUploadProps {
  orderId: string;
  photoState: OrderPhotoState;
  /** Вызывается после любого изменения (upload/delete) — родитель перезагрузит список */
  onChanged: () => void;
}

const ALLOWED_MIMES = ["image/jpeg", "image/png", "image/webp"];

export const OrderPhotosUpload = ({
  orderId,
  photoState,
  onChanged,
}: OrderPhotosUploadProps) => {
  const [photos, setPhotos] = useState<OrderPhoto[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Сервер отдаёт limits в GET /user/orders/:id/photos → не хардкодим.
  // Смена .env ORDER_PHOTOS_MAX_SIZE_MB=15 применяется без передеплоя фронта.
  const [maxFiles, setMaxFiles] = useState(3);
  const [maxSizeMb, setMaxSizeMb] = useState(15);

  const [uploadingStage, setUploadingStage] = useState<
    "idle" | "compress" | "upload"
  >("idle");
  const [uploadProgress, setUploadProgress] = useState(0); // 0..100

  const loadPhotos = async () => {
    setLoading(true);
    try {
      const data = await ordersApi.listMyOrderPhotos(orderId);
      setPhotos(data.photos);
      if (data.limits) {
        setMaxFiles(data.limits.maxFiles || 3);
        setMaxSizeMb(data.limits.maxSizeMb || 15);
      }
    } catch (err: any) {
      toast.error(
        err?.response?.data?.error ||
          err?.message ||
          "Не удалось загрузить фото",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPhotos();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId]);

  const handleFilesSelected = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    const remaining = maxFiles - photos.length;
    if (remaining <= 0) {
      toast.error(`Лимит ${maxFiles} фото уже достигнут. Удалите лишнее.`);
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    const toUpload = files.slice(0, remaining);
    if (files.length > remaining) {
      toast.info(
        `Загружаю только ${remaining} из ${files.length} — лимит ${maxFiles}`,
      );
    }

    // 1. MIME-проверка ДО сжатия (JS не умеет HEIC → JPEG без библиотек,
    //    поэтому если формат не поддерживается браузером — сразу отказ)
    for (const f of toUpload) {
      if (!ALLOWED_MIMES.includes(f.type)) {
        toast.error(
          `${f.name}: допустимы только JPEG, PNG, WebP. ` +
            `Если это фото с iPhone (HEIC) — в настройках камеры выберите «Наиболее совместимый» формат.`,
        );
        if (inputRef.current) inputRef.current.value = "";
        return;
      }
    }

    setUploading(true);
    setUploadingStage("compress");
    try {
      // 2. Сжатие (телефонное фото 8-12 МБ → ~500-900 КБ)
      const compressed = await Promise.all(
        toUpload.map((f) => compressImage(f)),
      );

      // 3. Размер-проверка ПОСЛЕ сжатия (а не до! 12 МБ фото → 800 КБ,
      //    в лимит 15 МБ укладывается). Если compressImage вернул оригинал
      //    (например, canvas не смог прочитать файл) — тут поймаем.
      for (let i = 0; i < compressed.length; i++) {
        const f = compressed[i];
        const orig = toUpload[i];
        if (f.size > maxSizeMb * 1024 * 1024) {
          const sizeStr = (f.size / 1024 / 1024).toFixed(1);
          toast.error(
            f.size === orig.size
              ? `${orig.name}: не удалось сжать (${sizeStr} МБ > ${maxSizeMb} МБ). ` +
                  `Попробуйте другой формат или уменьшите фото.`
              : `${orig.name}: после сжатия всё ещё ${sizeStr} МБ > ${maxSizeMb} МБ.`,
          );
          return;
        }
      }

      // 4. Отправка
      setUploadingStage("upload");
      setUploadProgress(0);
      const res = await ordersApi.uploadOrderPhotos(
        orderId,
        compressed,
        (loaded, total) => {
          setUploadProgress(total > 0 ? Math.round((loaded / total) * 100) : 0);
        },
      );
      toast.success(res.message || `Загружено ${toUpload.length} фото`);
      if (res.errors?.length) {
        toast.warning(
          `Часть файлов не загружена: ${res.errors.map((e) => e.fileName).join(", ")}`,
        );
      }
      await loadPhotos();
      onChanged();
    } catch (err: any) {
      // Различаем «сеть/таймаут» и «серверную ошибку»:
      // — Network Error / ECONNABORTED — обрыв или медленный канал,
      //   подсказываем пользователю, что делать (а не «Internal error»).
      // — 413 — файл слишком большой (бэк прислал JSON с деталями).
      // — остальное — показываем серверный error как есть.
      const isNetwork =
        err?.message === "Network Error" || err?.code === "ERR_NETWORK";
      const isTimeout =
        err?.code === "ECONNABORTED" ||
        (typeof err?.message === "string" &&
          err.message.toLowerCase().includes("timeout"));

      if (isNetwork || isTimeout) {
        toast.error(
          "Соединение прервалось или слишком медленное. " +
            "Попробуйте загрузить меньше фото за раз или переключитесь на Wi-Fi.",
        );
      } else if (err?.response?.status === 413) {
        toast.error(
          err.response.data?.error ||
            "Файл слишком большой. Максимум 15 МБ на одно фото.",
        );
      } else {
        toast.error(
          err?.response?.data?.error ||
            err?.message ||
            "Не удалось загрузить фото",
        );
      }
    } finally {
      setUploading(false);
      setUploadingStage("idle");
      setUploadProgress(0);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleDelete = async (photoId: number) => {
    if (!confirm("Удалить это фото?")) return;
    setDeleting(photoId);
    try {
      await ordersApi.deleteMyOrderPhoto(orderId, photoId);
      toast.success("Фото удалено");
      await loadPhotos();
      onChanged();
    } catch (err: any) {
      toast.error(
        err?.response?.data?.error || err?.message || "Не удалось удалить фото",
      );
    } finally {
      setDeleting(null);
    }
  };

  // Определяем мобильный Яндекс.Браузер — у него бывают баги с multiple
  const isYandexMobile = (() => {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent || "";
    return /YaBrowser/i.test(ua) && /Mobile/i.test(ua);
  })();

  const remaining = maxFiles - photos.length;
  const needsPhotos = photos.length < 1;

  return (
    <div
      className={`mt-3 rounded-md border p-3 ${
        needsPhotos
          ? "border-amber-300 bg-amber-50/50 dark:bg-amber-950/20 dark:border-amber-800"
          : ""
      }`}
    >
      <div className="flex flex-col flex-wrap items-center sm:items-start md:items-center xl:items-start justify-center sm:justify-start md:justify-center xl:justify-start gap-2 mb-2">
        <div className="text-sm font-semibold">
          <span
            aria-hidden="true"
            className="inline-block align-middle -translate-y-[2px]"
          >
            📷
          </span>{" "}
          Фото сборки{" "}
          <span className="ml-1 text-xs text-muted-foreground">
            ({photos.length}/{maxFiles})
          </span>
        </div>
        {photoState.staffApprovalRequired && (
          <span className="text-xs">
            {photoState.approvedAt ? (
              <span className="text-green-600">✅ Подтверждено персоналом</span>
            ) : (
              <span className="text-amber-600">⏳ Ожидает подтверждения</span>
            )}
          </span>
        )}
      </div>

      {loading ? (
        <div className="text-xs text-muted-foreground py-2">Загрузка...</div>
      ) : photos.length === 0 ? (
        <p className="text-xs text-amber-700 dark:text-amber-300 py-2">
          Загрузите 1–3 фото собранного заказа. Без фото завершить заказ нельзя.
        </p>
      ) : (
        <div className="grid grid-cols-3 gap-2 mb-3">
          {photos.map((p) => (
            <div
              key={p.id}
              className="relative aspect-square rounded border overflow-hidden bg-muted/30"
            >
              {p.url ? (
                <a
                  href={p.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block w-full h-full"
                >
                  <img
                    src={p.url}
                    alt={p.file_name || `Фото ${p.id}`}
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                </a>
              ) : (
                <div className="w-full h-full flex items-center justify-center text-xs text-muted-foreground">
                  URL истёк
                </div>
              )}
              <Button
                variant="destructive"
                size="sm"
                className="absolute top-1 right-1 h-6 w-6 p-0"
                onClick={() => handleDelete(p.id)}
                disabled={deleting === p.id}
                title="Удалить фото"
              >
                {deleting === p.id ? "…" : "✕"}
              </Button>
            </div>
          ))}
        </div>
      )}

      {remaining > 0 && (
        <>
          <input
            ref={inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            // На Яндекс.Браузере (моб.) multiple может ломать загрузку — убираем
            {...(!isYandexMobile ? { multiple: true } : {})}
            onChange={handleFilesSelected}
            disabled={uploading}
            className="hidden"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => inputRef.current?.click()}
            disabled={uploading || loading}
          >
            {uploading
              ? uploadingStage === "compress"
                ? "⏳ Сжимаем..."
                : uploadProgress > 0
                  ? `⏳ Отправка ${uploadProgress}%`
                  : "⏳ Отправка..."
              : `📤 Добавить фото (${remaining})`}
          </Button>
        </>
      )}
    </div>
  );
};
