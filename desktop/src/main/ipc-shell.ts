/** 工作区通用接口：待同步操作、链接、在线状态、通知、剪贴板与右键菜单。 */
import { BrowserWindow, clipboard, ipcMain, Menu, Notification, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from "electron";
import { type AppConfig, type NotifyKind } from "../config.js";
import { Connectivity } from "../offline.js";
import { PendingQueue } from "../pending.js";
import { sameServer, type DesktopLink } from "../links.js";
import { APP_ORIGIN } from "../gateway.js";
import { CONNECT_URL, DIAGNOSE_URL } from "./paths.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type ShellIpcContext = {
  readonly config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly connectivity: Connectivity | null;
  readonly pending: PendingQueue | null;
  readonly activeServer: () => string | null;
  readyLink: DesktopLink | { kind: "conversation"; id: string } | null;
  readonly grabberLink: { link: Extract<DesktopLink, { kind: "download" }>; until: number } | null;
  grabberSupported: boolean;
  readonly clearGrabberLink: () => void;
  clipOffer: { url: string; direct: boolean } | null;
  readonly showWindow: () => void;
  readonly notifyAllowed: (kind: NotifyKind) => boolean;
  readonly accent: () => string | null;
  readonly openOnServer: (url: URL) => void;
  readonly fromDesktop: (event: IpcMainInvokeEvent) => boolean;
  readonly desktopHandle: <A extends unknown[], R>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => R) => void;
  readonly command: (id: string) => void;
};

export function registerShellIpc(ctx: ShellIpcContext) {
  ctx.desktopHandle("pending:list", event => {
    return ctx.pending?.list() ?? [];
  });
  ipcMain.handle("pending:retry", async (event, id: unknown) => {
    if (!ctx.fromDesktop(event) || typeof id !== "string") throw new Error("不允许的调用");
    await ctx.pending?.retry(id);
  });
  ipcMain.handle("pending:discard", async (event, id: unknown) => {
    if (!ctx.fromDesktop(event) || typeof id !== "string") throw new Error("不允许的调用");
    await ctx.pending?.discard(id);
  });
  ctx.desktopHandle("shell:take-clipboard", event => {
    const offer = ctx.clipOffer;
    ctx.clipOffer = null;
    return offer;
  });
  ctx.desktopHandle("shell:take-link", (event, supportsDownloadHandoff: unknown) => {
    if (supportsDownloadHandoff === true && event.sender === ctx.win?.webContents && event.senderFrame === event.sender.mainFrame) {
      ctx.grabberSupported = true;
      if (ctx.grabberLink) {
        const { link, until } = ctx.grabberLink;
        ctx.clearGrabberLink();
        if (Date.now() < until && sameServer(link.server, ctx.activeServer())) {
          if (ctx.readyLink) setImmediate(() => ctx.win?.webContents.send("shell:link-available"));
          return link;
        }
      }
    }
    if (ctx.readyLink?.kind === "conversation" && event.sender !== ctx.win?.webContents) return null;
    const link = ctx.readyLink;
    ctx.readyLink = null;
    return link;
  });
  ctx.desktopHandle("shell:online", event => {
    return ctx.connectivity?.online ?? true;
  });
  ctx.desktopHandle("shell:reconnect", event => {
    ctx.connectivity?.check();
  });
  ctx.desktopHandle("shell:accent", event => {
    return ctx.accent();
  });
  ipcMain.on("connect:initial-accent", event => {
    const url = event.senderFrame?.url;
    const localPage = event.senderFrame === event.sender.mainFrame && (url === CONNECT_URL || url === DIAGNOSE_URL);
    event.returnValue = localPage ? ctx.accent() : null;
  });
  ctx.desktopHandle("shell:open-on-server", (event, value: unknown) => {
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) throw new Error("地址不正确");
    ctx.openOnServer(new URL(value, APP_ORIGIN));
  });
  // 系统通知（§6「通知」）：由桌面界面在窗口不在前台时请求；点击后显示窗口并执行 command（如 go:uploads）。
  ctx.desktopHandle("shell:notify", (event, value: { title?: unknown; body?: unknown; command?: unknown }) => {
    if (!Notification.isSupported()) return false;
    const title = typeof value?.title === "string" ? value.title.slice(0, 80) : "Tessera";
    const body = typeof value?.body === "string" ? value.body.slice(0, 200) : "";
    const target = typeof value?.command === "string" && /^[a-z]+:[A-Za-z]+$/.test(value.command) ? value.command : null;
    const kind = (value as { kind?: unknown })?.kind;
    if (typeof kind === "string" && kind in ctx.config.general.notify && !ctx.notifyAllowed(kind as NotifyKind)) return false;
    const notification = new Notification({ title, body, silent: false });
    notification.on("click", () => { ctx.showWindow(); if (target) ctx.command(target); });
    notification.show();
    return true;
  });
  // 写剪贴板（§7.8）：助手在完全访问下复制文本时，窗口可能不在前台，页面的剪贴板接口会失败，改由主进程写入。只写不读。
  ctx.desktopHandle("shell:clipboard", (event, value: unknown) => {
    if (typeof value !== "string" || !value || value.length > 10000) throw new Error("复制的文本需要 1–10000 个字符");
    clipboard.writeText(value);
  });
  ctx.desktopHandle("shell:context-menu", (event, value: unknown, anchor: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || !Array.isArray(value)) return null;
    return new Promise<string | null>(resolve => {
      let chosen: string | null = null;
      // 二级菜单只展开一层；accelerator 只显示快捷键，不注册（快捷键由页面自己处理）。
      const build = (list: unknown[], depth: number): MenuItemConstructorOptions[] => list.slice(0, 60).map((raw): MenuItemConstructorOptions => {
        const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        if (item.separator) return { type: "separator" };
        const label = String(item.label ?? "").slice(0, 80);
        if (depth === 0 && Array.isArray(item.submenu)) return { label, enabled: item.enabled !== false, submenu: build(item.submenu, 1) };
        const accelerator = typeof item.accelerator === "string" && /^[\w+,]{1,40}$/.test(item.accelerator) ? item.accelerator : undefined;
        return {
          label, enabled: item.enabled !== false,
          ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
          ...(typeof item.checked === "boolean" ? { type: "checkbox" as const, checked: item.checked } : {}),
          click: () => { chosen = String(item.id ?? ""); },
        };
      });
      const items = build(value, 0);
      const menu = Menu.buildFromTemplate(items);
      const options: Electron.PopupOptions = { window, callback: () => resolve(chosen) };
      if (anchor && typeof anchor === "object" && items.length) {
        const { x, bottom } = anchor as { x?: unknown; bottom?: unknown };
        if (typeof x === "number" && Number.isFinite(x) && typeof bottom === "number" && Number.isFinite(bottom)) {
          const zoom = event.sender.getZoomFactor();
          const bounds = window.getContentBounds();
          options.x = Math.max(0, Math.min(bounds.width, Math.round(x * zoom)));
          const anchorBottom = Math.min(bounds.height, Math.round(bottom * zoom));
          // 原生弹出接口只接收左上角。按系统菜单的常规行高计算偏移，
          // 避免 AppKit 为对齐而预选某个操作，最终由系统处理边缘避让。
          const mac = process.platform === "darwin";
          const rowHeight = mac ? 24 : 28, separatorHeight = mac ? 12 : 17, insets = mac ? 4 : 12;
          const height = items.reduce((total, item) => total + (item.type === "separator" ? separatorHeight : rowHeight), insets);
          options.y = Math.max(0, anchorBottom - height);
        }
      }
      // click 在 callback 之前触发，所以关闭时已经知道选了哪一项。
      menu.popup(options);
    });
  });
}
