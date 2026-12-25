/** 诊断信息导出与重置应用。 */
import { app, BrowserWindow, dialog, shell, type Session } from "electron";
import fs from "node:fs";
import path from "node:path";
import { type AppConfig } from "../config.js";
import { CookieJar } from "../cookies.js";
import { createUpstream } from "../gateway.js";
import { IndexController } from "../indexing/controller.js";
import type { Models } from "../indexing/runtime.js";
import { cause } from "../indexing/log.js";
import { Transfers } from "../transfers.js";
import { MainLog, buildReport, errorSummary } from "../diagnostics.js";
import { performanceSnapshot } from "../performance.js";
import { processSnapshot } from "../runtime-diagnostics.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type SupportContext = {
  readonly log: MainLog;
  readonly config: AppConfig;
  readonly ses: Session;
  readonly lastUsage: Record<string, unknown> | null;
  readonly cookiesJar: CookieJar | null;
  readonly transfers: Transfers | null;
  readonly indexController: IndexController | null;
  readonly models: Required<Models>;
  quitting: boolean;
  confirmedQuit: boolean;
};

export function createSupport(ctx: SupportContext) {

  async function saveDiagnostics() {
    try { await exportDiagnostics(null); }
    catch (reason) {
      ctx.log.write("error", "诊断导出失败", errorSummary(reason));
      dialog.showErrorBox("导出诊断信息失败", "请检查保存位置是否可写，或选择其他文件夹。");
    }
  }

  /** 诊断信息里的智能索引状态：只有开关、数量、大小和时间。索引线程没有响应时不等它。 */
  async function indexSnapshot() {
    const within = async <T>(work: Promise<T>) => {
      let timer: NodeJS.Timeout | undefined;
      try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 3000); })]); }
      finally { clearTimeout(timer); }
    };
    const list = Object.entries(ctx.models ?? {});
    let state: Record<string, unknown> = {};
    if (ctx.indexController) {
      try { state = await within(ctx.indexController.snapshot()); }
      catch (error) { state = { unavailable: (error as Error).message === "timeout" ? "索引线程没有响应" : cause(error) }; }
    }
    // 模型文件可能还没有核对过：等一会儿，核对不完就如实写「核对中」。
    for (const [, model] of list) model.check();
    await within(Promise.all(list.map(([, model]) => model.available()))).catch(() => undefined);
    return { enabled: ctx.config.general.smartIndex, models: Object.fromEntries(list.map(([name, model]) => {
      const s = model.status();
      return [name, s.ready ? "可用" : s.busy ? (s.bytes < s.total ? "下载或核对中" : "核对中") : s.error ? "出错" : "未下载"];
    })), ...state };
  }

  async function exportDiagnostics(parent: BrowserWindow | null) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const options = { title: "导出诊断信息", defaultPath: path.join(app.getPath("downloads"), `Tessera-诊断-${stamp}.txt`), filters: [{ name: "文本", extensions: ["txt"] }] };
    const chosen = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (chosen.canceled || !chosen.filePath) return false;
    let processes;
    try { processes = processSnapshot(); } catch { /* 系统统计不可用时保留其他诊断信息 */ }
    const { location, ...storeOptions } = ctx.config.store;
    const { downloadDir, ...transferOptions } = ctx.config.transfer;
    const report = buildReport({
      app: { version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
        packaged: app.isPackaged, locale: app.getLocale(), uptimeSeconds: Math.round(process.uptime()), processes, performance: performanceSnapshot() },
      system: { platform: process.platform, arch: process.arch, release: process.getSystemVersion(), memoryMiB: Math.round(process.getSystemMemoryInfo().total / 1024), gpu: app.getGPUFeatureStatus() },
      settings: { serverConfigured: Boolean(ctx.config.server), proxy: ctx.config.proxy.mode, store: { ...storeOptions, customLocation: Boolean(location) },
        transfer: { ...transferOptions, customDownloadDir: Boolean(downloadDir) }, general: ctx.config.general },
      store: ctx.lastUsage, transfers: await ctx.transfers?.diagnosticSnapshot().catch(() => null) ?? null, smartIndex: await indexSnapshot(), log: await ctx.log.recent(),
    }, app.getPath("home"));
    await fs.promises.writeFile(chosen.filePath, report, { mode: 0o600 });
    shell.showItemInFolder(chosen.filePath);
    return true;
  }

  /** 重置应用：确认后退出登录，标记待重置并重新启动；数据在下次启动时删除（finishReset）。 */
  async function resetApp(parent: BrowserWindow | null) {
    const options = { type: "warning" as const, buttons: ["重置并重新启动", "取消"], defaultId: 1, cancelId: 1, message: "重置 Tessera？",
      detail: "会退出登录，并删除这台电脑上的全部 Tessera 数据：智能索引和知识库、已下载的模型和下载组件、本机副本、传输记录、保存的解锁方式和应用设置。\n\n所有账号尚未上传的本机修改和加密草稿也会被删除，请先上传或另存。\n\n云端文件和已下载到其他文件夹的文件不受影响。" };
    const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    if (result.response !== 0) return false;
    try {
      const upstream = createUpstream(ctx.ses, ctx.cookiesJar!, () => ctx.config.server);
      const me = await upstream("/api/auth/v1/me");
      if (me.ok) {
        const csrf = String((await me.json() as { csrf_token?: unknown }).csrf_token ?? "");
        await upstream("/api/auth/v1/logout", { method: "POST", headers: { "x-csrf-token": csrf } });
      }
    } catch { /* 离线时只删除本机数据 */ }
    fs.writeFileSync(path.join(app.getPath("userData"), "reset-pending"), String(Date.now()));
    ctx.log.write("info", "重置应用");
    ctx.confirmedQuit = true; ctx.quitting = true;
    app.relaunch({ args: process.argv.slice(1).filter(arg => arg !== "--hidden") });
    app.exit(0);
    return true;
  }

  return {
    saveDiagnostics,
    exportDiagnostics,
    resetApp,
  };
}
