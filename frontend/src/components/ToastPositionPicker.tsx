import { useSelector, useDispatch } from "react-redux";
import { RootState, AppDispatch } from "../store";
import { setToastPosition } from "../store/preferencesSlice";
import {
  TOAST_POSITION_META,
  ToastPosition,
  POSITIONS_OVERLAP_CHAT,
} from "../lib/toastPosition";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

// 3×2: Sonner 2.x поддерживает ровно 6 позиций.
//   ↖ ↑ ↗
//   ↙ ↓ ↘
const GRID: ToastPosition[] = [
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
];

export const ToastPositionPicker = () => {
  const dispatch = useDispatch<AppDispatch>();
  const current = useSelector((s: RootState) => s.preferences.toastPosition);

  const handlePick = (position: ToastPosition) => {
    dispatch(setToastPosition(position));
    // Мгновенная обратная связь: toast сразу появляется в новой позиции
    toast.success("Позиция оповещений изменена", {
      description: TOAST_POSITION_META[position].label,
    });
  };

  return (
    <div className="space-y-4">
      <div className="text-center">
        <Label className="text-sm justify-center">
          Позиция всплывающих оповещений
        </Label>
        <p className="text-xs text-muted-foreground mt-1 max-w-md mx-auto">
          Настройка хранится <b>на этом устройстве</b> — во всех магазинах
          сразу. На другом браузере или телефоне можно выбрать другую позицию.
        </p>
      </div>

      {/* Рамка-«экран» — визуальная метафора, что кнопки = углы экрана */}
      <div className="flex justify-center">
        <div className="relative">
          {/* Подпись «экран» сверху рамки */}
          <div className="absolute -top-2.5 left-1/2 -translate-x-1/2 bg-background px-2 text-[10px] uppercase tracking-wider text-muted-foreground">
            экран
          </div>

          <div
            role="radiogroup"
            aria-label="Позиция всплывающих оповещений"
            className={cn(
              "grid grid-cols-3 gap-2 rounded-xl p-4",
              "border-2 border-dashed border-muted-foreground/25",
              "bg-muted/10",
            )}
          >
            {GRID.map((pos) => {
              const meta = TOAST_POSITION_META[pos];
              const active = current === pos;
              const overlapsChat = POSITIONS_OVERLAP_CHAT.includes(pos);
              return (
                <button
                  key={pos}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={meta.label}
                  title={
                    overlapsChat
                      ? `${meta.label} — может перекрывать кнопку чата`
                      : meta.label
                  }
                  onClick={() => handlePick(pos)}
                  className={cn(
                    "relative h-12 w-14 rounded-lg",
                    "flex items-center justify-center text-xl",
                    "border-2 transition-all",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2",
                    active
                      ? "border-primary bg-primary/10 text-primary font-bold shadow-sm"
                      : "border-muted-foreground/20 text-muted-foreground",
                    !active && "hover:border-primary/40 hover:bg-primary/5",
                  )}
                >
                  {meta.icon}
                  {overlapsChat && (
                    <span
                      className="absolute -bottom-1.5 -right-1.5 text-[11px] leading-none"
                      aria-hidden="true"
                      title="здесь живёт кнопка чата"
                    >
                      💬
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Текущая выбранная позиция + пояснение про чат */}
      <div className="flex flex-col items-center gap-2">
        <p className="text-sm">
          Текущая позиция:{" "}
          <b className="text-primary">{TOAST_POSITION_META[current].label}</b>
        </p>

        {POSITIONS_OVERLAP_CHAT.includes(current) && (
          <p className="text-xs text-muted-foreground text-center max-w-md">
            💬 Кнопка чата будет под оповещениями. Toast всегда сверху, его
            можно закрыть крестиком или свайпом.
          </p>
        )}

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            toast("Так будет выглядеть оповещение", {
              description: "Проверьте, удобно ли вам в этой позиции",
            })
          }
        >
          Показать тестовый toast
        </Button>
      </div>
    </div>
  );
};
