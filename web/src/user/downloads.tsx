import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../brand";
import * as api from "../api";
import { readPageSize, useCursorPage, usePageSize } from "../pagination";
import { LoadingState, Notice, Badge, Button, Checkbox, ConfirmDialog, EmptyState, Field, Icon, IconButton, Menu, Modal, PageHeader, Pagination, Progress, SearchInput, Segmented, SkeletonRows, copyText, formatBytes, formatDate, formatDateTime, toast, useDocumentTitle, type Tone, type IconName } from "../ui";
import { FileTile, FileVisual, canPreview, getFileKind, isPlayable, kindLabel } from "../files";
import { fileFormatOf } from "../preview-formats";
import { DestinationPicker, FolderPicker } from "./folders";
import { PrivateUnlockDialog } from "./private-unlock";
import { usePrivateAccess, usePrivateSession } from "./private-session";
import { usePreview } from "./preview-host";
import { LocationText, TaskStats, remainingText } from "./task-list";
import { CoverPickerDialog } from "./thumbnail-editor";
import { DiagnosisMetrics, DiagnosisRow, DiagnosisSection, DiagnosisVerdictNotice, seconds as elapsedText, useDiagnosticsEnabled, type DiagnosisVerdict } from "./diagnosis";
import { imageThumbnailSet } from "../thumbnails";
import { MAGNET_SELECT_LIMIT, MagnetReview, defaultMagnetSelection, magnetProgressText, type MagnetInfo } from "./magnet-review";

const LABEL: Record<api.DownloadStatus, string> = { queued: "排队中", running: "下载中", interrupted: "等待恢复", stopped: "已停止", completed: "已完成", failed: "失败" };
const TONE: Record<api.DownloadStatus, Tone> = { queued: "neutral", running: "accent", interrupted: "warning", stopped: "neutral", completed: "success", failed: "danger" };
/** 网页每页最多 500 个任务（服务端 OfflineDownloads.list 的上限）。 */
const DOWNLOAD_PAGE_SIZES = [20, 50, 100, 200, 500];
const DOWNLOAD_PAGE_SIZE_KEY = "tessera-download-page-size";
export const isActiveDownload = (task: api.DownloadTask) => ["queued", "running", "interrupted"].includes(task.status);
const active = isActiveDownload;
export const canRestartServerDownload = (task: api.DownloadTask) => task.kind !== "hls" && task.platform !== "youtube";
export const downloadGlyph = (task: api.DownloadTask) => /\.(m4a|mp3|aac|flac|ogg|opus|wav)$/i.test(task.key) ? "audio" as const
  : task.kind === "hls" || /\.(mp4|m4v|mov|webm|mkv)$/i.test(task.key) ? "video" as const
    : /\.(jpe?g|png|webp|gif)$/i.test(task.key) ? "image" as const : "file" as const;
/** 进度百分比；总大小未知时返回 null，不显示虚构进度。 */
export const downloadPercent = (task: api.DownloadTask) => task.status === "completed" ? 100 : task.kind === "hls" && task.duration ? Math.min(95, task.processed_seconds / task.duration * 95) : task.size ? Math.min(99, task.received / task.size * 100) : null;
export const downloadStatusLabel = (task: api.DownloadTask) => task.status === "running" && task.phase ? { resolving: "解析来源", downloading: "下载媒体", merging: "合并音视频", saving: "完成保存" }[task.phase]
  : task.status === "queued" && task.priority > 0 ? "优先排队" : LABEL[task.status];
export const parentFolder = (key: string) => key.includes("/") ? key.slice(0, key.lastIndexOf("/")) + "/" : "";
export const downloadTaskName = (task: Pick<api.DownloadTask, "key" | "private">) => task.private && !api.isPrivatePath(task.key) ? "私密空间下载" : task.key.split("/").at(-1) ?? task.key;
const hasVisibleDownloadPath = (task: api.DownloadTask) => !task.key.startsWith(".tgdrive/") || task.private && api.isPrivatePath(task.key);
export const canOpenDownloadFolder = (task: api.DownloadTask) => !task.trashed && hasVisibleDownloadPath(task);
export const downloadTaskFolder = (task: api.DownloadTask) => task.private && !api.isPrivatePath(task.key) ? api.PRIVATE_PREFIX : hasVisibleDownloadPath(task) ? parentFolder(task.key) : "";
function hasPrivateAccess(scope: string) {
  return Boolean(scope && scope === api.getPrivateAccess() && Date.now() < api.getPrivateAccessExpires());
}
function hidePrivateDownload(task: api.DownloadTask): api.DownloadTask {
  return task.private ? { ...task, key: "私密空间下载", file: null, source: null } : task;
}
export function canPreviewDownload(file: api.DownloadFile) {
  const kind = getFileKind(file.content_type, file.key);
  if (kind === "video" || kind === "audio") return isPlayable(file.key, file.content_type);
  return canPreview(kind, file.key, file.content_type) || fileFormatOf(kind, file.key, file.content_type) === "archive";
}
export const elapsed = (value: number) => value < 1 ? "不到 1 秒" : value < 60 ? `${Math.round(value)} 秒` : value < 3600 ? `${Math.floor(value / 60)} 分 ${Math.round(value % 60)} 秒` : `${Math.floor(value / 3600)} 小时 ${Math.round(value % 3600 / 60)} 分`;
/** 完整来源地址：列表只带不含查询串的地址，有省略参数时再向服务端读取。 */
const fullSource = async (task: api.DownloadTask) => task.source && !task.source.has_query ? task.source.url : (await api.downloadSource(task.id, task.private)).url;
export async function copySource(task: api.DownloadTask) {
  // Safari 要求在点击当下写剪贴板：用 ClipboardItem 承接异步读取的结果。
  if (task.source?.has_query && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": fullSource(task).then(url => new Blob([url], { type: "text/plain" })) })]);
      toast.success("来源链接已复制");
    } catch (reason) { toast.error(api.errorMessage(reason, "无法复制来源链接")); }
    return;
  }
  try { await copyText(await fullSource(task), "来源链接已复制"); }
  catch (reason) { toast.error(api.errorMessage(reason, "无法读取来源链接")); }
}
export function openSource(task: api.DownloadTask) {
  if (task.source && !task.source.has_query) { window.open(task.source.url, "_blank", "noopener,noreferrer"); return; }
  // 先在点击当下打开空白页，避免读取完整地址后被浏览器当成弹窗拦截。
  const view = window.open("", "_blank");
  if (view) view.opener = null;
  void fullSource(task).then(url => { if (view) view.location.replace(url); else window.open(url, "_blank", "noopener,noreferrer"); })
    .catch(reason => { view?.close(); toast.error(api.errorMessage(reason, "无法读取来源链接")); });
}
export const seconds = (value: number) => value >= 3600 ? `${Math.ceil(value / 3600)} 小时` : value >= 60 ? `${Math.ceil(value / 60)} 分钟` : `${Math.ceil(value)} 秒`;

type DownloadCapabilities = api.DownloadPage["capabilities"];
/** 下载类型：服务器只处理直链与 X（M3U8、YouTube 需要 FFmpeg，只在桌面版本机下载）。 */
const DOWNLOAD_SOURCES = [
  { value: "magnet", label: "磁力链接", server: false },
  { value: "hls", label: "M3U8 视频", server: false },
  { value: "x", label: "X 单条帖子", server: true },
  { value: "youtube", label: "YouTube 视频 / Shorts", server: false },
] as const;
const SERVER_SOURCES = DOWNLOAD_SOURCES.filter(item => item.server);
const serverEnabled = (capabilities: DownloadCapabilities | undefined, value: string) => value === "x" && Boolean(capabilities?.x);
function downloadSources(capabilities?: DownloadCapabilities) {
  return ["文件直链", ...SERVER_SOURCES.filter(item => serverEnabled(capabilities, item.value)).map(item => item.label)];
}

export function downloadInputHint(capabilities?: DownloadCapabilities) {
  return `粘贴${downloadSources(capabilities).join("、")}，也可以使用 curl 命令。`;
}

/**
 * 在本机执行下载任务（桌面版传入，网页端没有）：解析与新建由外壳完成，文件下载到这台电脑后上传到保存位置。
 * parse 的 server 表示输入里有本机暂不支持的链接，对话框改为交给服务器解析。
 */
type MagnetProgressValue = Parameters<typeof magnetProgressText>[0];
/** 磁力下载的网络线路：经代理、直接连接，或无法连接（message 为原因）。 */
type MagnetRouteValue = { mode: "proxy"; label: string } | { mode: "direct" } | { mode: "blocked"; message: string };
export type LocalDownloadRunner = {
  parse: (input: string, type: "auto" | "http" | "hls" | "x" | "youtube", cookies: string) => Promise<{ candidates: api.DownloadCandidate[]; server?: "platform" | "images" }>;
  add: (items: { ticket: string; name: string }[], destination: string) => Promise<number>;
  magnet?: {
    parse: (input: string) => Promise<MagnetInfo>;
    select: (id: string, indexes: number[], destination: string) => Promise<unknown>;
    cancel: () => Promise<void>;
    onProgress?: (listener: (value: NonNullable<MagnetProgressValue>) => void) => () => void;
    route?: () => Promise<MagnetRouteValue>;
    /** 打开「设置 → 网络代理」。 */
    openSettings?: () => void;
  };
  /** 已保存登录的平台（桌面版设置 →「平台账号」）：留空 Cookie 时本机解析自动使用。 */
  savedLogins?: () => Promise<("x" | "youtube")[]>;
};
const RUNNER_KEY = "tessera:download-runner";

/** 任务中心 · 离线下载：交给服务器下载，关闭网页后继续。 */
const DOWNLOAD_SORT_KEY = "tessera:download-sort";
function readDownloadSort(): api.DownloadSort {
  try { const value = localStorage.getItem(DOWNLOAD_SORT_KEY); return value === "old" || value === "large" || value === "small" ? value : "new"; } catch { return "new"; }
}

/** 只保留工作区当前账号、当前授权下的未筛选首页。预读与页面共用在途请求，不把任务写入本机存储。 */
function createDownloadFirstPage() {
  let saved: { sort: api.DownloadSort; limit: number; page: api.DownloadPage } | undefined;
  let pending: { sort: api.DownloadSort; limit: number; controller: AbortController; result: Promise<api.DownloadPage> } | undefined;
  const clear = () => {
    saved = undefined;
    pending?.controller.abort();
    pending = undefined;
  };
  const read = (sort: api.DownloadSort, limit: number) => {
    const access = api.getPrivateAccess();
    if (access && !hasPrivateAccess(access)) return null;
    return saved?.sort === sort && saved.limit === limit ? saved.page : null;
  };
  const load = (sort: api.DownloadSort, limit: number) => {
    if (pending?.sort === sort && pending.limit === limit) return pending.result;
    pending?.controller.abort();
    const controller = new AbortController();
    const access = api.getPrivateAccess();
    const result = api.listDownloads(null, "", controller.signal, "", { sort, limit, counts: true }).then(page => {
      controller.signal.throwIfAborted();
      if (access ? hasPrivateAccess(access) : !api.getPrivateAccess()) saved = { sort, limit, page };
      return page;
    }).catch(reason => {
      if (!controller.signal.aborted && reason instanceof api.ApiError && ([401, 403, 423].includes(reason.status) || reason.code === "locked")) saved = undefined;
      throw reason;
    }).finally(() => { if (pending?.controller === controller) pending = undefined; });
    pending = { sort, limit, controller, result };
    return result;
  };
  return { clear, read, load };
}
export type DownloadFirstPage = ReturnType<typeof createDownloadFirstPage>;

export function useDownloadFirstPage(enabled: boolean, online: boolean, privateUnlocked: boolean) {
  const firstPage = useMemo(() => enabled ? createDownloadFirstPage() : undefined, [enabled]);
  useLayoutEffect(() => {
    if (!firstPage) return;
    let access = api.getPrivateAccess();
    const changed = () => {
      // 授权续期也会广播 private-access，同一份授权不必丢掉列表。
      if (access === api.getPrivateAccess()) return;
      access = api.getPrivateAccess();
      firstPage.clear();
    };
    const events = ["tessera:private-locked", "tessera:logout", "tgdrive:session-expired", "tessera:downloads-changed"];
    window.addEventListener("tessera:private-access", changed);
    for (const event of events) window.addEventListener(event, firstPage.clear);
    return () => {
      window.removeEventListener("tessera:private-access", changed);
      for (const event of events) window.removeEventListener(event, firstPage.clear);
      firstPage.clear();
    };
  }, [firstPage]);
  useEffect(() => {
    if (!firstPage || !online) return;
    const size = readPageSize(DOWNLOAD_PAGE_SIZE_KEY, DOWNLOAD_PAGE_SIZES, 50);
    void firstPage.load(readDownloadSort(), size).catch(() => undefined);
  }, [firstPage, online, privateUnlocked]);
  return firstPage;
}

const SORT_OPTIONS: { value: api.DownloadSort; label: string; icon: IconName }[] = [
  { value: "new", label: "添加时间：新的在前", icon: "clock" }, { value: "old", label: "添加时间：旧的在前", icon: "clock" },
  { value: "large", label: "大小：大的在前", icon: "hardDrive" }, { value: "small", label: "大小：小的在前", icon: "hardDrive" },
];

/**
 * 离线下载任务的数据、操作与对话框（网页与桌面端共用）：服务端分页、筛选、排序、搜索、多选批量操作、预览成品、
 * 停止／继续／重新下载／删除确认、新建与更新参数、更改保存位置、立即下载、诊断与清理。界面只负责列表本身。
 */
/** 带入新建对话框的内容：剪贴板网址，或桌面版收到的下载链接（附带保存位置，并在本机执行）。 */
export type DownloadPrefill = { input: string; nonce: number; destination?: { path: string; private: boolean }; local?: boolean; cookies?: string; handoff?: true };

export function useDownloadTasks({ onChanged, onCreated, prefill, onPrefillConsumed, local, localCleanup, firstPage, fileType = "" }: {
  firstPage?: DownloadFirstPage;
  fileType?: string;
  onChanged: () => void; onCreated?: () => void; prefill?: DownloadPrefill | null; onPrefillConsumed?: (nonce: number) => void;
  /** 桌面版：新建对话框可选择在本机执行，清理已完成的记录时两端共用确认。 */
  local?: LocalDownloadRunner; localCleanup?: { count: number; clear: () => Promise<void> } }) {
  const preview = usePreview();
  const { grant } = usePrivateAccess();
  const scope = grant?.access ?? "";
  const previewRead = useRef<{ id: number; scope: string | null; controller: AbortController } | null>(null);
  const [openingPreview, setOpeningPreview] = useState<number | null>(null);
  useLayoutEffect(() => () => {
    const pending = previewRead.current;
    previewRead.current = null;
    pending?.controller.abort();
  }, []);
  const { onPlayback } = usePrivateSession(grant, () => {
    if (previewRead.current?.scope) previewRead.current.controller.abort();
  }, ".download-private-task, .preview-modal.is-private");
  const [filter, setFilter] = useState("");
  const [sort, setSortState] = useState<api.DownloadSort>(readDownloadSort);
  const setSort = (value: api.DownloadSort) => { setSortState(value); try { localStorage.setItem(DOWNLOAD_SORT_KEY, value); } catch { /* 只在本次有效 */ } };
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => { const timer = window.setTimeout(() => setQuery(search.trim()), 300); return () => window.clearTimeout(timer); }, [search]);
  const [newTask, setNewTask] = useState(false);
  // 带来的地址只用于这一次的「添加下载」，关闭后再点「添加下载」是空白表单。
  const [prefillInput, setPrefillInput] = useState<DownloadPrefill | undefined>(undefined);
  useEffect(() => {
    if (!prefill) return;
    setPrefillInput(prefill);
    if (prefill.handoff) setEdit(null);
    setNewTask(true);
    onPrefillConsumed?.(prefill.nonce);
  }, [prefill, onPrefillConsumed]);
  // 资源抓取脚本选择私密空间等需要网页确认的目标时，把解析结果放在地址片段里打开本页。
  const [imported, setImported] = useState<api.DownloadImport | null>(() => api.takeDownloadImport());
  const [edit, setEdit] = useState<api.DownloadTask | null>(null);
  const [confirm, setConfirm] = useState<{ task: api.DownloadTask; action: "stop" | "resume" | "restart" | "delete" } | null>(null);
  const [busy, setBusy] = useState(new Set<number>());
  const [clearing, setClearing] = useState<"completed" | "failed" | null>(null);
  const [selected, setSelected] = useState(new Set<number>());
  const [bulk, setBulk] = useState<"stop" | "delete" | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [now, setNow] = useState<api.DownloadTask | null>(null);
  const [relocating, setRelocating] = useState<api.DownloadTask[] | null>(null);
  const [diagnosing, setDiagnosing] = useState<number | null>(null);
  const diagnostics = useDiagnosticsEnabled();
  const reading = useRef<AbortController | null>(null);
  const [refreshError, setRefreshError] = useState("");
  const previous = useRef(new Map<number, api.DownloadStatus>());
  const { pageSize, changePageSize, sizes } = usePageSize(DOWNLOAD_PAGE_SIZE_KEY, DOWNLOAD_PAGE_SIZES, 50);
  const fetchPage = useCallback(async (next: string | null) => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    try {
      const result = firstPage && !next && !filter && !query && !fileType
        ? await firstPage.load(sort, pageSize)
        : await api.listDownloads(next, filter, controller.signal, query, { limit: pageSize, sort, counts: true, fileType });
      controller.signal.throwIfAborted();
      setRefreshError("");
      return hasPrivateAccess(scope) ? result : { ...result, tasks: result.tasks.map(hidePrivateDownload) };
    } catch (reason) {
      if (!controller.signal.aborted) setRefreshError(api.errorMessage(reason, "暂时无法读取任务状态"));
      throw reason;
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, [filter, query, fileType, pageSize, scope, sort, firstPage]);
  const pagination = useCursorPage(fetchPage, firstPage ? () => firstPage.read(sort, pageSize) : undefined);
  const { page, refresh, reload } = pagination;
  const counts = page?.counts;
  useEffect(() => () => reading.current?.abort(), [fetchPage]);
  // 锁定后立即遮蔽上一页的私密信息，等当前授权下的列表刷新。
  const revealPrivate = hasPrivateAccess(scope);
  const tasks = useMemo(() => revealPrivate ? page?.tasks ?? [] : (page?.tasks ?? []).map(hidePrivateDownload), [page, revealPrivate]);
  const hasPage = Boolean(page), hasActive = Boolean(counts?.active || page?.tasks.some(active));
  useEffect(() => {
    if (!hasPage) return;
    // 与手动刷新共用当前页与并发保护，避免旧轮询结果覆盖正在翻页的列表。
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, hasActive ? 3000 : 15000);
    return () => window.clearInterval(timer);
  }, [hasActive, hasPage, refresh]);
  const capabilities = page?.capabilities;
  const restartSources = capabilities?.x ? "平台" : "";
  const refreshTasks = () => void (page ? refresh() : reload());
  const refreshAfterPreview = useRef(refreshTasks);
  refreshAfterPreview.current = refreshTasks;
  async function openDownloadedFile(id: number, listed: api.DownloadFile) {
    const access = api.isPrivatePath(listed.key) ? scope : null;
    const canOpen = () => access === null || hasPrivateAccess(access);
    const pending = previewRead.current;
    if (!canOpen() || (pending?.id === id && !pending.controller.signal.aborted)) return;
    pending?.controller.abort();
    const controller = new AbortController();
    previewRead.current = { id, scope: access, controller };
    setOpeningPreview(id);
    try {
      // 任务列表只有封面用的摘要。点击后确认成品仍在同一路径、同一版本，再交给预览器。
      const file = await api.fileInfo(listed.key, controller.signal);
      if (controller.signal.aborted || !canOpen()) return;
      if (file.key !== listed.key || file.etag !== listed.etag || !canPreviewDownload(file)) {
        toast.info("文件已变化，请从刷新后的任务列表重新打开");
        refreshAfterPreview.current();
        return;
      }
      preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
        poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file), onPlaybackActivity: access ? onPlayback : undefined });
    } catch (reason) {
      if (controller.signal.aborted || !canOpen()) return;
      if (reason instanceof api.ApiError && reason.status === 404) {
        toast.info("文件已移动或删除，正在更新任务列表");
        refreshAfterPreview.current();
      } else {
        toast.error(access ? "暂时无法打开私密文件，请重试" : api.errorMessage(reason, "暂时无法打开文件，请重试"));
      }
    } finally {
      if (previewRead.current?.controller === controller) { previewRead.current = null; setOpeningPreview(null); }
    }
  }
  // 切换筛选或搜索后清空选择；翻页与轮询时只保留仍在当前页的任务。
  useEffect(() => setSelected(new Set()), [filter, query, fileType]);
  useEffect(() => {
    if (!page) return;
    setSelected(current => {
      const ids = new Set(page.tasks.map(task => task.id));
      return [...current].every(id => ids.has(id)) ? current : new Set([...current].filter(id => ids.has(id)));
    });
  }, [page]);
  const chosen = tasks.filter(task => selected.has(task.id));
  const allSelected = tasks.length > 0 && chosen.length === tasks.length;
  async function runBulk(action: "stop" | "resume" | "delete") {
    const targets = action === "resume" ? chosen.filter(canRestartServerDownload) : chosen;
    if (!targets.length || bulkBusy) return;
    setBulkBusy(true);
    try {
      const { done, skipped } = await api.batchDownloads(action, targets.map(task => task.id), targets.some(task => task.private));
      window.dispatchEvent(new Event("tessera:downloads-changed"));
      setBulk(null); setSelected(new Set());
      const verb = action === "stop" ? "停止" : action === "delete" ? "删除" : "加入下载队列";
      const note = skipped ? `，${skipped} 个已跳过${action === "resume" ? "（POST 任务需逐个确认）" : ""}` : "";
      if (done) toast.success(`已${verb} ${done} 个任务${note}`); else toast.info(`没有可${action === "resume" ? "继续" : verb}的任务${note}`);
      await pagination.reload();
    } catch (reason) { toast.error(api.errorMessage(reason, "批量操作失败，请稍后重试")); }
    finally { setBulkBusy(false); }
  }
  useEffect(() => {
    for (const task of page?.tasks ?? []) {
      if (task.status === "completed" && previous.current.has(task.id) && previous.current.get(task.id) !== "completed") onChanged();
      previous.current.set(task.id, task.status);
    }
    if (previous.current.size > 500) previous.current.clear();
  }, [page, onChanged]);
  async function control(task: api.DownloadTask, action: "stop" | "resume" | "restart" | "delete") {
    if (busy.has(task.id)) return;
    setBusy(current => new Set(current).add(task.id));
    try {
      await api.controlDownload(task.id, action, undefined, task.private);
      window.dispatchEvent(new Event("tessera:downloads-changed"));
      setConfirm(current => current?.task.id === task.id && current.action === action ? null : current);
      toast.success(action === "stop" ? "任务已停止" : action === "delete" ? "任务已删除" : "任务已加入下载队列");
      await pagination.reload();
    } catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
    finally { setBusy(current => { const next = new Set(current); next.delete(task.id); return next; }); }
  }
  async function clear(status: "completed" | "failed") {
    try {
      const cleanLocal = status === "completed" && Boolean(localCleanup?.count);
      if (!cleanLocal || counts?.[status] !== 0) {
        const { removed } = await api.clearDownloads(status);
        if (!cleanLocal) toast.success(removed ? `已清除 ${removed} 个任务` : "没有需要清除的任务");
      }
      if (cleanLocal) {
        await localCleanup!.clear();
        toast.success("已清除完成的任务记录");
      }
      window.dispatchEvent(new Event("tessera:downloads-changed"));
      setClearing(null);
      await pagination.reload();
    } catch (reason) { toast.error(api.errorMessage(reason, "清除失败，请稍后重试")); }
  }
  /** 多选「更改保存位置」：只处理未完成的任务；我的文件与私密空间的任务不能一起更改。 */
  function relocateSelected() {
    const tasks = chosen.filter(movableDownload);
    if (!tasks.length) return;
    if (tasks.some(task => task.private) && tasks.some(task => !task.private)) { toast.error("所选任务同时包含我的文件和私密空间的任务，请分别更改保存位置"); return; }
    setRelocating(tasks);
  }
  const completed = () => { setNewTask(false); setEdit(null); window.dispatchEvent(new Event("tessera:downloads-changed")); void pagination.reload(); onChanged(); onCreated?.(); };
  const dialogs = <>
    {(newTask || edit) && <DownloadDialog key={prefillInput?.nonce ?? 0} task={edit} initialInput={edit ? undefined : prefillInput?.input}
      initialCookies={edit ? undefined : prefillInput?.cookies} initialDestination={edit ? undefined : prefillInput?.destination}
      preferLocal={!edit && prefillInput?.local} localOnly={!edit && prefillInput?.handoff} capabilities={capabilities} local={edit ? undefined : local}
      onClose={() => { setNewTask(false); setEdit(null); setPrefillInput(undefined); }} onComplete={() => { setPrefillInput(undefined); completed(); }} />}
    {imported && !newTask && !edit && <DownloadDialog task={null} initial={imported} capabilities={capabilities} onClose={() => setImported(null)} onComplete={() => { setImported(null); completed(); }} />}
    {now && <DownloadNowDialog task={now} onClose={() => setNow(null)} onDone={() => { setNow(null); window.dispatchEvent(new Event("tessera:downloads-changed")); void pagination.reload(); }} />}
    {diagnosing != null && <DownloadDiagnosisDialog id={diagnosing} task={tasks.find(task => task.id === diagnosing) ?? null} onClose={() => setDiagnosing(null)} />}
    {relocating && <RelocateDialog tasks={relocating} onClose={() => setRelocating(null)} onDone={() => { setRelocating(null); setSelected(new Set()); window.dispatchEvent(new Event("tessera:downloads-changed")); void pagination.reload(); }} />}
    {clearing && <ConfirmDialog title={clearing === "completed" ? localCleanup?.count ? "清除全部已完成的本机和服务器任务记录？" : "清除全部已完成的任务记录？" : "清除全部失败的服务器任务？"}
      description={clearing === "completed" ? "从列表中移除所有已完成的任务（不只是本页），已保存的文件不受影响。任务很多时需要一会儿，请不要关闭页面。"
        : "移除所有失败的任务（不只是本页）并清理未完成的数据，已保存的文件不受影响。任务很多时需要一会儿，请不要关闭页面。"}
      confirmLabel="清除" danger onClose={() => setClearing(null)} onConfirm={() => clear(clearing)} />}
    {bulk && <ConfirmDialog title={bulk === "delete" ? `删除 ${chosen.length} 个下载任务` : `停止 ${chosen.length} 个下载任务`}
      description={bulk === "delete" ? "删除所选任务并清理未完成的数据，已保存的文件会保留。" : "文件直链停止后保留已保存的分段，来源支持时可从断点继续。X 任务继续时从头下载。"}
      danger={bulk === "delete"} confirmLabel={bulk === "delete" ? "删除任务" : "停止下载"} onClose={() => setBulk(null)} onConfirm={() => runBulk(bulk)} />}
    {confirm && <ConfirmDialog title={confirm.action === "delete" ? "删除下载任务" : confirm.action === "restart" ? "重新下载文件" : confirm.action === "resume" ? "重新发送下载请求" : "停止下载"}
      description={confirm.action === "delete" ? <>删除任务“{downloadTaskName(confirm.task)}”并清理未完成的数据，已保存的文件会保留。</>
        : confirm.action === "restart" ? <>清理当前断点并从头下载“{downloadTaskName(confirm.task)}”。同名文件会自动改名保存。</>
          : confirm.action === "resume" ? "此任务使用 POST 请求，继续下载会重新发送请求和请求体。"
            : confirm.task.kind === "hls" || confirm.task.platform ? "此任务停止后会清理中间数据；继续时从头下载。" : "停止后保留已保存的分段。来源支持且文件未变化时，可从断点继续。"}
      danger={confirm.action === "delete" || confirm.action === "restart"} confirmLabel={confirm.action === "delete" ? "删除任务" : confirm.action === "restart" ? "重新下载" : confirm.action === "resume" ? "重新发送" : "停止下载"}
      onClose={() => setConfirm(null)} onConfirm={() => control(confirm.task, confirm.action)} />}
  </>;
  return { page, tasks, pagination, filter, setFilter, sort, setSort, search, setSearch, query, setQuery, counts, capabilities, restartSources, refreshError, refreshTasks, busy, openingPreview, openDownloadedFile, control, setConfirm, setNow, setRelocating, setDiagnosing, setEdit, setNewTask, setClearing, diagnostics, selected, setSelected, chosen, allSelected, runBulk, setBulk, bulk, bulkBusy, relocateSelected, pageSize, changePageSize, sizes, dialogs };
}

export function DownloadsView({ onChanged, onOpenFolder, onCreated, prefill, description = "交给服务器下载并保存到你的文件空间，关闭网页后仍会继续。" }: { onChanged: () => void; onOpenFolder: (prefix: string, privateSpace?: boolean) => void; onCreated?: () => void;
  /** 外壳带来的链接（如桌面端的剪贴板）：每次 nonce 变化时打开「添加下载」并填好地址。 */
  prefill?: { input: string; nonce: number } | null; description?: string }) {
  useDocumentTitle(`离线下载 · ${BRAND}`);
  const { page, tasks, pagination, filter, setFilter, sort, setSort, search, setSearch, query, setQuery, counts, capabilities, restartSources, refreshError, refreshTasks, busy, openingPreview, openDownloadedFile, control, setConfirm, setNow, setRelocating, setDiagnosing, setEdit, setNewTask, setClearing, diagnostics, selected, setSelected, chosen, allSelected, runBulk, setBulk, bulk, bulkBusy, relocateSelected, pageSize, changePageSize, sizes, dialogs } = useDownloadTasks({ onChanged, onCreated, prefill });
  const actions = <><Button icon="refresh" onClick={refreshTasks} disabled={pagination.loading || pagination.refreshing}>刷新</Button><Button variant="primary" icon="plus" onClick={() => setNewTask(true)}>添加下载</Button></>;
  const searchField = <SearchInput value={search} onChange={setSearch} onSubmit={() => setQuery(search.trim())} onClear={() => setQuery("")} placeholder="搜索名称、路径或来源" label="搜索下载任务" />;
  return <>
    <PageHeader title="离线下载" description={description} actions={actions} />
    <TaskStats label="离线下载概览" items={[
      { key: "active", label: "进行中", icon: "download", tone: "accent", live: Boolean(counts?.active), value: counts ? counts.active.toLocaleString("zh-CN") : "—",
        detail: !counts ? (pagination.error ? "暂未取得任务状态" : "正在读取") : counts.active ? counts.speed > 0 ? `${formatBytes(counts.speed)}/s${counts.left ? ` · ${remainingText(counts.left / counts.speed)}` : ""}` : "排队或解析中" : "没有进行中的下载",
        selected: filter === "active", onSelect: () => setFilter(filter === "active" ? "" : "active") },
      { key: "completed", label: "已完成", icon: "checkCircle", tone: "success", value: counts ? counts.completed.toLocaleString("zh-CN") : "—", detail: "已保存到文件空间",
        selected: filter === "completed", onSelect: () => setFilter(filter === "completed" ? "" : "completed") },
      { key: "failed", label: "失败", icon: "alert", tone: counts?.failed ? "danger" : "neutral", value: counts ? counts.failed.toLocaleString("zh-CN") : "—", detail: counts ? counts.failed ? "可在任务列表查看原因" : "没有失败任务" : undefined,
        selected: filter === "failed", onSelect: () => setFilter(filter === "failed" ? "" : "failed") },
      { key: "stopped", label: "已停止", icon: "pause", value: counts ? counts.stopped.toLocaleString("zh-CN") : "—", detail: "可随时继续",
        selected: filter === "stopped", onSelect: () => setFilter(filter === "stopped" ? "" : "stopped") },
    ]} />
    <div className="toolbar task-search">{searchField}</div>
    <div className="task-controls">
      {chosen.length > 0 && <div className="toolbar selection-bar task-selection" role="toolbar" aria-label="批量操作">
        <span className="selection-count"><span className="task-selection-prefix">已选择 </span>{chosen.length} 项</span>
        <div className="toolbar-actions">
          {chosen.some(active) && <Button size="sm" icon="pause" disabled={bulkBusy} onClick={() => setBulk("stop")}>停止</Button>}
          {chosen.some(task => canRestartServerDownload(task) && ["stopped", "failed"].includes(task.status)) && <Button size="sm" icon="play" loading={bulkBusy && !bulk} disabled={bulkBusy} onClick={() => void runBulk("resume")}>继续</Button>}
          {chosen.some(movableDownload) && <Button size="sm" icon="move" disabled={bulkBusy} onClick={relocateSelected}>更改保存位置</Button>}
          <Button size="sm" variant="danger" icon="trash" disabled={bulkBusy} onClick={() => setBulk("delete")}>删除</Button>
          <IconButton icon="x" label="取消选择" size="sm" onClick={() => setSelected(new Set())} />
        </div>
      </div>}
      <div className={`task-toolbar${chosen.length ? " is-selecting" : ""}`} aria-hidden={chosen.length > 0}><Segmented label="任务状态" showLabels value={filter} onChange={setFilter} options={[
        { value: "", label: "全部" }, { value: "active", label: "进行中" }, { value: "stopped", label: "已停止" }, { value: "completed", label: "已完成" }, { value: "failed", label: "失败" },
      ]} /><span className="task-toolbar-meta">
        <span className="muted">{page ? `${page.total} 个任务` : pagination.error ? "未读取到任务" : "正在读取任务"}</span>
        <Menu label="排序方式" icon="filter" items={SORT_OPTIONS.map(option => ({ label: option.label, icon: option.icon, checked: sort === option.value, onSelect: () => setSort(option.value) }))} />
        <Menu label="清理下载任务" icon="trash" items={[
          { label: `清除全部已完成的任务${counts?.completed ? `（${counts.completed}）` : ""}`, icon: "checkCircle", disabled: counts ? !counts.completed : false, onSelect: () => setClearing("completed") },
          { label: `清除全部失败的任务${counts?.failed ? `（${counts.failed}）` : ""}`, icon: "alert", disabled: counts ? !counts.failed : false, onSelect: () => setClearing("failed") },
        ]} /></span></div>
    </div>
    {capabilities?.pressure && <Notice tone="warning" role="status">{capabilities.pressure}</Notice>}
    {page && refreshError && <Notice tone="warning" role="status" className="banner task-refresh-notice">
      <span>任务状态暂未更新，以下为上次读取的结果。</span>
      <Button size="sm" icon="refresh" onClick={refreshTasks} disabled={pagination.loading || pagination.refreshing}>重试</Button>
    </Notice>}
    <div className="file-surface task-surface">
      {!page && pagination.error ? <EmptyState icon="alert" title="任务加载失败" description={pagination.error} action={<Button onClick={refreshTasks}>重试</Button>} />
        : !page ? <SkeletonRows rows={5} />
          : !tasks.length ? <EmptyState icon="download" title={query || filter ? "没有符合条件的任务" : "还没有下载任务"} description={query || filter ? "试试其他关键词或任务状态。" : downloadInputHint(capabilities)} action={query || filter ? <Button onClick={() => { setSearch(""); setQuery(""); setFilter(""); }}>清除筛选</Button> : <Button icon="plus" onClick={() => setNewTask(true)}>添加下载</Button>} />
            : <div className="data-table task-table" role="table" aria-label="下载任务">
              <div className="data-row data-head" role="row">
                <span className="cell-check" role="columnheader"><Checkbox checked={allSelected} indeterminate={chosen.length > 0 && !allSelected} label="选择本页全部任务" onChange={checked => setSelected(checked ? new Set(tasks.map(task => task.id)) : new Set())} /></span>
                <span role="columnheader">文件</span>
                <span role="columnheader">进度</span>
                <span role="columnheader">保存到</span>
                <span role="columnheader">状态</span>
                <span className="cell-actions" role="columnheader"><span className="sr-only">操作</span></span>
              </div>
              {tasks.map(task => {
                const name = downloadTaskName(task);
                const folder = downloadTaskFolder(task);
                const completed = task.status === "completed";
                const canRestart = canRestartServerDownload(task);
                const canOpen = canOpenDownloadFolder(task);
                const kind = task.kind === "hls" ? "video" : task.private && !api.isPrivatePath(task.key) ? "other" : getFileKind(null, task.key);
                const location = api.privatePathLabel(folder);
                const file = completed && !task.trashed ? task.file : null;
                const thumbnail = file ? api.fileThumbnail(file) : undefined;
                const open = file && canPreviewDownload(file) ? () => void openDownloadedFile(task.id, file) : undefined;
                const opening = openingPreview === task.id;
                // 每行一个快捷操作：进行中停止、停止或失败后继续、完成后打开所在目录；其余在「更多」菜单。
                const quick = active(task) ? <IconButton icon="pause" size="sm" label="停止下载" onClick={() => setConfirm({ task, action: "stop" })} />
                  : completed ? <IconButton icon="folder" size="sm" label={canOpen ? `打开所在目录：${location}` : "文件已删除"} disabled={!canOpen} onClick={() => onOpenFolder(folder, task.private)} />
                    : canRestart ? <IconButton icon="play" size="sm" label="继续下载" onClick={() => task.method === "POST" ? setConfirm({ task, action: "resume" }) : void control(task, "resume")} /> : null;
                const checked = selected.has(task.id);
                return <div className={`data-row task-item is-${task.status}${checked ? " is-selected" : ""}${task.private ? " download-private-task" : ""}`} role="row" key={task.id}>
                  <span className="cell-check" role="cell"><Checkbox checked={checked} label={`选择 ${name}`} onChange={value => setSelected(current => { const next = new Set(current); if (value) next.add(task.id); else next.delete(task.id); return next; })} /></span>
                  <div className="cell-name" role="cell">
                    {thumbnail && file ? <FileVisual kind={getFileKind(file.content_type, file.key)} src={thumbnail} /> : <FileTile kind={kind} />}
                    <div className="name-stack">
                      <strong className="task-name" title={name}>{open ? <button type="button" className="name-button" title={`预览 ${name}`} aria-busy={opening || undefined} onClick={open}>{name}</button> : name}
                        {opening && open && <span className="spinner" role="status" aria-label="正在打开预览" />}</strong>
                      <small className="task-subline"><span title={task.source?.url ?? task.source_host}>{task.platform === "x" ? "X · " : task.platform === "youtube" ? "YouTube · " : task.kind === "hls" ? "M3U8 · " : ""}{task.source_host}</span>
                        <span className="task-added" title={`添加于 ${formatDateTime(task.created_at)}`}>{"\u00a0· "}{formatDate(task.created_at)}</span></small>
                    </div>
                  </div>
                  <div role="cell"><DownloadProgress task={task} name={name} /></div>
                  <div role="cell" className="muted">
                    {completed && canOpen ? <button type="button" className="task-location" title={`打开所在目录：${location}`} onClick={() => onOpenFolder(folder, task.private)}><Icon name="folder" size={12} /><LocationText folder={folder} /></button>
                      : <span className="task-location" title={task.trashed ? `文件已删除，原位置：${location}` : `保存到 ${location}`}><Icon name={task.trashed ? "trash" : "folder"} size={12} />{task.trashed ? <span className="task-location-text"><span>文件已删除</span></span> : <LocationText folder={folder} />}</span>}
                  </div>
                  <div className="task-state" role="cell"><Badge tone={TONE[task.status]} dot={!completed} icon={completed ? "check" : undefined}>{downloadStatusLabel(task)}</Badge></div>
                  <div className="cell-actions" role="cell">{busy.has(task.id) ? <span className="spinner" aria-label="正在处理任务" /> : <>{quick}<Menu label={`${name}的更多操作`} items={[
                    ...(open ? [{ label: "打开", icon: "eye" as const, disabled: opening, restoreFocusOnSelect: true, onSelect: open }] : []),
                    ...(task.status === "running" && diagnostics ? [{ label: "查看下载诊断", icon: "info" as const, onSelect: () => setDiagnosing(task.id) }] : []),
                    ...(task.source ? [
                      { label: "复制来源链接", icon: "copy" as const, onSelect: () => void copySource(task) },
                      { label: "打开来源链接", icon: "external" as const, onSelect: () => openSource(task) },
                    ] : []),
                    ...(task.error ? [{ label: "复制失败原因", icon: "alert" as const, onSelect: () => void copyText(task.error!, "已复制失败原因") }] : []),
                    ...(movableDownload(task) ? [
                      ...(task.status !== "running" ? [{ label: "立即下载", icon: "zap" as const, divider: Boolean(task.source || task.error), onSelect: () => setNow(task) }] : []),
                      { label: "更改保存位置", icon: "move" as const, divider: task.status === "running" && Boolean(task.source || task.error), onSelect: () => setRelocating([task]) },
                    ] : []),
                    ...(canRestart ? [
                      { label: "重新下载", icon: "refresh" as const, divider: !movableDownload(task) && Boolean(task.source || task.error), onSelect: () => setConfirm({ task, action: "restart" }) },
                      { label: "更新下载参数", icon: "settings" as const, onSelect: () => setEdit(task) },
                    ] : []),
                    { label: "删除任务", icon: "trash" as const, danger: true, divider: true, onSelect: () => setConfirm({ task, action: "delete" }) },
                  ]} /></>}</div>
                </div>;
              })}
            </div>}
    </div>
    {page && (pagination.hasPrevious || pagination.hasNext || page.total > DOWNLOAD_PAGE_SIZES[0]) && <footer className="list-footer task-footer">
      <Pagination {...pagination} loading={pagination.loading || pagination.refreshing} total={page.total} pageSize={pageSize} changePageSize={changePageSize} sizes={sizes} /></footer>}
    <details className="task-help"><summary><Icon name="info" size={15} /><span>下载说明</span><Icon name="chevronDown" size={14} /></summary>
      <p>支持{downloadSources(capabilities).join("、")}。网络中断会自动重试，文件直链满足条件时可续传。{restartSources && `${restartSources}任务手动停止后从头下载。`}删除任务会保留已保存的文件。</p>
    </details>
    {dialogs}
  </>;
}

const DOWNLOAD_MODE: Record<NonNullable<api.DownloadDiagnosis["phase"]>, string> = {
  starting: "准备中", http: "直链 · 连接中", parallel: "直链 · 多连接分段", single: "直链 · 单连接", fragmented: "直链 · 分片 MP4 转换", hls: "M3U8 · 分片预读", platform: "平台媒体",
};
const MIB = 1024 * 1024;
const rangeTitle = (connection: api.DownloadConnection) => {
  const match = /^(\d+)-(\d*)$/.exec(connection.range);
  if (!match) return `连接 #${connection.id}`;
  const start = Number(match[1]) / MIB, end = match[2] ? (Number(match[2]) + 1) / MIB : null;
  return end != null ? `${start.toFixed(0)}–${end.toFixed(0)} MB` : `${start.toFixed(0)} MB 起`;
};

/** 看数据给出一句判断：来源首字节、存储写入、中途停顿、最近失败，再看是否只能单连接。 */
function downloadVerdict(value: api.DownloadDiagnosis): DiagnosisVerdict {
  const connections = value.connections ?? [], writes = value.writes ?? [];
  const waiting = connections.filter(item => !item.first_byte && (item.wait ?? 0) > 10);
  if (waiting.length) return { tone: "warning", title: "来源响应慢", detail: `${waiting.length} 个连接超过 10 秒还没收到第一个字节，来源服务器响应慢或在限制连接数；可以在「下载与资源」里减少单个任务的连接数试试。` };
  const slowWrites = writes.filter(item => item.elapsed > 30);
  if (slowWrites.length || writes.length && value.upload_slots.active >= value.upload_slots.limit) return { tone: "warning", title: "写入存储慢",
    detail: `同时写入存储 ${value.upload_slots.active} / ${value.upload_slots.limit}，${writes.length} 个分段在等待或正在上传到存储（Telegram）。读完的分段要写完才会读下一段；可以调整「同时写入存储的分片数」与 Bot 发送间隔。` };
  const stalled = connections.filter(item => item.first_byte && (item.idle ?? 0) > 20);
  if (stalled.length) return { tone: "warning", title: "数据中途停住", detail: `${stalled.length} 个连接超过 20 秒没有收到新数据；连接超时后会自动重试这一段。` };
  const failed = (value.recent ?? []).filter(item => item.phase === "failed");
  if (failed.length) return { tone: "info", title: `最近有 ${failed.length} 个连接失败`, detail: `${failed[0].error || "连接中断"}；失败的分段会自动重试。` };
  if (value.single && value.connections_limit > 1) return { tone: "info", title: "只能单连接下载", detail: "来源不支持按范围分段读取，这个任务改用 1 个连接从头下载。" };
  return { tone: "success", title: "运行正常", detail: connections.length ? "各连接都在正常接收数据。" : "正在准备下一段或处理已下载的数据。" };
}

/** 运行中离线任务的来源连接与存储写入，每秒刷新；只有字节数、状态、范围与耗时。 */
function DownloadDiagnosisDialog({ id, task, onClose }: { id: number; task: api.DownloadTask | null; onClose: () => void }) {
  const [value, setValue] = useState<api.DownloadDiagnosis | null | undefined>(undefined);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const read = () => void api.downloadDiagnosis(id).then(result => { if (alive) { setValue(result); setError(""); } },
      reason => { if (alive) setError(api.errorMessage(reason, "读取诊断失败")); });
    read();
    const timer = window.setInterval(read, 1000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [id]);
  const connections = value?.connections ?? [], writes = value?.writes ?? [];
  const failures = (value?.recent ?? []).filter(item => item.phase === "failed");
  return <Modal title="下载诊断" description={task ? downloadTaskName(task) : undefined} icon="info" size="lg" className={task?.private ? "private-dialog" : ""} onClose={onClose}
    footer={<Button variant="ghost" onClick={onClose}>关闭</Button>}>
    {error ? <Notice tone="danger">{error}</Notice> : value === undefined ? <SkeletonRows rows={3} /> : !value?.running ? <Notice tone="info">这个任务目前没有在运行（排队中、已停止或已经结束）。</Notice> : <div className="diagnosis">
      <DiagnosisMetrics items={[
        { label: "下载方式", value: DOWNLOAD_MODE[value.phase ?? "starting"], detail: `已运行 ${elapsedText(value.elapsed)}` },
        { label: "来源连接", value: `${connections.length} / ${value.connections_limit}`, detail: `共 ${value.totals?.requests ?? 0} 次请求` },
        { label: "写入存储", value: `${value.upload_slots.active} / ${value.upload_slots.limit}`, detail: `本任务已写 ${value.totals?.writes ?? 0} 段 · ${formatBytes(value.totals?.written ?? 0)}`,
          tone: value.upload_slots.active >= value.upload_slots.limit ? "warning" : undefined },
        { label: "失败连接", value: value.totals?.failed ?? 0, detail: failures[0]?.error || "—", tone: value.totals?.failed ? "danger" : "success" },
      ]} />
      <DiagnosisVerdictNotice verdict={downloadVerdict(value)} />
      <DiagnosisSection title="来源连接" hint={task?.size ? `任务进度 ${formatBytes(task.received ?? 0)} / ${formatBytes(task.size)}` : undefined}>
        {!connections.length ? <p className="muted">当前没有打开的来源连接。</p> : <ul className="diagnosis-list">{connections.map(item =>
          <DiagnosisRow key={item.id} title={rangeTitle(item)} phase={item.phase === "connecting" ? "连接中" : "接收中"} tone={item.phase === "connecting" ? "warning" : "accent"}
            size={item.size} received={item.received} meta={[
              item.first_byte ? `首字节 ${elapsedText(item.wait)}` : `已等首字节 ${elapsedText(item.wait)}`,
              item.first_byte && `最后收到 ${elapsedText(item.idle)}前`,
              item.status && `HTTP ${item.status}`,
              `已用 ${elapsedText(item.elapsed)}`,
            ]} />)}</ul>}
      </DiagnosisSection>
      {writes.length > 0 && <DiagnosisSection title="正在写入存储的分段" hint="读完的分段排队上传到存储，写完才释放内存">
        <ul className="diagnosis-list">{writes.map(item => <DiagnosisRow key={item.part} title={`第 ${item.part} 段`} phase="写入中" tone="accent" size={item.size} received={item.size}
          meta={[`已用 ${elapsedText(item.elapsed)}`]} />)}</ul>
      </DiagnosisSection>}
      {failures.length > 0 && <DiagnosisSection title="最近失败的连接">
        <ul className="diagnosis-list">{failures.slice(0, 4).map(item => <DiagnosisRow key={item.id} title={rangeTitle(item)} phase="失败" tone="danger" size={item.size} received={item.received}
          meta={[item.status && `HTTP ${item.status}`, `持续 ${elapsedText(item.elapsed)}`]} error={item.error} />)}</ul>
      </DiagnosisSection>}
    </div>}
  </Modal>;
}

/** 未完成且没有被删除的任务可以更改保存位置；排队、等待恢复、已停止或失败的还可以立即下载。 */
export const movableDownload = (task: api.DownloadTask) => canRestartServerDownload(task) && task.status !== "completed" && !task.trashed;

/** 立即下载：先向服务器查询需要让出的任务（同一账号正在运行、进度最小的一个），确认后插队；让出的任务回到排队，稍后自动继续。 */
function DownloadNowDialog({ task, onClose, onDone }: { task: api.DownloadTask; onClose: () => void; onDone: () => void }) {
  const [plan, setPlan] = useState<api.DownloadNowPlan | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    api.downloadNowPlan(task.id, task.private).then(value => { if (alive) setPlan(value); }, reason => { if (alive) setError(api.errorMessage(reason, "无法读取当前的下载情况")); });
    return () => { alive = false; };
  }, [task.id, task.private]);
  const name = downloadTaskName(task);
  const victim = plan?.victim;
  const victimName = victim ? downloadTaskName(victim) : "";
  const victimPercent = victim ? victim.kind === "hls" && victim.duration ? victim.processed_seconds / victim.duration * 100 : victim.size ? victim.received / victim.size * 100 : null : null;
  const restarts = Boolean(victim && (victim.kind === "hls" || victim.platform));
  async function confirm() {
    try {
      const result = await api.downloadNow(task.id, task.private);
      toast.success(result.victim ? `已开始下载“${name}”，“${downloadTaskName(result.victim)}”已暂停并回到排队` : result.waiting ? `“${name}”已排到队列最前，有空位时最先开始` : `已开始下载“${name}”`);
      onDone();
    } catch (reason) { toast.error(api.errorMessage(reason, "没有完成，请稍后重试")); }
  }
  return <ConfirmDialog title="立即下载" danger={false} confirmLabel="立即下载" onClose={onClose} onConfirm={confirm}
    description={<>
      {error ? error : !plan ? "正在检查当前的下载…"
        : victim ? <>“{name}”会插队立即开始下载。为腾出位置，将暂停正在下载、进度最小的“{victimName}”（{victimPercent !== null ? `已完成 ${Math.floor(victimPercent)}%` : `已下载 ${formatBytes(victim.received)}`}），它会回到排队，有空位后自动继续{restarts ? "；这类任务暂停后需要从头下载" : "，已下载的部分会保留"}。</>
          : plan.waiting ? <>当前的下载位置都被占用，且没有可以暂停的任务（其他用户的任务或 POST 任务不会被暂停）。“{name}”会排到队列最前，有空位时最先开始。</>
            : <>“{name}”会插队立即开始下载。</>}
      {task.method === "POST" && ["stopped", "failed"].includes(task.status) && <> 此任务使用 POST 请求，会重新发送请求和请求体。</>}
    </>} />;
}

/** 更改保存位置：只改目录、文件名不变；正在下载的任务不中断，完成后保存到新位置。私密任务需先解锁，且只能选择私密空间中的目录。 */
function RelocateDialog({ tasks, onClose, onDone }: { tasks: api.DownloadTask[]; onClose: () => void; onDone: () => void }) {
  const access = usePrivateAccess();
  const privateTasks = tasks[0].private;
  const current = downloadTaskFolder(tasks[0]);
  const [destination, setDestination] = useState(current);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 锁定时列表里看不到私密任务的路径：解锁后从私密空间根目录开始选择。
  useEffect(() => { if (privateTasks && access.grant && !api.isPrivatePath(destination)) setDestination(api.PRIVATE_PREFIX); }, [privateTasks, access.grant, destination]);
  if (privateTasks && !access.grant) return <PrivateUnlockDialog description="解锁后才能更改私密空间下载任务的保存位置。" onClose={onClose} onUnlocked={() => undefined} />;
  const single = tasks.length === 1;
  async function save() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const { moved, skipped } = await api.moveDownloads(tasks.map(task => task.id), destination, privateTasks);
      toast.success(`已更改${single ? "" : ` ${moved} 个任务的`}保存位置：${api.privatePathLabel(destination)}${skipped ? `，${skipped} 个已完成或已删除的任务已跳过` : ""}`);
      onDone();
    } catch (reason) { setError(api.errorMessage(reason, "更改失败，请稍后重试")); setBusy(false); }
  }
  return <Modal title={single ? "更改保存位置" : `更改 ${tasks.length} 个任务的保存位置`} description={single ? downloadTaskName(tasks[0]) : undefined} icon="move" size="md" onClose={onClose} dismissible={!busy}
    footer={<><Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
      <Button variant="primary" icon="check" loading={busy} disabled={!ready || (single && destination === current)} onClick={() => void save()}>保存到这里</Button></>}>
    <FolderPicker value={destination} onChange={setDestination} onReady={setReady} />
    <p className="muted">只改变保存目录，文件名不变。正在下载的任务不会中断，完成后保存到新位置；同名文件自动改名。</p>
    {error && <Notice tone="danger">{error}</Notice>}
  </Modal>;
}

/** 进度列：进行中显示进度条与「已下载／总大小 · 速度 · 剩余时间」，完成后显示大小与用时，失败显示原因（点击展开全文）。 */
function DownloadProgress({ task, name }: { task: api.DownloadTask; name: string }) {
  const [expanded, setExpanded] = useState(false);
  const percent = downloadPercent(task);
  const saved = task.stored_bytes || task.received;
  if (task.status === "completed") {
    const average = task.elapsed_seconds > 0 ? saved / Math.max(task.elapsed_seconds, 0.05) : null;
    return <div className="task-progress is-done">
      <span className="task-figure">{formatBytes(saved)}</span>
      <small>{[task.elapsed_seconds > 0 && `用时 ${elapsed(task.elapsed_seconds)}`, average !== null && `平均 ${formatBytes(average)}/s`].filter(Boolean).join(" · ") || "已保存"}</small>
    </div>;
  }
  if (task.status === "failed" && task.error) {
    return <button type="button" className={`task-failure${expanded ? " is-expanded" : ""}`} title={expanded ? "收起" : task.error} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <Icon name="alert" size={13} /><span>{task.error}</span>
    </button>;
  }
  const received = task.kind === "hls" ? saved : task.received;
  const running = task.status === "running";
  const detail = [
    task.status === "queued" && !received ? "等待开始" : task.size ? `${formatBytes(received)} / ${formatBytes(task.size)}` : received ? `已下载 ${formatBytes(received)}` : task.kind === "hls" && task.segments_total ? `${task.segments_done}/${task.segments_total} 段` : "大小未知",
    running && task.speed > 0 && `${formatBytes(task.speed)}/s`,
    running && task.eta_seconds !== null && `约剩 ${seconds(task.eta_seconds)}`,
    task.status === "interrupted" && task.error,
  ].filter(Boolean).join(" · ");
  return <div className={`task-progress is-${task.status}`}>
    <div className="task-progress-bar">
      {percent !== null ? <Progress value={percent} tone={running || task.status === "queued" ? "accent" : "neutral"} label={`${name}下载进度`} />
        : <div className={`task-unknown${running ? " is-running" : ""}`} role="status" aria-label="总大小未知" />}
      {percent !== null && <span className="task-percent">{Math.floor(percent)}%</span>}
    </div>
    <small title={detail}>{detail}</small>
  </div>;
}

function DownloadDialog({ task, initial, initialInput, initialCookies, initialDestination, preferLocal, localOnly = false, capabilities, local, onClose, onComplete }: { task: api.DownloadTask | null; initial?: api.DownloadImport; initialInput?: string; initialCookies?: string;
  /** 桌面版收到的下载链接指定的保存位置（私密时为私密空间根目录）；preferLocal 时这一次在本机执行，不改记住的选择。 */
  initialDestination?: { path: string; private: boolean }; preferLocal?: boolean; localOnly?: boolean; capabilities?: DownloadCapabilities; local?: LocalDownloadRunner; onClose: () => void; onComplete: () => void }) {
  const [input, setInput] = useState(initialInput ?? "");
  // 执行位置（只在桌面版新建时出现）：默认本机，记住上次的选择。
  const [runner, setRunnerState] = useState<"local" | "server">(() => {
    if (!local) return "server";
    if (preferLocal || localOnly) return "local";
    try { return localStorage.getItem(RUNNER_KEY) === "server" ? "server" : "local"; } catch { return "local"; }
  });
  const setRunner = (value: "local" | "server") => {
    setRunnerState(value);
    setSwitched(null);
    setError("");
    // 服务器不处理 M3U8 与 YouTube：切回服务器时改为自动识别。
    if (value === "server") setDownloadType(type => type === "hls" || type === "youtube" || type === "magnet" ? "auto" : type);
    try { localStorage.setItem(RUNNER_KEY, value); } catch { /* 只在本次有效 */ }
  };
  const [switched, setSwitched] = useState<"platform" | "images" | null>(null);
  const [downloadType, setDownloadType] = useState<"auto" | "http" | "hls" | "x" | "youtube" | "magnet">("auto");
  // 在请求分流之前检查整段输入，混合粘贴、上次记住服务器等情况也不能把磁力地址转交出去。
  const hasMagnet = /^\s*magnet:\?/im.test(input);
  const magnet = hasMagnet || downloadType === "magnet";
  const onLocal = Boolean(local) && (magnet || runner === "local");
  const [cookies, setCookies] = useState(initialCookies ?? "");
  const [cookiesOpen, setCookiesOpen] = useState(false);
  const [cookiesFromGrabber, setCookiesFromGrabber] = useState(Boolean(initialCookies));
  const [savedLogins, setSavedLogins] = useState<("x" | "youtube")[]>([]);
  useEffect(() => { if (onLocal && local?.savedLogins) void local.savedLogins().then(setSavedLogins).catch(() => undefined); }, [onLocal, local]);
  const [cookieFileName, setCookieFileName] = useState("");
  const [readingCookie, setReadingCookie] = useState(false);
  const [cookieError, setCookieError] = useState("");
  const cookiePicker = useRef<HTMLInputElement>(null);
  // 更新参数时回填原来的链接、请求头与平台 Cookie，用户只需修改失效的部分。
  const [prefill, setPrefill] = useState<"loading" | "ready" | "failed">(task ? "loading" : "ready");
  useEffect(() => {
    if (!task) return;
    let alive = true;
    void api.downloadSource(task.id, task.private).then(value => {
      if (!alive) return;
      setInput(current => current || value.input);
      setDownloadType(value.download_type);
      if (value.cookies) { setCookies(value.cookies); setCookiesOpen(true); }
      setPrefill("ready");
    }).catch(() => { if (alive) setPrefill("failed"); });
    return () => { alive = false; };
  }, [task]);
  const [candidates, setCandidates] = useState<api.DownloadCandidate[] | null>(initial?.candidates ?? null);
  const [magnetInfo, setMagnetInfo] = useState<MagnetInfo | null>(null);
  const [magnetProgress, setMagnetProgress] = useState<MagnetProgressValue>(null);
  const [magnetRoute, setMagnetRoute] = useState<MagnetRouteValue | null>(null);
  // 进入磁力输入时读取当前的网络线路；回到窗口时重新读取（可能刚在设置里改过代理）。
  useEffect(() => {
    const read = local?.magnet?.route;
    if (!magnet || !read) { setMagnetRoute(null); return; }
    let alive = true;
    const refresh = () => void read().then(value => { if (alive) setMagnetRoute(value); }).catch(() => undefined);
    refresh();
    window.addEventListener("focus", refresh);
    return () => { alive = false; window.removeEventListener("focus", refresh); };
  }, [magnet, local]);
  const [selected, setSelected] = useState(() => new Set<number>(initial?.candidates.map((_, index) => index) ?? []));
  const [destination, setDestination] = useState(initial?.destination ?? (initialDestination
    ? initialDestination.private ? api.PRIVATE_PREFIX + (localOnly ? initialDestination.path : "") : initialDestination.path
    : ""));
  // 来自脚本的私密目标：未解锁时先在本页解锁；手动切换位置时同步意图，避免又被改回私密空间。
  const access = usePrivateAccess();
  const [wantPrivate, setWantPrivate] = useState(Boolean(initial?.private || initialDestination?.private));
  const needsUnlock = wantPrivate && !access.grant;
  // 脚本转交到私密空间的任务直接弹出统一的解锁框；记住的私密位置只提示，由用户点「解锁」。
  const [unlocking, setUnlocking] = useState(Boolean(initial?.private || initialDestination?.private));
  useEffect(() => { if (access.grant) setUnlocking(false); }, [access.grant]);
  useEffect(() => { if (wantPrivate && access.grant && !api.isPrivatePath(destination)) setDestination(api.PRIVATE_PREFIX); }, [wantPrivate, access.grant, destination]);
  // 收件箱优先用于普通下载。记住的私密位置要等解锁后才能取得；脚本转交和手动改选优先。
  const chosen = useRef(Boolean(initialDestination));
  const [automaticInbox, setAutomaticInbox] = useState(false);
  const [destinationLoading, setDestinationLoading] = useState(!task && !initial && !initialDestination);
  const waitingForDestination = destinationLoading && !chosen.current;
  useEffect(() => {
    if (task || chosen.current) return;
    if (!initial) setDestinationLoading(true);
    const controller = new AbortController();
    void api.lastDownloadDestination(controller.signal).then(last => {
      if (controller.signal.aborted || chosen.current) return;
      if (initial) { if (initial.private && last.private) setDestination(last.private); return; }
      const inbox = last.inbox;
      setWantPrivate(last.area === "private");
      setAutomaticInbox(last.area === "normal" && Boolean(inbox?.available && inbox.path));
      if (last.area === "private") setDestination(last.private ?? "");
      else if (inbox?.available && inbox.path) setDestination(inbox.path);
      else setDestination(inbox?.path && last.normal.startsWith(inbox.path) ? "" : last.normal);
    }).catch(() => undefined).finally(() => {
      if (!controller.signal.aborted) setDestinationLoading(false);
    });
    return () => controller.abort();
  }, [task, initial, access.grant]);
  // 每个文件可以附带一张缩略图（本地图片或图片地址），任务创建后提交，下载完成时设为文件的缩略图。
  const [covers, setCovers] = useState<Map<number, Blob>>(new Map());
  const [coverFor, setCoverFor] = useState<number | null>(null);
  const [ready, setReady] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initial?.error ?? "");
  const abort = useRef<AbortController | null>(null);
  const cancelMagnet = useRef<(() => Promise<void>) | null>(null);
  function discardMagnet() {
    void cancelMagnet.current?.().catch(() => undefined);
    cancelMagnet.current = null;
  }
  useEffect(() => () => { abort.current?.abort(); discardMagnet(); }, []);
  function changeCookies(value: string, fileName = "") {
    setCookies(value);
    setCookiesFromGrabber(false);
    setCookieFileName(fileName);
    setCookieError("");
    setSwitched(null);
    setError("");
  }
  async function importCookies(file: File) {
    if (file.size > 32 * 1024) { setCookieError("Cookie 文件不能超过 32 KB"); return; }
    setReadingCookie(true); setCookieError("");
    try {
      const value = await file.text();
      if (!value.trim()) { setCookieError("这个 Cookie 文件是空的"); return; }
      changeCookies(value, file.name);
    } catch { setCookieError("无法读取 Cookie 文件，可以改用粘贴文本"); }
    finally { setReadingCookie(false); }
  }
  function chooseDestination(path: string) {
    chosen.current = true;
    setAutomaticInbox(false);
    setWantPrivate(api.isPrivatePath(path));
    setDestination(path);
    setReady(false);
  }
  async function parse(useServer = false) {
    if (busy || readingCookie) return;
    if (magnet && (!local?.magnet || task || useServer)) { setError(local ? `请更新 ${BRAND} 桌面版后下载磁力链接` : `磁力链接需要在 ${BRAND} 桌面版中下载`); return; }
    if (localOnly && (!onLocal || useServer)) return;
    setBusy(true); setError(""); setSwitched(null);
    const serverParsing = useServer || !onLocal;
    if (useServer) {
      // 用户确认转交时就切换当前表单，失败时也能看到实际发出请求的一端。
      setRunnerState("server"); setDownloadType("x");
    }
    const controller = new AbortController();
    abort.current = controller;
    try {
      if (hasMagnet || downloadType === "magnet") {
        if (!local?.magnet || !/^magnet:\?\S+$/i.test(input.trim())) throw new Error("请一次只粘贴一条以 magnet:? 开头的磁力链接");
        cancelMagnet.current = local.magnet.cancel;
        setMagnetProgress(null);
        const unsubscribe = local.magnet.onProgress?.(value => { if (!controller.signal.aborted) setMagnetProgress(value); });
        let found: MagnetInfo;
        try { found = await local.magnet.parse(input); }
        finally { unsubscribe?.(); }
        if (controller.signal.aborted) return;
        setMagnetInfo(found);
        setCandidates(found.files.map(file => ({ ticket: `magnet:${found.id}:${file.index}`, group: "magnet", name: file.path, source_host: "", method: "GET", kind: "http", content_type: file.type || null, size: file.size, variant: null, warnings: [], header_names: [], body_bytes: 0 })));
        setSelected(defaultMagnetSelection(found.files));
        return;
      }
      let result: { candidates: api.DownloadCandidate[] };
      if (!serverParsing && local) {
        const found = await local.parse(input, downloadType, cookies);
        if (controller.signal.aborted) return;
        if (found.server) {
          // 本机输入可包含来源凭据。交给服务器前由用户确认。
          setSwitched(found.server);
          return;
        }
        result = found;
      } else result = await api.parseDownloads(input, controller.signal, useServer ? "x" : downloadType, cookies);
      if (controller.signal.aborted) return;
      setCandidates(result.candidates); setCovers(new Map());
      const seen = new Set<string>();
      setSelected(new Set(result.candidates.flatMap((candidate, index) => {
        if (task) return index === 0 ? [index] : [];
        if (candidate.variant && seen.has(candidate.group)) return [];
        seen.add(candidate.group); return [index];
      })));
    } catch (reason) {
      if (!controller.signal.aborted) {
        const message = api.errorMessage(reason, "请检查链接或命令后重试");
        setError(magnet ? message : local ? `${serverParsing ? "服务器" : "本机"}解析失败：${message}` : message);
      }
    }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function submit() {
    if (busy || !candidates || !selected.size || !ready || needsUnlock || waitingForDestination) return;
    setBusy(true); setError("");
    const controller = new AbortController();
    abort.current = controller;
    try {
      if (task) {
        await api.controlDownload(task.id, "update", { ticket: candidates[[...selected][0]].ticket }, task.private);
        toast.success("参数已更新，任务已重新加入队列");
        onComplete();
        return;
      }
      const chosenIndexes = [...selected];
      if (onLocal && local) {
        if (magnetInfo) {
          if (!local.magnet) throw new Error("请更新桌面端后重试");
          await local.magnet.select(magnetInfo.id, chosenIndexes.map(index => magnetInfo.files[index].index), destination);
          cancelMagnet.current = null;
          toast.success(`已把 ${chosenIndexes.length} 个磁力文件加入本机下载，完成后自动上传`);
          onComplete();
          return;
        }
        const count = await local.add(chosenIndexes.map(index => ({ ticket: candidates[index].ticket, name: candidates[index].name })), destination);
        toast.success(`已把 ${count} 个任务加入本机下载`);
        onComplete();
        return;
      }
      // 先在浏览器里缩放缩略图：图片有问题时还没创建任务，可以直接更换。
      const images = new Map<number, Record<string, string>>();
      for (const index of chosenIndexes) {
        const cover = covers.get(index);
        if (!cover) continue;
        try { images.set(index, await imageThumbnailSet(cover)); }
        catch (reason) { throw new Error(`${candidates[index].name} 的封面：${api.errorMessage(reason, "图片处理失败")}`); }
      }
      if (controller.signal.aborted) return;
      const { tasks } = await api.createDownloads(chosenIndexes.map(index => ({ ticket: candidates[index].ticket, name: candidates[index].name, ...(candidates[index].folder ? { folder: candidates[index].folder } : {}) })), destination, automaticInbox);
      let failed = 0;
      for (const [position, index] of chosenIndexes.entries()) {
        const value = images.get(index), created = tasks[position];
        if (!value || !created) continue;
        try { await api.setDownloadCover(created.id, value, api.isPrivatePath(destination)); } catch { failed++; }
      }
      if (failed) toast.error(`任务已创建，但 ${failed} 个封面未能提交；下载完成后可在文件菜单「更新封面」中设置`);
      else toast.success(`已把 ${selected.size} 个任务加入下载队列`);
      onComplete();
    } catch (reason) {
      if (controller.signal.aborted) return;
      const expired = initial && reason instanceof api.ApiError && reason.status === 400 && /过期|expired/i.test(reason.message);
      setError(expired ? "解析结果已过期（30 分钟），请回到原网页重新发送。" : api.errorMessage(reason, "创建任务失败，请稍后重试"));
    }
    finally { setBusy(false); }
  }
  // 同一视频的多个清晰度只能选一个：全选时每组取已选的那个，没有时取第一个。
  const groupCount = candidates ? (task ? 1 : new Set(candidates.map((item, index) => item.variant ? item.group : `#${index}`)).size) : 0;
  const allSelected = Boolean(candidates) && selected.size > 0 && selected.size === groupCount;
  const selectedList = candidates ? [...selected].map(index => candidates[index]).filter(Boolean) : [];
  const selectedSize = selectedList.reduce((sum, item) => sum + (item.size ?? 0), 0);
  const unknownSize = selectedList.some(item => item.size === null);
  function toggle(index: number, checked: boolean) {
    if (!candidates) return;
    const candidate = candidates[index];
    setSelected(current => {
      const next = task ? new Set<number>() : new Set(current);
      if (checked) { if (candidate.variant) for (const item of next) if (candidates[item].group === candidate.group) next.delete(item); next.add(index); }
      else next.delete(index);
      return next;
    });
  }
  function selectAll(checked: boolean) {
    if (!candidates) return;
    if (!checked) { setSelected(new Set()); return; }
    const picked = new Map<string, number>();
    candidates.forEach((item, index) => {
      const key = item.variant ? item.group : `#${index}`;
      if (!picked.has(key) || (selected.has(index) && !selected.has(picked.get(key)!))) picked.set(key, index);
    });
    setSelected(new Set(picked.values()));
  }
  const mayUsePlatform = !capabilities || capabilities.x || Boolean(task || initial || cookies);
  const canSendToServer = !magnet && !localOnly && (!capabilities || capabilities.x);
  function stopMagnetParse() {
    abort.current?.abort();
    discardMagnet();
    setMagnetProgress(null);
    setBusy(false);
  }
  const parseLabel = magnet ? "本机解析" : onLocal ? switched ? "重试本机解析" : "本机解析" : local ? "服务器解析" : "解析内容";
  const canEditInput = Boolean(candidates && !initial);
  const typeField = <Field label="下载类型">
    <select className="input" value={hasMagnet && local?.magnet ? "magnet" : downloadType} disabled={busy || hasMagnet} onChange={event => {
      setDownloadType(event.target.value as typeof downloadType); setSwitched(null); setError("");
    }}>
      <option value="auto">自动识别</option><option value="http">文件直链</option>
      {onLocal ? DOWNLOAD_SOURCES.filter(item => item.value !== "magnet" || local?.magnet).map(item => <option value={item.value} key={item.value}>{item.label}</option>) : SERVER_SOURCES.filter(item => !capabilities || serverEnabled(capabilities, item.value) || item.value === downloadType).map(item =>
        <option value={item.value} key={item.value}>{item.label}{capabilities && !serverEnabled(capabilities, item.value) ? "（当前未启用）" : ""}</option>)}
    </select>
  </Field>;
  return <Modal title={task ? "更新下载参数" : candidates ? "确认下载" : "添加下载"} icon="download" size="lg" onClose={onClose} dismissible={!busy || !candidates}
    className={`download-dialog${candidates ? " is-review" : ""}`}
    initialFocus={candidates ? "dialog" : "auto"}
    description={candidates ? magnetInfo ? `在本机下载后按原目录结构上传到保存位置，每次最多选择 ${MAGNET_SELECT_LIMIT} 个文件。` : onLocal ? "下载到本机后上传到保存位置。" : undefined
      : task ? "可修改原来的链接和请求参数，再解析并选择要重新下载的文件。"
      : localOnly || local ? undefined : downloadInputHint(capabilities)}
    footer={<>
      {switched && canSendToServer && <p className="field-hint download-fallback-scope">转交会发送链接和已填写的请求参数（含 Cookie）。</p>}
      {!canEditInput && <Button disabled={busy && Boolean(candidates)} onClick={onClose}>取消</Button>}
      {candidates ? <>
        {canEditInput && <Button variant="ghost" className="download-review-back" icon="arrowLeft" disabled={busy} onClick={() => { discardMagnet(); setMagnetInfo(null); setMagnetProgress(null); setCandidates(null); setError(""); setSwitched(null); }}>返回编辑</Button>}
        <Button variant="primary" loading={busy} disabled={!selected.size || Boolean(magnetInfo && selected.size > MAGNET_SELECT_LIMIT) || !ready || needsUnlock || waitingForDestination} onClick={() => void submit()}>
          {task ? "更新并重新下载" : groupCount > 1 && selected.size ? `下载 ${selected.size} 个文件` : "开始下载"}
        </Button>
      </> : <>
        {switched && canSendToServer && <Button disabled={busy || readingCookie} onClick={() => void parse(true)}>交给服务器解析</Button>}
        {magnet && busy && <Button onClick={stopMagnetParse}>停止解析</Button>}
        <Button variant="primary" loading={busy || prefill === "loading"} disabled={!input.trim() || readingCookie || localOnly && !local || magnet && (!local?.magnet || magnetRoute?.mode === "blocked")} onClick={() => void parse()}>{busy ? magnet ? "正在解析" : "正在读取文件信息" : parseLabel}</Button>
      </>}
    </>}>
    <div className={candidates ? "download-review" : "form"}>
      {!candidates ? <>{prefill === "failed" && <Notice tone="warning" role="status">无法读取原来的下载参数，请重新粘贴链接或命令。</Notice>}
        {local && !localOnly && <div className="download-runner">
          <Field label="执行位置">
            <Segmented label="执行位置" value={magnet ? "local" : runner} showLabels disabled={busy || magnet} onChange={setRunner}
              options={[{ value: "local", label: "本机", icon: "monitor" }, { value: "server", label: "服务器", icon: "cloud" }]} />
          </Field>
          {typeField}
          <p className="field-hint" role="status">{magnet
            ? !magnetRoute ? "磁力链接只在本机下载，完成后自动上传。"
              : magnetRoute.mode === "proxy" ? `磁力链接只在本机下载，经代理 ${magnetRoute.label} 连接，不会直连节点。`
              : magnetRoute.mode === "direct" ? "磁力链接只在本机下载，直接连接节点，其他节点能看到你的 IP 地址。"
              : "磁力链接只在本机下载，当前无法连接，原因见下方。"
            : onLocal
            ? local.magnet ? "支持直链、磁力链接、M3U8、YouTube 和 X 视频。本机下载后自动上传。" : "支持直链、M3U8、YouTube 和 X 视频。本机下载后上传，退出应用时暂停。"
            : capabilities?.x ? "服务器支持直链和 X，退出应用后仍会继续下载。" : "服务器可下载直链，退出应用后仍会继续下载。"}</p>
        </div>}
        {localOnly ? <Notice icon="link" role="status">{local ? "已接收抓取脚本的原始请求参数。点击「本机解析」查看候选文件。" : "当前桌面外壳缺少本机下载组件，请更新桌面版。"}</Notice> : <Field label="链接或下载命令" hint={magnet ? "每次一条以 magnet:? 开头的链接。" : task ? "可替换过期的签名或 Cookie。粘贴的 curl 命令仅用于读取请求参数。" : local
          ? `直链每行一个。${onLocal || mayUsePlatform ? "平台链接每次一个。" : ""}也可粘贴带请求参数的 curl 命令。`
          : `${mayUsePlatform ? "平台链接每次一个。" : ""}多个直链每行一个。curl 命令可提供请求头、Cookie 或文本请求体。`}>
          <textarea className="input mono download-input" data-initial-focus="" rows={4} autoComplete="off" autoCapitalize="none" spellCheck={false} value={input} disabled={busy || prefill === "loading"} onChange={event => { setInput(event.target.value); setSwitched(null); setError(""); }} placeholder={local ? "粘贴下载链接或 curl 命令" : "https://example.com/video.mp4\n\ncurl 'https://example.com/file.zip' -H 'Cookie: …'"} />
        </Field>}
        {(!local || localOnly) && typeField}
        {magnet && !local?.magnet && <Notice tone="warning">{local ? `磁力链接需要更新 ${BRAND} 桌面版后下载` : `磁力链接需要在 ${BRAND} 桌面版中下载`}，本次输入不会发给服务器。</Notice>}
        {magnet && local?.magnet && magnetRoute?.mode === "blocked" && <Notice tone="warning" role="status">
          <span>{magnetRoute.message}</span>
          {local.magnet.openSettings && <Button size="sm" className="magnet-settings-link" icon="settings" onClick={local.magnet.openSettings}>打开网络代理设置</Button>}
        </Notice>}
        {magnet && busy && <p className="field-hint magnet-progress" role="status"><span className="spinner" aria-hidden="true" />{magnetProgressText(magnetProgress)}</p>}
        {!magnet && (mayUsePlatform || onLocal) && <details className="download-cookie-options" open={cookiesOpen} onToggle={event => {
          const details = event.currentTarget;
          setCookiesOpen(details.open);
          if (details.open && local) requestAnimationFrame(() => {
            if (details.isConnected && details.open) details.scrollIntoView({ block: "nearest" });
          });
        }}>
          <summary><Icon name="lock" size={15} /><span>平台登录 Cookie</span><span className="download-cookie-optional">{cookiesFromGrabber ? "来自抓取脚本" : cookies ? "已填写" : "可选"}</span><Icon name="chevronDown" size={15} className="download-cookie-chevron" /></summary>
          <div className="download-cookie-body">
            {!cookieFileName && !cookiesFromGrabber && <Field label="Cookie 文本"><textarea className="input mono download-cookie-input" rows={3} autoComplete="off" autoCapitalize="none" spellCheck={false} value={cookies} disabled={busy || readingCookie}
              onChange={event => changeCookies(event.target.value)} placeholder="粘贴 name=value 文本或 cookies.txt 内容" /></Field>}
            <div className="download-cookie-actions">
              <Button size="sm" icon="fileText" loading={readingCookie} disabled={busy} onClick={() => cookiePicker.current?.click()}>{cookieFileName ? "更换文件" : "导入 cookies.txt"}</Button>
              <input ref={cookiePicker} type="file" accept=".txt,text/plain" hidden onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void importCookies(file);
              }} />
              <span className="download-cookie-file-status" role="status" title={cookieFileName}>{cookieFileName ? `已导入 ${cookieFileName}` : cookiesFromGrabber ? "已接收浏览器登录参数" : "最多 32 KB"}</span>
              {(cookieFileName || cookiesFromGrabber) && <Button size="sm" variant="ghost" disabled={busy || readingCookie} onClick={() => changeCookies("")}>清除 Cookie</Button>}
            </div>
            {cookieError && <p className="field-error" role="alert">{cookieError}</p>}
            <p className="field-hint">{onLocal ? savedLogins.length
              ? `留空时使用已保存的 ${savedLogins.map(site => site === "x" ? "X" : "YouTube").join("、")} 登录（设置 →「平台账号」）。填写的 Cookie 只在这台电脑上使用，带登录信息时解析成功后记住。`
              : "留空可尝试公开访问。登录 Cookie 仅在本机使用，解析成功后保存在这台电脑上。" : "服务器解析会发送此处的 Cookie。留空可尝试公开访问。"}</p>
          </div>
        </details>}
        {switched && <Notice tone="info" role="status" className="download-server-fallback">
          {switched === "images" ? "本机未识别到可下载的 X 视频。" : "当前桌面版暂时无法解析这条 X 链接。"}
          {switched === "images" && <p>如果浏览器登录后能播放，导入同一 X 账号的 Cookie 再重试本机解析。</p>}
          {!localOnly && !canSendToServer && <p>当前服务器未启用 X 解析。</p>}
        </Notice>}</> : <>
        {magnetInfo ? <MagnetReview info={magnetInfo} selected={selected} onChange={setSelected} disabled={busy} /> : <div className="download-candidate-section">
          {candidates.length > 1 && <div className="download-review-bar">
            {!task && <label className="download-review-select"><Checkbox checked={allSelected} indeterminate={selected.size > 0 && !allSelected} label="全选" onChange={selectAll} /><span>全选</span></label>}
            <span className="download-review-count" role="status">{task ? "选择一个文件重新下载" : <>已选 <strong>{selected.size}</strong> / {groupCount} 个</>}</span>
            {selectedSize > 0 && <span className="download-review-size">{formatBytes(selectedSize)}{unknownSize ? " 以上" : ""}</span>}
          </div>}
          <div className="download-candidates" role="group" aria-label="选择要下载的文件">
            {candidates.map((candidate, index) => {
              const checked = selected.has(index);
              const kind = kindOf(candidate);
              const type = candidate.variant ?? kindLabel(kind);
              const hasDetails = candidate.header_names.length > 0 || candidate.body_bytes > 0;
              return <div className={`download-candidate${checked ? " is-selected" : ""}`} key={candidate.ticket}>
                <label className="download-candidate-check"><Checkbox checked={checked} label={`下载 ${candidate.name}${candidate.variant ? ` ${candidate.variant}` : ""}`} onChange={value => toggle(index, value)} /></label>
                {task || onLocal ? <span className="download-candidate-tile"><FileTile kind={kind} /></span>
                  : <CoverTile image={covers.get(index) ?? null} name={candidate.name} kind={kind} disabled={busy}
                    onEdit={() => setCoverFor(index)} onRemove={() => setCovers(current => { const next = new Map(current); next.delete(index); return next; })} />}
                <div className="download-candidate-copy">
                  {task ? <strong className="download-candidate-name" title={candidate.name}>{candidate.name}</strong>
                    : <label className="download-name-edit"><input className="input download-name" aria-label={`文件 ${index + 1} 的名称`} title={candidate.name}
                      value={candidate.name} spellCheck={false} disabled={busy}
                      onChange={event => setCandidates(current => current?.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item) ?? null)} />
                      <Icon name="edit" size={14} /></label>}
                  <div className="download-candidate-meta">
                    {candidate.source_host && <span>{candidate.source_host}</span>}
                    <span>{type}</span>
                    {candidate.size !== null && <span>{formatBytes(candidate.size)}</span>}
                    {candidate.folder && <span className="is-folder"><Icon name="folder" size={12} />{candidate.folder}</span>}
                    {covers.has(index) && <span className="is-cover"><Icon name="image" size={12} />已设封面</span>}
                  </div>
                  {(hasDetails || candidate.method === "POST" || candidate.warnings.length > 0) && <div className="download-candidate-notes">
                    {hasDetails && <details><summary>请求参数<Icon name="chevronDown" size={12} /></summary><p>{[
                      candidate.header_names.length ? `请求头：${candidate.header_names.join("、")}` : "",
                      candidate.body_bytes > 0 ? `文本请求体 ${formatBytes(candidate.body_bytes)}` : "",
                    ].filter(Boolean).join(" · ")}。凭据已隐藏。</p></details>}
                    {candidate.method === "POST" && <p className="tone-warning">点击开始才发送 POST 请求；中断后需要手动重新发送。</p>}
                    {candidate.warnings.map((warning, i) => <p className="tone-warning" key={i}>{warning}</p>)}
                  </div>}
                </div>
              </div>;
            })}
          </div>
        </div>}
        <div className="download-review-foot">
          {task ? <p className="muted">保存位置：{task.private && !api.isPrivatePath(task.key) ? "私密空间" : api.privatePathLabel(task.key)}</p>
            : needsUnlock ? <div className="download-import-unlock">
              <div className="download-import-unlock-head"><Icon name="lock" size={18} /><div><strong>保存到私密空间需要先解锁</strong><p className="muted">{initial ? `解锁只在当前 ${BRAND} 页面完成，脚本和原网页拿不到你的密码。` : "上次保存到了私密空间，解锁后继续使用那个位置。"}</p></div>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => chooseDestination("")}>改存普通目录</Button>
                <Button size="sm" variant="primary" icon="unlock" disabled={busy} onClick={() => setUnlocking(true)}>解锁</Button></div>
            </div>
            : <><fieldset className="settings-fieldset" disabled={busy}><DestinationPicker key={access.grant ? "unlocked" : "locked"} value={destination} allowPrivate onChange={chooseDestination} onReady={setReady} /></fieldset>
              {waitingForDestination && <LoadingState inline label="正在读取默认保存位置…" />}
              <p className="muted">同名文件会自动改名。</p></>}
          {error && <Notice tone="danger">{error}</Notice>}
        </div>
      </>}
      {!candidates && error && <Notice tone="danger">{error}</Notice>}
    </div>
    {unlocking && needsUnlock && <PrivateUnlockDialog description={initial ? `解锁只在当前 ${BRAND} 页面完成，脚本和原网页拿不到你的密码。` : "解锁后保存到私密空间。"}
      onClose={() => setUnlocking(false)} onUnlocked={() => setUnlocking(false)} />}
    {coverFor !== null && candidates?.[coverFor] && <CoverPickerDialog name={candidates[coverFor].name} onClose={() => setCoverFor(null)}
      onPick={image => { setCovers(current => new Map(current).set(coverFor, image)); setCoverFor(null); }} />}
  </Modal>;
}

/** 解析结果里每个文件的缩略图：默认自动生成，可换成自己的图片。 */
function kindOf(candidate: api.DownloadCandidate) {
  return candidate.media_type ?? getFileKind(candidate.content_type ?? null, candidate.name);
}

/** 文件行左侧的方块：没有封面时显示类型图标，点击设置封面；已设置时显示图片，可更换或移除。 */
function CoverTile({ image, name, kind, disabled, onEdit, onRemove }: { image: Blob | null; name: string; kind: ReturnType<typeof getFileKind>; disabled: boolean; onEdit: () => void; onRemove: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!image) { setUrl(null); return; }
    const value = URL.createObjectURL(image); setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [image]);
  return <span className={`download-candidate-tile is-cover${url ? " has-image" : ""}`}>
    <button type="button" className="download-cover-button" disabled={disabled} onClick={onEdit}
      aria-label={image ? `更换 ${name} 的封面` : `为 ${name} 设置封面（下载完成后使用，不设置时自动生成）`}
      title={image ? "更换封面" : "设置封面（不设置时自动生成）"}>
      {url ? <img src={url} alt="" /> : <FileTile kind={kind} />}
      <span className="download-cover-hint" aria-hidden="true"><Icon name={image ? "edit" : "image"} size={14} /></span>
    </button>
    {image && <button type="button" className="download-cover-remove" disabled={disabled} onClick={onRemove} aria-label={`移除 ${name} 的封面`} title="移除封面"><Icon name="x" size={10} /></button>}
  </span>;
}
