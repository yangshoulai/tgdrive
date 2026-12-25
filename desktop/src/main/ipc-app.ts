/** 应用设置、更新、诊断与资源占用的接口。 */
import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import { normalizeGeneral, normalizeImageHost, saveConfig, type AppConfig } from "../config.js";
import { type DesktopLink } from "../links.js";
import { IndexController } from "../indexing/controller.js";
import { LocalStore } from "../store.js";
import { Transfers } from "../transfers.js";
import { ImageHost } from "../image-host.js";
import { memoryDetails, resourceUsage } from "../resource-usage.js";
import { performanceSnapshot } from "../performance.js";
import { UpdateChecker, type ReleaseInfo } from "../update.js";
import { UpdateInstaller } from "../installer.js";
import type { createSettings } from "../windows/settings.js";
import type { InstallState } from "../installer.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type AppIpcContext = {
  config: AppConfig;
  readonly updates: UpdateChecker | null;
  readonly installer: UpdateInstaller | null;
  readonly win: BrowserWindow | null;
  readonly store: LocalStore | null;
  coverSample: { at: number; reading: number; waiting: number; painting: number } | undefined;
  readonly transfers: Transfers | null;
  readonly indexController: IndexController | null;
  readonly applySync: () => Promise<void>;
  readonly imageHost: ImageHost | null;
  readyLink: DesktopLink | { kind: "conversation"; id: string } | null;
  readonly showWindow: () => void;
  readonly quitting: boolean;
  readonly openConnection: (parent?: BrowserWindow | null) => void;
  readonly settings: ReturnType<typeof createSettings>;
  readonly idleWindows: () => BrowserWindow[];
  readonly applyGeneral: () => void;
  readonly publicGeneral: (includeHost?: boolean, workspace?: boolean) => object;
  readonly updateState: () => { install: InstallState | null; checking: boolean; checkedAt: number | null; error: string | null; available: ReleaseInfo | null; } | null;
  readonly prepareUpdate: (release: ReleaseInfo, announce: boolean) => Promise<void>;
  readonly installUpdate: () => Promise<boolean>;
  readonly exportDiagnostics: (parent: BrowserWindow | null) => Promise<boolean>;
  readonly resetApp: (parent: BrowserWindow | null) => Promise<boolean>;
  readonly fromDesktop: (event: IpcMainInvokeEvent) => boolean;
  readonly desktopHandle: <A extends unknown[], R>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => R) => void;
  readonly fromWorkspace: (event: IpcMainInvokeEvent) => boolean;
  readonly command: (id: string) => void;
};

export function registerAppIpc(ctx: AppIpcContext) {
  // 内存明细与释放：主窗口状态栏和设置窗口「性能与诊断」都可以打开（设置窗口自身可见，不在空闲窗口里）。
  const fromMemoryPanel = (event: IpcMainInvokeEvent) =>
    (ctx.fromWorkspace(event) && !!ctx.win?.isVisible() && !ctx.win.isMinimized()) || (ctx.fromDesktop(event) && ctx.settings.owns(event));
  ipcMain.handle("app:memory-details", event => {
    if (!fromMemoryPanel(event) || !ctx.config.general.showResourceUsage) return null;
    return memoryDetails(app.getAppMetrics(), BrowserWindow.getAllWindows(), ctx.idleWindows());
  });
  ipcMain.handle("app:release-memory", event => {
    if (!fromMemoryPanel(event) || ctx.quitting || !ctx.config.general.showResourceUsage)
      throw new Error("请回到主窗口后再释放内存");
    const idle = ctx.idleWindows();
    for (const window of idle) window.destroy();
    ctx.indexController?.releaseMemory();
    // 从设置窗口释放时，主窗口的目录快照、封面与图片缓存由它自己清理。
    if (!ctx.fromWorkspace(event) && ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send("shell:command", "memory:release");
    return idle.length;
  });
  ipcMain.on("diagnostics:covers", (event, data) => {
    if (!ctx.win || event.sender !== ctx.win.webContents || event.senderFrame !== event.sender.mainFrame || !data) return;
    const { reading, waiting, painting } = data;
    if ([reading, waiting, painting].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000))
      ctx.coverSample = { at: Date.now(), reading, waiting, painting };
  });
  ipcMain.handle("app:performance", event => {
    if (!ctx.fromDesktop(event) || !ctx.settings.owns(event))
      throw new Error("请在设置窗口查看性能");
    if (ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send("shell:command", "performance:covers");
    const covers = ctx.coverSample && Date.now() - ctx.coverSample.at < 7000 ? ctx.coverSample : null;
    return { ...performanceSnapshot(), covers, disk: ctx.store?.counters() ?? [0, 0], ...resourceUsage(app.getAppMetrics()), rates: ctx.transfers?.rates() ?? { download: 0, upload: 0 }, active: ctx.transfers?.activeCount() ?? 0 };
  });
  ipcMain.handle("app:resource-usage", event => {
    if (!ctx.fromWorkspace(event) || !ctx.win) throw new Error("不允许的调用");
    if (!ctx.config.general.showResourceUsage || !ctx.win.isVisible() || ctx.win.isMinimized()) return null;
    return resourceUsage(app.getAppMetrics());
  });
  ctx.desktopHandle("app:settings", event => {
    return ctx.publicGeneral(ctx.settings.owns(event), ctx.fromWorkspace(event));
  });
  ctx.desktopHandle("app:update-settings", (event, value: unknown) => {
    const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    if (raw.imageHost) {
      if (!ctx.settings.owns(event) || !ctx.imageHost) throw new Error("请登录后设置文件外链");
      ctx.imageHost.configure(normalizeImageHost({ ...ctx.imageHost.config, ...(raw.imageHost as Record<string, unknown>) }));
      event.sender.send("shell:settings", ctx.publicGeneral(true));
      ctx.win?.webContents.send("shell:settings", ctx.publicGeneral(false, true));
      return ctx.publicGeneral(true);
    }
    // 智能索引只能经 smart-index:enable 的确认框开关，页面传来的值不生效。
    const general = { ...normalizeGeneral(raw, ctx.config.general), smartIndex: ctx.config.general.smartIndex };
    // 改变磁力的网络方式与更换代理相同：先断开旧连接，保存后按新设置继续。
    const rerouted = general.magnetNetwork !== ctx.config.general.magnetNetwork;
    if (rerouted) ctx.transfers?.fetches.pauseMagnets();
    ctx.config = { ...ctx.config, general };
    saveConfig(ctx.config);
    ctx.applyGeneral();
    if (rerouted) ctx.transfers?.fetches.resumeMagnets();
    void ctx.applySync();
    return ctx.publicGeneral(ctx.settings.owns(event), ctx.fromWorkspace(event));
  });
  ctx.desktopHandle("app:open-settings", (event, section: unknown) => {
    ctx.settings.open(typeof section === "string" && /^[a-z-]{1,20}$/.test(section) ? section : undefined);
  });
  ctx.desktopHandle("app:update-state", event => {
    return ctx.updateState();
  });
  ctx.desktopHandle("app:check-update", async event => {
    if (!ctx.updates) return null;
    await ctx.updates.check(true);
    return ctx.updateState();
  });
  ctx.desktopHandle("app:open-update", event => {
    const url = ctx.updates?.state.available?.url;
    if (url) void shell.openExternal(url);
  });
  // 「重启并更新」；下载失败后点「重试」时重新下载。
  ctx.desktopHandle("app:install-update", async event => {
    if (ctx.installer?.state.phase === "ready") return ctx.installUpdate();
    const available = ctx.updates?.state.available;
    if (available) await ctx.prepareUpdate(available, false);
    return false;
  });
  ctx.desktopHandle("app:export-diagnostics", event => {
    return ctx.exportDiagnostics(BrowserWindow.fromWebContents(event.sender));
  });
  ctx.desktopHandle("app:reset", event => {
    return ctx.resetApp(BrowserWindow.fromWebContents(event.sender));
  });
  ipcMain.handle("app:main-command", (event, value: unknown) => {
    // 设置窗口可以打开附件所属的对话。主窗口恢复会话后再取目标。
    if (!ctx.fromDesktop(event)) throw new Error("不允许的调用");
    if (typeof value !== "string") return;
    const conversation = /^open:conversation:(c_[A-Za-z0-9_-]{16})$/.exec(value)?.[1];
    if (conversation && event.sender === ctx.settings.window()?.webContents) {
      ctx.readyLink = { kind: "conversation", id: conversation };
      ctx.showWindow();
      ctx.win?.webContents.send("shell:link-available");
    } else if (/^go:[a-zA-Z]+$/.test(value)) { ctx.showWindow(); ctx.command(value); }
  });
  ctx.desktopHandle("app:change-server", event => {
    ctx.openConnection(BrowserWindow.fromWebContents(event.sender));
  });
}
