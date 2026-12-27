/** 文件夹同步在主进程一侧的开关、托盘状态、传输限额与受保护的目录。 */
import { app, BrowserWindow, dialog, Notification, shell } from "electron";
import path from "node:path";
import { type AppConfig, type NotifyKind } from "../config.js";
import { SyncClient } from "../sync/client.js";
import type { PairView } from "../sync/host.js";
import { syncMenu, syncMenuKey } from "../sync/tray.js";
import { LocalStore } from "../store.js";
import { type TransferActivity } from "../transfers.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type FolderSyncContext = {
  readonly config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly store: LocalStore | null;
  readonly showWindow: () => void;
  readonly transferActivity: TransferActivity | null;
  readonly updateTray: () => void;
  readonly notifyAllowed: (kind: NotifyKind) => boolean;
  readonly command: (id: string) => void;
  /** 同步文件夹里有新的、已经确认一致的文件（智能索引据此处理等待本机内容的文件）。 */
  readonly filesSynced: () => void;
};

export function createFolderSync(ctx: FolderSyncContext) {
  // 文件夹同步（docs/folder-sync-design.md）：每个账号一个工作线程。设置里关闭时不启动。
  let syncClient: SyncClient | null = null;
  let createSync: (() => SyncClient) | null = null;
  let syncViews: PairView[] = [];
  /** 正在退出的旧线程：同一个账号重新启动同步前要等它放开记录文件。 */
  let syncClosing: Promise<void> = Promise.resolve();
  const syncTrouble = new Set<string>();
  /** 各文件夹上次停下来时的改动编号与文件数，变化后通知一次。 */
  const settled = new Map<string, string>();
  function updateSync(views: PairView[]) {
    const before = syncMenuKey(syncViews);
    syncViews = views;
    ctx.win?.webContents.send("sync:changed", views);
    if (syncMenuKey(views) !== before) ctx.updateTray();
    if (!views.length) settled.clear(); // 停止同步后重新启动时要再通知一次
    let fresh = false;
    for (const view of views) {
      if (!["synced", "waiting", "attention"].includes(view.status)) continue;
      const mark = `${view.changes}/${view.files}`;
      if (settled.get(view.id) !== mark) { settled.set(view.id, mark); fresh = true; }
    }
    if (fresh) ctx.filesSynced();
    // 每个文件夹从正常变成需要处理时提醒一次；断网会自己恢复，不提醒。
    for (const view of views) {
      const trouble = view.status === "attention" || view.status === "stopped" && !["offline", "login", "server", "error"].includes(view.reason ?? "");
      if (!trouble) { if (view.status === "synced" || view.status === "paused") syncTrouble.delete(view.id); continue; }
      if (syncTrouble.has(view.id)) continue;
      syncTrouble.add(view.id);
      if (!ctx.notifyAllowed("failures") || !Notification.isSupported() || ctx.win?.isFocused()) continue;
      const body = view.held.local + view.held.remote ? "有较多文件等待确认删除" : view.conflicts ? "两边都改过同一个文件，两份都已保留" : view.message ?? "有文件没能同步";
      const notice = new Notification({ title: `「${path.basename(view.local)}」需要处理`, body });
      notice.on("click", () => { ctx.showWindow(); ctx.command("go:sync"); });
      notice.show();
    }
    for (const id of syncTrouble) if (!views.some(view => view.id === id)) syncTrouble.delete(id);
  }
  /** 托盘「文件夹同步」里的操作；失败时弹窗说明，菜单里没有别的地方可以显示。 */
  function syncTrayMenu() {
    const openSync = (id?: string) => { ctx.showWindow(); ctx.command("go:sync"); if (id) ctx.command(`go:sync:${id}`); };
    const run = (work: () => Promise<unknown> | undefined) => void Promise.resolve().then(work).catch(error => {
      const message = error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "操作未完成，请稍后重试";
      void dialog.showMessageBox({ type: "warning", message: "文件夹同步", detail: message });
    });
    return syncMenu(syncClient ? syncViews : null, {
      now: id => run(() => syncClient?.now(id)), pause: (id, paused) => run(() => syncClient?.pause(id, paused)),
      reveal: id => run(async () => {
        const pair = syncViews.find(view => view.id === id);
        if (pair && await shell.openPath(pair.local)) throw new Error("没能打开文件夹，请检查磁盘是否已连接");
      }),
      open: openSync, openCloud: remote => { ctx.showWindow(); ctx.command(`go:folder:${remote}`); },
    });
  }
  function stopSync() {
    const old = syncClient; syncClient = null;
    if (old) ctx.updateTray();
    if (old) syncClosing = Promise.all([syncClosing, old.close().catch(() => undefined)]).then(() => undefined);
    if (syncViews.length) updateSync([]);
    return syncClosing;
  }
  /** 按当前登录和设置启动或停止同步。 */
  async function applySync() {
    ctx.updateTray(); // 开关变化后显示或收起托盘里的「文件夹同步」
    if (!ctx.config.general.folderSync || !createSync) { await stopSync(); return; }
    const create = createSync;
    await syncClosing;
    if (syncClient || createSync !== create || !ctx.config.general.folderSync) return;
    syncClient = create();
    ctx.updateTray();
  }
  /** 手动传输优先：同步只用限速里剩下的部分（至少一成，不会完全停住），并且只用一路。 */
  function syncLimits() {
    const busy = ctx.transferActivity, left = (cap: number, used: number) => cap ? Math.max(cap / 10, cap - used) : 0;
    return { upload: left(ctx.config.transfer.uploadLimitKiB * 1024, busy?.upload ?? 0), download: left(ctx.config.transfer.downloadLimitKiB * 1024, busy?.download ?? 0),
      yielding: Boolean(busy && busy.uploads + busy.downloads) };
  }
  /** 系统和应用自己的文件夹不能同步。 */
  function syncProtected() {
    const home = app.getPath("home"), env = process.env;
    const system = process.platform === "win32" ? [env.SystemRoot, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramData, env.APPDATA, env.LOCALAPPDATA]
      : ["/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/private/etc", path.join(home, "Library")];
    return [app.getPath("userData"), ctx.store?.root(), ...system].filter((item): item is string => Boolean(item));
  }

  return {
    get syncClient() { return syncClient; },
    get createSync() { return createSync; },
    set createSync(value) { createSync = value; },
    get syncViews() { return syncViews; },
    updateSync,
    syncTrayMenu,
    stopSync,
    applySync,
    syncLimits,
    syncProtected,
  };
}
