/**
 * 独立窗口（音乐、图片、文档、视频）共用的主进程依赖。由 main.ts 组装后注入各窗口模块，模块本身不读取 main.ts 的闭包状态。
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, IpcMainInvokeEvent, Session } from "electron";

export type PreviewFile = { key: string; etag?: string };

export const isPrivateKey = (key: string) => key.startsWith(".tgdrive/private/");

/** 页面传来的文件身份：普通空间的路径。allowPrivate：图片窗口（v27）也接受私密空间里的图片；授权由窗口自己向服务器取，这里不传任何凭据。 */
export function isPreviewFile(value: unknown, allowPrivate = false): value is PreviewFile {
  if (!value || typeof value !== "object") return false;
  const { key, etag } = value as Partial<PreviewFile>;
  return typeof key === "string" && Boolean(key) && (!key.startsWith(".tgdrive/") || (allowPrivate && key.startsWith(".tgdrive/private/") && !key.includes("/../"))) &&
    !key.startsWith("/") && key.length <= 4096 && (etag === undefined || typeof etag === "string");
}

export type WindowContext = {
  /** 桌面页面所在的会话（应用就绪后才有值）。 */
  session(): Session;
  /** preload.cjs 的绝对路径。 */
  preload: string;
  /** 桌面页面地址（https://tessera.localhost/desktop/）。 */
  desktopUrl: string;
  /** 主窗口；关闭后为 null。 */
  main(): BrowserWindow | null;
  quitting(): boolean;
  /** 只接受桌面页面（tessera.localhost/desktop/…）发来的调用。 */
  fromDesktop(event: IpcMainInvokeEvent): boolean;
  guardNavigation(window: BrowserWindow): void;
  previewArea(): Electron.Rectangle;
  previewAreas: WeakMap<BrowserWindow, Electron.Rectangle>;
  previewWindowAppearance(themed?: boolean): BrowserWindowConstructorOptions;
  watchMaximized(window: BrowserWindow): void;
  /** 页面画出第一帧后，若 show() 仍为真则显示窗口。 */
  onPreviewPainted(window: BrowserWindow, show: () => boolean): void;
  paintedPreviews: WeakSet<BrowserWindow>;
  refitHiddenPreview(window: BrowserWindow): void;
  idleRelease: { park(window: BrowserWindow): void; resume(window: BrowserWindow): void };
};
