import { BrowserWindow, nativeTheme, screen } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
type Notice = { label: string; message: string; percent?: number; tone: "busy" | "success" | "error" | "idle" };

/** 一次文件外链操作只占一行。共用一个不激活、不拦截鼠标的提示窗，最后一条消失即销毁。 */
export class ImageFeedback {
  private window?: BrowserWindow;
  private rows = new Map<string, Notice>();
  private timers = new Map<string, NodeJS.Timeout>();

  show(id: string, notice: Notice) {
    const old = this.rows.get(id);
    if (old?.message === notice.message && old.percent === notice.percent && old.tone === notice.tone) return;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    if (notice.tone !== "busy") this.rows.delete(id);
    this.rows.set(id, notice);
    if (notice.tone !== "busy") {
      this.timers.set(id, setTimeout(() => {
        this.rows.delete(id);
        this.timers.delete(id);
        this.render();
      }, notice.tone === "error" ? 6500 : 3500));
    }
    this.render();
  }

  clear() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.rows.clear();
    this.window?.destroy();
    this.window = undefined;
  }

  private render() {
    if (!this.rows.size) { this.clear(); return; }
    const rows = [...this.rows.values()].slice(-3);
    const width = 320, height = rows.length * 70;
    if (!this.window) {
      const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      const win = this.window = new BrowserWindow({
        x: area.x + area.width - width - 16, y: area.y + 16, width, height,
        show: false, frame: false, focusable: false, skipTaskbar: true, resizable: false, fullscreenable: false,
        alwaysOnTop: true, ...(process.platform === "darwin" ? { type: "panel" } : {}),
        webPreferences: { preload: path.join(here, "../image-feedback-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      win.setIgnoreMouseEvents(true);
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", event => event.preventDefault());
      win.once("closed", () => { if (this.window === win) this.window = undefined; });
      win.once("ready-to-show", () => { if (this.window === win) win.showInactive(); });
      void win.loadFile(path.join(here, "../../connect/image-feedback.html")).then(() => {
        if (this.window === win) this.render();
      }).catch(() => { if (!win.isDestroyed()) win.destroy(); });
      return;
    }
    if (this.window.getBounds().height !== height) this.window.setSize(width, height);
    if (!this.window.webContents.isLoadingMainFrame()) this.window.webContents.send("image-host:feedback", rows, nativeTheme.shouldUseDarkColors);
  }
}
