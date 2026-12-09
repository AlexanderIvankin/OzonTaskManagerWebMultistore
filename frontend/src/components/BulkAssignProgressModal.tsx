import { useEffect, useRef, useState } from "react";
import { adminApi, BulkAssignBatch, BulkAssignItemStatus } from "../api/admin";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

const POLL_INTERVAL_MS = 1500;

interface BulkAssignProgressModalProps {
  batchId: string | null;
  onClose: () => void; // вызывается при закрытии (только когда done)
  onCompleted: () => void; // вызывается при переходе в done (для reloadOrders)
}

const statusMeta = (s: BulkAssignItemStatus) => {
  switch (s) {
    case "queued":
      return { icon: "🕐", label: "В очереди", variant: "outline" as const };
    case "processing":
      return {
        icon: "⏳",
        label: "Обрабатывается…",
        variant: "secondary" as const,
      };
    case "success":
      return { icon: "✅", label: "Назначен", variant: "default" as const };
    case "error":
      return { icon: "❌", label: "Ошибка", variant: "destructive" as const };
  }
};

export const BulkAssignProgressModal = ({
  batchId,
  onClose,
  onCompleted,
}: BulkAssignProgressModalProps) => {
  const [batch, setBatch] = useState<BulkAssignBatch | null>(null);
  const [retrying, setRetrying] = useState(false);
  const pollRef = useRef<number | null>(null);
  const completedFiredForRef = useRef<Set<string>>(new Set());

  const stopPolling = () => {
    if (pollRef.current) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const loadStatus = async (id: string) => {
    try {
      const { batch: b } = await adminApi.getBulkAssignStatus(id);
      setBatch(b);

      if (b.status === "done" && !completedFiredForRef.current.has(b.id)) {
        completedFiredForRef.current.add(b.id);
        stopPolling();
        const ok = b.items.filter((i) => i.status === "success").length;
        const fail = b.items.filter((i) => i.status === "error").length;
        toast.success(`Назначение завершено: ✅ ${ok}, ❌ ${fail}`);
        onCompleted();
      }
    } catch (err: any) {
      if (err?.response?.status === 404) {
        stopPolling();
        toast.error(
          "Процесс назначения потерян (возможно, рестарт сервера). " +
            "Назначенные заказы уже в работе — обновите список.",
        );
        onClose();
      } else {
        // Сетевые/серверные ошибки — не фатально, повторим на следующем тике
        console.warn("[BulkAssign] poll error:", err?.message);
      }
    }
  };

  // Запуск/остановка поллинга при смене batchId
  useEffect(() => {
    if (!batchId) {
      setBatch(null);
      stopPolling();
      return;
    }

    setBatch(null);
    loadStatus(batchId);
    pollRef.current = window.setInterval(
      () => loadStatus(batchId),
      POLL_INTERVAL_MS,
    );

    return () => stopPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId]);

  const handleRetry = async () => {
    if (!batch) return;
    setRetrying(true);
    try {
      const { batch: b } = await adminApi.retryBulkAssignFailed(batch.id);
      setBatch(b);
      completedFiredForRef.current.delete(b.id); // разрешаем новую нотификацию
      if (!pollRef.current) {
        pollRef.current = window.setInterval(
          () => loadStatus(b.id),
          POLL_INTERVAL_MS,
        );
      }
      toast.info(
        `Повторная попытка для ${b.items.filter((i) => i.status === "queued").length} заказов`,
      );
    } catch (err: any) {
      toast.error(
        err?.response?.data?.error || err?.message || "Ошибка повтора",
      );
    } finally {
      setRetrying(false);
    }
  };

  const isDone = batch?.status === "done";
  const isRunning = batch?.status === "running";

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      // Блокируем закрытие, пока процесс не завершён:
      //   batch = null → данные ещё не пришли (первый poll не отработал);
      //   status = "running" → процесс идёт.
      // Только когда status = "done" — разрешаем onClose().
      if (!batch || batch.status === "running") return;
      onClose();
    }
  };

  const processed =
    batch?.items.filter((i) => i.status === "success" || i.status === "error")
      .length || 0;
  const total = batch?.items.length || 0;
  const successCount =
    batch?.items.filter((i) => i.status === "success").length || 0;
  const failedCount =
    batch?.items.filter((i) => i.status === "error").length || 0;
  const percent = total > 0 ? Math.round((processed / total) * 100) : 0;

  return (
    <Dialog open={!!batchId} onOpenChange={handleOpenChange}>
      <DialogContent
        className={cn(
          // sm:max-w-5xl перебивает дефолтный sm:max-w-lg из shadcn DialogContent
          "sm:max-w-5xl w-full max-h-[90vh] overflow-y-auto",
          // Пока процесс не завершён — прячем встроенный X shadcn.
          // X → onOpenChange(false) → handleOpenChange. Но пока batch=null,
          // handleOpenChange пропускает закрытие — X был бы кликабелен
          // в первые миллисекунды. Скрываем — defense-in-depth.
          !isDone && "[&>button.absolute]:hidden",
        )}
      >
        <DialogHeader className="justify-center text-center items-center">
          <DialogTitle className="flex flex-wrap items-center justify-center text-center gap-2">
            🚀 Массовое назначение заказов
            {batch && (
              <span className="text-sm font-normal text-muted-foreground">
                ({processed}/{total})
              </span>
            )}
          </DialogTitle>
          <DialogDescription className="flex items-center justify-center text-center">
            {isRunning &&
              "Процесс идёт. Заказы назначаются последовательно — это может занять несколько минут."}
            {isDone && `Завершено: ✅ ${successCount}, ❌ ${failedCount}`}
            {!batch && "Загрузка..."}
          </DialogDescription>
        </DialogHeader>

        {batch && (
          <>
            {/* Прогресс-бар */}
            <div className="text-center w-full bg-muted rounded-full h-2 overflow-hidden">
              <div
                className="h-full bg-primary transition-all"
                style={{ width: `${percent}%` }}
              />
            </div>

            {/* Таблица */}
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-center w-[30%]">Заказ</TableHead>
                  <TableHead className="text-center w-[25%]">
                    Сотрудник
                  </TableHead>
                  <TableHead className="text-center w-[45%] text-center">
                    Статус
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {batch.items.map((it, idx) => {
                  const meta = statusMeta(it.status);
                  return (
                    <TableRow key={`${it.orderId}-${idx}`}>
                      <TableCell className="text-center font-mono text-xs break-all">
                        <code>{it.orderId}</code>
                      </TableCell>
                      <TableCell className="text-center text-sm break-words">
                        {it.userName || `ID ${it.userId}`}
                      </TableCell>
                      <TableCell className="text-center">
                        <Badge variant={meta.variant}>
                          {meta.icon} {meta.label}
                        </Badge>
                        {it.status === "error" && it.error && (
                          <div className="text-xs text-destructive mt-1 max-w-md mx-auto break-words">
                            {it.error}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>

            {/* Кнопки */}
            <div className="flex flex-col-reverse justify-center items-center gap-2 pt-2 sm:flex-row">
              {isDone && failedCount > 0 && (
                <Button
                  variant="outline"
                  onClick={handleRetry}
                  disabled={retrying}
                >
                  {retrying
                    ? "⏳ Запуск..."
                    : `🔁 Повторить упавшие (${failedCount})`}
                </Button>
              )}
              <Button
                onClick={() => handleOpenChange(false)}
                disabled={!isDone}
              >
                {isRunning ? "⏳ Идёт обработка..." : "Закрыть"}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
