// 传输（docs/desktop-client-design.md §4.3、§4.4、§7.4）：下载队列、用本机应用打开、网页组件发起的下载、阻止睡眠与系统通知。
// 下载只能写到下载位置之下（或用户在系统对话框里选择的文件夹），用本机应用打开只接受应用自己生成的临时文件；
// 页面只传云端路径，不能指定本机路径。
import { BrowserWindow, Notification, dialog, ipcMain, powerSaveBlocker, safeStorage, shell, type DownloadItem, type IpcMainInvokeEvent, type Session } from "electron";
import { Worker } from "node:worker_threads";
import { Channel } from "./engine/channel.js";
import type { HistoryDownload, HistoryPage, HistoryQuery } from "./transfer/history.js";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { TransferConfig } from "./config.js";
import type { Upstream } from "./engine/keys.js";
import { directoryUnder } from "./local-paths.js";
import { checkAssistantOpen, normalPath, verifiedFiles } from "./assistant-access.js";
import { AssistantFolders, type FolderFilter } from "./assistant-folders.js";
import { contentType } from "./content-types.js";
import { OpenManager } from "./open.js";
import type { Protection } from "./open-storage.js";
import type { LocalStore } from "./store.js";
import { DownloadQueue, type LocalCopy, safeName, subfolderOf, type DownloadSummary } from "./transfer/downloads.js";
import { prepareBrowserDownload, privateDownload } from "./transfer/browser-download.js";
import { UploadQueue, type UploadSummary, type UploadOptions } from "./transfer/uploads.js";
import { netFetch } from "./gateway.js";
import type { Wanted } from "./sync/host.js";
import { legacyUses, traffic } from "./traffic.js";
import { FetchQueue, type FetchSummary } from "./fetcher/queue.js";
import type { DownloadType, Logins } from "./fetcher/probe.js";
import type { YtDlp } from "./fetcher/ytdlp.js";
import { MagnetManager } from "./fetcher/magnet.js";
import type { TorrentRoute } from "./fetcher/torrent-network.js";

/** proxy：经代理（label 为代理地址）；direct：允许直接连接；blocked：当前无法连接，message 说明原因。 */
export type MagnetRouteStatus = { mode: "proxy"; label: string } | { mode: "direct" } | { mode: "blocked"; message: string };
import { errorSummary } from "./diagnostics.js";

type Options = {
  imageProgress?: UploadOptions["onProgress"];
  imageResult?: (batch: string, status: "done" | "failed" | "cancelled", imported?: Promise<boolean>) => boolean | undefined;
  current: () => boolean; csrf: string; bucket: number; namespace: string;
  log: (level: "warn" | "error", detail: string) => void;
  profile: string; openRoot: string; editProtection: Protection; downloadsDefault: string; upstream: Upstream; session: Session;
  config: () => TransferConfig; save: (next: TransferConfig) => void; connections: () => number; store: () => LocalStore | null;
  /** 允许助手查看的本机文件夹：不能选择的位置，以及系统的文件夹选择窗口（取消时为 null）。 */
  protectedPaths: () => string[]; home: string; chooseFolder: (event: IpcMainInvokeEvent) => Promise<string | null>;
  window: () => BrowserWindow | null; showWindow: () => void; fromDesktop: (event: IpcMainInvokeEvent) => boolean;
  /** 通知设置（§6）：transfers 完成、failures 失败、changes 本机修改待上传、offline 下载任务完成。 */
  notifyAllowed?: (kind: "transfers" | "failures" | "changes" | "offline") => boolean;
  /** 同步文件夹里同一版本的原件，没有加密副本时使用。 */
  original?: (file: Wanted) => Promise<LocalCopy | null>;
  /** 本机下载任务封装 M3U8 用的 FFmpeg（随应用附带）；没有时为 null。 */
  ffmpeg?: () => string | null;
  /** 本机下载平台视频（YouTube、X 视频）用的 yt-dlp。 */
  ytdlp?: YtDlp | null;
  /** 保存的平台账号（X、YouTube 的登录 Cookie）。 */
  logins?: Logins | null;
  torrentRoute: () => TorrentRoute | Promise<TorrentRoute>;
  /** 磁力下载当前的网络线路（新建对话框显示）。 */
  magnetStatus?: () => Promise<MagnetRouteStatus>;
  /** 传输状态变化（与界面通知同一节奏，约 300ms 一次）：菜单栏／托盘据此显示进行中的数量与速度。 */
  activity?: (state: TransferActivity) => void;
};
/** 进行中的传输：uploads 为上传批次，downloads 为下载到本机（含网页组件发起的下载），fetches 为下载任务；速度单位字节/秒。 */
export type TransferActivity = { uploads: number; downloads: number; fetches: number; upload: number; download: number };
/** 网页组件（预览里的下载按钮、私密空间）由 Chromium 下载：保存到下载位置，也显示在传输页。 */
type BrowserDownload = {
  id: string; private: boolean; item: DownloadItem | null; name: string; target: string; created: number;
  status: DownloadSummary["status"]; error: string | null; bytes: number; size: number; speed: number;
};

const MAX_ITEMS = 5000;

export class Transfers {
  readonly downloads: DownloadQueue;
  readonly uploads: UploadQueue;
  readonly opens: OpenManager;
  readonly fetches: FetchQueue;
  private readonly magnets: MagnetManager;
  private readonly folders: AssistantFolders;
  private history?: { worker: Worker; rpc: Channel; idle?: NodeJS.Timeout; busy: number };
  private readonly browser = new Map<string, BrowserDownload>();
  private blocker: number | null = null;
  private preparing = 0;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private fetchChanged = false;
  private closed = false;
  private readonly channels = new Map<string, (value: unknown, event: IpcMainInvokeEvent) => unknown>();
  private readonly onDownload: (event: Electron.Event, item: DownloadItem) => void;

  matches(csrf?: string, bucket?: number) {
    return !this.closed && this.options.current() && csrf === this.options.csrf && bucket === this.options.bucket;
  }
  async diagnosticSnapshot() {
    let timer: NodeJS.Timeout | undefined;
    try {
      const stats = await Promise.race([
        this.readHistory<Record<string, unknown>>("stats", {}),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1500); }),
      ]);
      return stats ? { sampledAt: new Date().toISOString(), ...stats, opens: this.opens.list().length } : null;
    } finally { clearTimeout(timer); }
  }

  constructor(private readonly options: Options) {
    this.folders = new AssistantFolders({ file: path.join(options.profile, "assistant-folders.json"), home: options.home, protectedPaths: options.protectedPaths });
    this.downloads = new DownloadQueue({
      db: path.join(options.profile, "transfers.sqlite"), upstream: options.upstream,
      settings: () => ({ connections: options.connections(), limit: options.config().downloadLimitKiB * 1024, filesAtOnce: 3 }),
      localCopy: async (etag, key) => await options.store()?.localCopy(etag) ?? await options.original?.({ key, etag }) ?? null,
      onDone: job => { if (job.purpose === "open") this.opens.downloaded(job); },
      onFinished: summary => this.finished(summary),
      onChange: () => this.changed(),
    });
    // 上传（§4.2）：按本机路径上传；完成的文件同时保存为本机副本，并通知页面生成封面、记录显示尺寸。
    const imageNotified = new Set<string>();
    this.uploads = new UploadQueue({
      db: path.join(options.profile, "transfers.sqlite"), upstream: options.upstream,
      settings: () => ({ limit: options.config().uploadLimitKiB * 1024 }),
      onProgress: options.imageProgress,
      onDone: (job, result) => {
        if (this.closed || !options.current()) return;
        const etag = typeof result.etag === "string" ? result.etag : null;
        const imported = (etag ? options.store()?.importFile(job.path, etag, job.size, job.type, job.local) : undefined) ?? Promise.resolve(false);
        // 本机下载任务的成品：保存为本机副本后再删除任务目录。
        this.fetches.uploaded(job.local, result, imported);
        if (options.imageResult?.(job.batch, "done", imported)) imageNotified.add(job.batch);
        // 通知页面读成品生成封面时，本机副本应已可用；自动保存关闭时页面仍可从云端读取。
        void imported.catch(() => undefined).then(() => {
          if (this.closed || !options.current()) return;
          const contents = options.window()?.webContents;
          if (contents && !contents.isDestroyed()) contents.send("upload:done", result);
        });
      },
      onFinished: summary => {
        if (imageNotified.delete(summary.id)) return;
        if (summary.status === "failed" && options.imageResult?.(summary.id, "failed")) {
          options.log("warn", "外链上传失败 " + errorSummary(summary.error));
          return;
        }
        if (!this.fetches.uploadFinished(summary.id, summary.status, summary.error)) this.uploadFinished(summary);
      },
      onChange: () => this.changed(),
    });
    // 本机下载任务（§7.9）：直链与 M3U8 在本机下载，完成后交给上面的上传队列。
    // 来源请求头、平台登录 Cookie 与种子元数据加密保存（macOS 钥匙串、Windows DPAPI），任务完成后去掉。
    const protect = safeStorage.isEncryptionAvailable() ? {
      seal: (text: string) => safeStorage.encryptString(text).toString("base64"),
      open: (text: string) => safeStorage.decryptString(Buffer.from(text, "base64")),
    } : null;
    this.magnets = new MagnetManager(options.torrentRoute, { root: path.join(options.profile, "fetch", "torrents"), vault: protect });
    this.fetches = new FetchQueue({
      magnets: this.magnets,
      db: path.join(options.profile, "transfers.sqlite"), root: path.join(options.profile, "fetch"),
      // 经 net.request：走应用的网络代理并应答代理认证（session.fetch 不能应答）。
      fetcher: (url, init) => netFetch(options.session, url, init),
      ffmpeg: () => options.ffmpeg?.() ?? null,
      platform: options.ytdlp ?? null,
      settings: () => ({ limit: options.config().downloadLimitKiB * 1024, tasks: 2, connections: Math.max(2, options.connections()) }),
      exists: remote => this.uploads.exists(remote),
      upload: (item, destination) => this.uploads.add([item], destination),
      uploadState: batch => this.uploads.batchState(batch),
      uploadControl: (batch, action) => action === "pause" ? this.uploads.pause(batch) : action === "resume" ? this.uploads.resume(batch) : this.uploads.cancel(batch),
      privateAccess: () => this.uploads.privateAccessToken(),
      onFinished: summary => this.fetchFinished(summary),
      onChange: () => { this.fetchChanged = true; this.changed(); },
      logins: options.logins ?? null,
      protect,
      log: (level, detail) => options.log(level, detail),
      // 优化视频读取云端文件：直接回源（不经本机文件引擎，不保存本机副本），带上原文件的范围。
      cloud: (remote, start, length, signal) => options.upstream(`/api/user/v1/content?path=${encodeURIComponent(remote)}`,
        { headers: start || length !== null ? { range: `bytes=${start}-${length === null ? "" : start + length - 1}` } : {}, signal }),
    });
    this.magnets.onIdle = () => void this.fetches.magnetGc();
    this.opens = new OpenManager({ root: options.openRoot, state: path.join(options.profile, "opens.json"), protection: options.editProtection, upstream: options.upstream,
      downloads: () => this.downloads, changed: () => this.changed(), ui: {
        ask: async value => {
          const window = options.window();
          return (window ? await dialog.showMessageBox(window, value) : await dialog.showMessageBox(value)).response;
        },
        notify: (title, body, onClick) => {
          if (!Notification.isSupported() || options.notifyAllowed?.("changes") === false) { onClick?.(); return; }
          const notification = new Notification({ title, body });
          if (onClick) notification.on("click", onClick);
          notification.show();
        },
        foreground: () => Boolean(options.window()?.isVisible() && options.window()?.isFocused()),
        showWindow: options.showWindow,
        openPath: file => shell.openPath(file),
        reveal: file => shell.showItemInFolder(file),
      } });
    this.onDownload = (event, item) => {
      if (this.closed || !options.current()) { event.preventDefault(); return; }
      try { this.browserDownload(item); }
      catch (reason) {
        // 移动硬盘断开或目标目录不可写时，不能让准备下载的同步异常退出主进程。
        event.preventDefault();
        this.options.log("error", "准备下载位置失败 " + errorSummary(reason));
        void dialog.showMessageBox({ type: "error", message: "无法保存下载文件", detail: "请检查下载位置是否可用，或在设置中更换文件夹。" });
      }
    };
    options.session.on("will-download", this.onDownload);
  }

  start() { this.downloads.start(); this.uploads.start(); this.fetches.start(); this.changed(); }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeHistory();
    this.options.session.off("will-download", this.onDownload);
    for (const name of this.channels.keys()) ipcMain.removeHandler(name);
    for (const task of this.browser.values()) task.item?.cancel();
    const secured = this.opens.secure();
    if (this.changeTimer) clearTimeout(this.changeTimer);
    if (this.blocker !== null) powerSaveBlocker.stop(this.blocker);
    this.fetches.close();
    this.downloads.close();
    this.uploads.close();
    await secured;
  }

  lockPrivate() {
    if (this.closed) return;
    this.uploads.setPrivateAccess(null);
    this.fetches.privateAccessChanged();
    this.changed();
  }

  downloadDir() { return this.options.config().downloadDir ?? this.options.downloadsDefault; }

  /** 下载、打开的数量（状态栏、侧栏角标）。 */
  activeCount() { return this.downloads.active() + this.uploads.active() + this.fetches.active() + [...this.browser.values()].filter(item => item.status === "running").length; }

  activity(): TransferActivity {
    const browser = [...this.browser.values()].filter(item => item.status === "running").length;
    return { uploads: this.uploads.activeBatches(), downloads: this.downloads.activeTransfers() + browser, fetches: this.fetches.active(), ...this.rates() };
  }

  rates() {
    let download = this.downloads.currentSpeed() + this.fetches.currentSpeed();
    for (const item of this.browser.values()) if (item.status === "running") download += item.speed;
    return { download, upload: this.uploads.currentSpeed() };
  }

  /** 应用实际收发的流量：net.request 的计数，加上不经过它的磁力与平台视频下载。 */
  traffic() {
    const { download, upload } = traffic.rates();
    return { download: download + this.fetches.unmeteredSpeed(), upload };
  }

  /** 按用途的流量与进行中的请求数；磁力与平台视频的速度并入「下载任务」。 */
  trafficByUse() {
    const items = traffic.snapshot();
    const extra = this.fetches.unmeteredSpeed();
    if (extra > 0) {
      const fetch = items.find(item => item.category === "fetch");
      if (fetch) fetch.download += extra; else items.push({ category: "fetch", download: extra, upload: 0, active: 0 });
    }
    return items;
  }

  get preparingSubmission() { return this.preparing > 0; }

  // ---------- IPC ----------

  register() {
    const handle = <T>(channel: string, run: (value: unknown, event: IpcMainInvokeEvent) => Promise<T> | T) => {
      this.channels.set(channel, run);
      ipcMain.handle(channel, (event, value: unknown) => {
        if (this.closed || !this.options.current() || !this.options.fromDesktop(event)) throw new Error("不允许的调用");
        return run(value, event);
      });
    };
    handle("assistant:local", async (value, event) => {
      try { return await this.assistant(value, event); }
      catch (error) {
        if (error instanceof Error && /[\\/]/.test(error.message)) throw new Error("本机操作失败，请在桌面应用中查看详情");
        throw error;
      }
    });
    const submission = <T>(channel: string, run: (value: unknown, check: () => void) => Promise<T>) => handle(channel, async (value, event) => {
      this.preparing++;
      try {
        return await run(value, () => {
          if (this.closed || !this.options.current() || !this.options.fromDesktop(event)) throw new Error("页面已关闭或服务器连接已更改，请重试");
        });
      } finally { this.preparing--; }
    });
    handle("transfer:list", value => this.list(value !== "transfers" && value !== "overview", value === "overview"));
    handle("transfer:history", value => this.historyPage(value as HistoryQuery));
    handle("transfer:prioritize", value => {
      const { kind, id } = (value ?? {}) as { kind?: string; id?: string };
      if (!id || typeof id !== "string") throw new Error("任务编号无效");
      if (kind === "upload") {
        const batch = this.uploads.batchSummary(id);
        if (!batch || batch.private && !this.uploads.privateAccessToken()) throw new Error("上传任务不可用");
        this.uploads.prioritize(id);
      } else if (kind === "download") this.downloads.prioritize(id);
      else if (kind === "fetch") this.fetches.prioritize(id);
      else throw new Error("任务类型无效");
    });
    handle("transfer:retry-failed", value => this.historyAction(value === "uploads", "retry"));
    // 浏览目录和预览只用角标，不为进度通知反复解密历史来源、汇总每个上传批次。
    handle("transfer:activity", value => ({
      downloads: this.downloads.activeTransfers() + [...this.browser.values()].filter(item => item.status === "running").length,
      uploads: this.uploads.activeBatches(), fetches: this.fetches.activeTasks(), modified: this.opens.pendingChanges(),
      // 状态栏的速度（字节/秒）：应用实际收发的流量，包括播放、预览和边看边保存，不只是传输页的任务。
      rates: this.traffic(),
      // 「网络活动」面板：按用途的速度与进行中的请求数。
      traffic: value === true ? this.trafficByUse() : legacyUses(this.trafficByUse()),
    }));
    submission("transfer:download", async (value, check) => {
      const raw = (value && typeof value === "object" ? value : {}) as { items?: unknown; ask?: unknown; subfolder?: unknown };
      const items = parseItems(raw.items, true);
      let dir = this.downloadDir();
      if (raw.subfolder !== undefined && raw.subfolder !== null && raw.subfolder !== "") {
        // 助手指定的子文件夹：只能落在下载位置之下（§7.8），不弹出选择对话框。
        dir = subfolderOf(dir, raw.subfolder);
      } else if (this.options.config().askEveryTime || raw.ask === true) {
        const window = this.options.window();
        const chosen = window ? await dialog.showOpenDialog(window, { title: "下载到", buttonLabel: "下载到这里", defaultPath: dir, properties: ["openDirectory", "createDirectory"] })
          : await dialog.showOpenDialog({ title: "下载到", defaultPath: dir, properties: ["openDirectory", "createDirectory"] });
        if (chosen.canceled || !chosen.filePaths[0]) return { ids: [] };
        dir = chosen.filePaths[0];
      }
      check();
      if (raw.subfolder) {
        const base = this.downloadDir();
        fs.mkdirSync(base, { recursive: true });
        directoryUnder(base, dir, true);
      } else fs.mkdirSync(dir, { recursive: true });
      return { ids: this.downloads.add(items, dir), dir };
    });
    handle("transfer:pause", value => this.control(value, "pause"));
    handle("transfer:resume", value => this.control(value, "resume"));
    handle("transfer:cancel", value => this.control(value, "cancel"));
    handle("transfer:remove", value => this.control(value, "remove"));
    handle("transfer:clear", () => this.historyAction(false, "clear"));
    handle("transfer:reveal", value => {
      const target = typeof value === "string" ? this.targetOf(value) : null;
      if (target && fs.existsSync(target)) shell.showItemInFolder(target);
      else void shell.openPath(this.downloadDir());
    });
    handle("transfer:open", async value => {
      const target = typeof value === "string" ? this.targetOf(value) : null;
      if (!target || !fs.existsSync(target)) throw new Error("文件已不在下载位置");
      const error = await shell.openPath(target);
      if (error) throw new Error(error);
    });
    handle("transfer:settings", value => this.updateSettings(value));
    handle("transfer:choose-dir", async () => {
      const window = this.options.window();
      const options = { title: "选择下载位置", buttonLabel: "选择", defaultPath: this.downloadDir(), properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
      const chosen = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      if (!chosen.canceled && chosen.filePaths[0]) this.options.save({ ...this.options.config(), downloadDir: chosen.filePaths[0] });
      this.changed();
      return this.list();
    });
    // 用本机应用打开（§4.4）：私密文件不经这里（私密页面是网页组件，只能下载）。
    handle("open:file", async value => {
      const [item] = parseItems([value], false);
      if (!item.etag) throw new Error("文件信息不完整");
      const raw = value as { contentType?: unknown };
      return this.opens.open({ path: item.path, etag: item.etag, size: item.size ?? 0, contentType: typeof raw.contentType === "string" ? raw.contentType.slice(0, 200) : undefined });
    });
    // 上传：本机路径只来自 preload（用户选择或拖入的 File），这里再核对一次是普通文件。
    submission("upload:add", async (value, check) => {
      const raw = (value && typeof value === "object" ? value : {}) as { items?: unknown; destination?: unknown; share?: unknown; access?: unknown };
      const destination = typeof raw.destination === "string" && (raw.destination === "" || raw.destination.endsWith("/")) && !raw.destination.startsWith("/") ? raw.destination : null;
      if (destination === null || !Array.isArray(raw.items) || !raw.items.length || raw.items.length > 100_000) throw new Error("上传参数不正确");
      const items = [];
      for (const entry of raw.items as Record<string, unknown>[]) {
        const local = typeof entry?.local === "string" ? entry.local : "";
        const remote = typeof entry?.path === "string" ? entry.path : "";
        if (!path.isAbsolute(local) || !remote.startsWith(destination) || remote.endsWith("/") || remote.includes("\0") || remote.split("/").some(part => part === ".." || part === "."))
          throw new Error("上传参数不正确");
        if (!destination.startsWith(".tgdrive/private/") && remote.startsWith(".tgdrive/")) throw new Error("这个位置不能上传");
        const stat = await fs.promises.stat(local).catch(() => null);
        if (!stat?.isFile()) throw new Error(`「${path.basename(local)}」不是可以上传的文件`);
        items.push({ local, path: remote, size: stat.size, mtime: stat.mtimeMs, type: typeof entry.type === "string" ? entry.type.slice(0, 200) : undefined,
          public: typeof entry.public === "boolean" ? entry.public : undefined, ifAbsent: (["skip", "suffix"] as const).find(value => value === entry.ifAbsent) });
      }
      const share = Array.isArray(raw.share) ? (raw.share as unknown[]).filter((item): item is string => typeof item === "string" && item.endsWith("/") && item.startsWith(destination)) : [];
      check();
      return { id: this.uploads.add(items, destination, { share, access: typeof raw.access === "string" && raw.access ? raw.access : null }) };
    });
    handle("upload:access", value => { this.uploads.setPrivateAccess(typeof value === "string" && value ? value : null); this.fetches.privateAccessChanged(); });
    // 本机下载任务（§7.9）：页面只传输入文本与云端文件夹，下载位置由主进程决定。
    handle("fetch:parse", async value => {
      const raw = (value && typeof value === "object" ? value : {}) as { input?: unknown; type?: unknown; cookies?: unknown };
      const type: DownloadType = raw.type === "http" || raw.type === "hls" || raw.type === "x" || raw.type === "youtube" ? raw.type : "auto";
      if (typeof raw.input !== "string") throw new Error("请输入链接或命令");
      const cookies = typeof raw.cookies === "string" ? raw.cookies : "";
      if (cookies.length > 32768) throw new Error("Cookie 文本不能超过 32 KB");
      return this.fetches.parse(raw.input, type, cookies);
    });
    const workspace = (event: IpcMainInvokeEvent) => {
      if (event.sender !== this.options.window()?.webContents || event.senderFrame !== event.sender.mainFrame)
        throw new Error("请在主窗口添加磁力任务");
    };
    handle("magnet:parse", (value, event) => {
      workspace(event);
      if (typeof value !== "string") throw new Error("请输入磁力链接");
      const sender = event.sender;
      return this.magnets.parse(value, progress => { if (!sender.isDestroyed()) sender.send("magnet:progress", progress); });
    });
    handle("magnet:route", (_value, event) => {
      workspace(event);
      return this.options.magnetStatus?.() ?? { mode: "blocked" as const, message: "当前版本无法确认网络设置" };
    });
    handle("magnet:cancel", (_value, event) => { workspace(event); this.magnets.cancelParse(); });
    handle("magnet:select", (value, event) => {
      workspace(event);
      const raw = value as { id?: unknown; indexes?: unknown; destination?: unknown; access?: unknown };
      if (typeof raw?.id !== "string" || !Array.isArray(raw.indexes) || typeof raw.destination !== "string")
        throw new Error("磁力选择参数不正确");
      if (raw.destination.startsWith(".tgdrive/private/") && (!raw.access || raw.access !== this.uploads.privateAccessToken()))
        throw new Error("请重新解锁私密空间");
      const ids = this.fetches.addMagnet(this.magnets.selection(raw.id, raw.indexes), raw.destination);
      this.magnets.cancelParse();
      return { ids };
    });
    submission("fetch:add", async (value, check) => {
      const raw = (value && typeof value === "object" ? value : {}) as { items?: unknown; destination?: unknown; access?: unknown };
      const destination = typeof raw.destination === "string" && (raw.destination === "" || raw.destination.endsWith("/")) && !raw.destination.startsWith("/")
        && !raw.destination.includes("\0") && !raw.destination.split("/").some(part => part === ".." || part === ".") ? raw.destination : null;
      if (destination === null || !Array.isArray(raw.items) || !raw.items.length || raw.items.length > 32) throw new Error("下载参数不正确");
      if (!destination.startsWith(".tgdrive/private/") && destination.startsWith(".tgdrive/")) throw new Error("这个位置不能保存");
      if (typeof raw.access === "string" && raw.access) { this.uploads.setPrivateAccess(raw.access); }
      const items = (raw.items as Record<string, unknown>[]).map(item => ({ ticket: String(item?.ticket ?? ""), name: typeof item?.name === "string" ? item.name : undefined }));
      check();
      return { ids: this.fetches.add(items, destination) };
    });
    submission("fetch:remux", async (value, check) => {
      const raw = (value && typeof value === "object" ? value : {}) as { items?: unknown };
      if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > 200) throw new Error("请选择 1 到 200 个视频");
      const items = (raw.items as Record<string, unknown>[]).map(item => ({ path: String(item?.path ?? ""), etag: String(item?.etag ?? ""),
        size: Number(item?.size), type: typeof item?.type === "string" ? item.type : null }));
      check();
      return { ids: this.fetches.addRemux(items) };
    });
    handle("fetch:control", async value => {
      const raw = (value && typeof value === "object" ? value : {}) as { id?: unknown; action?: unknown };
      if (typeof raw.id !== "string") return;
      if (raw.action === "pause") this.fetches.pause(raw.id);
      else if (raw.action === "resume") this.fetches.resume(raw.id);
      else if (raw.action === "cancel" || raw.action === "remove") await this.fetches.cancel(raw.id);
    });
    handle("fetch:search", async value => {
      const q = value as { offset: number; limit: number; sort: string; filter: string; query: string; type: string; unlocked: boolean };
      const access = this.uploads.privateAccessToken();
      const page = await this.fetches.search(q.offset, q.limit, q.sort, q.filter, q.query, q.type, q.unlocked);
      if (this.closed || !this.options.current() || access !== this.uploads.privateAccessToken()) throw new Error("下载任务访问权限已变化");
      return page;
    });
    handle("fetch:page", value => {
      const raw = value as { offset: number; limit: number; sort: string; filter: string; after?: string };
      return this.fetches.page(raw.offset, raw.limit, raw.sort, raw.filter, raw.after);
    });
    handle("fetch:clear", () => { this.fetches.clearFinished(); });
    handle("upload:pause", value => { if (typeof value === "string") this.uploads.pause(value); });
    handle("upload:resume", value => {
      if (typeof value !== "string") return;
      this.uploads.resume(value);
      this.fetches.uploadResumed(value);
    });
    handle("upload:cancel", async value => {
      if (typeof value !== "string") return;
      await this.uploads.cancel(value);
      if (!this.closed) { this.fetches.uploadRemoved(value); this.options.imageResult?.(value, "cancelled"); }
    });
    handle("upload:remove", value => {
      if (typeof value !== "string") return;
      this.uploads.remove(value);
      this.fetches.uploadRemoved(value);
      this.options.imageResult?.(value, "cancelled");
    });
    handle("upload:clear", () => this.historyAction(true, "clear"));
    handle("open:upload", async value => { if (typeof value === "string") await this.opens.upload(value); });
    handle("open:discard", async value => { if (typeof value === "string") await this.opens.discard(value); });
    handle("open:reveal", value => { if (typeof value === "string") return this.opens.reveal(value); });
  }

  /** 白名单内的操作复用正常传输流程。账号来自网关，页面只提供预期会话，模型不能选择存储空间。 */
  private async assistant(value: unknown, event: IpcMainInvokeEvent) {
    const { csrf, bucket, op, args } = value as { csrf: string; bucket: number; op: string; args: Record<string, unknown> };
    const current = () => this.matches(csrf, bucket) && this.options.fromDesktop(event);
    const store = this.options.store();
    if (!store || !current()) throw new Error("登录状态已改变，请重新发起操作");
    const account = await store.verifiedAccount(bucket, current);
    const check = () => { if (account.namespace !== this.options.namespace || !account.current()) throw new Error("登录状态已改变"); };
    const run = (channel: string, input?: unknown) => { check(); return this.channels.get(channel)!(input, event); };
    check();
    switch (op) {
      case "states": case "keep": case "remove": {
        const items = await verifiedFiles(this.options.upstream, args.items, account.current);
        return store.assistantCache(op, items, account.current);
      }
      case "download": {
        const items = parseItems(args.items, true);
        await verifiedFiles(this.options.upstream, items.filter(item => !item.path.endsWith("/")), account.current);
        return run("transfer:download", { items, subfolder: args.subfolder });
      }
      case "open": {
        const [item] = await verifiedFiles(this.options.upstream, [args], account.current);
        checkAssistantOpen(safeName(path.basename(item.path)));
        return run("open:file", { ...item, contentType: args.content_type });
      }
      case "parse": return run("fetch:parse", { input: args.text, type: args.type });
      case "add": return run("fetch:add", { items: args.items, destination: args.target, access: args.access });
      case "fetches": {
        const root = args.root;
        if (typeof root !== "string") throw new Error("无法确认对话目录");
        return this.fetches.list().filter(task => task.private === (args.private === true) && task.destination.startsWith(root));
      }
      case "reveal":
        if (!args.task_id) { run("transfer:reveal"); return { shown: "folder" }; }
        break;
      // 允许助手查看的本机文件夹（§7.12）。选择与移除只由用户在卡片或设置窗口里点击，助手的客户端工具不会发出这两个操作。
      case "folders": return this.folders.list(args.full === true);
      case "folder_choose": {
        const picked = await this.options.chooseFolder(event);
        check();
        return picked ? this.folders.add(picked) : null;
      }
      case "folder_remove": this.folders.remove(args.id); return this.folders.list(true);
      case "folder_scan": {
        const { sort, descending, offset, limit } = args;
        return this.folders.scan(args.id, (args.filter ?? {}) as FolderFilter, {
          sort: sort === "size" || sort === "modified" ? sort : "name", descending: descending === true,
          offset: Number.isSafeInteger(offset) && Number(offset) > 0 ? Number(offset) : 0,
          limit: Number.isSafeInteger(limit) ? Math.min(1000, Math.max(1, Number(limit))) : 200 }, account.current);
      }
      case "folder_check": return this.folders.resolve(args.id, args.files).map(({ path: file, size, modified }) => ({ path: file, size, modified }));
      case "folder_upload": {
        const target = args.target, items = Array.isArray(args.items) ? args.items as { from?: unknown; path?: unknown; size?: unknown; modified?: unknown }[] : [];
        if (!normalPath(target) || target && !target.endsWith("/") || !items.length || items.length > 1000
          || !items.every(item => normalPath(item?.path, target) && item.path && !item.path.endsWith("/"))) throw new Error("上传位置不正确");
        const files = this.folders.resolve(args.id, items.map(item => item.from));
        // 卡片上确认的是生成方案时的那些文件：之后变过的要重新确认。旧版界面不带大小与时间，不核对。
        const changed = files.find((file, index) => typeof items[index].size === "number" && (file.size !== items[index].size
          || typeof items[index].modified === "number" && items[index].modified !== 0 && file.modified !== items[index].modified));
        if (changed) throw new Error(`「${path.basename(changed.local)}」在列出之后被修改过，请让助手重新查看后再上传`);
        await run("upload:add", { items: files.map((file, index) => ({ local: file.local, path: items[index].path, type: contentType(file.path), ifAbsent: args.conflict === "suffix" ? "suffix" : "skip" })), destination: target });
        return { ok: files.length };
      }
      case "status": case "control": break;
      default: throw new Error("不支持此操作");
    }
    const root = args.root;
    if (!normalPath(root) || (root && !root.endsWith("/"))) throw new Error("无法确认对话目录");
    const downloads = this.downloads.list().filter(job => job.purpose === "save" && normalPath(job.path, root));
    const uploads = this.uploads.list().filter(job => normalPath(job.destination, root));
    if (op === "status") {
      const opens = this.opens.list().filter(item => normalPath(item.path, root));
      return { downloads, uploads, opens, store: await store.normalProgress(), settings: { downloadDir: this.downloadDir() } };
    }
    if (op === "reveal") {
      const job = downloads.find(item => item.id === args.task_id);
      if (!job) throw new Error("找不到这个下载任务");
      run("transfer:reveal", job.id);
      return { shown: job.status === "done" && job.target ? "file" : "folder" };
    }
    const action = args.action === "retry" ? "resume" : args.action;
    if (!(action === "pause" || action === "resume" || action === "cancel") || !Array.isArray(args.ids) || args.ids.length > 100)
      throw new Error("传输操作不正确");
    let ok = 0, missing = 0;
    for (const id of new Set(args.ids)) {
      if (downloads.some(job => job.id === id)) await run("transfer:" + action, id);
      else if (uploads.some(job => job.id === id)) await run("upload:" + action, id);
      else { missing++; continue; }
      ok++;
    }
    return { ok, missing };
  }

  private browserRows(unlocked = true): HistoryDownload[] {
    const allowed = unlocked && Boolean(this.uploads.privateAccessToken());
    return [...this.browser.values()].map<HistoryDownload>(item => {
      const locked = item.private && !allowed;
      return {
        id: item.id, kind: "file", purpose: "save", path: "", name: locked ? "私密下载" : item.name,
        status: item.status, target: locked ? null : item.target, locked, browser: true,
        bytes: item.bytes, size: item.size, files: 1, doneFiles: item.status === "done" ? 1 : 0,
        failedFiles: item.status === "failed" ? 1 : 0, error: locked ? null : item.error,
        speed: item.status === "running" ? item.speed : 0, local: false, created_at: item.created, updated_at: item.created,
        resumable: !locked && (item.status === "paused" || item.status === "failed") && Boolean(item.item?.canResume()),
      };
    });
  }

  private closeHistory() {
    const reader = this.history;
    if (!reader) return;
    this.history = undefined;
    clearTimeout(reader.idle);
    reader.rpc.close();
    void reader.worker.terminate();
  }

  private async readHistory<T>(method: "page" | "retry" | "clear" | "stats", query: Partial<HistoryQuery>) {
    if (!this.history) {
      const worker = new Worker(new URL("./transfer/history-worker.js", import.meta.url), {
        workerData: path.join(this.options.profile, "transfers.sqlite"), name: "tessera-history",
      });
      const failed = () => {
        if (this.history?.worker !== worker) return;
        this.options.log("warn", "传输历史读取线程异常退出");
        this.closeHistory();
      };
      worker.on("error", failed);
      worker.on("exit", failed);
      this.history = { worker, busy: 0, rpc: new Channel(worker, () => undefined) };
    }
    const reader = this.history;
    clearTimeout(reader.idle);
    reader.busy++;
    const access = this.uploads.privateAccessToken();
    const deadline = setTimeout(() => { if (this.history === reader) this.closeHistory(); }, 30000);
    try {
      const result = await reader.rpc.call<T>(method, [{ ...query, unlocked: Boolean(access) && query.unlocked !== false },
        query.upload ? [] : this.browserRows(query.unlocked !== false)]);
      if (this.closed || !this.options.current() || access !== this.uploads.privateAccessToken())
        throw new Error("传输访问权限已变化，请重试");
      return result;
    } finally {
      clearTimeout(deadline);
      if (!--reader.busy && this.history === reader) reader.idle = setTimeout(() => this.closeHistory(), 30000);
    }
  }

  private async historyPage(q: HistoryQuery) {
    if (!q || typeof q.upload !== "boolean" || !Number.isSafeInteger(q.page) || q.page < 1 ||
        !Number.isInteger(q.size) || q.size < 1 || q.size > 500 || typeof q.query !== "string" ||
        typeof q.type !== "string" || typeof q.unlocked !== "boolean" || !["all", "active", "attention", "done"].includes(q.group))
      throw new Error("传输分页参数不正确");
    const started = performance.now();
    const page = await this.readHistory<HistoryPage>("page", q);
    const elapsed = Math.round(performance.now() - started);
    if (elapsed >= 300) this.options.log("warn", `传输分页读取慢 elapsedMs=${elapsed} rows=${page.total}`);
    // 仅正在传输的行需要叠加尚未写入磁盘的进度。
    page.rows = page.rows.map(row => {
      if (row.status !== "running") return row;
      if ("private" in row) return row.private && (!q.unlocked || !this.uploads.privateAccessToken()) ? row : this.uploads.batchSummary(row.id) ?? row;
      if (row.browser) return row;
      const job = this.downloads.job(row.id);
      return job ? this.downloads.summary(job) : row;
    });
    return page;
  }

  private async historyAction(upload: boolean, action: "retry" | "clear") {
    const access = this.uploads.privateAccessToken();
    const ids = await this.readHistory<string[]>(action, { upload });
    let slice = performance.now();
    for (const id of ids) {
      if (performance.now() - slice >= 5) {
        await new Promise<void>(resolve => setImmediate(resolve));
        slice = performance.now();
      }
      if (this.closed || !this.options.current() || access !== this.uploads.privateAccessToken()) throw new Error("传输访问权限已变化");
      const wanted = action === "clear" ? "done" : "failed";
      if (upload) {
        const job = this.uploads.batchSummary(id);
        if (job?.status !== wanted) continue;
        if (action === "clear") this.uploads.remove(id);
        else if (!job.waitingAccess && (!job.private || this.uploads.privateAccessToken())) {
          this.uploads.resume(id); this.fetches.uploadResumed(id);
        }
      } else {
        const browser = this.browser.get(id);
        if (browser) {
          if (browser.status !== wanted) continue;
          if (action === "clear") this.browser.delete(id);
          else if (browser.item?.canResume()) browser.item.resume();
        } else {
          const job = this.downloads.job(id);
          if (!job || job.purpose !== "save" || this.downloads.summary(job).status !== wanted) continue;
          if (action === "clear") this.downloads.remove(id);
          else this.downloads.resume(id);
        }
      }
    }
    this.changed();
  }

  list(includeFetches = true, overview = false) {
    const started = performance.now();
    const browser = overview ? [] : this.browserRows();
    const downloads = overview ? [] : [...browser, ...this.downloads.list().filter(item => item.purpose === "save")].sort((a, b) => b.created_at - a.created_at);
    const config = this.options.config();
    const uploads = overview ? [] : this.uploads.list().map(row => row.private && !this.uploads.privateAccessToken()
      ? { ...row, name: "私密上传任务", destination: ".tgdrive/private/", error: null } : row), opens = this.opens.list(), fetches = includeFetches ? this.fetches.list() : [];
    const elapsed = Math.round(performance.now() - started);
    if (elapsed >= 200) this.options.log("warn", `传输列表读取慢 elapsedMs=${elapsed} downloads=${downloads.length} uploads=${uploads.length} fetches=${fetches.length}`);
    return { downloads, uploads, opens, fetches, settings: { ...config, downloadDir: this.downloadDir(), customDir: config.downloadDir !== null } };
  }

  private async control(value: unknown, action: "pause" | "resume" | "cancel" | "remove") {
    if (typeof value !== "string") return;
    const browser = this.browser.get(value);
    if (browser) {
      if (action === "pause" && browser.status === "running") browser.item?.pause();
      else if (action === "resume") {
        if (browser.private && !this.uploads.privateAccessToken()) throw new Error("请先解锁私密空间");
        if (!browser.item?.canResume()) throw new Error("此下载无法继续，请返回原位置重新下载");
        browser.item.resume();
      }
      else if (action === "cancel") browser.item?.cancel();
      if (action === "cancel" || action === "remove") this.browser.delete(value);
      this.changed();
      return;
    }
    if (action === "pause") this.downloads.pause(value);
    else if (action === "resume") this.downloads.resume(value);
    else if (action === "cancel") await this.downloads.cancel(value);
    else this.downloads.remove(value);
  }

  private targetOf(id: string) {
    const browser = this.browser.get(id);
    if (browser?.private && !this.uploads.privateAccessToken()) throw new Error("请先解锁私密空间");
    return browser?.target ?? this.downloads.job(id)?.target ?? null;
  }

  private updateSettings(value: unknown) {
    const patch = (value && typeof value === "object" ? value : {}) as Partial<TransferConfig> & { resetDir?: boolean };
    const next = { ...this.options.config() };
    if (typeof patch.askEveryTime === "boolean") next.askEveryTime = patch.askEveryTime;
    if (typeof patch.preventSleep === "boolean") next.preventSleep = patch.preventSleep;
    if (patch.downloadLimitKiB !== undefined) {
      const limit = Math.round(Number(patch.downloadLimitKiB));
      if (!Number.isFinite(limit) || limit < 0) throw new Error("限速不正确");
      next.downloadLimitKiB = limit;
    }
    if (patch.uploadLimitKiB !== undefined) {
      const limit = Math.round(Number(patch.uploadLimitKiB));
      if (!Number.isFinite(limit) || limit < 0) throw new Error("限速不正确");
      next.uploadLimitKiB = limit;
    }
    if (patch.resetDir === true) next.downloadDir = null;
    this.options.save(next);
    this.changed();
    return this.list();
  }

  // ---------- 网页组件发起的下载 ----------

  private browserDownload(item: DownloadItem) {
    const id = "b" + randomBytes(8).toString("base64url");
    const destination = prepareBrowserDownload(item, this.downloadDir(), this.options.config().askEveryTime);
    const record: BrowserDownload = { id, private: privateDownload(item), item, ...destination, created: Date.now(), status: "running", error: null,
      bytes: item.getReceivedBytes(), size: item.getTotalBytes(), speed: 0 };
    this.browser.set(id, record);
    const syncTarget = () => {
      if (record.target) return;
      const chosen = item.getSavePath();
      if (chosen) { record.target = chosen; record.name = path.basename(chosen); }
    };
    item.on("updated", (_event, state) => {
      syncTarget();
      record.status = state === "interrupted" ? "failed" : item.isPaused() ? "paused" : "running";
      record.error = state === "interrupted" ? item.canResume() ? "下载中断" : "下载中断，请返回原位置重新下载" : null;
      record.bytes = item.getReceivedBytes();
      record.size = item.getTotalBytes();
      record.speed = item.getCurrentBytesPerSecond();
      this.changed();
    });
    item.once("done", (_event, state) => {
      if (state === "cancelled") { this.browser.delete(id); this.changed(); return; }
      syncTarget();
      // done 后仅保留进度快照，历史行不再持有或调用原生 DownloadItem。
      record.bytes = item.getReceivedBytes();
      record.size = item.getTotalBytes();
      record.item = null;
      record.status = state === "completed" ? "done" : "failed";
      record.error = state === "completed" ? null : "下载中断，请返回原位置重新下载";
      this.changed();
      this.finished({ id, kind: "file", purpose: "save", path: "", name: record.private ? "私密下载" : record.name, status: record.status, target: record.private ? null : record.target, bytes: record.bytes, size: record.size,
        files: 1, doneFiles: record.status === "done" ? 1 : 0, failedFiles: record.status === "failed" ? 1 : 0, error: record.error, speed: 0, local: false, created_at: record.created, updated_at: Date.now() });
    });
    this.changed();
  }

  // ---------- 通知、阻止睡眠、状态推送 ----------

  private showSection(command: "go:uploads" | "go:downloads") {
    if (this.closed || !this.options.current()) return;
    // 用户点击通知时，原来的窗口可能已被关闭并重建。
    this.options.showWindow();
    const contents = this.options.window()?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const send = () => { if (!this.closed && this.options.current() && !contents.isDestroyed()) contents.send("shell:command", command); };
    if (contents.isLoadingMainFrame()) contents.once("did-finish-load", send);
    else send();
  }

  /** 下载完成：窗口不在前台时发系统通知，点击后在访达或资源管理器中显示。 */
  private finished(summary: DownloadSummary) {
    if (summary.status === "failed") this.options.log("warn", "文件下载失败 " + errorSummary(summary.error));
    if (summary.purpose !== "save") return;
    const window = this.options.window();
    if (window?.isVisible() && window.isFocused()) return;
    if (!Notification.isSupported()) return;
    const ok = summary.status === "done";
    if (this.options.notifyAllowed?.(ok ? "transfers" : "failures") === false) return;
    const title = ok ? "下载完成" : "下载未完成";
    const body = summary.kind === "folder"
      ? ok ? `「${summary.name}」${summary.files} 个文件已下载` : `「${summary.name}」有 ${summary.failedFiles} 个文件下载失败`
      : ok ? `「${summary.name}」已下载` : `「${summary.name}」：${summary.error ?? "下载失败"}`;
    const notification = new Notification({ title, body });
    notification.on("click", () => {
      if (this.closed || !this.options.current()) return;
      if (ok && summary.target && fs.existsSync(summary.target)) shell.showItemInFolder(summary.target);
      else { this.showSection("go:uploads"); }
    });
    notification.show();
  }

  /** 本机下载任务结束：窗口不在前台时发系统通知（按「下载任务」的通知开关），点击打开下载任务页。 */
  private fetchFinished(summary: FetchSummary) {
    if (summary.status === "failed") this.options.log("warn", "下载任务失败 " + summary.kind + " " + errorSummary(summary.error));
    const window = this.options.window();
    if ((window?.isVisible() && window.isFocused()) || !Notification.isSupported()) return;
    const ok = summary.status === "done";
    if (this.options.notifyAllowed?.(ok ? "offline" : "failures") === false) return;
    const remux = summary.kind === "remux";
    const notification = new Notification({ title: remux ? (ok ? "视频优化完成" : "视频优化失败") : ok ? "下载任务完成" : "下载任务失败",
      body: summary.private ? "请在下载任务中查看私密任务"
        : remux && ok ? (summary.phase === "unchanged" ? `「${summary.name}」结构正常，不需要优化` : `「${summary.name}」已更新为普通 MP4，原版本在回收站`)
        : ok ? `「${summary.name}」已保存` : `「${summary.name}」：${summary.error ?? "下载失败"}` });
    notification.on("click", () => { this.showSection("go:downloads"); });
    notification.show();
  }

  /** 一批上传结束：窗口不在前台时发系统通知，点击后打开目标文件夹。 */
  private uploadFinished(summary: UploadSummary) {
    if (summary.status === "failed") this.options.log("warn", "文件上传失败 " + errorSummary(summary.error));
    const window = this.options.window();
    if ((window?.isVisible() && window.isFocused()) || !Notification.isSupported()) return;
    const ok = summary.status === "done";
    if (this.options.notifyAllowed?.(ok ? "transfers" : "failures") === false) return;
    const notification = new Notification({ title: ok ? "上传完成" : "上传未完成",
      body: summary.private ? "请在传输中查看私密上传" : ok ? (summary.files === 1 ? `「${summary.name}」已上传` : `「${summary.name}」${summary.files} 个文件已上传`) : `「${summary.name}」有 ${summary.failedFiles} 个文件上传失败${summary.error ? `：${summary.error}` : ""}` });
    notification.on("click", () => { this.showSection("go:uploads"); });
    notification.show();
  }

  private changed() {
    if (this.closed || !this.options.current() || this.changeTimer) return;
    // 进度可能逐块上报，阻止睡眠的状态与界面通知共用一次统计。
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (this.closed || !this.options.current()) return;
      try {
        const active = this.options.config().preventSleep && this.activeCount() > 0;
        if (active && this.blocker === null) this.blocker = powerSaveBlocker.start("prevent-app-suspension");
        if (!active && this.blocker !== null) { powerSaveBlocker.stop(this.blocker); this.blocker = null; }
      } catch (reason) { this.options.log("warn", "同步传输电源状态失败 " + errorSummary(reason)); }
      try { this.options.activity?.(this.activity()); } catch (reason) { this.options.log("warn", "同步传输状态到菜单栏失败 " + errorSummary(reason)); }
      const contents = this.options.window()?.webContents;
      if (contents && !contents.isDestroyed()) {
        contents.send("transfer:changed");
        if (this.fetchChanged) contents.send("fetch:changed");
      }
      this.fetchChanged = false;
    }, 300);
  }
}

function parseItems(value: unknown, allowFolder: boolean): { path: string; etag?: string | null; size?: number }[] {
  if (!Array.isArray(value) || !value.length) throw new Error("请选择要下载的文件");
  if (value.length > MAX_ITEMS) throw new Error("一次最多下载 5000 项");
  return value.map(raw => {
    const item = (raw && typeof raw === "object" ? raw : {}) as { path?: unknown; etag?: unknown; size?: unknown };
    if (!normalPath(item.path) || !item.path) throw new Error("路径不正确");
    // 系统区（含私密空间）不经过下载队列：私密页面的下载由网页组件发起。
    if (item.path.endsWith("/")) { if (!allowFolder) throw new Error("只能打开文件"); return { path: item.path }; }
    const size = Number(item.size);
    return { path: item.path, etag: typeof item.etag === "string" ? item.etag : null, size: Number.isSafeInteger(size) && size >= 0 ? size : 0 };
  });
}
