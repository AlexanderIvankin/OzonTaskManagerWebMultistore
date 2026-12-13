import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

const FAVICON_URL = "/favicon.png";
const BLINK_INTERVAL_MS = 5000;

let baseFaviconHref: string | null = null;

function getBaseFaviconHref(): string {
  if (baseFaviconHref) return baseFaviconHref;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  baseFaviconHref = link?.href || new URL(FAVICON_URL, location.origin).href;
  return baseFaviconHref;
}

function restoreFavicon() {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link) link.href = getBaseFaviconHref();
}

function renderFavicon(count: number) {
  if (count <= 0) {
    restoreFavicon();
    return;
  }
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);

    const r = size * 0.35;
    const cx = size - r;
    const cy = r;

    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.fillStyle = "#ef4444";
    ctx.fill();

    ctx.fillStyle = "white";
    ctx.font = `bold ${Math.floor(r * 1.1)}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(count > 99 ? "99+" : String(count), cx, cy + 1);

    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = canvas.toDataURL("image/png");
  };
  img.onerror = () => restoreFavicon();
  img.src = getBaseFaviconHref();
}

/**
 * Индикатор в браузерной вкладке (Avito-style).
 *
 * Title чередуется каждые 5 сек, пока есть непрочитанные и мы НЕ на /notifications:
 *   • "(N) Ozon Manager"  — спокойный;
 *   • "🔴 N новых — Ozon Manager" — привлекающий внимание.
 *
 * Мигание ОСТАНАВЛИВАЕТСЯ, когда:
 *   • пользователь заходит на /notifications (видит список — мигание не нужно);
 *   • count = 0 (всё прочитано).
 *
 * ВАЖНО про фон:
 *   Браузеры троттлят setInterval в неактивной вкладке
 *   (Chrome ~1/мин, Firefox ~1/сек). Поэтому в фоне мигание медленнее —
 *   но всё равно заметно при переключении на вкладку. Favicon-badge
 *   статичный и виден всегда.
 *
 * ВАЖНО: хук использует useLocation — должен вызываться только внутри
 * React Router (Layout под BrowserRouter — подходит).
 */
export function useTabBadge(count: number) {
  const baseTitleRef = useRef<string | null>(null);
  const [blinkOn, setBlinkOn] = useState(true);
  const location = useLocation();

  if (baseTitleRef.current === null && typeof document !== "undefined") {
    // Убираем возможные префиксы от предыдущего рендера
    baseTitleRef.current = document.title
      .replace(/^\([^)]*\)\s*/, "")
      .replace(/^🔴\s+\d+\s+новых\s+—\s+/, "")
      .trim();
  }
  const baseTitle = baseTitleRef.current || "Ozon Manager";

  // На странице /notifications не мигаем — пользователь видит список.
  const isOnNotificationsPage = location.pathname.startsWith("/notifications");

  // Мигание — пока есть unread и мы не на /notifications.
  useEffect(() => {
    if (count <= 0 || isOnNotificationsPage) {
      // Сбрасываем в «спокойное» состояние (без таймера)
      setBlinkOn(true);
      return;
    }
    const id = window.setInterval(() => {
      setBlinkOn((b) => !b);
    }, BLINK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [count, isOnNotificationsPage]);

  // Title: оба состояния показывают count
  useEffect(() => {
    if (count <= 0) {
      document.title = baseTitle;
      return;
    }
    document.title = blinkOn
      ? `(${count}) ${baseTitle}`
      : `🔴 ${count} новых — ${baseTitle}`;
  }, [count, blinkOn, baseTitle]);

  // Favicon — статичный badge
  useEffect(() => {
    renderFavicon(count);
  }, [count]);

  // Cleanup при размонтировании
  useEffect(() => {
    return () => {
      document.title = baseTitle;
      restoreFavicon();
    };
  }, [baseTitle]);
}
