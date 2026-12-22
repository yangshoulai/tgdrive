import { BrowserWindow, nativeTheme } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const WIDTH = 408, MAX_HEIGHT = 560;
/** macOS 的附属窗口（没有标题栏也一样）在显示时会矮一行标题栏，先补上。 */
const SHEET_TITLEBAR = 32;

/** items 是需要用户核对的具体内容（范围、查询、片段），与说明分开显示，只当作纯文本。 */
export type Question = { title: string; detail: string; items?: { label: string; text: string }[]; accept?: string };

/**
 * 由主进程发起并接收结果的确认框，外观与应用里的弹框一致。
 * 用于不能由页面代为同意的操作（助手读取本机内容）：独立的本地页面没有脚本，也不带桌面桥，
 * 结果只从这个窗口自己的通道取，工作区页面既看不到也点不了它。
 */
export class ConfirmWindow {
  constructor(private options: { parent: () => BrowserWindow | null; accent: () => string | null; background: () => string; visible?: boolean }) {}
  /** 正在显示的窗口，自检用。 */
  current?: BrowserWindow;

  ask(question: Question, signal?: AbortSignal): Promise<boolean> {
    const parent = this.options.parent();
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const win = this.current = new BrowserWindow({
        ...(parent && !parent.isDestroyed() ? { parent, modal: true } : {}),
        width: WIDTH, height: 200, useContentSize: true, show: false, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
        title: "需要确认", backgroundColor: this.options.background(),
        webPreferences: { preload: path.join(here, "../confirm-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      let answer = false;
      const finish = (value: boolean) => { answer = value; if (!win.isDestroyed()) win.destroy(); };
      const abort = () => finish(false);
      const theme = () => { if (!win.isDestroyed()) win.webContents.send("confirm:theme", nativeTheme.shouldUseDarkColors); };
      signal?.addEventListener("abort", abort, { once: true });
      nativeTheme.on("updated", theme);
      win.once("closed", () => {
        signal?.removeEventListener("abort", abort); nativeTheme.off("updated", theme);
        if (this.current === win) this.current = undefined;
        resolve(answer);
      });
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", event => event.preventDefault());
      win.webContents.once("render-process-gone", () => finish(false));
      win.webContents.ipc.once("confirm:answer", (_event, value: unknown) => finish(value === true));
      win.webContents.ipc.once("confirm:size", (_event, height: unknown) => {
        if (typeof height === "number" && height > 0) win.setContentSize(WIDTH, Math.min(MAX_HEIGHT, Math.ceil(height)) + (process.platform === "darwin" && win.isModal() ? SHEET_TITLEBAR : 0));
        if (this.options.visible !== false) win.show();
      });
      void win.loadFile(path.join(here, "../../connect/confirm.html")).then(async () => {
        // 强调色的换算与桌面界面共用同一份代码（build-connect.mjs 生成）。
        await win.webContents.executeJavaScript(`for (const [k, v] of accentProperties(${JSON.stringify(this.options.accent())})) document.documentElement.style.setProperty(k, v);`).catch(() => undefined);
        if (!win.isDestroyed()) win.webContents.send("confirm:show", question, nativeTheme.shouldUseDarkColors);
      }).catch(() => finish(false));
    });
  }
}
