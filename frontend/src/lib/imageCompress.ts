/**
 * Клиентское сжатие фото перед загрузкой.
 * Уменьшает до 1920px по длинной стороне и перекодирует в JPEG (quality 0.85).
 * Телефонные фото 8–12 МБ превращаются в 500–900 КБ — в 10–15 раз меньше.
 *
 * Возвращает оригинал, если:
 *   • файл уже < 1 МБ (нечего жать)
 *   • файл не изображение / canvas не может прочитать (heic в старом Safari)
 *   • сжатие дало больший размер (бывает на PNG с прозрачностью)
 */
export async function compressImage(
  file: File,
  maxDimension = 1920,
  quality = 0.85,
): Promise<File> {
  if (!file.type.startsWith("image/")) return file;
  if (file.size < 1 * 1024 * 1024) return file;

  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        let { width, height } = img;
        if (width > maxDimension || height > maxDimension) {
          const ratio = Math.min(maxDimension / width, maxDimension / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(file);
        ctx.drawImage(img, 0, 0, width, height);

        canvas.toBlob(
          (blob) => {
            if (!blob) return resolve(file);
            if (blob.size >= file.size) return resolve(file); // не помогло
            const newName = file.name.replace(/\.[^.]+$/, ".jpg");
            resolve(
              new File([blob], newName, {
                type: "image/jpeg",
                lastModified: Date.now(),
              }),
            );
          },
          "image/jpeg",
          quality,
        );
      } catch {
        resolve(file);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };

    img.src = url;
  });
}
