// 预加载脚本：只向页面暴露白名单接口 window.tesseraDesktop（docs/desktop-client-design.md §7.7）。
// 沙箱中的预加载脚本必须是 CommonJS，所以用 .cts 编译为 preload.cjs。
// 接口有版本号，桌面界面（web/src/desktop/native.ts）按版本做特性检测；新增接口时提升 version。
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";

// 在隔离环境里仅上报长任务耗时，不给页面开放任意日志写入接口。
if (process.isMainFrame && typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes.includes("longtask")) {
  let last = -Infinity, peak = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const buckets = [0, 0, 0, 0];
  const flush = () => {
    timer = undefined;
    if (peak) ipcRenderer.send("diagnostics:histogram", buckets, Math.round(peak));
    buckets.fill(0); peak = 0;
  };
  new PerformanceObserver(list => {
    if (document.hidden) return;
    const entries = list.getEntries();
    for (const { duration } of entries) {
      if (duration < 50) continue;
      buckets[duration < 100 ? 0 : duration < 200 ? 1 : duration < 500 ? 2 : 3]++;
      peak = Math.max(peak, duration);
    }
    if (peak && !timer) timer = setTimeout(flush, 5000);
    const longest = entries.reduce((ms, entry) => Math.max(ms, entry.duration), 0);
    const now = performance.now();
    if (longest < 500 || document.hidden || now - last < 5000) return;
    last = now;
    ipcRenderer.send("diagnostics:long-task", Math.round(longest));
  }).observe({ type: "longtask" });
}

if (process.isMainFrame) {
  const kind = new URLSearchParams(location.search).get("window");
  if (kind === "image" || kind === "video") {
    document.addEventListener(kind === "image" ? "load" : "loadeddata", event => {
      const node = event.target;
      if (!(node instanceof Element) || !node.matches(kind === "image" ? "img.image-full" : "video.art-video")) return;
      requestAnimationFrame(() => { if (node.isConnected) ipcRenderer.send("diagnostics:preview-ready"); });
    }, true);
  }
}

/** accelerator 只用于在菜单里显示快捷键（主进程不注册）；submenu 为二级菜单（v48 起）。 */
type MenuEntry = { id: string; label: string; enabled?: boolean; checked?: boolean; danger?: boolean; accelerator?: string; submenu?: MenuEntry[] } | { separator: true };

function subscribe(channel: string, listener: (value: unknown) => void) {
  const handler = (_event: unknown, value: unknown) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.removeListener(channel, handler); };
}

contextBridge.exposeInMainWorld("tesseraDesktop", {
  version: 69,  // 助手上传本机文件时只新建、不替换（assistantLocal 的 folder_upload）。68：允许助手查看指定的本机文件夹（assistantLocal 的 folder_*）；供其他 AI 应用读取的 MCP 服务（mcp）。67：用 Touch ID／Windows Hello 登录（biometricLogin）。66：智能索引直接读取同步文件夹，本机图片上限 64 MB。65：多账号切换（accounts）。64：文件夹同步本机回收站入口。63：文件夹同步（folderSync）。62：Windows 文档窗口的标题栏按钮跟随明暗。61：智能索引聚合诊断、严格问答核验结果。60：分页检索、匹配来源、片段与上下文。59：onIndexUpdated 通知本机索引结果变化。58：smart-index:request 支持 indexInfo、indexInclude。57：smart-index:request 支持 quickSearch、related，检索支持 sort、since。56：smart-index:request 的助手查询支持 local_search／local_similar（直接返回片段）。55：知识库（knowledge*、*Meaning）
  /** 多账号（v65）：同一服务器上保存的账号；switch(null) 打开登录页添加账号。切换会重新载入页面。 */
  accounts: {
    list: () => ipcRenderer.invoke("accounts:list"),
    switch: (id: number | null) => ipcRenderer.invoke("accounts:switch", id),
    remove: (id: number) => ipcRenderer.invoke("accounts:remove", id),
  },
  /** 文件夹同步（v64，docs/folder-sync-design.md）：本机路径只能由系统窗口选择，页面拿到的是凭据。 */
  folderSync: {
    list: () => ipcRenderer.invoke("sync:list"),
    openTrash: () => ipcRenderer.invoke("sync:open-trash"),
    choose: () => ipcRenderer.invoke("sync:choose"),
    preview: (draft: unknown) => ipcRenderer.invoke("sync:preview", draft),
    cancelPreview: () => ipcRenderer.invoke("sync:cancel-preview"),
    add: (draft: unknown) => ipcRenderer.invoke("sync:add", draft),
    update: (id: string, patch: unknown) => ipcRenderer.invoke("sync:update", id, patch),
    pause: (id: string | null, paused: boolean) => ipcRenderer.invoke("sync:pause", id, paused),
    remove: (id: string) => ipcRenderer.invoke("sync:remove", id),
    now: (id: string | null) => ipcRenderer.invoke("sync:now", id),
    detail: (id: string) => ipcRenderer.invoke("sync:detail", id),
    decide: (id: string, side: "local" | "remote", token: string, remove: boolean) => ipcRenderer.invoke("sync:decide", id, side, token, remove),
    resolve: (id: string, conflict: number, keep: "original" | "copy" | "both") => ipcRenderer.invoke("sync:resolve", id, conflict, keep),
    compare: (id: string, conflict: number) => ipcRenderer.invoke("sync:compare", id, conflict),
    reveal: (id: string, key?: string) => ipcRenderer.invoke("sync:reveal", id, key),
    onChanged: (fn: (views: unknown) => void) => subscribe("sync:changed", fn),
  },
  smartIndex: (value: unknown) => ipcRenderer.invoke("smart-index:request", value),
  smartIndexEnable: (on: boolean, confirmed?: { wipe?: boolean }) => ipcRenderer.invoke("smart-index:enable", on, confirmed) as Promise<boolean>,
  onIndexUpdated: (fn: () => void) => subscribe("smart-index:updated", fn),
  onIndexReset: (fn: () => void) => subscribe("smart-index:reset", fn),
  /** 设备诊断页回到工作区（只接受诊断页调用）。 */
  leaveDiagnose: () => ipcRenderer.invoke("diagnose:leave"),
  copyExternalLink: (key: string, format: string) => ipcRenderer.invoke("external-link:copy", key, format),
  /** 供这台电脑上其他 AI 应用使用的只读服务（v68，docs/mcp-design.md）：读取状态与更改设置，只接受设置窗口调用。 */
  mcp: {
    state: () => ipcRenderer.invoke("mcp:state"),
    save: (change: unknown) => ipcRenderer.invoke("mcp:save", change),
  },
  assistantLocal: (request: unknown) => ipcRenderer.invoke("assistant:local", request),
  platform: process.platform,
  /** 拖入或选择的文件对应的本机路径；不是本机文件时为空字符串。 */
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  /** 系统身份验证：macOS 为 Touch ID，Windows 为 Windows Hello（v67 起）。 */
  biometric: (reason: string) => ipcRenderer.invoke("biometric", reason) as Promise<{ ok: boolean; reason?: string }>,
  connect: {
    get: () => ipcRenderer.invoke("connect:get"),
    /** 本机表单首帧所需的强调色，主进程只向内置页面返回。 */
    initialAccent: () => ipcRenderer.sendSync("connect:initial-accent") as string | null,
    save: (value: unknown) => ipcRenderer.invoke("connect:save", value),
    open: () => ipcRenderer.invoke("connect:open"),
    cancel: () => ipcRenderer.invoke("connect:cancel"),
    fitEditor: (height: number, viewportHeight: number) => ipcRenderer.send("connect:fit-editor", height, viewportHeight),
  },
  /** 系统强调色（#RRGGBB），系统没有或不支持时为 null；变化时调用 onAccent 注册的回调。 */
  accent: () => ipcRenderer.invoke("shell:accent") as Promise<string | null>,
  onAccent: (listener: (color: string | null) => void) => {
    const handler = (_event: unknown, color: string | null) => listener(color);
    ipcRenderer.on("shell:accent", handler);
    return () => { ipcRenderer.removeListener("shell:accent", handler); };
  },
  // v15：能否连上服务器（§4.9 [2]）。online 取当前状态，onOnline 在变化时回调，reconnect 立刻重新探测。
  online: () => ipcRenderer.invoke("shell:online") as Promise<boolean>,
  onOnline: (listener: (online: boolean) => void) => {
    const handler = (_event: unknown, online: boolean) => listener(online);
    ipcRenderer.on("shell:online", handler);
    return () => { ipcRenderer.removeListener("shell:online", handler); };
  },
  reconnect: () => ipcRenderer.invoke("shell:reconnect") as Promise<void>,
  // v15：tessera:// 链接。takeLink 取走待处理的链接（页面挂载时与收到 onLinkAvailable 时各取一次）。
  // v15：剪贴板里的网址（窗口回到前台时由主进程在本机检查；direct 表示从菜单栏点的「从剪贴板新建离线下载」）。
  takeClipboard: () => ipcRenderer.invoke("shell:take-clipboard") as Promise<unknown>,
  onClipboardAvailable: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("shell:clipboard-available", handler);
    return () => { ipcRenderer.removeListener("shell:clipboard-available", handler); };
  },
  takeLink: (supportsDownloadHandoff = false) => ipcRenderer.invoke("shell:take-link", supportsDownloadHandoff === true) as Promise<unknown>,
  onLinkAvailable: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("shell:link-available", handler);
    return () => { ipcRenderer.removeListener("shell:link-available", handler); };
  },
  // v15：待同步队列（离线时的改名、移动、移到回收站、新建文件夹）。onChanged 的 applied 表示有操作已提交、列表该刷新。
  pending: {
    list: () => ipcRenderer.invoke("pending:list") as Promise<unknown[]>,
    retry: (id: string) => ipcRenderer.invoke("pending:retry", id) as Promise<void>,
    discard: (id: string) => ipcRenderer.invoke("pending:discard", id) as Promise<void>,
    onChanged: (listener: (value: { items: unknown[]; applied: boolean }) => void) => {
      const handler = (_event: unknown, value: { items: unknown[]; applied: boolean }) => listener(value);
      ipcRenderer.on("pending:changed", handler);
      return () => { ipcRenderer.removeListener("pending:changed", handler); };
    },
  },
  /** 原生右键菜单：返回被点击的 id，关闭菜单时返回 null。 */
  contextMenu: (items: MenuEntry[], anchor?: { x: number; bottom: number }) => ipcRenderer.invoke("shell:context-menu", items, anchor) as Promise<string | null>,
  /** 菜单栏命令（如「前往 → 最近」）：主进程把命令 id 发给页面。 */
  onCommand: (listener: (command: string) => void) => {
    const handler = (_event: unknown, command: string) => listener(command);
    ipcRenderer.on("shell:command", handler);
    return () => { ipcRenderer.removeListener("shell:command", handler); };
  },
  /** 系统通知（v3）；点击通知后显示窗口并执行 command（与菜单栏命令相同，如 go:uploads）。 */
  notify: (value: { title: string; body?: string; command?: string; kind?: string }) => ipcRenderer.invoke("shell:notify", value) as Promise<boolean>,
  // v8：写剪贴板（助手复制文本，§7.8）。
  clipboard: (text: string) => ipcRenderer.invoke("shell:clipboard", text) as Promise<void>,
  // v9：上报正在播放的曲目，菜单栏显示播放控制（§4.5）；控制以 player:* 命令经 onCommand 回到页面。
  // v12：应用设置（§6）。settings 读取，updateSettings 修改通用设置；onSettings 在任一窗口改动后收到最新值。
  app: {
    reportCovers: (value: unknown) => ipcRenderer.send("diagnostics:covers", value),
    performance: () => ipcRenderer.invoke("app:performance"),
    resourceUsage: () => ipcRenderer.invoke("app:resource-usage"),
    memoryDetails: async () => {
      const info = await ipcRenderer.invoke("app:memory-details");
      if (!info) return null;
      // Blink 的内存缓存只覆盖本窗口，和进程工作集存在重叠。
      const cache = webFrame.getResourceUsage();
      return { ...info, resources: { images: cache.images.size, scripts: cache.scripts.size,
        styles: cache.cssStyleSheets.size + cache.fonts.size, other: cache.other.size + cache.xslStyleSheets.size } };
    },
    releaseMemory: async () => {
      const count = await ipcRenderer.invoke("app:release-memory");
      webFrame.clearCache();
      return count;
    },
    settings: () => ipcRenderer.invoke("app:settings") as Promise<unknown>,
    updateSettings: (patch: unknown) => ipcRenderer.invoke("app:update-settings", patch) as Promise<unknown>,
    openSettings: (section?: string) => ipcRenderer.invoke("app:open-settings", section) as Promise<void>,
    mainCommand: (command: string) => ipcRenderer.invoke("app:main-command", command) as Promise<void>,
    changeServer: () => ipcRenderer.invoke("app:change-server") as Promise<void>,
    // v13：检查新版本、导出诊断信息、重置应用。
    updateState: () => ipcRenderer.invoke("app:update-state") as Promise<unknown>,
    checkUpdate: () => ipcRenderer.invoke("app:check-update") as Promise<unknown>,
    openUpdate: () => ipcRenderer.invoke("app:open-update") as Promise<void>,
    installUpdate: () => ipcRenderer.invoke("app:install-update") as Promise<boolean>,
    onUpdate: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("shell:update", handler);
      return () => { ipcRenderer.removeListener("shell:update", handler); };
    },
    exportDiagnostics: () => ipcRenderer.invoke("app:export-diagnostics") as Promise<boolean>,
    // v30：网络代理（§6）。proxy 读取（不含密码），saveProxy 测试能否连上服务器后保存并立即生效。
    proxy: () => ipcRenderer.invoke("proxy:get") as Promise<unknown>,
    saveProxy: (value: unknown) => ipcRenderer.invoke("proxy:save", value) as Promise<unknown>,
    // v31：平台账号（§7.9）。只返回平台、来源与更新时间，Cookie 不回给页面。
    platformLogins: () => ipcRenderer.invoke("platform:list") as Promise<unknown>,
    savePlatformLogin: (site: unknown, text: unknown) => ipcRenderer.invoke("platform:save", site, text) as Promise<unknown>,
    clearPlatformLogin: (site: unknown) => ipcRenderer.invoke("platform:clear", site) as Promise<unknown>,
    platformLogin: (site: unknown) => ipcRenderer.invoke("platform:login", site) as Promise<unknown>,
    reset: () => ipcRenderer.invoke("app:reset") as Promise<boolean>,
    onSettings: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("shell:settings", handler);
      return () => { ipcRenderer.removeListener("shell:settings", handler); };
    },
  },
  // v11：Touch ID 解锁私密空间（§4.6）。密码只在启用时交给主进程；解锁由主进程提交，页面只拿到授权。
  privateUnlock: {
    status: () => ipcRenderer.invoke("private:biometric-status") as Promise<{ supported: boolean; enabled: boolean }>,
    offer: (password: string) => ipcRenderer.invoke("private:biometric-offer", password) as Promise<boolean>,
    enable: (password: string) => ipcRenderer.invoke("private:biometric-enable", password) as Promise<boolean>,
    disable: () => ipcRenderer.invoke("private:biometric-disable") as Promise<void>,
    unlock: () => ipcRenderer.invoke("private:biometric-unlock") as Promise<unknown>,
  },
  // v67：用 Touch ID／Windows Hello 登录（§4.6）。list 是当前服务器上可以直接登录的邮箱；login 由主进程提交，返回会话信息，密码不回到页面。
  biometricLogin: {
    status: () => ipcRenderer.invoke("login:biometric-status") as Promise<{ supported: boolean; enabled: boolean }>,
    list: () => ipcRenderer.invoke("login:biometric-list") as Promise<string[]>,
    offer: (password: string) => ipcRenderer.invoke("login:biometric-offer", password) as Promise<boolean>,
    enable: (password: string) => ipcRenderer.invoke("login:biometric-enable", password) as Promise<boolean>,
    disable: () => ipcRenderer.invoke("login:biometric-disable") as Promise<void>,
    login: (username: string, remember: boolean) => ipcRenderer.invoke("login:biometric-login", username, remember) as Promise<unknown>,
    forget: (username: string) => ipcRenderer.invoke("login:biometric-forget", username) as Promise<void>,
  },
  // v10：视频播放窗口（§5.5）。openVideo 在主窗口调用；videoPayload 在播放窗口里取要播放的文件。
  openVideo: (value: { file: unknown; playlist: unknown[]; sampleToken?: string }) => ipcRenderer.invoke("video:open", value) as Promise<void>,
  videoPayload: () => ipcRenderer.invoke("video:payload") as Promise<{ file: unknown; playlist: unknown[]; sampleToken?: string } | null>,
  videoSample: (value: unknown) => ipcRenderer.invoke("video:sample", value) as Promise<boolean>,
  onVideoSample: (listener: (value: unknown) => void) => {
    const handler = (_event: unknown, value: unknown) => listener(value);
    ipcRenderer.on("video:sample", handler);
    return () => { ipcRenderer.removeListener("video:sample", handler); };
  },
  // v22：播放窗口按当前视频的显示尺寸适配原生窗口。
  fitVideoWindow: (size: { width: number; height: number }) => ipcRenderer.invoke("video:fit", size) as Promise<void>,
  // v33：播放窗口常驻且只有一个：打开视频时收到要播放的文件（替换当前的），关闭时收到 video:hidden。
  onVideoPayload: (listener: (value: { file: unknown; playlist: unknown[] }) => void) => {
    const handler = (_event: unknown, value: { file: unknown; playlist: unknown[] }) => listener(value);
    ipcRenderer.on("video:payload", handler);
    return () => { ipcRenderer.removeListener("video:payload", handler); };
  },
  onVideoHidden: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("video:hidden", handler);
    return () => { ipcRenderer.removeListener("video:hidden", handler); };
  },
  /** 播放窗口里的关闭按钮：交给主进程隐藏（页面的 window.close() 会直接销毁窗口）。 */
  closeVideo: () => ipcRenderer.invoke("video:close") as Promise<void>,
  // v34：每次打开预览都重新读取常驻窗口的实际状态，随后跟随系统窗口操作。
  filePreview: {
    toggleMaximize: () => ipcRenderer.invoke("preview:toggle-maximize") as Promise<void>,
    onMaximized: (listener: (maximized: boolean) => void) => {
      const stop = subscribe("preview:maximized", value => listener(value === true));
      ipcRenderer.send("preview:request-maximized");
      return stop;
    },
  },
  // v24：图片窗口只接收主工作区交接的图片与同组列表。v27：也接受私密空间的图片（窗口自己向服务器取授权）。
  image: {
    open: (value: unknown) => ipcRenderer.invoke("image:open", value),
    payload: () => ipcRenderer.invoke("image:payload"),
    onPayload: (listener: (value: unknown) => void) => subscribe("image:payload-changed", listener),
    close: () => ipcRenderer.invoke("image:close") as Promise<void>,
    // v28：窗口关闭后先隐藏，短时间内可复用。
    onHidden: (listener: (id: number) => void) => subscribe("image:hidden", id => listener(id as number)),
    cleared: (id: number) => ipcRenderer.invoke("image:cleared", id) as Promise<void>,
  },
  // v25：独立文档窗口复用相同的原生预览外框。
  document: {
    open: (value: unknown) => ipcRenderer.invoke("document:open", value),
    payload: () => ipcRenderer.invoke("document:payload"),
    onPayload: (listener: (value: unknown) => void) => subscribe("document:payload-changed", listener),
    close: () => ipcRenderer.invoke("document:close") as Promise<void>,
    // v33：文档窗口关闭后短时复用；窗口的关闭按钮先交给页面处理未保存的编辑。
    onHidden: (listener: () => void) => subscribe("document:hidden", () => listener()),
    onCloseRequest: (listener: () => void) => { const stop = subscribe("document:close-request", () => listener()); void ipcRenderer.invoke("document:handles-close"); return stop; },
  },
  // v23：独立音乐窗口与工作区的小窗共用同一个播放器。
  music: {
    open: (value: unknown) => ipcRenderer.invoke("music:open", value),
    payload: () => ipcRenderer.invoke("music:payload"),
    onPayload: (listener: (value: unknown) => void) => subscribe("music:payload-changed", listener),
    // v33：音乐窗口常驻：关闭时收到 music:hidden（卸下播放器后窗口隐藏）。
    onHidden: (listener: () => void) => subscribe("music:hidden", () => listener()),
    state: () => ipcRenderer.invoke("music:state"),
    onState: (listener: (value: unknown) => void) => subscribe("music:changed", listener),
    show: () => ipcRenderer.invoke("music:show"),
    close: () => ipcRenderer.invoke("music:close"),
    minimize: () => ipcRenderer.invoke("music:minimize"),
    toggleMaximize: () => ipcRenderer.invoke("music:toggle-maximize"),
    /** v26：弹出成置顶小窗、从小窗放回主窗口。 */
    float: () => ipcRenderer.invoke("music:float"),
    toTray: () => ipcRenderer.invoke("music:tray"),
    dock: () => ipcRenderer.invoke("music:dock"),
    control: (value: unknown) => ipcRenderer.invoke("music:control", value),
    onControl: (listener: (value: unknown) => void) => subscribe("music:control", listener),
    report: (value: unknown) => ipcRenderer.invoke("music:report", value),
  },
  nowPlaying: (value: { title: string; artist: string; playing: boolean; canNavigate: boolean; audio?: boolean } | null) => ipcRenderer.invoke("player:state", value) as Promise<void>,
  /** 本机存储（v4 起，§7.3.5；v5 加入目录记录 listing 与预读 prefetch）：本机状态、始终保留、移除副本、清理、占用与设置。 */
  store: {
    disk: (action: string, value?: unknown) => ipcRenderer.invoke("store:disk", action, value),
    states: (items: { path: string; etag?: string | null }[]) => ipcRenderer.invoke("store:states", items),
    syncRules: () => ipcRenderer.invoke("store:sync-rules"),
    keep: (items: { path: string; etag?: string; size?: number }[]) => ipcRenderer.invoke("store:keep", items),
    release: (paths: string[]) => ipcRenderer.invoke("store:release", paths),
    remove: (items: { path: string; etag?: string | null }[]) => ipcRenderer.invoke("store:remove", items),
    clear: (kind: "auto" | "all") => ipcRenderer.invoke("store:clear", kind),
    usage: (summary?: boolean) => ipcRenderer.invoke("store:usage", summary === true),
    entries: () => ipcRenderer.invoke("store:entries"),
    page: (value: unknown) => ipcRenderer.invoke("store:page", value),
    listing: (value: { prefix: string; private?: boolean }) => ipcRenderer.invoke("store:listing", value),
    prefetch: (items: { path: string; etag: string; size: number }[]) => ipcRenderer.invoke("store:prefetch", items),
    reveal: () => ipcRenderer.invoke("store:reveal"),
    settings: (patch: Record<string, unknown>) => ipcRenderer.invoke("store:settings", patch),
    move: () => ipcRenderer.invoke("store:move"),
    resetLocation: () => ipcRenderer.invoke("store:reset-location"),
    onChanged: (listener: (kind: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, kind: string) => listener(kind);
      ipcRenderer.on("store:changed", handler);
      return () => { ipcRenderer.removeListener("store:changed", handler); };
    },
  },
  /** 传输（v6，§7.4）：下载到文件夹、用本机应用打开与回传。页面只传云端路径，本机路径由主进程决定。 */
  transfers: {
    list: (view?: "transfers" | "overview") => ipcRenderer.invoke("transfer:list", view),
    history: (value: unknown) => ipcRenderer.invoke("transfer:history", value),
    prioritize: (kind: string, id: string) => ipcRenderer.invoke("transfer:prioritize", { kind, id }),
    retryFailed: (kind: string) => ipcRenderer.invoke("transfer:retry-failed", kind),
    // allUses：界面认识后来增加的用途（智能索引、下载模型）时传 true。
    activity: (allUses?: boolean) => ipcRenderer.invoke("transfer:activity", allUses === true),
    // v8：subfolder 为下载位置下的相对子文件夹（助手指定，主进程核对不跳出下载位置）。
    download: (items: { path: string; etag?: string | null; size?: number }[], ask?: boolean, subfolder?: string) => ipcRenderer.invoke("transfer:download", { items, ask, subfolder }),
    pause: (id: string) => ipcRenderer.invoke("transfer:pause", id),
    resume: (id: string) => ipcRenderer.invoke("transfer:resume", id),
    cancel: (id: string) => ipcRenderer.invoke("transfer:cancel", id),
    remove: (id: string) => ipcRenderer.invoke("transfer:remove", id),
    clear: () => ipcRenderer.invoke("transfer:clear"),
    reveal: (id?: string) => ipcRenderer.invoke("transfer:reveal", id),
    open: (id: string) => ipcRenderer.invoke("transfer:open", id),
    settings: (patch: Record<string, unknown>) => ipcRenderer.invoke("transfer:settings", patch),
    chooseDir: () => ipcRenderer.invoke("transfer:choose-dir"),
    openFile: (item: { path: string; etag: string; size: number; contentType?: string }) => ipcRenderer.invoke("open:file", item),
    /**
     * 上传（v7，§4.2）：只接受 File 对象，本机路径在这里取得，页面不能传入路径字符串。
     * 返回不能按本机路径上传的项目序号（例如粘贴的图片没有本机路径），页面用网页上传处理这些项目。
     */
    upload: async (items: { file: File; path: string; public?: boolean }[], destination: string, options: { share?: string[]; access?: string } = {}) => {
      const native: { local: string; path: string; type: string; public?: boolean }[] = [];
      const rest: number[] = [];
      items.forEach((item, index) => {
        const local = item.file instanceof File ? webUtils.getPathForFile(item.file) : "";
        if (local) native.push({ local, path: item.path, type: item.file.type, public: item.public }); else rest.push(index);
      });
      const result = native.length ? await ipcRenderer.invoke("upload:add", { items: native, destination, share: options.share, access: options.access }) as { id: string } : null;
      return { id: result?.id ?? null, rest };
    },
    /** 本机下载任务（v29，§7.9）：解析输入、按票据新建、暂停／继续／取消。任务列表在 list() 的 fetches 里。 */
    fetch: {
      page: (value: unknown) => ipcRenderer.invoke("fetch:page", value),
      search: (value: unknown) => ipcRenderer.invoke("fetch:search", value),
      onChanged: (listener: () => void) => subscribe("fetch:changed", listener),
      parse: (input: string, type: "auto" | "http" | "hls" | "x" | "youtube", cookies?: string) => ipcRenderer.invoke("fetch:parse", { input, type, cookies }),
      magnet: {
        parse: (input: string) => ipcRenderer.invoke("magnet:parse", input) as Promise<{ id: string; name: string; infoHash: string; size: number; via: string; files: { index: number; path: string; type: string; size: number }[] }>,
        /** 解析进度：Tracker 成败、已连接节点数。 */
        onProgress: (listener: (value: unknown) => void) => subscribe("magnet:progress", listener),
        /** 当前的网络线路：经代理、直接连接或无法连接（附原因）。 */
        route: () => ipcRenderer.invoke("magnet:route"),
        select: (id: string, indexes: number[], destination: string, access?: string | null) => ipcRenderer.invoke("magnet:select", { id, indexes, destination, access }),
        cancel: () => ipcRenderer.invoke("magnet:cancel"),
      },
      add: (items: { ticket: string; name?: string }[], destination: string, access?: string | null) => ipcRenderer.invoke("fetch:add", { items, destination, access }),
      control: (id: string, action: "pause" | "resume" | "cancel" | "remove") => ipcRenderer.invoke("fetch:control", { id, action }),
      /** preload v50：优化视频（下载、转成普通 MP4、以新版本覆盖原文件，旧版本进回收站）。 */
      remux: (items: { path: string; etag: string; size: number; type?: string | null }[]) => ipcRenderer.invoke("fetch:remux", { items }),
      clear: () => ipcRenderer.invoke("fetch:clear"),
    },
    setPrivateAccess: (access: string) => ipcRenderer.invoke("upload:access", access),
    pauseUpload: (id: string) => ipcRenderer.invoke("upload:pause", id),
    resumeUpload: (id: string) => ipcRenderer.invoke("upload:resume", id),
    cancelUpload: (id: string) => ipcRenderer.invoke("upload:cancel", id),
    removeUpload: (id: string) => ipcRenderer.invoke("upload:remove", id),
    clearUploads: () => ipcRenderer.invoke("upload:clear"),
    onUploaded: (listener: (file: unknown) => void) => {
      const handler = (_event: unknown, file: unknown) => listener(file);
      ipcRenderer.on("upload:done", handler);
      return () => { ipcRenderer.removeListener("upload:done", handler); };
    },
    uploadChanges: (id: string) => ipcRenderer.invoke("open:upload", id),
    discardChanges: (id: string) => ipcRenderer.invoke("open:discard", id),
    revealOpened: (id: string) => ipcRenderer.invoke("open:reveal", id),
    onChanged: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on("transfer:changed", handler);
      return () => { ipcRenderer.removeListener("transfer:changed", handler); };
    },
  },
  /** 在系统浏览器中打开服务器上的页面（分享链接、使用文档、管理后台），path 以 / 开头。 */
  openOnServer: (path: string) => ipcRenderer.invoke("shell:open-on-server", path),
});
