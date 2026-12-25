/**
 * 设置窗口（docs/desktop-client-design.md §5.5、§6，preload v32）：从 main.ts 拆出。
 */
import { BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { WindowContext } from "./context.js";

export type SettingsContext = Pick<WindowContext, "session" | "preload" | "desktopUrl" | "quitting" | "guardNavigation" | "idleRelease"> & {
  switchingServer(): boolean;
  /** 已设置服务器地址；没有时打开设置改为显示主窗口（连接页）。 */
  connected(): boolean;
  showMain(): void;
  overlay(): Electron.TitleBarOverlay;
  windowBackground(): string;
};

/** 设置窗口首帧迟迟没画出来时，最多等这么久就先显示窗口。 */
const SHOW_FALLBACK_MS = 1200;

export function createSettings(ctx: SettingsContext) {
  // 设置窗口（§5.5、§6）：独立窗口，同一个桌面页面加 ?window=settings；只开一个。
  // 设置窗口关闭后短时复用，重开时取消回收。
  // 打开时页面收到 settings:shown 并重新读取当前分区。退出登录、更换服务器与主窗口关闭时销毁。
  let settingsWindow: BrowserWindow | null = null;
  let settingsIdle = false;
  function destroySettings() {
    const window = settingsWindow;
    settingsWindow = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
  function openSettings(section?: string) {
    if (ctx.switchingServer()) return;
    if (!ctx.connected()) { ctx.showMain(); return; }
    if (settingsWindow) {
      ctx.idleRelease.resume(settingsWindow);
      settingsIdle = false;
      const contents = settingsWindow.webContents;
      if (section) contents.send("shell:command", `settings:${section}`);
      if (!settingsWindow.isVisible()) contents.send("shell:command", "settings:shown");
      // 页面还没画出来时用户又点了设置：先显示窗口（背景色与页面一致），不能一直无响应。
      settingsWindow.show(); settingsWindow.focus();
      return;
    }

    const mac = process.platform === "darwin", windows = process.platform === "win32";
    const window = settingsWindow = new BrowserWindow({
      width: 900, height: 740, minWidth: 680, minHeight: 460, show: false, title: "设置", fullscreenable: false,
      ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } } : {}),
      ...(windows ? { titleBarStyle: "hidden" as const, titleBarOverlay: ctx.overlay() } : {}),
      backgroundColor: ctx.windowBackground(),
      webPreferences: { session: ctx.session(), preload: ctx.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    settingsIdle = false;
    const reveal = () => {
      if (settingsWindow !== window || window.isDestroyed() || settingsIdle || window.isVisible()) return;
      window.show();
    };
    // 正常情况下等首帧再显示，避免白屏闪一下；网络慢、页面迟迟画不出来时最多等这么久就先显示窗口。
    const fallback = setTimeout(reveal, SHOW_FALLBACK_MS);
    window.once("ready-to-show", () => {
      clearTimeout(fallback);
      reveal();
    });
    window.on("close", event => {
      if (ctx.quitting() || settingsWindow !== window) return;
      event.preventDefault();
      settingsIdle = true;
      ctx.idleRelease.park(window);
      window.webContents.send("shell:command", "settings:hidden");
    });
    window.on("closed", () => { clearTimeout(fallback); if (settingsWindow === window) settingsWindow = null; });
    window.webContents.on("render-process-gone", () => window.destroy());
    ctx.guardNavigation(window);
    void window.loadURL(ctx.desktopUrl + "?window=settings" + (section ? `#${encodeURIComponent(section)}` : ""))
      .catch(() => { if (!window.isDestroyed()) window.destroy(); });
  }

  return {
    open: openSettings,
    destroy: destroySettings,
    window: () => settingsWindow,
    /** 关闭后隐藏着等待复用的设置窗口（参与空闲回收）。 */
    idle: () => settingsIdle ? settingsWindow : null,
    /** 向设置页面发送命令（preload 的 onCommand）。 */
    send: (command: string) => settingsWindow?.webContents.send("shell:command", command),
    /** 调用来自设置窗口的主框架。 */
    owns: (event: IpcMainInvokeEvent) => !!settingsWindow && event.sender === settingsWindow.webContents && event.senderFrame === event.sender.mainFrame,
  };
}
