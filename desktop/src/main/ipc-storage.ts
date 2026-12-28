/** 本机存储与占用统计的接口。 */
import { BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import fs from "node:fs";
import { PendingQueue } from "../pending.js";
import { DiskSpace } from "../disk-space.js";
import { LocalStore } from "../store.js";
import type { SyncedFiles } from "../synced-files.js";
import { MainLog } from "../diagnostics.js";
import type { createSettings } from "../windows/settings.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type StorageIpcContext = {
  readonly log: MainLog;
  readonly activeStorage: Map<number, string>;
  storageOperation: number;
  readonly win: BrowserWindow | null;
  readonly store: LocalStore | null;
  lastUsage: Record<string, unknown> | null;
  readonly synced: SyncedFiles | null;
  readonly disk: DiskSpace | null;
  readonly pending: PendingQueue | null;
  changingStoreLocation: boolean;
  readonly showWindow: () => void;
  readonly settings: ReturnType<typeof createSettings>;
  readonly fromDesktop: (event: IpcMainInvokeEvent) => boolean;
  readonly command: (id: string) => void;
};

export function registerStorageIpc(ctx: StorageIpcContext) {
  // 本机存储（§7.3.5）：只接受桌面界面的调用；参数在 LocalStore 中校验。
  const storeCall = <T>(channel: string, run: (value: unknown) => Promise<T>) => ipcMain.handle(channel, async (event, value: unknown) => {
    if (!ctx.fromDesktop(event) || !ctx.store) throw new Error("不允许的调用");
    const started = performance.now(), id = ++ctx.storageOperation;
    ctx.activeStorage.set(id, channel);
    try { return await run(value); }
    finally {
      ctx.activeStorage.delete(id);
      // 总耗时包含排队、网络及 Worker，不能当作主线程阻塞时间。
      const elapsed = Math.round(performance.now() - started);
      if (elapsed >= 500) ctx.log.write("warn", "本机存储操作耗时", channel, { id, elapsedMs: elapsed });
    }
  });
  ipcMain.handle("store:disk", async (event, action: unknown, value: unknown) => {
    if (!ctx.fromDesktop(event) || !ctx.settings.owns(event) || !ctx.disk)
      throw new Error("请连接服务器并登录后查看应用空间");
    if (action === "cached") return ctx.disk.cached();
    if (action === "manage" && (value === "storage" || value === "downloads" || value === "opened" || value === "uploads")) {
      ctx.settings.window()?.close();
      ctx.showWindow();
      ctx.command("go:" + value);
      return;
    }
    try {
      if (action === "scan") return await ctx.disk.scan();
      if (action === "clean" && value && typeof value === "object") return await ctx.disk.scan(value);
    } catch {
      throw new Error(action === "clean" ? "部分项目未能清理，请刷新后重试" : "暂时无法统计，请稍后重试");
    }
    throw new Error("不支持的操作");
  });
  storeCall("store:states", async value => {
    const states = await ctx.store!.states(value);
    // 没有本机副本、但在同步文件夹里有同一版本的文件：可以直接打开，断网也能用。
    const files = (value as { path: string; etag?: string | null }[]).flatMap(({ path, etag }) => etag && states[path]?.state === "cloud" ? [{ key: path, etag }] : []);
    const found = files.length ? await ctx.synced?.locate(files) : null;
    files.forEach((file, n) => { if (found?.[n]) states[file.key] = { state: "cloud", synced: true }; });
    return states;
  });
  storeCall("store:sync-rules", () => ctx.store!.syncRules());
  storeCall("store:keep", value => ctx.store!.keep(value));
  storeCall("store:release", value => ctx.store!.release(value));
  storeCall("store:remove", value => ctx.store!.remove(value));
  storeCall("store:clear", value => ctx.store!.clear(value));
  storeCall("store:usage", async summary => {
    const usage = await ctx.store!.usage(summary === true);
    ctx.lastUsage = "signedOut" in usage ? null : { sampledAt: new Date().toISOString(), bytes: usage.bytes, capBytes: usage.capBytes,
      pinnedEntries: usage.pinnedEntries, autoEntries: usage.autoEntries, pendingBytes: usage.pendingBytes, freeBytes: usage.freeBytes,
      downloading: usage.downloading, queued: usage.queued, rules: usage.ruleCount };
    // 状态栏只需计数与容量，不跨进程复制数万条保留规则和文件路径。
    return summary === true && !("signedOut" in usage) ? { ...usage, rules: undefined } : usage;
  });
  storeCall("store:entries", () => ctx.store!.entries());
  storeCall("store:page", value => ctx.store!.page(value));
  storeCall("store:listing", async value => {
    const record = await ctx.store!.listing(value);
    const { prefix, private: privateSpace } = value as { prefix?: string; private?: boolean };
    // 首帧的本机快照和随后到达的网关结果应反映同一组待同步操作。
    if (ctx.pending?.size && !privateSpace && record && typeof record === "object") {
      return ctx.pending.overlay(prefix ?? "", record as Record<string, unknown>);
    }
    return record;
  });
  storeCall("store:prefetch", async value => {
    // 同步文件夹里已有的不用预读。
    const files = Array.isArray(value) ? value as { path: string; etag: string }[] : [];
    const found = await ctx.synced?.locate(files.map(file => ({ key: String(file?.path ?? ""), etag: String(file?.etag ?? "") })));
    return ctx.store!.prefetch(found ? files.filter((_, n) => !found[n]) : value);
  });
  storeCall("store:reveal", async () => { const root = ctx.store!.root(); await fs.promises.mkdir(root, { recursive: true }); await shell.openPath(root); });
  storeCall("store:settings", value => ctx.store!.updateSettings(value));
  const changeStoreLocation = async (run: () => Promise<unknown>) => {
    if (ctx.changingStoreLocation) throw new Error("正在更换存储位置，请稍候");
    ctx.changingStoreLocation = true;
    try { return await run(); } finally { ctx.changingStoreLocation = false; }
  };
  storeCall("store:move", () => changeStoreLocation(async () => {
    const result = await dialog.showOpenDialog(ctx.win!, { title: "选择存储位置", buttonLabel: "存放在这里", properties: ["openDirectory", "createDirectory"] });
    return result.canceled || !result.filePaths[0] ? null : ctx.store!.move(result.filePaths[0]);
  }));
  storeCall("store:reset-location", () => changeStoreLocation(() => ctx.store!.move(null)));
}
