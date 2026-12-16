// Tessera 桌面端主进程（M0 外壳）。设计见 docs/desktop-client-design.md。
import { app, BrowserWindow, clipboard, dialog, safeStorage, powerMonitor, ipcMain, Menu, nativeImage, net, nativeTheme, Notification, screen, session, shell, systemPreferences, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type Session } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyProxy, loadConfig, normalizeGeneral, normalizeProxy, normalizeServer, saveConfig, type AppConfig, type NotifyKind } from "./config.js";
import { CookieJar } from "./cookies.js";
import { Connectivity, OfflineShelf, unreachable } from "./offline.js";
import { PendingQueue } from "./pending.js";
import { SCHEME, findLink, parseLink, sameServer, type DesktopLink } from "./links.js";
import { GrabberHandoff } from "./grabber-handoff.js";
import { PlatformLogins, type PlatformSite } from "./fetcher/logins.js";
import { clearPlatformSession, exportPlatformCookies, openPlatformLogin, platformSession } from "./platform-login.js";
import { APP_ORIGIN, createUpstream, dropServiceWorkers, installGateway, netFetch, plainFetch, setProxyLogin } from "./gateway.js";
import { BiometricUnlock } from "./biometric.js";
import { DiskSpace } from "./disk-space.js";
import { LocalStore } from "./store.js";
import { checkFile, directoryUnder } from "./local-paths.js";
import { Transfers } from "./transfers.js";
import { YtDlp } from "./fetcher/ytdlp.js";
import { deviceId, editProtection, fileVault } from "./vault.js";
import { recoverOpenFiles } from "./open-storage.js";
import { MainLog, buildReport, errorSummary } from "./diagnostics.js";
import { idleWindowTimers, memoryDetails, resourceUsage } from "./resource-usage.js";
import { performanceSnapshot, recordRead, resetPerformance, startPreview } from "./performance.js";
import { monitorRuntime, processSnapshot } from "./runtime-diagnostics.js";
import { LOOPBACK, UpdateChecker, type ReleaseInfo } from "./update.js";
import { UpdateInstaller, githubFeed } from "./installer.js";
import { DEFAULT_VIDEO_SIZE, MIN_VIDEO_WINDOW, fitVideoBounds, videoDimensions } from "./video-size.js";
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

if (process.argv.includes("--selftest")) {
  const { runSelftest } = await import("./selftest.js");
  app.whenReady().then(runSelftest);
} else {
  start();
}

/** 重置应用（§6「高级」）：上次运行标记了待重置时，在打开任何数据之前删除本机副本、传输记录、登录状态与设置。 */
function finishReset() {
  const userData = app.getPath("userData"), marker = path.join(userData, "reset-pending");
  if (!fs.existsSync(marker)) return;
  const config = loadConfig();
  const targets = [path.join(userData, "profiles"), path.join(userData, "storage"), path.join(userData, "open"), path.join(userData, "Partitions"),
    path.join(userData, "logs"), path.join(userData, "settings.json")];
  // 换过存储位置时，数据在所选文件夹下应用自己建的「Tessera Storage」里。
  if (config.store.location && path.basename(config.store.location) === "Tessera Storage") targets.push(config.store.location);
  for (const target of targets) { try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 删不掉的留给下次 */ } }
  fs.rmSync(marker, { force: true });
}

function start() {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  finishReset();
  const log = new MainLog(path.join(app.getPath("userData"), "logs", "main.log"), app.getPath("home"));
  const activeStorage = new Map<number, string>();
  let storageOperation = 0;
  monitorRuntime(log, () => [...activeStorage].slice(-4).map(([id, method]) => method + "#" + id).join(","));
  let config: AppConfig = loadConfig();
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
  let covers: Session[];
  let store: LocalStore | null = null;
  // 本机索引用上次用量；传输统计由只读线程限时采样，故障时仍能导出日志。
  let coverSample: { at: number; reading: number; waiting: number; painting: number } | undefined;
  let lastUsage: Record<string, unknown> | null = null;
  let biometric: BiometricUnlock | null = null;
  let cookiesJar: CookieJar | null = null;
  let transfers: Transfers | null = null;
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
    resetPerformance();
    coverSample = undefined;
    store?.revokeActions();
    disk?.stop();
    disk = null;
    const old = transfers;
    transfers = null;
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
  type NowPlaying = { title: string; artist: string; playing: boolean; canNavigate: boolean; muted?: boolean; failed?: boolean };
  type PlaybackOwner = "workspace" | "music";
  const playbackByWindow: Record<PlaybackOwner, NowPlaying | null> = { workspace: null, music: null };
  let playbackOwner: PlaybackOwner | null = null;
  const nowPlaying = () => playbackOwner && playbackByWindow[playbackOwner];
  // 菜单由最近开始播放的窗口接管。私密音乐仍在工作区内播放，切换来源时暂停另一处。
  function updatePlayback(owner: PlaybackOwner, next: NowPlaying | null) {
    const previous = playbackByWindow[owner], visible = nowPlaying();
    if (visible && next && previous && previous.title === next.title && previous.artist === next.artist &&
        previous.playing === next.playing && previous.canNavigate === next.canNavigate &&
        previous.muted === next.muted && previous.failed === next.failed) return;
    playbackByWindow[owner] = next;
    const other = owner === "music" ? "workspace" : "music";
    if (next?.playing && !previous?.playing) {
      playbackOwner = owner;
      if (playbackByWindow[other]?.playing) {
        if (other === "music") musicWindow?.webContents.send("music:control", { action: "pause" });
        else win?.webContents.send("shell:command", "player:pause");
      }
    } else if (!next && playbackOwner === owner) playbackOwner = playbackByWindow[other] ? other : null;
    else if (next && !playbackOwner) playbackOwner = owner;
    if (nowPlaying() !== visible) updateTray();
  }
  function updateTray() {
    if (!tray || tray.isDestroyed()) return;
    const playing = nowPlaying();
    if (process.platform === "darwin") tray.setTitle(musicInTray() ? "♪" : "");
    tray.setToolTip(playing ? `Tessera · ${playing.title}` : "Tessera");
    if (process.platform !== "win32") tray.setContextMenu(buildTrayMenu());
  }
  function buildTrayMenu() {
    const playing = nowPlaying();
    const go = (id: string) => { showWindow(); command(id); };
    const inTray = musicInTray();
    const music = playbackOwner === "music" ? musicWindow : null;
    const controlMusic = (action: "retry" | "toggleMute") => {
      if (music && music === musicWindow && !music.isDestroyed()) music.webContents.send("music:control", { action });
    };
    const placement: MenuItemConstructorOptions[] = inTray ? [
      { label: "恢复播放器", click: showMusicWindow },
      { label: "放回主窗口", click: dockMusicWindow },
      { label: "关闭音乐播放器", click: () => musicWindow?.close() },
    ] : music ? [
      { label: process.platform === "darwin" ? "移到菜单栏" : "移到系统托盘", click: moveMusicToTray },
    ] : [];
    const player: MenuItemConstructorOptions[] = playing ? [
      { label: playing.artist ? `${playing.title} — ${playing.artist}` : playing.title, enabled: false },
      { label: playing.failed ? "重试播放" : playing.playing ? "暂停" : "播放", click: () => {
        if (playing.failed) controlMusic("retry");
        else command("player:toggle");
      } },
      { label: "上一首", enabled: playing.canNavigate, click: () => command("player:previous") },
      { label: "下一首", enabled: playing.canNavigate, click: () => command("player:next") },
      ...(music && playing.muted !== undefined ? [{ label: playing.muted ? "取消静音" : "静音",
        click: () => controlMusic("toggleMute") }] : []),
    ] : [];
    return Menu.buildFromTemplate([
      ...player,
      ...placement,
      ...(player.length || placement.length ? [{ type: "separator" as const }] : []),
      ...updateMenu(),
      { label: "打开 Tessera", click: showWindow },
      { type: "separator" },
      { label: "全部文件", click: () => go("go:files") },
      { label: "传输", click: () => go("go:uploads") },
      { label: "下载任务", click: () => go("go:downloads") },
      { label: "从剪贴板下载", click: async () => {
        const url = await clipboardUrl();
        if (!url) { void dialog.showMessageBox({ type: "info", message: "剪贴板里没有网址", detail: "复制一个 http 或 https 开头的网址后再试。", buttons: ["好"] }); return; }
        showWindow();
        offerClipboard(url, true);
      } },
      { label: "本机存储", click: () => go("go:storage") },
      { label: "设置", click: () => openSettings() },
      { label: "导出诊断信息…", click: () => void saveDiagnostics() },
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
      return ok && (!quittingTransfers || await quittingTransfers.opens.beforeQuit());
    }).then(async ok => {
      if (!ok) { quitting = false; return; }
      // 磁盘异常时也不能让退出一直等日志写入。
      await Promise.race([log.drain(), new Promise(resolve => setTimeout(resolve, 500))]);
      confirmedQuit = true;
      app.quit();
    }).catch(error => { quitting = false; console.warn("无法完成退出前检查", error); }).finally(() => { checkingQuit = false; });
  });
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
    for (const timer of proxyTried.values()) clearTimeout(timer);
    proxyTried.clear();
    await Promise.all([ses, foreground, ...covers].map(pool => applyProxy(pool, proxy)));
    // 自动更新的下载用 electron-updater 自己的会话，同样走这个代理（§6「网络代理」）。
    await applyProxy(session.fromPartition("electron-updater", { cache: false }), proxy);
    // 平台账号的登录窗口同样走这个代理。
    await applyProxy(platformSession(), proxy);
    activeProxy = proxy;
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
    await applyProductionProxy(config.proxy);
    setProxyLogin(activeProxyCredentials);
    const cookies = cookiesJar = await CookieJar.open(path.join(app.getPath("userData"), "profiles", "default", "cookies.bin"));
    await dropServiceWorkers(ses);
    // 本机文件引擎（§7.3）：读取文件经网关交给它。更换存储位置时会换一个引擎实例，网关经 store 间接调用。
    const profile = path.join(app.getPath("userData"), "profiles", "default");
    let privateAvailable = false;
    store = new LocalStore({
      metric: (phase, elapsedMs, items, changed) => {
        if (phase === "worker-recovered") log.write("info", "本机存储工作线程已恢复", { elapsedMs, attempts: items });
        else if (phase === "private-pages") log.write("info", "私密同步", { elapsedMs, pages: items, changedPages: changed });
        else if (phase === "private-network") log.write("info", "私密同步请求", { elapsedMs, requests: items, receivedFiles: changed });
        else log.write("warn", "本机存储工作线程", phase, { elapsedMs, items, changed });
      },
      defaultRoot: path.join(app.getPath("userData"), "storage"), device: deviceId(path.join(profile, "device")),
      vault: fileVault(path.join(profile, "store-key.bin")), upstream: createUpstream(ses, cookies, activeServer, currentConnection, foreground),
      config: () => config.store, save: next => { const updated = { ...config, store: next }; saveConfig(updated); config = updated; },
      changed: kind => {
        win?.webContents.send("store:changed", kind ?? "scope");
        if (store && store.privateAvailable !== privateAvailable) {
          privateAvailable = store.privateAvailable;
          settingsWindow?.webContents.send("shell:command", "storage:scope-changed");
        }
      },
    });
    await store.start(false); // 联网身份由登录或恢复会话时的 bindTransfers 确认。
    app.on("will-quit", () => { void store?.close(); });
    // Touch ID 解锁私密空间（§4.6）：密码用 safeStorage 加密保存，解锁时由主进程提交。
    biometric = new BiometricUnlock({
      file: path.join(profile, "private-unlock.json"), upstream: createUpstream(ses, cookies, activeServer, currentConnection), server: activeServer,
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
        if (online) void pending?.flush();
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
    // 待同步队列（§4.9 [2]）：离线时的改名、移动、移到回收站、新建文件夹，联网后按顺序提交。
    const sendPending = (applied: boolean) => win?.webContents.send("pending:changed", { items: pending?.list() ?? [], applied });
    pending = new PendingQueue({
      file: path.join(profile, "pending.json"),
      upstream: createUpstream(ses, cookies, activeServer, currentConnection),
      lookup: async key => {
        const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/") + 1) : "";
        const listing = await store?.listing({ prefix: parent }) as { objects?: { key: string }[] } | null;
        return listing?.objects?.find(item => item.key === key) ?? null;
      },
      changed: () => sendPending(false),
      applied: () => sendPending(true),
    });
    installGateway(ses, { onRead: recordRead, foreground, covers, server: activeServer, connectionVersion: currentConnection, cookies, engine: store, shelf, connectivity, pending,
      onAuthenticated: bindTransfers,
      onAccountChange: async event => {
        if (event === "expired") return detachTransfers();
        biometric?.disable();
        if (event === "logout") {
          const secured = detachTransfers();
          lastUsage = null;
          void logins?.clear();
          destroySettings();
          grabberSupported = false;
          clearGrabberLink();
          grabber.clear();
          updatePlayback("workspace", null);
          destroyMusic();
          imageWindow.destroy();
          documentWindow.destroy();
          destroyVideo();
          await secured;
        }
      },
      onPrivateRevoked: () => {
        transfers?.lockPrivate();
        command("private:revoked");
        settingsWindow?.webContents.send("shell:command", "private:revoked");
        imageWindow.command("private:revoked");
        closePrivateVideos();
      },
    });
    if (config.server) void pending.flush();
    logins = new PlatformLogins({
      file: path.join(profile, "platform-logins.json"),
      encrypt: text => { if (!safeStorage.isEncryptionAvailable()) throw new Error("这台电脑不能安全保存平台账号"); return safeStorage.encryptString(text).toString("base64"); },
      decrypt: text => safeStorage.decryptString(Buffer.from(text, "base64")),
      live: site => site === "x" ? exportPlatformCookies() : Promise.resolve(null),
      clearLive: site => site === "x" ? clearPlatformSession() : Promise.resolve(),
    });
    // 传输（§7.4）：下载到文件夹、用本机应用打开、网页组件发起的下载。
    // 只接受网关在线收到的登录响应。相同路径、任务编号和版本在不同账号之间都不能复用。
    const upstream = createUpstream(ses, cookies, activeServer, currentConnection);
    let binding: Promise<void> = Promise.resolve();
    function bindTransfers(account: { bucket_id?: number; csrf_token?: string }, cookie: string, login: boolean) {
      const server = activeServer(), version = currentConnection(), bucket = account.bucket_id, csrf = account.csrf_token;
      const sameSession = () => Boolean(server) && activeServer() === server && currentConnection() === version && cookies.header("/api/") === cookie;
      if (!sameSession() || transfers?.matches(csrf, bucket)) return Promise.resolve();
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
        const owner = crypto.createHash("sha256").update(JSON.stringify([server, identity.namespace, bucket])).digest("hex");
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
        transfers = new Transfers({
          profile: accountDir, openRoot, editProtection: protection, downloadsDefault: app.getPath("downloads"),
          current, csrf, bucket, namespace: identity.namespace, session: ses,
          upstream: async (route, init) => {
            if (!current()) throw new Error("账号已切换");
            const response = await upstream(route, init);
            if (!current()) { await response.body?.cancel(); throw new Error("账号已切换"); }
            return response;
          },
          config: () => config.transfer, save: next => { config = { ...config, transfer: next }; saveConfig(config); },
          connections: () => config.store.connections, store: () => current() ? store : null,
          window: () => win, showWindow, fromDesktop, notifyAllowed, ffmpeg: ffmpegPath,
          log: (level, detail) => log.write(level, detail),
          // 平台视频（§7.9）：yt-dlp 第一次使用时下载到应用数据的 tools/；JavaScript 运行时用应用自身（ELECTRON_RUN_AS_NODE）。
          ytdlp: new YtDlp({ dir: path.join(app.getPath("userData"), "tools"), fetcher: (url, signal) => netFetch(ses, url, { signal }),
            node: process.execPath, ffmpeg: ffmpegPath, connections: () => config.store.connections,
            proxy: url => ses.resolveProxy(url).then(value => proxyUrl(value, activeProxyCredentials())) }),
          logins,
        });
        transfers.register();
        transfers.start();
        const bound = transfers;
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
      closePrivateVideos();
      imageWindow.command("private:hide");
      settingsWindow?.webContents.send("shell:command", "private:hide");
      command("private:lock");
    };
    powerMonitor.on("lock-screen", lockPrivate);
    powerMonitor.on("suspend", lockPrivate);
    ses.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    applyGeneral();
    registerIpc();
    buildMenu();
    win = createWindow();
    createTray();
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
      for (const window of [win, settingsWindow, connectWindow]) {
        if (!window || window.isDestroyed()) continue;
        window.setBackgroundColor(windowBackground());
        if (process.platform === "win32") window.setTitleBarOverlay(overlay());
      }
    });
  }).catch(async reason => {
    log.write("error", "应用启动失败", errorSummary(reason));
    await log.flush();
    const result = await dialog.showMessageBox({ type: "error", message: "Tessera 启动时遇到问题",
      detail: "可以导出诊断信息，保留这次启动的错误记录。", buttons: ["导出诊断信息", "关闭"], cancelId: 1 });
    if (result.response === 0) await saveDiagnostics();
    if (!win) app.quit();
  });

  let hiddenOnce = startHidden;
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
      imageWindow.destroy(); documentWindow.destroyIdle(); destroySettings(); destroyVideo();
      const spare = musicSpare; musicSpare = null; spare?.destroy();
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

  function previewWindowAppearance() {
    const backgroundColor = "#111216";
    if (process.platform === "darwin") return { backgroundColor, titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } };
    if (process.platform === "win32") return { backgroundColor, titleBarStyle: "hidden" as const, titleBarOverlay: overlay(true) };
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
  // 视频播放窗口（§5.5）：独立窗口加载同一个桌面页面（?window=video），只显示播放器；要播放的文件经 video:payload 交给它，不放进地址。
  type VideoPayload = { file: { key?: string; dimensions?: unknown }; playlist: unknown[] };
  type VideoSize = NonNullable<ReturnType<typeof videoDimensions>>;
  const videoWindows = new Map<number, { payload: VideoPayload; fit: (size: VideoSize) => void }>();
  /**
   * 播放窗口按需创建，打开视频时把文件交给它并显示，
   * 再打开另一个视频就替换当前的；关闭时只隐藏，页面收到 video:hidden 后卸下播放器（停止播放）。
   * 退出登录、更换服务器与主窗口关闭时销毁。
   */
  let video: { window: BrowserWindow; assign: (payload: VideoPayload, source: BrowserWindow | null) => void } | null = null;
  function buildVideoWindow() {
    const { workArea } = screen.getPrimaryDisplay();
    const window = new BrowserWindow({
      ...fitVideoBounds(DEFAULT_VIDEO_SIZE, workArea), useContentSize: true,
      minWidth: MIN_VIDEO_WINDOW.width, minHeight: MIN_VIDEO_WINDOW.height, show: false, title: "Tessera",
      ...previewWindowAppearance(),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const id = window.webContents.id;
    watchMaximized(window);
    onPreviewPainted(window, () => videoWindows.has(id));
    let currentSize: VideoSize | null = null, initialWidth = 0, initialHeight = 0;
    let pendingSize: VideoSize | null = null, htmlFullscreen = false;
    const applyFit = () => {
      if (!pendingSize || window.isDestroyed() || htmlFullscreen || window.isFullScreen() || window.isMaximized() || window.isMinimized()) return;
      const size = pendingSize;
      pendingSize = null;
      const bounds = window.getBounds(), content = window.getContentBounds();
      const previous = currentSize ?? DEFAULT_VIDEO_SIZE;
      const sameRatio = Math.abs(size.width * previous.height / (size.height * previous.width) - 1) < 0.002;
      // 首次读到的尺寸替代过渡大小；同宽高比的后续上报与手动调过的窗口都保持原大小。
      if (sameRatio && (currentSize || content.width !== initialWidth || content.height !== initialHeight)) {
        currentSize ??= size;
        return;
      }
      const frame = { width: Math.max(0, bounds.width - content.width), height: Math.max(0, bounds.height - content.height) };
      window.setBounds(fitVideoBounds(size, screen.getDisplayMatching(bounds).workArea, bounds, frame));
      currentSize = size;
    };
    const resumeFit = () => { setImmediate(applyFit); };
    window.on("enter-html-full-screen", () => { htmlFullscreen = true; });
    window.on("leave-html-full-screen", () => { htmlFullscreen = false; resumeFit(); });
    window.on("leave-full-screen", resumeFit);
    window.on("unmaximize", resumeFit);
    window.on("restore", resumeFit);
    window.webContents.on("render-process-gone", () => window.destroy());
    window.on("close", event => {
      if (quitting || video?.window !== window) return;
      event.preventDefault();
      hideVideo();
    });
    window.on("closed", () => { videoWindows.delete(id); if (video?.window === window) video = null; });
    guardNavigation(window);
    /** 交给窗口一个视频：按视频尺寸（没有时用过渡大小）调整；窗口隐藏着时放到发起窗口所在屏幕的中间，显示着时以当前位置为中心。 */
    const assign = (payload: VideoPayload, sourceWindow: BrowserWindow | null) => {
      currentSize = videoDimensions(payload.file.dimensions);
      if (!window.isFullScreen() && !window.isMaximized()) {
        const visible = window.isVisible() && !window.isMinimized();
        const around = visible ? window.getBounds() : sourceWindow && !sourceWindow.isDestroyed() ? sourceWindow.getBounds() : undefined;
        const area = (around ? screen.getDisplayMatching(around) : screen.getPrimaryDisplay()).workArea;
        const target = fitVideoBounds(currentSize ?? DEFAULT_VIDEO_SIZE, area, around);
        window.setContentSize(target.width, target.height);
        window.setPosition(target.x, target.y);
      }
      [initialWidth, initialHeight] = window.getContentSize();
      videoWindows.set(id, { payload, fit: size => { pendingSize = size; applyFit(); } });
    };
    void window.loadURL(DESKTOP_URL + "?window=video").catch(() => { if (!window.isDestroyed()) window.destroy(); });
    return { window, assign };
  }
  function hideVideo() {
    const window = video?.window;
    if (!window || window.isDestroyed()) return;
    videoWindows.delete(window.webContents.id);
    window.webContents.send("video:hidden");
    // 全屏时直接隐藏会在 macOS 留下一个黑色的全屏空间：先退出全屏再隐藏。
    const park = () => {
      if (video?.window === window && !window.isDestroyed() && !videoWindows.has(window.webContents.id)) idleRelease.park(window);
    };
    if (window.isFullScreen()) { window.once("leave-full-screen", park); window.setFullScreen(false); }
    else park();
  }
  function destroyVideo() {
    const window = video?.window;
    video = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
  function openVideoWindow(payload: VideoPayload, sourceWindow: BrowserWindow | null) {
    const current = video ?? (video = buildVideoWindow());
    const { window } = current;
    idleRelease.resume(window);
    current.assign(payload, sourceWindow);
    if (window.isMinimized()) window.restore();
    // 窗口加载途中也可能已经取过初始文件。主动通知已经订阅的页面，未订阅的页面启动时会取最新值。
    window.webContents.send("video:payload", payload);
    if (!paintedPreviews.has(window)) return;
    window.show();
    window.focus();
  }

  type PreviewFile = { key: string; etag?: string };
  const isPrivateKey = (key: string) => key.startsWith(".tgdrive/private/");
  /** 关闭播放私密视频的窗口：私密空间锁定、改密码、退出登录、睡眠锁定与主窗口关闭时。 */
  function closePrivateVideos() {
    const key = video && !video.window.isDestroyed() ? videoWindows.get(video.window.webContents.id)?.payload.file.key : undefined;
    if (typeof key === "string" && isPrivateKey(key)) hideVideo();
  }
  /** allowPrivate：图片窗口（v27）也接受私密空间里的图片；授权由窗口自己向服务器取，这里不传任何凭据。 */
  function isPreviewFile(value: unknown, allowPrivate = false): value is PreviewFile {
    if (!value || typeof value !== "object") return false;
    const { key, etag } = value as Partial<PreviewFile>;
    return typeof key === "string" && Boolean(key) && (!key.startsWith(".tgdrive/") || (allowPrivate && key.startsWith(".tgdrive/private/") && !key.includes("/../"))) &&
      !key.startsWith("/") && key.length <= 4096 && (etag === undefined || typeof etag === "string");
  }

  type ImagePayload = { file: PreviewFile; playlist: PreviewFile[]; anyFolder: boolean; canShare: boolean };
  type DocumentPayload = { file: PreviewFile; canShare: boolean; startEditing: boolean };
  /** 图片、文档各自独立建窗。关闭后短时复用，文件或授权变化仍由窗口原有逻辑处理。 */
  function createFilePreviewWindow<Payload>(kind: "image" | "document") {
    const url = DESKTOP_URL + `?window=${kind}`;
    /** handlesClose：页面（v33 起的文档窗口）会处理关闭请求——有未保存的编辑时先询问，确认后才隐藏。 */
    let current: { window: BrowserWindow; payload: Payload | null; handlesClose?: boolean } | null = null;
    let pendingClose: Promise<boolean> | null = null;
    let settleClose: ((value: boolean) => void) | null = null;
    let allowClose = false;
    let sequence = 0;
    let clearing: { id: number; timer: NodeJS.Timeout } | null = null;
    function stopClearing() {
      if (clearing) clearTimeout(clearing.timer);
      clearing = null;
    }
    function cleared(id: number) {
      if (!current || !clearing || clearing.id !== id) return;
      stopClearing();
      current.window.webContents.setBackgroundThrottling(true);
      // 清屏期间收到的多次打开请求只交付最新的一次。
      if (current.payload) open(current.payload);
    }
    function finishClose(closed: boolean) {
      settleClose?.(closed);
      settleClose = null;
      pendingClose = null;
    }
    function hide(window: BrowserWindow) {
      if (!current || current.window !== window) return;
      current.payload = null;
      if (kind === "document" && !win) { window.destroy(); return; }
      if (kind === "image") {
        if (clearing) return;
        // 隐藏窗口默认会暂停绘制。短暂允许它提交空画布，避免重开时合成器仍持有上一张图片。
        window.webContents.setBackgroundThrottling(false);
        const id = ++sequence;
        clearing = { id, timer: setTimeout(() => {
          if (current?.window !== window || clearing?.id !== id) return;
          // 旧版页面或渲染进程无响应时，不能用超时作为旧画面已清除的依据。
          const pending = current.payload;
          stopClearing();
          current = null;
          window.destroy();
          if (pending) create(pending);
        }, 1200) };
        window.webContents.send("image:hidden", id);
      } else window.webContents.send("document:hidden");
      // 全屏时直接隐藏会在 macOS 留下一个黑色的全屏空间：先退出全屏再隐藏。
      const park = () => {
        if (current?.window === window && !current.payload && !window.isDestroyed()) idleRelease.park(window);
      };
      if (window.isFullScreen()) { window.once("leave-full-screen", park); window.setFullScreen(false); }
      else park();
    }
    function create(payload: Payload) {
      const { workArea } = win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
      const width = Math.min(960, Math.floor(workArea.width * .9)), height = Math.min(600, Math.floor(workArea.height * .9));
      const window = new BrowserWindow({
        x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + Math.round((workArea.height - height) / 2),
        width, height, useContentSize: true, minWidth: Math.min(480, width), minHeight: Math.min(360, height),
        show: false, title: "Tessera", ...previewWindowAppearance(),
        webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      current = { window, payload };
      watchMaximized(window);
      onPreviewPainted(window, () => current?.window === window && !clearing && !!current.payload);
      window.webContents.on("render-process-gone", () => window.destroy());
      window.on("close", event => {
        if (allowClose || quitting || current?.window !== window) return;
        // 旧版界面不处理关闭请求：文档窗口照旧真正关闭（由 beforeunload 询问未保存的编辑），下次打开再新建。
        if (kind === "document" && !current.handlesClose) return;
        event.preventDefault();
        // 文档可能有未保存的编辑：交给页面询问，确认后页面再请主进程隐藏（kind:close）。
        if (current.handlesClose && current.payload) window.webContents.send(`${kind}:close-request`);
        else hide(window);
      });
      window.webContents.on("did-start-navigation", details => { if (details.isMainFrame && !details.isSameDocument && current?.window === window) current.handlesClose = false; });
      if (kind === "document") window.webContents.on("will-prevent-unload", event => {
        const discard = confirmedQuit || dialog.showMessageBoxSync(window, {
          type: "warning", message: "放弃未保存的修改？", detail: "此文档的修改还没有保存。离开后这些修改会丢失。",
          buttons: ["继续编辑", "放弃修改"], defaultId: 0, cancelId: 0,
        }) === 1;
        if (discard) event.preventDefault();
        else finishClose(false);
      });
      window.on("closed", () => {
        if (current?.window === window) { stopClearing(); current = null; }
        allowClose = false; finishClose(true);
      });
      guardNavigation(window);
      void window.loadURL(url).catch(() => { if (!window.isDestroyed()) window.destroy(); });
    }
    function open(payload: Payload) {
      if (!current) { create(payload); return; }
      const { window } = current;
      idleRelease.resume(window);
      const hidden = !window.isVisible();
      current.payload = payload;
      if (clearing) return;
      window.webContents.send(`${kind}:payload-changed`, payload);
      if (window.isMinimized()) window.restore();
      // 图片窗口已确认提交空画布，文档窗口仍沿用原来的显示时机。
      if (!paintedPreviews.has(window)) return;
      if (hidden && kind === "document") setTimeout(() => { if (current?.window === window && current.payload === payload && !window.isDestroyed()) { window.show(); window.focus(); } }, 50);
      else { window.show(); window.focus(); }
    }
    const owns = (event: IpcMainInvokeEvent) =>
      event.sender === current?.window.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === url && fromDesktop(event);
    return {
      open, owns, cleared,
      payload: (event: IpcMainInvokeEvent) => owns(event) && !clearing ? current?.payload ?? null : null,
      close: () => { if (current) hide(current.window); },
      handlesClose: (event: IpcMainInvokeEvent) => { if (current && owns(event)) current.handlesClose = true; },
      destroy: () => current?.window.destroy(),
      idle: () => current && !current.payload && !clearing && !pendingClose ? current.window : null,
      destroyIdle: () => { if (current && !current.payload) current.window.destroy(); },
      command: (id: string) => current?.window.webContents.send("shell:command", id),
      closeForQuit: (): Promise<boolean> => {
        if (!current) return Promise.resolve(true);
        if (!current.payload) { current.window.destroy(); return Promise.resolve(true); }
        if (pendingClose) return pendingClose;
        const result = pendingClose = new Promise<boolean>(resolve => { settleClose = resolve; });
        allowClose = true;
        current.window.close();
        return result;
      },
    };
  }
  const imageWindow = createFilePreviewWindow<ImagePayload>("image");
  // 文档窗口（v33）：关闭时有未保存的编辑先由页面询问，确认后隐藏；再打开另一个文档直接替换。
  const documentWindow = createFilePreviewWindow<DocumentPayload>("document");

  type MusicFile = PreviewFile & { media?: { title?: string; artist?: string } };
  type MusicPayload = { file: MusicFile; playlist: MusicFile[]; playlistLabel?: string; anyFolder: boolean };
  type MusicMode = "sequence" | "random" | "loop" | "single";
  type MusicPlayback = { file: MusicFile; playing: boolean; currentTime: number; duration: number; canNavigate: boolean;
    state: "loading" | "ready" | "buffering" | "failed"; mode?: MusicMode; lyric?: string; speed?: number; coverTint?: string;
    volume?: { level: number; muted: boolean } };
  const MUSIC_URL = DESKTOP_URL + "?window=music";
  let musicWindow: BrowserWindow | null = null;
  let musicPayload: MusicPayload | null = null;
  let musicPlayback: MusicPlayback | null = null;
  let musicInMiniMode = false;
  // 置顶小窗（§5.5）：播放器最小化后可以弹出成独立的置顶小窗口，同一个桌面页面加 ?window=mini，只显示小播放器。
  // 它只读取播放状态、发送控制，不持有播放；关闭小窗时播放回到工作区右下角的小播放器。
  const MINI_URL = DESKTOP_URL + "?window=mini";
  const MINI_SIZE = { width: 352, height: 108 };
  let miniWindow: BrowserWindow | null = null;
  let miniBounds: ReturnType<BrowserWindow["getBounds"]> | null = null;
  /** 仅在本次登录期间记住迷你播放器的位置。菜单栏复用原生托盘，不额外创建渲染进程。 */
  let miniPlacement: "workspace" | "floating" | "tray" = "workspace";
  function musicInTray() { return !!musicWindow && musicInMiniMode && miniPlacement === "tray"; }
  const sameMusicFile = (left: MusicFile, right: MusicFile) => left.key === right.key && left.etag === right.etag;
  function isMusicMode(value: unknown): value is MusicMode {
    return value === "sequence" || value === "random" || value === "loop" || value === "single";
  }
  const isVolumeLevel = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  // 只收起迷你卡片。文件助手仍可通过 music:state 按需查询当前曲目和进度。
  const musicState = () => musicWindow && {
    minimized: musicInMiniMode && !musicInTray(), floating: Boolean(miniWindow), playback: musicPlayback,
  };
  const publishMusic = () => {
    const state = musicState();
    win?.webContents.send("music:changed", state);
    miniWindow?.webContents.send("music:changed", state);
  };
  function closeMiniWindow() {
    const window = miniWindow;
    if (!window) return;
    miniWindow = null;
    if (!window.isDestroyed()) { miniBounds = window.getBounds(); window.destroy(); }
  }
  function floatMusicWindow() {
    if (!musicWindow) return;
    miniPlacement = "floating";
    if (!musicInMiniMode) { minimizeMusicWindow(); return; }
    if (miniWindow) { miniWindow.showInactive(); return; }
    const anchor = win && !win.isDestroyed() ? win.getBounds() : null;
    const workArea = anchor ? screen.getDisplayMatching(anchor).workArea : screen.getPrimaryDisplay().workArea;
    const saved = miniBounds && screen.getDisplayMatching(miniBounds).workArea;
    // 放在上次的位置；第一次放在屏幕右下角。位置所在的显示器已断开时也回到右下角。
    const bounds = saved && miniBounds!.x >= saved.x && miniBounds!.y >= saved.y &&
      miniBounds!.x + MINI_SIZE.width <= saved.x + saved.width && miniBounds!.y + MINI_SIZE.height <= saved.y + saved.height
      ? { x: miniBounds!.x, y: miniBounds!.y }
      : { x: workArea.x + workArea.width - MINI_SIZE.width - 20, y: workArea.y + workArea.height - MINI_SIZE.height - 20 };
    const window = new BrowserWindow({
      ...bounds, ...MINI_SIZE, useContentSize: true, show: false, frame: false, resizable: false, maximizable: false, minimizable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: true, title: "Tessera", backgroundColor: "#1B1D22",
      // macOS 用 NSPanel（type: "panel"）浮在全屏应用之上。
      ...(process.platform === "darwin" ? { roundedCorners: true, type: "panel" } : {}),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    // 浮在其他应用（含全屏应用）之上，切换桌面时跟着走。
    window.setAlwaysOnTop(true, "floating");
    // 不要用 visibleOnFullScreen，也不能让 Electron 转换进程类型：那会把整个应用变成 UIElement，程序坞图标消失且不会恢复。
    if (process.platform === "darwin") window.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
    miniWindow = window;
    window.once("ready-to-show", () => { if (miniWindow === window) window.showInactive(); });
    window.webContents.on("render-process-gone", () => window.destroy());
    window.on("moved", () => { if (miniWindow === window) miniBounds = window.getBounds(); });
    window.on("closed", () => {
      if (miniWindow !== window) return;
      miniWindow = null;
      publishMusic();
    });
    guardNavigation(window);
    void window.loadURL(MINI_URL);
    publishMusic();
  }
  function moveMusicToTray() {
    if (!musicWindow || !tray || tray.isDestroyed()) return;
    miniPlacement = "tray";
    if (!musicInMiniMode) { minimizeMusicWindow(); return; }
    closeMiniWindow();
    publishMusic();
    updateTray();
  }
  function dockMusicWindow() {
    if (!musicWindow || !musicInMiniMode) return;
    miniPlacement = "workspace";
    closeMiniWindow();
    showWindow();
    publishMusic();
    updateTray();
  }
  function showMusicWindow() {
    if (!musicWindow) return;
    const wasMini = musicInMiniMode;
    musicInMiniMode = false;
    closeMiniWindow();
    if (musicWindow.isMinimized()) musicWindow.restore();
    musicWindow.show();
    musicWindow.focus();
    if (wasMini) { publishMusic(); updateTray(); }
  }
  function minimizeMusicWindow() {
    const window = musicWindow;
    if (!window || musicInMiniMode) return;
    musicInMiniMode = true;
    const hide = () => {
      if (musicWindow !== window || !musicInMiniMode) return;
      // 原生黄钮已经触发系统最小化，先撤下 Dock 缩略图，再隐藏窗口。
      if (window.isMinimized()) {
        window.once("restore", () => { setImmediate(hide); });
        window.restore();
        return;
      }
      window.hide();
      if (miniPlacement === "floating") { floatMusicWindow(); return; }
      if (miniPlacement === "tray" && tray && !tray.isDestroyed()) updateTray();
      else { miniPlacement = "workspace"; showWindow(); }
      publishMusic();
    };
    if (window.isFullScreen()) {
      window.once("leave-full-screen", hide);
      window.setFullScreen(false);
    } else hide();
  }
  /**
   * 音乐窗口（v33）：musicWindow 是正在播放的窗口；没有播放时，加载好界面、确认过登录的窗口留作 musicSpare（隐藏）。
   * 关闭播放窗口时页面卸下播放器（music:hidden）、窗口隐藏，退回备用；再次打开直接换上新的音乐。
   */
  let musicSpare: BrowserWindow | null = null;
  function buildMusicWindow() {
    const workArea = win ? screen.getDisplayMatching(win.getBounds()).workArea : screen.getPrimaryDisplay().workArea;
    const width = Math.min(960, Math.floor(workArea.width * .9)), height = Math.min(600, Math.floor(workArea.height * .9));
    const window = new BrowserWindow({
      x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + Math.round((workArea.height - height) / 2),
      width, height, useContentSize: true, minWidth: Math.min(600, width), minHeight: Math.min(400, height),
      show: false, title: "Tessera", ...previewWindowAppearance(),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    });
    window.on("minimize", () => {
      setImmediate(() => {
        if (musicWindow === window && window.isMinimized()) minimizeMusicWindow();
      });
    });
    window.webContents.on("render-process-gone", () => window.destroy());
    window.on("close", event => {
      if (quitting || musicWindow !== window) return;
      event.preventDefault();
      endMusicSession(window);
    });
    window.on("closed", () => {
      if (musicSpare === window) musicSpare = null;
      if (musicWindow === window) clearMusicSession();
    });
    guardNavigation(window);
    onPreviewPainted(window, () => musicWindow === window && !musicInMiniMode);
    void window.loadURL(MUSIC_URL).catch(() => { if (!window.isDestroyed()) window.destroy(); });
    return window;
  }
  function clearMusicSession() {
    const needsRefresh = musicInTray() && (playbackOwner !== "music" || !nowPlaying());
    closeMiniWindow();
    musicWindow = null;
    musicPayload = null;
    musicPlayback = null;
    musicInMiniMode = false;
    updatePlayback("music", null);
    if (needsRefresh) updateTray();
    publishMusic();
  }
  /** 结束播放：页面卸下播放器，窗口隐藏后留作备用。 */
  function endMusicSession(window: BrowserWindow) {
    clearMusicSession();
    if (window.isDestroyed()) return;
    window.webContents.send("music:hidden");
    if (musicSpare || !config.server || switchingServer || !win) { window.destroy(); return; }
    musicSpare = window;
    const park = () => { if (!window.isDestroyed() && musicSpare === window) idleRelease.park(window); };
    if (window.isFullScreen()) { window.once("leave-full-screen", park); window.setFullScreen(false); } else park();
  }
  function destroyMusic() {
    const spare = musicSpare;
    musicSpare = null;
    if (spare && !spare.isDestroyed()) spare.destroy();
    musicWindow?.destroy();
    miniPlacement = "workspace";
  }
  function openMusicWindow(payload: MusicPayload) {
    if (musicWindow) {
      const previous = musicPayload, current = musicPlayback?.file ?? previous?.file;
      if (!current || !sameMusicFile(current, payload.file) || musicPlayback?.state === "failed" ||
          previous?.playlistLabel !== payload.playlistLabel || previous?.anyFolder !== payload.anyFolder ||
          previous?.playlist.length !== payload.playlist.length ||
          !payload.playlist.every((item, index) => sameMusicFile(item, previous.playlist[index]!))) {
        musicPayload = payload;
        musicWindow.webContents.send("music:payload-changed", payload);
      }
      showMusicWindow();
      return;
    }
    const spare = musicSpare && !musicSpare.isDestroyed() ? musicSpare : null;
    musicSpare = null;
    const window = spare ?? buildMusicWindow();
    idleRelease.resume(window);
    musicWindow = window;
    musicPayload = payload;
    window.webContents.send("music:payload-changed", payload);
    if (paintedPreviews.has(window)) showMusicWindow();
  }
  function reportMusic(value: unknown) {
    if (value === null) {
      musicPlayback = null;
      updatePlayback("music", null);
      publishMusic();
      return;
    }
    if (!value || typeof value !== "object" || !musicPayload) return;
    const raw = value as Partial<MusicPlayback>;
    if (!isPreviewFile(raw.file)) return;
    const current = raw.file;
    const original = [musicPayload.file, ...musicPayload.playlist].find(file => sameMusicFile(file, current));
    if (!original) return;
    const { duration, currentTime, state } = raw;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 ||
        typeof currentTime !== "number" || !Number.isFinite(currentTime) || currentTime < 0 ||
        !state || !["loading", "ready", "buffering", "failed"].includes(state)) return;
    // 文件身份来自启动窗口所用的清单。封面颜色只接收取样器输出的整数 RGB，随播放状态在内存中转发。
    const tint = typeof raw.coverTint === "string" ? /^rgb\((\d{1,3}) (\d{1,3}) (\d{1,3})\)$/.exec(raw.coverTint) : null;
    musicPlayback = {
      file: original, state, duration, currentTime: duration ? Math.min(currentTime, duration) : 0,
      playing: raw.playing === true, canNavigate: raw.canNavigate === true,
      mode: isMusicMode(raw.mode) ? raw.mode : undefined,
      volume: isVolumeLevel(raw.volume?.level) && typeof raw.volume?.muted === "boolean"
        ? { level: raw.volume.level, muted: raw.volume.muted } : undefined,
      lyric: typeof raw.lyric === "string" ? raw.lyric.slice(0, 500) : undefined,
      speed: typeof raw.speed === "number" && Number.isFinite(raw.speed) && raw.speed >= 0 ? raw.speed : undefined,
      coverTint: tint && tint[0] === raw.coverTint && tint.slice(1).every(channel => Number(channel) <= 255) ? tint[0] : undefined,
    };
    const name = original.key.split("/").at(-1)?.replace(/\.[^.]+$/, "") || original.key;
    const title = typeof original.media?.title === "string" ? original.media.title.trim() : "";
    updatePlayback("music", {
      title: (title || name).slice(0, 80), artist: typeof original.media?.artist === "string" ? original.media.artist.slice(0, 60) : "",
      playing: musicPlayback.playing, canNavigate: musicPlayback.canNavigate, failed: state === "failed",
      muted: musicPlayback.volume && (musicPlayback.volume.muted || musicPlayback.volume.level === 0),
    });
    // 菜单只依赖曲目与控制状态，无需把每次进度和歌词变化发回主窗口。
    if (musicInMiniMode && !musicInTray()) publishMusic();
  }

  // 设置窗口（§5.5、§6）：独立窗口，同一个桌面页面加 ?window=settings；只开一个。
  // 设置窗口关闭后短时复用，重开时取消回收。
  // 打开时页面收到 settings:shown 并重新读取当前分区。退出登录、更换服务器与主窗口关闭时销毁。
  let settingsWindow: BrowserWindow | null = null;
  /** 设置窗口的页面已画出第一帧（ready-to-show 只触发一次）。 */
  let settingsPainted = false;
  let settingsIdle = false;
  function destroySettings() {
    const window = settingsWindow;
    settingsWindow = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
  function openSettings(section?: string) {
    if (switchingServer) return;
    if (!config.server) { showWindow(); return; }
    if (settingsWindow) {
      idleRelease.resume(settingsWindow);
      settingsIdle = false;
      const contents = settingsWindow.webContents;
      if (section) contents.send("shell:command", `settings:${section}`);
      if (!settingsWindow.isVisible()) contents.send("shell:command", "settings:shown");
      if (settingsPainted) { settingsWindow.show(); settingsWindow.focus(); }
      return;
    }

    const mac = process.platform === "darwin", windows = process.platform === "win32";
    const window = settingsWindow = new BrowserWindow({
      width: 820, height: 600, minWidth: 680, minHeight: 460, show: false, title: "设置", fullscreenable: false,
      ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } } : {}),
      ...(windows ? { titleBarStyle: "hidden" as const, titleBarOverlay: overlay() } : {}),
      backgroundColor: windowBackground(),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    settingsPainted = false;
    settingsIdle = false;
    window.once("ready-to-show", () => {
      if (settingsWindow !== window) return;
      settingsPainted = true;
      if (!settingsIdle) window.show();
    });
    window.on("close", event => {
      if (quitting || settingsWindow !== window) return;
      event.preventDefault();
      settingsIdle = true;
      idleRelease.park(window);
      window.webContents.send("shell:command", "settings:hidden");
    });
    window.on("closed", () => { if (settingsWindow === window) settingsWindow = null; });
    window.webContents.on("render-process-gone", () => window.destroy());
    guardNavigation(window);
    void window.loadURL(DESKTOP_URL + "?window=settings" + (section ? `#${encodeURIComponent(section)}` : ""))
      .catch(() => { if (!window.isDestroyed()) window.destroy(); });
  }
  // 隐藏也可能表示正在播放、正在装载或已最小化。仅回收明确没有活动内容的备用窗口。
  function idleWindows() {
    const player = video?.window;
    return [imageWindow.idle(), documentWindow.idle(), musicSpare,
      player && !player.isDestroyed() && !videoWindows.has(player.webContents.id) ? player : null,
      settingsIdle ? settingsWindow : null,
    ].filter((window): window is BrowserWindow => !!window && !window.isDestroyed() && !window.isVisible() && !window.isMinimized());
  }

  /** 应用通用设置：外观、开机启动，并通知全部窗口应用最新设置。 */
  function applyGeneral() {
    nativeTheme.themeSource = config.general.appearance;
    if (process.platform === "darwin" || process.platform === "win32") {
      app.setLoginItemSettings({ openAtLogin: config.general.openAtLogin, args: ["--hidden"] });
    }
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("shell:settings", publicGeneral());
    }
    broadcastAccent();
  }
  function publicGeneral() {
    // 旧服务器仍可能提供带强调色选择的设置页。
    return { ...config.general, accent: "system", platform: process.platform, version: app.getVersion(), biometricSupported: process.platform === "darwin" && systemPreferences.canPromptTouchID() };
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
  function updateMenu(): MenuItemConstructorOptions[] {
    const available = updates?.state.available, install = installer?.state;
    if (!available) return [];
    const item: MenuItemConstructorOptions = install?.phase === "ready" ? { label: `重启并更新到 ${install.version}`, click: () => void installUpdate() }
      : install?.phase === "downloading" && install.version === available.version ? { label: `正在下载新版本 ${available.version}（${install.percent}%）`, enabled: false }
      : { label: `下载新版本 ${available.version}`, click: () => void shell.openExternal(available.url) };
    return [item, { type: "separator" }];
  }

  async function saveDiagnostics() {
    try { await exportDiagnostics(null); }
    catch (reason) {
      log.write("error", "诊断导出失败", errorSummary(reason));
      dialog.showErrorBox("导出诊断信息失败", "请检查保存位置是否可写，或选择其他文件夹。");
    }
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
      store: lastUsage, transfers: await transfers?.diagnosticSnapshot().catch(() => null) ?? null, log: await log.recent(),
    }, app.getPath("home"));
    await fs.promises.writeFile(chosen.filePath, report, { mode: 0o600 });
    shell.showItemInFolder(chosen.filePath);
    return true;
  }

  /** 重置应用：确认后退出登录，标记待重置并重新启动；数据在下次启动时删除（finishReset）。 */
  async function resetApp(parent: BrowserWindow | null) {
    const options = { type: "warning" as const, buttons: ["重置并重新启动", "取消"], defaultId: 1, cancelId: 1, message: "重置 Tessera？",
      detail: "重置会删除所有账号尚未上传的本机修改和加密草稿，请先上传或另存。还会退出登录，删除本机副本、传输记录、保存的 Touch ID 解锁和全部应用设置。云端文件和已下载到其他文件夹的文件不受影响。" };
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
      if (!fromDesktop(event) || event.sender !== settingsWindow?.webContents || event.senderFrame !== event.sender.mainFrame || !disk)
        throw new Error("请连接服务器并登录后查看应用空间");
      if (action === "cached") return disk.cached();
      if (action === "manage" && (value === "storage" || value === "downloads" || value === "opened" || value === "uploads")) {
        settingsWindow.close();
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
    ipcMain.handle("platform:list", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return logins?.list() ?? [];
    });
    ipcMain.handle("platform:save", (event, which: unknown, text: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (typeof text !== "string" || !text.trim() || text.length > 32768) throw new Error("请提供不超过 32 KB 的 Cookie 文本或 cookies.txt");
      logins?.save(site(which), text, "import");
      return logins?.list() ?? [];
    });
    ipcMain.handle("platform:clear", async (event, which: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      await logins?.clear(site(which));
      return logins?.list() ?? [];
    });
    ipcMain.handle("platform:login", async (event, which: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (site(which) !== "x") throw new Error("YouTube 请从抓取脚本交接或导入 cookies.txt");
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (await openPlatformLogin(parent)) logins?.markLogin("x");
      return logins?.list() ?? [];
    });
    ipcMain.handle("proxy:get", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      const { secret, ...proxy } = config.proxy as { secret?: string };
      return { ...proxy, hasPassword: Boolean(secret) };
    });
    ipcMain.handle("proxy:save", async (event, value: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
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
    ipcMain.handle("connect:open", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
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
          // 旧页面及连接先退出，避免它们在切换后访问新地址。
          switchingServer = true;
          connectionVersion++;
          grabberSupported = false;
          clearGrabberLink();
          grabber.clear();
          void logins?.clear();
          destroyMusic();
          imageWindow.destroy();
          documentWindow.destroy();
          destroyVideo();
          await win?.loadURL("about:blank");
          await Promise.all([ses, foreground, ...covers].map(pool => pool.closeAllConnections()));
          checkServerChange();
          biometric?.disable();
          shelf?.forgetRecords();
          await detachTransfers();
          await store?.logout();
          await cookiesJar?.clear();
        }
        const next = { ...config, server, proxy };
        saveConfig(next);
        if (changing) {
          destroySettings();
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
    ipcMain.handle("pending:list", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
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
    ipcMain.handle("shell:take-clipboard", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      const offer = clipOffer;
      clipOffer = null;
      return offer;
    });
    ipcMain.handle("shell:take-link", (event, supportsDownloadHandoff: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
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
    ipcMain.handle("shell:online", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return connectivity?.online ?? true;
    });
    ipcMain.handle("shell:reconnect", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      connectivity?.check();
    });
    ipcMain.handle("shell:accent", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return accent();
    });
    ipcMain.on("connect:initial-accent", event => {
      const url = event.senderFrame?.url;
      const localPage = event.senderFrame === event.sender.mainFrame && (url === CONNECT_URL || url === DIAGNOSE_URL);
      event.returnValue = localPage ? accent() : null;
    });
    ipcMain.handle("shell:open-on-server", (event, value: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) throw new Error("地址不正确");
      openOnServer(new URL(value, APP_ORIGIN));
    });
    // 系统通知（§6「通知」）：由桌面界面在窗口不在前台时请求；点击后显示窗口并执行 command（如 go:uploads）。
    ipcMain.handle("shell:notify", (event, value: { title?: unknown; body?: unknown; command?: unknown }) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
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
    ipcMain.handle("app:memory-details", event => {
      if (!fromWorkspace(event) || !win?.isVisible() || win.isMinimized() || !config.general.showResourceUsage) return null;
      return memoryDetails(app.getAppMetrics(), BrowserWindow.getAllWindows(), idleWindows());
    });
    ipcMain.handle("app:release-memory", event => {
      if (!fromWorkspace(event) || !win?.isVisible() || win.isMinimized() || quitting || !config.general.showResourceUsage)
        throw new Error("请回到主窗口后再释放内存");
      const idle = idleWindows();
      for (const window of idle) window.destroy();
      return idle.length;
    });
    ipcMain.on("diagnostics:covers", (event, data) => {
      if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame || !data) return;
      const { reading, waiting, painting } = data;
      if ([reading, waiting, painting].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000))
        coverSample = { at: Date.now(), reading, waiting, painting };
    });
    ipcMain.handle("app:performance", event => {
      if (!fromDesktop(event) || event.sender !== settingsWindow?.webContents || event.senderFrame !== event.sender.mainFrame)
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
    ipcMain.handle("app:settings", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return publicGeneral();
    });
    ipcMain.handle("app:update-settings", (event, value: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      config = { ...config, general: normalizeGeneral(value, config.general) };
      saveConfig(config);
      applyGeneral();
      return publicGeneral();
    });
    ipcMain.handle("app:open-settings", (event, section: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      openSettings(typeof section === "string" && /^[a-z]{1,20}$/.test(section) ? section : undefined);
    });
    ipcMain.handle("app:update-state", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return updateState();
    });
    ipcMain.handle("app:check-update", async event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (!updates) return null;
      await updates.check(true);
      return updateState();
    });
    ipcMain.handle("app:open-update", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      const url = updates?.state.available?.url;
      if (url) void shell.openExternal(url);
    });
    // 「重启并更新」；下载失败后点「重试」时重新下载。
    ipcMain.handle("app:install-update", async event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (installer?.state.phase === "ready") return installUpdate();
      const available = updates?.state.available;
      if (available) await prepareUpdate(available, false);
      return false;
    });
    ipcMain.handle("app:export-diagnostics", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return exportDiagnostics(BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle("app:reset", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return resetApp(BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle("app:main-command", (event, value: unknown) => {
      // 设置窗口可以打开附件所属的对话。主窗口恢复会话后再取目标。
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (typeof value !== "string") return;
      const conversation = /^open:conversation:(c_[A-Za-z0-9_-]{16})$/.exec(value)?.[1];
      if (conversation && event.sender === settingsWindow?.webContents) {
        readyLink = { kind: "conversation", id: conversation };
        showWindow();
        win?.webContents.send("shell:link-available");
      } else if (/^go:[a-zA-Z]+$/.test(value)) { showWindow(); command(value); }
    });
    ipcMain.handle("app:change-server", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      openConnection(BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle("video:open", (event, value: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      const raw = (value && typeof value === "object" ? value : {}) as { file?: unknown; playlist?: unknown };
      const file = raw.file as { key?: unknown; dimensions?: unknown } | undefined;
      // 私密空间的视频（v33）：授权由窗口自己向服务器取，这里不传任何凭据；列表只留与当前视频同一空间的文件。
      if (!file || typeof file !== "object" || !isPreviewFile(file, true)) throw new Error("这个文件不能在播放窗口中打开");
      const privateFile = isPrivateKey(file.key);
      const playlist = (Array.isArray(raw.playlist) ? raw.playlist.slice(0, 500) : [])
        .filter(item => isPreviewFile(item, true) && isPrivateKey(item.key) === privateFile);
      const payload = { file, playlist };
      if (JSON.stringify(payload).length > 4 * 1024 * 1024) throw new Error("播放列表太大");
      startPreview("video");
      openVideoWindow(payload, BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle("video:payload", event => fromDesktop(event) ? videoWindows.get(event.sender.id)?.payload ?? null : null);
    ipcMain.handle("video:fit", (event, value: unknown) => {
      const video = videoWindows.get(event.sender.id), frame = event.senderFrame;
      if (!video || !frame || frame !== event.sender.mainFrame || !fromDesktop(event) || new URL(frame.url).searchParams.get("window") !== "video") return;
      const size = videoDimensions(value);
      if (size) video.fit(size);
    });
    const fromWorkspace = (event: IpcMainInvokeEvent) =>
      event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame && fromDesktop(event);
    // 只允许当前独立查看器的主框架控制自己的原生窗口。
    const filePreviewSender = (event: IpcMainInvokeEvent) => {
      if (imageWindow.owns(event) || documentWindow.owns(event)) return BrowserWindow.fromWebContents(event.sender);
      if (video && event.sender === video.window.webContents && event.senderFrame === event.sender.mainFrame &&
        event.senderFrame?.url === DESKTOP_URL + "?window=video" && fromDesktop(event)) return video.window;
      return null;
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
    ipcMain.handle("image:open", (event, value: unknown) => {
      if (!fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = value && typeof value === "object" ? value as Partial<ImagePayload> : {};
      if (!isPreviewFile(raw.file, true) || raw.file.key.endsWith("/")) throw new Error("这个文件不能在图片窗口中打开");
      const privateFile = isPrivateKey(raw.file.key);
      const playlist = Array.isArray(raw.playlist) ? raw.playlist.slice(0, 500)
        .filter(item => isPreviewFile(item, true) && !item.key.endsWith("/") && isPrivateKey(item.key) === privateFile) : [];
      const payload = { file: raw.file, playlist, anyFolder: raw.anyFolder === true, canShare: raw.canShare === true };
      if (JSON.stringify(payload).length > 4 * 1024 * 1024) throw new Error("图片列表太大");
      startPreview("image");
      imageWindow.open(payload);
    });
    ipcMain.handle("image:payload", event => imageWindow.payload(event));
    ipcMain.handle("image:cleared", (event, id: number) => { if (imageWindow.owns(event)) imageWindow.cleared(id); });
    ipcMain.handle("video:close", event => { if (video && event.sender === video.window.webContents && fromDesktop(event)) hideVideo(); });
    ipcMain.handle("image:close", event => { if (fromWorkspace(event) || imageWindow.owns(event)) imageWindow.close(); });
    ipcMain.handle("document:open", (event, value: unknown) => {
      if (!fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = value && typeof value === "object" ? value as Partial<DocumentPayload> : {};
      if (!isPreviewFile(raw.file) || raw.file.key.endsWith("/")) throw new Error("这个文件不能在文档窗口中打开");
      const payload = { file: raw.file, canShare: raw.canShare === true, startEditing: raw.startEditing === true };
      if (JSON.stringify(payload).length > 4 * 1024 * 1024) throw new Error("文件信息太大");
      documentWindow.open(payload);
    });
    ipcMain.handle("document:payload", event => documentWindow.payload(event));
    ipcMain.handle("document:handles-close", event => documentWindow.handlesClose(event));
    ipcMain.handle("document:close", event => {
      if (fromWorkspace(event)) documentWindow.destroy();
      else if (documentWindow.owns(event)) documentWindow.close();
    });
    const fromMusic = (event: IpcMainInvokeEvent) =>
      event.sender === musicWindow?.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === MUSIC_URL && fromDesktop(event);
    ipcMain.handle("music:open", (event, value: unknown) => {
      if (!fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = value && typeof value === "object" ? value as Partial<MusicPayload> : {};
      if (!isPreviewFile(raw.file)) throw new Error("这个文件不能在音乐窗口中打开");
      const playlist = Array.isArray(raw.playlist) ? raw.playlist.slice(0, 500).filter(item => isPreviewFile(item)) : [];
      const payload = { file: raw.file, playlist, anyFolder: raw.anyFolder === true,
        playlistLabel: typeof raw.playlistLabel === "string" ? raw.playlistLabel.slice(0, 256) : undefined };
      if (JSON.stringify(payload).length > 4 * 1024 * 1024) throw new Error("播放列表太大");
      openMusicWindow(payload);
    });
    const fromMini = (event: IpcMainInvokeEvent) =>
      event.sender === miniWindow?.webContents && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === MINI_URL && fromDesktop(event);
    ipcMain.handle("music:payload", event => fromMusic(event) ? musicPayload : null);
    ipcMain.handle("music:state", event => fromWorkspace(event) || fromMini(event) ? musicState() : null);
    ipcMain.handle("music:show", event => { if (fromWorkspace(event) || fromMini(event)) showMusicWindow(); });
    ipcMain.handle("music:close", event => { if (fromWorkspace(event) || fromMusic(event) || fromMini(event)) musicWindow?.close(); });
    ipcMain.handle("music:float", event => { if (fromWorkspace(event) || fromMusic(event)) floatMusicWindow(); });
    ipcMain.handle("music:tray", event => {
      if ((fromWorkspace(event) || fromMini(event)) && musicInMiniMode) moveMusicToTray();
    });
    ipcMain.handle("music:dock", event => { if (fromMini(event)) dockMusicWindow(); });
    ipcMain.handle("music:minimize", event => { if (fromMusic(event)) minimizeMusicWindow(); });
    ipcMain.handle("music:toggle-maximize", event => {
      if (musicWindow && fromMusic(event)) toggleWindowMaximize(musicWindow);
    });
    ipcMain.handle("music:report", (event, value: unknown) => { if (fromMusic(event)) reportMusic(value); });
    ipcMain.handle("music:control", (event, value: unknown) => {
      if (!(fromWorkspace(event) || fromMini(event)) || !musicWindow || !value || typeof value !== "object") return;
      const { action, mode, time, level } = value as { action?: unknown; mode?: unknown; time?: unknown; level?: unknown };
      if (action === "mode" && isMusicMode(mode)) musicWindow.webContents.send("music:control", { action, mode });
      else if (action === "seek" && typeof time === "number" && Number.isFinite(time) && musicPlayback?.duration)
        musicWindow.webContents.send("music:control", { action, time: Math.max(0, Math.min(musicPlayback.duration, time)) });
      else if (action === "volume" && isVolumeLevel(level)) musicWindow.webContents.send("music:control", { action, level });
      else if (action === "toggle" || action === "next" || action === "previous" || action === "retry" || action === "toggleMute")
        musicWindow.webContents.send("music:control", { action });
    });
    ipcMain.handle("player:state", (event, value: unknown) => {
      if (!fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = (value && typeof value === "object" ? value : null) as { title?: unknown; artist?: unknown; playing?: unknown; canNavigate?: unknown } | null;
      updatePlayback("workspace", raw && typeof raw.title === "string" && raw.title ? {
        title: raw.title.slice(0, 80), artist: typeof raw.artist === "string" ? raw.artist.slice(0, 60) : "",
        playing: raw.playing === true, canNavigate: raw.canNavigate === true,
      } : null);
    });
    // 写剪贴板（§7.8）：助手在完全访问下复制文本时，窗口可能不在前台，页面的剪贴板接口会失败，改由主进程写入。只写不读。
    ipcMain.handle("shell:clipboard", (event, value: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (typeof value !== "string" || !value || value.length > 10000) throw new Error("复制的文本需要 1–10000 个字符");
      clipboard.writeText(value);
    });
    ipcMain.handle("shell:context-menu", (event, value: unknown, anchor: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || !Array.isArray(value)) return null;
      return new Promise<string | null>(resolve => {
        let chosen: string | null = null;
        const items: MenuItemConstructorOptions[] = value.slice(0, 60).map((item: Record<string, unknown>) => item?.separator ? { type: "separator" as const } : {
          label: String(item?.label ?? "").slice(0, 80), enabled: item?.enabled !== false,
          ...(typeof item?.checked === "boolean" ? { type: "checkbox" as const, checked: item.checked } : {}),
          click: () => { chosen = String(item?.id ?? ""); },
        });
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
    ipcMain.handle("private:biometric-status", async event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return biometric ? biometric.status() : { supported: false, enabled: false };
    });
    ipcMain.handle("private:biometric-offer", async (event, password: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      return typeof password === "string" && biometric ? biometric.offer(password) : false;
    });
    ipcMain.handle("private:biometric-enable", async (event, password: unknown) => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      if (!biometric) throw new Error("这台电脑不能使用 Touch ID");
      return biometric.enable(typeof password === "string" ? password : "");
    });
    ipcMain.handle("private:biometric-disable", event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
      biometric?.disable();
    });
    ipcMain.handle("private:biometric-unlock", async event => {
      if (!fromDesktop(event)) throw new Error("不允许的调用");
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

  function checkServerChange() {
    if (changingStoreLocation) throw new Error("正在更换本机存储位置，请完成后再更换服务器地址。");
    if (transfers?.preparingSubmission) throw new Error("正在准备上传或下载，请完成后再更换服务器地址。");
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
    if (playbackOwner === "music" && musicWindow && (id === "player:toggle" || id === "player:previous" || id === "player:next")) {
      musicWindow.webContents.send("music:control", { action: id.slice("player:".length) });
      return;
    }
    const contents = win?.webContents;
    if (contents && isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:command", id);
  }

  function buildMenu() {
    const isMac = process.platform === "darwin";
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(isMac ? [{ label: app.name, submenu: [
        { role: "about" as const }, { type: "separator" as const },
        { label: "设置", accelerator: "CmdOrCtrl+,", click: () => openSettings() }, { type: "separator" as const },
        { role: "services" as const }, { type: "separator" as const },
        { role: "hide" as const }, { role: "hideOthers" as const }, { role: "unhide" as const }, { type: "separator" as const }, { role: "quit" as const },
      ] }] : []),
      { label: "文件", submenu: [
        { label: "关闭窗口", accelerator: "CmdOrCtrl+W", click: (_item, focused) => {
          if (focused instanceof BrowserWindow) focused.close();
        } },
        { type: "separator" },
        { label: "服务器连接", click: () => openConnection(win) },
        ...(isMac ? [] : [{ label: "设置", accelerator: "Ctrl+,", click: () => openSettings() }]),
        ...(isMac ? [] : [{ type: "separator" as const }, { role: "quit" as const }]),
      ] },
      { role: "editMenu" },
      { label: "显示", submenu: [
        { label: "列表", accelerator: "CmdOrCtrl+1", click: () => command("view:list") },
        { label: "网格", accelerator: "CmdOrCtrl+2", click: () => command("view:grid") },
        { type: "separator" },
        { label: "刷新", accelerator: "CmdOrCtrl+R", click: () => command("view:refresh") },
        { type: "separator" },
        { label: "文件助手", accelerator: "CmdOrCtrl+J", click: () => command("toggle:assistant") },
        { type: "separator" },
        // ⌘R 用来刷新当前列表；重新载入整个界面改用 ⇧⌘R。
        { role: "reload", label: "重新载入界面", accelerator: "Shift+CmdOrCtrl+R" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "togglefullscreen" },
      ] },
      { label: "前往", submenu: [
        { label: "上一级", click: () => command("go:up") },
        { type: "separator" },
        { label: "全部文件", accelerator: "CmdOrCtrl+Shift+F", click: () => command("go:files") },
        { label: "最近", accelerator: "CmdOrCtrl+Shift+R", click: () => command("go:recent") },
        { label: "回收站", click: () => command("go:trash") },
        { label: "私密空间", accelerator: "CmdOrCtrl+Shift+L", click: () => command("go:private") },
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
        { label: "帮助与关于", click: () => openSettings("advanced") },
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
