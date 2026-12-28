/** 智能索引的开关与请求。 */
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from "electron";
import fs from "node:fs";
import path from "node:path";
import { saveConfig, type AppConfig } from "../config.js";
import { IndexController } from "../indexing/controller.js";
import type { Models } from "../indexing/runtime.js";
import { cause, type IndexLog } from "../indexing/log.js";
import { checkFile, removeFile } from "../local-paths.js";
import { Transfers } from "../transfers.js";
import type { createSettings } from "../windows/settings.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type IndexIpcContext = {
  readonly indexLog: IndexLog;
  config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly transfers: Transfers | null;
  indexController: IndexController | null;
  readonly createIndex: (() => IndexController) | null;
  readonly models: Required<Models>;
  readonly resetIndex: () => void;
  readonly settings: ReturnType<typeof createSettings>;
  readonly applyGeneral: () => void;
  readonly desktopHandle: <A extends unknown[], R>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => R) => void;
  readonly fromWorkspace: (event: IpcMainInvokeEvent) => boolean;
};

export function registerIndexIpc(ctx: IndexIpcContext) {
  /**
   * 智能索引总开关（按设备），用户确认后才生效。设置页面（v54 起）自己显示确认框并带上 confirmed，
   * 旧界面和其他窗口仍由这里弹系统对话框。助手查询始终由主进程确认，不受此影响。
   * 关闭时停止全部分析并结束相关进程，默认保留已生成的数据，可选一并删除。
   */
  ctx.desktopHandle("smart-index:enable", async (event, on: unknown, input?: unknown) => {
    if (!ctx.settings.owns(event) && !ctx.fromWorkspace(event)) throw new Error("不允许的调用");
    const confirmed = ctx.settings.owns(event) && input && typeof input === "object" ? input as { wipe?: unknown } : null;
    const parent = BrowserWindow.fromWebContents(event.sender) ?? ctx.win;
    if (on === true) {
      if (ctx.config.general.smartIndex) return true;
      const options = { type: "question" as const, message: "开启智能索引？", noLink: true, defaultId: 1, cancelId: 0, buttons: ["取消", "开启"],
        detail: ["开启后可以按正文、图片里的文字、字幕和画面搜索你选定的普通目录，私密空间不参与。会带来这些开销：",
          "",
          "• 分析时占用 CPU 和内存（图片分析进程约 0.5–1 GB），会增加耗电和发热。默认在使用电池、播放音视频和设备过热时暂停。",
          "• 索引加密保存在这台电脑上，占用 512 MB 到 4 GB 磁盘（可设置上限）。",
          "• 中文搜图需要另外从 Hugging Face 下载约 721 MB 的模型，下载前会再次确认。不下载也能搜索文字。",
          "• 开启「联网读取字幕和歌词」后会从服务器读取这些文字资源，不下载音视频原件。",
          "",
          "开启后还需要在这里选择要分析的目录才会开始。随时可以关闭，关闭时默认保留已生成的数据。"].join("\n") };
      if (!confirmed) {
        const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
        if (response !== 1) return false;
      }
      ctx.config = { ...ctx.config, general: { ...ctx.config.general, smartIndex: true } };
      saveConfig(ctx.config);
      ctx.indexLog("info", "已开启");
      ctx.indexController ??= ctx.createIndex?.() ?? null;
      ctx.applyGeneral();
      return true;
    }
    if (!ctx.config.general.smartIndex) return false;
    const options = { type: "question" as const, message: "关闭智能索引？", noLink: true, defaultId: 1, cancelId: 0, buttons: ["取消", "关闭"],
      detail: "立即停止全部分析，结束图片分析和文档解析进程，并隐藏智能索引的入口。\n\n已生成的加密索引和中文搜图模型默认保留，再次开启后可以直接使用。",
      checkboxLabel: "同时删除这台电脑上的智能索引数据（所有账号的索引和中文搜图模型）", checkboxChecked: false };
    const { response, checkboxChecked } = confirmed ? { response: 1, checkboxChecked: confirmed.wipe === true }
      : parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    if (response !== 1) return true;
    ctx.config = { ...ctx.config, general: { ...ctx.config.general, smartIndex: false } };
    saveConfig(ctx.config);
    ctx.indexController?.close(); ctx.indexController = null;
    ctx.indexLog("info", "已关闭", { deleted: checkboxChecked });
    if (checkboxChecked) await wipeSmartIndex();
    ctx.resetIndex();
    ctx.applyGeneral();
    return false;
  });
  /** 删除这台电脑上所有账号的智能索引文件和本机模型（索引本身已加密，直接删除文件）。 */
  async function wipeSmartIndex() {
    const accounts = path.join(app.getPath("userData"), "profiles", "default", "accounts");
    for (const owner of fs.existsSync(accounts) ? fs.readdirSync(accounts) : []) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = path.join(accounts, owner, "smart-index.sqlite" + suffix);
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        checkFile(file);
        await removeFile(file);
      }
    }
    for (const model of Object.values(ctx.models ?? {})) {
      model.stop();
      for (let i = 0; i < 50 && model.status().busy; i++) await new Promise(resolve => setTimeout(resolve, 100));
      await model.remove().catch(error => ctx.indexLog("warn", "模型删除失败", { reason: cause(error) }));
    }
  }
  ctx.desktopHandle("smart-index:request", async (event, input: unknown) => {
    const value = input as {csrf:string;bucket:number;op:string;value?:unknown};
    if (!ctx.config.general.smartIndex) throw new Error("智能索引未开启");
    if (!value || !ctx.indexController || !ctx.transfers?.matches(value.csrf,value.bucket)
      || !ctx.fromWorkspace(event) && !(ctx.settings.owns(event) && ["status","metrics","preview","start","trial","pause","resume","retryFailed","clear","install","removeModel","stopDownload","knowledge",...["Meaning","Ocr","Speech","Rerank"].flatMap(name => ["install"+name,"remove"+name,"stop"+name])].includes(value.op)))
      throw new Error("请联网登录后使用本机智能索引");
    try { return await ctx.indexController.request({ ...value, confirmed: ctx.settings.owns(event) && (value as { confirmed?: unknown }).confirmed === true }); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      throw new Error(/^[\u4e00-\u9fff]/.test(message) && !/[\\/]/.test(message) ? message : "本机索引暂不可用，请稍后重试");
    }
  });
}
