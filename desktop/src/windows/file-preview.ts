/**
 * 图片与文档的独立查看器（docs/desktop-client-design.md §5.5，preload v24／v25／v28／v33）：从 main.ts 拆出。
 * 每种类型只有一个常驻窗口，关闭时只隐藏并交给空闲回收；后打开的文件替换前一个。
 */
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { previewBounds } from "../video-size.js";
import { isPreviewFile, isPrivateKey, type PreviewFile, type WindowContext } from "./context.js";

export type FilePreviewContext = WindowContext & {
  /** 用户已确认退出：关闭文档窗口时不再询问是否放弃未保存的修改。 */
  confirmedQuit(): boolean;
};
export type FilePreviewWindow<Payload> = ReturnType<typeof createFilePreviewWindow<Payload>>;

export type ImagePayload = { file: PreviewFile; playlist: PreviewFile[]; anyFolder: boolean; canShare: boolean };
export type DocumentPayload = { file: PreviewFile; canShare: boolean; startEditing: boolean };
/** 图片、文档各自独立建窗。关闭后短时复用，文件或授权变化仍由窗口原有逻辑处理。 */
export function createFilePreviewWindow<Payload>(ctx: FilePreviewContext, kind: "image" | "document") {
  const url = ctx.desktopUrl + `?window=${kind}`;
  /** handlesClose：页面（v33 起的文档窗口）会处理关闭请求——有未保存的编辑时先询问，确认后才隐藏。 */
  let current: { window: BrowserWindow; payload: Payload | null; handlesClose?: boolean } | null = null;
  let pendingClose: Promise<boolean> | null = null;
  let settleClose: ((value: boolean) => void) | null = null;
  let allowClose = false;
  let sequence = 0;
  let clearing: { id: number; timer: NodeJS.Timeout } | null = null;
  function stopClearing() {
    if (clearing) clearTimeout(clearing.timer);
    clearing = null;
  }
  function cleared(id: number) {
    if (!current || !clearing || clearing.id !== id) return;
    stopClearing();
    current.window.webContents.setBackgroundThrottling(true);
    // 清屏期间收到的多次打开请求只交付最新的一次。
    if (current.payload) open(current.payload);
  }
  function finishClose(closed: boolean) {
    settleClose?.(closed);
    settleClose = null;
    pendingClose = null;
  }
  function hide(window: BrowserWindow) {
    if (!current || current.window !== window) return;
    current.payload = null;
    if (kind === "document" && !ctx.main()) { window.destroy(); return; }
    if (kind === "image") {
      if (clearing) return;
      // 隐藏窗口默认会暂停绘制。短暂允许它提交空画布，避免重开时合成器仍持有上一张图片。
      window.webContents.setBackgroundThrottling(false);
      const id = ++sequence;
      clearing = { id, timer: setTimeout(() => {
        if (current?.window !== window || clearing?.id !== id) return;
        // 旧版页面或渲染进程无响应时，不能用超时作为旧画面已清除的依据。
        const pending = current.payload;
        stopClearing();
        current = null;
        window.destroy();
        if (pending) create(pending);
      }, 1200) };
      window.webContents.send("image:hidden", id);
    } else window.webContents.send("document:hidden");
    // 全屏时直接隐藏会在 macOS 留下一个黑色的全屏空间：先退出全屏再隐藏。
    const park = () => {
      if (current?.window === window && !current.payload && !window.isDestroyed()) ctx.idleRelease.park(window);
    };
    if (window.isFullScreen()) { window.once("leave-full-screen", park); window.setFullScreen(false); }
    else park();
  }
  function create(payload: Payload) {
    const workArea = ctx.previewArea();
    const bounds = previewBounds(workArea);
    const window = new BrowserWindow({
      ...bounds, minWidth: Math.min(480, bounds.width), minHeight: Math.min(360, bounds.height),
      show: false, title: "Tessera", ...ctx.previewWindowAppearance(kind === "document"),
      webPreferences: { session: ctx.session(), preload: ctx.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    ctx.previewAreas.set(window, workArea);
    current = { window, payload };
    ctx.watchMaximized(window);
    ctx.onPreviewPainted(window, () => current?.window === window && !clearing && !!current.payload);
    window.webContents.on("render-process-gone", () => window.destroy());
    window.on("close", event => {
      if (allowClose || ctx.quitting() || current?.window !== window) return;
      // 旧版界面不处理关闭请求：文档窗口照旧真正关闭（由 beforeunload 询问未保存的编辑），下次打开再新建。
      if (kind === "document" && !current.handlesClose) return;
      event.preventDefault();
      // 文档可能有未保存的编辑：交给页面询问，确认后页面再请主进程隐藏（kind:close）。
      if (current.handlesClose && current.payload) window.webContents.send(`${kind}:close-request`);
      else hide(window);
    });
    window.webContents.on("did-start-navigation", details => { if (details.isMainFrame && !details.isSameDocument && current?.window === window) current.handlesClose = false; });
    if (kind === "document") window.webContents.on("will-prevent-unload", event => {
      const discard = ctx.confirmedQuit() || dialog.showMessageBoxSync(window, {
        type: "warning", message: "放弃未保存的修改？", detail: "此文档的修改还没有保存。离开后这些修改会丢失。",
        buttons: ["继续编辑", "放弃修改"], defaultId: 0, cancelId: 0,
      }) === 1;
      if (discard) event.preventDefault();
      else finishClose(false);
    });
    window.on("closed", () => {
      if (current?.window === window) { stopClearing(); current = null; }
      allowClose = false; finishClose(true);
    });
    ctx.guardNavigation(window);
    void window.loadURL(url).catch(() => { if (!window.isDestroyed()) window.destroy(); });
  }
  function open(payload: Payload) {
    if (!current) { create(payload); return; }
    const { window } = current;
    ctx.idleRelease.resume(window);
    const hidden = !window.isVisible();
    current.payload = payload;
    if (clearing) return;
    if (hidden) ctx.refitHiddenPreview(window);
    window.webContents.send(`${kind}:payload-changed`, payload);
    if (window.isMinimized()) window.restore();
    // 图片窗口已确认提交空画布，文档窗口仍沿用原来的显示时机。
    if (!ctx.paintedPreviews.has(window)) return;
    if (hidden && kind === "document") setTimeout(() => { if (current?.window === window && current.payload === payload && !window.isDestroyed()) { window.show(); window.focus(); } }, 50);
    else { window.show(); window.focus(); }
  }
  const owns = (event: IpcMainInvokeEvent) =>
    event.sender === current?.window.webContents && event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === url && ctx.fromDesktop(event);
  return {
    open, owns, cleared,
    payload: (event: IpcMainInvokeEvent) => owns(event) && !clearing ? current?.payload ?? null : null,
    close: () => { if (current) hide(current.window); },
    handlesClose: (event: IpcMainInvokeEvent) => { if (current && owns(event)) current.handlesClose = true; },
    destroy: () => current?.window.destroy(),
    /** 明暗变化时更新原生底色与 Windows 标题栏按钮。 */
    retheme: (background: string, overlay: Electron.TitleBarOverlay) => {
      if (!current || current.window.isDestroyed()) return;
      current.window.setBackgroundColor(background);
      if (process.platform === "win32") current.window.setTitleBarOverlay(overlay);
    },
    idle: () => current && !current.payload && !clearing && !pendingClose ? current.window : null,
    destroyIdle: () => { if (current && !current.payload) current.window.destroy(); },
    command: (id: string) => current?.window.webContents.send("shell:command", id),
    closeForQuit: (): Promise<boolean> => {
      if (!current) return Promise.resolve(true);
      if (!current.payload) { current.window.destroy(); return Promise.resolve(true); }
      if (pendingClose) return pendingClose;
      const result = pendingClose = new Promise<boolean>(resolve => { settleClose = resolve; });
      allowClose = true;
      current.window.close();
      return result;
    },
  };
}

/** 注册图片与文档窗口的 IPC。fromWorkspace 只接受主窗口；startPreview 记录预览耗时。 */
export function registerFilePreviewIpc(imageWindow: FilePreviewWindow<ImagePayload>, documentWindow: FilePreviewWindow<DocumentPayload>,
  guards: { fromWorkspace(event: IpcMainInvokeEvent): boolean; startPreview(kind: "image"): void }) {
  ipcMain.handle("image:open", (event, value: unknown) => {
    if (!guards.fromWorkspace(event)) throw new Error("不允许的调用");
    const raw = value && typeof value === "object" ? value as Partial<ImagePayload> : {};
    if (!isPreviewFile(raw.file, true) || raw.file.key.endsWith("/")) throw new Error("这个文件不能在图片窗口中打开");
    const privateFile = isPrivateKey(raw.file.key);
    const playlist = Array.isArray(raw.playlist) ? raw.playlist.slice(0, 500)
      .filter(item => isPreviewFile(item, true) && !item.key.endsWith("/") && isPrivateKey(item.key) === privateFile) : [];
    const payload = { file: raw.file, playlist, anyFolder: raw.anyFolder === true, canShare: raw.canShare === true };
    if (JSON.stringify(payload).length > 4 * 1024 * 1024) throw new Error("图片列表太大");
    guards.startPreview("image");
    imageWindow.open(payload);
  });
  ipcMain.handle("image:payload", event => imageWindow.payload(event));
  ipcMain.handle("image:cleared", (event, id: number) => { if (imageWindow.owns(event)) imageWindow.cleared(id); });
  ipcMain.handle("image:close", event => { if (guards.fromWorkspace(event) || imageWindow.owns(event)) imageWindow.close(); });
  ipcMain.handle("document:open", (event, value: unknown) => {
    if (!guards.fromWorkspace(event)) throw new Error("不允许的调用");
    const raw = value && typeof value === "object" ? value as Partial<DocumentPayload> : {};
    if (!isPreviewFile(raw.file) || raw.file.key.endsWith("/")) throw new Error("这个文件不能在文档窗口中打开");
    const payload = { file: raw.file, canShare: raw.canShare === true, startEditing: raw.startEditing === true };
    if (JSON.stringify(payload).length > 4 * 1024 * 1024) throw new Error("文件信息太大");
    documentWindow.open(payload);
  });
  ipcMain.handle("document:payload", event => documentWindow.payload(event));
  ipcMain.handle("document:handles-close", event => documentWindow.handlesClose(event));
  ipcMain.handle("document:close", event => {
    if (guards.fromWorkspace(event)) documentWindow.destroy();
    else if (documentWindow.owns(event)) documentWindow.close();
  });
}
