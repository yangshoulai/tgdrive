/**
 * 视频播放窗口（docs/desktop-client-design.md §5.5，preload v33）：从 main.ts 拆出。
 * 独立窗口加载同一个桌面页面（?window=video），只显示播放器；要播放的文件经 video:payload 交给它，不放进地址。
 */
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import { DEFAULT_VIDEO_SIZE, MIN_VIDEO_WINDOW, fitVideoBounds, videoDimensions } from "../video-size.js";
import { isPreviewFile, isPrivateKey, type WindowContext } from "./context.js";

export type VideoContext = WindowContext & { samePreviewArea(window: BrowserWindow, area: Electron.Rectangle): boolean };

export function createVideo(ctx: VideoContext) {
  // 视频播放窗口（§5.5）：独立窗口加载同一个桌面页面（?window=video），只显示播放器；要播放的文件经 video:payload 交给它，不放进地址。
  type VideoPayload = { file: { key?: string; etag?: string; dimensions?: unknown }; playlist: unknown[]; sampleToken?: string };
  type VideoSize = NonNullable<ReturnType<typeof videoDimensions>>;
  const videoWindows = new Map<number, { payload: VideoPayload; fit: (size: VideoSize) => void }>();
  /**
   * 播放窗口按需创建，打开视频时把文件交给它并显示，
   * 再打开另一个视频就替换当前的；关闭时只隐藏，页面收到 video:hidden 后卸下播放器（停止播放）。
   * 退出登录、更换服务器与主窗口关闭时销毁。
   */
  let video: { window: BrowserWindow; assign: (payload: VideoPayload) => void } | null = null;
  function buildVideoWindow() {
    const area = ctx.previewArea();
    const window = new BrowserWindow({
      ...fitVideoBounds(DEFAULT_VIDEO_SIZE, area),
      minWidth: MIN_VIDEO_WINDOW.width, minHeight: MIN_VIDEO_WINDOW.height, show: false, title: "Tessera",
      ...ctx.previewWindowAppearance(),
      webPreferences: { session: ctx.session(), preload: ctx.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const id = window.webContents.id;
    ctx.watchMaximized(window);
    ctx.onPreviewPainted(window, () => videoWindows.has(id));
    let currentSize: VideoSize | null = null;
    // will-resize 只响应手动拖动，不把程序调整尺寸误记为用户偏好。
    window.on("will-resize", () => ctx.previewAreas.set(window, ctx.previewArea()));
    // macOS 的「填充」与平铺、Windows 的贴靠不触发 will-resize，isMaximized() 也为 false。记下程序上次设定的尺寸，
    // 尺寸不同就说明用户用别的方式改过窗口：同样记为偏好，不再按画面比例调整（否则在播放列表里换视频会把窗口缩回去）。
    let fittedSize = { width: window.getBounds().width, height: window.getBounds().height };
    const rememberFit = () => { const { width, height } = window.getBounds(); fittedSize = { width, height }; };
    const keepUserSize = () => {
      const bounds = window.getBounds();
      if (Math.abs(bounds.width - fittedSize.width) <= 2 && Math.abs(bounds.height - fittedSize.height) <= 2) return ctx.previewAreas.has(window);
      ctx.previewAreas.set(window, ctx.previewArea());
      return true;
    };
    const fit = (size: VideoSize, area: Electron.Rectangle, center: boolean) => {
      const bounds = window.getBounds(), content = window.getContentBounds();
      const frame = { width: Math.max(0, bounds.width - content.width), height: Math.max(0, bounds.height - content.height) };
      window.setBounds(fitVideoBounds(size, area, center ? area : bounds, frame));
      rememberFit();
    };
    let pendingSize: VideoSize | null = null, htmlFullscreen = false;
    const applyFit = () => {
      if (!pendingSize || window.isDestroyed() || htmlFullscreen || window.isFullScreen() || window.isMaximized() || window.isMinimized()) return;
      const size = pendingSize;
      pendingSize = null;
      const previous = currentSize ?? DEFAULT_VIDEO_SIZE;
      const sameRatio = Math.abs(size.width * previous.height / (size.height * previous.width) - 1) < 0.002;
      if (keepUserSize() || (sameRatio && currentSize)) {
        currentSize ??= size;
        return;
      }
      fit(size, ctx.previewArea(), false);
      currentSize = size;
    };
    const resumeFit = () => { setImmediate(applyFit); };
    window.on("enter-html-full-screen", () => { htmlFullscreen = true; });
    window.on("leave-html-full-screen", () => { htmlFullscreen = false; resumeFit(); });
    window.on("leave-full-screen", resumeFit);
    window.on("unmaximize", resumeFit);
    window.on("restore", resumeFit);
    window.webContents.on("render-process-gone", () => window.destroy());
    window.on("close", event => {
      if (ctx.quitting() || video?.window !== window) return;
      event.preventDefault();
      hideVideo();
    });
    window.on("closed", () => { videoWindows.delete(id); if (video?.window === window) video = null; });
    ctx.guardNavigation(window);
    /** 交给窗口一个视频：按视频尺寸（没有时用过渡大小）调整；窗口隐藏着时放到主窗口内容区的中间，显示着时以当前位置为中心。 */
    const assign = (payload: VideoPayload) => {
      pendingSize = null;
      currentSize = videoDimensions(payload.file.dimensions);
      if (!window.isFullScreen() && !window.isMaximized()) {
        const visible = window.isVisible() && !window.isMinimized();
        if (visible) keepUserSize();
        const area = ctx.previewArea();
        const bounds = window.getBounds();
        if (!ctx.samePreviewArea(window, area) || (!visible && (bounds.width > area.width || bounds.height > area.height))) {
          ctx.previewAreas.delete(window);
          fit(currentSize ?? DEFAULT_VIDEO_SIZE, area, !visible);
        }
      }
      videoWindows.set(id, { payload, fit: size => { pendingSize = size; applyFit(); } });
    };
    void window.loadURL(ctx.desktopUrl + "?window=video").catch(() => { if (!window.isDestroyed()) window.destroy(); });
    return { window, assign };
  }
  function hideVideo() {
    const window = video?.window;
    if (!window || window.isDestroyed()) return;
    videoWindows.delete(window.webContents.id);
    window.webContents.send("video:hidden");
    // 全屏时直接隐藏会在 macOS 留下一个黑色的全屏空间：先退出全屏再隐藏。
    const park = () => {
      if (video?.window === window && !window.isDestroyed() && !videoWindows.has(window.webContents.id)) ctx.idleRelease.park(window);
    };
    if (window.isFullScreen()) { window.once("leave-full-screen", park); window.setFullScreen(false); }
    else park();
  }
  function destroyVideo() {
    const window = video?.window;
    video = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
  function openVideoWindow(payload: VideoPayload) {
    const current = video ?? (video = buildVideoWindow());
    const { window } = current;
    ctx.idleRelease.resume(window);
    current.assign(payload);
    if (window.isMinimized()) window.restore();
    // 窗口加载途中也可能已经取过初始文件。主动通知已经订阅的页面，未订阅的页面启动时会取最新值。
    window.webContents.send("video:payload", payload);
    if (!ctx.paintedPreviews.has(window)) return;
    window.show();
    window.focus();
  }

  /** 关闭播放私密视频的窗口：私密空间锁定、改密码、退出登录、睡眠锁定与主窗口关闭时。 */
  function closePrivateVideos() {
    const key = video && !video.window.isDestroyed() ? videoWindows.get(video.window.webContents.id)?.payload.file.key : undefined;
    if (typeof key === "string" && isPrivateKey(key)) hideVideo();
  }

  /** 注册视频窗口的 IPC。startPreview 记录预览耗时。 */
  function register(guards: { startPreview(kind: "video"): void }) {
    ipcMain.handle("video:open", (event, value: unknown) => {
      if (!ctx.fromDesktop(event)) throw new Error("不允许的调用");
      const raw = (value && typeof value === "object" ? value : {}) as { file?: unknown; playlist?: unknown; sampleToken?: unknown };
      const file = raw.file as { key?: unknown; dimensions?: unknown } | undefined;
      // 私密空间的视频（v33）：授权由窗口自己向服务器取，这里不传任何凭据；列表只留与当前视频同一空间的文件。
      if (!file || typeof file !== "object" || !isPreviewFile(file, true)) throw new Error("这个文件不能在播放窗口中打开");
      const privateFile = isPrivateKey(file.key);
      const playlist = (Array.isArray(raw.playlist) ? raw.playlist.slice(0, 20000) : [])
        .filter(item => isPreviewFile(item, true) && isPrivateKey(item.key) === privateFile);
      const sampleToken = typeof raw.sampleToken === "string" && /^[A-Za-z0-9_-]{20,80}$/.test(raw.sampleToken) ? raw.sampleToken : undefined;
      const payload = { file, playlist, sampleToken };
      if (JSON.stringify(payload).length > 32 * 1024 * 1024) throw new Error("播放列表太大");
      guards.startPreview("video");
      openVideoWindow(payload);
    });
    ipcMain.handle("video:payload", event => ctx.fromDesktop(event) ? videoWindows.get(event.sender.id)?.payload ?? null : null);
    ipcMain.handle("video:fit", (event, value: unknown) => {
      const video = videoWindows.get(event.sender.id), frame = event.senderFrame;
      if (!video || !frame || frame !== event.sender.mainFrame || !ctx.fromDesktop(event) || new URL(frame.url).searchParams.get("window") !== "video") return;
      const size = videoDimensions(value);
      if (size) video.fit(size);
    });
    ipcMain.handle("video:sample", (event, value: unknown) => {
      const item = value && typeof value === "object" ? value as Record<string,unknown> : {};
      const current = videoWindows.get(event.sender.id);
      if (!current || !ctx.fromDesktop(event) || new URL(event.senderFrame?.url ?? "about:blank").searchParams.get("window") !== "video" ||
          !current.payload.sampleToken || item.token !== current.payload.sampleToken || typeof item.key !== "string" || item.key !== current.payload.file.key ||
          typeof item.etag !== "string" || item.etag !== current.payload.file.etag || typeof item.second !== "number" || !Number.isFinite(item.second) ||
          !(item.bytes instanceof Uint8Array) || item.bytes.byteLength > 256*1024) throw new Error("视频采样请求无效");
      ctx.main()?.webContents.send("video:sample", { token:item.token, key:item.key, etag:item.etag, second:item.second, bytes:Uint8Array.from(item.bytes) });
      return true;
    });
    ipcMain.handle("video:close", event => { if (video && event.sender === video.window.webContents && ctx.fromDesktop(event)) hideVideo(); });
  }

  return {
    active: () => videoWindows.size > 0,
    open: openVideoWindow,
    hide: hideVideo,
    destroy: destroyVideo,
    /** 私密空间锁定、改密码、退出登录、睡眠锁定与主窗口关闭时，关闭正在播放私密视频的窗口。 */
    closePrivate: closePrivateVideos,
    /** 没有视频的隐藏窗口（参与空闲回收）。 */
    idle: () => {
      const player = video?.window;
      return player && !player.isDestroyed() && !videoWindows.has(player.webContents.id) ? player : null;
    },
    /** 调用来自当前播放窗口的主框架时返回该窗口。 */
    owns: (event: IpcMainInvokeEvent) => video && event.sender === video.window.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === ctx.desktopUrl + "?window=video" && ctx.fromDesktop(event) ? video.window : null,
    register,
  };
}
