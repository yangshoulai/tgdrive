// Tessera 桌面端主进程（M0 外壳）。设计见 docs/desktop-client-design.md。
import { app, BrowserWindow, ipcMain, Menu, session, shell, systemPreferences, type IpcMainInvokeEvent, type Session } from "electron";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyProxy, loadConfig, normalizeProxy, normalizeServer, saveConfig, type AppConfig } from "./config.js";
import { CookieJar } from "./cookies.js";
import { APP_ORIGIN, installGateway } from "./gateway.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_DIR_URL = pathToFileURL(path.join(here, "..", "connect")).href + "/";
const CONNECT_URL = LOCAL_DIR_URL + "index.html";
const DIAGNOSE_URL = LOCAL_DIR_URL + "diagnose.html";
const ALLOWED_PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write", "fullscreen", "persistent-storage", "media"]);

if (process.argv.includes("--selftest")) {
  const { runSelftest } = await import("./selftest.js");
  app.whenReady().then(runSelftest);
} else {
  start();
}

function start() {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  let config: AppConfig = loadConfig();
  let win: BrowserWindow | null = null;
  let ses: Session;

  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("activate", () => { if (!win) win = createWindow(); else win.show(); });

  app.whenReady().then(async () => {
    // 分区编号在本地生成、与服务器地址无关；第二版的多服务器在此基础上扩展。
    ses = session.fromPartition("persist:default");
    await applyProxy(ses, config.proxy);
    const cookies = await CookieJar.open(path.join(app.getPath("userData"), "profiles", "default", "cookies.bin"));
    installGateway(ses, { server: () => config.server, cookies });
    ses.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    registerIpc();
    buildMenu();
    win = createWindow();
  });

  function createWindow() {
    const window = new BrowserWindow({
      width: 1280, height: 820, minWidth: 880, minHeight: 560, show: false, title: "Tessera",
      webPreferences: { session: ses, preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    });
    window.once("ready-to-show", () => window.show());
    window.on("closed", () => { win = null; });
    guardNavigation(window);
    void window.loadURL(config.server ? APP_ORIGIN + "/" : CONNECT_URL);
    return window;
  }

  function guardNavigation(window: BrowserWindow) {
    const contents = window.webContents;
    contents.on("will-navigate", (event, target) => {
      const url = new URL(target);
      if (url.href.startsWith(LOCAL_DIR_URL)) return;
      if (url.origin === APP_ORIGIN) {
        // 管理功能不在应用内提供：在系统浏览器中打开服务器上的页面。
        if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) { event.preventDefault(); openOnServer(url); }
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

  function openOnServer(url: URL) {
    if (config.server) void shell.openExternal(config.server + url.pathname + url.search + url.hash);
  }

  function openExternal(url: URL) {
    if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") void shell.openExternal(url.href);
  }

  function fromApp(event: IpcMainInvokeEvent) {
    const origin = event.senderFrame?.url ? new URL(event.senderFrame.url).origin : "";
    return origin === APP_ORIGIN;
  }
  function fromConnect(event: IpcMainInvokeEvent) {
    return (event.senderFrame?.url ?? "").startsWith(CONNECT_URL);
  }
  function fromDiagnose(event: IpcMainInvokeEvent) {
    return (event.senderFrame?.url ?? "").startsWith(DIAGNOSE_URL);
  }

  function registerIpc() {
    ipcMain.handle("connect:get", event => {
      if (!fromConnect(event) && !fromApp(event)) throw new Error("不允许的调用");
      return { server: config.server, proxy: config.proxy };
    });
    ipcMain.handle("connect:open", event => {
      if (!fromApp(event)) throw new Error("不允许的调用");
      void win?.loadURL(CONNECT_URL);
    });
    ipcMain.handle("connect:save", async (event, value: { server?: unknown; proxy?: unknown }) => {
      if (!fromConnect(event)) throw new Error("不允许的调用");
      const server = normalizeServer(value?.server);
      const proxy = normalizeProxy(value?.proxy);
      await applyProxy(ses, proxy);
      await probe(server);
      config = { server, proxy };
      saveConfig(config);
      void win?.loadURL(APP_ORIGIN + "/");
      return { server };
    });
    ipcMain.handle("biometric", async (event, reason: unknown) => {
      if (!fromApp(event) && !fromDiagnose(event)) throw new Error("不允许的调用");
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

  /** 核对地址确实是 Tessera 服务器：公开的注册配置接口应返回 JSON。 */
  async function probe(server: string) {
    let response: Response;
    try {
      response = await ses.fetch(server + "/api/auth/v1/registration", { credentials: "omit", bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(10000) });
    } catch (error) {
      throw new Error(`无法连接：${error instanceof Error ? error.message : String(error)}`);
    }
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !type.includes("json")) throw new Error(`这个地址看起来不是 Tessera 服务器（HTTP ${response.status}）`);
  }

  function buildMenu() {
    const isMac = process.platform === "darwin";
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(isMac ? [{ role: "appMenu" as const }] : []),
      { label: "文件", submenu: [
        { label: "更改服务器地址…", click: () => void win?.loadURL(CONNECT_URL) },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ] },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
      { role: "help", submenu: [
        { label: "M0 诊断", click: () => void win?.loadURL(DIAGNOSE_URL) },
        { label: "返回 Tessera", click: () => void win?.loadURL(config.server ? APP_ORIGIN + "/" : CONNECT_URL) },
      ] },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }
}
