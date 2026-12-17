type Size = { width: number; height: number };
type Bounds = Size & { x: number; y: number };

export const DEFAULT_VIDEO_SIZE: Size = { width: 960, height: 540 };
// 极端长宽比仍需给窗口按钮与播放控件留下空间。
export const MIN_VIDEO_WINDOW: Size = { width: 320, height: 224 };

export function videoDimensions(value: unknown): Size | null {
  if (!value || typeof value !== "object") return null;
  const { width, height } = value as { width?: unknown; height?: unknown };
  // 跟随服务端的媒体尺寸限制。
  const valid = (dimension: unknown): dimension is number => typeof dimension === "number" && Number.isInteger(dimension) && dimension > 0 && dimension <= 32768;
  return valid(width) && valid(height) ? { width, height } : null;
}

/** Electron 的工作区已扣除系统栏，使用逻辑像素，超宽屏限制横向留白。 */
export function previewBounds(area: Bounds): Bounds {
  const height = Math.floor(Math.min(area.height * .9, Math.max(600, area.height * .8)));
  const width = Math.floor(Math.min(area.width * .9, Math.max(960, area.width * .76), height * 2));
  return { width, height, x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2) };
}

/** 视频保持源比例，以当前工作区决定可用的播放范围。 */
export function fitVideoBounds(source: Size, workArea: Bounds, around: Bounds = workArea, frame: Size = { width: 0, height: 0 }): Bounds {
  const maxWidth = Math.max(1, Math.floor(workArea.width * .8) - frame.width);
  const maxHeight = Math.max(1, Math.floor(workArea.height * .82) - frame.height);
  const minWidth = Math.min(MIN_VIDEO_WINDOW.width, maxWidth);
  const minHeight = Math.min(MIN_VIDEO_WINDOW.height, maxHeight);
  // 小分辨率适当放大。比例极端时优先限制长边，由播放器完整显示画面。
  const fit = Math.min(maxWidth / source.width, maxHeight / source.height);
  const scale = Math.min(fit, Math.max(1, fit * .85));
  const width = Math.max(minWidth, Math.round(source.width * scale)) + frame.width;
  const height = Math.max(minHeight, Math.round(source.height * scale)) + frame.height;
  const centered = (start: number, length: number, screenStart: number, screenLength: number, wanted: number) =>
    Math.max(screenStart, Math.min(screenStart + screenLength - wanted, Math.round(start + (length - wanted) / 2)));
  return {
    x: centered(around.x, around.width, workArea.x, workArea.width, width),
    y: centered(around.y, around.height, workArea.y, workArea.height, height),
    width, height,
  };
}
