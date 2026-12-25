/**
 * 应用外壳的原生接口（desktop/src/preload.cts 暴露的 window.tesseraDesktop）。
 * 只在 web/src/desktop/ 内使用；按 version 做特性检测，兼容较旧的应用外壳（docs/desktop-client-design.md §7.5）。
 * 在普通浏览器里打开 /desktop/ 时没有外壳，各函数退回网页行为，便于调试界面。
 */
import { useEffect, useRef, useState } from "react";
import type { DownloadCandidate, FileItem } from "../api";
import type { PreviewAudioControl, PreviewAudioPlayback } from "../preview-modal";
import type { WindowMaximize } from "../ui";
import { accentProperties } from "./accent.js";

/** accelerator：菜单里显示的快捷键（Electron 写法，如 CmdOrCtrl+Backspace），只作提示；submenu：二级菜单，只支持一层。 */
export type NativeMenuEntry = { id: string; label: string; enabled?: boolean; checked?: boolean; accelerator?: string; submenu?: NativeMenuEntry[] } | { separator: true };
type NativeMenuAnchor = { x: number; bottom: number };

/** 主进程最多接收 20000 项。跨进程前就截取当前文件附近的同类项目，避免大目录后半段的文件丢失上下篇。 */
export function previewQueue(files: FileItem[] | undefined, current: FileItem, accepts: (file: FileItem) => boolean) {
  if (!files) return [];
  const limit = 20000;
  const found = files.findIndex(item => item.key === current.key);
  if (found < 0) {
    // 列表在预览打开后被刷新时仍保留当前文件，避免播放器收到一个不包含当前项的队列。
    return [current, ...files.filter(item => item.key !== current.key && accepts(item)).slice(0, limit - 1)];
  }
  const at = found;
  const before: FileItem[] = [], after: FileItem[] = [];
  let left = at - 1, right = at;
  while (before.length + after.length < limit && (left >= 0 || right < files.length)) {
    if (left >= 0 && (right >= files.length || before.length < after.length)) {
      const item = files[left--];
      if (accepts(item)) before.push(item);
    } else {
      const item = files[right++];
      if (accepts(item)) after.push(item);
    }
  }
  return before.reverse().concat(after);
}

export type ImagePayload = { file: FileItem; playlist: FileItem[]; anyFolder?: boolean; canShare?: boolean };
export type DocumentPayload = { file: FileItem; canShare?: boolean; startEditing?: boolean };
type FilePreviewBridge<Payload> = {
  open: (value: Payload) => Promise<void>;
  payload: () => Promise<Payload | null>;
  onPayload: (listener: (value: Payload) => void) => () => void;
  close: () => Promise<void>;
  onHidden?: (listener: (id?: number) => void) => () => void;
  /** v37：图片窗口提交空画布后，把本次隐藏的编号交还主进程。 */
  cleared?: (id: number) => Promise<void>;
  /** 外壳 v33 起（文档窗口）：窗口的关闭按钮先交给页面，处理完未保存的编辑再调 close() 隐藏。 */
  onCloseRequest?: (listener: () => void) => () => void;
};
export type MusicPayload = { file: FileItem; playlist: FileItem[]; playlistLabel?: string; anyFolder?: boolean };
export type MusicPlayback = PreviewAudioPlayback;
/** floating：外壳 v26 起，小播放器弹出成了置顶小窗，工作区里不再显示。 */
export type MusicWindowState = { minimized: boolean; floating?: boolean; playback: MusicPlayback | null };
export type MusicControl = PreviewAudioControl;
type MusicBridge = {
  open: (value: MusicPayload) => Promise<void>;
  payload: () => Promise<MusicPayload | null>;
  onPayload: (listener: (value: MusicPayload) => void) => () => void;
  /** v33：窗口常驻，关闭时收到（卸下播放器）。 */
  onHidden?: (listener: () => void) => () => void;
  state: () => Promise<MusicWindowState | null>;
  onState: (listener: (value: MusicWindowState | null) => void) => () => void;
  show: () => Promise<void>;
  close: () => Promise<void>;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  /** 外壳 v26 起：弹出成置顶小窗、从小窗放回主窗口。 */
  float?: () => Promise<void>;
  /** 外壳 v43 起：使用系统菜单控制同一播放会话。 */
  toTray?: () => Promise<void>;
  dock?: () => Promise<void>;
  control: (value: MusicControl) => Promise<void>;
  onControl: (listener: (value: MusicControl) => void) => () => void;
  report: (value: MusicPlayback | null) => Promise<void>;
};

export type SavedAccount = { id: number; username: string; name: string; active: boolean; signedIn: boolean };
type AccountBridge = { list: () => Promise<SavedAccount[]>; switch: (id: number | null) => Promise<void>; remove: (id: number) => Promise<void> };

type Bridge = {
  version: number;
  accounts?: AccountBridge;
  copyExternalLink?: (key: string, format: "direct" | "markdown") => Promise<void>;
  platform: string;
  pathForFile: (file: File) => string;
  biometric: (reason: string) => Promise<{ ok: boolean; reason?: string }>;
  connect: { get: () => Promise<{ server: string | null }>; open: () => Promise<void> };
  accent?: () => Promise<string | null>;
  onAccent?: (listener: (color: string | null) => void) => () => void;
  contextMenu?: (items: NativeMenuEntry[], anchor?: NativeMenuAnchor) => Promise<string | null>;
  /** 外壳 v15 起：能否连上服务器（§4.9 [2]）。 */
  online?: () => Promise<boolean>;
  onOnline?: (listener: (online: boolean) => void) => () => void;
  reconnect?: () => Promise<void>;
  takeLink?: (supportsDownloadHandoff?: boolean) => Promise<unknown>;
  takeClipboard?: () => Promise<unknown>;
  onClipboardAvailable?: (listener: () => void) => () => void;
  onLinkAvailable?: (listener: () => void) => () => void;
  pending?: { list: () => Promise<unknown[]>; retry: (id: string) => Promise<void>; discard: (id: string) => Promise<void>;
    onChanged: (listener: (value: { items: unknown[]; applied: boolean }) => void) => () => void };
  onCommand?: (listener: (command: string) => void) => () => void;
  openOnServer?: (path: string) => Promise<void>;
  notify?: (value: { title: string; body?: string; command?: string; kind?: NotifyKind }) => Promise<boolean>;
  /** 外壳 v12 起：应用设置（§6）。 */
  app?: { reportCovers?: (sample: NonNullable<PerformanceSample["covers"]>) => void; performance?: () => Promise<PerformanceSample>; resourceUsage?: () => Promise<ResourceUsage | null>;
    memoryDetails?: () => Promise<MemoryDetails | null>; releaseMemory?: () => Promise<number>;
    settings: () => Promise<unknown>; updateSettings: (patch: unknown) => Promise<unknown>; openSettings: (section?: string) => Promise<void>;
    mainCommand: (command: string) => Promise<void>; changeServer: () => Promise<void>; onSettings: (listener: (value: unknown) => void) => () => void;
    /** 外壳 v13 起。 */
    updateState?: () => Promise<unknown>; checkUpdate?: () => Promise<unknown>; openUpdate?: () => Promise<void>; installUpdate?: () => Promise<boolean>; onUpdate?: (listener: (value: unknown) => void) => () => void;
    exportDiagnostics?: () => Promise<boolean>; reset?: () => Promise<boolean>;
    /** 外壳 v30 起：网络代理。 */
    proxy?: () => Promise<unknown>; saveProxy?: (value: unknown) => Promise<unknown>;
    /** 外壳 v31 起：平台账号。 */
    platformLogins?: () => Promise<unknown>; savePlatformLogin?: (site: string, text: string) => Promise<unknown>;
    clearPlatformLogin?: (site: string) => Promise<unknown>; platformLogin?: (site: string) => Promise<unknown> };
  /** 外壳 v8 起：由主进程写剪贴板（窗口不在前台时也能写）。 */
  clipboard?: (text: string) => Promise<void>;
  /** 外壳 v9 起：上报正在播放的曲目（菜单栏的播放控制）。 */
  /** 外壳 v11 起：Touch ID 解锁私密空间。 */
  privateUnlock?: { status: () => Promise<{ supported: boolean; enabled: boolean }>; offer: (password: string) => Promise<boolean>;
    enable: (password: string) => Promise<boolean>; disable: () => Promise<void>; unlock: () => Promise<unknown> };
  /** 外壳 v10 起：视频播放窗口。 */
  openVideo?: (value: { file: unknown; playlist: unknown[]; sampleToken?: string }) => Promise<void>;
  videoPayload?: () => Promise<{ file: unknown; playlist: unknown[]; sampleToken?: string } | null>;
  videoSample?: (value: unknown) => Promise<boolean>;
  onVideoSample?: (listener: (value: unknown) => void) => () => void;
  /** 外壳 v22 起：只允许播放窗口上报画面的显示尺寸。 */
  fitVideoWindow?: (size: { width: number; height: number }) => Promise<void>;
  onVideoPayload?: (listener: (value: { file: unknown; playlist: unknown[] }) => void) => () => void;
  onVideoHidden?: (listener: () => void) => () => void;
  closeVideo?: () => Promise<void>;
  /** 外壳 v23 起：独立音乐播放器及主窗口迷你控件。 */
  music?: MusicBridge;
  /** 外壳 v24 起：独立图片查看器。 */
  image?: FilePreviewBridge<ImagePayload>;
  /** 外壳 v25 起：独立文档查看器。 */
  document?: FilePreviewBridge<DocumentPayload>;
  /** 外壳 v34 起：独立图片、文档与视频窗口的最大化和还原。 */
  filePreview?: WindowMaximize;
  nowPlaying?: (value: { title: string; artist: string; playing: boolean; canNavigate: boolean; audio?: boolean } | null) => Promise<void>;
  smartIndex?: (value: {csrf:string;bucket:number;op:string;value?:unknown;confirmed?:boolean}) => Promise<unknown>;
  /** 外壳 v52 起：智能索引总开关，返回开关的最终状态。v54 起设置页面自己确认后传 confirmed，省略时主进程弹系统对话框。 */
  smartIndexEnable?: (on: boolean, confirmed?: { wipe?: boolean }) => Promise<boolean>;
  /** 外壳 v63 起：文件夹同步（实验功能）。 */
  folderSync?: SyncBridge;
  onIndexUpdated?: (fn:()=>void) => ()=>void;
  onIndexReset?: (fn:()=>void) => ()=>void;
  assistantLocal?: (request: { csrf: string; bucket: number; op: string; args: Record<string, unknown> }) => Promise<unknown>;
  store?: StoreBridge;
  transfers?: TransferBridge;
};

/** 传输（外壳 v6 起，docs/desktop-client-design.md §7.4）。 */
export type TransferStatus = "listing" | "queued" | "running" | "paused" | "done" | "failed";
export type DownloadTask = {
  id: string; kind: "file" | "folder"; name: string; path: string; status: TransferStatus; target: string | null; bytes: number; size: number;
  files: number; doneFiles: number; failedFiles: number; error: string | null; speed: number; local: boolean; created_at: number; browser?: boolean; resumable?: boolean; locked?: boolean;
};
export type OpenedFile = { encrypted?: boolean; id: string; path: string; name: string; status: "opening" | "open" | "modified" | "uploading"; error: string | null; openedAt: number };
export type TransferSettings = { downloadDir: string; customDir: boolean; askEveryTime: boolean; downloadLimitKiB: number; preventSleep: boolean };
export type UploadTask = {
  id: string; name: string; destination: string; private: boolean; status: "queued" | "running" | "paused" | "done" | "failed"; files: number; doneFiles: number; failedFiles: number;
  instantFiles: number; bytes: number; size: number; speed: number; error: string | null; waitingAccess: boolean; created_at: number; phase: string | null;
};
/** 本机下载任务（外壳 v29 起，docs/desktop-client-design.md §7.9）。 */
export type FetchTask = {
  id: string; kind: "http" | "hls" | "platform" | "magnet" | "remux"; site: "x" | "youtube" | null; name: string; destination: string; target: string | null; private: boolean;
  status: "queued" | "running" | "uploading" | "paused" | "done" | "failed"; phase: "downloading" | "muxing" | "preparing" | "uploading" | "unchanged" | null;
  bytes: number; size: number | null; percent: number | null; speed: number; error: string | null; source_host: string; waitingAccess: boolean;
  /** 运行中的状态说明（磁力任务：正在连接节点、等待重连等）；旧外壳没有。 */
  detail?: string | null;
  created_at: number; finished_at: number | null;
};
export type FetchCandidate = DownloadCandidate;
export type FetchPage = { tasks: FetchTask[]; total: number; counts: Record<"active" | "failed" | "stopped" | "completed", number> };
type FetchBridge = {
  search?: (value: { offset: number; limit: number; sort: string; filter: string; query: string; type: string; unlocked: boolean }) => Promise<FetchPage>;
  onChanged?: (listener: () => void) => () => void;
  page?: (value: { offset: number; limit: number; sort: string; filter: string; after?: string }) => Promise<FetchPage>;
  parse: (input: string, type: "auto" | "http" | "hls" | "x" | "youtube", cookies?: string) => Promise<{ candidates: FetchCandidate[]; server?: "platform" | "images" }>;
  add: (items: { ticket: string; name?: string }[], destination: string, access?: string | null) => Promise<{ ids: string[] }>;
  control: (id: string, action: "pause" | "resume" | "cancel" | "remove") => Promise<void>;
  /** preload v50：优化视频（分段或分块 MP4 转成普通 MP4 后以新版本覆盖原文件，旧版本进回收站）。 */
  remux?: (items: { path: string; etag: string; size: number; type?: string | null }[]) => Promise<{ ids: string[] }>;
  clear: () => Promise<void>;
  magnet?: {
    parse: (input: string) => Promise<MagnetParsed>;
    select: (id: string, indexes: number[], destination: string, access?: string | null) => Promise<{ ids: string[] }>;
    cancel: () => Promise<void>;
    onProgress?: (listener: (value: MagnetProgress) => void) => () => void;
    route?: () => Promise<MagnetRoute>;
  };
};
export type MagnetParsed = { id: string; name?: string; size?: number; via?: string; files: { index: number; path: string; type: string; size: number }[] };
export type MagnetProgress = { stage: "trackers" | "peers" | "metadata"; trackers: { total: number; ok: number; failed: number }; peers: number; via: string };
/** 磁力下载当前的网络线路：经代理（label 为代理地址）、直接连接，或无法连接（message 为原因）。 */
export type MagnetRoute = { mode: "proxy"; label: string } | { mode: "direct" } | { mode: "blocked"; message: string };
export type TransferList = { downloads: DownloadTask[]; uploads?: UploadTask[]; opens: OpenedFile[]; fetches?: FetchTask[]; settings: TransferSettings & { uploadLimitKiB?: number } };
/** rates：当前上传、下载速度（字节/秒，下载含下载任务），旧版外壳没有。 */
/** 网络活动：按用途的速度（字节/秒）与进行中的请求数；桌面版 1.0.0-beta.51 起。 */
export type TrafficUse = "preview" | "cover" | "covers" | "browse" | "save" | "sync" | "upload" | "download" | "fetch" | "assistant" | "index" | "model" | "other";
export type TrafficItem = { category: TrafficUse; download: number; upload: number; active: number };
export type TransferActivity = { downloads: number; uploads: number; fetches: number; modified: number; rates?: { download: number; upload: number }; traffic?: TrafficItem[] };
export type HistoryPage = { page: number; total: number; rows: (DownloadTask | UploadTask)[]; retryable: number;
  counts: Record<"all" | "attention" | "active" | "done", number> };
type TransferBridge = {
  history?: (q: { upload: boolean; page: number; size: number; group: string; type: string; query: string;
    sort: { key: string; desc: boolean } | null; unlocked: boolean }) => Promise<HistoryPage>;
  prioritize?: (kind: "upload" | "download" | "fetch", id: string) => Promise<void>;
  retryFailed?: (kind: "downloads" | "uploads") => Promise<void>;
  list: (view?: "transfers" | "overview") => Promise<TransferList>;
  /** allUses：同时返回后来增加的用途，旧外壳忽略这个参数。 */
  activity?: (allUses?: boolean) => Promise<TransferActivity>;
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
  fetch?: FetchBridge;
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
export type DiskKind = "logs" | "browser" | "temporary" | "updates" | "covers" | "auto";
export type DiskUsage = Record<DiskKind | "pinned" | "listings" | "transfers" | "working" | "drafts" | "offline" | "other", number>
  /** 智能索引与知识库、本机模型；旧版外壳没有。 */
  & { index?: number; models?: number }
  & { token: string; sampledAt: number; privateUnlocked: boolean };
export type StoragePageData = {
  items: StoreEntry[]; page: number; total: number;
  counts: { all: number; pinned: number; available: number; saving: number; plainBytes: number; secret: number };
};
type StoreBridge = {
  syncRules?: () => Promise<number>;
  disk?: {
    (action: "scan"): Promise<DiskUsage>;
    (action: "cached"): Promise<DiskUsage | null>;
    (action: "clean", value: { token: string; kinds: DiskKind[] }): Promise<DiskUsage>;
    (action: "manage", value: "storage" | "downloads" | "opened" | "uploads"): Promise<void>;
  };
  states: (items: { path: string; etag?: string | null }[]) => Promise<Record<string, LocalState>>;
  keep: (items: { path: string; etag?: string; size?: number }[]) => Promise<void>;
  release: (paths: string[]) => Promise<void>;
  remove: (items: { path: string; etag?: string | null }[]) => Promise<void>;
  clear: (kind: "auto" | "all") => Promise<void>;
  usage: (summary?: boolean) => Promise<StoreUsage>;
  entries: () => Promise<StoreEntry[]>;
  page?: (query: { page: number; size: number; filter: string; query: string; type: string; includePrivate: boolean;
    sort: { key: "name" | "status" | "size" | "time"; desc: boolean } | null }) => Promise<StoragePageData>;
  /** 目录记录（外壳 v5 起）：打开文件夹时先显示上次的结果。 */
  listing?: (value: { prefix: string; private?: boolean }) => Promise<unknown | null>;
  /** 预读相邻文件的开头（外壳 v5 起）。 */
  prefetch?: (items: { path: string; etag: string; size: number }[]) => Promise<void>;
  settings: (patch: Partial<StoreSettings>) => Promise<StoreUsage>;
  move: () => Promise<StoreUsage | null>;
  resetLocation: () => Promise<StoreUsage>;
  reveal: () => Promise<void>;
  onChanged: (listener: (kind?: "progress" | "entries" | "rules" | "scope") => void) => () => void;
};

const bridge = (window as unknown as { tesseraDesktop?: Bridge }).tesseraDesktop;

export const isDesktopShell = Boolean(bridge);
/**
 * 桌面界面支持的最低外壳（preload）版本（docs/desktop-client-design.md §8）：v34 对应桌面版 1.0.0-beta.20。
 * 更早的外壳只显示更新提示，界面里不再保留更早版本的兼容分支。提升时同步更新文档与更新记录。
 */
export const MIN_SHELL_VERSION = 34;
export const MIN_SHELL_RELEASE = "1.0.0-beta.20";
export const shellOutdated = Boolean(bridge && bridge.version < MIN_SHELL_VERSION);
/** 知识库（外壳 v55 起）：smart-index:request 的 knowledge* 操作。 */
/** 助手查询本机内容直接返回片段，正常模式每个对话只确认一次；更早的外壳每次确认。 */
export const supportsLocalSearch = !!bridge?.smartIndex && bridge.version >= 56;
/** 外壳 v57 起：⌘K 搜索内容、检索结果排序与按时间筛选、知识库里内容相近的文件。 */
export const supportsQuickSearch = !!bridge?.smartIndex && bridge.version >= 57;
/** 外壳 v58 起：文件信息里的索引状态、把文件夹加入分析范围。 */
export const supportsIndexMetrics = !!bridge?.smartIndex && bridge.version >= 61;
export const supportsIndexSearch = !!bridge?.smartIndex && bridge.version >= 60;
export const supportsIndexInfo = !!bridge?.smartIndex && bridge.version >= 58;
export const supportsKnowledge = !!bridge?.smartIndex && bridge.version >= 55;
/** 外壳 v54 起：智能索引开关、分析范围、模型与清除数据的确认框由设置页面显示。 */
export const supportsIndexConfirm = !!bridge && bridge.version >= 54;
export const supportsIndexCover = !!bridge && bridge.version >= 53;
export const supportsLocalCover = Boolean(bridge?.store && bridge.version >= 36);
export const platform: "mac" | "win" | "other" = bridge?.platform === "darwin" ? "mac" : bridge?.platform === "win32" ? "win" : /Mac/.test(navigator.platform) ? "mac" : "other";
export const isMac = platform === "mac";
/** 本机文件在系统文件管理器中显示（用词表见 docs/agents/frontend.md）。 */
export const revealLabel = isMac ? "在访达中显示" : "在资源管理器中显示";

type MenuItemLike = { id: string; label: string };
/** 右键菜单按固定分组排列（desktop/DESIGN.md「右键菜单」：打开、获取、编辑、整理、共享、本机、其他、危险）：
 *  组之间自动加分隔线，假值项与空组去掉。 */
export function menuGroups<T extends MenuItemLike>(...groups: (T | false | null | undefined | "" | 0)[][]): (T | { separator: true })[] {
  const result: (T | { separator: true })[] = [];
  for (const group of groups) {
    const items = group.filter((item): item is T => Boolean(item));
    if (!items.length) continue;
    if (result.length) result.push({ separator: true });
    result.push(...items);
  }
  return result;
}
/** 快捷键提示按平台显示：macOS「⌘K」，其他系统「Ctrl K」。 */
export const keyHint = (key: string) => isMac ? `⌘${key}` : `Ctrl ${key}`;

/** 服务器的真实地址（不是 tessera.localhost），用于助手的客户端环境与外部链接。 */
export async function serverOrigin(): Promise<string | null> {
  try { return (await bridge?.connect.get())?.server ?? null; } catch { return null; }
}

/** tessera:// 链接（外壳 v15 起，desktop/src/links.ts 已校验过服务器与路径）。 */
export type DesktopLink = { kind: "open"; server: string; path: string } | { kind: "share"; server: string; token: string } | { kind: "conversation"; id: string }
  | { kind: "download"; server: string; input: string; path: string; private: boolean; cookies?: string; handoff?: true };
/** 收到链接时调用 handler：页面挂载时取一次（冷启动时链接先于页面到达），之后每次有新链接再取。 */
export function useDesktopLinks(handler: (link: DesktopLink) => void) {
  const current = useRef(handler); current.current = handler;
  useEffect(() => {
    if (!bridge?.takeLink || !bridge.onLinkAvailable) return;
    const take = () => void bridge.takeLink!(true).then(link => { if (link) current.current(link as DesktopLink); }).catch(() => undefined);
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
/** 「复制应用内链接」：指向当前服务器上的文件或文件夹。 */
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
export function nativeMenu(items: NativeMenuEntry[], anchor?: NativeMenuAnchor): Promise<string | null> | null {
  if (!bridge?.contextMenu) return null;
  // 外壳 v48 之前不认识二级菜单：把子项平铺回原位置，前后加分隔线。
  return bridge.contextMenu(bridge.version >= 48 ? items : flattenMenu(items), anchor);
}
export function flattenMenu(items: NativeMenuEntry[]): NativeMenuEntry[] {
  const flat: NativeMenuEntry[] = [];
  const separate = () => { if (flat.length && !("separator" in flat[flat.length - 1])) flat.push({ separator: true }); };
  for (const item of items) {
    if ("separator" in item) { separate(); continue; }
    if (!item.submenu) { flat.push(item); continue; }
    separate();
    flat.push(...item.submenu.filter(child => !("separator" in child)));
    separate();
  }
  while (flat.length && "separator" in flat[flat.length - 1]) flat.pop();
  return flat;
}

export function onNativeCommand(listener: (command: string) => void) {
  return bridge?.onCommand?.(listener) ?? (() => undefined);
}

type AccountEvent = "signed-in" | "signed-out" | "profile-changed";
const ACCOUNT_CHANNEL = "tessera-desktop-account";

/** 窗口之间只广播变更信号，会话由各自通过服务器读取。 */
export function announceAccountChange(event: AccountEvent) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(ACCOUNT_CHANNEL);
  channel.postMessage(event);
  channel.close();
}

export function onAccountChange(listener: (event: AccountEvent) => void) {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  const channel = new BroadcastChannel(ACCOUNT_CHANNEL);
  channel.onmessage = ({ data }) => {
    if (data === "signed-in" || data === "signed-out" || data === "profile-changed") listener(data);
  };
  return () => channel.close();
}

export function openAccountConversation(id: string) {
  if (bridge?.app) void bridge.app.mainCommand(`open:conversation:${id}`);
  else openOnServer(`/?view=assistant&c=${encodeURIComponent(id)}`);
}

/** 系统强调色保留原色相，文字、实底前景与媒体进度分别取可读的颜色。 */
export function followSystemAccent() {
  let updated = false, active = true;
  const apply = (color: string | null) => {
    const root = document.documentElement.style;
    for (const [name, value] of accentProperties(color)) root.setProperty(name, value);
  };
  const stop = bridge?.onAccent?.(color => { updated = true; apply(color); });
  const readAccent = bridge?.accent;
  if (readAccent) void (async () => {
    let color = await readAccent();
    if (!active) return;
    // 桌面界面由服务器提供，可能先于 Electron 外壳更新。旧外壳仍需切换到系统强调色。
    if (color === null && bridge?.app) {
      const legacy = await bridge.app.settings() as { accent?: unknown } | null;
      if (!active) return;
      if (legacy?.accent === "tessera") {
        await bridge.app.updateSettings({ accent: "system" });
        color = await readAccent();
      }
    }
    if (active && !updated) apply(color);
  })().catch(() => undefined);
  return () => { active = false; stop?.(); };
}

/** 外壳 v62 起，Windows 文档窗口的原生按钮跟随主题。更早的外壳固定画浅色按钮，这个窗口仍用深色，按钮才看得见。 */
const fixedDarkWindow = platform === "win" && !!bridge && bridge.version < 62 && new URLSearchParams(window.location.search).get("window") === "document";

/** 明暗由桌面设置决定，跟随系统时才使用系统配色。 */
export function followSystemTheme() {
  const query = matchMedia("(prefers-color-scheme: dark)");
  let appearance: AppSettings["appearance"] = "system";
  let updated = false, active = true;
  const apply = () => {
    document.documentElement.dataset.theme = fixedDarkWindow ? "dark" : appearance === "system" ? (query.matches ? "dark" : "light") : appearance;
  };
  apply();
  query.addEventListener("change", apply);
  window.addEventListener("focus", apply);
  const unsubscribe = appSettings?.subscribe(settings => { updated = true; appearance = settings.appearance; apply(); });
  void appSettings?.get().then(settings => {
    if (active && !updated) { appearance = settings.appearance; apply(); }
  }).catch(() => undefined);
  return () => {
    active = false;
    unsubscribe?.();
    query.removeEventListener("change", apply);
    window.removeEventListener("focus", apply);
  };
}

/**
 * 窗口不在前台时在根元素上加 data-window-inactive，选中行随之变灰（同访达）。
 * 焦点移进预览的 iframe 时窗口也会收到 blur，所以等一拍再用 document.hasFocus() 判断。
 */
export function followWindowFocus() {
  let timer = 0;
  const apply = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => document.documentElement.toggleAttribute("data-window-inactive", !document.hasFocus()), 0);
  };
  apply();
  window.addEventListener("focus", apply);
  window.addEventListener("blur", apply);
  return () => {
    window.clearTimeout(timer);
    window.removeEventListener("focus", apply);
    window.removeEventListener("blur", apply);
    document.documentElement.removeAttribute("data-window-inactive");
  };
}

/** 窗口不在前台时发系统通知；窗口在前台时不打扰（页面里已经能看到状态）。command 是点击后执行的菜单命令。 */
export function notifyInBackground(title: string, body: string, command?: string, kind?: NotifyKind) {
  if (document.hasFocus() && !document.hidden) return;
  void bridge?.notify?.({ title, body, command, kind }).catch(() => undefined);
}

/** 应用设置（§6）：通用、外观、通知、私密空间与高级。 */
export type NotifyKind = "transfers" | "offline" | "failures" | "changes" | "assistant";
export type PerformanceSample = ResourceUsage & {
  stalls: { at: number; duration: number; kind: string }[];
  covers: { reading: number; waiting: number; painting: number } | null;
  disk: number[]; rates: { download: number; upload: number }; active: number; longest: number; mainDelay: number; slow: number[];
  reads: Record<"hit" | "partial" | "remote" | "offline" | "failed", number>;
  times: Record<"image" | "video" | "directory" | "content" | "cover", { count: number; median: number | null; p95: number | null }>;
};
export type ResourceUsage = { cpu: number; memoryBytes: number };
export type MemoryDetails = ResourceUsage & {
  rows: { kinds: string[]; idle: boolean; bytes: number }[]; idleCount: number;
  resources: { images: number; scripts: number; styles: number; other: number };
};
export type AppSettings = {
  closeToTray: boolean; openAtLogin: boolean; notify: Record<NotifyKind, boolean>; appearance: "system" | "light" | "dark";
  density: "standard" | "compact"; lockOnSleep: boolean; hardwareAcceleration: boolean; updates: "release" | "prerelease" | "off"; clipboardOffer: boolean; showResourceUsage?: boolean;
  /** 磁力下载的连接方式（外壳 v49 起）：proxy 只经代理，direct 允许直接连接。 */
  magnetNetwork?: "proxy" | "direct";
  /** 智能索引总开关（外壳 v52 起，按设备，默认关闭）。只读：开关经 smartIndexEnable。 */
  smartIndex?: boolean;
  /** 文件夹同步（外壳 v63 起，实验功能，按设备，默认关闭）。 */
  folderSync?: boolean;
  platform: string; version: string; biometricSupported: boolean;
  externalFolder?: string | null;
  imageHost: { types?: string[]; monitor: boolean; folder: string | null; shareToken: string | null; maxItems: number; linkFormat: "direct" | "markdown" };
};
export type UpdateState = {
  checking: boolean; checkedAt: number | null; error: string | null;
  available: { version: string; url: string; name: string; publishedAt: string | null; prerelease: boolean } | null;
  /** 下载与安装（desktop/src/installer.ts）：manual 表示这份应用不能自动安装，只能打开下载页。 */
  install?: { phase: "idle" | "downloading" | "ready" | "failed" | "manual"; version: string | null; percent: number; error: string | null } | null;
};
export const copyExternalLink = bridge?.copyExternalLink ? wrapErrors({ copy: bridge.copyExternalLink }).copy : null;
export const appSettings = bridge?.app ? {
  imageHostAvailable: bridge.version >= 46,
  performance: bridge.app.performance,
  reportCovers: bridge.app.reportCovers,
  resourceUsage: bridge.app.resourceUsage,
  memoryDetails: bridge.app.memoryDetails,
  releaseMemory: bridge.app.releaseMemory,
  get: () => bridge.app!.settings() as Promise<AppSettings>,
  update: (patch: Partial<Omit<AppSettings, "notify" | "imageHost">> & { imageHost?: Partial<AppSettings["imageHost"]>; notify?: Partial<Record<NotifyKind, boolean>> }) => bridge.app!.updateSettings(patch) as Promise<AppSettings>,
  open: (section?: string) => bridge.app!.openSettings(section),
  mainCommand: (command: string) => bridge.app!.mainCommand(command),
  changeServer: () => bridge.app!.changeServer(),
  subscribe: (listener: (value: AppSettings) => void) => bridge.app!.onSettings(value => listener(value as AppSettings)),
  updates: bridge.app.updateState ? {
    state: () => bridge.app!.updateState!() as Promise<UpdateState | null>,
    check: () => wrapErrors({ run: bridge.app!.checkUpdate! }).run() as Promise<UpdateState | null>,
    open: () => bridge.app!.openUpdate!(),
    install: bridge.app.installUpdate ? () => wrapErrors({ run: bridge.app!.installUpdate! }).run() as Promise<boolean> : null,
    subscribe: (listener: (value: UpdateState) => void) => bridge.app!.onUpdate?.(value => listener(value as UpdateState)) ?? (() => undefined),
  } : null,
  exportDiagnostics: bridge.app.exportDiagnostics ? () => wrapErrors({ run: bridge.app!.exportDiagnostics! }).run() : null,
  reset: bridge.app.reset ? () => wrapErrors({ run: bridge.app!.reset! }).run() : null,
  /** 网络代理（外壳 v30 起；更早的外壳只能在「编辑连接」里设置）。 */
  proxy: bridge.app.proxy && bridge.app.saveProxy ? {
    get: () => bridge.app!.proxy!() as Promise<ProxySettings>,
    save: (value: ProxyInput) => wrapErrors({ run: bridge.app!.saveProxy! }).run(value) as Promise<ProxySettings>,
  } : null,
  /** 平台账号（外壳 v31 起）：本机解析 X、YouTube 需要登录时使用。 */
  platforms: bridge.app.platformLogins && bridge.app.savePlatformLogin && bridge.app.clearPlatformLogin && bridge.app.platformLogin ? {
    list: () => bridge.app!.platformLogins!() as Promise<PlatformLogin[]>,
    save: (site: PlatformSite, text: string) => wrapErrors({ run: bridge.app!.savePlatformLogin! }).run(site, text) as Promise<PlatformLogin[]>,
    clear: (site: PlatformSite) => wrapErrors({ run: bridge.app!.clearPlatformLogin! }).run(site) as Promise<PlatformLogin[]>,
    login: (site: PlatformSite) => wrapErrors({ run: bridge.app!.platformLogin! }).run(site) as Promise<PlatformLogin[]>,
  } : null,
} : null;

export type PlatformSite = "x" | "youtube";
/** source：saved 下载任务里提供后记住，import 在设置里导入，login 在应用内登录。 */
export type PlatformLogin = { site: PlatformSite; source: "saved" | "import" | "login"; updated: number };

/** 网络代理：跟随系统、直接连接，或手动代理（rules 为 Chromium 代理规则，如 http://主机:端口、socks5://主机:端口）。 */
export type ProxySettings = { mode: "system" } | { mode: "direct" } | { mode: "fixed"; rules: string; bypass?: string; username?: string; hasPassword?: boolean };
/** 保存时的输入：手动代理可附密码；留空且账号不变时沿用已保存的密码。 */
export type ProxyInput = { mode: "system" } | { mode: "direct" } | { mode: "fixed"; rules: string; bypass: string; username: string; password: string };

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
export const onVideoSample = bridge?.onVideoSample;
export const videoWindow = bridge?.openVideo && bridge.videoPayload ? {
  open: (value: { file: unknown; playlist: unknown[]; sampleToken?: string }) => bridge.openVideo!(value),
  sample: (value: unknown) => bridge.videoSample?.(value) ?? Promise.resolve(false),
  onSample: bridge.onVideoSample ? (listener: (value: unknown) => void) => bridge.onVideoSample!(listener) : null,
  payload: () => bridge.videoPayload!(),
  fit: (size: { width: number; height: number }) => { void bridge.fitVideoWindow?.(size).catch(() => undefined); },
  /** v33：常驻的播放窗口收到要播放的文件（替换当前的）、被关闭（隐藏）。 */
  onPayload: bridge.onVideoPayload ? (listener: (value: { file: unknown; playlist: unknown[] }) => void) => bridge.onVideoPayload!(listener) : null,
  onHidden: bridge.onVideoHidden ? (listener: () => void) => bridge.onVideoHidden!(listener) : null,
  /** 关闭播放窗口：交给主进程隐藏并按空闲时间回收；主进程拒绝时直接关闭。 */
  close: () => { void bridge.closeVideo!().catch(() => window.close()); },
} : null;

export const fileWindowMaximize = bridge?.filePreview ?? null;

/** 独立图片查看器。旧外壳继续在工作区内打开完整预览。 */
export const imageWindow = bridge?.image ? {
  ...bridge.image,
  close: () => { void bridge.image!.close().catch(() => undefined); },
} : null;

/** v27：图片窗口也能打开私密空间的图片（窗口自己向服务器取授权，锁定时关闭）。旧外壳仍在工作区内预览私密图片。 */
export const imageWindowPrivate = Boolean(bridge?.image);
/** v33：视频播放窗口也能播放私密空间的视频（同样由窗口自己取授权，锁定、睡眠锁定、退出登录时关闭）。 */
export const videoWindowPrivate = Boolean(bridge?.openVideo);

/** 独立文档查看器。旧外壳继续在工作区内打开完整预览。 */
export const documentWindow = bridge?.document ? {
  ...bridge.document,
  close: () => { void bridge.document!.close().catch(() => undefined); },
} : null;

/** 独立音乐播放器。旧外壳继续使用主窗口中的播放器。 */
export const musicWindow = bridge?.music ? {
  open: bridge.music.open,
  payload: bridge.music.payload,
  onPayload: bridge.music.onPayload,
  onHidden: bridge.music.onHidden ?? null,
  state: bridge.music.state,
  onState: bridge.music.onState,
  onControl: bridge.music.onControl,
  show: () => { void bridge.music!.show().catch(() => undefined); },
  close: () => { void bridge.music!.close().catch(() => undefined); },
  minimize: () => { void bridge.music!.minimize().catch(() => undefined); },
  // 沿用音乐窗口的切换通道，让旧版外壳也能使用按钮。
  toggleMaximize: () => bridge.music!.toggleMaximize(),
  onMaximized: fileWindowMaximize?.onMaximized,
  float: bridge.music.float ? () => { void bridge.music!.float!().catch(() => undefined); } : null,
  toTray: bridge.music.toTray ? () => { void bridge.music!.toTray!().catch(() => undefined); } : null,
  dock: bridge.music.dock ? () => { void bridge.music!.dock!().catch(() => undefined); } : null,
  control: (value: MusicControl) => { void bridge.music!.control(value).catch(() => undefined); },
  report: (value: MusicPlayback | null) => { void bridge.music!.report(value).catch(() => undefined); },
} : null;

/** 上报正在播放的曲目；外壳较旧时忽略。 */
export function reportNowPlaying(value: { title: string; artist: string; playing: boolean; canNavigate: boolean; audio?: boolean } | null) {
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
export const smartIndex = bridge?.smartIndex ? wrapErrors({ request:bridge.smartIndex }).request : null;
export const onIndexUpdated = bridge?.onIndexUpdated;
export const onIndexReset = bridge?.onIndexReset;
export const smartIndexEnable = bridge?.smartIndexEnable ? wrapErrors({ run: bridge.smartIndexEnable }).run : null;
export const assistantLocal = bridge?.assistantLocal ? wrapErrors({ invoke: bridge.assistantLocal }).invoke : null;
/** 文件夹同步（desktop/src/sync/host.ts 的类型在界面一侧的写法）。 */
export type SyncMode = "two-way" | "upload-only";
export type SyncPair = {
  id: string; local: string; remote: string; mode: SyncMode; propagateDeletes: boolean; rules: string[] | null; gitignore: boolean; paused: boolean;
  status: "paused" | "stopped" | "checking" | "syncing" | "attention" | "waiting" | "synced"; reason: string | null; message: string | null;
  progress: { phase: "checking" | "transferring" | "deleting"; done: number; total: number; bytes: number; totalBytes: number; uploads: number } | null; speed: number;
  files: number; ignored: number; issues: number; conflicts: number; held: { local: number; remote: number }; pending: number; syncedAt: number | null; /** 变大说明刚刚写过文件。 */ changes: number;
};
export type SyncChosen = { folder: string; path: string; name: string; /** 这台电脑上其他账号正在同步的重叠文件夹（外壳 v65 起）。 */ taken?: { account: string | null; local: string }[] };
type SyncDraft = { folder: string; remote: string; mode: SyncMode; takeover?: boolean };
export type SyncIssue = { path: string; kind: string; message: string };
export type SyncPreview = { upload: number; uploadBytes: number; download: number; downloadBytes: number; conflicts: number; deletes: number; ignored: number; ignoredPaths: string[]; issues: SyncIssue[] };
export type SyncConflict = { id: number; path: string; copy: string; at: number; original: { size: number; modified: number } | null; other: { size: number; modified: number } | null };
export type SyncHeld = { paths: string[]; count: number; token: string };
export type SyncActivity = { id: number; at: number; kind: "upload" | "download" | "trash-local" | "trash-remote" | "conflict" | "move"; path: string; /** 冲突时为另存的名称，移动时为原来的路径。 */ copy: string | null };
export type SyncDetail = { issues: SyncIssue[]; conflicts: SyncConflict[]; held: Record<"local" | "remote", SyncHeld | null>; activity: SyncActivity[]; defaults: string[]; totals?: { issues: number; conflicts: number; activity: number } };
type SyncBridge = {
  list: () => Promise<SyncPair[] | null>; openTrash?: () => Promise<void>; choose: () => Promise<SyncChosen | null>;
  preview: (draft: SyncDraft) => Promise<SyncPreview>; cancelPreview: () => Promise<void>; add: (draft: SyncDraft) => Promise<string>;
  update: (id: string, patch: Partial<Pick<SyncPair, "mode" | "propagateDeletes" | "rules" | "gitignore">>) => Promise<void>;
  /** id 为 null 时作用于全部文件夹。 */ pause: (id: string | null, paused: boolean) => Promise<void>; now: (id: string | null) => Promise<void>; remove: (id: string) => Promise<void>;
  detail: (id: string) => Promise<SyncDetail>; decide: (id: string, side: "local" | "remote", token: string, remove: boolean) => Promise<void>;
  resolve: (id: string, conflict: number, keep: "original" | "copy" | "both") => Promise<void>;
  /** 冲突两份的文本；不是文本、超过 1 MB 或已不在时为 null。 */ compare: (id: string, conflict: number) => Promise<{ original: string | null; other: string | null }>; reveal: (id: string, key?: string) => Promise<void>;
  onChanged: (listener: (pairs: SyncPair[]) => void) => () => void;
};
export const folderSync: SyncBridge | null = bridge?.folderSync ? wrapErrors(bridge.folderSync) : null;
/** 多账号切换（外壳 v65 起）；旧外壳没有入口。 */
export const accountStore: AccountBridge | null = bridge?.accounts ? wrapErrors(bridge.accounts) : null;
export const localStore: StoreBridge | null = bridge?.store ? wrapErrors(bridge.store) : null;

/** 传输（外壳 v6 起）；没有时界面退回浏览器下载。 */
export const transfers: TransferBridge | null = bridge?.transfers ? wrapErrors(bridge.transfers) : null;
/** 本机下载任务（外壳 v29 起）：直链、M3U8、YouTube 与 X 视频在本机下载后上传；旧外壳没有，下载任务只交给服务器。 */
export const localFetch: FetchBridge | null = bridge?.transfers?.fetch ? {
  ...wrapErrors(bridge.transfers.fetch),
  magnet: bridge.version >= 49 && bridge.transfers.fetch.magnet ? wrapErrors(bridge.transfers.fetch.magnet) : undefined,
} : null;

/** IPC 抛出的错误带有「Error invoking remote method 'store:keep': Error: 」前缀，只保留给用户看的部分。 */
function wrapErrors<T extends object>(target: T): T {
  const clean = (error: unknown) => new Error(String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
  // 只处理返回 Promise 的方法；onChanged 这类订阅函数原样返回。
  return Object.fromEntries(Object.entries(target).map(([name, run]) => [name, typeof run !== "function" ? run : (...args: unknown[]) => {
    const result = (run as (...values: unknown[]) => unknown)(...args);
    return result instanceof Promise ? result.catch(error => { throw clean(error); }) : result;
  }])) as T;
}
