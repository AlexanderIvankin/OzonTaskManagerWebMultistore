import { useEffect, useRef, useState } from "react";

const FAVICON_URL = "/favicon.png";

let baseFaviconHref: string | null = null;

function getBaseFaviconHref(): string {
  if (baseFaviconHref) return baseFaviconHref;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  baseFaviconHref = link?.href || FAVICON_URL;
  return baseFaviconHref;
}

function restoreFavicon() {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link) link.href = getBaseFaviconHref();
}

function renderFavicon(count: number, blinkOn: boolean) {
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

    if (count > 0 && blinkOn) {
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
    }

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
 * Индикатор в браузерной вкладке (Avito-style):
 *   • title = "(N) Ozon Manager" когда есть непрочитанные;
 *   • badge на favicon (красный кружок с числом);
 *   • мигание пока вкладка в фоне (title ↔ 🔴 Title, favicon ↔ иконка).
 *
 * Значение `count` — обычно непрочитанные оповещения (в Layout — уже есть).
 * В фокусе — статично, без мигания (пользователь и так видит).
 */
export function useTabBadge(count: number) {
  const [blinkOn, setBlinkOn] = useState(true);
  const [isVisible, setIsVisible] = useState(
    typeof document !== "undefined" ? !document.hidden : true,
  );
  const baseTitleRef = useRef<string | null>(null);

  if (baseTitleRef.current === null && typeof document !== "undefined") {
    baseTitleRef.current = document.title.replace(/^\(\d+\)\s*/, "").trim();
  }
  const baseTitle = baseTitleRef.current || "Ozon Manager";

  useEffect(() => {
    const onVis = () => setIsVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Мигание — только когда есть что показать и вкладка в фоне
  useEffect(() => {
    if (count <= 0 || isVisible) {
      setBlinkOn(true);
      return;
    }
    const id = window.setInterval(() => setBlinkOn((b) => !b), 1000);
    return () => window.clearInterval(id);
  }, [count, isVisible]);

  // Title
  useEffect(() => {
    if (count <= 0) {
      document.title = baseTitle;
      return;
    }
    document.title = blinkOn ? `(${count}) ${baseTitle}` : `🔴 ${baseTitle}`;
  }, [count, blinkOn, baseTitle]);

  // Favicon
  useEffect(() => {
    if (count <= 0) {
      restoreFavicon();
      return;
    }
    renderFavicon(count, blinkOn);
  }, [count, blinkOn]);

  useEffect(() => {
    return () => {
      document.title = baseTitle;
      restoreFavicon();
    };
  }, [baseTitle]);
}
