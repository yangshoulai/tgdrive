/**
 * 文件列表的数据：读取文件夹或平铺集合、合并后台刷新、续读下一页，以及合并上传与媒体更新的通知。
 * 选择、封面与滚动位置属于界面，通过 reset／loaded 回调在同一批更新里处理。
 */
import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "../api";
import { parentPath } from "../files";
import { toast } from "../ui";
import { appendPage, isDirectorySnapshot, pageEntries, sourceEntries, type Entry, type FileSource } from "./file-entries";
import { folderAffected, folderMemory, folderMemoryGeneration } from "./folder-memory";
import { localStore } from "./native";
import { NATIVE_UPLOADED_EVENT } from "./transfers";

export function useListing({ prefix, source, revision, ...callbacks }: {
  prefix: string; source?: FileSource;
  /** 手动刷新、重新联网等需要立即重读的操作。 */ revision: number;
  /** 手动刷新开始：参数每次不同，用来重新读取本机状态。 */ refreshing: (id: number) => void;
  /** 换了文件夹或集合：清掉上一个列表的选择与封面。 */ reset: () => void;
  /** 列表读完：参数是现有的全部路径。 */ loaded: (keys: Set<string>) => void;
}) {
  const [entries, setEntries] = useState<Entry[]>(() => source ? [] : folderMemory.get(prefix)?.entries ?? []);
  const [cursor, setCursor] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [error, setError] = useState("");
  const events = useRef(callbacks);
  events.current = callbacks;
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const refreshPending = useRef(false);
  const autoRefresh = useRef<{ timer?: number; last: number }>({ last: 0 });
  const listingGeneration = useRef(folderMemoryGeneration);
  const loadedCount = useRef(0);
  loadedCount.current = entries.length;

  const load = useCallback(async (keepSelection: boolean, background = false): Promise<void> => {
    if (background && request.current) { refreshPending.current = true; return; }
    refreshPending.current = false;
    window.clearTimeout(autoRefresh.current.timer);
    autoRefresh.current.timer = undefined;
    if (background) autoRefresh.current.last = Date.now();
    const id = ++generation.current;
    if (keepSelection && !background) events.current.refreshing(id);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    listingGeneration.current = folderMemoryGeneration;
    const preserve = keepSelection && loadedCount.current > 0;
    if (!background || !preserve || source) setLoading(true);
    setReading(0); setLoadingMore(false); setMoreFailed(false); setError("");
    // 本次运行里去过的文件夹：在首帧之前直接显示上次的列表（load 在 layout effect 里调用），服务器的结果到达后替换。
    const remembered = !keepSelection && !source ? folderMemory.get(prefix) : undefined;
    if (!keepSelection) {
      setEntries(remembered?.entries ?? []); setCursor(null);
      events.current.reset();
    }
    // 只允许完整的本机目录记录提前显示，避免先渲染半个目录再重排。
    let settled = false, localShown = false;
    if (!keepSelection && !source && !remembered && localStore) {
      void localStore.listing({ prefix, private: api.isPrivatePath(prefix) }).then(record => {
        if (settled || id !== generation.current || !isDirectorySnapshot(record)) return;
        localShown = true;
        setEntries(pageEntries(record));
      }).catch(() => undefined);
    }
    try {
      let next: Entry[], cursor: string | null = null;
      if (source) {
        // 最近、收藏是独立集合。刷新时读回用户已经浏览的深度。
        const target = preserve ? loadedCount.current : 0;
        const seen = new Set<string>(), keys = new Set<string>();
        next = [];
        do {
          const page = await source.load(cursor, controller.signal);
          if (id !== generation.current) return;
          appendPage(next, keys, sourceEntries(page.items));
          cursor = page.next;
          if (cursor && seen.has(cursor)) throw new Error("列表读取未能继续，请刷新后重试");
          if (cursor) seen.add(cursor);
        } while (cursor && next.length < target);
      } else {
        const directory = await api.readDirectory(prefix, false, "", controller.signal, count => {
          if (id === generation.current && !preserve && !remembered && !localShown) setReading(count);
        });
        if (id !== generation.current) return;
        next = pageEntries(directory);
      }
      settled = true;
      setEntries(next); setCursor(cursor);
      events.current.loaded(new Set(next.map(entry => entry.key)));
    } catch (reason) {
      settled = true;
      if (id === generation.current) {
        const message = api.errorMessage(reason, source ? "读取失败，请稍后重试" : "无法读取这个文件夹");
        const unavailable = reason instanceof api.ApiError && ([401, 403, 404, 410, 423].includes(reason.status) || reason.code === "locked");
        if (unavailable) {
          refreshPending.current = false;
          window.clearTimeout(autoRefresh.current.timer);
          autoRefresh.current.timer = undefined;
          folderMemory.delete(prefix); setEntries([]); setCursor(null); setError(message);
        } else if (preserve || remembered || localShown) {
          // 刷新失败保留原来完整的目录，不用这次读到的部分覆盖它。
          if (!source) setMoreFailed(true);
          toast.error(message);
        } else setError(message);
      }
    } finally {
      if (id === generation.current) {
        request.current = null;
        setLoading(false);
        if (refreshPending.current) scheduleRefresh();
      }
    }
  }, [prefix, source?.id]);

  // 通知合并，并限制连续批量传输时的刷新频率。先显示已经读完的目录，再补查期间的变更。
  const scheduleRefresh = useCallback(() => {
    const state = autoRefresh.current;
    if (state.timer !== undefined) return;
    state.timer = window.setTimeout(() => {
      state.timer = undefined;
      void load(true, true);
    }, Math.max(800, state.last + 3000 - Date.now()));
  }, [load]);

  useLayoutEffect(() => {
    void load(false);
    return () => {
      generation.current++;
      window.clearTimeout(autoRefresh.current.timer);
      autoRefresh.current = { last: 0 };
      refreshPending.current = false;
      request.current?.abort();
      request.current = null;
    };
  }, [load]);
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (revision === lastRevision.current) return;
    lastRevision.current = revision;
    void load(true);
  }, [revision, load]);
  useEffect(() => {
    const completed = (event: Event) => {
      if (!source && !folderAffected(event, prefix)) return;
      // 允许本次读完并显示，但不把变更前的快照写回回访记录。
      listingGeneration.current = -1;
      scheduleRefresh();
    };
    window.addEventListener("tessera:downloads-completed", completed);
    window.addEventListener("tessera:files-added", completed);
    return () => {
      window.removeEventListener("tessera:downloads-completed", completed);
      window.removeEventListener("tessera:files-added", completed);
    };
  }, [scheduleRefresh, prefix, source]);

  // 最近和收藏是平铺来源，继续按滚动深度取下一页，不涉及普通目录的全局排序。
  const loadMore = useCallback(async () => {
    if (!source || !cursor || loading || loadingMore || request.current) return;
    const id = generation.current;
    const controller = new AbortController();
    request.current = controller;
    setLoadingMore(true); setMoreFailed(false);
    try {
      const page = await source.load(cursor, controller.signal);
      if (id !== generation.current || controller.signal.aborted) return;
      if (page.next === cursor) throw new Error("列表读取未能继续，请刷新后重试");
      setEntries(current => {
        const merged = current.slice();
        appendPage(merged, new Set(current.map(entry => entry.key)), sourceEntries(page.items));
        return merged;
      });
      setCursor(page.next);
    } catch (reason) {
      if (id === generation.current) {
        setMoreFailed(true);
        toast.error(api.errorMessage(reason, "加载更多失败，请稍后重试"));
      }
    } finally {
      if (id === generation.current) {
        request.current = null;
        setLoadingMore(false);
        if (refreshPending.current) scheduleRefresh();
      }
    }
  }, [cursor, loading, loadingMore, prefix, source?.id, scheduleRefresh]);

  // 批量上传完成和媒体更新会连续修改同一目录。合并同一路径的通知，一批只排序一次。
  useEffect(() => {
    const pending = new Map<string, api.FileItem>();
    const additions = new Set<string>();
    let timer: number | undefined;
    const flush = () => {
      timer = undefined;
      const changes = new Map(pending), add = new Set(additions);
      pending.clear(); additions.clear();
      startTransition(() => setEntries(current => {
        if (!current.length && loading) return current;
        const extra = new Set(add);
        let changed = false;
        const next = current.map(entry => {
          const file = changes.get(entry.key);
          if (!file) return entry;
          extra.delete(entry.key); changed = true;
          return { kind: "file" as const, key: file.key, file };
        });
        for (const key of extra) next.push({ kind: "file", key, file: changes.get(key)! });
        return changed || extra.size ? next : current;
      }));
    };
    const queue = (file: api.FileItem, uploaded: boolean) => {
      if (!file?.key || typeof file.etag !== "string" || (source ? uploaded : parentPath(file.key) !== prefix)) return;
      pending.set(file.key, file);
      if (uploaded) additions.add(file.key);
      if (timer === undefined) timer = window.setTimeout(flush, 120);
    };
    const updated = (event: Event) => queue((event as CustomEvent<api.FileItem>).detail, false);
    const uploaded = (event: Event) => queue((event as CustomEvent<api.FileItem>).detail, true);
    const renamed = (event: Event) => {
      const { from, file } = (event as CustomEvent<{ from: string; file: api.FileItem }>).detail;
      pending.delete(from); additions.delete(from);
      setEntries(current => current.map(entry => entry.key === from ? { kind: "file", key: file.key, file } : entry));
    };
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    window.addEventListener(api.FILE_RENAMED_EVENT, renamed);
    window.addEventListener(NATIVE_UPLOADED_EVENT, uploaded);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(api.FILE_UPDATED_EVENT, updated); window.removeEventListener(api.FILE_RENAMED_EVENT, renamed);
      window.removeEventListener(NATIVE_UPLOADED_EVENT, uploaded);
    };
  }, [prefix, source, loading]);

  return { entries, setEntries, cursor, reading, loading, loadingMore, moreFailed, error, load, loadMore,
    /** 读取开始后目录没有被改动过，可以记作下次先显示的内容。 */
    current: () => listingGeneration.current === folderMemoryGeneration };
}
