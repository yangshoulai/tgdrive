import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import * as api from "../api";
import { isCacheStalled, automaticCacheTasks, stopAutomaticCacheTask, isCacheTaskGone, isFatalCacheError, loadNormalCacheQueue, saveNormalCacheQueue, loadPrivateCacheQueue, savePrivateCacheQueue, startCacheGroup, beginFileCache, cachedFiles, cachedItems, cacheFileId, cacheIndex, cacheRuntimeSettings, cacheSupported, cancelFileCache, listCacheGroup, cacheDirectoryInfo, regrantCacheDirectory, releaseCacheGroup, removeFileCache, stepFileCache, type CacheFile, type CachedFileState, type FileCacheState } from "../cache-client";
import { manualFileLimit } from "../cache-store";
import { getFileKind } from "../files";
import { Button, ConfirmDialog, Icon, KeyValue, Menu, Modal, formatBytes, toast, type MenuItem } from "../ui";
import { usePrivateAccess } from "./private-session";
import { cacheFolderFiles } from "./cache-folders";
import { rememberMediaCopy } from "../media-cache";


export type CacheReport = { state: "none" | "partial" | "auto" | "manual" | "caching"; percent?: number; blocked?: string };
/** retrying：暂时失败后正在等待第几次自动重试（已缓存的块保留，从缺失处继续）。 */
export type CacheJob = { id: string; file: CacheFile; origin?: "manual" | "auto"; note?: string; group?: string; status: "queued" | "active" | "paused" | "done" | "error" | "canceled"; bytes: number; size: number; error: string; waiting: boolean; retrying?: number; addedAt: number; completedAt?: number };
type FolderCacheJob = { id: string; prefixes: string[]; group?: string; status: "active" | "error"; files: number; error: string; toastId?: number };
type CacheReadError = "timeout" | "unavailable";
export type Queue = {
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
export const CacheContext = createContext<Queue | null>(null);
type CacheStore = { current: Queue | null; listeners: Set<() => void>; subscribe: (listener: () => void) => () => void };
const CacheStoreContext = createContext<CacheStore | null>(null);
const noSubscription = () => () => undefined;
export const nameOf = (file: CacheFile) => file.key.split("/").at(-1) || file.key;
export const isRunning = (job: CacheJob) => job.status === "queued" || job.status === "active";
export const percentOf = (bytes: number, size: number, complete = false) => complete ? 100 : size ? Math.min(99, Math.floor(bytes / size * 100)) : 0;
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
export const CACHE_INDEX_INTERVAL = 2500;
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
