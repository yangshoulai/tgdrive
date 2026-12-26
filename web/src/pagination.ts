import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, errorMessage } from "./api";
import type { ListPage } from "./api";

/**
 * 目录单次读取（不传 merge），搜索等分页来源按游标合并。切换位置时取消旧请求。
 * 本地排序的目录收齐后再显示，避免后续条目插到前面。其他列表慢加载时仍可分批展示。refresh 保留原列表与滚动位置，
 * 读完后整体替换，并会中断仍在进行的读取，保证修改后看到的是最新结果。maxPages 用于搜索等需要上限的场景；
 * reconcile 在刷新替换时复用未变化的条目对象，避免整表重绘；refresh(true) 为后台刷新，不显示刷新中状态。
 */
/** 目录超过这么久仍未读完时，先显示已读到的部分（毫秒）。 */
const PARTIAL_DELAY = 1200;
/** 部分结果两次提交之间的最短间隔（毫秒）。 */
const PARTIAL_INTERVAL = 3000;

export type DirectorySnapshot<T> = { read: () => T | undefined; save: (page: T) => void; clear: () => void; generation: () => number };

/** 自然排序可能把 2.jpg 和 02.jpg 视为相等，此时按完整路径确定次序，不依赖分页到达顺序。 */
export const comparePath = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

export function useDirectory<T extends { next_cursor: string | number | null }>(
  fetchPage: (cursor: string | null, signal: AbortSignal, progress?: (count: number) => void) => Promise<T>,
  merge: ((previous: T, next: T) => T) | null = null,
  { maxPages = Infinity, reconcile, snapshot, countBeforeSort }: {
    maxPages?: number; reconcile?: (previous: T, next: T) => T; snapshot?: DirectorySnapshot<T>;
    /** 需要在本地对全部结果排序时，读取期间只展示进度。 */
    countBeforeSort?: (page: T) => number;
  } = {},
) {
  const [page, setPage] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reading, setReading] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const [partialError, setPartialError] = useState("");
  const request = useRef<AbortController | null>(null);
  const shown = useRef(false);
  const refreshPending = useRef(false);
  const load = useCallback(async (keep = false, quiet = false, restore = false): Promise<string | null> => {
    // 后台通知只需在当前目录完整到达后再核对一次。手动刷新仍可立即替换旧请求。
    if (quiet && request.current) { refreshPending.current = true; return null; }
    refreshPending.current = false;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const remembered = restore ? snapshot?.read() : undefined;
    const snapshotGeneration = snapshot?.generation();
    const cold = !keep && !remembered;
    setReading(0);
    // 刷新（keep）保留现有列表；后台刷新（quiet）连「刷新中」状态也不显示。只有重新加载才清空列表、显示骨架屏。
    if (keep) { if (!quiet) setRefreshing(true); }
    else { shown.current = Boolean(remembered); setPage(remembered ?? null); setLoading(!remembered); setLoadingMore(false); setRefreshing(false); setTruncated(false); setError(""); setPartialError(""); }
    let result: T | null = null;
    try {
      let cursor: string | null = null, pages = 0;
      const seen = new Set<string>();
      const started = Date.now();
      let shownAt = 0;
      do {
        const next = await fetchPage(cursor, controller.signal, cold ? count => {
          if (!controller.signal.aborted) setReading(count);
        } : undefined);
        if (controller.signal.aborted) return null;
        result = !merge || result === null ? next : merge(result, next);
        if (!merge) break;
        pages += 1;
        cursor = next.next_cursor === null ? null : String(next.next_cursor);
        if (cursor !== null && seen.has(cursor)) throw new Error("目录读取未能继续，请刷新后重试");
        if (cursor !== null) seen.add(cursor);
        if (cursor !== null && pages >= maxPages) break;
        const now = Date.now();
        if (cold && cursor !== null && countBeforeSort) {
          setReading(countBeforeSort(result));
        } else if (cold && cursor !== null && now - started >= PARTIAL_DELAY && now - shownAt >= PARTIAL_INTERVAL) {
          shownAt = now;
          shown.current = true; setPage(result); setLoading(false); setLoadingMore(true);
        }
      } while (cursor !== null);
      shown.current = true;
      const final = result;
      if (final && cursor === null && snapshot?.generation() === snapshotGeneration) snapshot?.save(final);
      setPage(current => (keep || remembered) && current && final && reconcile ? reconcile(current, final) : final);
      setTruncated(cursor !== null); setError(""); setPartialError("");
      return null;
    } catch (reason) {
      if (controller.signal.aborted) return null;
      const message = errorMessage(reason, "目录加载失败，请重试");
      if ((!merge || snapshot || countBeforeSort) && reason instanceof ApiError && ([401, 403, 404, 410, 423].includes(reason.status) || reason.code === "locked")) {
        refreshPending.current = false;
        snapshot?.clear(); shown.current = false; setPage(null); setError(message); setPartialError("");
      } else if (cold && countBeforeSort && result) {
        // 翻页失败才展示已读取的部分，明确提示重试，不写入完整目录记录。
        shown.current = true; setPage(result); setPartialError(`目录未读完。${message}`);
      } else if (shown.current) {
        if (!quiet) setPartialError(message);
      } else setError(message);
      return message;
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false); setLoadingMore(false); setRefreshing(false);
        if (refreshPending.current) void load(true, true);
      }
    }
  }, [fetchPage, merge, maxPages, reconcile, snapshot, countBeforeSort]);
  const reload = useCallback(() => load(), [load]);
  const refresh = useCallback((quiet = false) => load(true, quiet), [load]);
  useLayoutEffect(() => {
    void load(false, false, true);
    return () => { refreshPending.current = false; request.current?.abort(); request.current = null; };
  }, [load]);
  return { page, setPage, loading, loadingMore, reading, refreshing, truncated, error, partialError, reload, refresh };
}

/**
 * 长列表分批挂载：数据已全部读入，界面先渲染 step 项，底部哨兵接近视口时再追加，避免一次创建数千行卡住主线程。
 * 排序、全选和快捷键仍作用于完整数据；reveal(index) 让键盘焦点或助手选中的远处项目先被渲染出来。
 */
export function useRenderLimit<T>(items: T[], reset: unknown, step = 400) {
  const [limit, setLimit] = useState(step);
  useEffect(() => { setLimit(step); }, [reset, step]);
  const sentinel = useRef<HTMLDivElement | null>(null);
  const more = items.length > limit;
  useEffect(() => {
    const node = sentinel.current;
    if (!more || !node) return;
    // limit 变化时重建观察器：哨兵仍在视口附近时会立即再触发一次，快速滚动也能接上。
    const observer = new IntersectionObserver(records => {
      if (records.some(record => record.isIntersecting)) setLimit(value => value + step);
    }, { rootMargin: "1600px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [more, limit, step]);
  const reveal = useCallback((index: number) => setLimit(value => index < value ? value : index + step), [step]);
  return { visible: more ? items.slice(0, limit) : items, more, sentinel, reveal };
}

export const mergeFilePages = (a: ListPage, b: ListPage): ListPage => ({
  ...b, objects: [...a.objects, ...b.objects], common_prefixes: [...new Set([...a.common_prefixes, ...b.common_prefixes])],
  public_folders: { ...a.public_folders, ...b.public_folders }, folder_sizes: { ...a.folder_sizes, ...b.folder_sizes }, folder_modified: { ...a.folder_modified, ...b.folder_modified },
  folder_previews: { ...a.folder_previews, ...b.folder_previews },
});
/** 刷新后复用内容未变的文件对象：行、缩略图与补生成队列不会因为对象换新而重新渲染或重启。 */
export const reconcileFilePage = (previous: ListPage, next: ListPage, keepPreviews = false): ListPage => {
  // 这次读取没有包含文件夹封面（undefined）时，网格继续显示已有的，只去掉不存在的文件夹。
  if (keepPreviews && !next.folder_previews && previous.folder_previews) {
    const present = new Set(next.common_prefixes);
    next = { ...next, folder_previews: Object.fromEntries(Object.entries(previous.folder_previews).filter(([key]) => present.has(key))) };
  }
  const known = new Map(previous.objects.map(item => [item.key, item]));
  const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);
  const objects = next.objects.map(item => { const old = known.get(item.key); return old && same(old, item) ? old : item; });
  const changed = objects.length !== previous.objects.length || objects.some((item, index) => item !== previous.objects[index]);
  if (!changed && same({ ...previous, objects: [] }, { ...next, objects: [] })) return previous;
  return {
    ...next, objects: changed ? objects : previous.objects,
    common_prefixes: same(previous.common_prefixes, next.common_prefixes) ? previous.common_prefixes : next.common_prefixes,
    public_folders: same(previous.public_folders ?? {}, next.public_folders ?? {}) ? previous.public_folders : next.public_folders,
    folder_sizes: same(previous.folder_sizes ?? {}, next.folder_sizes ?? {}) ? previous.folder_sizes : next.folder_sizes,
    folder_previews: same(previous.folder_previews ?? {}, next.folder_previews ?? {}) ? previous.folder_previews : next.folder_previews,
  };
};
export const mergeObjectPages = <T extends { objects: unknown[]; folder_sizes?: Record<string, number>; folder_modified?: Record<string, number | null>; folder_previews?: Record<string, unknown[]> }>(a: T, b: T): T => ({
  ...b, objects: [...a.objects, ...b.objects],
  folder_sizes: { ...a.folder_sizes, ...b.folder_sizes }, folder_modified: { ...a.folder_modified, ...b.folder_modified }, folder_previews: { ...a.folder_previews, ...b.folder_previews },
});
export const mergeTrashPages = <T extends { items: unknown[] }>(a: T, b: T): T => ({ ...b, items: [...a.items, ...b.items] });
export const mergeFolderPages = <T extends { folders: string[] }>(a: T, b: T): T => ({ ...b, folders: [...new Set([...a.folders, ...b.folders])] });

export const FILE_PAGE_SIZES = [50, 100, 200];
const FILE_PAGE_SIZE_KEY = "tessera-file-page-size";
/** 每页数量偏好按列表分别保存在本机；sizes 第一项之外的值无效时退回 fallback。 */
export function readPageSize(key: string, sizes: number[], fallback: number) {
  try {
    const saved = Number(localStorage.getItem(key));
    return sizes.includes(saved) ? saved : fallback;
  } catch { return fallback; }
}
export function usePageSize(key = FILE_PAGE_SIZE_KEY, sizes = FILE_PAGE_SIZES, fallback = 100) {
  const [pageSize, setPageSize] = useState(() => readPageSize(key, sizes, fallback));
  const changePageSize = useCallback((size: number) => {
    if (!sizes.includes(size)) return;
    setPageSize(size);
    try { localStorage.setItem(key, String(size)); } catch { /* 存储不可用时仍可切换。 */ }
  }, [key, sizes]);
  return { pageSize, changePageSize, sizes };
}

/** 只保留当前页与游标历史；旧请求不能覆盖切换目录或筛选后的结果。 */
export function useCursorPage<T extends { next_cursor: string | number | null }>(
  fetchPage: (cursor: string | null) => Promise<T>, initialPage?: () => T | null,
) {
  const [page, setPage] = useState<T | null>(initialPage ?? null);
  const restored = useRef(Boolean(page));
  const hasSnapshot = Boolean(initialPage);
  const [history, setHistory] = useState<(string | null)[]>([null]);
  const [loading, setLoading] = useState(!page);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const requestId = useRef(0);
  const pending = useRef<"page" | "refresh" | null>(null);
  const historyRef = useRef(history);
  historyRef.current = history;
  const load = useCallback(async (cursors: (string | null)[], reset = false) => {
    if (pending.current === "page" && !reset) return;
    const id = ++requestId.current;
    pending.current = "page";
    setLoading(true); setRefreshing(false); setError("");
    if (reset) { setPage(null); setHistory([null]); }
    try {
      const result = await fetchPage(cursors[cursors.length - 1]);
      if (id === requestId.current) { setPage(result); setHistory(cursors); }
    } catch (reason) {
      if (id === requestId.current) setError(errorMessage(reason, "加载失败，请稍后重试"));
    } finally {
      if (id === requestId.current) { pending.current = null; setLoading(false); }
    }
  }, [fetchPage]);
  const reload = useCallback(() => load([null], true), [load]);
  /** 原地刷新当前页：保留页码和已显示的列表，不显示骨架屏；失败时保留原列表并返回错误信息。 */
  const refresh = useCallback(async (): Promise<string | null> => {
    if (pending.current) return null;
    const id = ++requestId.current;
    const cursors = historyRef.current;
    pending.current = "refresh";
    setRefreshing(true);
    try {
      const result = await fetchPage(cursors[cursors.length - 1]);
      if (id === requestId.current) { setPage(result); setError(""); }
      return null;
    } catch (reason) {
      const message = errorMessage(reason, "刷新失败，请稍后重试");
      if (hasSnapshot && id === requestId.current && reason instanceof ApiError && ([401, 403, 423].includes(reason.status) || reason.code === "locked")) {
        setPage(null); setError(message);
      }
      return message;
    } finally {
      if (id === requestId.current) { pending.current = null; setRefreshing(false); }
    }
  }, [fetchPage, hasSnapshot]);
  useEffect(() => {
    // 只在首次挂载时复用首页。筛选、排序和显式重载仍重置游标。
    if (restored.current) { restored.current = false; void refresh(); }
    else void reload();
    return () => { requestId.current++; pending.current = null; };
  }, [reload, refresh]);
  return {
    page, setPage, loading, error, reload, refresh, refreshing,
    number: history.length,
    hasPrevious: history.length > 1,
    hasNext: page?.next_cursor != null,
    previous: () => { if (history.length > 1) void load(history.slice(0, -1)); },
    next: () => { if (page?.next_cursor != null) void load([...history, String(page.next_cursor)]); },
  };
}
