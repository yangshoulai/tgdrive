import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import * as api from "../api";
import { CACHE_STALLED_MESSAGE, isCacheStalled, automaticCacheTasks, stopAutomaticCacheTask, diagnoseFileCache, removeCachedItems, type CacheDiagnosis, isCacheTaskGone, isFatalCacheError, loadNormalCacheQueue, saveNormalCacheQueue, loadPrivateCacheQueue, savePrivateCacheQueue, startCacheGroup, beginFileCache, cachedFiles, cachedItems, cacheFileId, cacheIndex, cacheRuntimeSettings, cacheStats, cacheSupported, cancelFileCache, clearCache, listCacheGroup, cacheDirectoryInfo, cacheQuota, regrantCacheDirectory, type CacheDirectoryInfo, releaseCacheGroup, removeFileCache, stepFileCache, type CacheFile, type CachedFileState, type CachedItem, type CacheStats, type FileCacheState } from "../cache-client";
import { BRAND } from "../brand";
import { usePageSize } from "../pagination";
import { effectiveMiB, manualFileLimit } from "../cache-store";
import { FileVisual, canPreview, getFileKind } from "../files";
import { usePreview } from "./preview-host";
import { Badge, Button, Checkbox, ConfirmDialog, EmptyState, Icon, IconButton, KeyValue, Menu, Modal, Notice, PageHeader, Pagination, Progress, SearchInput, Segmented, SkeletonRows, Tabs, copyText, formatBytes, formatDateTime, toast, useDocumentTitle, type MenuItem, type Tone } from "../ui";
import { usePrivateAccess } from "./private-session";
import { PrivateUnlockDialog } from "./private-unlock";
import { TASK_PAGE_SIZES, LocationText, TaskControls, TaskListFooter, TaskStats, remainingText, useTaskList, useTransferRates, type TaskFilter, type TaskStat } from "./task-list";
import { cacheFolderFiles } from "./cache-folders";
import { rememberMediaCopy } from "../media-cache";
import { DiagnosisMetrics, DiagnosisRow, DiagnosisSection, DiagnosisVerdictNotice, seconds, useDiagnosticsEnabled, type DiagnosisVerdict } from "./diagnosis";

export type CacheReport = { state: "none" | "partial" | "auto" | "manual" | "caching"; percent?: number; blocked?: string };
/** retrying：暂时失败后正在等待第几次自动重试（已缓存的块保留，从缺失处继续）。 */
type CacheJob = { id: string; file: CacheFile; origin?: "manual" | "auto"; note?: string; group?: string; status: "queued" | "active" | "paused" | "done" | "error" | "canceled"; bytes: number; size: number; error: string; waiting: boolean; retrying?: number; addedAt: number; completedAt?: number };
type FolderCacheJob = { id: string; prefixes: string[]; group?: string; status: "active" | "error"; files: number; error: string; toastId?: number };
type CacheReadError = "timeout" | "unavailable";
type Queue = {
  /** 浏览器支持且设备已开启本机缓存；否则不显示缓存按钮与菜单项。 */
  available: boolean;
  /** 本机缓存的设置是否已读到：读到之前不提示「已关闭」。 */
  checked: boolean;
  readError: CacheReadError | null;
  /** 文件助手用来识别浏览器存储超时。 */
  stalled: boolean;
  restoring: boolean;
  restoreFailed: boolean;
  retryReading: () => void;
  /** 私密文件可以缓存（这台设备开启了私密缓存且私密空间已解锁）。 */
  privateReady: boolean;
  /** 这台设备开启了私密缓存（不论是否解锁）：锁定时据此提示解锁后查看私密缓存。 */
  privateEnabled: boolean;
  /** states：预览等单独关注的文件的实时状态；cached：这台设备上全部已缓存文件的索引（区分自动与手动），文件列表只看这一份。 */
  jobs: CacheJob[]; jobsByFile: ReadonlyMap<string, CacheJob>; states: Map<string, FileCacheState>; cached: Map<string, CachedFileState>; showTasks: () => void;
  folders: FolderCacheJob[]; enqueueFolders: (prefixes: string[]) => void; cancelFolder: (id: string) => void; retryFolder: (id: string) => void;
  watch: (owner: string, files: CacheFile[]) => () => void;
  /** 私密文件只在这台设备开启了私密缓存且私密空间已解锁时可以缓存。 */
  canCache: (file: CacheFile) => boolean; enqueue: (file: CacheFile) => void; enqueueMany: (files: CacheFile[]) => number;
  cancel: (id: string) => void; pause: (id: string) => void; retry: (id: string) => void; clear: () => void; removeJobs: (ids: string[]) => void;
  inspect: (file: CacheFile) => void; remove: (files: CacheFile | CacheFile[]) => void;
  /** 清除文件夹（含子文件夹）在这台设备上的缓存，可连同另外选中的文件一起；先统计再确认。 */
  removeFolders: (prefixes: string[], files?: CacheFile[]) => void;
  /** 不弹确认直接清除（文件助手卡片：点击卡片本身就是确认）。 */
  forget: (files: CacheFile[]) => Promise<void>;
  /** 文件助手查询用：重新读取一次缓存索引，返回每个文件的状态。 */
  report: (files: CacheFile[]) => Promise<CacheReport[]>;
};
type CacheAvailability = Pick<Queue, "available" | "privateReady">;
type FileQueue = CacheAvailability & Pick<Queue, "watch" | "showTasks" | "inspect" | "enqueue" | "canCache" | "remove" | "cached" | "states" | "jobsByFile">;
const CacheContext = createContext<Queue | null>(null);
type CacheStore = { current: Queue | null; listeners: Set<() => void>; subscribe: (listener: () => void) => () => void };
const CacheStoreContext = createContext<CacheStore | null>(null);
const noSubscription = () => () => undefined;
const nameOf = (file: CacheFile) => file.key.split("/").at(-1) || file.key;
const isRunning = (job: CacheJob) => job.status === "queued" || job.status === "active";
const percentOf = (bytes: number, size: number, complete = false) => complete ? 100 : size ? Math.min(99, Math.floor(bytes / size * 100)) : 0;
const cacheFile = ({ key, etag, size, content_type }: CacheFile): CacheFile => ({ key, etag, size, content_type });
const sameCacheState = (a: FileCacheState | undefined, b: FileCacheState | undefined) =>
  a === b || Boolean(a && b && a.bytes === b.bytes && a.size === b.size && a.complete === b.complete);

export function isCompleteManualCache(file: CacheFile, state?: CachedFileState) {
  return Boolean(state?.complete && state.manual && state.size === file.size && state.bytes === file.size);
}

/** 快照可能早于缓存写入提交。恢复前以本机同层、同版本、同大小的条目核对，避免已完成任务再次进入调度。 */
export function reconcileRestoredJobs(jobs: CacheJob[], index: ReadonlyMap<string, CachedFileState>) {
  const now = Date.now();
  return jobs.map(job => {
    if (!isRunning(job)) return job;
    const state = index.get(cacheFileId(job.file));
    if (isCompleteManualCache(job.file, state)) return { ...job, status: "done" as const, bytes: job.file.size, size: job.file.size, waiting: false, retrying: undefined, error: "", completedAt: now };
    const bytes = state?.size === job.file.size ? Math.min(state.bytes, job.file.size) : 0;
    return bytes === job.bytes ? job : { ...job, bytes };
  });
}

/** 手动任务接管同一层、同一内容版本；旧自动查询的迟到回复也不能重新显示被接管的记录。
 *  手动任务结束后新产生的自动读取仍可显示（例如用户清掉副本后重新预览）。 */
export function mergeCacheJobs(manual: CacheJob[], automatic: CacheJob[]): CacheJob[] {
  const known = new Map(manual.map(job => [cacheFileId(job.file), job]));
  return [...manual, ...automatic.filter(job => {
    const found = known.get(cacheFileId(job.file));
    return !found || !isRunning(found) && job.addedAt > found.addedAt;
  })].sort((a, b) => a.addedAt - b.addedAt);
}

/** 已按加入时间排序。优先取手动运行项、自动运行项、最早完成项，否则取最新历史。 */
export function indexCacheJobs(jobs: CacheJob[]) {
  const index = new Map<string, CacheJob>();
  const rank = (job: CacheJob) => isRunning(job) ? job.origin === "auto" ? 2 : 3 : Number(job.status === "done");
  for (const job of jobs) {
    const key = cacheFileId(job.file), previous = index.get(key), priority = rank(job);
    if (!previous || priority > rank(previous) || priority === 0 && rank(previous) === 0) index.set(key, job);
  }
  return index;
}

/** 网络抖动、Worker 被浏览器回收、其他页面占用等暂时失败按此间隔自动续传；连续失败（期间没有新进度）超过次数才算失败。 */
const RETRY_DELAYS = [1000, 3000, 8000, 15000, 30000, 60000];
const CACHE_INDEX_INTERVAL = 2500;
const QUEUE_SAVE_INTERVAL = 5000;

function pause(signal: AbortSignal, delay = 1500) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); resolve(); };
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new DOMException("缓存已取消", "AbortError")); };
    const timer = setTimeout(finish, delay);
    if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  });
}

/** 刷新页面后恢复的任务记录，按账号分开：普通文件存在 IndexedDB；私密文件交给 Worker 用私密层密钥加密保存，
 * 只有解锁后才能读写（不以明文写入浏览器存储）。进行中与排队的任务恢复后自动从已缓存处续传；退出登录或关闭本机缓存时删除。 */
const SAVED_VERSION = 1, SAVED_LIMIT = 1000;
type SavedQueue = { version: number; jobs: CacheJob[]; folders: string[][] };
function parseQueue(text: string | null, privateTier: boolean): SavedQueue | null {
  try {
    const value = JSON.parse(text ?? "null") as Partial<SavedQueue> | null;
    if (!value || value.version !== SAVED_VERSION || !Array.isArray(value.jobs)) return null;
    const statuses = new Set(["queued", "active", "paused", "done", "error", "canceled"]);
    const jobs = value.jobs.filter(job => job && typeof job.id === "string" && job.file && typeof job.file.key === "string" && typeof job.file.etag === "string"
      && typeof job.file.size === "number" && api.isPrivatePath(job.file.key) === privateTier && statuses.has(job.status))
      .map(job => ({ ...job, file: cacheFile(job.file), group: undefined, status: job.status === "active" ? "queued" as const : job.status, waiting: false, retrying: undefined }));
    const folders = Array.isArray(value.folders) ? value.folders.filter(prefixes => Array.isArray(prefixes) && prefixes.length > 0
      && prefixes.every(prefix => typeof prefix === "string" && api.isPrivatePath(prefix) === privateTier)) : [];
    return { version: SAVED_VERSION, jobs, folders };
  } catch { return null; }
}
/** 序列化一层的队列；没有任何记录时返回空字符串（表示删除）。 */
function serializeQueue(jobs: CacheJob[], folders: FolderCacheJob[], privateTier: boolean) {
  const tier = jobs.filter(job => api.isPrivatePath(job.file.key) === privateTier);
  // 进行中与排队的任务全部保留，历史记录只留最近的部分。
  const running = tier.filter(isRunning), history = tier.filter(job => !isRunning(job)).slice(-SAVED_LIMIT);
  const prefixes = folders.filter(folder => folder.status === "active").map(folder => folder.prefixes.filter(prefix => api.isPrivatePath(prefix) === privateTier)).filter(list => list.length);
  const stored = [...history, ...running].map(({ group: _group, retrying: _retrying, ...job }) => ({ ...job, file: cacheFile(job.file), waiting: false }));
  return stored.length || prefixes.length ? JSON.stringify({ version: SAVED_VERSION, jobs: stored, folders: prefixes }) : "";
}
const readQueueIndex = (privateTier: boolean) => cacheIndex(privateTier, true).then(items => new Map(items.map(({ id, ...state }) => [id, state])));

/** 队列属于已登录的应用外壳；已加入的缓存任务不受私密空间锁定影响。owner 区分账号，用于刷新后恢复任务。 */
export function CacheTasksProvider({ enabled, owner, onOpenTasks, onActiveChange, children }: { enabled: boolean; owner?: string; onOpenTasks: () => void; onActiveChange?: (count: number) => void; children: ReactNode }) {
  const access = usePrivateAccess();
  const [privateCacheEnabled, setPrivateCacheEnabled] = useState(false);
  const privateReady = enabled && privateCacheEnabled && Boolean(access.grant);
  const [jobs, setJobs] = useState<CacheJob[]>([]), jobsRef = useRef(jobs);
  const jobPositions = useRef(new Map<string, number>()), progressTimer = useRef<number | undefined>();
  const [automaticJobs, setAutomaticJobs] = useState<CacheJob[]>([]), automaticRef = useRef(automaticJobs);
  automaticRef.current = automaticJobs;
  const [folders, setFolders] = useState<FolderCacheJob[]>([]), foldersRef = useRef(folders);
  const folderControllers = useRef(new Map<string, AbortController>());
  // renewed：最近一次重新登记的时间；同一组里几个文件同时发现任务已结束时只重新登记一次。
  const groups = useRef(new Map<string, { ready: Promise<void>; paths: string[]; renewed?: number }>());
  const [states, setStates] = useState(new Map<string, FileCacheState>());
  const statesRef = useRef(states); statesRef.current = states;
  const [cached, setCached] = useState(new Map<string, CachedFileState>());
  const cachedRef = useRef(cached); cachedRef.current = cached;
  const [wake, setWake] = useState(0);
  const [details, setDetails] = useState<CacheFile | null>(null), [removing, setRemoving] = useState<CacheFile[] | null>(null);
  const [folderRemoving, setFolderRemoving] = useState<{ prefixes: string[]; files: CacheFile[]; count: number; bytes: number } | null>(null);
  // 页面按设备设置启动文件任务，Worker 跨标签页执行同一上限。
  const active = useRef(new Map<string, AbortController>());
  const [available, setAvailable] = useState(false);
  const [manualFiles, setManualFiles] = useState(() => manualFileLimit(undefined));
  const [checked, setChecked] = useState(false), [settingsError, setSettingsError] = useState<CacheReadError | null>(null);
  const [indexStalled, setIndexStalled] = useState(false), [restoreFailed, setRestoreFailed] = useState(false);
  const watching = useRef(new Map<string, CacheFile[]>()), ready = useRef({ enabled, privateReady, available, privateCacheEnabled });
  ready.current = { enabled, privateReady, available, privateCacheEnabled };
  const prepareGroup = useCallback((paths: string[], id: string) => {
    const task = startCacheGroup(id, paths);
    task.catch(() => undefined);
    groups.current.set(id, { ready: task, paths });
    return id;
  }, []);
  /** 服务端已没有这个任务组（服务重启）：在已解锁时用当前授权重新登记同一组路径；锁定时交给用户解锁后重试。 */
  const renewGroup = useCallback(async (id: string) => {
    const group = groups.current.get(id);
    if (!group) throw new Error("缓存任务已结束，请重新加入缓存");
    if (!ready.current.privateReady) throw new Error("服务器上的缓存任务已结束，请解锁私密空间后点「重试」继续");
    if (!group.renewed || Date.now() - group.renewed > 5000) {
      group.renewed = Date.now();
      group.ready = startCacheGroup(id, group.paths);
      group.ready.catch(() => undefined);
    }
    await group.ready;
  }, []);
  const refreshRef = useRef<() => void>(() => undefined);
  const readSettingsRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    // 登录状态还在检查时，尚未读取设备设置，不能把它当作设备关闭了缓存。
    if (!enabled || !cacheSupported()) { setAvailable(false); setPrivateCacheEnabled(false); setChecked(false); setSettingsError(null); return; }
    setChecked(false);
    let alive = true, pending = false, again = false, timer = 0;
    const read = () => {
      if (!alive) return;
      if (pending) { again = true; return; }
      window.clearTimeout(timer); pending = true;
      void cacheRuntimeSettings().then(settings => {
        if (!alive) return;
        setAvailable(settings.enabled);
        setPrivateCacheEnabled(settings.private);
        setManualFiles(manualFileLimit(settings.manualFiles));
        setChecked(true); setSettingsError(null);
        if (!settings.enabled && owner) void saveNormalCacheQueue(owner, "").catch(() => undefined);
      }).catch(reason => {
        // 没有回复不等于关闭：保留上次读到的开关和并发设置，排队记录照常保留。
        if (!alive) return;
        setSettingsError(isCacheStalled(reason) ? "timeout" : "unavailable");
        timer = window.setTimeout(read, 15_000);
      }).finally(() => { pending = false; if (again) { again = false; read(); } });
    };
    readSettingsRef.current = read; read();
    window.addEventListener("tessera:cache-settings-changed", read);
    return () => { alive = false; readSettingsRef.current = () => undefined; window.clearTimeout(timer); window.removeEventListener("tessera:cache-settings-changed", read); };
  }, [enabled, owner]);
  // 本地缓存目录的授权在浏览器重启后可能需要重新确认：每次登录提示一次，点击提示中的按钮即可授权（需要用户点击）。
  useEffect(() => {
    if (!enabled || !available) return;
    let alive = true;
    void cacheDirectoryInfo().then(folder => {
      if (!alive || !folder || folder.permission === "granted" || sessionStorage.getItem("tessera:cache-regrant")) return;
      sessionStorage.setItem("tessera:cache-regrant", "1");
      toast.info(`本机缓存文件夹「${folder.name}」需要重新授权`, { label: "重新授权", onClick: () => void regrantCacheDirectory().catch(() => undefined) });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [enabled, available]);
  const publishJobs = useCallback(() => {
    window.clearTimeout(progressTimer.current); progressTimer.current = undefined;
    setJobs(jobsRef.current);
  }, []);
  const update = useCallback((apply: (value: CacheJob[]) => CacheJob[]) => {
    const next = apply(jobsRef.current);
    if (next === jobsRef.current) return;
    jobsRef.current = next;
    jobPositions.current = new Map(next.map((job, position) => [job.id, position]));
    publishJobs();
  }, [publishJobs]);
  const patchJob = useCallback((id: string, change: Partial<CacheJob>, defer = false) => {
    const position = jobPositions.current.get(id);
    if (position === undefined) return;
    const previous = jobsRef.current[position];
    if ((Object.keys(change) as (keyof CacheJob)[]).every(key => change[key] === previous[key])) return;
    // 第一次修改先复制，与已发布的快照隔离；同一批进度只改未发布的副本。
    if (progressTimer.current === undefined) jobsRef.current = jobsRef.current.slice();
    jobsRef.current[position] = { ...previous, ...change };
    if (!defer) publishJobs();
    else if (progressTimer.current === undefined) progressTimer.current = window.setTimeout(publishJobs, 200);
  }, [publishJobs]);
  useEffect(() => () => window.clearTimeout(progressTimer.current), []);
  // 自动任务来自 Worker 的真实读取，不进入手动队列与持久化恢复流程。
  useEffect(() => {
    if (!enabled || !available) { setAutomaticJobs([]); return; }
    let disposed = false, pending = false, again = false, timer: number | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (pending) { again = true; return; }
      timer = window.setTimeout(read, 80);
    };
    const read = async () => {
      if (disposed || pending) return;
      pending = true;
      let active = false;
      try {
        const tasks = await automaticCacheTasks(privateReady);
        if (!disposed) {
          const next = tasks.filter(task => !api.isPrivatePath(task.file.key) || ready.current.privateReady).map(task => ({ ...task, origin: "auto" as const }));
          setAutomaticJobs(previous => {
            if (previous.length !== next.length) return next;
            let changed = false;
            const merged = next.map((job, index) => {
              const old = previous[index];
              if (old.id === job.id && old.status === job.status && old.bytes === job.bytes && old.waiting === job.waiting && old.error === job.error && old.note === job.note && old.completedAt === job.completedAt) return old;
              changed = true; return job;
            });
            return changed ? merged : previous;
          });
          active = next.some(isRunning);
        }
      } catch { /* Worker 暂时不可用时保留最近一次结果，下一次查询再同步。 */ }
      finally {
        pending = false;
        if (!disposed) { timer = window.setTimeout(read, again ? 80 : active ? 1000 : 20000); again = false; }
      }
    };
    const visible = () => { if (!document.hidden) schedule(); };
    schedule();
    window.addEventListener("tessera:cache-tasks-changed", schedule);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => { disposed = true; clearTimeout(timer); window.removeEventListener("tessera:cache-tasks-changed", schedule); window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible); };
  }, [enabled, available, privateReady]);
  const updateFolders = useCallback((apply: (value: FolderCacheJob[]) => FolderCacheJob[]) => { foldersRef.current = apply(foldersRef.current); setFolders(foldersRef.current); }, []);
  const abortJob = useCallback((id: string) => {
    const controller = active.current.get(id);
    if (controller) { controller.abort(); cancelFileCache(id); }
  }, []);
  const cancelFolder = useCallback((id: string) => {
    const toastId = foldersRef.current.find(folder => folder.id === id)?.toastId;
    if (toastId != null) toast.dismiss(toastId);
    folderControllers.current.get(id)?.abort(); folderControllers.current.delete(id);
    updateFolders(value => value.filter(folder => folder.id !== id));
  }, [updateFolders]);
  const stop = useCallback((id: string, status: "paused" | "canceled") => {
    if (automaticRef.current.some(job => job.id === id)) {
      void stopAutomaticCacheTask(id).catch(reason => toast.error(api.errorMessage(reason, "停止自动缓存失败")));
      return;
    }
    abortJob(id);
    const position = jobPositions.current.get(id);
    if (position !== undefined && isRunning(jobsRef.current[position])) patchJob(id, { status, waiting: false, retrying: undefined });
  }, [abortJob, patchJob]);
  const cancel = useCallback((id: string) => stop(id, "canceled"), [stop]);
  const pauseJob = useCallback((id: string) => stop(id, "paused"), [stop]);
  const removeJobs = useCallback((ids: string[]) => {
    const selected = new Set(ids);
    for (const id of active.current.keys()) if (selected.has(id)) abortJob(id);
    for (const job of automaticRef.current) if (selected.has(job.id)) void stopAutomaticCacheTask(job.id, true).catch(reason => toast.error(api.errorMessage(reason, "删除自动缓存记录失败")));
    setAutomaticJobs(value => value.filter(job => !selected.has(job.id)));
    update(value => value.filter(job => !selected.has(job.id)));
  }, [abortJob, update]);
  const reset = useCallback((privateOnly: boolean) => {
    setAutomaticJobs(value => privateOnly ? value.filter(job => !api.isPrivatePath(job.file.key)) : []);
    foldersRef.current.filter(folder => !privateOnly || folder.prefixes.some(api.isPrivatePath)).forEach(folder => cancelFolder(folder.id));
    const selected = jobsRef.current.filter(job => !privateOnly || api.isPrivatePath(job.file.key));
    selected.forEach(job => { if (active.current.has(job.id)) { active.current.get(job.id)!.abort(); cancelFileCache(job.id); } });
    update(value => privateOnly ? value.filter(job => !api.isPrivatePath(job.file.key)) : []);
    setStates(value => new Map([...value].filter(([key]) => privateOnly && !key.startsWith("p:"))));
    setCached(value => new Map([...value].filter(([key]) => privateOnly && !key.startsWith("p:"))));
    setDetails(value => value && (!privateOnly || api.isPrivatePath(value.key)) ? null : value);
    setRemoving(value => value && (!privateOnly || value.some(file => api.isPrivatePath(file.key))) ? null : value);
  }, [update, cancelFolder]);
  const hidePrivate = useCallback(() => {
    setAutomaticJobs(value => value.filter(job => !api.isPrivatePath(job.file.key)));
    setStates(value => new Map([...value].filter(([key]) => !key.startsWith("p:"))));
    setCached(value => new Map([...value].filter(([key]) => !key.startsWith("p:"))));
    setDetails(value => value && api.isPrivatePath(value.key) ? null : value);
    setRemoving(value => value?.some(file => api.isPrivatePath(file.key)) ? null : value);
  }, []);
  useLayoutEffect(() => {
    if (!enabled || !available) reset(false);
    else if (!privateCacheEnabled) reset(true);
    else if (!privateReady) hidePrivate();
  }, [enabled, available, privateCacheEnabled, privateReady, reset, hidePrivate]);
  useEffect(() => {
    if (!groups.current.size) return;
    const used = new Set([...jobs.filter(job => job.status !== "done").map(job => job.group), ...folders.map(folder => folder.group)]);
    for (const id of groups.current.keys()) if (!used.has(id)) { releaseCacheGroup(id); groups.current.delete(id); }
  }, [jobs, folders]);
  // 刷新后恢复：开启缓存且可用后读取一次保存的队列（私密队列在解锁后读取）；离开页面时先保存再停止，停止后的空队列不写回。
  const restored = useRef(false), leaving = useRef(false);
  const restoreFolders = useRef<{ roots: string[]; index: ReadonlyMap<string, CachedFileState> }[]>([]);
  const privateLoaded = useRef<"no" | "loading" | "yes">("no"), privateSaved = useRef<string | null>(null);
  const [restoreTick, setRestoreTick] = useState(0), [restoreEpoch, setRestoreEpoch] = useState(0);
  const restoring = Boolean(enabled && available && owner && !restored.current);
  const retryReading = useCallback(() => {
    readSettingsRef.current(); refreshRef.current();
    if (!restored.current) setRestoreEpoch(value => value + 1);
  }, []);
  const mergeRestored = useCallback((saved: SavedQueue, index: ReadonlyMap<string, CachedFileState>, group?: string) => {
    update(value => {
      const known = new Set(value.map(job => cacheFileId(job.file)));
      return [...saved.jobs.filter(job => !known.has(cacheFileId(job.file))).map(job => group && job.status !== "done" ? { ...job, group } : job), ...value];
    });
    restoreFolders.current.push(...saved.folders.map(roots => ({ roots, index })));
    setRestoreTick(value => value + 1);
  }, [update]);
  useEffect(() => {
    if (!enabled || !available || !owner || restored.current) return;
    let disposed = false, timer: number | undefined;
    const restore = async () => {
      try {
        const saved = parseQueue(await loadNormalCacheQueue(owner), false);
        if (disposed || leaving.current) return;
        if (saved) {
          if (saved.folders.length || saved.jobs.some(isRunning)) {
            const index = await readQueueIndex(false);
            if (disposed || leaving.current) return;
            mergeRestored({ ...saved, jobs: reconcileRestoredJobs(saved.jobs, index) }, index);
          } else mergeRestored(saved, new Map());
        }
        restored.current = true; setRestoreFailed(false);
        if (!saved) setRestoreTick(value => value + 1);
      } catch {
        if (!disposed && !leaving.current) {
          setRestoreFailed(true);
          timer = window.setTimeout(restore, 3000);
        }
      }
    };
    void restore();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [enabled, available, owner, restoreEpoch, mergeRestored]);
  useEffect(() => {
    if (!enabled || !available || !privateReady || privateLoaded.current !== "no") return;
    privateLoaded.current = "loading";
    let disposed = false, timer: number | undefined;
    const restore = async () => {
      const text = await loadPrivateCacheQueue();
      if (disposed || leaving.current || !ready.current.privateReady) return;
      const saved = parseQueue(text, true);
      if (saved) {
        const index = saved.folders.length || saved.jobs.some(isRunning) ? await readQueueIndex(true) : new Map<string, CachedFileState>();
        if (disposed || leaving.current || !ready.current.privateReady) return;
        const jobs = reconcileRestoredJobs(saved.jobs, index);
        // 私密任务仍需按当前解锁授权重新登记，已完成文件无需申请新任务。
        const group = crypto.randomUUID(), known = new Set(jobsRef.current.map(job => cacheFileId(job.file)));
        const paths = jobs.filter(job => job.status !== "done" && !known.has(cacheFileId(job.file))).map(job => job.file.key);
        if (paths.length) prepareGroup(paths, group);
        mergeRestored({ ...saved, jobs }, index, paths.length ? group : undefined);
      }
      privateSaved.current = text ?? "";
      privateLoaded.current = "yes";
    };
    const retry = () => void restore().catch(() => {
      if (!disposed && !leaving.current && ready.current.privateReady) timer = window.setTimeout(retry, 3000);
    });
    retry();
    return () => {
      disposed = true; window.clearTimeout(timer);
      if (privateLoaded.current === "loading") privateLoaded.current = "no";
    };
  }, [enabled, available, privateReady, restoreEpoch, mergeRestored, prepareGroup]);
  const persistTimer = useRef<number | undefined>(), persistedAt = useRef(0), saveFailed = useRef(false);
  const persist = useCallback(() => {
    window.clearTimeout(persistTimer.current); persistTimer.current = undefined;
    if (leaving.current) return;
    persistedAt.current = Date.now();
    if (restored.current && owner) {
      void saveNormalCacheQueue(owner, serializeQueue(jobsRef.current, foldersRef.current, false))
        .then(() => { saveFailed.current = false; })
        .catch(() => {
          if (!leaving.current && !saveFailed.current) toast.error("未能保存本机缓存任务记录，刷新后可能需要重新加入未完成的文件。");
          saveFailed.current = true;
        });
    }
    if (privateLoaded.current === "yes" && ready.current.privateReady) {
      const text = serializeQueue(jobsRef.current, foldersRef.current, true);
      if (text !== privateSaved.current) { privateSaved.current = text; void savePrivateCacheQueue(text).catch(() => { privateSaved.current = null; }); }
    }
  }, [owner]);
  const saveQueueSoon = useCallback(() => {
    if (leaving.current || !ready.current.available) return;
    window.clearTimeout(persistTimer.current);
    persistTimer.current = window.setTimeout(persist, 200);
  }, [persist]);
  useEffect(() => {
    if (persistTimer.current !== undefined || leaving.current || !enabled || !available) return;
    // 不随进度后推，否则连续写入时长时间没有可恢复的快照。
    persistTimer.current = window.setTimeout(persist, Math.max(1000, persistedAt.current + QUEUE_SAVE_INTERVAL - Date.now()));
  }, [jobs, folders, enabled, available, privateReady, restoreTick, persist]);
  useEffect(() => () => window.clearTimeout(persistTimer.current), []);
  useEffect(() => {
    const stop = () => { persist(); leaving.current = true; reset(false); };
    const hidden = () => { if (document.hidden && persistTimer.current !== undefined) persist(); };
    const logout = () => {
      if (privateLoaded.current === "yes" && ready.current.privateReady) void savePrivateCacheQueue("").catch(() => undefined);
      leaving.current = true; if (owner) void saveNormalCacheQueue(owner, "").catch(() => undefined); reset(false);
    };
    // 从往返缓存（bfcache）回到页面时重新读取保存的队列。
    const shown = (event: PageTransitionEvent) => { if (event.persisted) { leaving.current = false; restored.current = false; privateLoaded.current = "no"; setRestoreEpoch(value => value + 1); } };
    const locked = hidePrivate;
    window.addEventListener("pagehide", stop); window.addEventListener("pageshow", shown); window.addEventListener("tessera:logout", logout); window.addEventListener("tessera:private-locked", locked);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", stop); window.removeEventListener("pageshow", shown); window.removeEventListener("tessera:logout", logout); window.removeEventListener("tessera:private-locked", locked); document.removeEventListener("visibilitychange", hidden); active.current.forEach((controller, id) => { controller.abort(); cancelFileCache(id); }); folderControllers.current.forEach(controller => controller.abort()); foldersRef.current.forEach(folder => { if (folder.toastId != null) toast.dismiss(folder.toastId); }); groups.current.forEach((_, id) => releaseCacheGroup(id)); groups.current.clear(); };
  }, [reset, hidePrivate, owner, persist]);

  // 文件列表只取一次「缓存索引」，不逐个文件查询；单独关注的文件（预览中的文件）另外批量查询完整状态。
  useEffect(() => {
    if (!enabled || !available) { setIndexStalled(false); return; }
    let disposed = false, pending = false, refreshAgain = false, timer: number | undefined, scheduledAt = Infinity, lastIndexAt = -Infinity;
    const schedule = (delay: number) => {
      if (pending) { refreshAgain = true; return; }
      const at = Math.max(Date.now() + delay, lastIndexAt + CACHE_INDEX_INTERVAL);
      if (at >= scheduledAt) return;
      clearTimeout(timer); scheduledAt = at;
      timer = window.setTimeout(() => { scheduledAt = Infinity; void refresh(); }, Math.max(0, at - Date.now()));
    };
    async function refresh() {
      if (disposed || pending) return;
      pending = true;
      const files = new Map<string, CacheFile>();
      for (const group of watching.current.values()) for (const file of group) {
        if (!api.isPrivatePath(file.key) || ready.current.privateReady) files.set(cacheFileId(file), file);
      }
      for (const tier of [false, true]) {
        const group = [...files.values()].filter(file => api.isPrivatePath(file.key) === tier);
        if (!group.length) continue;
        try {
          const result = await cachedFiles(group);
          if (disposed || tier && !ready.current.privateReady) continue;
          setStates(previous => {
            const next = new Map(previous);
            group.forEach((file, index) => next.set(cacheFileId(file), { ...result[index], size: result[index].size || file.size }));
            // 长时间浏览很多目录时也不在页面内保留无限的状态索引。
            if (next.size > 2000) for (const key of next.keys()) { if (!files.has(key)) next.delete(key); }
            return next;
          });
        } catch {
          if (!disposed) setStates(previous => { const next = new Map(previous); group.forEach(file => next.delete(cacheFileId(file))); return next; });
        }
      }
      try {
        lastIndexAt = Date.now();
        const list = await cacheIndex(ready.current.privateReady);
        if (!disposed) {
          setIndexStalled(false);
          setCached(previous => {
            let changed = previous.size !== list.length;
            const next = new Map<string, CachedFileState>();
            for (const { id, ...state } of list) {
              const old = previous.get(id);
              if (old && old.manual === state.manual && sameCacheState(old, state)) next.set(id, old);
              else { next.set(id, state); changed = true; }
            }
            return changed ? next : previous;
          });
        }
      } catch (reason) { if (!disposed && isCacheStalled(reason)) setIndexStalled(true); }
      pending = false;
      // 合并高频完成通知。活动文件的即时进度走任务状态，完整索引只定期拉取。
      if (!disposed) { const delay = refreshAgain ? 80 : jobsRef.current.some(isRunning) ? CACHE_INDEX_INTERVAL : 20000; refreshAgain = false; schedule(delay); }
    }
    refreshRef.current = () => schedule(80);
    const visible = () => { if (!document.hidden) schedule(0); };
    window.addEventListener("tessera:cache-changed", refreshRef.current); window.addEventListener("focus", visible); document.addEventListener("visibilitychange", visible);
    schedule(0);
    return () => { disposed = true; clearTimeout(timer); window.removeEventListener("tessera:cache-changed", refreshRef.current); window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible); refreshRef.current = () => undefined; };
  }, [enabled, available, privateReady]);
  const watch = useCallback((owner: string, files: CacheFile[]) => {
    watching.current.set(owner, files); refreshRef.current();
    return () => { watching.current.delete(owner); refreshRef.current(); };
  }, []);
  const canCache = useCallback((file: CacheFile) => ready.current.enabled && ready.current.available && cacheSupported() && (!api.isPrivatePath(file.key) || ready.current.privateReady), []);
  const enqueueMany = useCallback((files: CacheFile[], queuedGroup?: string) => {
    const accepted = files.filter(file => queuedGroup && api.isPrivatePath(file.key)
      ? ready.current.enabled && ready.current.available && ready.current.privateCacheEnabled && groups.current.has(queuedGroup) : canCache(file));
    if (!accepted.length) return 0;
    const privateFiles = accepted.filter(file => api.isPrivatePath(file.key));
    const automatic = new Map(automaticRef.current.map(job => [cacheFileId(job.file), job]));
    let group = queuedGroup;
    let added = 0;
    update(value => {
      const known = new Map(value.map(job => [cacheFileId(job.file), job]));
      const queued = new Map<string, CacheJob>();
      for (const file of accepted) {
        const id = cacheFileId(file), found = known.get(id);
        if ((found && isRunning(found)) || queued.has(id)) continue;
        // 起始进度取已知的最大值：单文件状态只覆盖预览中的文件，列表文件要看缓存索引，不能先显示 0% 像是重新开始。
        const bytes = Math.max(statesRef.current.get(id)?.bytes ?? 0, cachedRef.current.get(id)?.bytes ?? 0, found?.bytes ?? 0, automatic.get(id)?.bytes ?? 0);
        const jobId = crypto.randomUUID();
        if (!group && api.isPrivatePath(file.key)) group = jobId;
        queued.set(id, { id: jobId, file: cacheFile(file), group: api.isPrivatePath(file.key) ? group : undefined, status: "queued", bytes, size: file.size, error: "", waiting: false, addedAt: Date.now() });
      }
      added = queued.size;
      return added ? [...value.filter(job => !queued.has(cacheFileId(job.file))), ...queued.values()] : value;
    });
    const taken = new Set(accepted.map(cacheFileId));
    const converted = automaticRef.current.filter(job => taken.has(cacheFileId(job.file)));
    if (converted.length) {
      setAutomaticJobs(value => value.filter(job => !taken.has(cacheFileId(job.file))));
      // 入队即交还自动预读通道，即使手动任务还在排队；启动手动任务时也会再次清理，覆盖消息中断与旧页面。
      converted.forEach(job => { void stopAutomaticCacheTask(job.id, true).catch(() => undefined); });
    }
    if (!queuedGroup && group && jobsRef.current.some(job => job.group === group)) prepareGroup(privateFiles.map(file => file.key), group);
    return added;
  }, [update, canCache, prepareGroup]);
  const enqueueSelected = useCallback((files: CacheFile[]) => {
    const added = enqueueMany(files);
    if (added) saveQueueSoon();
    return added;
  }, [enqueueMany, saveQueueSoon]);
  const enqueue = useCallback((file: CacheFile) => enqueueSelected([file]), [enqueueSelected]);
  const startFolder = useCallback((prefixes: string[], id: string = crypto.randomUUID(), queuedGroup?: string, restoreIndex?: ReadonlyMap<string, CachedFileState>) => {
    const roots = [...new Set(prefixes)].filter(prefix => prefix && prefix.endsWith("/") && (!prefix.startsWith(".tgdrive/") || api.isPrivatePath(prefix)) && (!api.isPrivatePath(prefix) || ready.current.privateReady || queuedGroup && groups.current.has(queuedGroup)));
    if (!ready.current.available || !roots.length) return;
    const privateRoots = roots.filter(api.isPrivatePath);
    const group = privateRoots.length ? queuedGroup ?? prepareGroup(privateRoots, crypto.randomUUID()) : undefined;
    const toastId = foldersRef.current.find(folder => folder.id === id)?.toastId;
    if (toastId != null) toast.dismiss(toastId);
    const controller = new AbortController();
    folderControllers.current.get(id)?.abort(); folderControllers.current.set(id, controller);
    updateFolders(value => [...value.filter(folder => folder.id !== id), { id, prefixes: roots, group, status: "active", files: 0, error: "" }]);
    saveQueueSoon();
    void (async () => {
      let added = 0, found = 0;
      const seen = new Set<string>();
      // 重新遍历只补上快照未记录的文件，保留原任务的暂停和失败状态。
      const restoredFiles = restoreIndex && new Set(jobsRef.current.map(job => cacheFileId(job.file)));
      try {
        if (group) await groups.current.get(group)!.ready;
        const load = (prefix: string, cursor: string | null, signal: AbortSignal) => api.isPrivatePath(prefix) && group
          ? listCacheGroup(group, prefix, cursor, signal) : api.listFiles(prefix, cursor, false, 200, "", signal);
        for await (const files of cacheFolderFiles(roots, controller.signal, load)) {
          if (!ready.current.available) throw new Error("本机缓存已关闭，请开启后重试");
          found += files.length;
          added += enqueueMany(files.filter(file => {
            const identity = cacheFileId(file);
            if (seen.has(identity) || restoredFiles?.has(identity)) return false;
            seen.add(identity);
            return !isCompleteManualCache(file, restoreIndex?.get(identity)) && !isCompleteManualCache(file, cachedRef.current.get(identity));
          }), group);
          updateFolders(value => value.map(folder => folder.id === id ? { ...folder, files: added } : folder));
        }
        if (controller.signal.aborted) return;
        updateFolders(value => value.filter(folder => folder.id !== id));
        if (added) toast.success(`已将 ${added} 个文件加入本机缓存任务`);
        else toast.info(found ? "文件夹中的文件已缓存或正在缓存" : "文件夹及其子目录中没有文件");
      } catch (reason) {
        if (!controller.signal.aborted) {
          const toastId = toast.error("部分文件未能加入缓存，请在本机缓存任务中查看并重试");
          updateFolders(value => value.map(folder => folder.id === id ? { ...folder, status: "error", error: api.errorMessage(reason, "文件夹读取失败，请重试"), toastId } : folder));
        }
      } finally {
        if (folderControllers.current.get(id) === controller) folderControllers.current.delete(id);
      }
    })();
  }, [enqueueMany, updateFolders, prepareGroup, saveQueueSoon]);
  useEffect(() => {
    const prefixes = restoreFolders.current;
    restoreFolders.current = [];
    prefixes.forEach(({ roots, index }) => startFolder(roots, undefined, undefined, index));
  }, [restoreTick, startFolder]);
  const retryFolder = useCallback((id: string) => {
    const folder = foldersRef.current.find(folder => folder.id === id);
    if (folder?.status === "error") startFolder(folder.prefixes, id, ready.current.privateReady ? undefined : folder.group);
  }, [startFolder]);
  const retry = useCallback((id: string) => {
    const job = jobsRef.current.find(job => job.id === id);
    if (!job || isRunning(job) || job.status === "done") return;
    const group = job.group && groups.current.get(job.group);
    if (!canCache(job.file) && !(ready.current.available && ready.current.privateCacheEnabled && group)) return;
    if (group && ready.current.privateReady && !jobsRef.current.some(item => item.group === job.group && isRunning(item))
      && !foldersRef.current.some(folder => folder.group === job.group && folder.status === "active")) {
      prepareGroup(group.paths, job.group!);
    }
    update(value => value.map(item => item.id === id ? { ...item, status: "queued", error: "", waiting: false, retrying: undefined } : item));
  }, [canCache, update, prepareGroup]);

  useEffect(() => {
    if (!enabled || !available || active.current.size >= manualFiles) return;
    const job = jobsRef.current.find(job => job.status === "queued" && !active.current.has(job.id) && (!api.isPrivatePath(job.file.key) || privateCacheEnabled && job.group));
    if (!job) return;
    const controller = new AbortController();
    active.current.set(job.id, controller);
    // 还有空位时让下一次渲染继续启动排队的任务。
    if (active.current.size < manualFiles) setWake(value => value + 1);
    const patch = (value: Partial<CacheJob>, defer = false) => {
      if (!controller.signal.aborted) patchJob(job.id, value, defer);
    };
    let shown = -1;
    const progress = ({ pending = 0, ...state }: FileCacheState) => {
      if (controller.signal.aborted) return;
      // 任务进度含已收到、还没凑满一块的字节；文件的缓存状态只按已写入本机的块更新（变化时才更新，避免每 250 毫秒重绘）。
      patch({ bytes: Math.min(state.size, state.bytes + pending), size: state.size }, true);
      if (state.bytes === shown) return;
      shown = state.bytes;
      if ((!api.isPrivatePath(job.file.key) || ready.current.privateReady) && [...watching.current.values()].some(files => files.some(file => cacheFileId(file) === cacheFileId(job.file))))
        setStates(value => new Map(value).set(cacheFileId(job.file), state));
    };
    void (async () => {
      try {
        if (job.group) {
          const group = groups.current.get(job.group);
          if (!group) throw new Error("缓存任务已结束，请重新加入缓存");
          await group.ready;
          controller.signal.throwIfAborted();
        }
        let failures = 0, reached = -1, renewals = 0;
        while (true) {
          try {
            let result;
            do {
              patch({ status: "active", waiting: false });
              result = await beginFileCache(job.file, job.id, controller.signal, job.group);
              if (result.busy) { patch({ status: "queued", waiting: true }); await pause(controller.signal); }
            } while (result.busy);
            progress(result);
            let state: FileCacheState = result;
            while (!state.complete) {
              state = await stepFileCache(job.id, controller.signal, progress); progress(state);
              if (state.bytes > reached) { reached = state.bytes; failures = 0; patch({ retrying: undefined }); }
            }
            break;
          } catch (reason) {
            // 已写入的块都保留：暂时失败时稍等片刻重新开始，只补缺失的部分；空间不足等无法自动解决的失败直接报告。
            if (!controller.signal.aborted && job.group && isCacheTaskGone(reason) && renewals < 3) {
              // 不计入失败次数：重新登记后从已缓存处继续。
              renewals++;
              patch({ status: "active", waiting: true, error: api.errorMessage(reason, "正在重新登记缓存任务") });
              cancelFileCache(job.id);
              await renewGroup(job.group);
              continue;
            }
            if (controller.signal.aborted || isFatalCacheError(reason) || failures >= RETRY_DELAYS.length) throw reason;
            failures++;
            patch({ status: "active", waiting: true, retrying: failures, error: api.errorMessage(reason, "连接中断") });
            cancelFileCache(job.id);
            await pause(controller.signal, RETRY_DELAYS[failures - 1]);
          }
        }
        patch({ status: "done", completedAt: Date.now(), retrying: undefined, error: "" });
        // 音视频附带媒体信息、歌词与字幕的本机副本；读不到不影响缓存结果，播放时会再补。
        const kind = getFileKind(job.file.content_type, job.file.key);
        if (kind === "audio" || kind === "video") void rememberMediaCopy(job.file).catch(() => undefined);
      } catch (reason) {
        if (!controller.signal.aborted) patch({ status: "error", retrying: undefined, error: api.errorMessage(reason, "缓存失败，请稍后重试") });
      } finally {
        cancelFileCache(job.id);
        if (active.current.get(job.id) === controller) active.current.delete(job.id);
        setWake(value => value + 1); refreshRef.current();
      }
    })();
  }, [jobs, enabled, available, privateCacheEnabled, manualFiles, wake, patchJob, renewGroup]);

  const forget = useCallback(async (files: CacheFile[]) => {
    const ids = new Set(files.map(cacheFileId));
    for (const job of automaticRef.current) if (ids.has(cacheFileId(job.file))) await stopAutomaticCacheTask(job.id, true);
    setAutomaticJobs(value => value.filter(job => !ids.has(cacheFileId(job.file))));
    update(value => value.map(job => {
      if (!ids.has(cacheFileId(job.file)) || !isRunning(job)) return job;
      abortJob(job.id);
      return { ...job, status: "canceled", waiting: false, retrying: undefined };
    }));
    try { for (const file of files) await removeFileCache(file); }
    finally {
      update(value => value.filter(job => !ids.has(cacheFileId(job.file))));
      setStates(value => { const next = new Map(value); ids.forEach(id => next.delete(id)); return next; });
      setCached(value => { const next = new Map(value); ids.forEach(id => next.delete(id)); return next; });
    }
  }, [abortJob, update]);
  // 文件夹里已缓存的文件来自 Worker 的缓存索引（按完整路径前缀筛选，私密文件夹读私密层），不向服务器列目录；
  // 再加上这些文件夹里还在排队或缓存中的任务，清除时一并停止。
  const folderFiles = useCallback(async (prefixes: string[]) => {
    const files = new Map<string, CacheFile>();
    for (const prefix of prefixes) {
      for (let offset = 0; ; offset += 200) {
        const page = await cachedItems({ prefix, private: api.isPrivatePath(prefix), sort: "name", offset, limit: 200 });
        for (const item of page.items) { const file = { key: item.path, etag: item.etag, size: item.size, content_type: item.type }; files.set(cacheFileId(file), file); }
        if (offset + 200 >= page.total) break;
      }
    }
    for (const job of jobsRef.current) if (isRunning(job) && prefixes.some(prefix => job.file.key.startsWith(prefix))) files.set(cacheFileId(job.file), job.file);
    return [...files.values()];
  }, []);
  const removeFolders = useCallback((prefixes: string[], extra: CacheFile[] = []) => {
    if (prefixes.some(api.isPrivatePath) && !ready.current.privateReady) { toast.error("请先解锁私密空间，并确认这台设备开启了私密文件缓存"); return; }
    void (async () => {
      try {
        const inside = await folderFiles(prefixes);
        const all = new Map([...inside, ...extra].map(file => [cacheFileId(file), file]));
        if (!all.size) { toast.info(prefixes.length === 1 && !extra.length ? "这个文件夹在这台设备上没有缓存" : "所选项目在这台设备上没有缓存"); return; }
        const sizes = await cacheIndex(ready.current.privateReady).then(list => new Map(list.map(item => [item.id, item.bytes])), () => new Map<string, number>());
        const bytes = [...all.keys()].reduce((sum, id) => sum + (sizes.get(id) ?? 0), 0);
        setFolderRemoving({ prefixes, files: extra, count: all.size, bytes });
      } catch (reason) { toast.error(api.errorMessage(reason, "无法读取本机缓存")); }
    })();
  }, [folderFiles]);
  async function confirmFolderRemoving() {
    const target = folderRemoving;
    if (!target) return;
    try {
      // 只停止完全落在这些文件夹里的文件夹缓存任务，不影响覆盖更大范围的任务。
      foldersRef.current.filter(folder => folder.prefixes.every(item => target.prefixes.some(prefix => item.startsWith(prefix)))).forEach(folder => cancelFolder(folder.id));
      const files = new Map([...await folderFiles(target.prefixes), ...target.files].map(file => [cacheFileId(file), file]));
      await forget([...files.values()]);
      toast.success(`已清除 ${files.size} 个文件的本机缓存`);
    } catch (reason) { toast.error(api.errorMessage(reason, "清除本机缓存失败")); }
    finally { setFolderRemoving(null); }
  }
  const report = useCallback(async (files: CacheFile[]): Promise<CacheReport[]> => {
    const index = new Map((await cacheIndex(ready.current.privateReady)).map(({ id, ...state }) => [id, state]));
    const running = new Map<string, CacheJob>();
    for (const job of [...automaticRef.current, ...jobsRef.current]) if (isRunning(job)) running.set(cacheFileId(job.file), job);
    return files.map(file => {
      if (api.isPrivatePath(file.key) && !ready.current.privateReady) return { state: "none", blocked: "这台设备没有开启私密文件缓存，或私密空间未解锁" };
      const job = running.get(cacheFileId(file));
      if (job) return { state: "caching", percent: percentOf(job.bytes, job.size) };
      const state = index.get(cacheFileId(file));
      if (!state?.bytes) return { state: "none" };
      if (!state.complete) return { state: "partial", percent: percentOf(state.bytes, state.size || file.size) };
      return { state: state.manual ? "manual" : "auto" };
    });
  }, []);
  const visibleJobs = useMemo(() => enabled ? mergeCacheJobs(jobs, automaticJobs) : [], [enabled, jobs, automaticJobs]);
  const jobsByFile = useMemo(() => indexCacheJobs(visibleJobs), [visibleJobs]);
  const activeCount = useMemo(() => enabled ? visibleJobs.reduce((count, job) => count + Number(isRunning(job)), 0) + folders.filter(folder => folder.status === "active").length : 0, [enabled, visibleJobs, folders]);
  // 侧栏最多显示 99+；只在可见数字变化时通知外壳，任务页仍用准确计数。
  const sidebarCount = Math.min(activeCount, 100);
  useEffect(() => { onActiveChange?.(sidebarCount); }, [sidebarCount, onActiveChange]);
  const visibleFolders = useMemo(() => enabled ? folders : [], [enabled, folders]);
  const remove = useCallback((files: CacheFile | CacheFile[]) => setRemoving(Array.isArray(files) ? files : [files]), []);
  const readError = settingsError ?? (indexStalled ? "timeout" : null);
  const value: Queue = useMemo(() => ({ available, checked, readError, stalled: readError === "timeout", restoring, restoreFailed, retryReading, privateReady, privateEnabled: enabled && privateCacheEnabled, jobs: visibleJobs, jobsByFile, folders: visibleFolders, enqueueFolders: startFolder, cancelFolder, retryFolder, states, cached, showTasks: onOpenTasks, watch, canCache, enqueue, enqueueMany: enqueueSelected, cancel, pause: pauseJob, retry, removeJobs,
    clear: () => removeJobs(visibleJobs.filter(job => !isRunning(job)).map(job => job.id)), inspect: setDetails, remove, removeFolders, forget, report }),
  [available, checked, readError, restoring, restoreFailed, retryReading, privateReady, privateCacheEnabled, enabled, visibleJobs, jobsByFile, visibleFolders, startFolder, cancelFolder, retryFolder, states, cached, onOpenTasks, watch, canCache, enqueue, enqueueSelected, cancel, pauseJob, retry, removeJobs, remove, removeFolders, forget, report]);
  const [store] = useState<CacheStore>(() => {
    const listeners = new Set<() => void>();
    return { current: null, listeners, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } };
  });
  useLayoutEffect(() => {
    store.current = value;
    store.listeners.forEach(listener => listener());
  }, [store, value]);
  const detailState = details && (states.get(cacheFileId(details)) ?? cached.get(cacheFileId(details)));
  const detailManual = Boolean(details && cached.get(cacheFileId(details))?.manual);
  const showDetails = enabled && details && (!api.isPrivatePath(details.key) || privateReady);
  const showRemoving = enabled && removing && (privateReady || !removing.some(file => api.isPrivatePath(file.key)));
  return <CacheStoreContext.Provider value={store}><CacheContext.Provider value={value}>
    {children}
    {showDetails && <Modal title="本机缓存" description={nameOf(details)} icon="monitor" size="sm" className={api.isPrivatePath(details.key) ? "private-dialog" : ""} onClose={() => setDetails(null)}
      footer={<>{(!detailState?.complete || !detailManual) && <Button icon="monitor" onClick={() => { enqueue(details); setDetails(null); }}>{detailState?.complete ? "标记为手动缓存" : "继续缓存"}</Button>}<Button variant="ghost" onClick={() => setDetails(null)}>完成</Button></>}>
      <KeyValue items={[["已缓存", `${formatBytes(detailState?.bytes ?? 0)} / ${formatBytes(details.size)}`]]} />
      <p className="muted">{detailState?.complete ? detailManual ? "完整文件已手动缓存，预览和下载时优先读取本机数据。" : "打开时已自动缓存完整文件，预览和下载优先读取本机数据。空间不够时，自动缓存会先被移除；标记为手动缓存后会尽量保留。" : "已完成的部分会保留，继续缓存只补齐缺失内容。"}仍需登录及有效授权；空间不足或浏览器清理时，缓存可能被移除。</p>
    </Modal>}
    {showRemoving && <ConfirmDialog title="清除本机缓存" className={removing.some(file => api.isPrivatePath(file.key)) ? "private-dialog" : ""} confirmLabel="清除缓存" onClose={() => setRemoving(null)}
      description={removing.length === 1 ? `清除“${nameOf(removing[0])}”在这台设备上的缓存？云端文件不受影响。` : `清除这 ${removing.length} 个文件在这台设备上的缓存？云端文件不受影响。`}
      onConfirm={async () => { try { await forget(removing); } finally { setRemoving(null); } }} />}
    {enabled && folderRemoving && <ConfirmDialog title="清除本机缓存" className={folderRemoving.prefixes.some(api.isPrivatePath) ? "private-dialog" : ""} confirmLabel="清除缓存" onClose={() => setFolderRemoving(null)}
      description={`${folderRemoving.prefixes.length === 1 && !folderRemoving.files.length ? `“${folderRemoving.prefixes[0].replace(/\/$/, "").split("/").at(-1)}”及其子文件夹中` : "所选项目中"} ${folderRemoving.count} 个文件${folderRemoving.bytes ? `（约 ${formatBytes(folderRemoving.bytes)}）` : ""}在这台设备上的缓存将被清除，正在进行的缓存任务一并停止。云端文件不受影响。`}
      onConfirm={confirmFolderRemoving} />}
  </CacheContext.Provider></CacheStoreContext.Provider>;
}

export function useCacheFiles(files: CacheFile[], enabled = true) {
  const queue = useFileCacheQueue(enabled ? files : []), owner = useId();
  const signature = enabled ? files.map(file => `${cacheFileId(file)}:${file.key}`).join("\n") : "";
  const watch = queue?.watch;
  useEffect(() => { if (watch && enabled) return watch(owner, files); }, [watch, owner, signature, enabled]);
  return queue;
}

export const useCacheQueue = () => useContext(CacheContext);

/** 目录与预览只订阅实际依赖的状态，单个文件的进度不会让所有文件行和播放器重绘。 */
function useSelectedQueue<T extends CacheAvailability>(matches: (previous: T, queue: Queue) => boolean, select: (queue: Queue) => T) {
  const store = useContext(CacheStoreContext), last = useRef<T | null>(null);
  const snapshot = () => {
    const queue = store?.current ?? null;
    if (!queue) return last.current = null;
    if (last.current && last.current.available === queue.available && last.current.privateReady === queue.privateReady && matches(last.current, queue)) return last.current;
    last.current = select(queue);
    return last.current;
  };
  return useSyncExternalStore(store?.subscribe ?? noSubscription, snapshot);
}

export function useDirectoryCacheIndex(filtering: boolean) {
  return useSelectedQueue<CacheAvailability & { cached: Queue["cached"] | null }>((previous, queue) => previous.cached === (filtering ? queue.cached : null),
    queue => ({ available: queue.available, privateReady: queue.privateReady, cached: filtering ? queue.cached : null }));
}

export function useCurrentCacheQueue() {
  const store = useContext(CacheStoreContext);
  return useCallback(() => store?.current ?? null, [store]);
}

export function useFileCacheQueue(files: CacheFile[], indexOnly = false) {
  const ids = files.map(cacheFileId);
  return useSelectedQueue<FileQueue & { ids: string[] }>((previous, current) => previous.showTasks === current.showTasks
    && previous.ids.length === ids.length && ids.every((id, position) => {
      const old = previous.cached.get(id), next = current.cached.get(id);
      return previous.ids[position] === id && previous.jobsByFile.get(id) === current.jobsByFile.get(id)
        && old?.manual === next?.manual && sameCacheState(old, next)
        && (indexOnly || sameCacheState(previous.states.get(id), current.states.get(id)));
    }), ({ available, privateReady, watch, showTasks, inspect, enqueue, canCache, remove, cached, states, jobsByFile }) => {
    const fileStates = new Map<string, FileCacheState>(), fileIndex = new Map<string, CachedFileState>(), fileJobs = new Map<string, CacheJob>();
    for (const id of ids) {
      const entry = cached.get(id), state = indexOnly ? undefined : states.get(id), job = jobsByFile.get(id);
      if (entry) fileIndex.set(id, entry);
      if (state) fileStates.set(id, state);
      if (job) fileJobs.set(id, job);
    }
    return { ids, available, privateReady, watch, showTasks, inspect, enqueue, canCache, remove, cached: fileIndex, states: fileStates, jobsByFile: fileJobs };
  });
}

export function CacheFileMenu({ file, label, getItems }: { file: CacheFile; label: string; getItems: (queue: FileQueue | null) => MenuItem[] }) {
  const queue = useFileCacheQueue([file]);
  return <Menu label={label} items={getItems(queue)} />;
}

function buttonState(queue: FileQueue, file: CacheFile, indexOnly = false) {
  const id = cacheFileId(file);
  const indexed = queue.cached.get(id);
  const state = (indexOnly ? undefined : queue.states.get(id)) ?? indexed;
  const job = queue.jobsByFile.get(id);
  const running = job && isRunning(job);
  // 任务刚完成时索引可能还没刷新：以任务结果为准，不能闪回旧的百分比。
  const finished = !running && job?.status === "done";
  const complete = finished || !running && Boolean(state?.complete);
  const bytes = running ? job.bytes : finished ? job.size : state?.bytes ?? 0;
  // 只建了条目、还没写入任何数据（例如刚打开就关闭预览）不算已缓存。
  const present = Boolean(state?.complete || bytes);
  const percent = percentOf(bytes, running ? job.size : file.size, complete);
  const label = running ? job.status === "queued" ? "排队中" : "正在缓存" : complete ? "已缓存" : job?.status === "error" ? "重试缓存" : bytes ? "继续缓存" : "缓存到本机";
  return { running, complete, present, bytes, percent, label, error: job?.status === "error", manual: Boolean(finished && job?.origin !== "auto" || indexed?.manual) };
}

export function FileCacheButton({ file }: { file: CacheFile }) {
  const queue = useFileCacheQueue([file]);
  // 不支持（如未启用 HTTPS 的部署）或已关闭时整个按钮都不显示，不在每一行留下禁用的按钮。
  if (!queue?.available) return null;
  const state = buttonState(queue, file);
  const automatic = state.complete && !state.manual;
  const label = state.complete ? `${automatic ? "已在本机（自动缓存）" : "已缓存到本机"}：${nameOf(file)}` : `${state.label} ${nameOf(file)}${state.bytes ? ` · ${state.percent}%` : ""}`;
  return <button type="button" className={`icon-btn icon-btn-ghost icon-btn-sm file-cache-button${state.complete ? " is-complete" : ""}${automatic ? " is-auto" : ""}${state.running ? " is-active" : ""}`} title={label} aria-label={label}
    onClick={event => { event.stopPropagation(); if (state.running) queue.showTasks(); else if (state.complete) queue.inspect(file); else queue.enqueue(file); }}>
    {state.bytes && !state.complete ? <><svg className="file-cache-ring" viewBox="0 0 20 20" aria-hidden="true" style={{ "--tray-progress": state.percent } as CSSProperties}><circle className="tray-ring-track" cx="10" cy="10" r="8" /><circle className="tray-ring-value" cx="10" cy="10" r="8" pathLength="100" /></svg><span>{state.percent}%</span></>
      : <Icon name={state.complete ? "hardDrive" : state.error ? "refresh" : state.running ? "pulse" : "monitor"} size={16} filled={state.complete && state.manual} />}
  </button>;
}

/** 文件列表与网格卡片上的缓存状态：完成时统一用硬盘图标，以绿色／灰色区分手动与自动缓存；另显示进度与失败。没有缓存时什么也不渲染。 */
export function FileCacheStatus({ file, className = "" }: { file: CacheFile; className?: string }) {
  const queue = useFileCacheQueue([file], true);
  if (!queue?.available) return null;
  const state = buttonState(queue, file, true);
  if (!state.running && !state.error && !state.present) return null;
  const name = nameOf(file), origin = state.manual ? "is-manual" : "is-auto";
  const [label, text, tone] = state.running ? [`${state.label} ${name} · ${state.percent}%`, `${state.percent}%`, "is-active"]
    : state.error ? [`缓存失败，点击重试：${name}`, "重试", "is-error"]
    : state.complete ? [`已${state.manual ? "手动" : "自动"}缓存到本机：${name}`, "", `is-complete ${origin}`]
    : [`${state.manual ? "已手动缓存" : "已自动缓存"} ${state.percent}%，点击继续：${name}`, `${state.percent}%`, `is-partial ${origin}`];
  return <button type="button" className={`file-cache-status ${tone} ${className}`} title={label} aria-label={label}
    onClick={event => { event.stopPropagation(); if (state.running) queue.showTasks(); else if (state.complete) queue.inspect(file); else queue.enqueue(file); }}>
    {state.complete ? <Icon name="hardDrive" size={16} filled={state.manual} /> : state.error ? <Icon name="refresh" size={12} />
      : <svg className="file-cache-ring" viewBox="0 0 20 20" aria-hidden="true" style={{ "--tray-progress": state.percent } as CSSProperties}><circle className="tray-ring-track" cx="10" cy="10" r="8" /><circle className="tray-ring-value" cx="10" cy="10" r="8" pathLength="100" /></svg>}
    {text && <span>{text}</span>}
  </button>;
}

export function cacheMenuItems(queue: FileQueue | null, file: CacheFile): MenuItem[] {
  if (!queue?.available || !queue.canCache(file)) return [];
  const state = buttonState(queue, file);
  return [{ label: state.complete && !state.manual ? "标记为手动缓存" : state.label, icon: "monitor", onSelect: () => state.running ? queue.showTasks() : state.complete && state.manual ? queue.inspect(file) : queue.enqueue(file) },
    ...(state.present || state.running ? [{ label: "清除本机缓存", icon: "trash" as const, divider: true, danger: true, onSelect: () => queue.remove(file) }] : [])];
}

/** 批量操作中的文件状态；文件夹由分页遍历单独处理。 */
export function cacheSelection(queue: FileQueue | null, files: CacheFile[]) {
  if (!queue?.available) return { cacheable: [], cached: [] };
  const usable = files.filter(queue.canCache);
  return {
    cacheable: usable.filter(file => { const state = buttonState(queue, file); return !state.running && !(state.complete && state.manual); }),
    cached: usable.filter(file => { const state = buttonState(queue, file); return state.present || state.running; }),
  };
}

/** 缓存记录只有路径与内容版本：按当前页查询封面状态（普通、私密分开，每次最多 200 个），供封面与预览使用。
 *  不存在或无权访问的路径不在结果里，仍按缓存记录显示类型图标、照常打开（本机缓存可直接读取）。 */
function useCoverStates(files: CacheFile[], privateReady: boolean) {
  const [states, setStates] = useState(() => new Map<string, api.ThumbnailState>());
  const signature = [...new Set(files.map(file => file.key).filter(key => !api.isPrivatePath(key) || privateReady))].sort().join("\n");
  useEffect(() => {
    if (!signature) return;
    const controller = new AbortController();
    const paths = signature.split("\n");
    const batches = [paths.filter(path => !api.isPrivatePath(path)), paths.filter(api.isPrivatePath)]
      .flatMap(group => Array.from({ length: Math.ceil(group.length / 200) }, (_, index) => group.slice(index * 200, index * 200 + 200)));
    void Promise.all(batches.map(batch => api.thumbnailStatus(batch, controller.signal).then(value => value.files, () => ({}) as Record<string, api.ThumbnailState>))).then(results => {
      if (controller.signal.aborted) return;
      setStates(current => { const next = new Map(current); for (const files of results) for (const [key, state] of Object.entries(files)) next.set(key, state); return next; });
    });
    return () => controller.abort();
  }, [signature]);
  return states;
}
const coverFile = (file: CacheFile, state?: api.ThumbnailState): api.FileItem => ({ modified_at: 0, ...file, ...state });
/** 从缓存记录打开预览：只播放点击的文件，不带播放列表。 */
function useOpenCached() {
  const preview = usePreview();
  const unlocked = usePrivateAccess().grant !== null;
  /** 私密文件只有在当前会话已解锁时才能预览。 */
  const allowed = (file: CacheFile) => !api.isPrivatePath(file.key) || unlocked;
  return { allowed, open: (file: api.FileItem) => preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
    playlistFiles: [file], poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file) }) };
}
/** 封面与文件名：能预览时点击打开。 */
function CachedOpen({ label, onOpen, className, children }: { label: string; onOpen?: () => void; className: string; children: ReactNode }) {
  return onOpen ? <button type="button" className={`${className} cached-open`} title={`预览 ${label}`} onClick={onOpen}>{children}</button> : <span className={className}>{children}</span>;
}

const cacheGroup = (job: CacheJob): TaskFilter => job.status === "done" ? "done" : job.status === "error" ? "error" : job.status === "paused" || job.status === "canceled" ? "paused" : "active";
const cacheDescription = (job: CacheJob) => `${nameOf(job.file)} ${api.privatePathLabel(job.file.key)}`;
const folderOf = (key: string) => key.slice(0, key.lastIndexOf("/") + 1);
const CACHE_LABEL: Record<CacheJob["status"], string> = { queued: "排队中", active: "缓存中", paused: "已暂停", canceled: "已暂停", done: "已完成", error: "失败" };
const CACHE_TONE: Record<CacheJob["status"], "neutral" | "accent" | "success" | "danger" | "warning"> = { queued: "neutral", active: "accent", paused: "neutral", canceled: "neutral", done: "success", error: "danger" };
export type CacheTab = "tasks" | "files";

/** 任务中心 · 本机缓存：展示手动与自动缓存的实际进度，按来源和状态筛选。 */
export function CachePage({ tab, onTabChange, onSettings, onOpenFolder }: { tab: CacheTab; onTabChange: (tab: CacheTab) => void; onSettings: () => void; onOpenFolder: (prefix: string, privateSpace?: boolean) => void }) {
  useDocumentTitle(`本机缓存 · ${BRAND}`);
  const queue = useContext(CacheContext);
  const [stats, setStats] = useState<CacheStats | null>(null);
  // 浏览器配额：上限按「设置值与配额的较小者」显示，和 Worker 实际生效的容量一致。
  const [quota, setQuota] = useState<number | null>(null);
  const [directory, setDirectory] = useState<CacheDirectoryInfo | null>(null);
  const readStats = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!cacheSupported()) return;
    let alive = true, pending = false, refreshTimer: number | undefined;
    const read = () => {
      if (pending) return;
      pending = true;
      void Promise.all([cacheStats(), cacheQuota(), cacheDirectoryInfo().catch(() => null)]).then(([value, limit, folder]) => {
        if (alive) { setStats(value); setQuota(limit); setDirectory(folder); }
      }).catch(() => undefined).finally(() => { pending = false; });
    };
    const schedule = () => { refreshTimer ??= window.setTimeout(() => { refreshTimer = undefined; read(); }, CACHE_INDEX_INTERVAL); };
    readStats.current = read; read();
    window.addEventListener("tessera:cache-changed", schedule);
    const timer = window.setInterval(read, 15000);
    return () => { alive = false; readStats.current = () => undefined; window.removeEventListener("tessera:cache-changed", schedule); window.clearInterval(timer); window.clearTimeout(refreshTimer); };
  }, []);
  const header = <PageHeader title="本机缓存" description="把文件加密保存在这台设备的浏览器里，再次打开或离线查看时不必重新下载。手动缓存优先保留，空间不够时先移除自动缓存。"
    actions={<Button icon="settings" onClick={onSettings}>缓存设置</Button>} />;
  if (!cacheSupported() || !queue) return <div className="task-page cache-page">{header}
    <EmptyState icon="monitor" title="当前环境无法使用本机缓存" description="请通过 HTTPS 使用支持本机存储的浏览器。文件仍可浏览和下载。" /></div>;
  const restoringTasks = tab === "tasks" && queue.restoring;
  const waiting = !queue.checked || restoringTasks && !queue.jobs.length && !queue.folders.length;
  const disabled = queue.checked && !queue.available;
  const issue = queue.readError === "timeout" ? CACHE_STALLED_MESSAGE : queue.readError === "unavailable"
    ? "暂时无法连接浏览器的缓存服务。可以重试，或重新打开页面。"
    : restoringTasks && queue.restoreFailed ? "暂时无法恢复这台设备上的缓存任务记录。稍后会自动重试。" : "";
  const retryRead = <Button size="sm" icon="refresh" onClick={() => { queue.retryReading(); readStats.current(); }}>重试</Button>;
  return <div className="task-page cache-page">
    {header}
    <Tabs label="本机缓存" value={tab} onChange={onTabChange} options={[
      { value: "tasks", label: "缓存任务", icon: "list", count: queue.jobs.filter(isRunning).length || undefined },
      { value: "files", label: "已缓存的文件", icon: "hardDrive" },
    ]} />
    {!waiting && issue && <Notice tone="warning" role="status"><span>{issue}</span>{retryRead}</Notice>}
    {!waiting && !disabled && directory && directory.permission !== "granted" && <Notice tone="warning" icon="folder">缓存文件夹「{directory.name}」需要重新授权，授权前不会缓存新文件。
      <button type="button" className="link-button" onClick={() => void regrantCacheDirectory()
        .then(result => { if (result !== "granted") toast.error("没有获得文件夹的读写权限"); })
        .catch(reason => toast.error(api.errorMessage(reason, "无法重新授权，请重试")))}>重新授权</button></Notice>}
    {waiting ? <div className="file-surface task-surface">
      {issue ? <EmptyState icon="alert" title={restoringTasks ? "缓存任务暂时无法恢复" : "本机缓存暂时无法读取"} description={issue} action={retryRead} />
        : <><div className="sr-only" role="status">{restoringTasks ? "正在恢复缓存任务" : "正在检查本机缓存"}</div><SkeletonRows rows={4} /></>}
    </div> : tab === "tasks" ? (disabled ? <div className="file-surface task-surface">
      <EmptyState icon="monitor" title="本机缓存已关闭" description="可在缓存设置中为这台设备开启。" action={<Button onClick={onSettings}>前往缓存设置</Button>} />
    </div> : <CacheTaskList queue={queue} stats={stats} quota={quota} onSettings={onSettings} onOpenFolder={onOpenFolder} />)
      : <CachedFileList disabled={disabled} privateReady={queue.privateReady} privateEnabled={queue.privateEnabled} stats={stats} quota={quota} onOpenFolder={onOpenFolder} onSettings={onSettings} />}
  </div>;
}

/** 缓存来源筛选（手动／自动），缓存任务与已缓存的文件共用；counts 只在本机队列里能直接数出时给出。 */
function SourceFilter({ value, onChange, counts }: { value: CachedOrigin; onChange: (value: CachedOrigin) => void; counts?: { manual: number; auto: number } }) {
  return <Segmented label="缓存来源" showLabels value={value} onChange={onChange} options={[
    { value: "", label: "全部来源" },
    { value: "manual", label: "手动缓存", icon: "pin", count: counts?.manual || undefined },
    { value: "auto", label: "自动缓存", icon: "refresh", count: counts?.auto || undefined },
  ]} />;
}

/** 本机占用的概览卡片：普通层（与私密层）已用／上限。 */
function usageStat(stats: CacheStats | null, quota: number | null, onSettings: () => void): TaskStat {
  const used = stats ? stats.normal.bytes + stats.private.bytes : 0;
  const configured = stats ? (stats.settings.maxMiB + (stats.settings.private ? stats.settings.privateMaxMiB : 0)) * 1048576 : 0;
  const limit = quota ? Math.min(configured, quota) : configured;
  return { key: "usage", label: "本机占用", icon: "hardDrive", tone: limit && used / limit > 0.9 ? "danger" : "neutral", value: stats ? formatBytes(used) : "—",
    detail: stats ? `上限 ${formatBytes(limit)} · 点击调整` : "正在读取", onSelect: onSettings };
}

function CacheTaskList({ queue, stats, quota, onSettings, onOpenFolder }: { queue: Queue; stats: CacheStats | null; quota: number | null; onSettings: () => void; onOpenFolder: (prefix: string, privateSpace?: boolean) => void }) {
  const [origin, setOrigin] = useState<CachedOrigin>("");
  const jobs = useMemo(() => queue.jobs.filter(job => !origin || (job.origin ?? "manual") === origin), [queue.jobs, origin]);
  const folders = origin === "auto" ? [] : queue.folders;
  const describe = useCallback((job: CacheJob) => api.isPrivatePath(job.file.key) && !queue.privateReady ? "私密文件" : cacheDescription(job), [queue.privateReady]);
  const list = useTaskList(jobs, describe, cacheGroup, "tessera:cache-task-page-size");
  const [removing, setRemoving] = useState<string[] | null>(null);
  const running = jobs.filter(isRunning);
  const rates = useTransferRates(running.filter(job => job.status === "active" && !job.waiting).map(job => [job.id, job.bytes]));
  const speed = running.reduce((sum, job) => sum + (rates.get(job.id) ?? 0), 0);
  const left = running.reduce((sum, job) => sum + Math.max(0, job.size - job.bytes), 0), total = running.reduce((sum, job) => sum + job.size, 0);
  const adding = folders.filter(folder => folder.status === "active").length;
  const runningChosen = list.chosen.filter(isRunning);
  const resumable = list.chosen.filter(job => job.origin !== "auto" && ["paused", "canceled", "error"].includes(job.status));
  const changeOrigin = (value: CachedOrigin) => { setOrigin(value); list.setFilter(list.filter); };
  const clearFilters = () => { setOrigin(""); list.clearFilters(); };
  const toggle = (filter: TaskFilter) => list.setFilter(list.filter === filter ? "" : filter);
  const [unlocking, setUnlocking] = useState(false);
  const [diagnosing, setDiagnosing] = useState<CacheJob | null>(null);
  const diagnostics = useDiagnosticsEnabled();
  const closeUnlock = useCallback(() => setUnlocking(false), []);
  const hiddenPrivate = queue.privateReady ? 0 : jobs.filter(job => api.isPrivatePath(job.file.key)).length;
  const covers = useCoverStates(list.visible.map(job => job.file), queue.privateReady);
  const openCached = useOpenCached();
  return <>
    {hiddenPrivate > 0 && <Notice className="cached-private-notice" icon="lock" tone="warning">
      <span>私密空间已锁定：{hiddenPrivate} 个私密缓存任务仍在继续，名称和位置已隐藏。</span>
      <Button size="sm" variant="primary" icon="unlock" onClick={() => setUnlocking(true)}>解锁查看</Button></Notice>}
    {unlocking && <CacheUnlockDialog onClose={closeUnlock} />}
    <TaskStats label="缓存任务概览" progress={running.length ? { percent: total ? (total - left) / total * 100 : null, label: "进行中任务的总进度" } : null} items={[
      { key: "active", label: "进行中", icon: "monitor", tone: "accent", live: running.length + adding > 0, value: (running.length + adding).toLocaleString("zh-CN"),
        detail: running.length ? speed >= MIN_RATE ? `${formatBytes(speed)}/s · ${remainingText(left / speed)}` : `剩余 ${formatBytes(left)}` : adding ? "正在读取文件夹" : "多线程分段缓存，播放与预览优先",
        selected: list.filter === "active", onSelect: () => toggle("active") },
      { key: "done", label: "已完成", icon: "checkCircle", tone: "success", value: list.counts.done.toLocaleString("zh-CN"), detail: "本次登录期间", selected: list.filter === "done", onSelect: () => toggle("done") },
      { key: "error", label: "失败", icon: "alert", tone: list.counts.error ? "danger" : "neutral", value: list.counts.error.toLocaleString("zh-CN"),
        detail: list.counts.error ? "空间不足等需手动处理" : "中断会自动重试", selected: list.filter === "error", onSelect: () => toggle("error") },
      usageStat(stats, quota, onSettings),
    ]} />
    {folders.length > 0 && <div className="task-folder-notices">{folders.map(folder => {
      const path = folder.prefixes.map(prefix => api.isPrivatePath(prefix) && !queue.privateReady ? "私密文件夹" : api.privatePathLabel(prefix)).join("、");
      return <Notice key={folder.id} className="task-folder-notice" icon="folder" tone={folder.status === "error" ? "danger" : "info"} role={folder.status === "error" ? "alert" : "status"}>
        <div className="task-folder-notice-main"><strong>{folder.status === "error" ? "文件夹未全部加入缓存" : "正在添加文件夹缓存"}</strong>
          <p className="task-folder-notice-path" title={path}>已加入 {folder.files} 个文件 · {path}</p>
          {folder.error && <p>{!queue.privateReady && folder.prefixes.some(api.isPrivatePath) ? "请解锁后查看具体原因" : folder.error}；已加入的文件任务会保留，重试会跳过已缓存或正在缓存的文件。</p>}
        </div>
        <div className="task-folder-notice-actions">
          {folder.status === "error" && <IconButton icon="refresh" label={`重试添加缓存：${path}`} disabled={!queue.available} onClick={() => queue.retryFolder(folder.id)} />}
          <IconButton icon="x" label={`${folder.status === "error" ? "移除提示" : "停止添加"}：${path}`} onClick={() => queue.cancelFolder(folder.id)} />
        </div>
      </Notice>;
    })}</div>}
    <TaskControls list={list} noun="缓存" pausedLabel="已暂停／停止" filters={<SourceFilter value={origin} onChange={changeOrigin}
      counts={{ manual: queue.jobs.filter(job => job.origin !== "auto").length, auto: queue.jobs.filter(job => job.origin === "auto").length }} />} menu={<>
      <Menu label="清理缓存任务记录" icon="trash" items={[
      { label: `清除已完成的记录${list.counts.done ? `（${list.counts.done}）` : ""}`, icon: "checkCircle", disabled: !list.counts.done, onSelect: () => setRemoving(jobs.filter(job => job.status === "done").map(job => job.id)) },
      { label: `清除失败的记录${list.counts.error ? `（${list.counts.error}）` : ""}`, icon: "alert", disabled: !list.counts.error, onSelect: () => setRemoving(jobs.filter(job => cacheGroup(job) === "error").map(job => job.id)) },
      { label: "清除全部已结束的记录", icon: "trash", danger: true, divider: true, disabled: !jobs.some(job => !isRunning(job)), onSelect: () => setRemoving(jobs.filter(job => !isRunning(job)).map(job => job.id)) },
    ]} /></>} actions={<>
      {runningChosen.some(job => job.origin !== "auto") && <Button size="sm" icon="pause" onClick={() => { runningChosen.filter(job => job.origin !== "auto").forEach(job => queue.pause(job.id)); list.clearSelection(); }}>暂停</Button>}
      {runningChosen.some(job => job.origin === "auto") && <Button size="sm" icon="x" onClick={() => { runningChosen.filter(job => job.origin === "auto").forEach(job => queue.cancel(job.id)); list.clearSelection(); }}>停止自动缓存</Button>}
      {resumable.length > 0 && <Button size="sm" icon="play" disabled={!queue.available} onClick={() => { resumable.forEach(job => queue.retry(job.id)); list.clearSelection(); }}>继续</Button>}
      <Menu label="所选缓存的更多操作" items={[
        ...(list.chosen.some(job => job.origin === "auto") ? [{ label: "转为手动缓存", icon: "pin" as const, disabled: !queue.available || list.chosen.some(job => api.isPrivatePath(job.file.key)) && !queue.privateReady,
          onSelect: () => { queue.enqueueMany(list.chosen.filter(job => job.origin === "auto").map(job => job.file)); list.clearSelection(); } }] : []),
        { label: "清除所选文件的本机缓存", icon: "trash", danger: true, disabled: !queue.privateReady && list.chosen.some(job => api.isPrivatePath(job.file.key)), onSelect: () => queue.remove(list.chosen.map(job => job.file)) },
        { label: "删除所选任务记录", icon: "x", danger: true, divider: true, onSelect: () => setRemoving(list.chosen.map(job => job.id)) },
      ]} />
    </>} />
    <div className="file-surface task-surface">
      {!list.visible.length ? folders.length ? null : <EmptyState icon="monitor" title={queue.jobs.length || origin ? "没有符合条件的缓存任务" : "还没有缓存任务"}
        description={queue.jobs.length || origin ? "试试其他名称、来源或任务状态。" : "预览文件时会自动缓存；在文件或文件夹菜单中选择「缓存到本机」可以完整保存。"}
        action={queue.jobs.length || origin ? <Button onClick={clearFilters}>清除筛选</Button> : undefined} />
        : <div className="data-table task-table cache-table" role="table" aria-label="缓存任务">
          <div className="data-row data-head" role="row">
            <span className="cell-check" role="columnheader"><Checkbox checked={list.allSelected} indeterminate={list.chosen.length > 0 && !list.allSelected} label="选择本页全部缓存任务" onChange={list.selectPage} /></span>
            <span role="columnheader">文件</span><span role="columnheader">进度</span><span role="columnheader">位置</span><span role="columnheader">状态</span>
            <span className="cell-actions" role="columnheader"><span className="sr-only">操作</span></span>
          </div>
          {list.visible.map(job => {
            const running = isRunning(job), automatic = job.origin === "auto", hidden = api.isPrivatePath(job.file.key) && !queue.privateReady;
            const name = hidden ? "私密文件" : nameOf(job.file), folder = folderOf(job.file.key), secret = api.isPrivatePath(job.file.key);
            const checked = list.selected.has(job.id);
            const file = coverFile(job.file, covers.get(job.file.key)), kind = getFileKind(file.content_type, file.key);
            const open = !hidden && openCached.allowed(file) && canPreview(kind, file.key, file.content_type) ? () => openCached.open(file) : undefined;
            const quick = running ? <IconButton icon={automatic ? "x" : "pause"} size="sm" label={`${automatic ? "停止自动缓存" : "暂停缓存"} ${name}`} onClick={() => queue.pause(job.id)} />
              : job.status !== "done" ? <IconButton icon={automatic ? "monitor" : "play"} size="sm" label={`${automatic ? "手动缓存" : "继续缓存"} ${name}`} disabled={!queue.available || automatic && hidden} onClick={() => automatic ? queue.enqueue(job.file) : queue.retry(job.id)} />
                : <IconButton icon="info" size="sm" label={`查看 ${name} 的缓存`} disabled={hidden} onClick={() => queue.inspect(job.file)} />;
            return <div key={job.id} className={`data-row task-item is-${job.status}${secret ? " is-private" : ""}${checked ? " is-selected" : ""}`} role="row">
              <span className="cell-check" role="cell"><Checkbox checked={checked} label={`选择 ${name}`} onChange={value => list.toggle(job.id, value)} /></span>
              <div className="cell-name" role="cell">
                {hidden ? <span className="task-lock-tile"><Icon name="lock" size={18} /></span>
                  : <CachedOpen className="cached-tile" label={name} onOpen={open}><FileVisual kind={kind} src={api.fileThumbnail(file)} />{secret && <span className="cached-tile-lock" aria-hidden="true"><Icon name="lock" size={10} /></span>}</CachedOpen>}
                <div className="name-stack"><strong className="task-name" title={name}><CachedOpen className="task-name-text" label={name} onOpen={open}>{name}</CachedOpen>{secret && !hidden && <span className="cached-private-tag"><Icon name="lock" size={10} />私密</span>}</strong><small className="task-subline">{formatBytes(job.size)} · {automatic ? "自动缓存" : "手动缓存"}</small></div>
              </div>
              <div role="cell"><CacheProgress job={job} rate={rates.get(job.id) ?? 0} hidden={hidden} /></div>
              <div role="cell" className="muted">{hidden ? <span className="task-location"><Icon name="lock" size={12} /><span className="task-location-text"><span>私密空间已锁定</span></span></span>
                : <button type="button" className="task-location" title={`打开所在文件夹：${api.privatePathLabel(folder)}`} onClick={() => onOpenFolder(folder, secret)}>
                  <Icon name={secret ? "lock" : "folder"} size={12} /><LocationText folder={folder} /></button>}</div>
              <div className="task-state" role="cell"><Badge tone={job.retrying ? "warning" : CACHE_TONE[job.status]} dot={job.status !== "done"} icon={job.status === "done" ? "check" : undefined}>
                {job.retrying ? "自动重试" : automatic && job.status === "canceled" ? "已停止" : job.status === "queued" && job.waiting ? "等待中" : CACHE_LABEL[job.status]}</Badge></div>
              <div className="cell-actions" role="cell">{quick}<Menu label={`${name} 的更多操作`} items={[
                ...(!hidden ? [{ label: "打开所在文件夹", icon: "folder" as const, onSelect: () => onOpenFolder(folder, secret) }] : []),
                ...(running && !hidden && diagnostics && (!automatic || ["audio", "video"].includes(getFileKind(job.file.content_type, job.file.key))) ? [{ label: "查看缓存诊断", icon: "info" as const, onSelect: () => setDiagnosing(job) }] : []),
                ...(automatic && !hidden ? [{ label: "转为手动缓存", icon: "pin" as const, disabled: !queue.available, onSelect: () => queue.enqueue(job.file) }] : []),
                ...(job.status === "error" && !hidden ? [{ label: "复制失败原因", icon: "alert" as const, onSelect: () => void copyText(job.error, "已复制失败原因") }] : []),
                { label: "清除文件的本机缓存", icon: "trash", danger: true, divider: true, disabled: hidden, onSelect: () => queue.remove(job.file) },
                { label: "删除任务记录", icon: "x", danger: true, onSelect: () => setRemoving([job.id]) },
              ]} /></div>
            </div>;
          })}
        </div>}
    </div>
    <TaskListFooter list={list} />
    {diagnosing && (!api.isPrivatePath(diagnosing.file.key) || queue.privateReady) && <CacheDiagnosisDialog job={queue.jobs.find(job => job.id === diagnosing.id) ?? diagnosing} onClose={() => setDiagnosing(null)} />}
    {removing && <ConfirmDialog title={`删除 ${removing.length} 个缓存任务记录？`} confirmLabel="删除记录" description="所选任务会停止并从列表移除，已经缓存的内容和云端文件会保留。如需释放本机空间，请选择「清除文件的本机缓存」。"
      onClose={() => setRemoving(null)} onConfirm={() => { queue.removeJobs(removing); setRemoving(null); list.clearSelection(); }} />}
  </>;
}

const SEGMENT_PHASE: Record<CacheDiagnosis["segments"][number]["phase"], [string, Tone]> = {
  queued: ["等浏览器空位", "neutral"], waiting: ["等服务器返回", "warning"], busy: ["服务器繁忙", "warning"],
  receiving: ["接收中", "accent"], encrypting: ["加密", "accent"], writing: ["写入本机", "accent"],
};
const ago = (now: number, at?: number) => at ? `${seconds(Math.max(0, (now - at) / 1000))}前` : "";

/** 看数据给出一句判断：先查本机写入，再查服务器首字节与中途停顿，最后看浏览器通道是否占满。 */
function cacheVerdict(value: CacheDiagnosis): DiagnosisVerdict {
  const { now, segments } = value;
  const writing = segments.filter(item => (item.phase === "writing" || item.phase === "encrypting") && now - (item.lastStored ?? item.firstByte ?? now) > 10_000);
  if (writing.length) return { tone: "warning", title: "本机写入慢", detail: `${writing.length} 个分段的数据已收到，但超过 10 秒没能写入本机。请检查浏览器存储空间，或「本机缓存」设置里选择的本地文件夹是否可用。` };
  const waits = segments.filter(item => item.requested && !item.firstByte).map(item => (now - item.requested!) / 1000);
  const firsts = segments.filter(item => item.requested && item.firstByte).map(item => (item.firstByte! - item.requested!) / 1000);
  const all = [...waits, ...firsts];
  const average = all.length ? all.reduce((sum, item) => sum + item, 0) / all.length : 0;
  if (average > 10) return { tone: "warning", title: "服务器开始返回慢", detail: `每段平均要等 ${seconds(average)}才收到第一个字节：服务器在排队读取名额，或正在从存储（Telegram）取数据。网络本身没有问题；同时缓存的文件少一些，单个文件会更快。` };
  const stalled = segments.filter(item => item.lastData && now - item.lastData > 20_000);
  if (stalled.length) return { tone: "warning", title: "数据中途停住", detail: `${stalled.length} 个分段超过 20 秒没有收到新数据，服务器或网络暂时没有继续发送；超过 3 分钟会自动重新请求。` };
  if (segments.some(item => item.phase === "busy")) return { tone: "info", title: "服务器读取名额已满", detail: "服务器正忙（播放、预览或其他缓存占着读取名额），分段在原地等待，空出来后自动继续。" };
  if (value.active >= value.limit && segments.some(item => item.phase === "queued")) return { tone: "info", title: "浏览器通道已占满", detail: `${value.limit} 路都在使用，${value.files} 个文件平分（每个最多 ${value.share} 路，本文件占 ${value.mine} 路）；排队的分段会在其他文件的段读完后开始。` };
  return { tone: "success", title: "运行正常", detail: segments.length ? "各分段都在正常接收和写入。" : "这一轮的分段已结束，正在准备下一轮。" };
}

/** 正在缓存的文件每个分段停在哪一步：区分网络慢、服务器没开始返回与本机写入卡住。每秒刷新。 */
function CacheDiagnosisDialog({ job, onClose }: { job: CacheJob; onClose: () => void }) {
  const [value, setValue] = useState<CacheDiagnosis | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    const read = () => void diagnoseFileCache(job.id).then(result => { if (alive) setValue(result); }, () => { if (alive) setValue(null); });
    read();
    const timer = window.setInterval(read, 1000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [job.id]);
  const now = value?.now ?? Date.now();
  return <Modal title="缓存诊断" description={nameOf(job.file)} icon="info" size="lg" className={api.isPrivatePath(job.file.key) ? "private-dialog" : ""} onClose={onClose}
    footer={<Button variant="ghost" onClick={onClose}>关闭</Button>}>
    {value === undefined ? <SkeletonRows rows={3} /> : !value ? <Notice tone="info">这个文件目前没有在下载（可能在排队、自动重试的等待中，或已经结束）。</Notice> : <div className="diagnosis">
      <DiagnosisMetrics items={[
        { label: "已缓存", value: `${percentOf(job.bytes, job.size)}%`, detail: `${formatBytes(job.bytes)} / ${formatBytes(job.size)}` },
        { label: "浏览器通道", value: `${value.active} / ${value.limit}`, detail: `本文件占 ${value.mine} 路 · 每个文件最多 ${value.share} 路`, tone: value.active >= value.limit ? "warning" : undefined },
        { label: "本文件分段", value: value.segments.length, detail: `接收中 ${value.segments.filter(item => item.firstByte).length} 段` },
        { label: "最近的错误", value: value.lastError || job.error ? "有" : "无", detail: value.lastError || job.error || "—", tone: value.lastError || job.error ? "danger" : "success" },
      ]} />
      <DiagnosisVerdictNotice verdict={cacheVerdict(value)} />
      <DiagnosisSection title="正在下载的分段" hint={<span className="diagnosis-legend"><span><i className="is-received" />已收到</span><span><i className="is-stored" />已缓存</span></span>}>
        {!value.segments.length ? <p className="muted">这一轮的分段都已结束，正在准备下一轮。</p>
          : <ul className="diagnosis-list">{value.segments.map(segment => {
            const [phase, tone] = SEGMENT_PHASE[segment.phase];
            // 按 16 MiB 格子显示：蓝色是格子里已缓存的部分（之前已有的加上这次写入的），浅色是已收到、还没凑满一块的数据。
            const have = segment.cached + segment.stored, pending = Math.max(0, segment.received - segment.stored);
            return <DiagnosisRow key={segment.first} title={`${segment.cell[0]}–${segment.cell[1] + 1} MB`} phase={phase} tone={tone} size={segment.cellSize}
              received={segment.cached + segment.received} stored={have}
              bytes={<>已缓存 {formatBytes(have)} / {formatBytes(segment.cellSize)}{pending > 0 && <> · 接收中 {formatBytes(pending)}</>}</>} meta={[
                segment.firstByte ? `首字节 ${seconds((segment.firstByte - (segment.requested ?? segment.started)) / 1000)}` : segment.requested ? `已等首字节 ${seconds((now - segment.requested) / 1000)}` : `排队 ${seconds((now - segment.started) / 1000)}`,
                segment.lastData && `最后收到 ${ago(now, segment.lastData)}`,
                segment.lastStored && `最后写入 ${ago(now, segment.lastStored)}`,
                segment.status && `HTTP ${segment.status}`,
                segment.busyCount > 0 && `繁忙 ${segment.busyCount} 次`,
              ]} />;
          })}</ul>}
      </DiagnosisSection>
    </div>}
  </Modal>;
}

/** 低于 1 KB/s 时不显示速度与剩余时间：速度估算衰减到接近 0 时会算出几十亿秒的剩余时间。 */
const MIN_RATE = 1024;

function CacheProgress({ job, rate, hidden }: { job: CacheJob; rate: number; hidden: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (job.status === "done") return <div className="task-progress is-done"><span className="task-figure">{formatBytes(job.size)}</span><small>完整文件已保存到这台设备</small></div>;
  if (job.status === "error") {
    const message = hidden ? "缓存失败，请解锁后查看详情" : job.error || "缓存失败";
    return <button type="button" className={`task-failure${expanded ? " is-expanded" : ""}`} title={expanded ? "收起" : message} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <Icon name="alert" size={13} /><span>{message}</span></button>;
  }
  const percent = percentOf(job.bytes, job.size);
  const detail = job.retrying ? `${hidden ? "连接中断" : job.error || "连接中断"}，正在第 ${job.retrying} 次自动重试，已缓存的部分会保留`
    : job.status === "queued" ? job.waiting ? "其他页面正在缓存，完成后自动开始" : `${formatBytes(job.bytes)} / ${formatBytes(job.size)} · 等待开始`
      : job.status === "paused" || job.status === "canceled" ? `${formatBytes(job.bytes)} / ${formatBytes(job.size)} · ${job.origin === "auto" ? job.note || "已停止，已缓存的部分会保留" : "已暂停，已缓存的部分会保留"}`
        : [`${formatBytes(job.bytes)} / ${formatBytes(job.size)}`, rate >= MIN_RATE ? `${formatBytes(rate)}/s` : "等待数据", rate >= MIN_RATE && remainingText(Math.max(0, job.size - job.bytes) / rate)].filter(Boolean).join(" · ");
  return <div className={`task-progress is-${job.retrying ? "interrupted" : job.status}`}>
    <div className="task-progress-bar"><Progress value={percent} tone={job.status === "active" && !job.retrying ? "accent" : "neutral"} label={`缓存进度`} /><span className="task-percent">{percent}%</span></div>
    <small title={detail}>{detail}</small>
  </div>;
}

const CACHED_PAGE = 50;
type CachedOrigin = "" | "manual" | "auto";
type CachedTier = "all" | "normal" | "private";

/** 私密缓存的解锁：使用统一的解锁弹窗，解锁成功后自动关闭，列表随授权变化重新读取。 */
function CacheUnlockDialog({ onClose }: { onClose: () => void }) {
  return <PrivateUnlockDialog description="解锁后即可查看和管理这台设备上缓存的私密文件。" onClose={onClose} onUnlocked={onClose} />;
}

/** 已缓存的文件：普通文件与私密空间分开统计，「全部」把两者合在一起并用锁形标记区分；私密空间锁定时提示解锁后再读取。 */
function CachedFileList({ disabled, privateReady, privateEnabled, stats, quota, onOpenFolder, onSettings }: { disabled: boolean; privateReady: boolean; privateEnabled: boolean; stats: CacheStats | null; quota: number | null; onOpenFolder: (prefix: string, privateSpace?: boolean) => void; onSettings: () => void }) {
  const [tier, setTier] = useState<CachedTier>("all");
  const [search, setSearch] = useState(""), [query, setQuery] = useState("");
  const [kind, setKind] = useState<"" | "image" | "video" | "audio" | "other">("");
  const [origin, setOrigin] = useState<CachedOrigin>("");
  const [sort, setSort] = useState<"recent" | "size" | "name">("recent");
  const [offset, setOffset] = useState(0);
  const { pageSize, changePageSize, sizes } = usePageSize("tessera:cached-page-size", TASK_PAGE_SIZES, CACHED_PAGE);
  const [clearing, setClearing] = useState<"filtered" | "auto" | null>(null);
  const [result, setResult] = useState<{ scope: string; page: Awaited<ReturnType<typeof cachedItems>> | null; error: string; reading: boolean } | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [removing, setRemoving] = useState<CachedItem[] | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [revision, setRevision] = useState(0);
  const closeUnlock = useCallback(() => setUnlocking(false), []);
  // 未完成的文件（暂停、失败或只缓存了看过的片段）可以直接继续缓存：按记录的内容版本重新加入缓存任务，只补缺失的部分。
  const queue = useContext(CacheContext);
  const fileOf = (item: CachedItem): CacheFile => ({ key: item.path, etag: item.etag, size: item.size, content_type: item.type || null });
  const resumable = (item: CachedItem) => !item.complete && Boolean(item.etag) && Boolean(queue?.canCache(fileOf(item)));
  const cachingJob = (item: CachedItem) => {
    const job = queue?.jobsByFile.get(cacheFileId(fileOf(item)));
    return Boolean(job && isRunning(job));
  };
  const resume = (targets: CachedItem[]) => {
    if (!queue) return;
    const files = targets.filter(item => resumable(item) && !cachingJob(item)).map(fileOf);
    if (!files.length) { toast.info("所选文件已完整缓存或正在缓存"); return; }
    const added = queue.enqueueMany(files);
    if (added) toast.success(added === 1 ? "已继续缓存，只补齐缺失的部分" : `已继续缓存 ${added} 个文件`, { label: "查看任务", onClick: queue.showTasks });
    else toast.info("所选文件已在缓存任务中");
    setSelected(new Set());
  };
  const resumableChosen = (items: CachedItem[]) => items.filter(item => resumable(item) && !cachingJob(item));
  // 私密层：这台设备允许缓存私密文件（或仍留有私密副本）时才出现；锁定时只能看到数量与大小。
  const privateCount = stats?.private.count ?? 0, privateBytes = stats?.private.bytes ?? 0;
  const showPrivate = privateEnabled || privateCount > 0;
  const privateLocked = showPrivate && !privateReady;
  const waitingUnlock = tier === "private" && privateLocked;
  const readPrivate = tier !== "normal" && privateReady;
  const scope = JSON.stringify([tier, readPrivate, query, kind, origin, sort, offset, pageSize]);
  const matching = result?.scope === scope ? result : null;
  const page = waitingUnlock ? null : matching?.page ?? null;
  const error = matching?.error;
  const retryList = <Button size="sm" icon="refresh" onClick={() => setRevision(value => value + 1)} loading={matching?.reading}>重试</Button>;
  useEffect(() => { const timer = window.setTimeout(() => setQuery(search.trim()), 250); return () => window.clearTimeout(timer); }, [search]);
  useEffect(() => { setOffset(0); setSelected(new Set()); }, [tier, query, kind, origin, sort, privateReady, pageSize]);
  useEffect(() => { if (!showPrivate && tier === "private") setTier("all"); }, [showPrivate, tier]);
  useEffect(() => {
    if (!privateReady) {
      setRemoving(current => current?.some(item => item.private) ? null : current);
      setClearing(current => current === "filtered" ? null : current);
    }
  }, [privateReady]);
  useEffect(() => {
    let timer: number | undefined;
    const changed = () => { timer ??= window.setTimeout(() => { timer = undefined; setRevision(value => value + 1); }, CACHE_INDEX_INTERVAL); };
    window.addEventListener("tessera:cache-changed", changed);
    return () => { window.clearTimeout(timer); window.removeEventListener("tessera:cache-changed", changed); };
  }, []);
  useEffect(() => {
    if (waitingUnlock) return;
    let alive = true;
    setResult(current => current?.scope === scope ? { ...current, reading: true } : { scope, page: null, error: "", reading: true });
    const cacheScope = tier === "all" && readPrivate ? { all: true } : { private: tier === "private" };
    void cachedItems({ ...cacheScope, query, kind, origin, sort, offset, limit: pageSize }).then(value => {
      if (!alive) return;
      const keys = new Set(value.items.map(item => item.key));
      setResult({ scope, page: value, error: "", reading: false });
      setSelected(current => new Set([...current].filter(key => keys.has(key))));
    }).catch(reason => {
      if (!alive) return;
      const error = isCacheStalled(reason) ? "浏览器存储没有响应，可以重试。" : api.errorMessage(reason, "无法读取已缓存的文件，请重试。");
      setResult(current => current?.scope === scope ? { ...current, error, reading: false } : current);
    });
    return () => { alive = false; };
  }, [scope, tier, readPrivate, query, kind, origin, sort, offset, revision, waitingUnlock, pageSize]);
  const items = page?.items.filter(item => readPrivate || !item.private) ?? [];
  const covers = useCoverStates(items.map(fileOf), privateReady);
  const openCached = useOpenCached();
  const chosen = items.filter(item => selected.has(item.key));
  const allSelected = items.length > 0 && chosen.length === items.length;
  const filtered = Boolean(query || kind || origin);
  const limitOf = (mib: number | undefined) => mib ? ` / 上限 ${formatBytes(effectiveMiB(mib, quota) * 1048576)}` : "";
  const toggleTier = (value: CachedTier) => setTier(tier === value ? "all" : value);
  const unlockAction = <Button size="sm" variant="primary" icon="unlock" onClick={() => setUnlocking(true)}>解锁查看</Button>;
  return <>
    <TaskStats label="已缓存文件概览" items={[
      { key: "normal", label: "普通文件", icon: "folder", value: stats ? stats.normal.count.toLocaleString("zh-CN") : "—",
        detail: stats ? `${formatBytes(stats.normal.bytes)}${limitOf(stats.settings.maxMiB)}` : "正在读取", selected: tier === "normal", onSelect: () => toggleTier("normal") },
      ...(showPrivate ? [{ key: "private", label: "私密空间", icon: "lock" as const, tone: "warning" as const, value: stats ? privateCount.toLocaleString("zh-CN") : "—",
        detail: privateLocked ? `${formatBytes(privateBytes)} · 已锁定，解锁后查看` : `${formatBytes(privateBytes)}${limitOf(stats?.settings.privateMaxMiB)}`,
        selected: tier === "private", onSelect: () => toggleTier("private") }] : []),
      { key: "manual", label: "手动缓存", icon: "pin", tone: "success", value: page && !filtered ? page.manual.toLocaleString("zh-CN") : "—", detail: "优先保留，不会被自动移除",
        selected: origin === "manual", onSelect: () => setOrigin(origin === "manual" ? "" : "manual") },
      usageStat(stats, quota, onSettings),
    ]} />
    {privateLocked && tier === "all" && privateCount > 0 && <Notice className="cached-private-notice" icon="lock" tone="warning">
      <span>私密空间已锁定：这台设备还缓存了 {privateCount.toLocaleString("zh-CN")} 个私密文件（{formatBytes(privateBytes)}），解锁后一并显示。</span>{unlockAction}</Notice>}
    <div className="toolbar task-search cached-search">
      {showPrivate && <Segmented label="缓存范围" showLabels value={tier} onChange={setTier} options={[
        { value: "all", label: "全部" }, { value: "normal", label: "普通文件", icon: "folder" }, { value: "private", label: "私密空间", icon: "lock" },
      ]} />}
      <SearchInput value={search} onChange={setSearch} placeholder="搜索文件名或路径" label="搜索已缓存的文件" />
    </div>
    {!waitingUnlock && <div className="task-controls">
      {chosen.length > 0 && <div className="toolbar selection-bar task-selection" role="toolbar" aria-label="已缓存文件批量操作">
        <Checkbox checked={allSelected} indeterminate={!allSelected} label="选择本页全部文件" onChange={checked => setSelected(checked ? new Set(items.map(item => item.key)) : new Set())} />
        <span className="selection-count"><span className="task-selection-prefix">已选择 </span>{chosen.length} 项 · {formatBytes(chosen.reduce((sum, item) => sum + item.bytes, 0))}</span>
        <div className="toolbar-actions">{resumableChosen(chosen).length > 0 && <Button size="sm" icon="monitor" onClick={() => resume(chosen)}>继续缓存{chosen.length > 1 ? `（${resumableChosen(chosen).length}）` : ""}</Button>}<Button size="sm" variant="danger" icon="trash" onClick={() => setRemoving(chosen)}>清除缓存</Button><IconButton icon="x" label="取消选择" size="sm" onClick={() => setSelected(new Set())} /></div>
      </div>}
      <div className={`task-toolbar${chosen.length ? " is-selecting" : ""}`} aria-hidden={chosen.length > 0}>
        <span className="task-filters"><Segmented label="文件类型" showLabels value={kind} onChange={setKind} options={[
          { value: "", label: "全部类型" }, { value: "image", label: "图片" }, { value: "video", label: "视频" }, { value: "audio", label: "音频" }, { value: "other", label: "其他" },
        ]} /><SourceFilter value={origin} onChange={setOrigin} /></span>
        <span className="task-toolbar-meta">
          <span className="muted">{page ? `${page.total.toLocaleString("zh-CN")} 个文件 · ${formatBytes(page.bytes)}` : error ? "未能读取" : "正在读取"}</span>
          <Menu label={`排序：${sort === "recent" ? "最近使用" : sort === "size" ? "占用空间" : "名称"}`} icon="sequence" items={[
            { label: "最近使用", icon: "clock", checked: sort === "recent", onSelect: () => setSort("recent") },
            { label: "占用空间", icon: "hardDrive", checked: sort === "size", onSelect: () => setSort("size") },
            { label: "名称", icon: "fileText", checked: sort === "name", onSelect: () => setSort("name") },
          ]} />
          <Menu label="清除本机缓存" icon="trash" items={[
            { label: filtered || tier !== "all" ? `清除筛选出的全部文件${page ? `（${page.total}）` : ""}` : `清除列表中的全部文件${page ? `（${page.total}）` : ""}`, icon: "trash", danger: true,
              disabled: !page?.total || Boolean(error), onSelect: () => setClearing("filtered") },
            { label: "清除全部自动缓存", icon: "refresh", danger: true, onSelect: () => setClearing("auto") },
          ]} />
        </span>
      </div>
    </div>}
    {!waitingUnlock && error && items.length > 0 && <Notice tone="warning" role="status">
      <span>已缓存的文件暂未更新，以下为上次读取的结果。</span>{retryList}
    </Notice>}
    <div className="file-surface task-surface">
      {waitingUnlock ? <EmptyState icon="lock" title="私密空间已锁定"
        description={privateCount ? `这台设备缓存了 ${privateCount.toLocaleString("zh-CN")} 个私密文件（${formatBytes(privateBytes)}）。解锁私密空间后才能查看名称与位置、清除缓存。` : "解锁私密空间后查看这台设备上缓存的私密文件。"}
        action={unlockAction} />
        : error && !items.length ? <EmptyState icon="alert" title="无法读取已缓存的文件" description={error} action={retryList} />
        : !page ? <SkeletonRows rows={5} />
          : !items.length ? <EmptyState icon={tier === "private" ? "lock" : "hardDrive"} title={filtered ? "没有符合条件的文件" : disabled ? "本机缓存已关闭" : tier === "private" ? "这台设备上还没有缓存私密文件" : "这台设备上还没有缓存"}
            description={filtered ? "试试其他名称、类型或来源。" : disabled ? "可在缓存设置中为这台设备开启。" : tier === "private" && !privateEnabled ? "在本机缓存设置中「信任这台设备」后，私密文件也可以缓存。" : "预览过的文件会自动缓存；在文件菜单中选择「缓存到本机」可以完整保存并优先保留。"}
            action={filtered ? <Button onClick={() => { setSearch(""); setQuery(""); setKind(""); setOrigin(""); }}>清除筛选</Button> : (disabled || tier === "private" && !privateEnabled) ? <Button onClick={onSettings}>缓存设置</Button> : undefined} />
            : <div className="data-table task-table cached-table" role="table" aria-label="已缓存的文件">
              <div className="data-row data-head" role="row">
                <span className="cell-check" role="columnheader"><Checkbox checked={allSelected} indeterminate={chosen.length > 0 && !allSelected} label="选择本页全部文件" onChange={checked => setSelected(checked ? new Set(items.map(item => item.key)) : new Set())} /></span>
                <span role="columnheader">文件</span><span role="columnheader">已缓存</span><span role="columnheader">位置</span><span role="columnheader">来源</span>
                <span className="cell-actions" role="columnheader"><span className="sr-only">操作</span></span>
              </div>
              {items.map(item => {
                const name = item.path.split("/").at(-1) || item.path, folder = folderOf(item.path), checked = selected.has(item.key), secret = item.private;
                const file = coverFile(fileOf(item), covers.get(item.path)), kind = item.kind === "thumb" ? "image" : getFileKind(file.content_type, file.key);
                // 只缓存了封面的记录（thumb）没有原文件可读，不提供预览。
                const open = item.kind !== "thumb" && file.etag && openCached.allowed(file) && canPreview(kind, file.key, file.content_type) ? () => openCached.open(file) : undefined;
                return <div key={item.key} className={`data-row task-item${secret ? " is-private" : ""}${checked ? " is-selected" : ""}`} role="row">
                  <span className="cell-check" role="cell"><Checkbox checked={checked} label={`选择 ${name}`} onChange={value => setSelected(current => { const next = new Set(current); if (value) next.add(item.key); else next.delete(item.key); return next; })} /></span>
                  <div className="cell-name" role="cell">
                    <CachedOpen className="cached-tile" label={name} onOpen={open}><FileVisual kind={kind} src={api.fileThumbnail(file)} />{secret && <span className="cached-tile-lock" aria-hidden="true"><Icon name="lock" size={10} /></span>}</CachedOpen>
                    <div className="name-stack"><strong className="task-name" title={name}><CachedOpen className="task-name-text" label={name} onOpen={open}>{name}</CachedOpen>{secret && <span className="cached-private-tag"><Icon name="lock" size={10} />私密</span>}</strong>
                      <small className="task-subline">最近使用 {formatDateTime(item.accessed / 1000)}</small></div></div>
                  <div role="cell"><div className="task-progress is-done">
                    {item.complete ? <span className="task-figure">{formatBytes(item.bytes)}</span>
                      : <div className="task-progress-bar"><Progress value={percentOf(item.bytes, item.size)} tone="neutral" label={`${name} 已缓存比例`} /><span className="task-percent">{percentOf(item.bytes, item.size)}%</span></div>}
                    <small>{item.complete ? "完整文件" : cachingJob(item) ? `${formatBytes(item.bytes)} / ${formatBytes(item.size)} · 正在缓存` : `${formatBytes(item.bytes)} / ${formatBytes(item.size)}（${item.manual ? "未完成" : "看过的片段"}）`}</small></div></div>
                  <div role="cell" className="muted"><button type="button" className="task-location" title={`打开所在文件夹：${api.privatePathLabel(folder)}`} onClick={() => onOpenFolder(folder, secret)}>
                    <Icon name={secret ? "lock" : "folder"} size={12} /><LocationText folder={folder} /></button></div>
                  <div className="task-state" role="cell"><Badge tone={item.manual ? "success" : "neutral"} icon={item.manual ? "pin" : undefined}>{item.manual ? "手动" : "自动"}</Badge></div>
                  <div className="cell-actions" role="cell">
                    {resumable(item) && (cachingJob(item)
                      ? <IconButton icon="pulse" size="sm" label={`正在缓存 ${name}，查看缓存任务`} onClick={() => queue?.showTasks()} />
                      : <IconButton icon="monitor" size="sm" label={`继续缓存 ${name}`} onClick={() => resume([item])} />)}
                    <IconButton icon="trash" size="sm" label={`清除 ${name} 的本机缓存`} onClick={() => setRemoving([item])} /></div>
                </div>;
              })}
            </div>}
    </div>
    {page && !waitingUnlock && page.total > TASK_PAGE_SIZES[0] && <footer className="list-footer task-footer"><Pagination number={Math.floor(offset / pageSize) + 1} total={page.total} pageSize={pageSize} loading={false}
      sizes={sizes} changePageSize={changePageSize} goto={number => { setSelected(new Set()); setOffset((number - 1) * pageSize); }}
      hasPrevious={offset > 0} hasNext={offset + pageSize < page.total} previous={() => setOffset(Math.max(0, offset - pageSize))} next={() => setOffset(offset + pageSize)} /></footer>}
    {clearing && (clearing === "auto" || page) && <ConfirmDialog title={clearing === "auto" ? "清除全部自动缓存？" : `清除 ${page?.total ?? 0} 个文件的本机缓存？`} confirmLabel="清除缓存"
      description={clearing === "auto" ? "预览时自动保存的内容（含封面与私密文件的自动缓存）会从这台设备删除，手动缓存的文件保留。云端文件不受影响。"
        : `当前列表${filtered ? "筛选出的" : "中的"}全部 ${page?.total ?? 0} 个文件（${formatBytes(page?.bytes ?? 0)}）在这台设备上的副本会被删除，不只是本页。云端文件不受影响。`}
      onClose={() => setClearing(null)} onConfirm={async () => {
        try {
          if (clearing === "auto") { await clearCache("auto"); toast.success("已清除自动缓存"); }
          else {
            const cacheScope = tier === "all" && readPrivate ? { all: true } : { private: tier === "private" };
            const removed = await removeCachedItems({ ...cacheScope, query, kind, origin });
            toast.success(`已清除 ${removed} 个文件的本机缓存`);
          }
        } catch (reason) { toast.error(api.errorMessage(reason, "清除失败，请稍后重试")); }
        finally { setClearing(null); setSelected(new Set()); setOffset(0); setRevision(value => value + 1); }
      }} />}
    {unlocking && <CacheUnlockDialog onClose={closeUnlock} />}
    {removing && (privateReady || !removing.some(item => item.private)) && <ConfirmDialog title={removing.length === 1 ? "清除本机缓存？" : `清除 ${removing.length} 个文件的本机缓存？`} confirmLabel="清除缓存"
      className={removing.some(item => item.private) ? "private-dialog" : ""}
      description={`${removing.length === 1 ? `“${removing[0].path.split("/").at(-1)}”` : "所选文件"}在这台设备上的副本会被删除，释放 ${formatBytes(removing.reduce((sum, item) => sum + item.bytes, 0))}。云端文件不受影响。`}
      onClose={() => setRemoving(null)} onConfirm={async () => {
        try { for (const item of removing) await clearCache("entry", item.key); toast.success("已清除本机缓存"); }
        catch (reason) { toast.error(api.errorMessage(reason, "清除失败，请稍后重试")); }
        finally { setRemoving(null); setSelected(new Set()); setRevision(value => value + 1); }
      }} />}
  </>;
}
