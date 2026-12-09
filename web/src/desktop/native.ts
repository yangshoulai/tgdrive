/**
 * 应用外壳的原生接口（desktop/src/preload.cts 暴露的 window.tesseraDesktop）。
 * 只在 web/src/desktop/ 内使用；按 version 做特性检测，兼容较旧的应用外壳（docs/desktop-client-design.md §7.5）。
 * 在普通浏览器里打开 /desktop/ 时没有外壳，各函数退回网页行为，便于调试界面。
 */
import { useEffect, useRef, useState } from "react";

export type NativeMenuEntry = { id: string; label: string; enabled?: boolean; checked?: boolean } | { separator: true };

type Bridge = {
  version: number;
  platform: string;
  pathForFile: (file: File) => string;
  biometric: (reason: string) => Promise<{ ok: boolean; reason?: string }>;
  connect: { get: () => Promise<{ server: string | null }>; open: () => Promise<void> };
  accent?: () => Promise<string | null>;
  onAccent?: (listener: (color: string | null) => void) => () => void;
  contextMenu?: (items: NativeMenuEntry[]) => Promise<string | null>;
  /** 外壳 v15 起：能否连上服务器（§4.9 [2]）。 */
  online?: () => Promise<boolean>;
  onOnline?: (listener: (online: boolean) => void) => () => void;
  reconnect?: () => Promise<void>;
  takeLink?: () => Promise<unknown>;
  takeClipboard?: () => Promise<unknown>;
  onClipboardAvailable?: (listener: () => void) => () => void;
  onLinkAvailable?: (listener: () => void) => () => void;
  pending?: { list: () => Promise<unknown[]>; retry: (id: string) => Promise<void>; discard: (id: string) => Promise<void>;
    onChanged: (listener: (value: { items: unknown[]; applied: boolean }) => void) => () => void };
  onCommand?: (listener: (command: string) => void) => () => void;
  openOnServer?: (path: string) => Promise<void>;
  notify?: (value: { title: string; body?: string; command?: string; kind?: NotifyKind }) => Promise<boolean>;
  /** 外壳 v12 起：应用设置（§6）。 */
  app?: { settings: () => Promise<unknown>; updateSettings: (patch: unknown) => Promise<unknown>; openSettings: (section?: string) => Promise<void>;
    mainCommand: (command: string) => Promise<void>; changeServer: () => Promise<void>; onSettings: (listener: (value: unknown) => void) => () => void;
    /** 外壳 v13 起。 */
    updateState?: () => Promise<unknown>; checkUpdate?: () => Promise<unknown>; openUpdate?: () => Promise<void>; installUpdate?: () => Promise<boolean>; onUpdate?: (listener: (value: unknown) => void) => () => void;
    exportDiagnostics?: () => Promise<boolean>; reset?: () => Promise<boolean> };
  /** 外壳 v8 起：由主进程写剪贴板（窗口不在前台时也能写）。 */
  clipboard?: (text: string) => Promise<void>;
  /** 外壳 v9 起：上报正在播放的曲目（菜单栏的播放控制）。 */
  /** 外壳 v11 起：Touch ID 解锁私密空间。 */
  privateUnlock?: { status: () => Promise<{ supported: boolean; enabled: boolean }>; offer: (password: string) => Promise<boolean>;
    enable: (password: string) => Promise<boolean>; disable: () => Promise<void>; unlock: () => Promise<unknown> };
  /** 外壳 v10 起：视频播放窗口。 */
  openVideo?: (value: { file: unknown; playlist: unknown[] }) => Promise<void>;
  videoPayload?: () => Promise<{ file: unknown; playlist: unknown[] } | null>;
  nowPlaying?: (value: { title: string; artist: string; playing: boolean; canNavigate: boolean } | null) => Promise<void>;
  store?: StoreBridge;
  transfers?: TransferBridge;
};

/** 传输（外壳 v6 起，docs/desktop-client-design.md §7.4）。 */
export type TransferStatus = "listing" | "queued" | "running" | "paused" | "done" | "failed";
export type DownloadTask = {
  id: string; kind: "file" | "folder"; name: string; path: string; status: TransferStatus; target: string | null; bytes: number; size: number;
  files: number; doneFiles: number; failedFiles: number; error: string | null; speed: number; local: boolean; created_at: number; browser?: boolean;
};
export type OpenedFile = { id: string; path: string; name: string; status: "opening" | "open" | "modified" | "uploading"; error: string | null; openedAt: number };
export type TransferSettings = { downloadDir: string; customDir: boolean; askEveryTime: boolean; downloadLimitKiB: number; preventSleep: boolean };
export type UploadTask = {
  id: string; name: string; destination: string; private: boolean; status: "queued" | "running" | "paused" | "done" | "failed"; files: number; doneFiles: number; failedFiles: number;
  instantFiles: number; bytes: number; size: number; speed: number; error: string | null; waitingAccess: boolean; created_at: number; phase: string | null;
};
export type TransferList = { downloads: DownloadTask[]; uploads?: UploadTask[]; opens: OpenedFile[]; settings: TransferSettings & { uploadLimitKiB?: number } };
type TransferBridge = {
  list: () => Promise<TransferList>;
  /** subfolder（外壳 v8 起）：下载位置下的相对子文件夹，由助手指定。 */
  download: (items: { path: string; etag?: string | null; size?: number }[], ask?: boolean, subfolder?: string) => Promise<{ ids: string[]; dir?: string }>;
  pause: (id: string) => Promise<void>;
  resume: (id: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  clear: () => Promise<void>;
  reveal: (id?: string) => Promise<void>;
  open: (id: string) => Promise<void>;
  settings: (patch: Partial<TransferSettings> & { resetDir?: boolean; uploadLimitKiB?: number }) => Promise<TransferList>;
  chooseDir: () => Promise<TransferList>;
  openFile: (item: { path: string; etag: string; size: number; contentType?: string }) => Promise<string>;
  uploadChanges: (id: string) => Promise<void>;
  discardChanges: (id: string) => Promise<void>;
  revealOpened: (id: string) => Promise<void>;
  onChanged: (listener: () => void) => () => void;
  /** 上传（外壳 v7 起）：rest 是没有本机路径、需要网页上传的项目序号。 */
  upload?: (items: { file: File; path: string; public?: boolean }[], destination: string, options?: { share?: string[]; access?: string }) => Promise<{ id: string | null; rest: number[] }>;
  setPrivateAccess?: (access: string) => Promise<void>;
  pauseUpload?: (id: string) => Promise<void>;
  resumeUpload?: (id: string) => Promise<void>;
  cancelUpload?: (id: string) => Promise<void>;
  removeUpload?: (id: string) => Promise<void>;
  clearUploads?: () => Promise<void>;
  onUploaded?: (listener: (file: unknown) => void) => () => void;
};

/** 本机状态（docs/desktop-client-design.md §4.1）：仅云端、本机可用、始终保留；progress 是「始终保留」还没补齐时的进度。 */
export type LocalState = { state: "cloud" | "available" | "pinned"; progress?: number; error?: string };
export type StoreSettings = { autoSave: boolean; capGiB: number; connections: number; location: string | null; privateCopies: boolean };
export type StoreUsage = {
  signedOut?: true; bytes?: number; pinnedBytes?: number; autoBytes?: number; pinnedEntries?: number; autoEntries?: number; pendingBytes?: number;
  capBytes?: number; freeBytes?: number | null; downloading?: number; queued?: number; speed?: number; rules?: { kind: "file" | "folder"; path: string }[];
  /** 私密副本占用：私密空间锁定时为 null。extraBytes：封面与目录记录。 */
  privateBytes?: number | null; extraBytes?: number;
  settings: StoreSettings; location: string; moving: boolean;
};
export type StoreEntry = { path: string; etag: string; size: number; bytes: number; state: "available" | "pinned"; progress: number; usedAt: number; error?: string };
type StoreBridge = {
  states: (items: { path: string; etag?: string | null }[]) => Promise<Record<string, LocalState>>;
  keep: (items: { path: string; etag?: string; size?: number }[]) => Promise<void>;
  release: (paths: string[]) => Promise<void>;
  remove: (items: { path: string; etag?: string | null }[]) => Promise<void>;
  clear: (kind: "auto" | "all") => Promise<void>;
  usage: () => Promise<StoreUsage>;
  entries: () => Promise<StoreEntry[]>;
  /** 目录记录（外壳 v5 起）：打开文件夹时先显示上次的结果。 */
  listing?: (value: { prefix: string; private?: boolean }) => Promise<unknown | null>;
  /** 预读相邻文件的开头（外壳 v5 起）。 */
  prefetch?: (items: { path: string; etag: string; size: number }[]) => Promise<void>;
  settings: (patch: Partial<StoreSettings>) => Promise<StoreUsage>;
  move: () => Promise<StoreUsage | null>;
  resetLocation: () => Promise<StoreUsage>;
  reveal: () => Promise<void>;
  onChanged: (listener: () => void) => () => void;
};

const bridge = (window as unknown as { tesseraDesktop?: Bridge }).tesseraDesktop;

export const isDesktopShell = Boolean(bridge);
export const platform: "mac" | "win" | "other" = bridge?.platform === "darwin" ? "mac" : bridge?.platform === "win32" ? "win" : /Mac/.test(navigator.platform) ? "mac" : "other";
export const isMac = platform === "mac";
/** 快捷键提示按平台显示：macOS「⌘K」，其他系统「Ctrl K」。 */
export const keyHint = (key: string) => isMac ? `⌘${key}` : `Ctrl ${key}`;

/** 服务器的真实地址（不是 tessera.localhost），用于助手的客户端环境与外部链接。 */
export async function serverOrigin(): Promise<string | null> {
  try { return (await bridge?.connect.get())?.server ?? null; } catch { return null; }
}

/** tessera:// 链接（外壳 v15 起，desktop/src/links.ts 已校验过服务器与路径）。 */
export type DesktopLink = { kind: "open"; server: string; path: string } | { kind: "share"; server: string; token: string };
/** 收到链接时调用 handler：页面挂载时取一次（冷启动时链接先于页面到达），之后每次有新链接再取。 */
export function useDesktopLinks(handler: (link: DesktopLink) => void) {
  const current = useRef(handler); current.current = handler;
  useEffect(() => {
    if (!bridge?.takeLink || !bridge.onLinkAvailable) return;
    const take = () => void bridge.takeLink!().then(link => { if (link) current.current(link as DesktopLink); }).catch(() => undefined);
    take();
    return bridge.onLinkAvailable(take);
  }, []);
}
/** 剪贴板里的网址（外壳 v15 起）：窗口回到前台时由主进程在本机检查，direct 表示用户从菜单栏选了「从剪贴板新建离线下载」。 */
export function useClipboardUrl(handler: (value: { url: string; direct: boolean }) => void) {
  const current = useRef(handler); current.current = handler;
  useEffect(() => {
    if (!bridge?.takeClipboard || !bridge.onClipboardAvailable) return;
    const take = () => void bridge.takeClipboard!().then(value => { if (value) current.current(value as { url: string; direct: boolean }); }).catch(() => undefined);
    take();
    return bridge.onClipboardAvailable(take);
  }, []);
}
/** 「拷贝 Tessera 链接」：指向当前服务器上的文件或文件夹。 */
export async function tesseraLink(path: string) {
  const server = await serverOrigin();
  if (!server) throw new Error("还没有连接服务器");
  return `tessera://open?${new URLSearchParams({ server: new URL(server).origin, path })}`;
}

export function openServerSettings() { void bridge?.connect.open(); }

/** 在系统浏览器中打开服务器上的页面（网页端、文档、分享页、管理后台）。 */
export function openOnServer(path: string) {
  if (bridge?.openOnServer) void bridge.openOnServer(path);
  else window.open(path, "_blank", "noopener");
}

/** 原生右键菜单；没有外壳时返回 null，由调用方退回网页菜单。 */
export function nativeMenu(items: NativeMenuEntry[]): Promise<string | null> | null {
  return bridge?.contextMenu ? bridge.contextMenu(items) : null;
}

export function onNativeCommand(listener: (command: string) => void) {
  return bridge?.onCommand?.(listener) ?? (() => undefined);
}

/** 强调色跟随系统：写到根元素的内联样式上，优先于网页令牌里按配色定义的 --accent。 */
export function followSystemAccent() {
  const apply = (color: string | null) => {
    const root = document.documentElement.style;
    // 强调色的几种用法（文字、实底、悬停、淡底、光圈、选中）都从这一个颜色派生；为空时恢复令牌里的 Tessera 橙。
    const derived: [string, string][] = color ? [["--accent", color], ["--accent-fill", color], ["--accent-text", color],
      ["--accent-hover", `color-mix(in srgb, ${color} 88%, black)`], ["--accent-soft", `color-mix(in srgb, ${color} 14%, transparent)`],
      ["--accent-ring", `color-mix(in srgb, ${color} 30%, transparent)`], ["--sel", `color-mix(in srgb, ${color} 11%, transparent)`],
      ["--sel-line", `color-mix(in srgb, ${color} 36%, transparent)`]] : [];
    for (const name of ["--accent", "--accent-fill", "--accent-text", "--accent-hover", "--accent-soft", "--accent-ring", "--sel", "--sel-line"]) root.removeProperty(name);
    for (const [name, value] of derived) root.setProperty(name, value);
  };
  void bridge?.accent?.().then(apply).catch(() => undefined);
  return bridge?.onAccent?.(apply) ?? (() => undefined);
}

/** 明暗跟随系统（M4 在设置窗口加「外观」选项）。 */
export function followSystemTheme() {
  const query = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => { document.documentElement.dataset.theme = query.matches ? "dark" : "light"; };
  apply();
  query.addEventListener("change", apply);
  return () => query.removeEventListener("change", apply);
}

/** 窗口不在前台时发系统通知；窗口在前台时不打扰（页面里已经能看到状态）。command 是点击后执行的菜单命令。 */
export function notifyInBackground(title: string, body: string, command?: string, kind?: NotifyKind) {
  if (document.hasFocus() && !document.hidden) return;
  void bridge?.notify?.({ title, body, command, kind }).catch(() => undefined);
}

/** 应用设置（§6）：通用、外观、通知、私密空间与高级。 */
export type NotifyKind = "transfers" | "offline" | "failures" | "changes" | "assistant";
export type AppSettings = {
  closeToTray: boolean; openAtLogin: boolean; notify: Record<NotifyKind, boolean>; appearance: "system" | "light" | "dark"; accent: "system" | "tessera";
  density: "standard" | "compact"; lockOnSleep: boolean; hardwareAcceleration: boolean; updates: "release" | "prerelease" | "off"; clipboardOffer: boolean;
  platform: string; version: string; biometricSupported: boolean;
};
export type UpdateState = {
  checking: boolean; checkedAt: number | null; error: string | null;
  available: { version: string; url: string; name: string; publishedAt: string | null; prerelease: boolean } | null;
  /** 下载与安装（desktop/src/installer.ts）：manual 表示这份应用不能自动安装，只能打开下载页。 */
  install?: { phase: "idle" | "downloading" | "ready" | "failed" | "manual"; version: string | null; percent: number; error: string | null } | null;
};
export const appSettings = bridge?.app ? {
  get: () => bridge.app!.settings() as Promise<AppSettings>,
  update: (patch: Partial<Omit<AppSettings, "notify">> & { notify?: Partial<Record<NotifyKind, boolean>> }) => bridge.app!.updateSettings(patch) as Promise<AppSettings>,
  open: (section?: string) => bridge.app!.openSettings(section),
  mainCommand: (command: string) => bridge.app!.mainCommand(command),
  changeServer: () => bridge.app!.changeServer(),
  subscribe: (listener: (value: AppSettings) => void) => bridge.app!.onSettings(value => listener(value as AppSettings)),
  updates: bridge.app.updateState ? {
    state: () => bridge.app!.updateState!() as Promise<UpdateState | null>,
    check: () => wrapErrors({ run: bridge.app!.checkUpdate! }).run() as Promise<UpdateState | null>,
    open: () => bridge.app!.openUpdate!(),
    install: bridge.app.installUpdate ? () => wrapErrors({ run: bridge.app!.installUpdate! }).run() as Promise<boolean> : null,
    subscribe: (listener: (value: UpdateState) => void) => bridge.app!.onUpdate!(value => listener(value as UpdateState)),
  } : null,
  exportDiagnostics: bridge.app.exportDiagnostics ? () => wrapErrors({ run: bridge.app!.exportDiagnostics! }).run() : null,
  reset: bridge.app.reset ? () => wrapErrors({ run: bridge.app!.reset! }).run() : null,
} : null;

/** 能否连上服务器（外壳 v15 起；更早的外壳与浏览器里始终为 true）。 */
export function useOnline() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    if (!bridge?.online || !bridge.onOnline) return;
    let active = true;
    void bridge.online().then(value => { if (active) setOnline(value); }).catch(() => undefined);
    const stop = bridge.onOnline(setOnline);
    return () => { active = false; stop(); };
  }, []);
  return online;
}

/** 待同步的操作（外壳 v15 起）：离线时的改名、移动、移到回收站、新建文件夹，联网后按顺序提交。 */
export type PendingItem = { id: string; label: string; status: "queued" | "failed"; error: string | null; created_at: number };
export const pendingSync = bridge?.pending ? wrapErrors(bridge.pending) : null;
/** 当前的待同步操作；onApplied 在有操作提交到服务器后调用（刷新列表）。 */
export function usePending(onApplied?: () => void) {
  const [items, setItems] = useState<PendingItem[]>([]);
  const applied = useRef(onApplied); applied.current = onApplied;
  useEffect(() => {
    if (!bridge?.pending) return;
    let active = true;
    void bridge.pending.list().then(value => { if (active) setItems(value as PendingItem[]); }).catch(() => undefined);
    const stop = bridge.pending.onChanged(value => { setItems(value.items as PendingItem[]); if (value.applied) applied.current?.(); });
    return () => { active = false; stop(); };
  }, []);
  return items;
}

/** 立刻重新探测服务器（离线提示的「重试」）。 */
export function reconnect() { void bridge?.reconnect?.().catch(() => undefined); }

/** Touch ID 解锁私密空间（外壳 v11 起）；没有时为 null。 */
export const biometricUnlock = bridge?.privateUnlock ? wrapErrors(bridge.privateUnlock) : null;

/** 视频播放窗口（外壳 v10 起）；没有时为 null，视频在页面的预览里播放。 */
export const videoWindow = bridge?.openVideo && bridge.videoPayload ? {
  open: (value: { file: unknown; playlist: unknown[] }) => bridge.openVideo!(value),
  payload: () => bridge.videoPayload!(),
} : null;

/** 上报正在播放的曲目；外壳较旧时忽略。 */
export function reportNowPlaying(value: { title: string; artist: string; playing: boolean; canNavigate: boolean } | null) {
  void bridge?.nowPlaying?.(value).catch(() => undefined);
}

/** 写剪贴板：外壳提供时由主进程写入，否则用页面的剪贴板接口。 */
export async function writeClipboard(text: string) {
  if (bridge?.clipboard) {
    try { await bridge.clipboard(text); return; }
    catch (error) { throw new Error(String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "")); }
  }
  await navigator.clipboard.writeText(text);
}

/** 本机存储（外壳 v4 起提供）；在浏览器里打开或外壳较旧时为 null，界面不显示本机状态。 */
export const localStore: StoreBridge | null = bridge?.store ? wrapErrors(bridge.store) : null;

/** 传输（外壳 v6 起）；没有时界面退回浏览器下载。 */
export const transfers: TransferBridge | null = bridge?.transfers ? wrapErrors(bridge.transfers) : null;

/** IPC 抛出的错误带有「Error invoking remote method 'store:keep': Error: 」前缀，只保留给用户看的部分。 */
function wrapErrors<T extends object>(target: T): T {
  const clean = (error: unknown) => new Error(String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
  // 只处理返回 Promise 的方法；onChanged 这类订阅函数原样返回。
  return Object.fromEntries(Object.entries(target).map(([name, run]) => [name, typeof run !== "function" ? run : (...args: unknown[]) => {
    const result = (run as (...values: unknown[]) => unknown)(...args);
    return result instanceof Promise ? result.catch(error => { throw clean(error); }) : result;
  }])) as T;
}
