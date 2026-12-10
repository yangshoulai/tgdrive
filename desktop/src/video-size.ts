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

/** 初始尺寸以源分辨率为基准，留出工作区边距并保持画面比例。 */
export function fitVideoBounds(source: Size, workArea: Bounds, around: Bounds = workArea, frame: Size = { width: 0, height: 0 }): Bounds {
  const maxWidth = Math.max(1, Math.min(1120, Math.floor(workArea.width * 0.9) - frame.width));
  const maxHeight = Math.max(1, Math.min(760, Math.floor(workArea.height * 0.9) - frame.height));
  const minWidth = Math.min(MIN_VIDEO_WINDOW.width, maxWidth);
  const minHeight = Math.min(MIN_VIDEO_WINDOW.height, maxHeight);
  // 小分辨率适当放大。比例极端时优先限制长边，由播放器完整显示画面。
  const scale = Math.min(Math.max(1, minWidth / source.width, minHeight / source.height), maxWidth / source.width, maxHeight / source.height);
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
