/** 窗口外观与尺寸：预览区域、最大化状态、首帧显示、标题栏按钮与系统强调色。 */
import { BrowserWindow, nativeTheme, screen, systemPreferences } from "electron";
import { idleWindowTimers } from "../resource-usage.js";
import { previewBounds } from "../video-size.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type WindowStyleContext = {
  readonly win: BrowserWindow | null;
  readonly idleWindows: () => BrowserWindow[];
};

export function createWindowStyle(ctx: WindowStyleContext) {

  // 隐藏的查看器可能来自另一块屏幕。主窗口位置或尺寸变化后，重开时重新布局。
  const previewAreas = new WeakMap<BrowserWindow, Electron.Rectangle>();
  function previewArea() {
    const display = ctx.win && !ctx.win.isDestroyed() ? screen.getDisplayMatching(ctx.win.getBounds()) : screen.getPrimaryDisplay();
    const work = display.workArea;
    if (!ctx.win || ctx.win.isDestroyed()) return work;
    const bounds = ctx.win.getContentBounds();
    const width = Math.max(1, Math.min(bounds.width, work.width));
    const height = Math.max(1, Math.min(bounds.height, work.height));
    const x = Math.max(work.x, Math.min(bounds.x, work.x + work.width - width));
    const y = Math.max(work.y, Math.min(bounds.y, work.y + work.height - height));
    return { x, y, width, height };
  }
  function samePreviewArea(window: BrowserWindow, area: Electron.Rectangle) {
    const old = previewAreas.get(window);
    return old && old.x === area.x && old.y === area.y && old.width === area.width && old.height === area.height &&
      screen.getDisplayMatching(window.getBounds()).id === screen.getDisplayMatching(area).id;
  }
  function refitHiddenPreview(window: BrowserWindow) {
    if (window.isVisible() || window.isMaximized() || window.isFullScreen() || window.isMinimized()) return;
    const area = previewArea();
    const bounds = window.getBounds();
    if (samePreviewArea(window, area) && bounds.width <= area.width && bounds.height <= area.height) return;
    window.setBounds(previewBounds(area));
    previewAreas.set(window, area);
  }

  /** 图片与播放窗口固定深色；文档窗口（themed）跟随明暗，底色对应 --bg-side。 */
  function readerBackground() { return nativeTheme.shouldUseDarkColors ? "#151A21" : "#ECF1F8"; }
  function previewWindowAppearance(themed = false) {
    const backgroundColor = themed ? readerBackground() : "#111216";
    if (process.platform === "darwin") return { backgroundColor, titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } };
    if (process.platform === "win32") return { backgroundColor, titleBarStyle: "hidden" as const, titleBarOverlay: overlay(!themed) };
    return { backgroundColor };
  }

  // macOS 退出全屏动画开始时 isFullScreen() 就会变为 false，此时放大窗口仍会被系统还原。
  const fullscreenPreviews = new WeakSet<BrowserWindow>();
  function toggleWindowMaximize(window: BrowserWindow) {
    const apply = () => {
      if (window.isDestroyed() || !window.isVisible()) return;
      if (window.isMaximized()) window.unmaximize(); else window.maximize();
    };
    if (window.isFullScreen() || fullscreenPreviews.has(window)) {
      window.once("leave-full-screen", apply);
      if (window.isFullScreen()) window.setFullScreen(false);
    } else apply();
  }

  function watchMaximized(window: BrowserWindow) {
    // macOS 直接改变窗口尺寸时可能只有 resize，状态变化时才通知页面。
    let maximized = window.isMaximized();
    const syncMaximized = () => {
      const next = window.isMaximized();
      if (next === maximized) return;
      maximized = next;
      window.webContents.send("preview:maximized", next);
    };
    window.on("maximize", syncMaximized);
    window.on("unmaximize", syncMaximized);
    window.on("resize", syncMaximized);
    window.on("leave-full-screen", syncMaximized);
  }

  const idleRelease = idleWindowTimers(window => ctx.idleWindows().includes(window));
  // ready-to-show 只触发一次，之后页面加载子资源时 isLoading() 仍可能为真，不能再次等待首帧。
  const paintedPreviews = new WeakSet<BrowserWindow>();
  function onPreviewPainted(window: BrowserWindow, show: () => boolean) {
    window.on("enter-full-screen", () => fullscreenPreviews.add(window));
    window.on("leave-full-screen", () => fullscreenPreviews.delete(window));
    window.once("ready-to-show", () => {
      paintedPreviews.add(window);
      if (show()) { window.show(); window.focus(); }
    });
  }

  function overlay(fixedDark = false) {
    const dark = fixedDark || nativeTheme.shouldUseDarkColors;
    return { color: "#00000000", symbolColor: dark ? "#EDF0F6" : "#20252E", height: 48 };
  }
  /** 窗口首帧与内容区同色（desktop/DESIGN.md 的 --bg）。 */
  /** 工作区、设置与连接窗口的底色（桌面令牌 --bg-side）；确认窗口用内容面的颜色（--bg）。 */
  function windowBackground() { return nativeTheme.shouldUseDarkColors ? "#151A21" : "#ECF1F8"; }
  function dialogBackground() { return nativeTheme.shouldUseDarkColors ? "#1D232D" : "#FFFFFF"; }

  /** 系统强调色：macOS／Windows 返回 RRGGBBAA，只取前 6 位。 */
  function accent(): string | null {
    if (process.platform !== "darwin" && process.platform !== "win32") return null;
    try {
      const value = systemPreferences.getAccentColor();
      return /^[0-9a-f]{6}/i.test(value) ? "#" + value.slice(0, 6).toUpperCase() : null;
    } catch {
      return null;
    }
  }

  function broadcastAccent() {
    const color = accent();
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("shell:accent", color);
  }

  return {
    previewAreas,
    previewArea,
    samePreviewArea,
    refitHiddenPreview,
    readerBackground,
    previewWindowAppearance,
    toggleWindowMaximize,
    watchMaximized,
    idleRelease,
    paintedPreviews,
    onPreviewPainted,
    overlay,
    windowBackground,
    dialogBackground,
    accent,
    broadcastAccent,
  };
}
