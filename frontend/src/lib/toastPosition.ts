// Хранится в cookie с общим доменом для синхронизации между поддоменами
// (store1.na3d.ru ↔ store2.na3d.ru ↔ na3d.ru). Между устройствами
// синхронизации нет — у каждого устройства свой выбор.
//
// Sonner 2.x поддерживает РОВНО 6 позиций. left-center/right-center
// отсутствуют в API — при попытке использовать они молча работают как
// top-* (или валятся с TS-ошибкой). Поэтому держим только валидный набор.

import { getRootOrigin } from "./urls";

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
export const POSITIONS_OVERLAP_CHAT: readonly ToastPosition[] = [
  "bottom-right",
];

// ============================================================================
//  Хранилище
// ============================================================================
// Ключ cookie (главный источник — sync между поддоменами).
const COOKIE_KEY = "toastPosition";
// Актуальный ключ localStorage (дублирует cookie как fallback).
const LS_KEY = "toastPosition";
// Legacy ключ localStorage (старая версия до cookie-миграции).
const LEGACY_LS_KEY = "toast_position";

function isValidPosition(p: unknown): p is ToastPosition {
  return typeof p === "string" && TOAST_POSITIONS.includes(p as ToastPosition);
}

function getCookieDomain(): string | undefined {
  try {
    const root = new URL(getRootOrigin()).hostname;
    // localhost / 127.0.0.1 — поддоменов нет, Domain не нужен
    if (root === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(root)) {
      return undefined;
    }
    // lvh.me → .lvh.me (работает для store1.lvh.me)
    // na3d.ru → .na3d.ru (работает для store1.na3d.ru)
    return "." + root;
  } catch {
    return undefined;
  }
}

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const re = new RegExp(
    "(?:^|; )" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)",
  );
  const m = document.cookie.match(re);
  return m ? decodeURIComponent(m[1]) : null;
}

function writeCookie(name: string, value: string): void {
  if (typeof document === "undefined") return;
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Max-Age=" + 365 * 24 * 60 * 60, // 1 год
    "Path=/",
    "SameSite=Lax",
  ];
  if (location.protocol === "https:") parts.push("Secure");
  const domain = getCookieDomain();
  if (domain) parts.push("Domain=" + domain);
  document.cookie = parts.join("; ");
}

/**
 * Единственная точка чтения позиции.
 *
 * Порядок приоритета:
 *   1. cookie (sync между поддоменами) — главный источник;
 *   2. localStorage (актуальный ключ) — fallback, если cookie заблокированы;
 *   3. localStorage (legacy ключ `toast_position`) — миграция со старой версии;
 *   4. DEFAULT_TOAST_POSITION.
 *
 * При чтении из localStorage — записываем в cookie, чтобы поддомены
 * тоже подхватили значение при следующем заходе.
 */
export function getStoredToastPosition(): ToastPosition {
  // 1. cookie
  const fromCookie = readCookie(COOKIE_KEY);
  if (fromCookie && isValidPosition(fromCookie)) return fromCookie;

  // 2. актуальный localStorage
  try {
    const fromLS = localStorage.getItem(LS_KEY);
    if (fromLS && isValidPosition(fromLS)) {
      writeCookie(COOKIE_KEY, fromLS);
      return fromLS;
    }
  } catch {
    /* приватный режим / disabled storage */
  }

  // 3. legacy localStorage → миграция
  try {
    const legacy = localStorage.getItem(LEGACY_LS_KEY);
    if (legacy && isValidPosition(legacy)) {
      writeCookie(COOKIE_KEY, legacy);
      try {
        localStorage.setItem(LS_KEY, legacy);
        localStorage.removeItem(LEGACY_LS_KEY);
      } catch {
        /* ignore */
      }
      return legacy;
    }
  } catch {
    /* ignore */
  }

  return DEFAULT_TOAST_POSITION;
}

/**
 * Единственная точка записи.
 * Пишет в cookie (sync между поддоменами) + localStorage (fallback для
 * режима блокировки cookie). Идемпотентно.
 */
export function setStoredToastPosition(position: ToastPosition): void {
  writeCookie(COOKIE_KEY, position);
  try {
    localStorage.setItem(LS_KEY, position);
  } catch {
    /* ignore */
  }
}
