/**
 * 页面一侧的浏览器本地缓存（docs/client-cache-design.md）：注册 /sw.js、把私密授权与登录状态告诉 Service Worker，
 * 并给「本机缓存」设置页提供统计、设置与清理。页面本身不持有缓存密钥。
 */
import * as api from "./api";
import { type AutomaticCacheTask, type CacheDirectory, type DeviceSettings, type DirectoryPermission, type FileCacheState, type Kind, directoryPermission, forgetDirectory, getMeta, PRIVATE_CACHE_KEY_BATCH, readDirectory, readSettings, saveManualFileLimit, setMeta, STORAGE_STALL, within } from "./cache-store";
export type CacheFile = Pick<api.FileItem, "key" | "etag" | "size" | "content_type">;
export type { AutomaticCacheTask, FileCacheState } from "./cache-store";
export const cacheFileId = (file: CacheFile) => `${api.isPrivatePath(file.key) ? "p" : "n"}:${file.etag}`;
const fileUrl = (file: CacheFile) => api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size);
const changed = () => window.dispatchEvent(new Event("tessera:cache-changed"));
const settingsChanged = () => window.dispatchEvent(new Event("tessera:cache-settings-changed"));

export type CacheStats = {
  namespace: string | null; settings: DeviceSettings;
  /** manual／auto：这一层里手动缓存与自动缓存各占的字节和条数（自动缓存含封面）。 */
  normal: { bytes: number; count: number; kinds: Partial<Record<Kind, number>>; manual: Usage; auto: Usage }; private: { bytes: number; count: number; manual: Usage; auto: Usage }; others: { bytes: number; count: number };
  /** 数据块所在位置（含其他账号留下的）：browser 为浏览器存储（IndexedDB），directory 为本地缓存文件夹。 */
  stores: { browser: Usage; directory: Usage };
};
type Usage = { bytes: number; count: number };
export type CachedItem = { key: string; path: string; etag: string; type: string; kind: Kind; bytes: number; size: number; accessed: number; manual: boolean; complete: boolean; private: boolean };
export type CachedItemFilter = { private?: boolean; all?: boolean; prefix?: string; query?: string; kind?: Kind | ""; status?: "" | "complete" | "partial"; origin?: "" | "manual" | "auto"; sort?: "recent" | "size" | "name"; offset?: number; limit?: number };

/** Worker 判定重试也无法解决的失败（空间不足、文件已变化、设置不允许等）；其余失败可以自动重试续传。 */
export const isFatalCacheError = (reason: unknown) => reason instanceof Error && (reason as Error & { fatal?: boolean }).fatal === true;
/** 服务端已没有这个私密缓存任务（如服务重启）：重新登记任务组即可继续。 */
export const isCacheTaskGone = (reason: unknown) => reason instanceof Error && (reason as Error & { gone?: boolean }).gone === true;

/** Worker 在期限内没有回复：多半是浏览器存储暂时卡住（如 Chrome 已下载更新、等待重启），不是缓存被关闭。 */
export const isCacheStalled = (reason: unknown) => reason instanceof Error && (reason as Error & { stalled?: boolean }).stalled === true;
export const CACHE_STALLED_MESSAGE = "本机缓存暂时无法读取：浏览器存储没有响应，已缓存的文件暂时改从服务器读取。稍后会自动重试；一直如此时请完全退出并重新打开浏览器（Chrome 提示「重新启动即可完成更新」时先重新启动）。";

export const cacheSupported = () => typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator
  && typeof indexedDB !== "undefined" && Boolean(globalThis.crypto?.subtle);

let registration: Promise<ServiceWorkerRegistration | null> | null = null;
let listening = false;

/** 登录后调用：注册 Service Worker 并开始转发私密授权变化。重复调用无副作用。 */
export function startLocalCache() {
  if (!cacheSupported()) return;
  registration ??= navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => null);
  if (listening) return;
  listening = true;
  navigator.serviceWorker.addEventListener("message", event => {
    // Service Worker 重启后没有私密授权时会来问；只回答同一页面当前持有的授权。
    if (event.data?.type === "tessera-cache:context?") event.ports[0]?.postMessage({ access: api.getPrivateAccess(), expires: api.getPrivateAccessExpires() });
    if (event.data?.type === "tessera-cache:changed") changed();
    if (event.data?.type === "tessera-cache:settings-changed") settingsChanged();
    if (event.data?.type === "tessera-cache:tasks-changed") window.dispatchEvent(new Event("tessera:cache-tasks-changed"));
  });
  window.addEventListener("tessera:private-access", event => notify("tessera-cache:access", { access: (event as CustomEvent<string>).detail, expires: api.getPrivateAccessExpires() }));
  window.addEventListener("tessera:logout", () => notify("tessera-cache:logout"));
  window.addEventListener("tessera:files-mutated", () => notify("tessera-cache:nudge"));
  notify("tessera-cache:access", { access: api.getPrivateAccess(), expires: api.getPrivateAccessExpires() });
  // 缓存默认开启时用户可能从没切换过开关，saveSettings 里的申请不会执行：启动时对已开启的设备申请一次持久存储。
  void loadSettings().then(settings => { if (settings.enabled) void requestPersistentStorage(); }).catch(() => undefined);
}

async function worker(timeout = 3000): Promise<ServiceWorker | null> {
  if (!cacheSupported()) return null;
  if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
  const ready = await Promise.race([registration ?? navigator.serviceWorker.getRegistration(), new Promise<null>(resolve => setTimeout(() => resolve(null), timeout))]);
  return ready?.active ?? ready?.waiting ?? ready?.installing ?? null;
}

function notify(type: string, extra: Record<string, unknown> = {}) {
  void worker().then(target => target?.postMessage({ type, ...extra })).catch(() => undefined);
}

async function ask<T>(type: string, extra: Record<string, unknown> = {}, timeout = 8000, progress?: (value: FileCacheState) => void, signal?: AbortSignal): Promise<T> {
  const target = await worker();
  if (!target) throw new Error("本机缓存尚未启动，请刷新页面后重试");
  return new Promise<T>((resolve, reject) => {
    const channel = new MessageChannel();
    const finish = (error?: Error, value?: T) => {
      clearTimeout(timer); channel.port1.close(); signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value as T);
    };
    const abort = () => finish(new DOMException("缓存已取消", "AbortError"));
    const expired = () => finish(Object.assign(new Error("本机缓存没有响应，请重试以继续缓存"), { stalled: true }));
    let timer = setTimeout(expired, timeout);
    channel.port1.onmessage = event => {
      if (event.data?.progress) { clearTimeout(timer); timer = setTimeout(expired, timeout); progress?.(event.data.progress); return; }
      if (event.data?.ok) finish(undefined, event.data.value as T);
      else finish(Object.assign(new Error(event.data?.error || "本机缓存操作失败"), { fatal: event.data?.fatal === true, gone: event.data?.gone === true }));
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    target.postMessage({ type, ...extra }, [channel.port2]);
  });
}

/**
 * 预览预读：预览音视频期间让 Worker 从播放位置往后多段并行补齐自动缓存（规则同自动缓存：关闭自动缓存视频时不预读，
 * 单个文件最多占这一层容量的一半）。seek 在拖动进度后更新位置，stop 在关闭预览时调用；页面每 30 秒续期，
 * 页面意外关闭时 Worker 在 60 秒内自行停止。
 */
export function startPreviewPrefetch(file: CacheFile) {
  if (!cacheSupported()) return { seek: (_: number) => undefined, stop: () => undefined };
  const id = `preview-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`, url = fileUrl(file);
  let from = 0;
  const send = () => notify("tessera-cache:prefetch", { id, url, from });
  send();
  const timer = window.setInterval(send, 30_000);
  return {
    seek: (byte: number) => { from = Math.max(0, Math.floor(byte)); send(); },
    stop: () => { window.clearInterval(timer); notify("tessera-cache:prefetch-stop", { id }); },
  };
}

/** 只读统计（不解密条目），侧栏与设置页都可以频繁调用。 */
export const cacheStats = () => ask<CacheStats>("tessera-cache:stats").catch((reason: unknown) => {
  throw isCacheStalled(reason) ? Object.assign(new Error(CACHE_STALLED_MESSAGE), { stalled: true }) : reason;
});
/** 应用外壳只关心设置和 Worker 是否可用，不需要遍历磁盘中的条目统计。 */
export const cacheRuntimeSettings = () => ask<DeviceSettings>("tessera-cache:read-settings", {}, 5000).catch(reason => {
  // 部署升级期间页面可能暂时由旧 Worker 控制。
  if (isCacheStalled(reason)) return cacheStats().then(value => value.settings);
  throw reason;
});
/** 已缓存文件的分页列表；搜索、筛选与排序在 Worker 内完成，每页最多 200 项。 */
export const cachedItems = (filter: CachedItemFilter) => ask<{ total: number; bytes: number; manual: number; complete: number; items: CachedItem[] }>("tessera-cache:items", { filter }, 30000);
export async function removeCachedItems(filter: CachedItemFilter) {
  const removed = await ask<number>("tessera-cache:remove-items", { filter }, 60000);
  changed();
  return removed;
}
/** 手动检查本机缓存：列出云端已删除、覆盖或移走（不再引用这个版本）的文件仍占用的缓存，以及解不开的条目；只检查不删除。 */
export type StaleCacheItem = { key: string; path: string; bytes: number; private: boolean; manual: boolean; kind: Kind | "broken" };
export type CacheCheck = { checked: number; stale: StaleCacheItem[]; staleCount: number; staleBytes: number; privateChecked: boolean; privateSkipped: number };
export const checkCache = () => ask<CacheCheck>("tessera-cache:check", {}, 120000);
/** 清理检查找到的条目（all 为上次检查的全部结果）；同时删除本地缓存文件夹里没有记录的残留文件。 */
export async function cleanStaleCache(keys: string[] | "all") {
  const result = await ask<{ removed: number; bytes: number; orphans: number }>("tessera-cache:clean-stale", { keys }, 120000);
  changed();
  return result;
}
export const clearCache = async (scope: "normal" | "private" | "others" | "all" | "entry" | "auto" | "browser", key?: string) => { await ask<void>("tessera-cache:clear", { scope, key }, 30000); changed(); };
export const loadSettings = () => readSettings(navigator.userAgent);

export async function saveSettings(next: DeviceSettings) {
  await setMeta("settings", next);
  await ask("tessera-cache:settings");
  settingsChanged();
  changed();
  // 开启时申请持久化存储，减少浏览器在空间紧张时自动清除缓存；拒绝也不影响使用。
  if (next.enabled) void requestPersistentStorage();
}

export async function saveCacheConcurrency(value: number) {
  await saveManualFileLimit(value);
  // 老 Worker 没有此消息，仍能在更新后从 IndexedDB 读到已保存的值。
  await ask("tessera-cache:concurrency", {}, 1500).catch(() => undefined);
  settingsChanged();
}

/** 让所有设备上的缓存都无法再解开（服务端纪元加一），并清除这台设备上的数据。 */
export async function resetAllDevices() {
  await api.resetClientCache();
  await ask("tessera-cache:reset", {}, 30000).catch(() => undefined);
  changed();
}

export async function cachedFiles(files: CacheFile[]) {
  const result: (FileCacheState & { busy: boolean })[] = [];
  for (let index = 0; index < files.length; index += 200)
    result.push(...await ask<(FileCacheState & { busy: boolean })[]>("tessera-cache:files", { urls: files.slice(index, index + 200).map(fileUrl) }, 30000));
  return result;
}

/** 私密预览的版本密钥由 Worker 分批准备，页面只接收完成状态。 */
export async function preparePrivateImageKeys(etags: string[], signal: AbortSignal) {
  const access = api.getPrivateAccess();
  if (!access) return;
  for (let start = 0; start < etags.length; start += PRIVATE_CACHE_KEY_BATCH) {
    if (signal.aborted || api.getPrivateAccess() !== access || Date.now() >= api.getPrivateAccessExpires()) return;
    const batch = etags.slice(start, start + PRIVATE_CACHE_KEY_BATCH);
    if (!await ask<boolean>("tessera-cache:prepare-private-keys", { access, etags: batch }, 8000, undefined, signal)) return;
  }
}

export type CachedFileState = FileCacheState & { manual: boolean };
/** 已缓存文件的索引（键与 cacheFileId 相同，不含缩略图），文件列表据此区分自动缓存与手动缓存。私密层只在私密空间已解锁时包含。 */
export const cacheIndex = (withPrivate: boolean, fresh = false) =>
  ask<(CachedFileState & { id: string })[]>("tessera-cache:index", { private: withPrivate, fresh }, 30000);
/** 自动缓存的实时任务；私密记录仅在解锁后返回。 */
export const automaticCacheTasks = (withPrivate: boolean) =>
  ask<AutomaticCacheTask[]>("tessera-cache:automatic-tasks", { private: withPrivate });
export const stopAutomaticCacheTask = (id: string, remove = false) => ask<void>("tessera-cache:automatic-stop", { id, remove });
/** 直接建立用户选定的私密缓存任务，沿用登录会话，缓存密钥只留在 Worker。 */
export const startCacheGroup = (id: string, paths: string[]) => ask<void>("tessera-cache:queue-group", { id, paths, csrf: api.getCsrf(), access: api.getPrivateAccess() }, 30000);
export const listCacheGroup = (id: string, prefix: string, cursor: string | null, signal: AbortSignal) =>
  ask<api.ListPage>("tessera-cache:list-group", { id, prefix, cursor }, 30000, undefined, signal);
export function releaseCacheGroup(id: string) { notify("tessera-cache:release-group", { id }); }

/** 普通文件队列由当前账号单独保存。null 是已清空的标记，不能用 localStorage 的旧快照兜底。 */
const normalQueueKey = (owner: string) => `normal-queue/${owner}`;
const legacyNormalQueueKey = (owner: string) => `tessera:cache-jobs:${owner}`;
const queueStalled = () => { throw Object.assign(new Error(CACHE_STALLED_MESSAGE), { stalled: true }); };

export async function loadNormalCacheQueue(owner: string): Promise<string | null> {
  const saved = await within(getMeta<string | null>(normalQueueKey(owner)), STORAGE_STALL, queueStalled);
  return saved === undefined ? window.localStorage.getItem(legacyNormalQueueKey(owner)) : saved;
}

export async function saveNormalCacheQueue(owner: string, text: string): Promise<void> {
  await within(setMeta(normalQueueKey(owner), text || null), STORAGE_STALL, queueStalled);
  // 新快照提交成功后再清除旧快照，迁移中断时保留下一次恢复所需的数据。
  try { window.localStorage.removeItem(legacyNormalQueueKey(owner)); } catch { /* 新存储已生效。 */ }
}

/** 私密缓存任务记录：由 Worker 用私密层密钥加密保存，只有解锁后才能读写；空字符串表示删除。 */
export const savePrivateCacheQueue = (text: string) => ask<boolean>("tessera-cache:private-queue-save", { text, access: api.getPrivateAccess() }, 15000);
export const loadPrivateCacheQueue = () => ask<string | null>("tessera-cache:private-queue-load", { access: api.getPrivateAccess() }, 15000);
export const beginFileCache = (file: CacheFile, id: string, signal: AbortSignal, group?: string) => ask<({ busy: true } | ({ busy: false } & FileCacheState))>("tessera-cache:start", { url: fileUrl(file), id, group }, 30000, undefined, signal);
export const stepFileCache = (id: string, signal: AbortSignal, progress: (state: FileCacheState) => void) => ask<FileCacheState>("tessera-cache:step", { id }, 120000, progress, signal);
/** 缓存诊断：Worker 中这个任务每个正在下载的分段停在哪一步（见 cache-worker.ts 的 SegmentDiagnosis）。 */
export type CacheSegmentDiagnosis = { first: number; last: number; size: number; phase: "queued" | "waiting" | "busy" | "receiving" | "encrypting" | "writing";
  status?: number; received: number; stored: number; started: number; requested?: number; firstByte?: number; lastData?: number; lastStored?: number; busyCount: number;
  cell: [number, number]; cellSize: number; cached: number };
export type CacheDiagnosis = { now: number; active: number; limit: number; mine: number; share: number; files: number; running: boolean; lastError: string; segments: CacheSegmentDiagnosis[] };
export const diagnoseFileCache = (id: string) => ask<CacheDiagnosis | null>("tessera-cache:diagnose", { id }, 5000);
export function cancelFileCache(id?: string) {
  // pagehide 中也能同步发出，不等待异步查找 Worker。
  navigator.serviceWorker?.controller?.postMessage({ type: "tessera-cache:cancel", id });
}
/** 手动缓存的音视频附带的媒体元数据副本（media-cache.ts 生成的 JSON 文本，Worker 加密保存）。
 *  manual 表示这个文件是否手动缓存：只有手动缓存的文件才保存副本。 */
export const readMediaCopy = (file: CacheFile) => ask<{ manual: boolean; text: string | null }>("tessera-cache:media-read", { url: fileUrl(file) }, 2000);
/** 返回是否已保存（文件已不是手动缓存时不保存）。 */
export const writeMediaCopy = (file: CacheFile, text: string) => ask<boolean>("tessera-cache:media-write", { url: fileUrl(file), text }, 15000);
export async function removeFileCache(file: CacheFile) { await ask("tessera-cache:remove-file", { url: fileUrl(file) }, 30000); changed(); }

export async function storageEstimate(): Promise<{ usage: number; quota: number; persisted: boolean } | null> {
  try {
    // 浏览器存储卡住时 estimate 可能一直不返回：超时按未知处理，不能拖住设置页与本机缓存页。
    const estimate = await within(navigator.storage?.estimate?.() ?? Promise.resolve(undefined), STORAGE_STALL, () => undefined);
    if (!estimate) return null;
    return { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0, persisted: Boolean(await within(navigator.storage.persisted?.() ?? Promise.resolve(false), STORAGE_STALL, () => false)) };
  } catch { return null; }
}

/** 申请持久存储：浏览器存储紧张时不整库清除本机缓存。Chrome 按站点使用情况自动批准，Firefox 会询问用户；
 *  已持久或不支持时直接返回当前状态。 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return Boolean(await navigator.storage?.persist?.());
  } catch { return false; }
}

export const isStandalone = () => window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

/* ---------- 本地缓存目录（桌面 Chrome／Edge 的 File System Access API） ---------- */

type PickerWindow = Window & { showDirectoryPicker?: (options?: { id?: string; mode?: "read" | "readwrite"; startIn?: string }) => Promise<FileSystemDirectoryHandle> };
type GrantableHandle = FileSystemDirectoryHandle & { requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState> };
export type CacheDirectoryInfo = { name: string; since: number; permission: DirectoryPermission };

/** 能否把缓存放到本地文件夹：只看浏览器是否提供目录选择（桌面 Chrome、Edge 等 Chromium 浏览器），不按名称判断。 */
export const directoryAvailable = () => cacheSupported() && typeof (window as PickerWindow).showDirectoryPicker === "function";

/** 当前浏览器的简短名称，只用于提示文案。 */
export function browserName() {
  const agent = navigator.userAgent;
  const mobile = /Android|iPhone|iPad|iPod|Mobile/.test(agent);
  const name = /Edg\//.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" : /OPR\//.test(agent) ? "Opera"
    : /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : "当前浏览器";
  return { name, mobile };
}

export async function cacheDirectoryInfo(): Promise<CacheDirectoryInfo | null> {
  const directory = await readDirectory();
  return directory ? { name: directory.name, since: directory.since, permission: await directoryPermission(directory) } : null;
}

/** 让用户选择文件夹（必须在点击事件中调用）。更换为另一个文件夹时先停用旧目录并删除其中的缓存。 */
export async function chooseCacheDirectory(): Promise<CacheDirectoryInfo | null> {
  const picker = (window as PickerWindow).showDirectoryPicker;
  if (!picker) throw new Error("这个浏览器不支持选择本地文件夹");
  let handle: FileSystemDirectoryHandle;
  try { handle = await picker.call(window, { id: "tessera-cache", mode: "readwrite", startIn: "documents" }); }
  catch (error) { if (error instanceof DOMException && error.name === "AbortError") return null; throw error; }
  if (await (handle as GrantableHandle).requestPermission?.({ mode: "readwrite" }) === "denied") throw new Error("没有获得这个文件夹的读写权限");
  const previous = await readDirectory();
  if (previous && !(await previous.handle.isSameEntry(handle).catch(() => false))) await ask("tessera-cache:directory-off", {}, 120000);
  const directory: CacheDirectory = { handle, name: handle.name, since: previous && await previous.handle.isSameEntry(handle).catch(() => false) ? previous.since : Date.now() };
  await setMeta("directory", directory);
  forgetDirectory();
  await ask("tessera-cache:directory", {}, 120000).catch(() => undefined);
  void navigator.storage?.persist?.().catch(() => false);
  changed();
  return { name: directory.name, since: directory.since, permission: "granted" };
}

/** 重新授权（必须在点击事件中调用）。Chrome 122 起可选「每次访问都允许」，之后不再需要重复授权。 */
export async function regrantCacheDirectory(): Promise<DirectoryPermission> {
  const directory = await readDirectory();
  if (!directory) return "denied";
  const result = (await (directory.handle as GrantableHandle).requestPermission?.({ mode: "readwrite" }) ?? "denied") as DirectoryPermission;
  forgetDirectory();
  if (result === "granted") await ask("tessera-cache:directory", {}, 120000).catch(() => undefined);
  changed();
  return result;
}

/** 改回浏览器存储：删除保存在目录中的缓存（目录仍有授权时一并删除文件夹里的 tessera-cache 子文件夹）。 */
export async function stopCacheDirectory() {
  const removed = await ask<number>("tessera-cache:directory-off", {}, 120000);
  forgetDirectory();
  changed();
  return removed;
}

/** 缓存容量的参照配额：数据块写在已授权的本地文件夹时不受浏览器配额限制（返回 null）。 */
export async function cacheQuota(): Promise<number | null> {
  const directory = await cacheDirectoryInfo().catch(() => null);
  if (directory?.permission === "granted") return null;
  return (await storageEstimate())?.quota || null;
}
