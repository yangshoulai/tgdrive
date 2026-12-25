/** 检查、下载与安装新版本；检查器和安装器在应用就绪后写入。 */
import { app, dialog, Notification, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { Transfers } from "../transfers.js";
import { MainLog } from "../diagnostics.js";
import { UpdateChecker, type ReleaseInfo } from "../update.js";
import { UpdateInstaller } from "../installer.js";
import type { createFilePreviewWindow, DocumentPayload } from "../windows/file-preview.js";
import type { createSettings } from "../windows/settings.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type UpdatesContext = {
  readonly log: MainLog;
  readonly transfers: Transfers | null;
  readonly cleanup: Promise<void> | null;
  quitting: boolean;
  confirmedQuit: boolean;
  readonly documentWindow: ReturnType<typeof createFilePreviewWindow<DocumentPayload>>;
  readonly settings: ReturnType<typeof createSettings>;
};

export function createUpdates(ctx: UpdatesContext) {
  let updates: UpdateChecker | null = null;
  let installer: UpdateInstaller | null = null;
  /** 页面看到的更新状态：检查结果加下载安装进度。 */
  function updateState() {
    return updates ? { ...updates.state, install: installer?.state ?? null } : null;
  }
  /** 这份应用能否自动安装更新；不能时说明原因（只提示并打开下载页）。 */
  function updateUnsupported(): string | null {
    if (!app.isPackaged && !process.env.TESSERA_UPDATE_TEST) return "开发版本不能自动更新";
    if (process.platform === "darwin") {
      const bundle = path.resolve(app.getPath("exe"), "../../..");
      if (bundle.startsWith("/Volumes/") || bundle.includes("/AppTranslocation/")) return "请先把 Tessera 拖到「应用程序」文件夹，之后的版本就能自动更新";
      // 打包时用发布证书签名才会写入这个标记（scripts/after-pack.cjs）；没有它，Squirrel.Mac 会拒绝新版本。
      if (!fs.existsSync(path.join(process.resourcesPath, "self-update"))) return "这个版本不能自动更新，请在下载页面手动安装";
      try { fs.accessSync(path.dirname(bundle), fs.constants.W_OK); } catch { return "没有权限替换应用，请在下载页面手动安装"; }
    }
    return null;
  }
  /** 发现新版本：能自动更新时在后台下载，下载好再通知；不能时通知并打开下载页。 */
  async function prepareUpdate(release: ReleaseInfo, announce: boolean) {
    ctx.log.write("info", `发现新版本 ${release.version}`);
    const state = await installer!.prepare(release);
    if (!announce || state.phase === "downloading" || state.phase === "ready" || !Notification.isSupported()) return;
    const notification = new Notification({ title: `Tessera ${release.version} 可以更新`, body: "点击打开下载页面。" });
    notification.on("click", () => void shell.openExternal(release.url));
    notification.show();
  }
  function announceReady(version: string) {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title: `Tessera ${version} 已准备好`, body: "点击重启并更新；也可以下次退出时自动安装。" });
    notification.on("click", () => void installUpdate());
    notification.show();
  }
  /** 重启并安装沿用退出前的修改确认，传输会在下次启动时继续。 */
  async function installUpdate() {
    if (installer?.state.phase !== "ready") return false;
    if (!await ctx.documentWindow.closeForQuit()) return false;
    await ctx.cleanup;
    if (ctx.transfers && !await ctx.transfers.opens.beforeQuit()) return false;
    ctx.confirmedQuit = true; ctx.quitting = true;
    if (installer.install()) return true;
    ctx.confirmedQuit = false; ctx.quitting = false;
    ctx.transfers?.opens.resumeAfterCancelledQuit();
    return false;
  }
  /** 应用菜单「检查更新…」：有新版本时打开「帮助与关于」处理安装，没有时直接告知。 */
  async function checkUpdatesFromMenu() {
    if (!updates) { ctx.settings.open("advanced"); return; }
    const state = await updates.check(true);
    if (state.available || state.error) { ctx.settings.open("advanced"); return; }
    void dialog.showMessageBox({ type: "info", message: "已是最新版本", detail: `Tessera ${app.getVersion()}`, buttons: ["好"] });
  }

  return {
    get updates() { return updates; },
    set updates(value) { updates = value; },
    get installer() { return installer; },
    set installer(value) { installer = value; },
    updateState,
    updateUnsupported,
    prepareUpdate,
    announceReady,
    installUpdate,
    checkUpdatesFromMenu,
  };
}
