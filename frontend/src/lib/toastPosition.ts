// Позиции toast (Sonner). Хранится в localStorage — настройка per-device:
// на мобилке удобно одно, на десктопе другое. Синка между устройствами нет.
//
// Sonner 2.x поддерживает РОВНО 6 позиций. left-center/right-center
// отсутствуют в API — при попытке использовать они молча работают как
// top-* (или валятся с TS-ошибкой). Поэтому держим только валидный набор.

export type ToastPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export const DEFAULT_TOAST_POSITION: ToastPosition = "top-center";

export const TOAST_POSITIONS: readonly ToastPosition[] = [
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
] as const;

export const TOAST_POSITION_META: Record<
  ToastPosition,
  { icon: string; label: string }
> = {
  "top-left": { icon: "↖", label: "Сверху слева" },
  "top-center": { icon: "↑", label: "Сверху по центру" },
  "top-right": { icon: "↗", label: "Сверху справа" },
  "bottom-left": { icon: "↙", label: "Снизу слева" },
  "bottom-center": { icon: "↓", label: "Снизу по центру" },
  "bottom-right": { icon: "↘", label: "Снизу справа" },
};

// Позиции, которые могут перекрывать кнопку чата (FAB в правом нижнем углу).
// Показываем на них маленький 💬-бейдж в picker'е, чтобы пользователь
// не удивился.
export const POSITIONS_OVERLAP_CHAT: readonly ToastPosition[] = [
  "bottom-right",
];

const STORAGE_KEY = "toast_position";

function isValidPosition(p: unknown): p is ToastPosition {
  return typeof p === "string" && TOAST_POSITIONS.includes(p as ToastPosition);
}

export function getStoredToastPosition(): ToastPosition {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw && isValidPosition(raw)) return raw;
  } catch {
    // приватный режим / disabled storage
  }
  return DEFAULT_TOAST_POSITION;
}

export function setStoredToastPosition(position: ToastPosition): void {
  try {
    localStorage.setItem(STORAGE_KEY, position);
  } catch {
    // игнорируем
  }
}
