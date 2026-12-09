// 预加载脚本：只向页面暴露白名单接口 window.tesseraDesktop（docs/desktop-client-design.md §7.7）。
// 沙箱中的预加载脚本必须是 CommonJS，所以用 .cts 编译为 preload.cjs。
// 接口有版本号，桌面界面（web/src/desktop/native.ts）按版本做特性检测；新增接口时提升 version。
import { contextBridge, ipcRenderer, webUtils } from "electron";

type MenuEntry = { id: string; label: string; enabled?: boolean; checked?: boolean; danger?: boolean } | { separator: true };

contextBridge.exposeInMainWorld("tesseraDesktop", {
  version: 15,
  platform: process.platform,
  /** 拖入或选择的文件对应的本机路径；不是本机文件时为空字符串。 */
  pathForFile: (file: File) => webUtils.getPathForFile(file),
  /** 生物识别验证（M0：仅 macOS Touch ID）。 */
  biometric: (reason: string) => ipcRenderer.invoke("biometric", reason) as Promise<{ ok: boolean; reason?: string }>,
  connect: {
    get: () => ipcRenderer.invoke("connect:get"),
    save: (value: unknown) => ipcRenderer.invoke("connect:save", value),
    open: () => ipcRenderer.invoke("connect:open"),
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
  takeLink: () => ipcRenderer.invoke("shell:take-link") as Promise<unknown>,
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
  contextMenu: (items: MenuEntry[]) => ipcRenderer.invoke("shell:context-menu", items) as Promise<string | null>,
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
  // v10：视频播放窗口（§5.5）。openVideo 在主窗口调用；videoPayload 在播放窗口里取要播放的文件。
  openVideo: (value: { file: unknown; playlist: unknown[] }) => ipcRenderer.invoke("video:open", value) as Promise<void>,
  videoPayload: () => ipcRenderer.invoke("video:payload") as Promise<{ file: unknown; playlist: unknown[] } | null>,
  nowPlaying: (value: { title: string; artist: string; playing: boolean; canNavigate: boolean } | null) => ipcRenderer.invoke("player:state", value) as Promise<void>,
  /** 本机存储（v4 起，§7.3.5；v5 加入目录记录 listing 与预读 prefetch）：本机状态、始终保留、移除副本、清理、占用与设置。 */
  store: {
    states: (items: { path: string; etag?: string | null }[]) => ipcRenderer.invoke("store:states", items),
    keep: (items: { path: string; etag?: string; size?: number }[]) => ipcRenderer.invoke("store:keep", items),
    release: (paths: string[]) => ipcRenderer.invoke("store:release", paths),
    remove: (items: { path: string; etag?: string | null }[]) => ipcRenderer.invoke("store:remove", items),
    clear: (kind: "auto" | "all") => ipcRenderer.invoke("store:clear", kind),
    usage: () => ipcRenderer.invoke("store:usage"),
    entries: () => ipcRenderer.invoke("store:entries"),
    listing: (value: { prefix: string; private?: boolean }) => ipcRenderer.invoke("store:listing", value),
    prefetch: (items: { path: string; etag: string; size: number }[]) => ipcRenderer.invoke("store:prefetch", items),
    reveal: () => ipcRenderer.invoke("store:reveal"),
    settings: (patch: Record<string, unknown>) => ipcRenderer.invoke("store:settings", patch),
    move: () => ipcRenderer.invoke("store:move"),
    resetLocation: () => ipcRenderer.invoke("store:reset-location"),
    onChanged: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on("store:changed", handler);
      return () => { ipcRenderer.removeListener("store:changed", handler); };
    },
  },
  /** 传输（v6，§7.4）：下载到文件夹、用本机应用打开与回传。页面只传云端路径，本机路径由主进程决定。 */
  transfers: {
    list: () => ipcRenderer.invoke("transfer:list"),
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
