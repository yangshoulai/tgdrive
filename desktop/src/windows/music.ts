/**
 * 音乐窗口与置顶小窗（docs/desktop-client-design.md §5.5）：从 main.ts 拆出，依赖经 MusicContext 注入。
 * musicWindow 是正在播放的窗口；没有播放时，加载好界面、确认过登录的窗口留作备用（隐藏，由空闲回收计时）。
 * 置顶小窗只读取播放状态、发送控制，不持有播放；菜单栏模式复用原生托盘，不额外创建渲染进程。
 */
import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from "electron";
import { isPreviewFile, type PreviewFile, type WindowContext } from "./context.js";

export type NowPlaying = { title: string; artist: string; playing: boolean; canNavigate: boolean; muted?: boolean; failed?: boolean };
type MusicFile = PreviewFile & { media?: { title?: string; artist?: string } };
export type MusicPayload = { file: MusicFile; playlist: MusicFile[]; playlistLabel?: string; anyFolder: boolean };
type MusicMode = "sequence" | "random" | "loop" | "single";
type MusicPlayback = { file: MusicFile; playing: boolean; currentTime: number; duration: number; canNavigate: boolean;
  state: "loading" | "ready" | "buffering" | "failed"; mode?: MusicMode; lyric?: string; speed?: number; coverTint?: string;
  volume?: { level: number; muted: boolean } };

export type MusicContext = WindowContext & {
  hasTray(): boolean;
  /** 结束播放后能否把窗口留作备用（已连接服务器、没有在切换服务器、主窗口还在）。 */
  keepSpare(): boolean;
  showMain(): void;
  updateTray(): void;
  updatePlayback(owner: "music", next: NowPlaying | null): void;
  playbackOwner(): "workspace" | "music" | null;
  nowPlaying(): NowPlaying | null;
  toggleWindowMaximize(window: BrowserWindow): void;
};

export type MusicGuards = { fromWorkspace(event: IpcMainInvokeEvent): boolean };

export function createMusic(ctx: MusicContext) {
  const MUSIC_URL = ctx.desktopUrl + "?window=music";
  let musicWindow: BrowserWindow | null = null;
  let musicPayload: MusicPayload | null = null;
  let musicPlayback: MusicPlayback | null = null;
  // 只在换曲时查播放队列。切换来源时必须丢弃上个队列的匹配。
  let matchedFile: MusicFile | undefined;
  let musicInMiniMode = false;
  // 置顶小窗（§5.5）：播放器最小化后可以弹出成独立的置顶小窗口，同一个桌面页面加 ?window=mini，只显示小播放器。
  // 它只读取播放状态、发送控制，不持有播放；关闭小窗时播放回到工作区右下角的小播放器。
  const MINI_URL = ctx.desktopUrl + "?window=mini";
  const MINI_SIZE = { width: 352, height: 108 };
  let miniWindow: BrowserWindow | null = null;
  let miniBounds: ReturnType<BrowserWindow["getBounds"]> | null = null;
  /** 仅在本次登录期间记住迷你播放器的位置。菜单栏复用原生托盘，不额外创建渲染进程。 */
  let miniPlacement: "workspace" | "floating" | "tray" = "workspace";
  function musicInTray() { return !!musicWindow && musicInMiniMode && miniPlacement === "tray"; }
  const sameMusicFile = (left: MusicFile, right: MusicFile) => left.key === right.key && left.etag === right.etag;
  function isMusicMode(value: unknown): value is MusicMode {
    return value === "sequence" || value === "random" || value === "loop" || value === "single";
  }
  const isVolumeLevel = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  // 只收起迷你卡片。文件助手仍可通过 music:state 按需查询当前曲目和进度。
  const musicState = () => musicWindow && {
    minimized: musicInMiniMode && !musicInTray(), floating: Boolean(miniWindow), playback: musicPlayback,
  };
  /** 上次发给页面的曲目与播放状态：主窗口状态栏的「正在播放」只在它们变化时更新，不随进度刷新。 */
  let publishedSummary = "";
  const playbackSummary = () => musicPlayback ? [musicPlayback.file.key, musicPlayback.file.etag, musicPlayback.playing, musicPlayback.state === "failed"].join("\n") : "";
  const publishMusic = () => {
    publishedSummary = playbackSummary();
    const state = musicState();
    ctx.main()?.webContents.send("music:changed", state);
    miniWindow?.webContents.send("music:changed", state);
  };
  function closeMiniWindow() {
    const window = miniWindow;
    if (!window) return;
    miniWindow = null;
    if (!window.isDestroyed()) { miniBounds = window.getBounds(); window.destroy(); }
  }
  function floatMusicWindow() {
    if (!musicWindow) return;
    miniPlacement = "floating";
    if (!musicInMiniMode) { minimizeMusicWindow(); return; }
    if (miniWindow) { miniWindow.showInactive(); return; }
    const main = ctx.main(), anchor = main && !main.isDestroyed() ? main.getBounds() : null;
    const workArea = anchor ? screen.getDisplayMatching(anchor).workArea : screen.getPrimaryDisplay().workArea;
    const saved = miniBounds && screen.getDisplayMatching(miniBounds).workArea;
    // 放在上次的位置；第一次放在屏幕右下角。位置所在的显示器已断开时也回到右下角。
    const bounds = saved && miniBounds!.x >= saved.x && miniBounds!.y >= saved.y &&
      miniBounds!.x + MINI_SIZE.width <= saved.x + saved.width && miniBounds!.y + MINI_SIZE.height <= saved.y + saved.height
      ? { x: miniBounds!.x, y: miniBounds!.y }
      : { x: workArea.x + workArea.width - MINI_SIZE.width - 20, y: workArea.y + workArea.height - MINI_SIZE.height - 20 };
    const window = new BrowserWindow({
      ...bounds, ...MINI_SIZE, useContentSize: true, show: false, frame: false, resizable: false, maximizable: false, minimizable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: true, title: "Tessera", backgroundColor: "#1B1D22",
      // macOS 用 NSPanel（type: "panel"）浮在全屏应用之上。
      ...(process.platform === "darwin" ? { roundedCorners: true, type: "panel" } : {}),
      webPreferences: { session: ctx.session(), preload: ctx.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    // 浮在其他应用（含全屏应用）之上，切换桌面时跟着走。
    window.setAlwaysOnTop(true, "floating");
    // 不要用 visibleOnFullScreen，也不能让 Electron 转换进程类型：那会把整个应用变成 UIElement，程序坞图标消失且不会恢复。
    if (process.platform === "darwin") window.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
    miniWindow = window;
    window.once("ready-to-show", () => { if (miniWindow === window) window.showInactive(); });
    window.webContents.on("render-process-gone", () => window.destroy());
    window.on("moved", () => { if (miniWindow === window) miniBounds = window.getBounds(); });
    window.on("closed", () => {
      if (miniWindow !== window) return;
      miniWindow = null;
      publishMusic();
    });
    ctx.guardNavigation(window);
    void window.loadURL(MINI_URL);
    publishMusic();
  }
  function moveMusicToTray() {
    if (!musicWindow || !ctx.hasTray()) return;
    miniPlacement = "tray";
    if (!musicInMiniMode) { minimizeMusicWindow(); return; }
    closeMiniWindow();
    publishMusic();
    ctx.updateTray();
  }
  function dockMusicWindow() {
    if (!musicWindow || !musicInMiniMode) return;
    miniPlacement = "workspace";
    closeMiniWindow();
    ctx.showMain();
    publishMusic();
    ctx.updateTray();
  }
  function showMusicWindow() {
    if (!musicWindow) return;
    const wasMini = musicInMiniMode;
    musicInMiniMode = false;
    closeMiniWindow();
    if (musicWindow.isMinimized()) musicWindow.restore();
    musicWindow.show();
    musicWindow.focus();
    if (wasMini) { publishMusic(); ctx.updateTray(); }
  }
  function minimizeMusicWindow() {
    const window = musicWindow;
    if (!window || musicInMiniMode) return;
    musicInMiniMode = true;
    const hide = () => {
      if (musicWindow !== window || !musicInMiniMode) return;
      // 原生黄钮已经触发系统最小化，先撤下 Dock 缩略图，再隐藏窗口。
      if (window.isMinimized()) {
        window.once("restore", () => { setImmediate(hide); });
        window.restore();
        return;
      }
      window.hide();
      if (miniPlacement === "floating") { floatMusicWindow(); return; }
      if (miniPlacement === "tray" && ctx.hasTray()) ctx.updateTray();
      else { miniPlacement = "workspace"; ctx.showMain(); }
      publishMusic();
    };
    if (window.isFullScreen()) {
      window.once("leave-full-screen", hide);
      window.setFullScreen(false);
    } else hide();
  }
  /**
   * 音乐窗口（v33）：musicWindow 是正在播放的窗口；没有播放时，加载好界面、确认过登录的窗口留作 musicSpare（隐藏）。
   * 关闭播放窗口时页面卸下播放器（music:hidden）、窗口隐藏，退回备用；再次打开直接换上新的音乐。
   */
  let musicSpare: BrowserWindow | null = null;
  /**
   * 音乐窗口固定大小（屏幕放不下时按工作区缩小），不能拖动边缘改变大小，只能最大化或全屏。
   * 播放器的版式按这一个尺寸设计；最大化与全屏用 45-viewer.css 的大屏版式。
   */
  const MUSIC_SIZE = { width: 1000, height: 660 };
  function musicBounds(area: Electron.Rectangle) {
    const width = Math.min(MUSIC_SIZE.width, Math.floor(area.width * .94)), height = Math.min(MUSIC_SIZE.height, Math.floor(area.height * .94));
    return { width, height, x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2) };
  }
  /** 隐藏着的备用窗口换到当前屏幕中间。 */
  function recenterHidden(window: BrowserWindow) {
    if (window.isVisible() || window.isMaximized() || window.isFullScreen() || window.isMinimized()) return;
    window.setBounds(musicBounds(ctx.previewArea()));
  }
  function buildMusicWindow() {
    const window = new BrowserWindow({
      ...musicBounds(ctx.previewArea()), resizable: true, maximizable: true, fullscreenable: true,
      show: false, title: "Tessera", ...ctx.previewWindowAppearance(),
      webPreferences: { session: ctx.session(), preload: ctx.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    });
    window.on("minimize", () => {
      setImmediate(() => {
        if (musicWindow === window && window.isMinimized()) minimizeMusicWindow();
      });
    });
    window.webContents.on("render-process-gone", () => window.destroy());
    // 普通尺寸只限制拖边，保留系统的全屏和最大化能力。macOS 还原动画期间也会发
    // will-resize，此时 isFullScreen() 已经为 false，需等 leave-full-screen 才重新限制。
    let fullscreen = false;
    window.on("enter-full-screen", () => { fullscreen = true; });
    window.on("leave-full-screen", () => { fullscreen = false; });
    window.on("will-resize", event => {
      if (!fullscreen && !window.isFullScreen() && !window.isMaximized()) event.preventDefault();
    });
    ctx.watchMaximized(window);
    window.on("close", event => {
      if (ctx.quitting() || musicWindow !== window) return;
      event.preventDefault();
      endMusicSession(window);
    });
    window.on("closed", () => {
      if (musicSpare === window) musicSpare = null;
      if (musicWindow === window) clearMusicSession();
    });
    ctx.guardNavigation(window);
    ctx.onPreviewPainted(window, () => musicWindow === window && !musicInMiniMode);
    void window.loadURL(MUSIC_URL).catch(() => { if (!window.isDestroyed()) window.destroy(); });
    return window;
  }
  function clearMusicSession() {
    const needsRefresh = musicInTray() && (ctx.playbackOwner() !== "music" || !ctx.nowPlaying());
    closeMiniWindow();
    musicWindow = null;
    musicPayload = null;
    matchedFile = undefined;
    musicPlayback = null;
    musicInMiniMode = false;
    ctx.updatePlayback("music", null);
    if (needsRefresh) ctx.updateTray();
    publishMusic();
  }
  /** 结束播放：页面卸下播放器，窗口隐藏后留作备用。 */
  function endMusicSession(window: BrowserWindow) {
    clearMusicSession();
    if (window.isDestroyed()) return;
    window.webContents.send("music:hidden");
    if (musicSpare || !ctx.keepSpare()) { window.destroy(); return; }
    musicSpare = window;
    const park = () => { if (!window.isDestroyed() && musicSpare === window) ctx.idleRelease.park(window); };
    if (window.isFullScreen()) { window.once("leave-full-screen", park); window.setFullScreen(false); } else park();
  }
  function destroyMusic() {
    const spare = musicSpare;
    musicSpare = null;
    if (spare && !spare.isDestroyed()) spare.destroy();
    musicWindow?.destroy();
    miniPlacement = "workspace";
  }
  function openMusicWindow(payload: MusicPayload) {
    if (musicWindow) {
      const previous = musicPayload, current = musicPlayback?.file ?? previous?.file;
      if (!current || !sameMusicFile(current, payload.file) || musicPlayback?.state === "failed" ||
          previous?.playlistLabel !== payload.playlistLabel || previous?.anyFolder !== payload.anyFolder ||
          previous?.playlist.length !== payload.playlist.length ||
          !payload.playlist.every((item, index) => sameMusicFile(item, previous.playlist[index]!))) {
        matchedFile = undefined;
        musicPayload = payload;
        musicWindow.webContents.send("music:payload-changed", payload);
      }
      showMusicWindow();
      return;
    }
    const spare = musicSpare && !musicSpare.isDestroyed() ? musicSpare : null;
    musicSpare = null;
    const window = spare ?? buildMusicWindow();
    ctx.idleRelease.resume(window);
    if (spare) recenterHidden(window);
    musicWindow = window;
    musicPayload = payload;
    window.webContents.send("music:payload-changed", payload);
    if (ctx.paintedPreviews.has(window)) showMusicWindow();
  }
  function reportMusic(value: unknown) {
    if (value === null) {
      musicPlayback = null;
      ctx.updatePlayback("music", null);
      publishMusic();
      return;
    }
    if (!value || typeof value !== "object" || !musicPayload) return;
    const raw = value as Partial<MusicPlayback>;
    if (!isPreviewFile(raw.file)) return;
    const current = raw.file;
    if (!matchedFile || !sameMusicFile(matchedFile, current)) {
      matchedFile = sameMusicFile(musicPayload.file, current) ? musicPayload.file
        : musicPayload.playlist.find(file => sameMusicFile(file, current));
    }
    const original = matchedFile;
    if (!original) return;
    const { duration, currentTime, state } = raw;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 ||
        typeof currentTime !== "number" || !Number.isFinite(currentTime) || currentTime < 0 ||
        !state || !["loading", "ready", "buffering", "failed"].includes(state)) return;
    // 文件身份来自启动窗口所用的清单。封面颜色只接收取样器输出的整数 RGB，随播放状态在内存中转发。
    const tint = typeof raw.coverTint === "string" ? /^rgb\((\d{1,3}) (\d{1,3}) (\d{1,3})\)$/.exec(raw.coverTint) : null;
    musicPlayback = {
      file: original, state, duration, currentTime: duration ? Math.min(currentTime, duration) : 0,
      playing: raw.playing === true, canNavigate: raw.canNavigate === true,
      mode: isMusicMode(raw.mode) ? raw.mode : undefined,
      volume: isVolumeLevel(raw.volume?.level) && typeof raw.volume?.muted === "boolean"
        ? { level: raw.volume.level, muted: raw.volume.muted } : undefined,
      lyric: typeof raw.lyric === "string" ? raw.lyric.slice(0, 500) : undefined,
      speed: typeof raw.speed === "number" && Number.isFinite(raw.speed) && raw.speed >= 0 ? raw.speed : undefined,
      coverTint: tint && tint[0] === raw.coverTint && tint.slice(1).every(channel => Number(channel) <= 255) ? tint[0] : undefined,
    };
    const name = original.key.split("/").at(-1)?.replace(/\.[^.]+$/, "") || original.key;
    const title = typeof original.media?.title === "string" ? original.media.title.trim() : "";
    ctx.updatePlayback("music", {
      title: (title || name).slice(0, 80), artist: typeof original.media?.artist === "string" ? original.media.artist.slice(0, 60) : "",
      playing: musicPlayback.playing, canNavigate: musicPlayback.canNavigate, failed: state === "failed",
      muted: musicPlayback.volume && (musicPlayback.volume.muted || musicPlayback.volume.level === 0),
    });
    // 只有显示进度的窗口需要每次上报。切换停靠方式时仍主动同步两端。
    if (playbackSummary() !== publishedSummary || (musicInMiniMode && !musicInTray() && !miniWindow)) publishMusic();
    else miniWindow?.webContents.send("music:changed", musicState());
  }

  const fromMusic = (event: IpcMainInvokeEvent) =>
    event.sender === musicWindow?.webContents && event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === MUSIC_URL && ctx.fromDesktop(event);

  /** 注册音乐与置顶小窗的 IPC：来源校验由主进程提供。 */
  function register(guards: MusicGuards) {
    ipcMain.handle("music:open", (event, value: unknown) => {
      if (!guards.fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = value && typeof value === "object" ? value as Partial<MusicPayload> : {};
      if (!isPreviewFile(raw.file)) throw new Error("这个文件不能在音乐窗口中打开");
      const playlist = Array.isArray(raw.playlist) ? raw.playlist.slice(0, 20000).filter(item => isPreviewFile(item)) : [];
      const payload = { file: raw.file, playlist, anyFolder: raw.anyFolder === true,
        playlistLabel: typeof raw.playlistLabel === "string" ? raw.playlistLabel.slice(0, 256) : undefined };
      if (JSON.stringify(payload).length > 32 * 1024 * 1024) throw new Error("播放列表太大");
      openMusicWindow(payload);
    });
    const fromMini = (event: IpcMainInvokeEvent) =>
      event.sender === miniWindow?.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === MINI_URL && ctx.fromDesktop(event);
    ipcMain.handle("music:payload", event => fromMusic(event) ? musicPayload : null);
    ipcMain.handle("music:state", event => guards.fromWorkspace(event) || fromMini(event) ? musicState() : null);
    ipcMain.handle("music:show", event => { if (guards.fromWorkspace(event) || fromMini(event)) showMusicWindow(); });
    ipcMain.handle("music:close", event => { if (guards.fromWorkspace(event) || fromMusic(event) || fromMini(event)) musicWindow?.close(); });
    ipcMain.handle("music:float", event => { if (guards.fromWorkspace(event) || fromMusic(event)) floatMusicWindow(); });
    ipcMain.handle("music:tray", event => {
      if ((guards.fromWorkspace(event) || fromMini(event)) && musicInMiniMode) moveMusicToTray();
    });
    ipcMain.handle("music:dock", event => { if (fromMini(event)) dockMusicWindow(); });
    ipcMain.handle("music:minimize", event => { if (fromMusic(event)) minimizeMusicWindow(); });
    ipcMain.handle("music:toggle-maximize", event => {
      if (musicWindow && fromMusic(event)) ctx.toggleWindowMaximize(musicWindow);
    });
    ipcMain.handle("music:report", (event, value: unknown) => { if (fromMusic(event)) reportMusic(value); });
    ipcMain.handle("music:control", (event, value: unknown) => {
      if (!(guards.fromWorkspace(event) || fromMini(event)) || !musicWindow || !value || typeof value !== "object") return;
      const { action, mode, time, level } = value as { action?: unknown; mode?: unknown; time?: unknown; level?: unknown };
      if (action === "mode" && isMusicMode(mode)) musicWindow.webContents.send("music:control", { action, mode });
      else if (action === "seek" && typeof time === "number" && Number.isFinite(time) && musicPlayback?.duration)
        musicWindow.webContents.send("music:control", { action, time: Math.max(0, Math.min(musicPlayback.duration, time)) });
      else if (action === "volume" && isVolumeLevel(level)) musicWindow.webContents.send("music:control", { action, level });
      else if (action === "toggle" || action === "next" || action === "previous" || action === "retry" || action === "toggleMute")
        musicWindow.webContents.send("music:control", { action });
    });
  }

  return {
    window: () => musicWindow,
    owns: fromMusic,
    /** 隐藏着等待复用的备用窗口（参与空闲回收）。 */
    spare: () => musicSpare,
    /** 播放器收在菜单栏（托盘）里。 */
    inTray: musicInTray,
    show: showMusicWindow,
    dock: dockMusicWindow,
    moveToTray: moveMusicToTray,
    close: () => musicWindow?.close(),
    /** 向正在播放的窗口发送控制。 */
    control: (message: { action: string }) => musicWindow?.webContents.send("music:control", message),
    destroy: destroyMusic,
    /** 主窗口关闭时只销毁备用窗口，正在播放的窗口继续。 */
    destroySpare: () => { const spare = musicSpare; musicSpare = null; spare?.destroy(); },
    register,
  };
}
