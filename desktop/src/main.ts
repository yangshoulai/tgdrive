// Tessera 桌面端主进程（M0 外壳）。设计见 docs/desktop-client-design.md。
import { app, BrowserWindow, clipboard, dialog, safeStorage, powerMonitor, ipcMain, Menu, nativeImage, net, nativeTheme, Notification, protocol, screen, session, shell, systemPreferences, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type Session } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyProxy, loadConfig, normalizeGeneral, normalizeImageHost, normalizeProxy, normalizeServer, saveConfig, type AppConfig, type NotifyKind } from "./config.js";
import { Accounts, MAX_ACCOUNTS } from "./accounts.js";
import { CookieJar, seal, unseal } from "./cookies.js";
import { Connectivity, OfflineShelf, unreachable } from "./offline.js";
import { PendingQueue } from "./pending.js";
import { SCHEME, findLink, parseLink, sameServer, type DesktopLink } from "./links.js";
import { GrabberHandoff } from "./grabber-handoff.js";
import { PlatformLogins, type PlatformSite } from "./fetcher/logins.js";
import { clearPlatformSession, exportPlatformCookies, openPlatformLogin, platformSession, usePlatformSlot } from "./platform-login.js";
import { APP_ORIGIN, createUpstream, dropServiceWorkers, installGateway, netFetch, plainFetch, setProxyLogin } from "./gateway.js";
import { BiometricUnlock } from "./biometric.js";
import { DiskSpace } from "./disk-space.js";
import { IndexController } from "./indexing/controller.js";
import { MEANING, ModelFiles, OCR, SPEECH } from "./indexing/models.js";
import type { Models } from "./indexing/runtime.js";
import { cause, clean, type IndexLog } from "./indexing/log.js";
import { indexChange } from "./indexing/changes.js";
import { SyncClient } from "./sync/client.js";
import type { PairView } from "./sync/host.js";
import { registerSyncIpc } from "./sync/ipc.js";
import { syncHint, syncMenu, syncMenuKey } from "./sync/tray.js";
import { LocalStore } from "./store.js";
import { checkFile, removeFile, directoryUnder } from "./local-paths.js";
import { proxyLabel, torrentRoute, type TorrentRoute } from "./fetcher/torrent-network.js";
import { Transfers, type MagnetRouteStatus, type TransferActivity } from "./transfers.js";
import { ImageHost } from "./image-host.js";
import { YtDlp } from "./fetcher/ytdlp.js";
import { deviceId, editProtection, fileVault } from "./vault.js";
import { recoverOpenFiles } from "./open-storage.js";
import { MainLog, buildReport, errorSummary } from "./diagnostics.js";
import { idleWindowTimers, memoryDetails, resourceUsage } from "./resource-usage.js";
import { performanceSnapshot, recordRead, resetPerformance, startPreview } from "./performance.js";
import { monitorRuntime, processSnapshot } from "./runtime-diagnostics.js";
import { LOOPBACK, UpdateChecker, type ReleaseInfo } from "./update.js";
import { UpdateInstaller, githubFeed } from "./installer.js";
import { previewBounds } from "./video-size.js";
import { createVideo } from "./windows/video.js";
import { guardedHandle } from "./ipc.js";
import { createSettings } from "./windows/settings.js";
import { createMusic } from "./windows/music.js";
import { ConfirmWindow } from "./windows/confirm.js";
import { createFilePreviewWindow, registerFilePreviewIpc, type DocumentPayload, type FilePreviewContext, type ImagePayload } from "./windows/file-preview.js";
import { isPreviewFile, isPrivateKey, type PreviewFile } from "./windows/context.js";
import { wipeAppData } from "./reset.js";
import electronUpdater from "electron-updater";

const here = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_DIR_URL = pathToFileURL(path.join(here, "..", "connect")).href + "/";
const CONNECT_URL = LOCAL_DIR_URL + "index.html";
const DIAGNOSE_URL = LOCAL_DIR_URL + "diagnose.html";
const DESKTOP_URL = APP_ORIGIN + "/desktop/";
const CONNECTION_EDITOR_HEIGHT = 316;
const CONNECTION_EDITOR_MANUAL_HEIGHT = 596;
const CONNECTION_SHEET_TITLEBAR = 32;
const ALLOWED_PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write", "fullscreen", "persistent-storage", "media"]);

// 应用名决定默认数据目录与钥匙串项（「<应用名> Safe Storage」，Cookie 罐、本机副本密钥、Touch ID 密码都靠它）。
// 安装版叫 Tessera（package.json 的 productName）；开发时（electron .）用 tessera-desktop，两者的数据和钥匙串项互不影响。
if (!app.isPackaged) {
  app.setName("tessera-desktop");
  app.setPath("userData", path.join(app.getPath("appData"), "tessera-desktop"));
}
// 开发与验证：TESSERA_DESKTOP_PROFILE 指定独立的应用数据目录（设置、Cookie 罐、存储分区），不影响日常使用的数据。
if (process.env.TESSERA_DESKTOP_PROFILE) app.setPath("userData", path.resolve(process.env.TESSERA_DESKTOP_PROFILE));
// 智能索引的隐藏解析窗口用 <video> 从 tessera-index:// 读取视频做画面采样；媒体元素要分段读取，协议必须在 ready 之前注册为可流式读取、支持 CORS 的特权协议（画面要以 CORS 方式读取，否则画布被污染、取不出图片；只能调用一次，新增协议并到这里）。
protocol.registerSchemesAsPrivileged([{ scheme: "tessera-index", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }]);

if (process.argv.includes("--selftest")) {
  const { runSelftest } = await import("./selftest.js");
  app.whenReady().then(runSelftest);
} else {
  start();
}

/** 重置应用（§6「高级」）：上次运行标记了待重置时，在打开任何数据之前删除本机数据（范围见 reset.ts）。 */
function finishReset() {
  const userData = app.getPath("userData"), marker = path.join(userData, "reset-pending");
  if (!fs.existsSync(marker)) return;
  // electron-updater 的下载目录；开发与独立数据目录不碰安装版的更新包。
  const caches = process.platform === "darwin" ? path.join(app.getPath("home"), "Library", "Caches") : process.env.LOCALAPPDATA;
  const updates = app.isPackaged && !process.env.TESSERA_DESKTOP_PROFILE && caches ? path.join(caches, "tessera-desktop-updater") : null;
  const left = wipeAppData(userData, { storage: loadConfig().store.location, updates });
  fs.rmSync(marker, { force: true });
  if (left.length) void app.whenReady().then(() => dialog.showMessageBox({ type: "warning", message: "部分本机数据没有删除",
    detail: "可能正被其他程序占用或没有权限。退出 Tessera 后可以手动删除：\n" + left.slice(0, 5).join("\n") }));
}

function start() {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  finishReset();
  const log = new MainLog(path.join(app.getPath("userData"), "logs", "main.log"), app.getPath("home"));
  const indexLog: IndexLog = (level, event, detail) => { log.write(level, "智能索引", event, ...(detail && Object.keys(detail).length ? [detail] : [])); };
  const activeStorage = new Map<number, string>();
  let storageOperation = 0;
  monitorRuntime(log, () => [...activeStorage].slice(-4).map(([id, method]) => method + "#" + id).join(","));
  let config: AppConfig = loadConfig();
  const localUiRoot = !app.isPackaged && process.env.TESSERA_LOCAL_UI === "1" ? path.resolve(here, "../../web/dist") : undefined;
  const previewSection = localUiRoot && process.argv.find(arg => /^--settings=[a-z-]{1,32}$/.test(arg))?.slice(11);
  log.write("info", `启动 Tessera ${app.getVersion()}（Electron ${process.versions.electron}，${process.platform} ${process.arch}）`);
  const manifest = (() => { try { return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), "package.json"), "utf8")) as { tessera?: { releases?: string } }; } catch { return {}; } })();
  let updates: UpdateChecker | null = null;
  let installer: UpdateInstaller | null = null;
  // 硬件加速（§6「高级」）：必须在应用就绪前决定，修改后重启生效。
  if (!config.general.hardwareAcceleration) app.disableHardwareAcceleration();
  // 开机启动时只出现在菜单栏，不弹出窗口。
  const startHidden = process.argv.includes("--hidden") || (process.platform === "darwin" && (() => { try { return app.getLoginItemSettings().wasOpenedAtLogin; } catch { return false; } })());
  let win: BrowserWindow | null = null;
  let connectWindow: BrowserWindow | null = null;
  let ses: Session, foreground: Session;
  let covers: Session[], coverReads: Session;
  let store: LocalStore | null = null;
  // 本机索引用上次用量；传输统计由只读线程限时采样，故障时仍能导出日志。
  let coverSample: { at: number; reading: number; waiting: number; painting: number } | undefined;
  let lastUsage: Record<string, unknown> | null = null;
  let biometric: BiometricUnlock | null = null;
  let cookiesJar: CookieJar | null = null;
  let accounts: Accounts | null = null;
  /** 平台登录与 Touch ID 当前用的账号后缀。 */ let accountSlot = "";
  let transfers: Transfers | null = null;
  let indexController: IndexController | null = null;
  /** 当前登录账号的智能索引工厂。设置里关闭智能索引时不调用它：没有工作线程、子进程和定时任务。 */
  let createIndex: (() => IndexController) | null = null;
  let models: Required<Models>;
  // 文件夹同步（docs/folder-sync-design.md）：每个账号一个工作线程。设置里关闭时不启动。
  let syncClient: SyncClient | null = null;
  let createSync: (() => SyncClient) | null = null;
  let syncViews: PairView[] = [];
  /** 正在退出的旧线程：同一个账号重新启动同步前要等它放开记录文件。 */
  let syncClosing: Promise<void> = Promise.resolve();
  const syncTrouble = new Set<string>();
  function updateSync(views: PairView[]) {
    const before = syncMenuKey(syncViews);
    syncViews = views;
    win?.webContents.send("sync:changed", views);
    if (syncMenuKey(views) !== before) updateTray();
    // 每个文件夹从正常变成需要处理时提醒一次；断网会自己恢复，不提醒。
    for (const view of views) {
      const trouble = view.status === "attention" || view.status === "stopped" && !["offline", "login", "server", "error"].includes(view.reason ?? "");
      if (!trouble) { if (view.status === "synced" || view.status === "paused") syncTrouble.delete(view.id); continue; }
      if (syncTrouble.has(view.id)) continue;
      syncTrouble.add(view.id);
      if (!notifyAllowed("failures") || !Notification.isSupported() || win?.isFocused()) continue;
      const body = view.held.local + view.held.remote ? "有较多文件等待确认删除" : view.conflicts ? "两边都改过同一个文件，两份都已保留" : view.message ?? "有文件没能同步";
      const notice = new Notification({ title: `「${path.basename(view.local)}」需要处理`, body });
      notice.on("click", () => { showWindow(); command("go:sync"); });
      notice.show();
    }
    for (const id of syncTrouble) if (!views.some(view => view.id === id)) syncTrouble.delete(id);
  }
  /** 托盘「文件夹同步」里的操作；失败时弹窗说明，菜单里没有别的地方可以显示。 */
  function syncTrayMenu() {
    const openSync = (id?: string) => { showWindow(); command("go:sync"); if (id) command(`go:sync:${id}`); };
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
      open: openSync, openCloud: remote => { showWindow(); command(`go:folder:${remote}`); },
    });
  }
  function stopSync() {
    const old = syncClient; syncClient = null;
    if (old) updateTray();
    if (old) syncClosing = Promise.all([syncClosing, old.close().catch(() => undefined)]).then(() => undefined);
    if (syncViews.length) updateSync([]);
    return syncClosing;
  }
  /** 按当前登录和设置启动或停止同步。 */
  async function applySync() {
    updateTray(); // 开关变化后显示或收起托盘里的「文件夹同步」
    if (!config.general.folderSync || !createSync) { await stopSync(); return; }
    const create = createSync;
    await syncClosing;
    if (syncClient || createSync !== create || !config.general.folderSync) return;
    syncClient = create();
    updateTray();
  }
  /** 手动传输优先：同步只用限速里剩下的部分（至少一成，不会完全停住），并且只用一路。 */
  function syncLimits() {
    const busy = transferActivity, left = (cap: number, used: number) => cap ? Math.max(cap / 10, cap - used) : 0;
    return { upload: left(config.transfer.uploadLimitKiB * 1024, busy?.upload ?? 0), download: left(config.transfer.downloadLimitKiB * 1024, busy?.download ?? 0),
      yielding: Boolean(busy && busy.uploads + busy.downloads) };
  }
  /** 系统和应用自己的文件夹不能同步。 */
  function syncProtected() {
    const home = app.getPath("home"), env = process.env;
    const system = process.platform === "win32" ? [env.SystemRoot, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramData, env.APPDATA, env.LOCALAPPDATA]
      : ["/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/private/etc", path.join(home, "Library")];
    return [app.getPath("userData"), store?.root(), ...system].filter((item): item is string => Boolean(item));
  }
  const indexUpdated = () => {
    win?.webContents.send("smart-index:updated");
    settings.window()?.webContents.send("smart-index:updated");
  };
  const resetIndex = () => {
    win?.webContents.send("smart-index:reset");
    settings.window()?.webContents.send("smart-index:reset");
  };
  let imageHost: ImageHost | null = null;
  let screenLocked = false, asleep = false;
  let cleanup: Promise<void> | null = null;
  let transferGeneration = 0;
  let disk: DiskSpace | null = null;
  function warnOpenFiles() {
    log.write("warn", "有本机编辑临时文件未能加密或清理");
    void dialog.showMessageBox({ type: "warning", message: "有本机文件未能安全保存或清理",
      detail: "为避免丢失修改，未能确认加密保存的文件仍保留在本机，可能含有明文。请关闭外部编辑器，检查磁盘空间和系统安全存储后重新启动 Tessera。" });
  }
  function detachTransfers() {
    transferGeneration++;
    indexController?.close(); indexController = null; createIndex = null;
    createSync = null; void stopSync();
    resetPerformance();
    coverSample = undefined;
    store?.revokeActions();
    disk?.stop();
    disk = null;
    const old = transfers;
    transfers = null;
    updateTransferActivity(null);
    imageHost?.close();
    imageHost = null;
    settings.window()?.webContents.send("shell:settings", publicGeneral());
    win?.webContents.send("shell:settings", publicGeneral());
    updateTray();
    if (old) {
      const work = old.close().catch(warnOpenFiles).finally(() => { if (cleanup === work) cleanup = null; });
      cleanup = work;
    }
    return cleanup ?? Promise.resolve();
  }
  // 平台账号（§7.9）：本机解析 X、YouTube 需要登录时用；退出 Tessera 账号或更换服务器时清除。
  let logins: PlatformLogins | null = null;
  let connectivity: Connectivity | null = null;
  let shelf: OfflineShelf | null = null;
  let pending: PendingQueue | null = null;
  let connecting = false;
  let switchingServer = false;
  let changingStoreLocation = false;
  let connectionVersion = 0;
  const currentConnection = () => connectionVersion;
  const activeServer = () => switchingServer ? null : config.server;

  // tessera:// 链接（§4.9 [2]）：macOS 经 open-url（冷启动时在就绪前到达），Windows 经命令行参数（首次启动与 second-instance）。
  // 就绪前收到的先记下，创建窗口后再处理；交给页面的链接由页面挂载或收到通知后取走（shell:take-link）。
  let earlyLink: DesktopLink | null = null;
  let readyLink: DesktopLink | { kind: "conversation"; id: string } | null = null;
  let grabberLink: { link: Extract<DesktopLink, { kind: "download" }>; until: number } | null = null;
  let grabberTimer: ReturnType<typeof setTimeout> | undefined;
  let grabberSupported = false;
  function clearGrabberLink() {
    clearTimeout(grabberTimer);
    grabberTimer = undefined;
    grabberLink = null;
  }
  const grabber = new GrabberHandoff({
    // 等已登录的新界面主动声明支持，避免脚本提示成功后由旧界面丢弃参数。
    ready: () => app.isReady() && Boolean(win) && grabberSupported,
    unavailable: () => log.write("warn", "无法监听抓取脚本的本机交接端口"),
    deliver: link => {
      if (!sameServer(link.server, activeServer()) || grabberLink) return false;
      grabberLink = { link, until: Date.now() + 60_000 };
      grabberTimer = setTimeout(clearGrabberLink, 60_000);
      grabberTimer.unref();
      showWindow();
      const contents = win?.webContents;
      if (contents && isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:link-available");
      return true;
    },
  });
  app.on("open-url", (event, url) => { event.preventDefault(); receiveLink(url); });
  app.on("second-instance", (_event, argv) => {
    const link = findLink(argv);
    if (link) receiveLink(link);
    else if (win) showWindow();
  });
  { const initial = findLink(process.argv); if (initial) receiveLink(initial); }

  // 已经提示过的剪贴板网址（只存摘要，最多 50 个），同一网址只提示一次，重启后也不再提示。
  const clipboardFile = () => path.join(app.getPath("userData"), "profiles", "default", "clipboard-seen.json");
  const clipboardDigests = new Set<string>();
  const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
  { try { for (const item of JSON.parse(fs.readFileSync(clipboardFile(), "utf8")) as string[]) clipboardDigests.add(item); } catch { /* 没有记录 */ } }
  const clipboardSeen = (url: string) => clipboardDigests.has(digest(url));
  function rememberClipboard(url: string) {
    clipboardDigests.add(digest(url));
    const list = [...clipboardDigests].slice(-50);
    try { fs.mkdirSync(path.dirname(clipboardFile()), { recursive: true }); fs.writeFileSync(clipboardFile(), JSON.stringify(list)); } catch { /* 下次再写 */ }
  }
  /** 剪贴板里是一个 http(s) 网址时返回它（去掉首尾空白），否则 null。 */
  async function clipboardUrl() {
    const text = (await clipboard.readText()).trim();
    if (!text || text.length > 4096 || /\s/.test(text)) return null;
    try { const url = new URL(text); return url.protocol === "https:" || url.protocol === "http:" ? text : null; } catch { return null; }
  }
  /**
   * direct：从菜单栏点的，直接打开新建表单；否则在窗口里显示一条可关闭的提示。
   * 先暂存再通知页面来取（启动时窗口获得焦点早于页面挂载，直接发送会丢）。
   */
  let clipOffer: { url: string; direct: boolean } | null = null;
  function offerClipboard(url: string, direct: boolean) {
    clipOffer = { url, direct };
    const contents = win?.webContents;
    if (contents && isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:clipboard-available");
  }

  function receiveLink(raw: string) {
    const link = parseLink(raw);
    if (!link) { console.warn("忽略无法识别的 tessera:// 链接"); return; }
    if (link.kind === "download-handoff") {
      grabber.register(link);
      if (win) showWindow();
      return;
    }
    if (!app.isReady() || !win) { earlyLink = link; return; }
    void deliverLink(link);
  }

  async function deliverLink(link: DesktopLink) {
    showWindow();
    if (!config.server) {
      await dialog.showMessageBox(win!, { type: "info", message: "还没有连接服务器", detail: "先在连接页填写服务器地址并登录，再打开这个链接。", buttons: ["好"] });
      return;
    }
    if (!sameServer(link.server, config.server)) {
      const browser = link.kind === "share" ? `${link.server}/s/${link.token}` : null;
      const { response } = await dialog.showMessageBox(win!, {
        type: "info", message: "这个链接来自另一个服务器",
        detail: `链接指向 ${link.server}，Tessera 当前连接的是 ${config.server}。同时连接多个服务器以后支持。`,
        buttons: browser ? ["在浏览器中打开", "好"] : ["好"], defaultId: 0, cancelId: browser ? 1 : 0,
      });
      if (browser && response === 0) void shell.openExternal(browser);
      return;
    }
    readyLink = link;
    const contents = win?.webContents;
    if (contents && isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:link-available");
  }

  function showWindow() {
    if (!win) { win = createWindow(); return; }
    if (win.webContents.isCrashed()) win.webContents.reload();
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
  }

  function createTray() {
    // macOS 菜单栏用单色模板图（随浅色、深色自动反色）；Windows 托盘不认模板图，用彩色应用标志。
    const windows = process.platform === "win32";
    const icon = nativeImage.createFromPath(path.join(here, "..", "assets", windows ? "tray-win.ico" : "trayTemplate.png"));
    if (!windows) icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip("Tessera");
    updateTray();
    // Windows 习惯单击托盘图标打开窗口；macOS 单击弹出菜单。
    if (windows) {
      tray.on("click", showWindow);
      tray.on("right-click", openTrayMenu);
    }
  }
  // Windows 设置常驻菜单后不再派发 right-click。由这里单独弹出，播放和更新进度变化不会替换打开中的菜单。
  let trayMenu: Menu | null = null;
  function openTrayMenu() {
    if (!tray || tray.isDestroyed() || quitting) return;
    const menu = trayMenu = buildTrayMenu();
    const point = screen.getCursorScreenPoint();
    let shown = false;
    menu.once("menu-will-show", () => { shown = true; });
    menu.once("menu-will-close", () => { if (trayMenu === menu) trayMenu = null; });
    tray.popUpContextMenu(menu, point);
    // 通知区交接前台窗口时，系统可能拒绝第一次显示。仅在完全没显示过时重试，用户取消后不能重新弹出。
    setTimeout(() => {
      if (shown || trayMenu !== menu || !tray || tray.isDestroyed() || quitting) return;
      log.write("warn", "托盘右键菜单未显示，重试一次");
      tray.popUpContextMenu(menu, point);
    }, 150);
  }
  type NowPlaying = { title: string; artist: string; playing: boolean; canNavigate: boolean; muted?: boolean; failed?: boolean; audio?: boolean };
  type PlaybackOwner = "workspace" | "music";
  const playbackByWindow: Record<PlaybackOwner, NowPlaying | null> = { workspace: null, music: null };
  let playbackOwner: PlaybackOwner | null = null;
  /** 正在看视频时智能索引让路；只听音乐不影响。旧界面不说明类型，工作区里的播放按视频处理。 */
  const watching = () => videoWindow.active() || !!playbackByWindow.workspace?.playing && !playbackByWindow.workspace.audio;
  const nowPlaying = () => playbackOwner && playbackByWindow[playbackOwner];
  // 菜单由最近开始播放的窗口接管。私密音乐仍在工作区内播放，切换来源时暂停另一处。
  function updatePlayback(owner: PlaybackOwner, next: NowPlaying | null) {
    const previous = playbackByWindow[owner], visible = nowPlaying();
    if (visible && next && previous && previous.title === next.title && previous.artist === next.artist &&
        previous.playing === next.playing && previous.canNavigate === next.canNavigate &&
        previous.muted === next.muted && previous.audio === next.audio && previous.failed === next.failed) return;
    playbackByWindow[owner] = next;
    const other = owner === "music" ? "workspace" : "music";
    if (next?.playing && !previous?.playing) {
      playbackOwner = owner;
      if (playbackByWindow[other]?.playing) {
        if (other === "music") music.control({ action: "pause" });
        else win?.webContents.send("shell:command", "player:pause");
      }
    } else if (!next && playbackOwner === owner) playbackOwner = playbackByWindow[other] ? other : null;
    else if (next && !playbackOwner) playbackOwner = owner;
    if (nowPlaying() !== visible) updateTray();
  }
  // 进行中的传输（§6「菜单栏」）：macOS 在图标旁显示 ↑上传 ↓下载 的数量，提示文字带速度，菜单第一组可打开对应页面。
  let transferActivity: TransferActivity | null = null;
  const transferCount = (state: TransferActivity | null) => state ? `${state.uploads}/${state.downloads}/${state.fetches}` : "";
  function updateTransferActivity(next: TransferActivity | null) {
    const idle = !next || !next.uploads && !next.downloads && !next.fetches;
    const previous = transferActivity;
    transferActivity = idle ? null : next;
    if (previous || transferActivity) syncClient?.limits(syncLimits());
    // 数量变化才重建菜单；只有速度变化时只刷新标题与提示，不打断打开中的菜单。
    if (transferCount(previous) !== transferCount(transferActivity)) updateTray();
    else refreshTrayLabels();
  }
  function rate(bytes: number) {
    if (bytes < 1024) return `${Math.round(bytes)} B/s`;
    const units = ["KB/s", "MB/s", "GB/s"];
    let value = bytes / 1024, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
  }
  function transferSummary(state: TransferActivity) {
    const parts = [];
    if (state.uploads) parts.push(`上传 ${state.uploads} 项${state.upload > 0 ? `（${rate(state.upload)}）` : ""}`);
    if (state.downloads) parts.push(`下载 ${state.downloads} 项${state.download > 0 && !state.fetches ? `（${rate(state.download)}）` : ""}`);
    if (state.fetches) parts.push(`下载任务 ${state.fetches} 个`);
    return parts.join(" · ");
  }
  function refreshTrayLabels() {
    if (!tray || tray.isDestroyed()) return;
    const playing = nowPlaying(), activity = transferActivity, sync = syncHint(syncClient ? syncViews : null);
    if (process.platform === "darwin") {
      const marks = [music.inTray() ? "♪" : "", activity?.uploads ? `↑${activity.uploads}` : "",
        activity && activity.downloads + activity.fetches ? `↓${activity.downloads + activity.fetches}` : ""].filter(Boolean);
      tray.setTitle(marks.join(" "));
    }
    const lines = ["Tessera", ...(playing ? [playing.title] : []), ...(activity ? [transferSummary(activity)] : []), ...(sync ? [sync] : [])];
    tray.setToolTip(lines.join(" · "));
  }
  function updateTray() {
    if (!tray || tray.isDestroyed()) return;
    refreshTrayLabels();
    if (process.platform !== "win32") tray.setContextMenu(buildTrayMenu());
  }
  function buildTrayMenu() {
    const playing = nowPlaying();
    const inTray = music.inTray();
    const owner = playbackOwner === "music" ? music.window() : null;
    const controlMusic = (action: "retry" | "toggleMute") => {
      if (owner && owner === music.window() && !owner.isDestroyed()) owner.webContents.send("music:control", { action });
    };
    const placement: MenuItemConstructorOptions[] = inTray ? [
      { label: "恢复播放器", click: music.show },
      { label: "放回主窗口", click: music.dock },
      { label: "关闭音乐播放器", click: music.close },
    ] : owner ? [
      { label: process.platform === "darwin" ? "移到菜单栏" : "移到系统托盘", click: music.moveToTray },
    ] : [];
    const player: MenuItemConstructorOptions[] = playing ? [
      { label: playing.artist ? `${playing.title} — ${playing.artist}` : playing.title, enabled: false },
      { label: playing.failed ? "重试播放" : playing.playing ? "暂停" : "播放", click: () => {
        if (playing.failed) controlMusic("retry");
        else command("player:toggle");
      } },
      { label: "上一首", enabled: playing.canNavigate, click: () => command("player:previous") },
      { label: "下一首", enabled: playing.canNavigate, click: () => command("player:next") },
      ...(owner && playing.muted !== undefined ? [{ label: playing.muted ? "取消静音" : "静音",
        click: () => controlMusic("toggleMute") }] : []),
    ] : [];
    const activity = transferActivity;
    const openSection = (id: string) => { showWindow(); command(id); };
    const transfersMenu: MenuItemConstructorOptions[] = activity ? [
      ...(activity.uploads || activity.downloads ? [{ label: `传输中：${[activity.uploads ? `上传 ${activity.uploads} 项` : "", activity.downloads ? `下载 ${activity.downloads} 项` : ""].filter(Boolean).join("，")}`,
        click: () => openSection("go:uploads") }] : []),
      ...(activity.fetches ? [{ label: `下载任务：${activity.fetches} 个进行中`, click: () => openSection("go:downloads") }] : []),
      { type: "separator" as const },
    ] : [];
    return Menu.buildFromTemplate([
      ...(config.general.folderSync ? [...syncTrayMenu(), { type: "separator" as const }] : []),
      ...transfersMenu,
      ...player,
      ...placement,
      ...(player.length || placement.length ? [{ type: "separator" as const }] : []),
      { label: "文件外链", submenu: [
        ...(imageHost?.menu() ?? [{ label: "最近复制", enabled: false }, { label: "登录后可记录图片和文件", enabled: false }]),
        { type: "separator" },
        { label: "打开文件外链设置", click: () => settings.open("image-host") },
      ] },
      { type: "separator" },
      { label: "打开 Tessera", click: showWindow },
      { label: "设置", click: () => settings.open() },
      { type: "separator" },
      { label: "退出 Tessera", click: () => { quitting = true; app.quit(); } },
    ]);
  }
  // 关闭窗口时缩到菜单栏（托盘），传输与助手的运行不中断；从菜单栏、程序坞或再次启动应用时恢复（§6「关闭窗口时」）。
  // 真正退出：应用菜单「退出」、⌘Q、菜单栏的「退出 Tessera」。
  let quitting = false;
  let tray: Tray | null = null;
  // 确认文档未保存修改和本机未上传改动后，再停下传输并退出。
  let confirmedQuit = false;
  let checkingQuit = false;
  app.on("before-quit", event => {
    quitting = true;
    if (confirmedQuit || (!transfers && !cleanup)) return;
    event.preventDefault();
    if (checkingQuit) return;
    checkingQuit = true;
    const quittingTransfers = transfers;
    void documentWindow.closeForQuit().then(async ok => {
      await cleanup;
      return ok && (!quittingTransfers || await quittingTransfers.opens.beforeQuit()) && await confirmSyncQuit();
    }).then(async ok => {
      if (!ok) { quitting = false; return; }
      // 磁盘异常时也不能让退出一直等日志写入。
      await Promise.race([log.drain(), new Promise(resolve => setTimeout(resolve, 500))]);
      confirmedQuit = true;
      app.quit();
    }).catch(error => { quitting = false; console.warn("无法完成退出前检查", error); }).finally(() => { checkingQuit = false; });
  });
  /** 还有文件没传到云端就退出：另一台电脑会看不到这些修改。下次启动会接着传，所以只提醒。 */
  async function confirmSyncQuit() {
    const count = syncViews.reduce((sum, view) => sum + view.pending, 0);
    if (!count) return true;
    const options = { type: "question" as const, message: `还有 ${count} 个文件没有同步到云端`, detail: "现在退出，其他电脑暂时看不到这些修改。下次打开 Tessera 时会继续同步。", buttons: ["继续同步", "仍然退出"], defaultId: 0, cancelId: 0, noLink: true };
    const { response } = win && win.isVisible() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    return response === 1;
  }
  // 被结束进程（SIGTERM）时直接退出：不缩到菜单栏、不弹询问；未上传的本机修改仍保留在「传输 → 本机打开」。
  process.on("SIGTERM", () => {
    confirmedQuit = true; quitting = true;
    app.quit();
  });
  // 传输数据库等到确实退出（所有窗口都已关闭）才关：退出可能被页面取消，提前关掉会让应用留下一个打不开任务的状态。
  app.on("will-quit", () => { clearGrabberLink(); grabber.close(); void detachTransfers(); });
  // 页面有未保存的修改（beforeunload）时 Electron 会静默取消关闭；退出中改为询问，取消就恢复成未退出。
  // 文档窗口有自己的询问（见 documentWindow），这里只管其他窗口。
  app.on("web-contents-created", (_event, contents) => {
    // 输入框与选中的文字：页面没有自己的右键菜单时，给出系统的编辑菜单（Electron 默认什么也不显示）。
    contents.on("context-menu", (_menuEvent, params) => {
      const editable = params.isEditable, selected = params.selectionText.trim().length > 0;
      if (!editable && !selected) return;
      const flags = params.editFlags;
      const template: Electron.MenuItemConstructorOptions[] = editable ? [
        { role: "undo", label: "撤销", enabled: flags.canUndo }, { role: "redo", label: "重做", enabled: flags.canRedo }, { type: "separator" },
        { role: "cut", label: "剪切", enabled: flags.canCut }, { role: "copy", label: "复制", enabled: flags.canCopy },
        { role: "paste", label: "粘贴", enabled: flags.canPaste }, { role: "pasteAndMatchStyle", label: "粘贴为纯文本", enabled: flags.canPaste },
        { type: "separator" }, { role: "selectAll", label: "全选", enabled: flags.canSelectAll },
      ] : [{ role: "copy", label: "复制" }];
      const owner = BrowserWindow.fromWebContents(contents) ?? undefined;
      Menu.buildFromTemplate(template).popup(owner ? { window: owner } : {});
    });
    contents.on("will-prevent-unload", event => {
      if (!quitting || contents.listenerCount("will-prevent-unload") > 1) return;
      const owner = BrowserWindow.fromWebContents(contents);
      const options = { type: "warning" as const, message: "有未保存的修改，仍然退出？", detail: "退出后这些修改会丢失。",
        buttons: ["取消", "退出"], defaultId: 0, cancelId: 0 };
      const leave = (owner ? dialog.showMessageBoxSync(owner, options) : dialog.showMessageBoxSync(options)) === 1;
      if (leave) event.preventDefault();
      else {
        quitting = false; confirmedQuit = false;
        transfers?.opens.resumeAfterCancelledQuit();
      }
    });
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin" && (!tray || !config.general.closeToTray)) app.quit(); });
  app.on("activate", () => showWindow());
  // 页面自身发起的请求遇到代理认证（网关之外的少数情况）：同一地址只用保存的账号试一次。
  const proxyTried = new Map<string, ReturnType<typeof setTimeout>>();
  let activeProxy: AppConfig["proxy"] | null = null, updaterLogin = false;
  const activeProxyCredentials = () => activeProxy ? proxyCredentials(activeProxy) : null;
  async function applyProductionProxy(proxy: AppConfig["proxy"]) {
    // Electron 的代理、认证缓存和连接全部更新后，再提供与当前代理匹配的凭据。
    activeProxy = null;
    transfers?.fetches.pauseMagnets();
    for (const timer of proxyTried.values()) clearTimeout(timer);
    proxyTried.clear();
    await Promise.all([ses, foreground, ...covers, coverReads].map(pool => applyProxy(pool, proxy)));
    // 自动更新的下载用 electron-updater 自己的会话，同样走这个代理（§6「网络代理」）。
    await applyProxy(session.fromPartition("electron-updater", { cache: false }), proxy);
    // 平台账号的登录窗口同样走这个代理。
    await applyProxy(platformSession(), proxy);
    activeProxy = proxy;
    transfers?.fetches.resumeMagnets();
  }
  // 磁力下载的网络线路（docs/desktop-client-design.md §7.9「磁力网络代理」）：默认只经应用的网络代理，
  // 没有可用代理时不连接；用户在设置里明确允许后才直接连接节点并使用 DHT。
  const MAGNET_PROBE = "https://tracker.invalid/announce";
  async function magnetRoute(): Promise<TorrentRoute> {
    const proxy = activeProxy;
    if (!proxy) throw new Error("网络设置正在切换，请稍后重试");
    if (config.general.magnetNetwork === "direct") return { direct: true };
    if (proxy.mode === "direct")
      throw new Error("应用设置为直接连接，磁力下载没有可用的代理。请在「设置 → 网络代理」启用代理，或允许磁力直接连接");
    if (proxy.mode === "system" && /^DIRECT\b/i.test((await ses.resolveProxy(MAGNET_PROBE)).trim()))
      throw new Error("系统没有设置代理，磁力下载没有可用的代理。请在「设置 → 网络代理」填写代理，或允许磁力直接连接");
    return torrentRoute(proxy.mode, proxy.mode === "fixed" ? proxy.rules : "", url => ses.resolveProxy(url), activeProxyCredentials());
  }
  async function magnetStatus(): Promise<MagnetRouteStatus> {
    try {
      const route = await magnetRoute();
      if (route.direct) return { mode: "direct" };
      return { mode: "proxy", label: proxyLabel(await route.resolve(MAGNET_PROBE)) };
    } catch (error) {
      return { mode: "blocked", message: error instanceof Error ? error.message : "磁力下载暂时无法连接" };
    }
  }
  app.on("login", (event, contents, details, info, callback) => {
    if ((contents?.session !== ses && contents?.session !== platformSession()) || !info.isProxy || proxyTried.has(details.url)) return;
    const credentials = activeProxyCredentials();
    if (!credentials) return;
    proxyTried.set(details.url, setTimeout(() => proxyTried.delete(details.url), 60_000));
    event.preventDefault();
    callback(credentials.username, credentials.password);
  });

  app.whenReady().then(async () => {
    // 在首次建立会话之前恢复所有已知账号。异常退出后即使不再登录原账号，也能清理旧明文。
    if (await recoverOpenFiles(app.getPath("userData"), editProtection).catch(() => 1)) warnOpenFiles();
    // 分区编号在本地生成、与服务器地址无关；第二版的多服务器在此基础上扩展。
    ses = session.fromPartition("persist:default");
    // 大文件传输可能占满同源 HTTP/1.1 连接。前台读取不使用独立的登录态或持久缓存。
    foreground = session.fromPartition("tessera-foreground", { cache: false });
    // 两组临时连接供目录和画廊封面使用，HTTP/1.1 下也能并行读取，不占原图和传输的连接。
    covers = [0, 1].map(i => session.fromPartition(`tessera-covers-${i}`, { cache: false }));
    // 补封面读视频时浏览器会连续发 Range 请求，服务器还可能让后台读取排队，单独一组连接免得挤掉其他请求。
    coverReads = session.fromPartition("tessera-cover-reads", { cache: false });
    await applyProductionProxy(config.proxy);
    setProxyLogin(activeProxyCredentials);
    const cookies = cookiesJar = await CookieJar.open(path.join(app.getPath("userData"), "profiles", "default", "cookies.bin"));
    accounts = await Accounts.load({ file: path.join(app.getPath("userData"), "profiles", "default", "accounts.bin"), seal, open: unseal, log: error => log.write("warn", "保存账号列表失败", errorSummary(error)) });
    accountSlot = accounts.slot;
    usePlatformSlot(accountSlot);
    await dropServiceWorkers(ses);
    // 本机文件引擎（§7.3）：读取文件经网关交给它。更换存储位置时会换一个引擎实例，网关经 store 间接调用。
    const profile = path.join(app.getPath("userData"), "profiles", "default");
    const modelFiles = (set?: typeof OCR) => new ModelFiles(app.getPath("userData"), (url,signal,headers) => netFetch(ses,url,{signal,headers,category:"model"}), set);
    models = { clip: modelFiles(), meaning: modelFiles(MEANING), ocr: modelFiles(OCR), speech: modelFiles(SPEECH) };
    for (const model of Object.values(models)) model.log = (level, event, detail) => indexLog(level, event, clean(detail));
    let privateAvailable = false;
    store = new LocalStore({
      metric: (phase, elapsedMs, items, changed) => {
        if (phase === "worker-recovered") log.write("info", "本机存储工作线程已恢复", { elapsedMs, attempts: items });
        else if (phase === "private-pages") log.write("info", "私密同步", { elapsedMs, pages: items, changedPages: changed });
        else if (phase === "private-network") log.write("info", "私密同步请求", { elapsedMs, requests: items, receivedFiles: changed });
        else log.write("warn", "本机存储工作线程", phase, { elapsedMs, items, changed });
      },
      defaultRoot: path.join(app.getPath("userData"), "storage"), device: deviceId(path.join(profile, "device")),
      vault: fileVault(path.join(profile, "store-key.bin")), upstream: createUpstream(ses, cookies, activeServer, currentConnection, foreground, "engine"),
      config: () => config.store, save: next => { const updated = { ...config, store: next }; saveConfig(updated); config = updated; },
      changed: kind => {
        win?.webContents.send("store:changed", kind ?? "scope");
        // 本机副本变化很频繁：控制器合并后只做增量处理，不触发全量重扫。引擎 500 ms 内的多次变化合并成级别最高的一种，
        // 「始终保留」新增规则与小文件随即下载完成会合并成 rules，所以两种都要通知。
        if (kind === "entries" || kind === "rules") indexController?.localChanged();
        if (store && store.privateAvailable !== privateAvailable) {
          privateAvailable = store.privateAvailable;
          settings.send("storage:scope-changed");
        }
      },
    });
    await store.start(false); // 联网身份由登录或恢复会话时的 bindTransfers 确认。
    app.on("will-quit", () => { void store?.close(); });
    // Touch ID 解锁私密空间（§4.6）：密码用 safeStorage 加密保存，解锁时由主进程提交。
    biometric = new BiometricUnlock({
      file: () => path.join(profile, slotted("private-unlock")), upstream: createUpstream(ses, cookies, activeServer, currentConnection), server: activeServer,
      supported: () => process.platform === "darwin" && systemPreferences.canPromptTouchID() && safeStorage.isEncryptionAvailable(),
      prompt: async reason => { try { await systemPreferences.promptTouchID(reason); return true; } catch { return false; } },
      confirm: async () => {
        const options = { type: "question" as const, buttons: ["使用 Touch ID", "暂不"], defaultId: 0, cancelId: 1,
          message: "以后用 Touch ID 解锁私密空间？", detail: "登录密码会加密保存在这台电脑的钥匙串里。可以随时在设置中关闭；退出登录或修改密码时自动删除。" };
        const result = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
        return result.response === 0;
      },
      encrypt: async text => safeStorage.encryptString(text),
      decrypt: async data => safeStorage.decryptString(data),
    });
    // 断网使用（§4.9 [2]）：界面与账号记录留在本机；在线状态由网关的转发结果与退避探测决定，变化时通知所有窗口。
    shelf = new OfflineShelf({
      dir: path.join(profile, "offline"),
      encrypt: data => { if (!safeStorage.isEncryptionAvailable()) throw new Error("无法加密"); return safeStorage.encryptString(data.toString("base64")); },
      decrypt: data => Buffer.from(safeStorage.decryptString(data), "base64"),
    });
    connectivity = new Connectivity({
      probe: async () => {
        if (!config.server) return true;
        const response = await plainFetch(ses, config.server + "/api/auth/v1/registration", { signal: AbortSignal.timeout(8000) });
        await response.body?.cancel();
        return !unreachable(response.status, response.headers.get("content-type"));
      },
      networkUp: () => net.isOnline(),
      changed: (online, reason) => {
        log.write(online ? "info" : "warn", online ? "已重新连接到服务器" : "连不上服务器，转为离线", reason ? errorSummary(reason) : "");
        for (const window of BrowserWindow.getAllWindows()) window.webContents.send("shell:online", online);
        if (online) { void pending?.flush(); syncClient?.wake(); }
      },
    });
    powerMonitor.on("resume", () => connectivity?.check());
    app.on("browser-window-focus", (_event, window) => {
      connectivity?.check();
      // 剪贴板离线下载（§4.7 [2]）：只在本机读剪贴板，是新的网址才提示；用户不点就不发送任何内容。
      if (window === win && config.general.clipboardOffer) void clipboardUrl().then(url => {
        if (url && !clipboardSeen(url)) { rememberClipboard(url); offerClipboard(url, false); }
      });
    });
    app.on("will-quit", () => { shelf?.flush(); connectivity?.close(); });
    // 不经过网关的写请求（待同步队列、上传队列）同样要通知智能索引。
    const indexed = <T extends (route: string, init?: { method?: string; body?: never }) => Promise<Response>>(send: T): T => (async (route: string, init?: { method?: string; body?: unknown }) => {
      const response = await send(route, init as never);
      const change = response.ok ? indexChange(init?.method ?? "GET", route.split("?")[0], typeof init?.body === "string" ? init.body : null) : undefined;
      if (change) { indexController?.changed(change); syncClient?.wake(true); }
      return response;
    }) as T;
    // 待同步队列（§4.9 [2]）：离线时的改名、移动、移到回收站、新建文件夹，联网后按顺序提交。
    const sendPending = (applied: boolean) => win?.webContents.send("pending:changed", { items: pending?.list() ?? [], applied });
    pending = new PendingQueue({
      file: path.join(profile, "pending.json"),
      upstream: indexed(createUpstream(ses, cookies, activeServer, currentConnection)),
      lookup: async key => {
        const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/") + 1) : "";
        const listing = await store?.listing({ prefix: parent }) as { objects?: { key: string }[] } | null;
        return listing?.objects?.find(item => item.key === key) ?? null;
      },
      changed: () => sendPending(false),
      applied: () => sendPending(true),
    });
    installGateway(ses, { localUiRoot, onRead: recordRead, foreground, covers, coverReads, server: activeServer, connectionVersion: currentConnection, cookies, engine: store, shelf, connectivity, pending,
      onChange: change => { indexController?.changed(change); syncClient?.wake(true); },
      onAuthenticated: bindTransfers,
      onAccountChange: async event => {
        if (event === "expired") {
          void accounts?.expired().catch(() => undefined);
          return detachTransfers();
        }
        biometric?.disable();
        if (event === "logout") {
          const secured = detachTransfers();
          lastUsage = null;
          void logins?.clear();
          if (accounts?.active != null) void accounts.remove(accounts.active).catch(() => undefined);
          settings.destroy();
          grabberSupported = false;
          clearGrabberLink();
          grabber.clear();
          updatePlayback("workspace", null);
          music.destroy();
          imageWindow.destroy();
          documentWindow.destroy();
          videoWindow.destroy();
          await secured;
        }
      },
      onPrivateRevoked: () => {
        transfers?.lockPrivate();
        command("private:revoked");
        settings.send("private:revoked");
        imageWindow.command("private:revoked");
        videoWindow.closePrivate();
      },
    });
    if (config.server) void pending.flush();
    const openLogins = () => new PlatformLogins({
      file: path.join(profile, slotted("platform-logins")),
      encrypt: text => { if (!safeStorage.isEncryptionAvailable()) throw new Error("这台电脑不能安全保存平台账号"); return safeStorage.encryptString(text).toString("base64"); },
      decrypt: text => safeStorage.decryptString(Buffer.from(text, "base64")),
      live: site => site === "x" ? exportPlatformCookies() : Promise.resolve(null),
      clearLive: site => site === "x" ? clearPlatformSession() : Promise.resolve(),
    });
    logins = openLogins();
    /** 换到这个账号自己的平台登录与 Touch ID。 */
    const useSlot = async () => {
      if (!accounts || accounts.slot === accountSlot) return;
      accountSlot = accounts.slot;
      usePlatformSlot(accountSlot);
      await applyProxy(platformSession(), activeProxy ?? config.proxy);
      logins = openLogins();
    };
    // 传输（§7.4）：下载到文件夹、用本机应用打开、网页组件发起的下载。
    // 只接受网关在线收到的登录响应。相同路径、任务编号和版本在不同账号之间都不能复用。
    const upstream = indexed(createUpstream(ses, cookies, activeServer, currentConnection, undefined, "transfers"));
    let binding: Promise<void> = Promise.resolve();
    function bindTransfers(account: { public_base_url?: string; bucket_id?: number; csrf_token?: string }, cookie: string, login: boolean) {
      if ("unlocked" in account && !account.unlocked) return detachTransfers();
      const server = activeServer(), version = currentConnection(), bucket = account.bucket_id, csrf = account.csrf_token;
      const sameSession = () => Boolean(server) && activeServer() === server && currentConnection() === version && cookies.header("/api/") === cookie;
      if (!sameSession()) return Promise.resolve();
      if (transfers?.matches(csrf, bucket)) {
        // 登录响应不含公开地址，随后的 /me 和站点设置更新后都要刷新。
        if (server && "public_base_url" in account) imageHost?.setOrigin(account.public_base_url || server);
        void accounts?.signedIn(account).catch(() => undefined); // 昵称或邮箱可能改了
        return Promise.resolve();
      }
      // 同一登录过程中可能并发收到多个 /me，不要让后到的查询取消正在进行的登录绑定。
      const secured = transfers || login ? detachTransfers() : cleanup;
      const generation = transferGeneration;
      const current = () => generation === transferGeneration && sameSession();
      binding = binding.then(async () => {
        await secured;
        if (!current() || !store || !csrf || !bucket || !Number.isSafeInteger(bucket) || transfers?.matches(csrf, bucket)) return;
        if (login) await store.logout();
        if (!current()) return;
        const identity = await store.verifiedAccount(bucket, current, true);
        if (!identity.current()) return;
        await accounts?.signedIn(account);
        await useSlot();
        if (!identity.current()) return;
        const owner = crypto.createHash("sha256").update(JSON.stringify([server, identity.namespace, bucket])).digest("hex");
        await accounts?.own(bucket, owner);
        const accountDir = path.join(profile, "accounts", owner), openRoot = path.join(app.getPath("userData"), "open", owner);
        directoryUnder(profile, path.join(accountDir, "fetch"), true);
        directoryUnder(app.getPath("userData"), openRoot, true);
        for (const name of ["transfers.sqlite", "transfers.sqlite-wal", "transfers.sqlite-shm", "opens.json"]) {
          const file = path.join(accountDir, name);
          if (fs.lstatSync(file, { throwIfNoEntry: false })) checkFile(file);
        }
        const protection = await editProtection(accountDir).catch(() => {
          // 密钥不可用时仅停用外部编辑，不能影响普通传输或覆盖旧密钥。
          const unavailable = (): never => { throw new Error("系统安全存储不可用"); };
          return { seal: unavailable, open: unavailable };
        });
        if (!current() || !identity.current()) return;
        let host: ImageHost | undefined;
        transfers = new Transfers({
          imageProgress: (batch, phase, bytes, size) => host?.progress(batch, phase, bytes, size),
          imageResult: (batch, status, imported) => host?.result(batch, status, imported),
          profile: accountDir, openRoot, editProtection: protection, downloadsDefault: app.getPath("downloads"),
          current, csrf, bucket, namespace: identity.namespace, session: ses,
          upstream: async (route, init) => {
            if (!current()) throw new Error("账号已切换");
            const response = await upstream(route, init);
            if (!current()) { await response.body?.cancel(); throw new Error("账号已切换"); }
            return response;
          },
          config: () => config.transfer, save: next => { config = { ...config, transfer: next }; saveConfig(config); syncClient?.limits(syncLimits()); },
          connections: () => config.store.connections, store: () => current() ? store : null,
          window: () => win, showWindow, fromDesktop, notifyAllowed, ffmpeg: ffmpegPath,
          log: (level, detail) => log.write(level, detail),
          // 平台视频（§7.9）：yt-dlp 第一次使用时下载到应用数据的 tools/；JavaScript 运行时用应用自身（ELECTRON_RUN_AS_NODE）。
          ytdlp: new YtDlp({ dir: path.join(app.getPath("userData"), "tools"), fetcher: (url, signal) => netFetch(ses, url, { signal }),
            node: process.execPath, ffmpeg: ffmpegPath, connections: () => config.store.connections,
            proxy: url => ses.resolveProxy(url).then(value => proxyUrl(value, activeProxyCredentials())) }),
          torrentRoute: () => {
            if (!current()) throw new Error("网络设置正在切换，请稍后重试");
            return magnetRoute();
          },
          magnetStatus,
          logins, activity: updateTransferActivity,
        });
        transfers.register();
        const bound = transfers;
        const indexStore = store;
        createIndex = () => new IndexController({ folder:accountDir, csrf, bucket, namespace:identity.namespace, store:indexStore,
          upstream:createUpstream(ses, cookies, activeServer, currentConnection, undefined, "index"), models,
          online:()=>connectivity?.online === true, playing:watching,
          current:()=>current() && transfers===bound && !quitting && !screenLocked && !asleep,
          confirm:(question,signal)=>confirmWindow.ask(question,signal), ffmpeg:ffmpegPath, reset:resetIndex, updated:indexUpdated, log:indexLog });
        indexController = config.general.smartIndex ? createIndex() : null;
        const syncUpstream = createUpstream(ses, cookies, activeServer, currentConnection, undefined, "transfers");
        // 事件流一直占着一个连接，不能挤占上传、下载和预览的连接数。
        const syncEvents = createUpstream(coverReads, cookies, activeServer, currentConnection, undefined, "transfers");
        createSync = () => new SyncClient({ dir: path.join(accountDir, "sync"), accounts: { root: path.join(profile, "accounts"), names: accounts?.owners() ?? {} }, protectedPaths: syncProtected(), home: app.getPath("home"), limits: syncLimits(),
          upstream: async (route, init) => {
            if (!current()) throw new Error("账号已切换");
            const response = await (route.endsWith("/sync/events") ? syncEvents : syncUpstream)(route, init);
            if (!current()) { await response.body?.cancel(); throw new Error("账号已切换"); }
            // 同步写到云端的内容同样通知智能索引。
            const change = response.ok ? indexChange(init?.method ?? "GET", route.split("?")[0], typeof init?.body === "string" ? init.body : null) : undefined;
            if (change) indexController?.changed(change);
            return response;
          },
          trash: file => shell.trashItem(file), changed: updateSync,
          log: (level, event, detail) => log.write(level, "文件夹同步", event, ...(detail ? [clean(detail)] : [])) });
        void applySync();
        host = imageHost = new ImageHost({ root: accountDir, uploads: bound.uploads, upstream,
          origin: account.public_base_url || server!, current: () => current() && transfers === bound && !switchingServer && !quitting,
          changed: updateTray, suspended: screenLocked || asleep });
        updateTray();
        settings.window()?.webContents.send("shell:settings", publicGeneral(true));
        win?.webContents.send("shell:settings", publicGeneral(false, true));
        transfers.start();
        const home = app.getPath("home");
        const updaterRoot = !app.isPackaged || process.env.TESSERA_DESKTOP_PROFILE ? undefined
          : process.platform === "darwin" ? path.join(home, "Library", "Caches")
          : process.platform === "win32" ? process.env.LOCALAPPDATA || path.join(home, "AppData", "Local") : undefined;
        disk = new DiskSpace({
          root: app.getPath("userData"), account: owner, version: app.getVersion(), updaterRoot,
          current: () => transfers === bound && current() && !switchingServer && !quitting,
          updating: () => installer?.state.phase === "downloading" || installer?.state.phase === "ready",
          task: id => bound.fetches.directoryState(id),
          protectedTasks: () => bound.uploads.protectedFetches(path.join(accountDir, "fetch")),
          cache: ses, log, store,
        });
        disk.start();
      }).catch(async () => {
        if (current()) await detachTransfers();
        log.write("warn", "暂时无法确认传输所属账号，等待重新连接");
      });
      return binding;
    }
    // 锁屏、睡眠时丢弃私密层密钥（§4.6、§7.3.7）：私密副本随即无法读取，解锁私密空间后才能再用。
    const lockPrivate = () => {
      if (!config.general.lockOnSleep) return;
      // 先撤销本机访问，再由工作区发起一次服务端锁定。其他窗口只清掉当前授权。
      transfers?.lockPrivate();
      void store?.lockPrivate().catch(reason => log.write("warn", "私密存储锁定失败", errorSummary(reason)));
      videoWindow.closePrivate();
      imageWindow.command("private:hide");
      settings.send("private:hide");
      command("private:lock");
    };
    powerMonitor.on("lock-screen", () => { screenLocked = true; indexController?.suspend(); imageHost?.monitor(true); });
    powerMonitor.on("unlock-screen", () => { screenLocked = false; if (!asleep) indexController?.wake(); imageHost?.monitor(asleep); });
    powerMonitor.on("suspend", () => { asleep = true; indexController?.suspend(); imageHost?.monitor(true); });
    powerMonitor.on("resume", () => { asleep = false; syncClient?.wake(); if (!screenLocked) indexController?.wake(); imageHost?.monitor(screenLocked); });
    powerMonitor.on("lock-screen", lockPrivate);
    powerMonitor.on("suspend", lockPrivate);
    ses.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    applyGeneral();
    registerIpc();
    buildMenu();
    win = createWindow();
    createTray();
    if (previewSection) settings.open(previewSection);
    // 安装版在系统里登记 tessera:// 的处理程序（macOS 另由 Info.plist 声明，见 package.json 的 build.protocols）。
    if (app.isPackaged && !app.isDefaultProtocolClient(SCHEME)) app.setAsDefaultProtocolClient(SCHEME);
    if (earlyLink) { const link = earlyLink; earlyLink = null; void deliverLink(link); }
    // 检查新版本（update.ts）与下载安装（installer.ts）。TESSERA_UPDATE_TEST=<本机地址> 时两者都改读本机服务器，只供验证。
    const repository = typeof manifest.tessera?.releases === "string" && /^[\w.-]+\/[\w.-]+$/.test(manifest.tessera.releases) ? manifest.tessera.releases : null;
    const testFeed = process.env.TESSERA_UPDATE_TEST && LOOPBACK.test(process.env.TESSERA_UPDATE_TEST.replace(/\/?$/, "/")) ? process.env.TESSERA_UPDATE_TEST.replace(/\/?$/, "/") : null;
    const broadcastUpdate = () => { for (const window of BrowserWindow.getAllWindows()) window.webContents.send("shell:update", updateState()); updateTray(); };
    updates = new UpdateChecker({
      repository: testFeed ? "test/test" : repository, listUrl: testFeed ? testFeed + "releases.json" : undefined,
      current: app.getVersion(), channel: () => config.general.updates,
      fetch: url => plainFetch(ses, url, { headers: { accept: "application/vnd.github+json", "user-agent": "Tessera-Desktop" }, signal: AbortSignal.timeout(15000) }),
      changed: broadcastUpdate,
      found: release => void prepareUpdate(release, true),
    });
    installer = new UpdateInstaller({
      unsupported: updateUnsupported,
      updater: () => {
        const updater = electronUpdater.autoUpdater;
        // 下载更新遇到代理认证时用保存的代理账号（每次下载只试一次，账号不对时按失败处理）。
        if (!updaterLogin) {
          updaterLogin = true;
          let asked = false;
          updater.on("login", (info, reply) => {
            const callback = reply as (username?: string, password?: string) => void;
            const credentials = info.isProxy && !asked ? activeProxyCredentials() : null;
            asked = true;
            setTimeout(() => { asked = false; }, 60_000);
            if (credentials) callback(credentials.username, credentials.password); else callback();
          });
        }
        return updater;
      },
      feed: testFeed ? release => `${testFeed}desktop-v${release.version}/` : githubFeed(repository ?? ""),
      changed: broadcastUpdate,
      ready: version => announceReady(version),
      log: (level, text) => log.write(level, level === "info" ? text : "更新失败 " + errorSummary(text)),
    });
    if (app.isPackaged || testFeed) updates.start(testFeed ? 3000 : undefined);
    if (process.platform === "darwin") systemPreferences.subscribeNotification("AppleColorPreferencesChangedNotification", broadcastAccent);
    if (process.platform === "win32") systemPreferences.on("accent-color-changed", broadcastAccent);
    nativeTheme.on("updated", () => {
      for (const window of [win, settings.window(), connectWindow]) {
        if (!window || window.isDestroyed()) continue;
        window.setBackgroundColor(windowBackground());
        if (process.platform === "win32") window.setTitleBarOverlay(overlay());
      }
      documentWindow.retheme(readerBackground(), overlay());
    });
  }).catch(async reason => {
    log.write("error", "应用启动失败", errorSummary(reason));
    await log.flush();
    const result = await dialog.showMessageBox({ type: "error", message: "Tessera 启动时遇到问题",
      detail: "可以导出诊断信息，保留这次启动的错误记录。", buttons: ["导出诊断信息", "关闭"], cancelId: 1 });
    if (result.response === 0) await saveDiagnostics();
    if (!win) app.quit();
  });

  let hiddenOnce = startHidden || Boolean(previewSection);
  function createWindow() {
    grabberSupported = false;
    const mac = process.platform === "darwin", windows = process.platform === "win32";
    // macOS 和 Windows 的原生窗口按钮嵌在窗口栏里，与 --window-bar-height 对齐。
    const window = new BrowserWindow({
      width: 1280, height: 820, minWidth: 880, minHeight: 560, show: false, title: "Tessera",
      ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } } : {}),
      ...(windows ? { titleBarStyle: "hidden" as const, titleBarOverlay: overlay() } : {}),
      backgroundColor: windowBackground(),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    });
    window.once("ready-to-show", () => { if (!hiddenOnce) window.show(); hiddenOnce = false; });
    window.on("close", event => { if (!quitting && tray && config.general.closeToTray) { event.preventDefault(); window.hide(); } });
    // 隐藏的常驻窗口不能让应用在主窗口关闭后继续留着，正在编辑的文档仍由用户关闭（Windows 上所有窗口关闭才退出）。
    window.on("closed", () => {
      win = null; grabberSupported = false; clearGrabberLink(); updatePlayback("workspace", null);
      imageWindow.destroy(); documentWindow.destroyIdle(); settings.destroy(); videoWindow.destroy();
      music.destroySpare();
    });
    window.webContents.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) {
        grabberSupported = false;
        clearGrabberLink();
      }
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      if (quitting || switchingServer || details.reason === "clean-exit" || !window.isVisible()) return;
      void dialog.showMessageBox({ type: "error", message: "主窗口已停止运行",
        detail: "可重新加载窗口，或先导出诊断信息。", buttons: ["重新加载", "导出诊断信息", "稍后处理"], cancelId: 2 }).then(async ({ response }) => {
        if (response === 1) await saveDiagnostics();
        if (response !== 2 && win === window && !quitting && !window.isDestroyed() && window.webContents.isCrashed()) showWindow();
      });
    });
    guardNavigation(window);
    void window.loadURL(config.server ? DESKTOP_URL : CONNECT_URL);
    return window;
  }

  /** 已有连接在独立窗口编辑，取消或只修改代理时保留原工作区。 */
  function openConnection(parent?: BrowserWindow | null) {
    showWindow();
    if (!config.server) return;
    if (connectWindow) { connectWindow.show(); connectWindow.focus(); return; }
    const mac = process.platform === "darwin", windows = process.platform === "win32";
    // macOS 的原生附属窗口在显示时占用一行标题栏，初始尺寸需要把它算进去。
    const contentHeight = config.proxy.mode === "fixed" ? CONNECTION_EDITOR_MANUAL_HEIGHT : CONNECTION_EDITOR_HEIGHT;
    const initialHeight = contentHeight + (mac ? CONNECTION_SHEET_TITLEBAR : 0);
    const window = connectWindow = new BrowserWindow({
      parent: parent ?? win ?? undefined, modal: true, width: 448, height: initialHeight, minWidth: 384, minHeight: 200,
      useContentSize: true, maximizable: false, show: false, title: "服务器连接", fullscreenable: false, backgroundColor: windowBackground(),
      ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 12 } } : {}),
      ...(windows ? { titleBarStyle: "hidden" as const, titleBarOverlay: overlay() } : {}),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    window.once("ready-to-show", () => window.show());
    window.on("close", event => { if (connecting && !quitting) event.preventDefault(); });
    window.on("closed", () => { connectWindow = null; });
    window.webContents.on("render-process-gone", () => window.destroy());
    guardNavigation(window);
    void window.loadURL(CONNECT_URL);
  }

  // 隐藏的查看器可能来自另一块屏幕。主窗口位置或尺寸变化后，重开时重新布局。
  const previewAreas = new WeakMap<BrowserWindow, Electron.Rectangle>();
  function previewArea() {
    const display = win && !win.isDestroyed() ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
    const work = display.workArea;
    if (!win || win.isDestroyed()) return work;
    const bounds = win.getContentBounds();
    const width = Math.max(1, Math.min(bounds.width, work.width));
    const height = Math.max(1, Math.min(bounds.height, work.height));
    const x = Math.max(work.x, Math.min(bounds.x, work.x + work.width - width));
    const y = Math.max(work.y, Math.min(bounds.y, work.y + work.height - height));
    return { x, y, width, height };
  }
  function samePreviewArea(window: BrowserWindow, area: Electron.Rectangle) {
    const old = previewAreas.get(window);
    return old && old.x === area.x && old.y === area.y && old.width === area.width && old.height === area.height &&
      screen.getDisplayMatching(window.getBounds()).id === screen.getDisplayMatching(area).id;
  }
  function refitHiddenPreview(window: BrowserWindow) {
    if (window.isVisible() || window.isMaximized() || window.isFullScreen() || window.isMinimized()) return;
    const area = previewArea();
    const bounds = window.getBounds();
    if (samePreviewArea(window, area) && bounds.width <= area.width && bounds.height <= area.height) return;
    window.setBounds(previewBounds(area));
    previewAreas.set(window, area);
  }

  /** 图片与播放窗口固定深色；文档窗口（themed）跟随明暗，底色对应 --bg-side。 */
  function readerBackground() { return nativeTheme.shouldUseDarkColors ? "#171C24" : "#F1F5FB"; }
  function previewWindowAppearance(themed = false) {
    const backgroundColor = themed ? readerBackground() : "#111216";
    if (process.platform === "darwin") return { backgroundColor, titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } };
    if (process.platform === "win32") return { backgroundColor, titleBarStyle: "hidden" as const, titleBarOverlay: overlay(!themed) };
    return { backgroundColor };
  }

  // macOS 退出全屏动画开始时 isFullScreen() 就会变为 false，此时放大窗口仍会被系统还原。
  const fullscreenPreviews = new WeakSet<BrowserWindow>();
  function toggleWindowMaximize(window: BrowserWindow) {
    const apply = () => {
      if (window.isDestroyed() || !window.isVisible()) return;
      if (window.isMaximized()) window.unmaximize(); else window.maximize();
    };
    if (window.isFullScreen() || fullscreenPreviews.has(window)) {
      window.once("leave-full-screen", apply);
      if (window.isFullScreen()) window.setFullScreen(false);
    } else apply();
  }

  function watchMaximized(window: BrowserWindow) {
    // macOS 直接改变窗口尺寸时可能只有 resize，状态变化时才通知页面。
    let maximized = window.isMaximized();
    const syncMaximized = () => {
      const next = window.isMaximized();
      if (next === maximized) return;
      maximized = next;
      window.webContents.send("preview:maximized", next);
    };
    window.on("maximize", syncMaximized);
    window.on("unmaximize", syncMaximized);
    window.on("resize", syncMaximized);
    window.on("leave-full-screen", syncMaximized);
  }

  const idleRelease = idleWindowTimers(window => idleWindows().includes(window));
  // ready-to-show 只触发一次，之后页面加载子资源时 isLoading() 仍可能为真，不能再次等待首帧。
  const paintedPreviews = new WeakSet<BrowserWindow>();
  function onPreviewPainted(window: BrowserWindow, show: () => boolean) {
    window.on("enter-full-screen", () => fullscreenPreviews.add(window));
    window.on("leave-full-screen", () => fullscreenPreviews.delete(window));
    window.once("ready-to-show", () => {
      paintedPreviews.add(window);
      if (show()) { window.show(); window.focus(); }
    });
  }

  // 图片与文档查看器：见 windows/file-preview.ts。
  const previewContext: FilePreviewContext = {
    session: () => ses, preload: path.join(here, "preload.cjs"), desktopUrl: DESKTOP_URL,
    main: () => win, quitting: () => quitting, confirmedQuit: () => confirmedQuit, fromDesktop,
    guardNavigation, previewArea, previewAreas, previewWindowAppearance, watchMaximized, onPreviewPainted, paintedPreviews, refitHiddenPreview, idleRelease,
  };
  const imageWindow = createFilePreviewWindow<ImagePayload>(previewContext, "image");
  // 文档窗口（v33）：关闭时有未保存的编辑先由页面询问，确认后隐藏；再打开另一个文档直接替换。
  const documentWindow = createFilePreviewWindow<DocumentPayload>(previewContext, "document");
  // 视频播放窗口：见 windows/video.ts。
  const videoWindow = createVideo({ ...previewContext, samePreviewArea: (window, area) => Boolean(samePreviewArea(window, area)) });

  // 音乐窗口与置顶小窗：见 windows/music.ts。
  const music = createMusic({
    ...previewContext, hasTray: () => !!tray && !tray.isDestroyed(),
    keepSpare: () => Boolean(config.server) && !switchingServer && !!win,
    showMain: showWindow, updateTray, updatePlayback, playbackOwner: () => playbackOwner, nowPlaying: () => nowPlaying() || null, toggleWindowMaximize,
  });
  // 设置窗口：见 windows/settings.ts。
  const settings = createSettings({
    session: () => ses, preload: path.join(here, "preload.cjs"), desktopUrl: DESKTOP_URL, quitting: () => quitting, guardNavigation, idleRelease,
    switchingServer: () => switchingServer, connected: () => Boolean(config.server || localUiRoot), showMain: showWindow, overlay, windowBackground,
  });
  // 隐藏也可能表示正在播放、正在装载或已最小化。仅回收明确没有活动内容的备用窗口。
  function idleWindows() {
    return [imageWindow.idle(), documentWindow.idle(), music.spare(), videoWindow.idle(),
      settings.idle(),
    ].filter((window): window is BrowserWindow => !!window && !window.isDestroyed() && !window.isVisible() && !window.isMinimized());
  }

  /** 应用通用设置：外观、开机启动，并通知全部窗口应用最新设置。 */
  function applyGeneral() {
    nativeTheme.themeSource = config.general.appearance;
    if (process.platform === "darwin" || process.platform === "win32") {
      app.setLoginItemSettings({ openAtLogin: config.general.openAtLogin, args: ["--hidden"] });
    }
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("shell:settings", publicGeneral(window === settings.window(), window === win));
    }
    broadcastAccent();
  }
  function publicGeneral(includeHost = false, workspace = false) {
    // 旧服务器仍可能提供带强调色选择的设置页。
    return { ...config.general, externalFolder: workspace ? imageHost?.config.folder : undefined, imageHost: (includeHost && imageHost?.config) || normalizeImageHost(null), accent: "system", platform: process.platform, version: app.getVersion(), biometricSupported: process.platform === "darwin" && systemPreferences.canPromptTouchID() };
  }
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
    log.write("info", `发现新版本 ${release.version}`);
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
    if (!await documentWindow.closeForQuit()) return false;
    await cleanup;
    if (transfers && !await transfers.opens.beforeQuit()) return false;
    confirmedQuit = true; quitting = true;
    if (installer.install()) return true;
    confirmedQuit = false; quitting = false;
    transfers?.opens.resumeAfterCancelledQuit();
    return false;
  }
  /** 应用菜单「检查更新…」：有新版本时打开「帮助与关于」处理安装，没有时直接告知。 */
  async function checkUpdatesFromMenu() {
    if (!updates) { settings.open("advanced"); return; }
    const state = await updates.check(true);
    if (state.available || state.error) { settings.open("advanced"); return; }
    void dialog.showMessageBox({ type: "info", message: "已是最新版本", detail: `Tessera ${app.getVersion()}`, buttons: ["好"] });
  }

  async function saveDiagnostics() {
    try { await exportDiagnostics(null); }
    catch (reason) {
      log.write("error", "诊断导出失败", errorSummary(reason));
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
    const list = Object.entries(models ?? {});
    let state: Record<string, unknown> = {};
    if (indexController) {
      try { state = await within(indexController.snapshot()); }
      catch (error) { state = { unavailable: (error as Error).message === "timeout" ? "索引线程没有响应" : cause(error) }; }
    }
    // 模型文件可能还没有核对过：等一会儿，核对不完就如实写「核对中」。
    for (const [, model] of list) model.check();
    await within(Promise.all(list.map(([, model]) => model.available()))).catch(() => undefined);
    return { enabled: config.general.smartIndex, models: Object.fromEntries(list.map(([name, model]) => {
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
    const { location, ...storeOptions } = config.store;
    const { downloadDir, ...transferOptions } = config.transfer;
    const report = buildReport({
      app: { version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
        packaged: app.isPackaged, locale: app.getLocale(), uptimeSeconds: Math.round(process.uptime()), processes, performance: performanceSnapshot() },
      system: { platform: process.platform, arch: process.arch, release: process.getSystemVersion(), memoryMiB: Math.round(process.getSystemMemoryInfo().total / 1024), gpu: app.getGPUFeatureStatus() },
      settings: { serverConfigured: Boolean(config.server), proxy: config.proxy.mode, store: { ...storeOptions, customLocation: Boolean(location) },
        transfer: { ...transferOptions, customDownloadDir: Boolean(downloadDir) }, general: config.general },
      store: lastUsage, transfers: await transfers?.diagnosticSnapshot().catch(() => null) ?? null, smartIndex: await indexSnapshot(), log: await log.recent(),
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
      const upstream = createUpstream(ses, cookiesJar!, () => config.server);
      const me = await upstream("/api/auth/v1/me");
      if (me.ok) {
        const csrf = String((await me.json() as { csrf_token?: unknown }).csrf_token ?? "");
        await upstream("/api/auth/v1/logout", { method: "POST", headers: { "x-csrf-token": csrf } });
      }
    } catch { /* 离线时只删除本机数据 */ }
    fs.writeFileSync(path.join(app.getPath("userData"), "reset-pending"), String(Date.now()));
    log.write("info", "重置应用");
    confirmedQuit = true; quitting = true;
    app.relaunch({ args: process.argv.slice(1).filter(arg => arg !== "--hidden") });
    app.exit(0);
    return true;
  }

  /** 某种通知是否打开。 */
  function notifyAllowed(kind: NotifyKind) { return config.general.notify[kind] !== false; }

  function overlay(fixedDark = false) {
    const dark = fixedDark || nativeTheme.shouldUseDarkColors;
    return { color: "#00000000", symbolColor: dark ? "#EDF0F6" : "#20252E", height: 48 };
  }
  /** 窗口首帧沿用窗口栏表面（desktop/DESIGN.md 的 --bg-sub）。 */
  function windowBackground() { return nativeTheme.shouldUseDarkColors ? "#222934" : "#F7F9FD"; }

  /** 系统强调色：macOS／Windows 返回 RRGGBBAA，只取前 6 位。 */
  function accent(): string | null {
    if (process.platform !== "darwin" && process.platform !== "win32") return null;
    try {
      const value = systemPreferences.getAccentColor();
      return /^[0-9a-f]{6}/i.test(value) ? "#" + value.slice(0, 6).toUpperCase() : null;
    } catch {
      return null;
    }
  }

  function broadcastAccent() {
    const color = accent();
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("shell:accent", color);
  }

  // 助手读取本机内容等确认：由主进程自己的窗口显示，不经过工作区页面。
  const confirmWindow = new ConfirmWindow({ parent: () => win, accent, background: windowBackground });

  function guardNavigation(window: BrowserWindow) {
    const contents = window.webContents;
    // 应用窗口里只显示桌面界面（/desktop/…）和应用自带的本地页面；服务器上的其他页面（网页端、管理后台、文档、分享页）在系统浏览器中打开。
    contents.on("will-navigate", (event, target) => {
      const url = new URL(target);
      if (url.href.startsWith(LOCAL_DIR_URL)) return;
      if (url.origin === APP_ORIGIN) {
        if (isDesktopPath(url.pathname)) return;
        event.preventDefault();
        openOnServer(url);
        return;
      }
      event.preventDefault();
      openExternal(url);
    });
    contents.setWindowOpenHandler(({ url }) => {
      const parsed = new URL(url);
      if (parsed.origin === APP_ORIGIN) openOnServer(parsed); else openExternal(parsed);
      return { action: "deny" };
    });
  }

  function isDesktopPath(pathname: string) {
    return pathname === "/desktop" || pathname.startsWith("/desktop/");
  }

  function openOnServer(url: URL) {
    if (config.server) void shell.openExternal(config.server + url.pathname + url.search + url.hash);
  }

  function openExternal(url: URL) {
    if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") void shell.openExternal(url.href);
  }

  function fromDesktop(event: IpcMainInvokeEvent) {
    if (switchingServer) return false;
    const url = event.senderFrame?.url ? new URL(event.senderFrame.url) : null;
    return url !== null && url.origin === APP_ORIGIN && isDesktopPath(url.pathname);
  }
  function fromConnect(event: IpcMainInvokeEvent) {
    return event.senderFrame === event.sender.mainFrame && event.senderFrame?.url === CONNECT_URL;
  }
  function fromDiagnose(event: IpcMainInvokeEvent) {
    return (event.senderFrame?.url ?? "").startsWith(DIAGNOSE_URL);
  }

  function registerIpc() {
    /** 只接受桌面页面的调用（ipc.ts）；需要限定具体窗口或参数时在处理函数里继续校验。 */
    const desktopHandle = guardedHandle(fromDesktop);
    // 设备诊断页的「返回」：回到工作区（没有设置服务器时回到连接页），与「帮助 → 返回 Tessera」相同。
    guardedHandle(fromDiagnose)("diagnose:leave", event => {
      void BrowserWindow.fromWebContents(event.sender)?.loadURL(config.server ? DESKTOP_URL : CONNECT_URL);
    });
    // 本机存储（§7.3.5）：只接受桌面界面的调用；参数在 LocalStore 中校验。
    const storeCall = <T>(channel: string, run: (value: unknown) => Promise<T>) => ipcMain.handle(channel, async (event, value: unknown) => {
      if (!fromDesktop(event) || !store) throw new Error("不允许的调用");
      const started = performance.now(), id = ++storageOperation;
      activeStorage.set(id, channel);
      try { return await run(value); }
      finally {
        activeStorage.delete(id);
        // 总耗时包含排队、网络及 Worker，不能当作主线程阻塞时间。
        const elapsed = Math.round(performance.now() - started);
        if (elapsed >= 500) log.write("warn", "本机存储操作耗时", channel, { id, elapsedMs: elapsed });
      }
    });
    ipcMain.handle("store:disk", async (event, action: unknown, value: unknown) => {
      if (!fromDesktop(event) || !settings.owns(event) || !disk)
        throw new Error("请连接服务器并登录后查看应用空间");
      if (action === "cached") return disk.cached();
      if (action === "manage" && (value === "storage" || value === "downloads" || value === "opened" || value === "uploads")) {
        settings.window()?.close();
        showWindow();
        command("go:" + value);
        return;
      }
      try {
        if (action === "scan") return await disk.scan();
        if (action === "clean" && value && typeof value === "object") return await disk.scan(value);
      } catch {
        throw new Error(action === "clean" ? "部分项目未能清理，请刷新后重试" : "暂时无法统计，请稍后重试");
      }
      throw new Error("不支持的操作");
    });
    storeCall("store:states", value => store!.states(value));
    storeCall("store:sync-rules", () => store!.syncRules());
    storeCall("store:keep", value => store!.keep(value));
    storeCall("store:release", value => store!.release(value));
    storeCall("store:remove", value => store!.remove(value));
    storeCall("store:clear", value => store!.clear(value));
    storeCall("store:usage", async summary => {
      const usage = await store!.usage(summary === true);
      lastUsage = "signedOut" in usage ? null : { sampledAt: new Date().toISOString(), bytes: usage.bytes, capBytes: usage.capBytes,
        pinnedEntries: usage.pinnedEntries, autoEntries: usage.autoEntries, pendingBytes: usage.pendingBytes, freeBytes: usage.freeBytes,
        downloading: usage.downloading, queued: usage.queued, rules: usage.ruleCount };
      // 状态栏只需计数与容量，不跨进程复制数万条保留规则和文件路径。
      return summary === true && !("signedOut" in usage) ? { ...usage, rules: undefined } : usage;
    });
    storeCall("store:entries", () => store!.entries());
    storeCall("store:page", value => store!.page(value));
    storeCall("store:listing", async value => {
      const record = await store!.listing(value);
      const { prefix, private: privateSpace } = value as { prefix?: string; private?: boolean };
      // 首帧的本机快照和随后到达的网关结果应反映同一组待同步操作。
      if (pending?.size && !privateSpace && record && typeof record === "object") {
        return pending.overlay(prefix ?? "", record as Record<string, unknown>);
      }
      return record;
    });
    storeCall("store:prefetch", value => store!.prefetch(value));
    storeCall("store:reveal", async () => { const root = store!.root(); await fs.promises.mkdir(root, { recursive: true }); await shell.openPath(root); });
    storeCall("store:settings", value => store!.updateSettings(value));
    const changeStoreLocation = async (run: () => Promise<unknown>) => {
      if (changingStoreLocation) throw new Error("正在更换存储位置，请稍候");
      changingStoreLocation = true;
      try { return await run(); } finally { changingStoreLocation = false; }
    };
    storeCall("store:move", () => changeStoreLocation(async () => {
      const result = await dialog.showOpenDialog(win!, { title: "选择存储位置", buttonLabel: "存放在这里", properties: ["openDirectory", "createDirectory"] });
      return result.canceled || !result.filePaths[0] ? null : store!.move(result.filePaths[0]);
    }));
    storeCall("store:reset-location", () => changeStoreLocation(() => store!.move(null)));
    ipcMain.handle("connect:get", event => {
      if (!fromConnect(event) && !fromDesktop(event)) throw new Error("不允许的调用");
      // 代理密码不回传给页面，只告诉它是否已保存。
      const { secret, ...proxy } = config.proxy as { secret?: string };
      return { server: config.server, proxy: { ...proxy, hasPassword: Boolean(secret) } };
    });
    // 网络代理（§6）：设置窗口单独设置，保存前用新代理测试能否连上服务器；密码只回传是否已保存。
    // 平台账号（§7.9，外壳 v31）：列出、导入 cookies.txt、清除、在应用内登录 X。Cookie 不回给页面。
    const site = (value: unknown): PlatformSite => {
      if (value !== "x" && value !== "youtube") throw new Error("不支持的平台");
      return value;
    };
    desktopHandle("platform:list", event => {
      return logins?.list() ?? [];
    });
    desktopHandle("platform:save", (event, which: unknown, text: unknown) => {
      if (typeof text !== "string" || !text.trim() || text.length > 32768) throw new Error("请提供不超过 32 KB 的 Cookie 文本或 cookies.txt");
      logins?.save(site(which), text, "import");
      return logins?.list() ?? [];
    });
    desktopHandle("platform:clear", async (event, which: unknown) => {
      await logins?.clear(site(which));
      return logins?.list() ?? [];
    });
    desktopHandle("platform:login", async (event, which: unknown) => {
      if (site(which) !== "x") throw new Error("YouTube 请从抓取脚本交接或导入 cookies.txt");
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (await openPlatformLogin(parent)) logins?.markLogin("x");
      return logins?.list() ?? [];
    });
    desktopHandle("proxy:get", event => {
      const { secret, ...proxy } = config.proxy as { secret?: string };
      return { ...proxy, hasPassword: Boolean(secret) };
    });
    desktopHandle("proxy:save", async (event, value: unknown) => {
      if (connecting) throw new Error("正在测试连接，请稍候");
      const requested = value as { mode?: unknown; rules?: unknown; password?: unknown } | undefined;
      if (requested?.mode === "fixed" && (typeof requested.rules !== "string" || !requested.rules.trim())) throw new Error("请填写代理地址");
      const proxy = withProxySecret(normalizeProxy({ ...(value as object), secret: undefined }), requested?.password);
      connecting = true;
      try {
        if (config.server) await probe(config.server, proxy);
        if (JSON.stringify(proxy) !== JSON.stringify(activeProxy)) await applyProductionProxy(proxy);
        config = { ...config, proxy };
        saveConfig(config);
      } finally {
        connecting = false;
      }
      connectivity?.report(true);
      log.write("info", `网络代理已改为 ${proxy.mode}`);
      const { secret, ...view } = proxy as { secret?: string };
      return { ...view, hasPassword: Boolean(secret) };
    });
    desktopHandle("connect:open", event => {
      openConnection(BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle("connect:cancel", event => {
      if (!fromConnect(event)) throw new Error("不允许的调用");
      if (event.sender === connectWindow?.webContents) connectWindow.close();
    });
    ipcMain.on("connect:fit-editor", (event, preferredHeight: unknown, viewportHeight: unknown) => {
      const window = connectWindow;
      if (!window || event.sender !== window.webContents || !fromConnect(event)) return;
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
      if (!fromConnect(event)) throw new Error("不允许的调用");
      if (connecting) throw new Error("正在测试连接，请稍候");
      const server = normalizeServer(value?.server);
      const first = !config.server, changing = !first && server !== config.server;
      if (changing) checkServerChange();
      const requestedProxy = value?.proxy as { mode?: unknown; rules?: unknown; password?: unknown } | undefined;
      if (requestedProxy?.mode === "fixed" && (typeof requestedProxy.rules !== "string" || !requestedProxy.rules.trim())) throw new Error("请填写代理地址");
      const proxy = withProxySecret(normalizeProxy({ ...(value?.proxy as object), secret: undefined }), requestedProxy?.password);
      connecting = true;
      let appliedProxy = false;
      try {
        await probe(server, proxy);
        if (changing) checkServerChange();
        if (JSON.stringify(proxy) !== JSON.stringify(activeProxy)) {
          appliedProxy = true;
          await applyProductionProxy(proxy);
        }
        if (changing) {
          checkServerChange();
          void logins?.clear();
          await leaveWorkspace();
          checkServerChange();
          biometric?.disable();
          shelf?.forgetRecords();
          await detachTransfers();
          await store?.logout();
          await accounts?.clear();
          await cookiesJar?.clear();
        }
        const next = { ...config, server, proxy };
        saveConfig(next);
        if (changing) {
          settings.destroy();
          readyLink = null;
          updatePlayback("workspace", null);
        }
        config = next;
        if (changing) updateTray();
      } catch (error) {
        if (appliedProxy) await applyProductionProxy(config.proxy).catch(() => log.write("warn", "恢复原代理设置失败"));
        if (switchingServer) { switchingServer = false; void win?.loadURL(DESKTOP_URL); }
        throw error;
      } finally {
        connecting = false;
        switchingServer = false;
      }
      connectivity?.report(true);
      connectWindow?.close();
      if (first || changing) void win?.loadURL(DESKTOP_URL);
      return { server };
    });
    desktopHandle("pending:list", event => {
      return pending?.list() ?? [];
    });
    ipcMain.handle("pending:retry", async (event, id: unknown) => {
      if (!fromDesktop(event) || typeof id !== "string") throw new Error("不允许的调用");
      await pending?.retry(id);
    });
    ipcMain.handle("pending:discard", async (event, id: unknown) => {
      if (!fromDesktop(event) || typeof id !== "string") throw new Error("不允许的调用");
      await pending?.discard(id);
    });
    desktopHandle("shell:take-clipboard", event => {
      const offer = clipOffer;
      clipOffer = null;
      return offer;
    });
    desktopHandle("shell:take-link", (event, supportsDownloadHandoff: unknown) => {
      if (supportsDownloadHandoff === true && event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame) {
        grabberSupported = true;
        if (grabberLink) {
          const { link, until } = grabberLink;
          clearGrabberLink();
          if (Date.now() < until && sameServer(link.server, activeServer())) {
            if (readyLink) setImmediate(() => win?.webContents.send("shell:link-available"));
            return link;
          }
        }
      }
      if (readyLink?.kind === "conversation" && event.sender !== win?.webContents) return null;
      const link = readyLink;
      readyLink = null;
      return link;
    });
    desktopHandle("shell:online", event => {
      return connectivity?.online ?? true;
    });
    desktopHandle("shell:reconnect", event => {
      connectivity?.check();
    });
    desktopHandle("shell:accent", event => {
      return accent();
    });
    ipcMain.on("connect:initial-accent", event => {
      const url = event.senderFrame?.url;
      const localPage = event.senderFrame === event.sender.mainFrame && (url === CONNECT_URL || url === DIAGNOSE_URL);
      event.returnValue = localPage ? accent() : null;
    });
    desktopHandle("shell:open-on-server", (event, value: unknown) => {
      if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) throw new Error("地址不正确");
      openOnServer(new URL(value, APP_ORIGIN));
    });
    // 系统通知（§6「通知」）：由桌面界面在窗口不在前台时请求；点击后显示窗口并执行 command（如 go:uploads）。
    desktopHandle("shell:notify", (event, value: { title?: unknown; body?: unknown; command?: unknown }) => {
      if (!Notification.isSupported()) return false;
      const title = typeof value?.title === "string" ? value.title.slice(0, 80) : "Tessera";
      const body = typeof value?.body === "string" ? value.body.slice(0, 200) : "";
      const target = typeof value?.command === "string" && /^[a-z]+:[A-Za-z]+$/.test(value.command) ? value.command : null;
      const kind = (value as { kind?: unknown })?.kind;
      if (typeof kind === "string" && kind in config.general.notify && !notifyAllowed(kind as NotifyKind)) return false;
      const notification = new Notification({ title, body, silent: false });
      notification.on("click", () => { showWindow(); if (target) command(target); });
      notification.show();
      return true;
    });
    // 内存明细与释放：主窗口状态栏和设置窗口「性能与诊断」都可以打开（设置窗口自身可见，不在空闲窗口里）。
    const fromMemoryPanel = (event: IpcMainInvokeEvent) =>
      (fromWorkspace(event) && !!win?.isVisible() && !win.isMinimized()) || (fromDesktop(event) && settings.owns(event));
    ipcMain.handle("app:memory-details", event => {
      if (!fromMemoryPanel(event) || !config.general.showResourceUsage) return null;
      return memoryDetails(app.getAppMetrics(), BrowserWindow.getAllWindows(), idleWindows());
    });
    ipcMain.handle("app:release-memory", event => {
      if (!fromMemoryPanel(event) || quitting || !config.general.showResourceUsage)
        throw new Error("请回到主窗口后再释放内存");
      const idle = idleWindows();
      for (const window of idle) window.destroy();
      indexController?.releaseMemory();
      // 从设置窗口释放时，主窗口的目录快照、封面与图片缓存由它自己清理。
      if (!fromWorkspace(event) && win && !win.isDestroyed()) win.webContents.send("shell:command", "memory:release");
      return idle.length;
    });
    ipcMain.on("diagnostics:covers", (event, data) => {
      if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame || !data) return;
      const { reading, waiting, painting } = data;
      if ([reading, waiting, painting].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000))
        coverSample = { at: Date.now(), reading, waiting, painting };
    });
    ipcMain.handle("app:performance", event => {
      if (!fromDesktop(event) || !settings.owns(event))
        throw new Error("请在设置窗口查看性能");
      if (win && !win.isDestroyed()) win.webContents.send("shell:command", "performance:covers");
      const covers = coverSample && Date.now() - coverSample.at < 7000 ? coverSample : null;
      return { ...performanceSnapshot(), covers, disk: store?.counters() ?? [0, 0], ...resourceUsage(app.getAppMetrics()), rates: transfers?.rates() ?? { download: 0, upload: 0 }, active: transfers?.activeCount() ?? 0 };
    });
    ipcMain.handle("app:resource-usage", event => {
      if (!fromWorkspace(event) || !win) throw new Error("不允许的调用");
      if (!config.general.showResourceUsage || !win.isVisible() || win.isMinimized()) return null;
      return resourceUsage(app.getAppMetrics());
    });
    desktopHandle("app:settings", event => {
      return publicGeneral(settings.owns(event), fromWorkspace(event));
    });
    desktopHandle("app:update-settings", (event, value: unknown) => {
      const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
      if (raw.imageHost) {
        if (!settings.owns(event) || !imageHost) throw new Error("请登录后设置文件外链");
        imageHost.configure(normalizeImageHost({ ...imageHost.config, ...(raw.imageHost as Record<string, unknown>) }));
        event.sender.send("shell:settings", publicGeneral(true));
        win?.webContents.send("shell:settings", publicGeneral(false, true));
        return publicGeneral(true);
      }
      // 智能索引只能经 smart-index:enable 的确认框开关，页面传来的值不生效。
      const general = { ...normalizeGeneral(raw, config.general), smartIndex: config.general.smartIndex };
      // 改变磁力的网络方式与更换代理相同：先断开旧连接，保存后按新设置继续。
      const rerouted = general.magnetNetwork !== config.general.magnetNetwork;
      if (rerouted) transfers?.fetches.pauseMagnets();
      config = { ...config, general };
      saveConfig(config);
      applyGeneral();
      if (rerouted) transfers?.fetches.resumeMagnets();
      void applySync();
      return publicGeneral(settings.owns(event), fromWorkspace(event));
    });
    desktopHandle("app:open-settings", (event, section: unknown) => {
      settings.open(typeof section === "string" && /^[a-z-]{1,20}$/.test(section) ? section : undefined);
    });
    desktopHandle("app:update-state", event => {
      return updateState();
    });
    desktopHandle("app:check-update", async event => {
      if (!updates) return null;
      await updates.check(true);
      return updateState();
    });
    desktopHandle("app:open-update", event => {
      const url = updates?.state.available?.url;
      if (url) void shell.openExternal(url);
    });
    // 「重启并更新」；下载失败后点「重试」时重新下载。
    desktopHandle("app:install-update", async event => {
      if (installer?.state.phase === "ready") return installUpdate();
      const available = updates?.state.available;
      if (available) await prepareUpdate(available, false);
      return false;
    });
    desktopHandle("app:export-diagnostics", event => {
      return exportDiagnostics(BrowserWindow.fromWebContents(event.sender));
    });
    desktopHandle("app:reset", event => {
      return resetApp(BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle("app:main-command", (event, value: unknown) => {
      // 设置窗口可以打开附件所属的对话。主窗口恢复会话后再取目标。
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (typeof value !== "string") return;
      const conversation = /^open:conversation:(c_[A-Za-z0-9_-]{16})$/.exec(value)?.[1];
      if (conversation && event.sender === settings.window()?.webContents) {
        readyLink = { kind: "conversation", id: conversation };
        showWindow();
        win?.webContents.send("shell:link-available");
      } else if (/^go:[a-zA-Z]+$/.test(value)) { showWindow(); command(value); }
    });
    desktopHandle("app:change-server", event => {
      openConnection(BrowserWindow.fromWebContents(event.sender));
    });
    videoWindow.register({ startPreview });
    const fromWorkspace = (event: IpcMainInvokeEvent) =>
      event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame && fromDesktop(event);
    // 多账号（外壳 v65）：页面只看得到名称与邮箱，Cookie 不出主进程。
    guardedHandle(fromWorkspace)("accounts:list", () => accounts?.list() ?? []);
    guardedHandle(fromWorkspace)("accounts:switch", (_event, id: unknown) => {
      if (id !== null && !Number.isSafeInteger(id)) throw new Error("账号不正确");
      return switchAccount(id as number | null);
    });
    guardedHandle(fromWorkspace)("accounts:remove", (_event, id: unknown) => {
      if (!Number.isSafeInteger(id)) throw new Error("账号不正确");
      return removeAccount(id as number);
    });
    /**
     * 智能索引总开关（按设备），用户确认后才生效。设置页面（v54 起）自己显示确认框并带上 confirmed，
     * 旧界面和其他窗口仍由这里弹系统对话框。助手查询始终由主进程确认，不受此影响。
     * 关闭时停止全部分析并结束相关进程，默认保留已生成的数据，可选一并删除。
     */
    desktopHandle("smart-index:enable", async (event, on: unknown, input?: unknown) => {
      if (!settings.owns(event) && !fromWorkspace(event)) throw new Error("不允许的调用");
      const confirmed = settings.owns(event) && input && typeof input === "object" ? input as { wipe?: unknown } : null;
      const parent = BrowserWindow.fromWebContents(event.sender) ?? win;
      if (on === true) {
        if (config.general.smartIndex) return true;
        const options = { type: "question" as const, message: "开启智能索引？", noLink: true, defaultId: 1, cancelId: 0, buttons: ["取消", "开启"],
          detail: ["开启后可以按正文、图片里的文字、字幕和画面搜索你选定的普通目录，私密空间不参与。会带来这些开销：",
            "",
            "• 分析时占用 CPU 和内存（图片分析进程约 0.5–1 GB），会增加耗电和发热。默认在使用电池、播放音视频和设备过热时暂停。",
            "• 索引加密保存在这台电脑上，占用 512 MiB 到 4 GiB 磁盘（可设置上限）。",
            "• 中文搜图需要另外从 Hugging Face 下载约 721 MiB 的模型，下载前会再次确认。不下载也能搜索文字。",
            "• 开启「联网读取字幕和歌词」后会从服务器读取这些文字资源，不下载音视频原件。",
            "",
            "开启后还需要在这里选择要分析的目录才会开始。随时可以关闭，关闭时默认保留已生成的数据。"].join("\n") };
        if (!confirmed) {
          const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
          if (response !== 1) return false;
        }
        config = { ...config, general: { ...config.general, smartIndex: true } };
        saveConfig(config);
        indexLog("info", "已开启");
        indexController ??= createIndex?.() ?? null;
        applyGeneral();
        return true;
      }
      if (!config.general.smartIndex) return false;
      const options = { type: "question" as const, message: "关闭智能索引？", noLink: true, defaultId: 1, cancelId: 0, buttons: ["取消", "关闭"],
        detail: "立即停止全部分析，结束图片分析和文档解析进程，并隐藏智能索引的入口。\n\n已生成的加密索引和中文搜图模型默认保留，再次开启后可以直接使用。",
        checkboxLabel: "同时删除这台电脑上的智能索引数据（所有账号的索引和中文搜图模型）", checkboxChecked: false };
      const { response, checkboxChecked } = confirmed ? { response: 1, checkboxChecked: confirmed.wipe === true }
        : parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
      if (response !== 1) return true;
      config = { ...config, general: { ...config.general, smartIndex: false } };
      saveConfig(config);
      indexController?.close(); indexController = null;
      indexLog("info", "已关闭", { deleted: checkboxChecked });
      if (checkboxChecked) await wipeSmartIndex();
      resetIndex();
      applyGeneral();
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
      for (const model of Object.values(models ?? {})) {
        model.stop();
        for (let i = 0; i < 50 && model.status().busy; i++) await new Promise(resolve => setTimeout(resolve, 100));
        await model.remove().catch(error => indexLog("warn", "模型删除失败", { reason: cause(error) }));
      }
    }
    desktopHandle("smart-index:request", async (event, input: unknown) => {
      const value = input as {csrf:string;bucket:number;op:string;value?:unknown};
      if (!config.general.smartIndex) throw new Error("智能索引未开启");
      if (!value || !indexController || !transfers?.matches(value.csrf,value.bucket)
        || !fromWorkspace(event) && !(settings.owns(event) && ["status","metrics","preview","start","trial","pause","resume","retryFailed","clear","install","removeModel","stopDownload","knowledge",...["Meaning","Ocr","Speech"].flatMap(name => ["install"+name,"remove"+name,"stop"+name])].includes(value.op)))
        throw new Error("请联网登录后使用本机智能索引");
      try { return await indexController.request({ ...value, confirmed: settings.owns(event) && (value as { confirmed?: unknown }).confirmed === true }); }
      catch (error) {
        const message = error instanceof Error ? error.message : "";
        throw new Error(/^[\u4e00-\u9fff]/.test(message) && !/[\\/]/.test(message) ? message : "本机索引暂不可用，请稍后重试");
      }
    });
    registerSyncIpc({
      handle: guardedHandle(fromWorkspace) as never, client: () => syncClient,
      choose: async () => {
        const result = await dialog.showOpenDialog(win!, { title: "选择要同步的文件夹", buttonLabel: "选择", properties: ["openDirectory", "createDirectory"] });
        return result.canceled ? null : result.filePaths[0] ?? null;
      },
      reveal: async file => { if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) { const error = await shell.openPath(file); if (error) throw new Error("没能打开文件夹"); } else shell.showItemInFolder(file); },
      openTrash: async () => {
        if (process.platform === "win32") { await shell.openExternal("shell:RecycleBinFolder"); return; }
        const folder = process.platform === "darwin" ? path.join(app.getPath("home"), ".Trash") : path.join(app.getPath("home"), ".local", "share", "Trash", "files");
        const error = await shell.openPath(folder); if (error) throw new Error("没能打开本机回收站");
      },
    });
    guardedHandle(fromWorkspace)("external-link:copy", async (_event, key: unknown, format: unknown) => {
      if (!imageHost) throw new Error("请登录后复制外链");
      await imageHost.copyFile(key, format);
    });
    // 只允许当前独立查看器的主框架控制自己的原生窗口。
    const filePreviewSender = (event: IpcMainInvokeEvent) => {
      if (imageWindow.owns(event) || documentWindow.owns(event) || music.owns(event)) return BrowserWindow.fromWebContents(event.sender);
      return videoWindow.owns(event);
    };
    ipcMain.on("preview:request-maximized", event => {
      const window = filePreviewSender(event);
      if (window) event.reply("preview:maximized", window.isMaximized());
    });
    ipcMain.handle("preview:toggle-maximize", event => {
      const window = filePreviewSender(event);
      if (!window) throw new Error("不允许的调用");
      toggleWindowMaximize(window);
    });
    registerFilePreviewIpc(imageWindow, documentWindow, { fromWorkspace, startPreview });
    music.register({ fromWorkspace });
    ipcMain.handle("player:state", (event, value: unknown) => {
      if (!fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = (value && typeof value === "object" ? value : null) as { title?: unknown; artist?: unknown; playing?: unknown; canNavigate?: unknown; audio?: unknown } | null;
      updatePlayback("workspace", raw && typeof raw.title === "string" && raw.title ? {
        title: raw.title.slice(0, 80), artist: typeof raw.artist === "string" ? raw.artist.slice(0, 60) : "",
        playing: raw.playing === true, canNavigate: raw.canNavigate === true, audio: raw.audio === true,
      } : null);
    });
    // 写剪贴板（§7.8）：助手在完全访问下复制文本时，窗口可能不在前台，页面的剪贴板接口会失败，改由主进程写入。只写不读。
    desktopHandle("shell:clipboard", (event, value: unknown) => {
      if (typeof value !== "string" || !value || value.length > 10000) throw new Error("复制的文本需要 1–10000 个字符");
      clipboard.writeText(value);
    });
    desktopHandle("shell:context-menu", (event, value: unknown, anchor: unknown) => {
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
    desktopHandle("private:biometric-status", async event => {
      return biometric ? biometric.status() : { supported: false, enabled: false };
    });
    desktopHandle("private:biometric-offer", async (event, password: unknown) => {
      return typeof password === "string" && biometric ? biometric.offer(password) : false;
    });
    desktopHandle("private:biometric-enable", async (event, password: unknown) => {
      if (!biometric) throw new Error("这台电脑不能使用 Touch ID");
      return biometric.enable(typeof password === "string" ? password : "");
    });
    desktopHandle("private:biometric-disable", event => {
      biometric?.disable();
    });
    desktopHandle("private:biometric-unlock", async event => {
      if (!biometric) throw new Error("这台电脑不能使用 Touch ID");
      return biometric.unlock();
    });
    ipcMain.handle("biometric", async (event, reason: unknown) => {
      if (!fromDesktop(event) && !fromDiagnose(event)) throw new Error("不允许的调用");
      if (process.platform !== "darwin") return { ok: false, reason: "unsupported" };
      if (!systemPreferences.canPromptTouchID()) return { ok: false, reason: "unavailable" };
      try {
        await systemPreferences.promptTouchID(typeof reason === "string" && reason ? reason.slice(0, 100) : "解锁私密空间");
        return { ok: true };
      } catch {
        return { ok: false, reason: "cancelled" };
      }
    });
  }

  const slotted = (name: string) => name + (accountSlot && "-" + accountSlot) + ".json";

  /** 更换服务器或切换账号前：旧页面、独立窗口及连接先退出，避免它们随后访问新的地址或账号。结束后要把 switchingServer 改回来。 */
  async function leaveWorkspace() {
    switchingServer = true;
    // 有没保存的编辑时用户可以留在页面，这一步会失败，后面的都不做。
    await win?.loadURL("about:blank");
    connectionVersion++;
    grabberSupported = false;
    clearGrabberLink();
    grabber.clear();
    music.destroy();
    imageWindow.destroy();
    documentWindow.destroy();
    videoWindow.destroy();
    await Promise.all([ses, foreground, ...covers, coverReads].map(pool => pool.closeAllConnections()));
  }

  /** 切换到保存过的账号；null 为打开登录页添加账号。原账号的传输、下载任务和同步停在原处，切换回来后继续。 */
  async function switchAccount(target: number | null) {
    if (!accounts || !cookiesJar || !store) throw new Error("应用还没有准备好，请稍后重试");
    if (target !== null && !accounts.get(target)) throw new Error("这个账号已经移除");
    if (target !== null && target === accounts.active) return;
    if (target === null && accounts.list().length >= MAX_ACCOUNTS) throw new Error(`最多保存 ${MAX_ACCOUNTS} 个账号，请先移除不用的`);
    if (connecting || switchingServer) throw new Error("正在切换，请稍候");
    connecting = true;
    try {
      if (connectivity?.online === false) throw new Error("连不上服务器，恢复连接后再切换账号");
      if (changingStoreLocation) throw new Error("正在更换本机存储位置，请完成后再切换账号");
      if (transfers?.preparingSubmission) throw new Error("正在准备上传或下载，请完成后再切换账号");
      await pending?.flush();
      if (pending?.size) throw new Error("还有离线时的操作没有提交，请先在「传输 → 待同步」处理");
      try { await leaveWorkspace(); }
      catch (error) { switchingServer = false; throw error; } // 有没保存的编辑，选择了留在页面
      shelf?.forgetRecords();
      await detachTransfers();
      await store.logout();
      const cookies = await accounts.leave(cookiesJar.all(), target);
      await cookiesJar.replace(cookies);
      settings.destroy();
      readyLink = null;
      lastUsage = null;
      updatePlayback("workspace", null);
      log.write("info", "已切换账号", { count: accounts.list().length });
    } finally {
      connecting = false;
      if (switchingServer) { switchingServer = false; updateTray(); void win?.loadURL(DESKTOP_URL); }
    }
  }

  /** 从列表移除没有在使用的账号，并让服务器上的登录失效。本机的传输记录与同步列表保留，重新登录后可用。 */
  async function removeAccount(id: number) {
    const account = accounts?.get(id);
    if (!accounts || !account || id === accounts.active) throw new Error("请先切换到其他账号，或直接退出登录");
    if (account.cookies.length) {
      const jar = CookieJar.memory();
      await jar.replace(account.cookies);
      const upstream = createUpstream(ses, jar, activeServer, currentConnection);
      try {
        const me = await upstream("/api/auth/v1/me");
        if (me.ok) await upstream("/api/auth/v1/logout", { method: "POST", headers: { "x-csrf-token": String((await me.json() as { csrf_token?: unknown }).csrf_token ?? "") } });
      } catch { /* 离线时只从这台电脑移除，服务器上的登录到期后失效 */ }
    }
    const profile = path.join(app.getPath("userData"), "profiles", "default"), suffix = (account.slot && "-" + account.slot) + ".json";
    for (const name of ["platform-logins", "private-unlock"]) fs.rmSync(path.join(profile, name + suffix), { force: true });
    await session.fromPartition("persist:platform-x" + (account.slot && "-" + account.slot)).clearStorageData();
    await accounts.remove(id);
  }

  function checkServerChange() {
    if (changingStoreLocation) throw new Error("正在更换本机存储位置，请完成后再更换服务器地址。");
    if (transfers?.preparingSubmission) throw new Error("正在准备上传或下载，请完成后再更换服务器地址。");
    if (syncViews.some(view => view.pending)) throw new Error("还有文件没有同步到云端，请等待完成或先暂停文件夹同步，再更换服务器地址。");
    if (pending?.size) throw new Error("还有操作待同步。请先在「传输 → 待同步」处理，再更换服务器地址。");
    if (transfers?.fetches.hasUnfinished()) throw new Error("请先在「下载任务」处理未完成的本机任务，再更换服务器地址。");
    const tasks = transfers?.list();
    if (tasks?.opens.some(item => !item.encrypted || item.status === "uploading") || tasks?.downloads.some(task => task.status !== "done") || tasks?.uploads.some(task => task.status !== "done")) {
      throw new Error("请先在「传输」处理未完成的任务和用本机应用打开的文件，再更换服务器地址。");
    }
  }

  /** 保存新输入的代理密码。同一代理地址与账号留空时沿用旧密码。 */
  function withProxySecret(proxy: AppConfig["proxy"], password: unknown): AppConfig["proxy"] {
    if (proxy.mode !== "fixed" || !proxy.username) return proxy;
    if (typeof password === "string" && password) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("这台电脑不能安全保存代理密码");
      return { ...proxy, secret: safeStorage.encryptString(password).toString("base64") };
    }
    const old = config.proxy;
    return old.mode === "fixed" && old.rules === proxy.rules && old.username === proxy.username && old.secret ? { ...proxy, secret: old.secret } : proxy;
  }

  /** 代理要求认证时提供手动代理里保存的账号（只在「手动设置」且填了账号时）。 */
  function proxyCredentials(proxy: AppConfig["proxy"]): { username: string; password: string } | null {
    if (proxy.mode !== "fixed" || !proxy.username) return null;
    try { return { username: proxy.username, password: proxy.secret ? safeStorage.decryptString(Buffer.from(proxy.secret, "base64")) : "" }; }
    catch { return null; }
  }

  /** 用公开的注册配置核对服务器与网络设置。 */
  async function probe(server: string, proxy: AppConfig["proxy"]) {
    // 探测使用不会落盘的独立分区，失败不影响正式连接及正在运行的任务。
    const probeSession = session.fromPartition("connection-probe", { cache: false });
    let response: Response;
    try {
      await applyProxy(probeSession, proxy);
      response = await plainFetch(probeSession, server + "/api/auth/v1/registration", { signal: AbortSignal.timeout(10000), proxyLogin: () => proxyCredentials(proxy) });
    } catch (error) {
      const cause = String(error);
      if (/AbortError|TIMED_OUT/i.test(cause)) throw new Error("连接超时，请检查网络或代理后重试。");
      if (/ERR_CERT|SSL|TLS/i.test(cause)) throw new Error("无法验证服务器证书，请检查地址或联系管理员。");
      if (/ERR_PROXY|ERR_TUNNEL/i.test(cause)) throw new Error("无法连接代理，请检查「高级网络」中的代理设置。");
      throw new Error("无法连接服务器，请检查地址与网络后重试。");
    }
    const type = response.headers.get("content-type") ?? "";
    if (response.status === 407) { await response.body?.cancel(); throw new Error("代理认证失败，请检查代理账号和密码。"); }
    if (!response.ok || !type.includes("json")) {
      await response.body?.cancel();
      throw new Error(`这个地址看起来不是 Tessera 服务器（HTTP ${response.status}）`);
    }
    let registration: unknown;
    try { registration = await response.json(); } catch { /* 错误代理页有时会标成 JSON。 */ }
    if (typeof registration !== "object" || !registration || !("enabled" in registration) || typeof registration.enabled !== "boolean") {
      throw new Error("服务器没有返回 Tessera 连接信息，请检查地址或反向代理设置。");
    }
  }

  /** 菜单栏命令交给桌面界面处理（preload 的 onCommand）；当前不在桌面界面时忽略。 */
  function command(id: string) {
    if (playbackOwner === "music" && music.window() && (id === "player:toggle" || id === "player:previous" || id === "player:next")) {
      music.control({ action: id.slice("player:".length) });
      return;
    }
    const contents = win?.webContents;
    if (contents && isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:command", id);
  }

  function buildMenu() {
    const isMac = process.platform === "darwin";
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(isMac ? [{ label: app.name, submenu: [
        { role: "about" as const }, { label: "检查更新…", click: () => void checkUpdatesFromMenu() }, { type: "separator" as const },
        { label: "设置", accelerator: "CmdOrCtrl+,", click: () => settings.open() }, { type: "separator" as const },
        { role: "services" as const }, { type: "separator" as const },
        { role: "hide" as const }, { role: "hideOthers" as const }, { role: "unhide" as const }, { type: "separator" as const }, { role: "quit" as const },
      ] }] : []),
      // 页面自己处理的快捷键（⌘T、⌘[、⌘]、Alt+←→）：Windows 只显示不注册；macOS 由页面先处理（preventDefault 后菜单不再执行），
      // 页面跳过的情况（焦点在输入框等）落到菜单，由页面的命令处理按同样条件忽略。
      { label: "文件", submenu: [
        { label: "新建标签页", accelerator: "CmdOrCtrl+T", registerAccelerator: false, click: () => command("tab:new") },
        { label: "新建文件夹", accelerator: "CmdOrCtrl+Shift+N", click: () => command("file:new-folder") },
        { type: "separator" },
        { label: "上传文件…", accelerator: "CmdOrCtrl+U", click: () => command("file:upload") },
        { label: "上传文件夹…", click: () => command("file:upload-folder") },
        { type: "separator" },
        { label: "关闭窗口", accelerator: "CmdOrCtrl+W", click: (_item, focused) => {
          if (focused instanceof BrowserWindow) focused.close();
        } },
        { type: "separator" },
        { label: "服务器连接", click: () => openConnection(win) },
        ...(isMac ? [] : [{ label: "设置", accelerator: "Ctrl+,", click: () => settings.open() }]),
        ...(isMac ? [] : [{ type: "separator" as const }, { role: "quit" as const }]),
      ] },
      { role: "editMenu" },
      { label: "显示", submenu: [
        { label: "列表", accelerator: "CmdOrCtrl+1", click: () => command("view:list") },
        { label: "网格", accelerator: "CmdOrCtrl+2", click: () => command("view:grid") },
        { type: "separator" },
        { label: "刷新", accelerator: "CmdOrCtrl+R", click: () => command("view:refresh") },
        { type: "separator" },
        { label: "显示或隐藏侧栏", accelerator: "Alt+CmdOrCtrl+S", click: () => command("view:sidebar") },
        { type: "separator" },
        { label: "文件助手", accelerator: "CmdOrCtrl+J", click: () => command("toggle:assistant") },
        { type: "separator" },
        // ⌘R 用来刷新当前列表；重新载入整个界面改用 ⇧⌘R。
        // 开发者工具只在开发运行时出现；安装版排查问题用「帮助 → 导出诊断信息」。
        { role: "reload", label: "重新载入界面", accelerator: "Shift+CmdOrCtrl+R" }, ...(app.isPackaged ? [] : [{ role: "toggleDevTools" as const }]),
        { type: "separator" }, { role: "togglefullscreen" },
      ] },
      { label: "前往", submenu: [
        { label: "后退", accelerator: isMac ? "Cmd+[" : "Alt+Left", registerAccelerator: false, click: () => command("history:back") },
        { label: "前进", accelerator: isMac ? "Cmd+]" : "Alt+Right", registerAccelerator: false, click: () => command("history:forward") },
        { label: "上一级", click: () => command("go:up") },
        { type: "separator" },
        { label: "全部文件", accelerator: "CmdOrCtrl+Shift+F", click: () => command("go:files") },
        { label: "最近", accelerator: "CmdOrCtrl+Shift+E", click: () => command("go:recent") },
        { label: "收藏", click: () => command("go:starred") },
        { label: "回收站", click: () => command("go:trash") },
        { label: "私密空间", accelerator: "CmdOrCtrl+Shift+L", click: () => command("go:private") },
        { type: "separator" },
        { label: "传输", click: () => command("go:uploads") },
        { label: "下载任务", click: () => command("go:downloads") },
        { label: "本机存储", click: () => command("go:storage") },
        { type: "separator" },
        { label: "搜索", accelerator: "CmdOrCtrl+K", click: () => command("search") },
      ] },
      { label: "控制", submenu: [
        { label: "播放／暂停", click: () => command("player:toggle") },
        { label: "上一首", click: () => command("player:previous") },
        { label: "下一首", click: () => command("player:next") },
      ] },
      { label: "窗口", role: "windowMenu", submenu: [
        { role: "minimize" }, { role: "zoom" },
        // 视频播放窗口常用：置顶后切到其他应用时仍然可见。
        { id: "always-on-top", label: "保持在最前面", type: "checkbox", click: (item, window) => { if (window instanceof BrowserWindow) window.setAlwaysOnTop(item.checked); } },
        { type: "separator" }, { role: "front" },
      ] },
      { role: "help", submenu: [
        { label: "帮助与关于", click: () => settings.open("advanced") },
        ...(isMac ? [] : [{ label: "检查更新…", click: () => void checkUpdatesFromMenu() }]),
        { label: "导出诊断信息…", click: () => void saveDiagnostics() },
        { label: "设备诊断", click: () => void win?.loadURL(DIAGNOSE_URL) },
        { label: "返回 Tessera", click: () => void win?.loadURL(config.server ? DESKTOP_URL : CONNECT_URL) },
      ] },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    // 勾选状态跟随当前窗口。
    app.on("browser-window-focus", (_event, window) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById("always-on-top");
      if (item) item.checked = window.isAlwaysOnTop();
    });
  }
}

/** Chromium 的代理描述（「PROXY h:p; DIRECT」）转为 yt-dlp 的 --proxy 地址，带上手动代理的账号；直连时为 null。 */
function proxyUrl(value: string, credentials: { username: string; password: string } | null): string | null {
  const first = value.split(";")[0]?.trim() ?? "";
  const match = /^(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+(\S+)$/i.exec(first);
  if (!match) return null;
  const scheme = match[1].toUpperCase() === "PROXY" ? "http" : match[1].toUpperCase() === "HTTPS" ? "https" : match[1].toUpperCase() === "SOCKS4" ? "socks4" : "socks5";
  const login = credentials ? `${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@` : "";
  return `${scheme}://${login}${match[2]}`;
}

/** 随应用附带的 FFmpeg（本机下载任务封装 M3U8，§7.9）：安装版在 Resources/ffmpeg，开发运行用 vendor/ffmpeg/<平台>-<架构>，都没有时找 PATH。 */
let ffmpegCache: string | null | undefined;
function ffmpegPath(): string | null {
  if (ffmpegCache !== undefined) return ffmpegCache;
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const candidates = app.isPackaged ? [path.join(process.resourcesPath, "ffmpeg", exe)]
    : [path.join(app.getAppPath(), "vendor", "ffmpeg", `${process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : process.platform}-${process.arch}`, exe)];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
  if (process.platform === "darwin") candidates.push("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg");
  ffmpegCache = candidates.find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } }) ?? null;
  return ffmpegCache;
}
