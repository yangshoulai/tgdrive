// Tessera 桌面端主进程（M0 外壳）。设计见 docs/desktop-client-design.md。
import { app, BrowserWindow, dialog, safeStorage, powerMonitor, ipcMain, Menu, net, nativeTheme, protocol, session, shell, systemPreferences, type IpcMainInvokeEvent, type Session } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyProxy, loadConfig, normalizeImageHost, saveConfig, type AppConfig, type NotifyKind } from "./config.js";
import { Accounts } from "./accounts.js";
import { CookieJar, seal, unseal } from "./cookies.js";
import { Connectivity, OfflineShelf, unreachable } from "./offline.js";
import { PendingQueue } from "./pending.js";
import { SCHEME } from "./links.js";
import { PlatformLogins } from "./fetcher/logins.js";
import { clearPlatformSession, exportPlatformCookies, platformSession, usePlatformSlot } from "./platform-login.js";
import { APP_ORIGIN, createUpstream, dropServiceWorkers, installGateway, netFetch, plainFetch, setProxyLogin, startWarm } from "./gateway.js";
import { WarmRequests } from "./warm.js";
import { BiometricUnlock } from "./biometric.js";
import { BiometricLogin } from "./biometric-login.js";
import { createVerifier } from "./verifier.js";
import { DiskSpace } from "./disk-space.js";
import { IndexController } from "./indexing/controller.js";
import { McpServer } from "./mcp/server.js";
import { fileSource, knowledgeSource } from "./mcp/sources.js";
import { MEANING, ModelFiles, OCR, RERANK, SPEECH } from "./indexing/models.js";
import type { Models } from "./indexing/runtime.js";
import { clean, type IndexLog } from "./indexing/log.js";
import { indexChange } from "./indexing/changes.js";
import { SyncClient } from "./sync/client.js";
import { SyncedFiles } from "./synced-files.js";
import { VideoReads, videoRead } from "./indexing/video-reads.js";
import { registerSyncIpc } from "./sync/ipc.js";
import { LocalStore } from "./store.js";
import { checkFile, directoryUnder } from "./local-paths.js";
import { Transfers } from "./transfers.js";
import { ImageHost } from "./image-host.js";
import { YtDlp } from "./fetcher/ytdlp.js";
import { deviceId, editProtection, fileVault } from "./vault.js";
import { recoverOpenFiles } from "./open-storage.js";
import { MainLog, errorSummary } from "./diagnostics.js";
import { recordRead, resetPerformance, startPreview } from "./performance.js";
import { monitorRuntime } from "./runtime-diagnostics.js";
import { LOOPBACK, UpdateChecker } from "./update.js";
import { UpdateInstaller, githubFeed } from "./installer.js";
import { createVideo } from "./windows/video.js";
import { guardedHandle } from "./ipc.js";
import { createSettings } from "./windows/settings.js";
import { createMusic } from "./windows/music.js";
import { ConfirmWindow } from "./windows/confirm.js";
import { createFilePreviewWindow, registerFilePreviewIpc, type DocumentPayload, type FilePreviewContext, type ImagePayload } from "./windows/file-preview.js";
import { wipeAppData } from "./reset.js";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { CONNECT_URL, CONNECTION_EDITOR_HEIGHT, CONNECTION_EDITOR_MANUAL_HEIGHT, CONNECTION_SHEET_TITLEBAR, DESKTOP_URL, DIAGNOSE_URL, LOCAL_DIR_URL, ffmpegPath, helloPath, here, proxyUrl } from "./main/paths.js";
import { createFolderSync } from "./main/folder-sync.js";
import { createDeepLinks } from "./main/deep-links.js";
import { createStatusItem } from "./main/tray.js";
import { createNetwork } from "./main/network.js";
import { createUpdates } from "./main/updates.js";
import { createSupport } from "./main/support.js";
import { createAccountSwitch } from "./main/account-switch.js";
import { createWindowStyle } from "./main/window-style.js";
import { createAppMenu } from "./main/app-menu.js";
import { registerStorageIpc } from "./main/ipc-storage.js";
import { registerConnectionIpc } from "./main/ipc-connection.js";
import { registerShellIpc } from "./main/ipc-shell.js";
import { registerAppIpc } from "./main/ipc-app.js";
import { registerIndexIpc } from "./main/ipc-index.js";
import { registerPrivateIpc } from "./main/ipc-private.js";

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

  /** 检查、下载与安装新版本；检查器和安装器在应用就绪后写入。 */
  const updating = createUpdates({
    get log() { return log; },
    get transfers() { return transfers; },
    get cleanup() { return cleanup; },
    get quitting() { return quitting; }, set quitting(value) { quitting = value; },
    get confirmedQuit() { return confirmedQuit; }, set confirmedQuit(value) { confirmedQuit = value; },
    get documentWindow() { return documentWindow; },
    get settings() { return settings; },
  });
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
  let biometricLogin: BiometricLogin | null = null;
  const verifier = createVerifier({
    platform: process.platform,
    touchId: { can: () => systemPreferences.canPromptTouchID(), prompt: reason => systemPreferences.promptTouchID(reason) },
    helper: helloPath,
    window: () => {
      const target = BrowserWindow.getFocusedWindow() ?? win, handle = target && !target.isDestroyed() ? target.getNativeWindowHandle() : null;
      return handle ? String(handle.length >= 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()) : "0";
    },
    log: result => log.write("info", "Windows Hello", { result }),
  });
  let cookiesJar: CookieJar | null = null;
  let accounts: Accounts | null = null;
  /** 平台登录与 Touch ID 当前用的账号后缀。 */ let accountSlot = "";
  let transfers: Transfers | null = null;
  let indexController: IndexController | null = null;
  let mcp: McpServer | null = null;
  /** 当前登录账号的智能索引工厂。设置里关闭智能索引时不调用它：没有工作线程、子进程和定时任务。 */
  let createIndex: (() => IndexController) | null = null;
  /** 预览直接读取同步文件夹里的原件；登录后按账号建立。 */
  let syncedFiles: SyncedFiles | null = null;
  const videoReads = new VideoReads();
  let models: Required<Models>;

  /** 文件夹同步在主进程一侧的开关、托盘状态、传输限额与受保护的目录。 */
  const folderSync = createFolderSync({
    get config() { return config; },
    get win() { return win; },
    get store() { return store; },
    showWindow,
    get transferActivity() { return statusItem.transferActivity; },
    get updateTray() { return statusItem.updateTray; },
    notifyAllowed,
    get command() { return appMenu.command; },
    filesSynced: () => {
      indexController?.localChanged();
      win?.webContents.send("store:changed", "entries"); // 列表里的本机状态随之更新
    },
  });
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
    void mcp?.close(); mcp = null;
    indexController?.close(); indexController = null; createIndex = null;
    folderSync.createSync = null; void folderSync.stopSync();
    resetPerformance();
    coverSample = undefined;
    store?.revokeActions();
    disk?.stop();
    disk = null;
    const old = transfers;
    transfers = null;
    statusItem.updateTransferActivity(null);
    imageHost?.close();
    imageHost = null;
    settings.window()?.webContents.send("shell:settings", publicGeneral());
    win?.webContents.send("shell:settings", publicGeneral());
    statusItem.updateTray();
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

  /** 外部带来的内容：tessera:// 链接、抓取脚本的下载请求与剪贴板里的网址，等界面就绪后交给它。 */
  const deepLinks = createDeepLinks({
    get log() { return log; },
    get config() { return config; },
    get win() { return win; },
    get activeServer() { return activeServer; },
    showWindow,
    isDesktopPath,
  });

  function showWindow() {
    if (!win) { win = createWindow(); return; }
    if (win.webContents.isCrashed()) win.webContents.reload();
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
  }

  /** 菜单栏／系统托盘：正在播放、传输概况与快捷操作。 */
  const statusItem = createStatusItem({
    get log() { return log; },
    get config() { return config; },
    get win() { return win; },
    get syncClient() { return folderSync.syncClient; },
    get syncViews() { return folderSync.syncViews; },
    get syncTrayMenu() { return folderSync.syncTrayMenu; },
    get syncLimits() { return folderSync.syncLimits; },
    get imageHost() { return imageHost; },
    showWindow,
    get quitting() { return quitting; }, set quitting(value) { quitting = value; },
    get videoWindow() { return videoWindow; },
    get music() { return music; },
    get settings() { return settings; },
    get command() { return appMenu.command; },
  });
  // 关闭窗口时缩到菜单栏（托盘），传输与助手的运行不中断；从菜单栏、程序坞或再次启动应用时恢复（§6「关闭窗口时」）。
  // 真正退出：应用菜单「退出」、⌘Q、菜单栏的「退出 Tessera」。
  let quitting = false;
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
    const count = folderSync.syncViews.reduce((sum, view) => sum + view.pending, 0);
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
  app.on("will-quit", () => { deepLinks.clearGrabberLink(); deepLinks.grabber.close(); void detachTransfers(); });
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
  app.on("window-all-closed", () => { if (process.platform !== "darwin" && (!statusItem.tray || !config.general.closeToTray)) app.quit(); });
  app.on("activate", () => showWindow());

  /** 出站网络：应用代理、代理登录、磁力下载的线路与连接探测。 */
  const network = createNetwork({
    get config() { return config; },
    get ses() { return ses; },
    get foreground() { return foreground; },
    get covers() { return covers; },
    get coverReads() { return coverReads; },
    get transfers() { return transfers; },
  });

  app.whenReady().then(async () => {
    // 在首次建立会话之前恢复所有已知账号。异常退出后即使不再登录原账号，也能清理旧明文。
    // 与下面各项同时进行，创建窗口之后、加载页面之前等它们全部完成。
    const recovering = recoverOpenFiles(app.getPath("userData"), editProtection).catch(() => 1);
    // 分区编号在本地生成、与服务器地址无关；第二版的多服务器在此基础上扩展。
    ses = session.fromPartition("persist:default");
    // 大文件传输可能占满同源 HTTP/1.1 连接。前台读取不使用独立的登录态或持久缓存。
    foreground = session.fromPartition("tessera-foreground", { cache: false });
    // 两组临时连接供目录和画廊封面使用，HTTP/1.1 下也能并行读取，不占原图和传输的连接。
    covers = [0, 1].map(i => session.fromPartition(`tessera-covers-${i}`, { cache: false }));
    // 补封面读视频时浏览器会连续发 Range 请求，服务器还可能让后台读取排队，单独一组连接免得挤掉其他请求。
    coverReads = session.fromPartition("tessera-cover-reads", { cache: false });
    const [cookies, savedAccounts] = await Promise.all([
      CookieJar.open(path.join(app.getPath("userData"), "profiles", "default", "cookies.bin")),
      Accounts.load({ file: path.join(app.getPath("userData"), "profiles", "default", "accounts.bin"), seal, open: unseal, log: error => log.write("warn", "保存账号列表失败", errorSummary(error)) }),
    ]);
    cookiesJar = cookies; accounts = savedAccounts;
    accountSlot = accounts.slot;
    usePlatformSlot(accountSlot);
    setProxyLogin(network.activeProxyCredentials);
    const networkReady = network.applyProductionProxy(config.proxy);
    const cleaned = dropServiceWorkers(ses);
    // 启动预取（warm.ts）：换了服务器或账号后不再使用。
    const warm = new WarmRequests(() => JSON.stringify([config.server, currentConnection(), cookies.header("/api/")]));
    // 本机文件引擎（§7.3）：读取文件经网关交给它。更换存储位置时会换一个引擎实例，网关经 store 间接调用。
    const profile = path.join(app.getPath("userData"), "profiles", "default");
    const modelFiles = (set?: typeof OCR) => new ModelFiles(app.getPath("userData"), (url,signal,headers) => netFetch(ses,url,{signal,headers,category:"model"}), set);
    models = { clip: modelFiles(), meaning: modelFiles(MEANING), ocr: modelFiles(OCR), speech: modelFiles(SPEECH), rerank: modelFiles(RERANK) };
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
      vault: fileVault(path.join(profile, "store-key.bin")), upstream: createUpstream(ses, cookies, activeServer, currentConnection, foreground, "engine", warm),
      original: async file => await syncedFiles?.copy(file) ?? null,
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
    const storeReady = store.start(false); // 联网身份由登录或恢复会话时的 bindTransfers 确认。
    storeReady.catch(() => undefined); // 失败在下面统一等待时处理
    app.on("will-quit", () => { void store?.close(); });
    // 用 Touch ID／Windows Hello 解锁私密空间与登录（§4.6）：密码用 safeStorage 加密保存，由主进程提交。
    const quick = verifier.label, vault = process.platform === "darwin" ? "这台电脑的钥匙串里" : "这台电脑上，由 Windows 按当前用户保护";
    const ask = async (message: string, detail: string) => {
      const options = { type: "question" as const, buttons: [`使用 ${quick}`, "暂不"], defaultId: 0, cancelId: 1, message, detail };
      return (win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)).response === 0;
    };
    const available = async () => safeStorage.isEncryptionAvailable() && await verifier.available();
    void available().catch(() => undefined); // Windows 要问一次系统，提前问好，打开登录页和设置时不用等
    const secrets = { encrypt: async (text: string) => safeStorage.encryptString(text), decrypt: async (data: Buffer) => safeStorage.decryptString(data) };
    biometric = new BiometricUnlock({
      file: () => path.join(profile, accountSwitch.slotted("private-unlock")), upstream: createUpstream(ses, cookies, activeServer, currentConnection), server: activeServer,
      label: quick, supported: available, prompt: verifier.verify, ...secrets,
      confirm: () => ask(`以后用 ${quick} 解锁私密空间？`, `登录密码会加密保存在${vault}。可以随时在设置中关闭；退出登录或修改密码时自动删除。`),
    });
    biometricLogin = new BiometricLogin({
      file: path.join(profile, "quick-login.json"), verifier: { label: quick, available, verify: verifier.verify },
      upstream: createUpstream(ses, cookies, activeServer, currentConnection), server: activeServer, ...secrets,
      // 经网关提交，与页面登录走同一条路：保存 Cookie、绑定传输与同步、取得本机副本的密钥。
      submit: body => ses.fetch(APP_ORIGIN + "/api/auth/v1/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      confirm: username => ask(`以后用 ${quick} 登录？`, `${username} 的登录密码会加密保存在${vault}。退出登录后仍可用 ${quick} 登录；可以随时在「设置 → 账号」中关闭，或在登录页移除。`),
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
        if (online) { void pending?.flush(); folderSync.syncClient?.wake(); }
      },
    });
    powerMonitor.on("resume", () => connectivity?.check());
    app.on("browser-window-focus", (_event, window) => {
      connectivity?.check();
      // 剪贴板离线下载（§4.7 [2]）：只在本机读剪贴板，是新的网址才提示；用户不点就不发送任何内容。
      if (window === win && config.general.clipboardOffer) void deepLinks.clipboardUrl().then(url => {
        if (url && !deepLinks.clipboardSeen(url)) { deepLinks.rememberClipboard(url); deepLinks.offerClipboard(url, false); }
      });
    });
    app.on("will-quit", () => { shelf?.flush(); connectivity?.close(); });
    // 不经过网关的写请求（待同步队列、上传队列）同样要通知智能索引。
    const indexed = <T extends (route: string, init?: { method?: string; body?: never }) => Promise<Response>>(send: T): T => (async (route: string, init?: { method?: string; body?: unknown }) => {
      const response = await send(route, init as never);
      const change = response.ok ? indexChange(init?.method ?? "GET", route.split("?")[0], typeof init?.body === "string" ? init.body : null) : undefined;
      if (change) { indexController?.changed(change); folderSync.syncClient?.wake(true); }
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
    installGateway(ses, { localUiRoot, onRead: recordRead, onContent: (request, url, response) => videoReads.note(videoRead(request, url, response)), foreground, covers, coverReads, server: activeServer, connectionVersion: currentConnection, cookies, engine: store, shelf, warm, connectivity, pending,
      synced: async (request, url) => await syncedFiles?.handle(request, url) ?? null,
      onChange: change => { indexController?.changed(change); folderSync.syncClient?.wake(true); },
      onAuthenticated: bindTransfers,
      onAccountChange: async event => {
        if (event === "expired") {
          void accounts?.expired().catch(() => undefined);
          return detachTransfers();
        }
        biometric?.disable();
        if (event === "password") biometricLogin?.changed(accounts?.active);
        if (event === "logout") {
          const secured = detachTransfers();
          lastUsage = null;
          void logins?.clear();
          if (accounts?.active != null) void accounts.remove(accounts.active).catch(() => undefined);
          settings.destroy();
          deepLinks.grabberSupported = false;
          deepLinks.clearGrabberLink();
          deepLinks.grabber.clear();
          statusItem.updatePlayback("workspace", null);
          music.destroy();
          imageWindow.destroy();
          documentWindow.destroy();
          videoWindow.destroy();
          await secured;
        }
      },
      onPrivateRevoked: () => {
        transfers?.lockPrivate();
        appMenu.command("private:revoked");
        settings.send("private:revoked");
        imageWindow.command("private:revoked");
        videoWindow.closePrivate();
      },
    });
    const warming = networkReady.then(() => startWarm(warm, foreground, cookies, activeServer, currentConnection, deviceId(path.join(profile, "device")), shelf));
    const openLogins = () => new PlatformLogins({
      file: path.join(profile, accountSwitch.slotted("platform-logins")),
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
      await applyProxy(platformSession(), network.activeProxy ?? config.proxy);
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
        if ("username" in account) biometricLogin?.renamed(bucket, account.username);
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
          config: () => config.transfer, save: next => { config = { ...config, transfer: next }; saveConfig(config); folderSync.syncClient?.limits(folderSync.syncLimits()); },
          connections: () => config.store.connections, store: () => current() ? store : null,
          protectedPaths: () => folderSync.syncProtected(), home: app.getPath("home"),
          chooseFolder: async event => {
            const parent = BrowserWindow.fromWebContents(event.sender) ?? win!;
            const result = await dialog.showOpenDialog(parent, { title: "选择文件助手可以查看的文件夹", buttonLabel: "允许查看", properties: ["openDirectory"] });
            return result.canceled ? null : result.filePaths[0] ?? null;
          },
          window: () => win, showWindow, fromDesktop, notifyAllowed, ffmpeg: ffmpegPath, original: async file => current() ? await syncedFiles?.copy(file) ?? null : null,
          log: (level, detail) => log.write(level, detail),
          // 平台视频（§7.9）：yt-dlp 第一次使用时下载到应用数据的 tools/；JavaScript 运行时用应用自身（ELECTRON_RUN_AS_NODE）。
          ytdlp: new YtDlp({ dir: path.join(app.getPath("userData"), "tools"), fetcher: (url, signal) => netFetch(ses, url, { signal }),
            node: process.execPath, ffmpeg: ffmpegPath, connections: () => config.store.connections,
            proxy: url => ses.resolveProxy(url).then(value => proxyUrl(value, network.activeProxyCredentials())) }),
          torrentRoute: () => {
            if (!current()) throw new Error("网络设置正在切换，请稍后重试");
            return network.magnetRoute();
          },
          magnetStatus: network.magnetStatus,
          logins, activity: statusItem.updateTransferActivity,
        });
        transfers.register();
        const bound = transfers;
        const indexStore = store;
        createIndex = () => new IndexController({ folder:accountDir, csrf, bucket, namespace:identity.namespace, store:indexStore,
          upstream:createUpstream(ses, cookies, activeServer, currentConnection, undefined, "index"), models,
          synced: async files => await folderSync.syncClient?.locate(files) ?? [],
          online:()=>connectivity?.online === true,
          // 看本机已有的视频不影响索引，只有要联网读取时才让路。
          playing:()=>statusItem.watching() && videoReads.networked(async file => !!(await syncedFiles?.locate([file]))?.[0] ||
            !!(await indexStore.indexProbe(identity.namespace,[{...file,kind:"video"}]))[0]),
          current:()=>current() && transfers===bound && !quitting && !screenLocked && !asleep,
          confirm:(question,signal)=>confirmWindow.ask(question,signal), ffmpeg:ffmpegPath, reset:resetIndex, updated:indexUpdated, log:indexLog });
        indexController = config.general.smartIndex ? createIndex() : null;
        // 供这台电脑上其他 AI 应用使用的只读服务（docs/mcp-design.md §4），默认关闭。
        const needIndex = () => { if (!indexController || !current()) throw new Error("知识库暂时不可用，请确认已登录且电脑没有锁定"); return indexController; };
        const service: McpServer = mcp = new McpServer({ dir: accountDir, bridge: fileURLToPath(new URL("mcp/bridge.cjs", import.meta.url)), bridgeDir: app.getPath("userData"),
          command: process.execPath, version: app.getVersion(), log: (level, text) => log.write(level, text),
          files: fileSource(async (route, init) => { if (!current()) throw new Error("账号已切换"); return upstream(route, init); }, csrf),
          knowledge: knowledgeSource({ available: async () => indexController && current() ? indexController.externalBases() : 0,
            run: async value => await needIndex().request({ op: "external", value: { ...value, external: service.client } }) as Record<string, unknown> }) });
        void service.start();
        const syncUpstream = createUpstream(ses, cookies, activeServer, currentConnection, undefined, "transfers");
        // 事件流一直占着一个连接，不能挤占上传、下载和预览的连接数。
        const syncEvents = createUpstream(coverReads, cookies, activeServer, currentConnection, undefined, "transfers");
        folderSync.createSync = () => new SyncClient({ dir: path.join(accountDir, "sync"), accounts: { root: path.join(profile, "accounts"), names: accounts?.owners() ?? {} }, protectedPaths: folderSync.syncProtected(), home: app.getPath("home"), limits: folderSync.syncLimits(),
          upstream: async (route, init) => {
            if (!current()) throw new Error("账号已切换");
            const response = await (route.endsWith("/sync/events") ? syncEvents : syncUpstream)(route, init);
            if (!current()) { await response.body?.cancel(); throw new Error("账号已切换"); }
            // 同步写到云端的内容同样通知智能索引。
            const change = response.ok ? indexChange(init?.method ?? "GET", route.split("?")[0], typeof init?.body === "string" ? init.body : null) : undefined;
            if (change) indexController?.changed(change);
            return response;
          },
          localCopy: async etag => current() ? indexStore.localCopy(etag) : null,
          trash: file => shell.trashItem(file), changed: folderSync.updateSync,
          log: (level, event, detail) => log.write(level, "文件夹同步", event, ...(detail ? [clean(detail)] : [])) });
        syncedFiles = new SyncedFiles({ bucket, client: () => current() ? folderSync.syncClient : null, folders: () => folderSync.syncViews,
          upstream: createUpstream(foreground, cookies, activeServer, currentConnection, undefined, "engine") });
        void folderSync.applySync();
        host = imageHost = new ImageHost({ root: accountDir, uploads: bound.uploads, upstream,
          origin: account.public_base_url || server!, current: () => current() && transfers === bound && !switchingServer && !quitting,
          changed: statusItem.updateTray, suspended: screenLocked || asleep });
        statusItem.updateTray();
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
          updating: () => updating.installer?.state.phase === "downloading" || updating.installer?.state.phase === "ready",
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
      appMenu.command("private:lock");
    };
    powerMonitor.on("lock-screen", () => { screenLocked = true; indexController?.suspend(); imageHost?.monitor(true); });
    powerMonitor.on("unlock-screen", () => { screenLocked = false; if (!asleep) indexController?.wake(); imageHost?.monitor(asleep); });
    powerMonitor.on("suspend", () => { asleep = true; indexController?.suspend(); imageHost?.monitor(true); });
    powerMonitor.on("resume", () => { asleep = false; folderSync.syncClient?.wake(); if (!screenLocked) indexController?.wake(); imageHost?.monitor(screenLocked); });
    powerMonitor.on("lock-screen", lockPrivate);
    powerMonitor.on("suspend", lockPrivate);
    ses.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    applyGeneral();
    registerIpc();
    appMenu.buildMenu();
    // 创建原生窗口会占住主进程几十毫秒，正好与上面的准备工作重叠；都完成后再加载页面。
    const main = win = createWindow(false);
    const [left] = await Promise.all([recovering, storeReady, cleaned, warming]);
    if (left) warnOpenFiles();
    if (config.server) void pending.flush();
    if (!main.isDestroyed()) loadWorkspace(main);
    statusItem.createTray();
    if (previewSection) settings.open(previewSection);
    // 安装版在系统里登记 tessera:// 的处理程序（macOS 另由 Info.plist 声明，见 package.json 的 build.protocols）。
    if (app.isPackaged && !app.isDefaultProtocolClient(SCHEME)) app.setAsDefaultProtocolClient(SCHEME);
    if (deepLinks.earlyLink) { const link = deepLinks.earlyLink; deepLinks.earlyLink = null; void deepLinks.deliverLink(link); }
    // 检查新版本（update.ts）与下载安装（installer.ts）。TESSERA_UPDATE_TEST=<本机地址> 时两者都改读本机服务器，只供验证。
    const repository = typeof manifest.tessera?.releases === "string" && /^[\w.-]+\/[\w.-]+$/.test(manifest.tessera.releases) ? manifest.tessera.releases : null;
    const testFeed = process.env.TESSERA_UPDATE_TEST && LOOPBACK.test(process.env.TESSERA_UPDATE_TEST.replace(/\/?$/, "/")) ? process.env.TESSERA_UPDATE_TEST.replace(/\/?$/, "/") : null;
    const broadcastUpdate = () => { for (const window of BrowserWindow.getAllWindows()) window.webContents.send("shell:update", updating.updateState()); statusItem.updateTray(); };
    updating.updates = new UpdateChecker({
      repository: testFeed ? "test/test" : repository, listUrl: testFeed ? testFeed + "releases.json" : undefined,
      current: app.getVersion(), channel: () => config.general.updates,
      fetch: url => plainFetch(ses, url, { headers: { accept: url.endsWith(".atom") ? "application/atom+xml" : "application/vnd.github+json", "user-agent": "Tessera-Desktop" }, signal: AbortSignal.timeout(15000) }),
      changed: broadcastUpdate,
      found: release => void updating.prepareUpdate(release, true),
    });
    updating.installer = new UpdateInstaller({
      unsupported: updating.updateUnsupported,
      updater: () => {
        // 真正下载安装时才加载，启动时用不到。
        const updater = (createRequire(import.meta.url)("electron-updater") as typeof import("electron-updater")).autoUpdater;
        // 下载更新遇到代理认证时用保存的代理账号（每次下载只试一次，账号不对时按失败处理）。
        if (!network.updaterLogin) {
          network.updaterLogin = true;
          let asked = false;
          updater.on("login", (info, reply) => {
            const callback = reply as (username?: string, password?: string) => void;
            const credentials = info.isProxy && !asked ? network.activeProxyCredentials() : null;
            asked = true;
            setTimeout(() => { asked = false; }, 60_000);
            if (credentials) callback(credentials.username, credentials.password); else callback();
          });
        }
        return updater;
      },
      feed: testFeed ? release => `${testFeed}desktop-v${release.version}/` : githubFeed(repository ?? ""),
      changed: broadcastUpdate,
      ready: version => updating.announceReady(version),
      log: (level, text) => log.write(level, level === "info" ? text : "更新失败 " + errorSummary(text)),
    });
    if (app.isPackaged || testFeed) updating.updates.start(testFeed ? 3000 : undefined);
    if (process.platform === "darwin") systemPreferences.subscribeNotification("AppleColorPreferencesChangedNotification", windowStyle.broadcastAccent);
    if (process.platform === "win32") systemPreferences.on("accent-color-changed", windowStyle.broadcastAccent);
    nativeTheme.on("updated", () => {
      for (const window of [win, settings.window(), connectWindow]) {
        if (!window || window.isDestroyed()) continue;
        window.setBackgroundColor(windowStyle.windowBackground());
        if (process.platform === "win32") window.setTitleBarOverlay(windowStyle.overlay());
      }
      documentWindow.retheme(windowStyle.readerBackground(), windowStyle.overlay());
    });
  }).catch(async reason => {
    log.write("error", "应用启动失败", errorSummary(reason));
    await log.flush();
    const result = await dialog.showMessageBox({ type: "error", message: "Tessera 启动时遇到问题",
      detail: "可以导出诊断信息，保留这次启动的错误记录。", buttons: ["导出诊断信息", "关闭"], cancelId: 1 });
    if (result.response === 0) await support.saveDiagnostics();
    if (!win?.webContents.getURL()) app.quit();
  });

  let hiddenOnce = startHidden || Boolean(previewSection);
  const loadWorkspace = (window: BrowserWindow) => void window.loadURL(config.server ? DESKTOP_URL : CONNECT_URL);
  function createWindow(load = true) {
    deepLinks.grabberSupported = false;
    const mac = process.platform === "darwin", windows = process.platform === "win32";
    // macOS 和 Windows 的原生窗口按钮嵌在窗口栏里，与 --window-bar-height 对齐。
    const window = new BrowserWindow({
      width: 1280, height: 820, minWidth: 880, minHeight: 560, show: false, title: "Tessera",
      ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } } : {}),
      ...(windows ? { titleBarStyle: "hidden" as const, titleBarOverlay: windowStyle.overlay() } : {}),
      backgroundColor: windowStyle.windowBackground(),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    });
    window.once("ready-to-show", () => { if (!hiddenOnce) window.show(); hiddenOnce = false; });
    window.on("close", event => { if (!quitting && statusItem.tray && config.general.closeToTray) { event.preventDefault(); window.hide(); } });
    // 隐藏的常驻窗口不能让应用在主窗口关闭后继续留着，正在编辑的文档仍由用户关闭（Windows 上所有窗口关闭才退出）。
    window.on("closed", () => {
      win = null; deepLinks.grabberSupported = false; deepLinks.clearGrabberLink(); statusItem.updatePlayback("workspace", null);
      imageWindow.destroy(); documentWindow.destroyIdle(); settings.destroy(); videoWindow.destroy();
      music.destroySpare();
    });
    window.webContents.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) {
        deepLinks.grabberSupported = false;
        deepLinks.clearGrabberLink();
      }
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      if (quitting || switchingServer || details.reason === "clean-exit" || !window.isVisible()) return;
      void dialog.showMessageBox({ type: "error", message: "主窗口已停止运行",
        detail: "可重新加载窗口，或先导出诊断信息。", buttons: ["重新加载", "导出诊断信息", "稍后处理"], cancelId: 2 }).then(async ({ response }) => {
        if (response === 1) await support.saveDiagnostics();
        if (response !== 2 && win === window && !quitting && !window.isDestroyed() && window.webContents.isCrashed()) showWindow();
      });
    });
    guardNavigation(window);
    if (load) loadWorkspace(window);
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
      useContentSize: true, maximizable: false, show: false, title: "服务器连接", fullscreenable: false, backgroundColor: windowStyle.windowBackground(),
      ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 12 } } : {}),
      ...(windows ? { titleBarStyle: "hidden" as const, titleBarOverlay: windowStyle.overlay() } : {}),
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    window.once("ready-to-show", () => window.show());
    window.on("close", event => { if (connecting && !quitting) event.preventDefault(); });
    window.on("closed", () => { connectWindow = null; });
    window.webContents.on("render-process-gone", () => window.destroy());
    guardNavigation(window);
    void window.loadURL(CONNECT_URL);
  }

  /** 窗口外观与尺寸：预览区域、最大化状态、首帧显示、标题栏按钮与系统强调色。 */
  const windowStyle = createWindowStyle({
    get win() { return win; },
    idleWindows,
  });

  // 图片与文档查看器：见 windows/file-preview.ts。
  const previewContext: FilePreviewContext = {
    session: () => ses, preload: path.join(here, "preload.cjs"), desktopUrl: DESKTOP_URL,
    main: () => win, quitting: () => quitting, confirmedQuit: () => confirmedQuit, fromDesktop,
    guardNavigation, previewArea: windowStyle.previewArea, previewAreas: windowStyle.previewAreas, previewWindowAppearance: windowStyle.previewWindowAppearance, watchMaximized: windowStyle.watchMaximized, onPreviewPainted: windowStyle.onPreviewPainted, paintedPreviews: windowStyle.paintedPreviews, refitHiddenPreview: windowStyle.refitHiddenPreview, idleRelease: windowStyle.idleRelease,
  };
  const imageWindow = createFilePreviewWindow<ImagePayload>(previewContext, "image");
  // 文档窗口（v33）：关闭时有未保存的编辑先由页面询问，确认后隐藏；再打开另一个文档直接替换。
  const documentWindow = createFilePreviewWindow<DocumentPayload>(previewContext, "document");
  // 视频播放窗口：见 windows/video.ts。
  const videoWindow = createVideo({ ...previewContext, samePreviewArea: (window, area) => Boolean(windowStyle.samePreviewArea(window, area)) });

  // 音乐窗口与置顶小窗：见 windows/music.ts。
  const music = createMusic({
    ...previewContext, hasTray: () => !!statusItem.tray && !statusItem.tray.isDestroyed(),
    keepSpare: () => Boolean(config.server) && !switchingServer && !!win,
    showMain: showWindow, updateTray: statusItem.updateTray, updatePlayback: statusItem.updatePlayback, playbackOwner: () => statusItem.playbackOwner, nowPlaying: () => statusItem.nowPlaying() || null, toggleWindowMaximize: windowStyle.toggleWindowMaximize,
  });
  // 设置窗口：见 windows/settings.ts。
  const settings = createSettings({
    session: () => ses, preload: path.join(here, "preload.cjs"), desktopUrl: DESKTOP_URL, quitting: () => quitting, guardNavigation, idleRelease: windowStyle.idleRelease,
    switchingServer: () => switchingServer, connected: () => Boolean(config.server || localUiRoot), showMain: showWindow, overlay: windowStyle.overlay, windowBackground: windowStyle.windowBackground,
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
    windowStyle.broadcastAccent();
  }
  function publicGeneral(includeHost = false, workspace = false) {
    // 旧服务器仍可能提供带强调色选择的设置页。
    return { ...config.general, externalFolder: workspace ? imageHost?.config.folder : undefined, imageHost: (includeHost && imageHost?.config) || normalizeImageHost(null), accent: "system", platform: process.platform, version: app.getVersion(), biometricSupported: verifier.ready };
  }

  /** 诊断信息导出与重置应用。 */
  const support = createSupport({
    get log() { return log; },
    get config() { return config; },
    get ses() { return ses; },
    get lastUsage() { return lastUsage; },
    get cookiesJar() { return cookiesJar; },
    get transfers() { return transfers; },
    get indexController() { return indexController; },
    get models() { return models; },
    get quitting() { return quitting; }, set quitting(value) { quitting = value; },
    get confirmedQuit() { return confirmedQuit; }, set confirmedQuit(value) { confirmedQuit = value; },
  });

  /** 某种通知是否打开。 */
  function notifyAllowed(kind: NotifyKind) { return config.general.notify[kind] !== false; }

  // 助手读取本机内容等确认：由主进程自己的窗口显示，不经过工作区页面。
  const confirmWindow = new ConfirmWindow({ parent: () => win, accent: windowStyle.accent, background: windowStyle.dialogBackground });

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

    /** 本机存储与占用统计的接口。 */
    registerStorageIpc({
      get synced() { return syncedFiles; },
      get log() { return log; },
      get activeStorage() { return activeStorage; },
      get storageOperation() { return storageOperation; }, set storageOperation(value) { storageOperation = value; },
      get win() { return win; },
      get store() { return store; },
      get lastUsage() { return lastUsage; }, set lastUsage(value) { lastUsage = value; },
      get disk() { return disk; },
      get pending() { return pending; },
      get changingStoreLocation() { return changingStoreLocation; }, set changingStoreLocation(value) { changingStoreLocation = value; },
      showWindow,
      get settings() { return settings; },
      fromDesktop,
      get command() { return appMenu.command; },
    });

    /** 服务器连接、网络代理与平台账号的接口。 */
    registerConnectionIpc({
      get log() { return log; },
      get config() { return config; }, set config(value) { config = value; },
      get win() { return win; },
      get connectWindow() { return connectWindow; },
      get store() { return store; },
      get biometric() { return biometric; },
      get login() { return biometricLogin; },
      get cookiesJar() { return cookiesJar; },
      get accounts() { return accounts; },
      detachTransfers,
      get logins() { return logins; },
      get connectivity() { return connectivity; },
      get shelf() { return shelf; },
      get connecting() { return connecting; }, set connecting(value) { connecting = value; },
      get switchingServer() { return switchingServer; }, set switchingServer(value) { switchingServer = value; },
      get readyLink() { return deepLinks.readyLink; }, set readyLink(value) { deepLinks.readyLink = value; },
      get updatePlayback() { return statusItem.updatePlayback; },
      get updateTray() { return statusItem.updateTray; },
      get activeProxy() { return network.activeProxy; },
      get applyProductionProxy() { return network.applyProductionProxy; },
      openConnection,
      get settings() { return settings; },
      fromDesktop,
      fromConnect,
      get desktopHandle() { return desktopHandle; },
      get leaveWorkspace() { return accountSwitch.leaveWorkspace; },
      get checkServerChange() { return accountSwitch.checkServerChange; },
      get withProxySecret() { return network.withProxySecret; },
      get probe() { return network.probe; },
    });

    /** 工作区通用接口：待同步操作、链接、在线状态、通知、剪贴板与右键菜单。 */
    registerShellIpc({
      get config() { return config; },
      get win() { return win; },
      get connectivity() { return connectivity; },
      get pending() { return pending; },
      get activeServer() { return activeServer; },
      get readyLink() { return deepLinks.readyLink; }, set readyLink(value) { deepLinks.readyLink = value; },
      get grabberLink() { return deepLinks.grabberLink; },
      get grabberSupported() { return deepLinks.grabberSupported; }, set grabberSupported(value) { deepLinks.grabberSupported = value; },
      get clearGrabberLink() { return deepLinks.clearGrabberLink; },
      get clipOffer() { return deepLinks.clipOffer; }, set clipOffer(value) { deepLinks.clipOffer = value; },
      showWindow,
      notifyAllowed,
      get accent() { return windowStyle.accent; },
      openOnServer,
      fromDesktop,
      get desktopHandle() { return desktopHandle; },
      get command() { return appMenu.command; },
    });

    /** 应用设置、更新、诊断与资源占用的接口。 */
    registerAppIpc({
      get config() { return config; }, set config(value) { config = value; },
      get updates() { return updating.updates; },
      get installer() { return updating.installer; },
      get win() { return win; },
      get store() { return store; },
      get coverSample() { return coverSample; }, set coverSample(value) { coverSample = value; },
      get transfers() { return transfers; },
      get indexController() { return indexController; },
      get applySync() { return folderSync.applySync; },
      get imageHost() { return imageHost; },
      get readyLink() { return deepLinks.readyLink; }, set readyLink(value) { deepLinks.readyLink = value; },
      showWindow,
      get quitting() { return quitting; },
      openConnection,
      get settings() { return settings; },
      idleWindows,
      applyGeneral,
      publicGeneral,
      get updateState() { return updating.updateState; },
      get prepareUpdate() { return updating.prepareUpdate; },
      get installUpdate() { return updating.installUpdate; },
      get exportDiagnostics() { return support.exportDiagnostics; },
      get resetApp() { return support.resetApp; },
      fromDesktop,
      get desktopHandle() { return desktopHandle; },
      get fromWorkspace() { return fromWorkspace; },
      get command() { return appMenu.command; },
    });
    videoWindow.register({ startPreview });
    const fromWorkspace = (event: IpcMainInvokeEvent) =>
      event.sender === win?.webContents && event.senderFrame === event.sender.mainFrame && fromDesktop(event);
    // 多账号（外壳 v65）：页面只看得到名称与邮箱，Cookie 不出主进程。
    guardedHandle(fromWorkspace)("accounts:list", () => accounts?.list() ?? []);
    guardedHandle(fromWorkspace)("accounts:switch", (_event, id: unknown) => {
      if (id !== null && !Number.isSafeInteger(id)) throw new Error("账号不正确");
      return accountSwitch.switchAccount(id as number | null);
    });
    guardedHandle(fromWorkspace)("accounts:remove", (_event, id: unknown) => {
      if (!Number.isSafeInteger(id)) throw new Error("账号不正确");
      return accountSwitch.removeAccount(id as number);
    });

    // 供其他 AI 应用读取的服务：开关与连接密钥只在设置窗口里显示和更改。
    const fromSettings = guardedHandle(event => settings.owns(event) && fromDesktop(event));
    fromSettings("mcp:state", async () => mcp ? { ...mcp.state(), bases: await indexController?.externalBases().catch(() => 0) ?? 0 } : null);
    fromSettings("mcp:save", async (_event, change: unknown) => {
      if (!mcp || !change || typeof change !== "object") throw new Error("请联网登录后再设置");
      const state = await mcp.save(change);
      if (!state.enabled || !state.knowledge || (change as { renew?: unknown }).renew === true) indexController?.revokeExternal();
      return { ...state, bases: await indexController?.externalBases().catch(() => 0) ?? 0 };
    });

    /** 智能索引的开关与请求。 */
    registerIndexIpc({
      get indexLog() { return indexLog; },
      get config() { return config; }, set config(value) { config = value; },
      get win() { return win; },
      get transfers() { return transfers; },
      get indexController() { return indexController; }, set indexController(value) { indexController = value; },
      get createIndex() { return createIndex; },
      get models() { return models; },
      get resetIndex() { return resetIndex; },
      get settings() { return settings; },
      applyGeneral,
      get desktopHandle() { return desktopHandle; },
      get fromWorkspace() { return fromWorkspace; },
    });
    registerSyncIpc({
      handle: guardedHandle(fromWorkspace) as never, client: () => folderSync.syncClient,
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
      windowStyle.toggleWindowMaximize(window);
    });
    registerFilePreviewIpc(imageWindow, documentWindow, { fromWorkspace, startPreview });
    music.register({ fromWorkspace });
    ipcMain.handle("player:state", (event, value: unknown) => {
      if (!fromWorkspace(event)) throw new Error("不允许的调用");
      const raw = (value && typeof value === "object" ? value : null) as { title?: unknown; artist?: unknown; playing?: unknown; canNavigate?: unknown; audio?: unknown } | null;
      statusItem.updatePlayback("workspace", raw && typeof raw.title === "string" && raw.title ? {
        title: raw.title.slice(0, 80), artist: typeof raw.artist === "string" ? raw.artist.slice(0, 60) : "",
        playing: raw.playing === true, canNavigate: raw.canNavigate === true, audio: raw.audio === true,
      } : null);
    });

    /** 用 Touch ID／Windows Hello 解锁私密空间与登录的接口。 */
    registerPrivateIpc({
      get biometric() { return biometric; },
      get login() { return biometricLogin; },
      verifier,
      fromWorkspace,
      fromDesktop,
      fromDiagnose,
      get desktopHandle() { return desktopHandle; },
    });
  }

  /** 切换账号、移除账号与更换服务器前的收尾。 */
  const accountSwitch = createAccountSwitch({
    get log() { return log; },
    get win() { return win; },
    get ses() { return ses; },
    get foreground() { return foreground; },
    get covers() { return covers; },
    get coverReads() { return coverReads; },
    get store() { return store; },
    get lastUsage() { return lastUsage; }, set lastUsage(value) { lastUsage = value; },
    get cookiesJar() { return cookiesJar; },
    get login() { return biometricLogin; },
    get accounts() { return accounts; },
    get accountSlot() { return accountSlot; },
    get transfers() { return transfers; },
    get syncViews() { return folderSync.syncViews; },
    detachTransfers,
    get connectivity() { return connectivity; },
    get shelf() { return shelf; },
    get pending() { return pending; },
    get connecting() { return connecting; }, set connecting(value) { connecting = value; },
    get switchingServer() { return switchingServer; }, set switchingServer(value) { switchingServer = value; },
    get changingStoreLocation() { return changingStoreLocation; },
    get connectionVersion() { return connectionVersion; }, set connectionVersion(value) { connectionVersion = value; },
    get currentConnection() { return currentConnection; },
    get activeServer() { return activeServer; },
    get readyLink() { return deepLinks.readyLink; }, set readyLink(value) { deepLinks.readyLink = value; },
    get grabberSupported() { return deepLinks.grabberSupported; }, set grabberSupported(value) { deepLinks.grabberSupported = value; },
    get clearGrabberLink() { return deepLinks.clearGrabberLink; },
    get grabber() { return deepLinks.grabber; },
    get updatePlayback() { return statusItem.updatePlayback; },
    get updateTray() { return statusItem.updateTray; },
    get imageWindow() { return imageWindow; },
    get documentWindow() { return documentWindow; },
    get videoWindow() { return videoWindow; },
    get music() { return music; },
    get settings() { return settings; },
  });

  /** 应用菜单，以及把菜单命令交给对应的窗口。 */
  const appMenu = createAppMenu({
    get config() { return config; },
    get win() { return win; },
    get playbackOwner() { return statusItem.playbackOwner; },
    openConnection,
    get music() { return music; },
    get settings() { return settings; },
    get checkUpdatesFromMenu() { return updating.checkUpdatesFromMenu; },
    get saveDiagnostics() { return support.saveDiagnostics; },
    isDesktopPath,
  });
}
