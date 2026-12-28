/** 没有封面的歌曲、专辑与歌单共用的底色，以及从封面取色。 */
import { useEffect, useState } from "react";

/** 没有封面时的色调：按文件名固定选一种图表色（--series-1…6），同一首歌每次一样，不同歌曲各不相同。 */
export function coverTint(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `var(--series-${hash % 6 + 1})`;
}

const EDGE = 24;
/** 一块像素的平均色：透明像素不计，保留整块的占比，同时减少大片黑白稀释色调。 */
function average(pixels: Uint8ClampedArray, include: (index: number) => boolean) {
  let red = 0, green = 0, blue = 0, weight = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (!include(i / 4)) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const contribution = pixels[i + 3] * (.5 + (Math.max(r, g, b) - Math.min(r, g, b)) / 255);
    red += r * contribution; green += g * contribution; blue += b * contribution; weight += contribution;
  }
  return weight ? `rgb(${Math.round(red / weight)} ${Math.round(green / weight)} ${Math.round(blue / weight)})` : null;
}

function useCoverSample<T>(cover: string | undefined, read: (pixels: Uint8ClampedArray) => T | null) {
  const [sample, setSample] = useState<{ cover: string; value: T }>();
  useEffect(() => {
    if (!cover) return;
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = EDGE;
      const context = canvas.getContext("2d");
      if (!context) return;
      try {
        context.drawImage(image, 0, 0, EDGE, EDGE);
        const value = read(context.getImageData(0, 0, EDGE, EDGE).data);
        if (value) setSample({ cover, value });
      } catch { /* 封面不可读取像素时沿用宿主的回退色。 */ }
    };
    image.src = cover;
    return () => { image.onload = null; };
  }, [cover, read]);
  return cover && sample?.cover === cover ? sample.value : null;
}

const whole = (pixels: Uint8ClampedArray) => average(pixels, () => true);
/** 沿对角线分成两半各取一色，渐变才有层次。 */
const halves = (pixels: Uint8ClampedArray): [string, string] | null => {
  const upper = average(pixels, index => index % EDGE + Math.floor(index / EDGE) < EDGE), lower = average(pixels, index => index % EDGE + Math.floor(index / EDGE) >= EDGE);
  return upper || lower ? [(upper ?? lower)!, (lower ?? upper)!] : null;
};

/** 从整张封面取色，让画布、弹框背景和最小化小窗使用同一个色调。 */
export function usePreviewCoverTint(cover: string | undefined, name: string, fallback = coverTint(name)) {
  return useCoverSample(cover, whole) ?? fallback;
}

/** 封面的两种主色，给媒体详情页的氛围光晕用；没有封面时返回 null。 */
export const useCoverPalette = (cover: string | undefined) => useCoverSample(cover, halves);
