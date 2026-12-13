import { useEffect, useRef } from "react";

const FAVICON_URL = "/favicon.png";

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
 * ВАЖНО: счётчик в title ВСЕГДА виден, когда есть непрочитанные.
 * Без мигания — потому что браузеры троттлят setInterval в фоне до 1/мин,
 * из-за чего мигание превращается в "счётчик мелькает раз в минуту".
 *
 * Внимание пользователя привлекают:
 *   • title "(N) Ozon Manager";
 *   • красный бейдж на favicon;
 *   • системное уведомление ОС (в Layout: showSystemNotification при document.hidden);
 *   • звук + вибрация (Layout: playNotificationSound + vibrate).
 */
export function useTabBadge(count: number) {
  const baseTitleRef = useRef<string | null>(null);

  if (baseTitleRef.current === null && typeof document !== "undefined") {
    baseTitleRef.current = document.title.replace(/^\(\d+\)\s*/, "").trim();
  }
  const baseTitle = baseTitleRef.current || "Ozon Manager";

  // Title: статично, без мигания. Работает в фоне 100%.
  useEffect(() => {
    if (count <= 0) {
      document.title = baseTitle;
      return;
    }
    document.title = `(${count}) ${baseTitle}`;
  }, [count, baseTitle]);

  // Favicon: статичный бейдж, обновляется только при изменении count.
  // Никаких таймеров — троттл не мешает.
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
