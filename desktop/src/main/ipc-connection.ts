/** 服务器连接、网络代理与平台账号的接口。 */
import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from "electron";
import { normalizeProxy, normalizeServer, saveConfig, type AppConfig } from "../config.js";
import { Accounts } from "../accounts.js";
import { CookieJar } from "../cookies.js";
import { Connectivity, OfflineShelf } from "../offline.js";
import { type DesktopLink } from "../links.js";
import { PlatformLogins, type PlatformSite } from "../fetcher/logins.js";
import { openPlatformLogin } from "../platform-login.js";
import { BiometricUnlock } from "../biometric.js";
import type { BiometricLogin } from "../biometric-login.js";
import { LocalStore } from "../store.js";
import { MainLog } from "../diagnostics.js";
import { CONNECTION_SHEET_TITLEBAR, DESKTOP_URL } from "./paths.js";
import type { createSettings } from "../windows/settings.js";
import type { NowPlaying, PlaybackOwner } from "./tray.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type ConnectionIpcContext = {
  readonly log: MainLog;
  config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly connectWindow: BrowserWindow | null;
  readonly store: LocalStore | null;
  readonly biometric: BiometricUnlock | null;
  readonly login: BiometricLogin | null;
  readonly cookiesJar: CookieJar | null;
  readonly accounts: Accounts | null;
  readonly detachTransfers: () => Promise<void>;
  readonly logins: PlatformLogins | null;
  readonly connectivity: Connectivity | null;
  readonly shelf: OfflineShelf | null;
  connecting: boolean;
  switchingServer: boolean;
  readyLink: DesktopLink | { kind: "conversation"; id: string } | null;
  readonly updatePlayback: (owner: PlaybackOwner, next: NowPlaying | null) => void;
  readonly updateTray: () => void;
  readonly activeProxy: AppConfig["proxy"] | null;
  readonly applyProductionProxy: (proxy: AppConfig["proxy"]) => Promise<void>;
  readonly openConnection: (parent?: BrowserWindow | null) => void;
  readonly settings: ReturnType<typeof createSettings>;
  readonly fromDesktop: (event: IpcMainInvokeEvent) => boolean;
  readonly fromConnect: (event: IpcMainInvokeEvent) => boolean;
  readonly desktopHandle: <A extends unknown[], R>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => R) => void;
  readonly leaveWorkspace: () => Promise<void>;
  readonly checkServerChange: () => void;
  readonly withProxySecret: (proxy: AppConfig["proxy"], password: unknown) => AppConfig["proxy"];
  readonly probe: (server: string, proxy: AppConfig["proxy"]) => Promise<void>;
};

export function registerConnectionIpc(ctx: ConnectionIpcContext) {
  ipcMain.handle("connect:get", event => {
    if (!ctx.fromConnect(event) && !ctx.fromDesktop(event)) throw new Error("不允许的调用");
    // 代理密码不回传给页面，只告诉它是否已保存。
    const { secret, ...proxy } = ctx.config.proxy as { secret?: string };
    return { server: ctx.config.server, proxy: { ...proxy, hasPassword: Boolean(secret) } };
  });
  // 网络代理（§6）：设置窗口单独设置，保存前用新代理测试能否连上服务器；密码只回传是否已保存。
  // 平台账号（§7.9，外壳 v31）：列出、导入 cookies.txt、清除、在应用内登录 X。Cookie 不回给页面。
  const site = (value: unknown): PlatformSite => {
    if (value !== "x" && value !== "youtube") throw new Error("不支持的平台");
    return value;
  };
  ctx.desktopHandle("platform:list", event => {
    return ctx.logins?.list() ?? [];
  });
  ctx.desktopHandle("platform:save", (event, which: unknown, text: unknown) => {
    if (typeof text !== "string" || !text.trim() || text.length > 32768) throw new Error("请提供不超过 32 KB 的 Cookie 文本或 cookies.txt");
    ctx.logins?.save(site(which), text, "import");
    return ctx.logins?.list() ?? [];
  });
  ctx.desktopHandle("platform:clear", async (event, which: unknown) => {
    await ctx.logins?.clear(site(which));
    return ctx.logins?.list() ?? [];
  });
  ctx.desktopHandle("platform:login", async (event, which: unknown) => {
    if (site(which) !== "x") throw new Error("YouTube 请从抓取脚本交接或导入 cookies.txt");
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (await openPlatformLogin(parent)) ctx.logins?.markLogin("x");
    return ctx.logins?.list() ?? [];
  });
  ctx.desktopHandle("proxy:get", event => {
    const { secret, ...proxy } = ctx.config.proxy as { secret?: string };
    return { ...proxy, hasPassword: Boolean(secret) };
  });
  ctx.desktopHandle("proxy:save", async (event, value: unknown) => {
    if (ctx.connecting) throw new Error("正在测试连接，请稍候");
    const requested = value as { mode?: unknown; rules?: unknown; password?: unknown } | undefined;
    if (requested?.mode === "fixed" && (typeof requested.rules !== "string" || !requested.rules.trim())) throw new Error("请填写代理地址");
    const proxy = ctx.withProxySecret(normalizeProxy({ ...(value as object), secret: undefined }), requested?.password);
    ctx.connecting = true;
    try {
      if (ctx.config.server) await ctx.probe(ctx.config.server, proxy);
      if (JSON.stringify(proxy) !== JSON.stringify(ctx.activeProxy)) await ctx.applyProductionProxy(proxy);
      ctx.config = { ...ctx.config, proxy };
      saveConfig(ctx.config);
    } finally {
      ctx.connecting = false;
    }
    ctx.connectivity?.report(true);
    ctx.log.write("info", `网络代理已改为 ${proxy.mode}`);
    const { secret, ...view } = proxy as { secret?: string };
    return { ...view, hasPassword: Boolean(secret) };
  });
  ctx.desktopHandle("connect:open", event => {
    ctx.openConnection(BrowserWindow.fromWebContents(event.sender));
  });
  ipcMain.handle("connect:cancel", event => {
    if (!ctx.fromConnect(event)) throw new Error("不允许的调用");
    if (event.sender === ctx.connectWindow?.webContents) ctx.connectWindow.close();
  });
  ipcMain.on("connect:fit-editor", (event, preferredHeight: unknown, viewportHeight: unknown) => {
    const window = ctx.connectWindow;
    if (!window || event.sender !== window.webContents || !ctx.fromConnect(event)) return;
    if (typeof preferredHeight !== "number" || !Number.isInteger(preferredHeight) || preferredHeight < 180 || preferredHeight > 1600) return;
    if (typeof viewportHeight !== "number" || !Number.isInteger(viewportHeight) || viewportHeight <= 0) return;
    const bounds = window.getBounds(), content = window.getContentBounds();
    const { workArea } = screen.getDisplayMatching(bounds);
    // AppKit 的附属窗口刚显示时，原生内容区与页面可视区可能暂时不同步。
    const sheetTitlebar = process.platform === "darwin" && bounds.height - viewportHeight === CONNECTION_SHEET_TITLEBAR ? CONNECTION_SHEET_TITLEBAR : 0;
    const frameHeight = Math.max(0, bounds.height - content.height, sheetTitlebar);
    const height = Math.min(preferredHeight + frameHeight, workArea.height);
    if (height !== bounds.height) {
      // 正常展开时固定上沿，只有窗口底部会超出工作区时才上移。
      const y = Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - height));
      window.setBounds({ y, height });
    }
  });
  ipcMain.handle("connect:save", async (event, value: { server?: unknown; proxy?: unknown }) => {
    if (!ctx.fromConnect(event)) throw new Error("不允许的调用");
    if (ctx.connecting) throw new Error("正在测试连接，请稍候");
    const server = normalizeServer(value?.server);
    const first = !ctx.config.server, changing = !first && server !== ctx.config.server;
    if (changing) ctx.checkServerChange();
    const requestedProxy = value?.proxy as { mode?: unknown; rules?: unknown; password?: unknown } | undefined;
    if (requestedProxy?.mode === "fixed" && (typeof requestedProxy.rules !== "string" || !requestedProxy.rules.trim())) throw new Error("请填写代理地址");
    const proxy = ctx.withProxySecret(normalizeProxy({ ...(value?.proxy as object), secret: undefined }), requestedProxy?.password);
    ctx.connecting = true;
    let appliedProxy = false;
    try {
      await ctx.probe(server, proxy);
      if (changing) ctx.checkServerChange();
      if (JSON.stringify(proxy) !== JSON.stringify(ctx.activeProxy)) {
        appliedProxy = true;
        await ctx.applyProductionProxy(proxy);
      }
      if (changing) {
        ctx.checkServerChange();
        void ctx.logins?.clear();
        await ctx.leaveWorkspace();
        ctx.checkServerChange();
        ctx.biometric?.disable();
        ctx.login?.clear();
        ctx.shelf?.forgetRecords();
        await ctx.detachTransfers();
        await ctx.store?.logout();
        await ctx.accounts?.clear();
        await ctx.cookiesJar?.clear();
      }
      const next = { ...ctx.config, server, proxy };
      saveConfig(next);
      if (changing) {
        ctx.settings.destroy();
        ctx.readyLink = null;
        ctx.updatePlayback("workspace", null);
      }
      ctx.config = next;
      if (changing) ctx.updateTray();
    } catch (error) {
      if (appliedProxy) await ctx.applyProductionProxy(ctx.config.proxy).catch(() => ctx.log.write("warn", "恢复原代理设置失败"));
      if (ctx.switchingServer) { ctx.switchingServer = false; void ctx.win?.loadURL(DESKTOP_URL); }
      throw error;
    } finally {
      ctx.connecting = false;
      ctx.switchingServer = false;
    }
    ctx.connectivity?.report(true);
    ctx.connectWindow?.close();
    if (first || changing) void ctx.win?.loadURL(DESKTOP_URL);
    return { server };
  });
}
