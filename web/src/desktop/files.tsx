/**
 * 桌面端文件浏览（docs/desktop-client-design.md §5.3–5.4，desktop/DESIGN.md「列表」「网格」）。
 * 单击定位、双击打开、勾选多选、方向键移动、空格快速查看、回车重命名、⌘⌫ 移到回收站、
 * 右键打开文件操作菜单。数据接口与网页端相同；重命名、移动沿用网页端的弹窗。
 */
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { comparePath } from "../pagination";
import { FileThumbnail, baseName, getFileKind, kindLabel, parentPath, type FileKind, type PreviewPlayback } from "../files";
import { Checkbox, ConfirmDialog, EmptyState, Icon, Menu, SkeletonCards, SkeletonRows, formatBytes, formatDateTime, toast, type IconName } from "../ui";
import { ShareDialog, shareHasExpired, sharePageAvailable } from "../files";
import { usePreview } from "../user/preview-host";
import { useFilesBridge } from "../user/assistant-bridge";
import { coverFields, useThumbnailBackfill } from "../user/thumbnail-backfill";
import { GridName, MoveDialog, NameDialog, folderShareItem, type Entry } from "../user/files";
import { CompressDialog } from "../user/compress";
import { ExtractDialog, isArchive } from "../user/extract";
import { useAddToPlaylist } from "../user/playlists";
import { useLibraryPolicyEditor } from "../user/library-policy";
import { PrivateTransferDialog } from "../user/private-access";
import { MetadataEditor } from "../user/metadata-editor";
import { ImageEditorDialog } from "../user/image-editor";
import { isFavorite, pinFolder, unpinFolder } from "../user/favorites";
import { useFileMenu } from "./file-menu";
import { DirectoryFilter, emptyFilter, filterDirectory, useFilterShortcut } from "./directory-filter";
import { useFileViewport } from "./file-viewport";
import { Organize, type Change, type OrganizeTool } from "./organize";
import type { IndexInvoke } from "./index-info";
import { Inspector } from "./inspector";
import { formatWhen } from "./task-table";
export { formatWhen };
import { SyncFlag } from "./sync";
import { LocalBadge, localAvailable, localMenuItems, runLocalAction, useLocalStates } from "./local";
import { copyExternalLink, isDesktopShell, isMac, keyHint, localFetch, localStore, menuGroups, platform, tesseraLink, useOnline, writeClipboard, type LocalState, type NativeMenuEntry } from "./native";
import { QuickLook } from "./quicklook";
import { FolderCover, TypeIcon, rowCover } from "./file-icon";
import { compactCover, gridCovers, recentCover } from "./cover-cache";
import { SelectCheck, listKeyTarget } from "./list-select";
import { NATIVE_UPLOADED_EVENT, downloadEntries, openWithApp, transfersAvailable } from "./transfers";

export type { Entry };
export type ViewMode = "list" | "grid";
type SortKey = "name" | "modified" | "size" | "kind" | "where";
type Sort = { key: SortKey; desc: boolean };
export type FolderStats = { prefix: string; count: number; filtered?: number; loading: boolean; complete: boolean; reading: number };

/** 应用内拖动文件时 dataTransfer 里的类型：值是被拖动的路径数组（JSON）。 */
export const DRAG_TYPE = "application/x-tessera-keys";
/** 把文件拖到路径栏、侧栏等文件列表以外的位置：外壳派发这个事件，由文件列表执行移动（它知道条目的类型与名称）。 */
export const MOVE_EVENT = "tessera-desktop:move";
export function requestMove(keys: string[], destination: string) {
  window.dispatchEvent(new CustomEvent(MOVE_EVENT, { detail: { keys, destination } }));
}
export const draggedKeys = (transfer: DataTransfer): string[] | null => {
  try { const value = JSON.parse(transfer.getData(DRAG_TYPE)); return Array.isArray(value) ? value.filter(item => typeof item === "string") : null; } catch { return null; }
};


const TRASH_CONFIRM_COUNT = 5;
const COLLATOR = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const SORT_KEY = "tessera-desktop:sort";

export const entryName = (entry: Entry) => baseName(entry.key);
export const entryKind = (entry: Entry): FileKind => entry.kind === "folder" ? "folder" : getFileKind(entry.file.content_type, entry.key);

function readSort(store = SORT_KEY, fallback: Sort = { key: "name", desc: false }): Sort {
  try {
    const value = JSON.parse(localStorage.getItem(store) ?? "") as Sort;
    if (["name", "modified", "size", "kind", "where"].includes(value.key)) return { key: value.key, desc: Boolean(value.desc) };
  } catch { /* 使用默认排序 */ }
  return fallback;
}

/**
 * 平铺的文件集合（最近、收藏，docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」）：
 * 列表、网格、选择、右键菜单、快速查看都与文件夹相同；「类型」列换成「位置」，没有新建文件夹和拖入上传。
 */
export type FileSource = {
  /** 区分来源（排序记忆、重新读取）。 */
  id: string;
  load: (cursor: string | null, signal: AbortSignal) => Promise<{ items: api.FileItem[]; next: string | null }>;
  /** 用户没有改过排序时的默认排序。 */
  sort: Sort;
  empty: { icon: IconName; title: string; description: string };
  /** 改了收藏状态后重新读取（收藏页取消收藏后移出列表）。 */
  reloadOnStar?: boolean;
};

function sortEntries(entries: Entry[], sort: Sort) {
  const value = (entry: Entry, name: string): number | string => {
    if (sort.key === "modified") return (entry.kind === "file" ? entry.file.modified_at : entry.modified) ?? 0;
    if (sort.key === "size") return (entry.kind === "file" ? entry.file.size : entry.size) ?? -1;
    if (sort.key === "kind") return kindLabel(entryKind(entry));
    if (sort.key === "where") return parentPath(entry.key);
    return name;
  };
  const indexed = entries.map(entry => {
    const name = entryName(entry);
    return { entry, name, value: value(entry, name) };
  });
  indexed.sort((a, b) => {
    // 文件夹始终在前，与访达和资源管理器的默认习惯一致。
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === "folder" ? -1 : 1;
    const x = a.value, y = b.value;
    const order = typeof x === "number" && typeof y === "number" ? x - y : COLLATOR.compare(String(x), String(y));
    const result = order || COLLATOR.compare(a.name, b.name) || comparePath(a.entry.key, b.entry.key);
    return sort.desc ? -result : result;
  });
  return indexed.map(item => item.entry);
}

const isDirectorySnapshot = (value: unknown): value is api.ListPage & { done: true } =>
  (value as { done?: unknown } | null)?.done === true &&
  Array.isArray((value as api.ListPage).objects) && Array.isArray((value as api.ListPage).common_prefixes);

/**
 * 本次运行里读过的文件夹列表（只在内存，不落盘）：再次进入或返回时先显示，服务器结果到达后替换。
 * 私密空间锁定、退出登录时清掉私密或全部记录。
 */
const FOLDER_MEMORY = 60;
// 保持原来的总量上限，允许常用的大目录也能直接显示上一次完整排序的结果。
const FOLDER_MEMORY_ITEMS = 60_000;
const FOLDER_SNAPSHOT_LIMIT = 10_000;
type FolderPosition = { key: string; offset: number };
const folderMemory = new Map<string, { entries: Entry[]; opened?: FolderPosition }>();
let folderMemoryGeneration = 0;
function rememberFolder(prefix: string, entries: Entry[]) {
  const opened = folderMemory.get(prefix)?.opened;
  folderMemory.delete(prefix);
  if (entries.length > FOLDER_SNAPSHOT_LIMIT) return;
  folderMemory.set(prefix, { entries, opened });
  let count = 0;
  for (const record of folderMemory.values()) count += record.entries.length;
  while (folderMemory.size > FOLDER_MEMORY || count > FOLDER_MEMORY_ITEMS) {
    const oldest = folderMemory.keys().next().value!;
    count -= folderMemory.get(oldest)!.entries.length;
    folderMemory.delete(oldest);
  }
}
function folderAffected(event: Event, prefix: string) {
  const detail = (event as CustomEvent<{ folders?: string[]; all?: boolean }>).detail;
  return !detail || detail.all || detail.folders?.some(folder =>
    api.isPrivatePath(folder) === api.isPrivatePath(prefix) && folder.startsWith(prefix));
}

if (typeof window !== "undefined") {
  window.addEventListener("tessera:release-memory", () => folderMemory.clear());
  window.addEventListener("tessera:private-locked", () => {
    folderMemoryGeneration++;
    for (const key of folderMemory.keys()) if (api.isPrivatePath(key)) folderMemory.delete(key);
  });
  for (const event of ["tessera:files-added", "tessera:downloads-completed"]) {
    window.addEventListener(event, change => {
      for (const key of folderMemory.keys()) if (folderAffected(change, key)) folderMemory.delete(key);
    });
  }
  for (const event of ["tessera:logout", "tgdrive:session-expired", "tessera:files-mutated"]) {
    window.addEventListener(event, () => { folderMemoryGeneration++; folderMemory.clear(); });
  }
}

function appendPage(target: Entry[], keys: Set<string>, items: Entry[]) {
  for (const item of items) {
    if (keys.has(item.key)) continue;
    keys.add(item.key);
    target.push(item);
  }
}

const sourceEntries = (files: api.FileItem[]) => files.map((file): Entry => ({ kind: "file", key: file.key, file }));

function pageEntries(page: api.ListPage): Entry[] {
  // 文件夹带上服务端给的预览文件（folder_previews，与网页端网格的四宫格相同），网格视图用来拼封面。
  const folders: Entry[] = page.common_prefixes.map(key => ({ kind: "folder", key, size: page.folder_sizes?.[key], modified: page.folder_modified?.[key] ?? null,
    previews: page.folder_previews?.[key], share: page.public_folders?.[key] }));
  const files = sourceEntries(page.objects.filter(file => !file.key.endsWith("/")));
  return [...folders, ...files];
}

export function FileBrowser({ externalFolder, journal, prefix, previousPrefix, source, view, gridSize, revision, onPlayback, reveal, onRevealed, onOpenFolder, onSelection, onStats, onDropFiles, onAsk, indexActions, onChanged, actionsHost, filterHost, onChooseUpload, onUploadMenu }: {
  prefix: string;
  previousPrefix?: string;
  /** 私密空间：预览里播放时上报，播放期间不因空闲而锁定。 */
  onPlayback?: (state: PreviewPlayback) => void;
  /** 有时显示这个集合而不是 prefix 文件夹。 */
  externalFolder?: string | null;
  journal?: { entries: Change[]; update: (fn: (items: Change[]) => Change[]) => void };
  source?: FileSource;
  view: ViewMode;
  /** 网格封面边长（px），由外壳的大小滑块决定。 */
  gridSize?: number;
  /** 手动刷新、重新联网等需要立即重读的操作。传输完成另行合并。 */
  revision: number;
  /** tessera:// 链接指向的文件：读取完后选中并打开预览，处理完调用 onRevealed。 */
  reveal?: string | null;
  onRevealed?: () => void;
  onOpenFolder: (prefix: string) => void;
  onSelection: (entries: Entry[]) => void;
  onStats: (stats: FolderStats | null) => void;
  /** 把本机文件拖进列表：由外壳弹出上传确认。 */
  onDropFiles?: (transfer: DataTransfer) => void;
  actionsHost?: HTMLDivElement | null;
  filterHost?: HTMLDivElement | null;
  onChooseUpload?: () => void;
  onUploadMenu?: () => void;
  /** 右键「问助手」：打开助手栏并引用这些文件。 */
  onAsk?: (entries: Entry[]) => void;
  /** 智能索引开启时：在文件夹里搜索内容、找相似图片、用文件夹新建知识库。私密空间不提供。 */
  indexActions?: { onSearch: (request: { root?: string; similar?: string }) => void; onKnowledge?: (folder: string) => void; /** 查询文件与文件夹的索引状态，旧外壳没有。 */ info?: IndexInvoke };
  onChanged: () => void;
}) {
  const [entries, setEntries] = useState<Entry[]>(() => source ? [] : folderMemory.get(prefix)?.entries ?? []);
  const [cursor, setCursor] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [error, setError] = useState("");
  // 私密空间：不提供分享与 Tessera 链接（私密文件不能公开，链接也不指向私密区）。
  const privateSpace = api.isPrivatePath(prefix);
  const [organize, setOrganize] = useState<{ tool: OrganizeTool; files: api.FileItem[]; folder: string }>();
  const existingNames = useMemo(() => organize?.tool === "batch" ? entries.map(entry => entry.key) : [], [organize, entries]);
  const changes = journal?.entries ?? [];
  const remember = (entry: Change) => journal?.update(old => [entry, ...old].slice(0,20));
  const forget = (entry: Change) => journal?.update(old => old.filter(item => item !== entry));
  useEffect(() => { setOrganize(undefined); }, [prefix, source?.id]);
  // 与网页端相同的批量操作：压缩、解压、公开分享、加入歌单、媒体库收录、移入或移出私密空间。
  const [compressing, setCompressing] = useState<string[] | null>(null);
  const [extracting, setExtracting] = useState<{ file: api.FileItem; volumes?: string[] } | null>(null);
  const [transferring, setTransferring] = useState<Entry[] | null>(null);
  const playlistAdding = useAddToPlaylist();
  const libraryPolicy = useLibraryPolicyEditor();
  const sortStore = source ? `${SORT_KEY}:${source.id}` : SORT_KEY;
  const [sort, setSortState] = useState(() => readSort(sortStore, source?.sort));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lead, setLead] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<Entry | null>(null);
  const [infoTargets, setInfoTargets] = useState<Entry[] | null>(null);
  const [moving, setMoving] = useState<Entry[] | null>(null);
  const [folderOpen, setFolderOpen] = useState(false);
  const [trashing, setTrashing] = useState<Entry[] | null>(null);
  const [remuxing, setRemuxing] = useState<api.FileItem[] | null>(null);
  const [dropping, setDropping] = useState(false);
  const [sharing, setSharing] = useState<api.FileItem | null>(null);
  const [revoking, setRevoking] = useState<api.FileItem | null>(null);
  const [editingInfo, setEditingInfo] = useState<api.FileItem | null>(null);
  const [editingImage, setEditingImage] = useState<api.FileItem | null>(null);
  const [quick, setQuick] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragging = useRef<string[] | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const menu = useFileMenu(surface, "files");
  const preview = usePreview();
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const refreshPending = useRef(false);
  const autoRefresh = useRef<{ timer?: number; last: number }>({ last: 0 });
  const listingGeneration = useRef(folderMemoryGeneration);
  const loadedCount = useRef(0);
  loadedCount.current = entries.length;

  const setSort = (next: Sort) => { setSortState(next); try { localStorage.setItem(sortStore, JSON.stringify(next)); } catch { /* 忽略 */ } };
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState(emptyFilter);
  const filterInput = useFilterShortcut(!source && !!filterHost, setFilterOpen);
  // 先排序再从完整目录中过滤。输入不触发目录重读，也不重复排序。
  const ordered = useMemo(() => sortEntries(entries, sort), [entries, sort]);
  const matchingEntries = useMemo(() => filterDirectory(ordered, filter), [ordered, filter]);
  const filtering = matchingEntries !== ordered;
  const index = useMemo(() => new Map(matchingEntries.map((entry, i) => [entry.key, i])), [matchingEntries]);
  // 封面不影响排序、筛选和选择。按原对象关联，换版本或改元信息后旧结果自然失效。
  const [covers, setCovers] = useState(() => new Map<api.FileItem, api.FileItem>());
  const applyCovers = useCallback((items: Entry[]) => !covers.size ? items : items.map(entry => {
    const file = entry.kind === "file" && covers.get(entry.file);
    return file ? { ...entry, file } : entry;
  }), [covers]);
  const sorted = useMemo(() => applyCovers(matchingEntries), [matchingEntries, applyCovers]);
  const selectedEntries = useMemo(() => {
    if (!selected.size) return [];
    if (selected.size > sorted.length / 4) return sorted.filter(entry => selected.has(entry.key));
    return [...selected].flatMap(key => index.has(key) ? [index.get(key)!] : []).sort((a, b) => a - b).map(i => sorted[i]);
  }, [sorted, selected, index]);
  const viewport = useFileViewport(surface, sorted.length, view === "grid", gridSize);
  const visible = useMemo(() => sorted.slice(viewport.start, viewport.end), [sorted, viewport.start, viewport.end]);
  const revealKey = (key: string, center = false) => {
    const at = index.get(key);
    if (at !== undefined) viewport.reveal(at, rowId(key), center);
  };
  // 断网使用（§4.9 [2]）：离线时仅云端的文件打不开，列表里淡化，打开时提示。
  const online = useOnline();
  // 只向主进程查询可见项目与批量操作对象。离线时还需要判断任意项目能否打开。
  const stateTargets = useMemo(() => {
    if (!online || selectedEntries.length === sorted.length) return sorted;
    if (!selectedEntries.length) return visible;
    return [...selectedEntries, ...visible.filter(entry => !selected.has(entry.key))];
  }, [online, sorted, visible, selected, selectedEntries]);
  const [localRefresh, setLocalRefresh] = useState(0);
  const local = useLocalStates(stateTargets, localRefresh);
  // 文件夹不淡化：去过的文件夹离线时也能浏览（目录记录）。
  const offlineOnly = (key: string) => !online && !key.endsWith("/") && local[key]?.state === "cloud";

  const load = useCallback(async (keepSelection: boolean, background = false): Promise<void> => {
    if (background && request.current) { refreshPending.current = true; return; }
    refreshPending.current = false;
    window.clearTimeout(autoRefresh.current.timer);
    autoRefresh.current.timer = undefined;
    if (background) autoRefresh.current.last = Date.now();
    const id = ++generation.current;
    if (keepSelection && !background) setLocalRefresh(id);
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
      setCovers(new Map());
      setEntries(remembered?.entries ?? []); setCursor(null);
      setSelected(new Set()); setLead(null); setAnchor(null);
    }
    // 只允许完整的本机目录记录提前显示，避免先渲染半个目录再重排。
    let settled = false, localShown = false;
    if (!keepSelection && !source && !remembered && localStore?.listing) {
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
      const keys = new Set(next.map(entry => entry.key));
      // 用户可能已在本机目录记录中勾选或定位。网络结果到达时只移除已经不存在的项目。
      setSelected(current => current.size ? new Set([...current].filter(key => keys.has(key))) : current);
      setLead(current => current && keys.has(current) ? current : null);
      setAnchor(current => current && keys.has(current) ? current : null);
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
    menu.reset();
    void load(false);
    const area = surface.current;
    area?.closest(".dk-content")?.scrollTo(0, 0);
    area?.focus({ preventScroll: true });
    return () => {
      generation.current++;
      window.clearTimeout(autoRefresh.current.timer);
      autoRefresh.current = { last: 0 };
      refreshPending.current = false;
      request.current?.abort();
      request.current = null;
    };
  }, [load]);
  // 返回上级时按文件夹路径定位，完整目录到达后按当前排序恢复原位置。
  const [back] = useState(() => {
    if (source || reveal || !previousPrefix || previousPrefix === prefix || !previousPrefix.startsWith(prefix)) return null;
    const opened = folderMemory.get(prefix)?.opened;
    const child = prefix + previousPrefix.slice(prefix.length).split("/")[0] + "/";
    return opened?.key === child ? opened : null;
  });
  const returning = useRef(back);
  const [marked, setMarked] = useState(false);
  useEffect(() => {
    if (!marked) return;
    const timer = window.setTimeout(() => setMarked(false), 1600);
    return () => window.clearTimeout(timer);
  }, [marked]);
  useLayoutEffect(() => {
    const target = returning.current;
    if (!target || reveal) return;
    const at = index.get(target.key);
    if (at === undefined) {
      if (!loading && !cursor) returning.current = null;
      return;
    }
    // 等虚拟列表铺好本批数据的占位高度，避免滚动位置被上一页的高度截断。
    const frame = requestAnimationFrame(() => {
      if (returning.current !== target) return;
      viewport.reveal(at, rowId(target.key), true, target.offset);
      focusOn(target.key);
      setMarked(true);
      if (!loading && !cursor) returning.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [index, loading, cursor, reveal]);
  const cancelReturn = () => { returning.current = null; if (marked) setMarked(false); };
  const changeFilter = (next: typeof filter) => {
    cancelReturn();
    setFilter(next);
    setSelected(new Set()); setLead(null); setAnchor(null);
    surface.current?.closest(".dk-content")?.scrollTo(0, 0);
  };
  const closeFilter = () => {
    if (filtering || filter.query) changeFilter(emptyFilter);
    setFilterOpen(false);
    surface.current?.focus({ preventScroll: true });
  };
  // 后台刷新、改名或停止分享后，隐藏项不能继续参与批量操作。
  useLayoutEffect(() => {
    if (!filtering) return;
    setSelected(current => {
      const keep = [...current].filter(key => index.has(key));
      return keep.length === current.size ? current : new Set(keep);
    });
    setLead(key => key && index.has(key) ? key : null);
    setAnchor(key => key && index.has(key) ? key : null);
  }, [filtering, index]);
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
    // 应用菜单「文件 → 新建文件夹」（⇧⌘N）：只有文件夹视图响应，平铺集合没有当前文件夹。
    const newFolder = () => { if (!source && surface.current?.isConnected) setFolderOpen(true); };
    window.addEventListener("tessera:new-folder", newFolder);
    return () => {
      window.removeEventListener("tessera:downloads-completed", completed);
      window.removeEventListener("tessera:files-added", completed);
      window.removeEventListener("tessera:new-folder", newFolder);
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

  useEffect(() => {
    if (!source && !loading && !error && !cursor && !moreFailed && listingGeneration.current === folderMemoryGeneration && (!privateSpace || api.getPrivateAccess())) {
      rememberFolder(prefix, applyCovers(entries));
    }
  }, [source?.id, loading, error, privateSpace, prefix, entries, cursor, moreFailed, applyCovers]);

  // 来源列表（最近、收藏）滚动到末尾附近时继续读取下一页：桌面端不分页，列表是一整列。
  useEffect(() => {
    const node = sentinel.current;
    if (!source || !node || !cursor || loading || loadingMore || moreFailed) return;
    const observer = new IntersectionObserver(items => { if (items.some(item => item.isIntersecting)) void loadMore(); }, { root: surface.current?.closest(".dk-content"), rootMargin: "600px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [source, cursor, loadMore, view, loading, loadingMore, moreFailed]);

  useEffect(() => { onSelection(selectedEntries); }, [onSelection, selectedEntries]);
  useEffect(() => () => { onSelection([]); onStats(null); }, [onSelection, onStats]);
  const filtered = filtering ? sorted.length : undefined;
  useEffect(() => { onStats({ prefix, count: entries.length, filtered, loading, complete: !cursor, reading }); }, [onStats, prefix, entries.length, filtered, loading, cursor, reading]);

  // 补封面：离线下载、机器人、接口写入的文件没有封面，由页面生成并上传（与网页端共用 thumbnail-backfill.ts）。
  const listedFiles = useMemo(() => entries.flatMap(entry => entry.kind === "file" ? [entry.file] : []), [entries]);
  const coverBatch = useMemo(() => new Map<api.FileItem, api.FileItem>(), [prefix, source?.id]);
  useEffect(() => {
    // 刷新后释放已经被替换的记录，避免长期停留在同一目录时积累旧版本。
    setCovers(previous => {
      if (!previous.size) return previous;
      const current = new Set(listedFiles);
      const kept = new Map([...previous].filter(([file]) => current.has(file)));
      return kept.size === previous.size ? previous : kept;
    });
  }, [listedFiles]);
  const nearFiles = useMemo(() => visible.flatMap(entry => entry.kind === "file" ? [entry.file] : []), [visible]);
  const coverTimer = useRef<number>();
  useEffect(() => () => {
    window.clearTimeout(coverTimer.current);
    coverTimer.current = undefined;
    coverBatch.clear();
  }, [coverBatch]);
  useThumbnailBackfill(listedFiles, !loading && online && !error, (file, variants) => {
    coverBatch.set(file, { ...file, ...coverFields(variants) });
    if (coverTimer.current !== undefined) return;
    coverTimer.current = window.setTimeout(() => {
      coverTimer.current = undefined;
      const changes = new Map(coverBatch);
      coverBatch.clear();
      startTransition(() => setCovers(previous => new Map([...previous, ...changes])));
    }, 120);
  }, coverBatch, nearFiles);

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

  const files = useMemo(() => sorted.flatMap(entry => entry.kind === "file" ? [entry.file] : []), [sorted]);
  const openPreview = useCallback((file: api.FileItem) => {
    if (offlineOnly(file.key)) { toast.info("离线时无法打开仅云端的文件，联网后再试"); return; }
    preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: files, poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file),
      onShare: api.isPrivatePath(file.key) ? undefined : item => setSharing(item), onPlaybackActivity: onPlayback });
  }, [preview, files, online, local]);
  const open = (entry: Entry) => {
    if (entry.kind === "file") { openPreview(entry.file); return; }
    const memory = folderMemory.get(prefix);
    const area = surface.current?.closest(".dk-content"), row = document.getElementById(rowId(entry.key));
    if (memory && area && row) memory.opened = { key: entry.key, offset: row.getBoundingClientRect().top - area.getBoundingClientRect().top };
    onOpenFolder(entry.key);
  };

  // tessera:// 链接：列表已有目标便定位到行，其余直接读取文件信息，避免遍历大目录。
  useEffect(() => {
    if (!reveal || loading) return;
    if (filtering && !index.has(reveal)) { closeFilter(); return; }
    const at = index.get(reveal);
    const entry = at === undefined ? undefined : sorted[at];
    if (entry) {
      focusOn(entry.key);
      revealKey(entry.key, true);
      if (entry.kind === "file") openPreview(entry.file);
      onRevealed?.();
      return;
    }
    const controller = new AbortController();
    void api.fileInfo(reveal, controller.signal).then(file => {
      if (!controller.signal.aborted) openPreview(file);
    }).catch(reason => {
      if (!controller.signal.aborted) toast.info(api.errorMessage(reason, "无法打开链接中的文件"));
    }).finally(() => { if (!controller.signal.aborted) onRevealed?.(); });
    return () => controller.abort();
  }, [reveal, loading, filtering]);

  // 助手的页面桥（docs/assistant-design.md §19.7）：ui_get_view 读取当前目录与选中项，ui_select／ui_preview 操作这里。
  useFilesBridge(true, prefix, {
    ready: () => !loading,
    visible: () => sorted.slice(0, 200).map(entry => ({ key: entry.key, ...(entry.kind === "file" ? { size: entry.file.size } : {}) })),
    total: () => sorted.length,
    selected: () => selectedEntries.map(entry => entry.key),
    select: keys => {
      const present = keys.filter(key => index.has(key));
      setSelected(new Set(present));
      if (present[0]) { setLead(present[0]); setAnchor(present[0]); revealKey(present[0]); }
      return present.length;
    },
    preview: key => {
      const at = index.get(key);
      const entry = at === undefined ? undefined : sorted[at];
      if (entry?.kind !== "file") return false;
      openPreview(entry.file);
      return true;
    },
  });

  /** 范围只从上次勾选处开始，普通定位不会改变起点。 */
  function toggle(entry: Entry, range = false) {
    surface.current?.focus({ preventScroll: true });
    const from = anchor ? index.get(anchor) : undefined;
    const to = index.get(entry.key);
    if (range && from !== undefined && to !== undefined) {
      const keys = sorted.slice(Math.min(from, to), Math.max(from, to) + 1).map(item => item.key);
      setSelected(current => new Set([...current, ...keys]));
    } else {
      setSelected(current => {
        const next = new Set(current);
        if (next.has(entry.key)) next.delete(entry.key); else next.add(entry.key);
        return next;
      });
      setAnchor(entry.key);
    }
    setLead(entry.key);
  }
  function focusOn(key: string) { setLead(key); }
  function locate(entry: Entry) {
    surface.current?.focus({ preventScroll: true });
    focusOn(entry.key);
  }
  function clearPosition(event: MouseEvent) {
    if (event.button !== 0 || (event.target as Element).closest(".dk-row, .dk-tile, .dk-thead, button, input, a")) return;
    surface.current?.focus({ preventScroll: true });
    setLead(null);
  }

  // 拖动移动：拖到列表里的文件夹上，或拖到路径栏、侧栏（MOVE_EVENT）。
  function dragStart(event: DragEvent, entry: Entry) {
    // 拖动已选的项目时带上全部已选项目，拖动未选的项目只拖它自己，不改变选中。
    const keys = selected.has(entry.key) ? selectedEntries.map(item => item.key) : [entry.key];
    dragging.current = keys;
    event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(keys));
    event.dataTransfer.effectAllowed = "move";
  }
  const canDropOn = (entry: Entry) => entry.kind === "folder" && dragging.current !== null && !dragging.current.some(key => entry.key.startsWith(key));
  function folderDragOver(event: DragEvent, entry: Entry) {
    if (!event.dataTransfer.types.includes(DRAG_TYPE) || !canDropOn(entry)) return;
    event.preventDefault(); event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    setDropTarget(entry.key);
  }
  function folderDrop(event: DragEvent, entry: Entry) {
    const keys = draggedKeys(event.dataTransfer);
    setDropTarget(null);
    if (!keys || !canDropOn(entry)) return;
    event.preventDefault(); event.stopPropagation();
    void moveKeys(keys, entry.key);
  }
  async function moveKeys(keys: string[], destination: string) {
    const targets = keys.flatMap(key => index.has(key) ? [sorted[index.get(key)!]] : []);
    if (!targets.length || targets.every(target => parentPath(target.key) === destination)) return;
    if (targets.some(target => target.kind === "folder" && destination.startsWith(target.key))) { toast.error("不能把文件夹移到它自己里面"); return; }
    await move(targets, destination, "skip");
  }
  const moveRef = useRef(moveKeys); moveRef.current = moveKeys;
  useEffect(() => {
    const listener = (event: Event) => { const { keys, destination } = (event as CustomEvent<{ keys: string[]; destination: string }>).detail; void moveRef.current(keys, destination); };
    window.addEventListener(MOVE_EVENT, listener);
    return () => window.removeEventListener(MOVE_EVENT, listener);
  }, []);

  async function trash(targets: Entry[]) {
    try {
      const { items } = await api.moveToTrash(targets.map(target => target.key));
      setSelected(new Set());
      await load(true); onChanged();
      const message = targets.length === 1 ? `已将“${entryName(targets[0])}”移到回收站` : `已将 ${targets.length} 项移到回收站`;
      // 离线排队时还没有回收站编号，不能撤销（§4.9 [2]）。
      if (!items.length) { toast.success(`${message}，联网后同步`); return; }
      const record = { title: "移到回收站", time: Date.now(), items: [], trash: items.map(item => item.id) };
      if (!source && !privateSpace) remember(record);
      toast.success(message, {
        label: "撤销",
        onClick: () => void api.restoreTrash(items.map(item => item.id)).then(() => { forget(record); toast.success("已撤销删除"); return load(true); }).then(onChanged)
          .catch(reason => toast.error(api.errorMessage(reason, "撤销失败，请稍后重试"))),
      });
    } catch (reason) { toast.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
  }
  const requestTrash = (targets: Entry[]) => {
    if (!targets.length) return;
    if (targets.length >= TRASH_CONFIRM_COUNT || targets.some(target => target.kind === "folder")) setTrashing(targets); else void trash(targets);
  };
  async function move(targets: Entry[], destination: string, conflict: api.MoveConflict) {
    const items = targets.map(target => ({ from: target.key, to: destination + entryName(target) + (target.kind === "folder" ? "/" : "") }));
    try {
      const result = await api.moveFiles(items, conflict);
      toast.success(result.skipped ? `已移动 ${result.moved} 项，跳过 ${result.skipped} 项同名项目` : `已移动 ${result.moved} 项`);
      if (!source && !privateSpace && conflict === "skip" && online && result.results) {
        const keys = new Map(targets.flatMap(t => t.kind === "file" ? [[t.key,t.file.etag] as const] : []));
        const moved = result.results.flatMap(r => r.moved && r.to && keys.has(r.from) ? [{from:r.from, to:r.to, etag:keys.get(r.from)!}] : []);
        if (moved.length) remember({ title: "移动文件", time: Date.now(), items: moved });
      }
      setMoving(null); setSelected(new Set());
      await load(true); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "移动失败，请稍后重试")); }
  }
  const download = (targets: Entry[], ask = false) => void downloadEntries(targets, ask);
  async function star(targets: Entry[], value: boolean) {
    const paths = targets.flatMap(target => target.kind === "file" ? [target.key] : []);
    if (!paths.length) return;
    try {
      await api.setStarred(paths, value);
      const at = Math.floor(Date.now() / 1000);
      const changed = new Set(paths);
      setEntries(current => current.map(entry => entry.kind === "file" && changed.has(entry.key)
        ? { ...entry, file: { ...entry.file, starred_at: value ? at : undefined } } : entry));
      toast.success(value ? "已加入收藏" : "已取消收藏");
      if (source?.reloadOnStar) void load(true);
    } catch (reason) { toast.error(api.errorMessage(reason, "收藏失败，请稍后重试")); }
  }

  function shareTarget(entry: Entry | null) {
    if (!entry || privateSpace || api.isPrivatePath(entry.key)) return null;
    return entry.kind === "folder" ? folderShareItem(entry.key, entry.share) : entry.file;
  }

  // 分享接口只返回目录标记或基础文件信息。保留文件夹统计、预览图和文件已有的媒体字段。
  function withShare(file: api.FileItem, item: api.FileItem) {
    const { public_token, public_at, public_expires_at, public_has_password, public_downloads, public_browse } = item;
    return { ...file, public_token, public_at, public_expires_at, public_has_password, public_downloads, public_browse };
  }

  function applyShares(items: api.FileItem[]) {
    const updated = new Map(items.map(item => [item.key, item]));
    setEntries(current => current.map(entry => {
      const item = updated.get(entry.key);
      if (!item) return entry;
      if (entry.kind === "folder") return { ...entry, share: item.public_token ? item : undefined };
      return { ...entry, file: withShare(entry.file, item) };
    }));
    onChanged();
  }

  async function bulkPublic(files: api.FileItem[], isPublic: boolean) {
    try {
      const result = await api.setPublic(files.map(file => file.key), isPublic);
      applyShares(result.objects);
      toast.success(isPublic ? `已公开 ${result.objects.length} 个文件` : `已取消公开 ${result.objects.length} 个文件`);
    } catch (reason) { toast.error(api.errorMessage(reason, "更新分享设置失败，请稍后重试")); }
  }

  function contextMenu(entry: Entry | null, point?: { x: number; y: number }) {
    const access = privateSpace ? api.getPrivateAccess() : "";
    // 右键已选的项目：作用于全部已选项目；右键未选的项目只作用于它自己，不改变选中。
    let targets = selectedEntries;
    if (entry && !selected.has(entry.key)) { setLead(entry.key); targets = [entry]; }
    if (!entry) targets = [];
    const single = targets.length === 1 ? targets[0] : null;
    const share = shareTarget(single);
    const external = copyExternalLink && !privateSpace && externalFolder && single?.kind === "file" && single.key.startsWith(externalFolder);
    const live = Boolean(share && sharePageAvailable(share));
    const onlyFiles = targets.length > 0 && targets.every(target => target.kind === "file");
    const allStarred = onlyFiles && targets.every(target => target.kind === "file" && target.file.starred_at);
    const files = targets.flatMap(target => target.kind === "file" ? [target.file] : []);
    const audio = privateSpace ? [] : files.filter(file => getFileKind(file.content_type, file.key) === "audio");
    const singleKind = single?.kind === "file" ? getFileKind(single.file.content_type, single.file.key) : null;
    // 优化视频播放（preload v50）：MP4 家族的视频，本机转成普通 MP4 后覆盖原文件。
    const remuxable = privateSpace || !localFetch?.remux ? [] : files.filter(file => /\.(?:mp4|m4v|mov)$/i.test(file.key) && file.etag && file.size > 0);
    const editableImage = singleKind === "image" && single?.kind === "file" && !/\.svg$/i.test(single.key);
    // 解压：单个压缩包，或同一组分卷（全部选中的都是文件）。
    // 大批普通文件右键时，只检查首个文件就能排除分卷，不必为所有文件运行正则。
    const volume = files.length && files.length === targets.length ? api.archiveVolumeName(files[0].key) : null;
    const multiVolume = Boolean(volume && (volume.part || files.length > 1) && files.every((file, i) => {
      if (!i) return true;
      const part = api.archiveVolumeName(file.key);
      return part?.base === volume.base && part.style === volume.style;
    }));
    const extractable = (single?.kind === "file" && isArchive(single.file)) || multiVolume;
    const count = targets.length > 1 ? `（${targets.length} 项）` : "";
    // 分享与各类链接收进「分享」二级菜单；只有一项时直接放在菜单里。
    type MenuEntry = { id: string; label: string; enabled?: boolean; submenu?: NativeMenuEntry[] };
    const shareEntries = menuGroups<MenuEntry>(
      [share && { id: "share", label: share.public_token ? "分享设置" : "分享" },
        !single && files.length > 0 && !privateSpace && { id: "public", label: `公开 ${files.length} 个文件` },
        !single && !privateSpace && files.some(file => file.public_token) && { id: "unpublic", label: "取消公开" }],
      [live && { id: "copy", label: "复制分享链接" },
        live && { id: "browser", label: "打开分享页" },
        external && { id: "external-direct", label: "复制外链（直链）", enabled: online },
        external && { id: "external-markdown", label: "复制外链（Markdown）", enabled: online },
        single && isDesktopShell && !privateSpace && { id: "copy-link", label: "复制应用内链接" }],
      [share?.public_token && { id: "revoke", label: "停止分享" }],
    );
    const shareActions = shareEntries.filter(item => !("separator" in item));
    const shareMenu: MenuEntry | false = shareActions.length > 1 ? { id: "share-menu", label: "分享", submenu: shareEntries }
      : shareActions.length === 1 && shareActions[0] as MenuEntry;
    const items: NativeMenuEntry[] = targets.length ? menuGroups<MenuEntry>(
      [{ id: "open", label: "打开", enabled: Boolean(single) },
        transfersAvailable && single?.kind === "file" && !api.isPrivatePath(single.key) && { id: "open-app", label: "用本机应用打开" },
        source && single && { id: "show-folder", label: "打开所在文件夹" }],
      [{ id: "download", label: `下载${count}`, enabled: transfersAvailable || targets.some(target => target.kind === "file") },
        transfersAvailable && { id: "download-to", label: "下载到" },
        ...(localAvailable ? localMenuItems(targets, local) : [])],
      [single?.kind === "folder" && !privateSpace && { id: "new-tab", label: "在新标签页打开" },
        single && { id: "rename", label: "重命名" },
        !source && !privateSpace && onlyFiles && files.length > 1 && { id: "batch", label: "批量重命名", enabled: online && files.length <= api.MOVE_BATCH_LIMIT },
        !source && !privateSpace && single?.kind === "file" && { id: "versions", label: "文件版本", enabled: online },
        { id: "move", label: "移动到" },
        single?.kind === "file" && { id: "edit-info", label: singleKind === "audio" || singleKind === "video" ? "编辑信息" : "设置封面" },
        remuxable.length > 0 && { id: "remux", label: remuxable.length > 1 ? `优化 ${remuxable.length} 个视频的播放` : "优化视频播放", enabled: online },
        editableImage && { id: "edit-image", label: "编辑图片" },
        { id: "compress", label: "压缩为 ZIP", enabled: targets.length <= 200 },
        extractable && { id: "extract", label: "解压" },
        { id: "info", label: "显示信息" }],
      [onlyFiles && { id: allStarred ? "unstar" : "star", label: allStarred ? "取消收藏" : "加入收藏" },
        single?.kind === "folder" && { id: isFavorite(single.key) ? "unpin" : "pin", label: isFavorite(single.key) ? "从侧栏移除" : "固定到侧栏" },
        audio.length > 0 && !privateSpace && { id: "playlist", label: audio.length > 1 ? `把 ${audio.length} 首歌加入歌单` : "添加到歌单" },
        !privateSpace && { id: "library", label: "媒体库收录" },
        shareMenu,
        { id: "private", label: privateSpace ? "移出到全部文件" : "移入私密空间" },
        onAsk && { id: "ask", label: "问助手" }],
      indexActions && !privateSpace ? [single?.kind === "folder" && { id: "index-folder", label: "搜索文件夹里的内容", enabled: online },
        single?.kind === "folder" && indexActions.onKnowledge && { id: "knowledge", label: "用作知识库", enabled: online },
        singleKind === "image" && { id: "index-similar", label: "找相似图片", enabled: online }] : [],
      [{ id: "trash", label: `移到回收站${count}` }],
    ) : menuGroups(
      [!source && { id: "new-folder", label: "新建文件夹" },
        !source && !privateSpace && { id: "new-tab", label: "新建标签页" }],
      [!source && !privateSpace && { id: "duplicates", label: "查找重复文件", enabled: !loading && !error },
        journal && !privateSpace && { id: "history", label: "最近操作", enabled: online }],
      [!source && { id: "info", label: "显示信息" }, { id: "refresh", label: "刷新" }],
    );
    const choose = (choice: string | null) => {
      if (!choice || !surface.current || (privateSpace && (!access || access !== api.getPrivateAccess() || Date.now() >= api.getPrivateAccessExpires()))) return;
      switch (choice) {
        case "open": if (single) open(single); break;
        case "external-direct": case "external-markdown":
          if (external && single && copyExternalLink) void copyExternalLink(single.key, choice === "external-direct" ? "direct" : "markdown")
            .then(() => toast.success(choice === "external-direct" ? "已复制直链" : "已复制 Markdown 外链"))
            .catch(reason => toast.error(api.errorMessage(reason, "无法复制外链，请检查目录分享")));
          break;
        case "copy-link": if (single) void tesseraLink(single.key).then(writeClipboard).then(() => toast.success("已复制链接，在装有 Tessera 的电脑上打开即可跳到这里"))
          .catch(reason => toast.error(reason instanceof Error ? reason.message : "无法复制链接")); break;
        case "show-folder": if (single) onOpenFolder(parentPath(single.key)); break;
        case "download": download(targets); break;
        case "download-to": download(targets, true); break;
        case "open-app": if (single?.kind === "file") void openWithApp(single.file); break;
        case "new-tab": if (!privateSpace) window.dispatchEvent(new CustomEvent("tessera:folder-tab", { detail: single?.kind === "folder" ? single.key : prefix })); break;
        case "batch": case "versions": case "duplicates": case "history":
          if (!source && !privateSpace) setOrganize({ tool: choice, files, folder: prefix });
          break;
        case "rename": if (single) setRenaming(single); break;
        case "move": setMoving(targets); break;
        case "edit-info": if (single?.kind === "file") setEditingInfo(single.file); break;
        case "edit-image": if (single?.kind === "file") setEditingImage(single.file); break;
        case "pin": if (single) void pinFolder(single.key); break;
        case "unpin": if (single) void unpinFolder(single.key); break;
        case "star": void star(targets, true); break;
        case "unstar": void star(targets, false); break;
        case "ask": askSelected(targets); break;
        case "index-folder": if (single) indexActions?.onSearch({ root: single.key }); break;
        case "index-similar": if (single) indexActions?.onSearch({ similar: single.key }); break;
        case "knowledge": if (single) indexActions?.onKnowledge?.(single.key); break;
        case "info":
          if (!surface.current || !targets.length && source) break;
          surface.current.focus({ preventScroll: true });
          // 空白处的菜单：查看当前打开的文件夹。
          setInfoTargets(targets.length ? targets : [{ kind: "folder", key: prefix }]);
          break;
        case "share": if (share) setSharing(share); break;
        case "copy": case "browser": {
          if (!share?.public_token) break;
          if (shareHasExpired(share)) { toast.info("分享已过期，请在分享设置中调整有效期"); break; }
          const link = api.publicLinks(share.public_token, baseName(share.key)).page;
          if (choice === "browser") window.open(link, "_blank", "noopener,noreferrer");
          else void writeClipboard(link).then(() => toast.success("已复制分享链接")).catch(() => toast.error("无法复制，请在分享设置中手动复制链接"));
          break;
        }
        case "revoke": if (share?.public_token) setRevoking(share); break;
        case "public": case "unpublic": void bulkPublic(files, choice === "public"); break;
        case "extract":
          if (single?.kind === "file" && isArchive(single.file)) setExtracting({ file: single.file });
          else if (multiVolume) setExtracting({ file: files.find(file => api.archiveVolumeName(file.key)?.first) ?? files[0], volumes: files.map(file => file.key) });
          break;
        case "compress": setCompressing(targets.map(target => target.key)); break;
        case "playlist": playlistAdding.open(audio); break;
        case "library": libraryPolicy.open(targets.map(target => target.key)); break;
        case "private": setTransferring(targets); break;
        case "trash": requestTrash(targets); break;
        case "remux": setRemuxing(remuxable); break;
        case "new-folder": setFolderOpen(true); break;
        case "refresh": void load(true); break;
        case "local:keep": case "local:release": case "local:remove": void runLocalAction(choice, targets); break;
      }
    };
    menu.show(items, choose, { target: entry?.key, rowId: entry && rowId(entry.key), point });
  }

  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || !listKeyTarget(event, surface.current)) return;
    const mod = event.metaKey || event.ctrlKey;
    const current = lead ? index.get(lead) ?? -1 : -1;
    // 键盘操作的对象：有选中项时是选中项，否则是键盘位置所在的一项（如打开链接或重命名后定位到的那项）。
    const leadEntry = current >= 0 ? sorted[current] : undefined;
    const targets = selectedEntries.length ? selectedEntries : leadEntry ? [leadEntry] : [];
    const columns = view === "grid" ? gridColumns(surface.current) : 1;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      contextMenu(selectedEntries.find(entry => entry.key === lead) ?? selectedEntries[0] ?? leadEntry ?? null);
      return;
    }
    const goTo = (position: number) => {
      event.preventDefault();
      if (!sorted.length) return;
      const next = sorted[Math.max(0, Math.min(sorted.length - 1, position))];
      focusOn(next.key);
      revealKey(next.key);
    };
    const step = (delta: number) => goTo(current < 0 ? 0 : current + delta);
    if (event.key === "ArrowDown" && mod) { event.preventDefault(); if (leadEntry) open(leadEntry); return; }
    if (event.key === "ArrowUp" && (mod || (platform === "win" && event.altKey))) {
      event.preventDefault();
      if (prefix && prefix !== api.PRIVATE_PREFIX && !source) onOpenFolder(parentPath(prefix.replace(/\/$/, "")));
      return;
    }
    if (event.key === "ArrowDown") return step(columns);
    if (event.key === "ArrowUp") return step(-columns);
    if (view === "grid" && event.key === "ArrowRight") return step(1);
    if (view === "grid" && event.key === "ArrowLeft") return step(-1);
    if (event.key === "Home") return goTo(0);
    if (event.key === "End") return goTo(sorted.length - 1);
    if (mod && event.key.toLowerCase() === "a") {
      event.preventDefault(); checkAll(true);
      if (cursor) toast.info(`已选择当前载入的 ${sorted.length} 项${source ? "，滚动到底部可继续加载" : ""}`);
      return;
    }
    if (event.key === "Escape") {
      if (filterOpen && !selected.size && !lead) closeFilter();
      else { setSelected(new Set()); setLead(null); setAnchor(null); }
      return;
    }
    if (event.key === " " && targets.length) {
      event.preventDefault();
      const target = leadEntry ?? targets[0];
      if (target.kind === "file") { if (offlineOnly(target.key)) toast.info("离线时无法查看仅云端的文件，联网后再试"); else setQuick(target.key); }
      return;
    }
    // 回车重命名、⌘↓ 打开：与访达一致。Windows 习惯回车打开，F2 重命名。
    if (event.key === "Enter" && leadEntry) {
      event.preventDefault();
      if (platform === "mac") setRenaming(leadEntry); else open(leadEntry);
      return;
    }
    if (event.key === "F2" && leadEntry) { event.preventDefault(); setRenaming(leadEntry); return; }
    if ((mod && event.key === "Backspace") || event.key === "Delete") { event.preventDefault(); if (targets.length) requestTrash(targets); }
  }

  // 平铺的集合没有「当前文件夹」，不接受拖入上传。
  const dragOver = (event: DragEvent) => {
    if (!onDropFiles || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setDropping(true);
  };
  const drop = (event: DragEvent) => {
    if (!onDropFiles || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault(); setDropping(false); onDropFiles(event.dataTransfer);
  };

  const { widths, resizeColumn, nudgeColumn, resetColumn } = useColumnWidths();
  const chooseSort = (key: SortKey) => setSort({ key, desc: sort.key === key ? !sort.desc : key === "modified" || key === "size" });
  const header = (key: SortKey, label: string, className: string) => {
    const column = key === "where" ? "kind" : key;
    return <div className={`dk-th-cell ${className}`} role="columnheader" data-column={column}
      aria-sort={sort.key === key ? sort.desc ? "descending" : "ascending" : undefined}>
      <button type="button" className={`dk-th${sort.key === key ? " is-sorted" : ""}`} onClick={() => chooseSort(key)}>
        <span>{label}</span>{sort.key === key && <Icon name={sort.desc ? "chevronDown" : "chevronUp"} size={11} />}
      </button>
      {column !== "name" && <span className="dk-col-resize" role="separator" tabIndex={0} aria-orientation="vertical"
        aria-valuemin={50} aria-valuemax={480} aria-valuenow={Math.round(widths[column])} aria-valuetext={`预设宽度 ${Math.round(widths[column])} 像素`}
        aria-label={`调整「${label}」左侧边界`} title="拖动调整两侧列宽，双击恢复默认"
        onMouseDown={event => resizeColumn(event, column)} onDoubleClick={event => resetColumn(event.currentTarget, column)}
        onKeyDown={event => {
          if (event.key === "Home") resetColumn(event.currentTarget, column);
          else if (event.key === "ArrowLeft" || event.key === "ArrowRight") nudgeColumn(event.currentTarget, column, event.key === "ArrowLeft" ? -8 : 8);
          else return;
          event.preventDefault();
        }} />}
    </div>;
  };

  const quickFile = quick ? files.find(file => file.key === quick) ?? null : null;
  // 快速查看时预读前后各一个文件的开头，切换时不用等待（§7.3.6）。
  useEffect(() => {
    if (!quickFile || !localStore?.prefetch || files.length < 2) return;
    const at = files.indexOf(quickFile);
    const near = [files[(at + 1) % files.length], files[(at - 1 + files.length) % files.length]].filter(file => file !== quickFile);
    void localStore.prefetch(near.map(file => ({ path: file.key, etag: file.etag, size: file.size }))).catch(() => undefined);
  }, [quickFile?.key]);
  // 滚动时复用仍在视口内的行。事件通过同一个引用读取最新选择、排序和拖放状态。
  const handlers: ItemHandlers = { locate, toggle, open, contextMenu, dragStart, folderDragOver, folderDrop,
    leave: entry => setDropTarget(current => current === entry.key ? null : current), onOpenFolder };
  const actions = useRef(handlers);
  useLayoutEffect(() => { actions.current = handlers; });
  const itemProps = (entry: Entry, offset: number): ItemProps => ({
    position: viewport.start + offset + 1, total: sorted.length,
    entry, selected: selected.has(entry.key), active: lead === entry.key, menuOpen: menu.target === entry.key, target: dropTarget === entry.key, local: local[entry.key], unavailable: offlineOnly(entry.key),
    where: source ? parentPath(entry.key) : undefined, actions,
  });
  function askSelected(targets: Entry[]) {
    if (!onAsk || !targets.length) return;
    focusOn(targets[0].key);
    onAsk(targets);
  }
  const selectedShare = shareTarget(selectedEntries.length === 1 ? selectedEntries[0] : null);
  const shareLabel = selectedShare?.public_token ? "分享设置" : "分享";
  const checkAll = (value: boolean) => {
    setSelected(value ? new Set(sorted.map(entry => entry.key)) : new Set());
    setAnchor(null);
    if (!value) setLead(null);
  };
  const selectAll = <Checkbox checked={sorted.length > 0 && selected.size === sorted.length} indeterminate={selected.size > 0 && selected.size < sorted.length}
    label="选择全部" onChange={checkAll} />;
  const selectionBar = selectedEntries.length > 0 && <div className="dk-file-bulk" role="group" aria-label="所选项目的操作">
    <span className="dk-selection-count" aria-live="polite">已选 {selectedEntries.length} 项</span>
    <button type="button" className="dk-button is-sm is-ghost" aria-label="下载" title="下载" onClick={() => download(selectedEntries)}><Icon name="download" size={15} /><span>下载</span></button>
    {selectedShare && <button type="button" className="dk-button is-sm is-ghost" aria-label={shareLabel} title={shareLabel}
      onClick={() => setSharing(selectedShare)}><Icon name="share" size={15} /><span>{shareLabel}</span></button>}
    <button type="button" className="dk-button is-sm is-ghost" aria-label="移动" title="移动" onClick={() => setMoving(selectedEntries)}><Icon name="move" size={15} /><span>移动</span></button>
    <button type="button" className="dk-button is-sm is-ghost dk-bulk-trash" aria-label="移到回收站" title="移到回收站" onClick={() => requestTrash(selectedEntries)}><Icon name="trash" size={15} /><span>移到回收站</span></button>
    <button type="button" className="dk-button is-sm is-ghost" aria-haspopup="menu" onClick={event => {
      const bounds = event.currentTarget.getBoundingClientRect();
      contextMenu(selectedEntries[0], { x: bounds.left, y: bounds.bottom });
    }}><Icon name="more" size={14} />更多</button>
    <button type="button" className="dk-button is-sm is-ghost dk-clear-selection" title="取消选择（Esc）" onClick={() => {
      setSelected(new Set()); setLead(null); setAnchor(null);
      surface.current?.focus({ preventScroll: true });
    }}>取消选择</button>
  </div>;

  let body;
  if (loading && !entries.length) body = view === "grid"
    ? <div className="dk-grid-loading" style={gridSize ? { "--tile-cover-size": `${gridSize}px` } as CSSProperties : undefined}>
      <SkeletonCards className="dk-grid" count={10} />
    </div>
    : <div className="dk-files-loading"><SkeletonRows rows={8} /></div>;
  else if (error) body = <EmptyState icon="alert" title={source ? "无法读取文件" : "无法读取这个文件夹"} description={error} action={<button type="button" className="dk-button" onClick={() => void load(false)}>重试</button>} />;
  else if (filtering && !sorted.length) body = <EmptyState icon="search" title="没有符合条件的项目" description="筛选范围仅限当前文件夹。"
    action={<button type="button" className="dk-button" onClick={() => { changeFilter(emptyFilter); filterInput.current?.focus(); }}>清除筛选</button>} />;
  else if (!entries.length) body = source ? <EmptyState icon={source.empty.icon} title={source.empty.title} description={source.empty.description} />
    : <EmptyState icon="folder" title={prefix ? "这个文件夹是空的" : "还没有文件"} description={`可从${platform === "mac" ? "访达" : platform === "win" ? "文件资源管理器" : "文件管理器"}拖入文件或文件夹。`}
      action={<div className="dk-empty-actions">
        {onChooseUpload && <button type="button" className="dk-button is-primary" onClick={onChooseUpload}><Icon name="upload" size={14} />上传文件</button>}
        <button type="button" className="dk-button" onClick={() => setFolderOpen(true)}><Icon name="folderPlus" size={14} />新建文件夹</button>
      </div>} />;
  else if (view === "grid") body = <div className="dk-grid" role="presentation" style={{
    "--tile-cover-size": gridSize ? `${gridSize}px` : undefined,
    paddingTop: viewport.before, paddingBottom: viewport.after + 16,
  } as CSSProperties}>
    {visible.map((entry, offset) => <GridItem key={entry.key} gridSize={gridSize} {...itemProps(entry, offset)} />)}
  </div>;
  else body = <div className={`dk-table dk-file-table${source ? " has-location" : ""}${localAvailable ? " has-local" : ""}`} style={{
    "--dk-date-width": `${widths.modified}px`, "--dk-size-width": `${widths.size}px`, "--dk-kind-width": `${widths.kind}px`,
  } as CSSProperties} role="presentation">
    <div className={`dk-thead${selectionBar ? " is-selecting" : ""}`} role="row">
      <span className="dk-th dk-col-check" role="columnheader">
        {selectAll}
      </span>
      {selectionBar ? <div role="columnheader" className="dk-bulk-cell">{selectionBar}</div> : <>
        {header("name", "名称", "dk-col-name")}{header("modified", "修改时间", "dk-col-date")}{header("size", "大小", "dk-col-size")}
        {source ? header("where", "位置", "dk-col-kind") : header("kind", "类型", "dk-col-kind")}
        {localAvailable && <span className="dk-th dk-col-local" role="columnheader" aria-label="本机状态" title="本机状态"><Icon name="hardDrive" size={13} /></span>}
      </>}
    </div>
    <div className="dk-file-rows" role="rowgroup" style={{ paddingTop: viewport.before, paddingBottom: viewport.after }}>
      {visible.map((entry, offset) => <Row key={entry.key} {...itemProps(entry, offset)} />)}
    </div>
  </div>;

  const hasItems = !error && sorted.length > 0;
  const sortOptions: [SortKey, string][] = [["name", "名称"], ["modified", "修改时间"], ["size", "大小"], source ? ["where", "位置"] : ["kind", "类型"]];
  return <div className="dk-file-browser">
    {filterHost && createPortal(<>
      {!source && filterOpen && <DirectoryFilter value={filter} input={filterInput} canShare={!privateSpace} count={filtered} total={entries.length}
        change={changeFilter} close={closeFilter} focusList={() => surface.current?.focus({ preventScroll: true })} />}
      {view === "grid" && hasItems && <div className={`dk-grid-toolbar${selectionBar ? " is-selecting" : ""}`}>
        <label><span className="dk-col-check">{selectAll}</span>{!selectionBar && `全选 · ${sorted.length} 项`}</label>
        {selectionBar}
      </div>}
    </>, filterHost)}
    {actionsHost && createPortal(<>
      {!source && filterHost && <button className="dk-tool dk-sort dk-filter-toggle" type="button" aria-label="筛选" aria-expanded={filterOpen}
        title={`筛选当前目录（${keyHint("F")}）`} aria-keyshortcuts={isMac ? "Meta+F" : "Control+F"} onClick={() => filterOpen ? closeFilter() : setFilterOpen(true)}>
        <Icon name="adjustments" size={15} /><span>筛选</span>
      </button>}
      <Menu label="排序" className="dk-sort" size="md" items={sortOptions.map(([key, label]) => ({
        label, icon: sort.key === key && sort.desc ? "chevronDown" : "chevronUp", checked: sort.key === key,
        onSelect: () => chooseSort(key),
      }))}><Icon name="filter" size={15} /><span>排序</span></Menu>
      {!source && <div className="dk-folder-actions" role="group" aria-label="文件操作">
        {!privateSpace && <button type="button" className="dk-icon-button" aria-label="目录工具" aria-haspopup="menu" title="目录工具" onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          contextMenu(null, { x: bounds.left, y: bounds.bottom });
        }}><Icon name="more" size={16} /></button>}
        <button type="button" className="dk-button is-sm is-ghost dk-new-folder" onClick={() => setFolderOpen(true)}><Icon name="folderPlus" size={14} />新建文件夹</button>
        <button type="button" className="dk-button is-sm is-primary dk-upload" aria-haspopup={isDesktopShell ? "menu" : undefined} onClick={onUploadMenu}>
          <Icon name="upload" size={14} />上传{isDesktopShell && <Icon name="chevronDown" size={11} />}
        </button>
      </div>}
    </>, actionsHost)}
    <div ref={surface} className={`dk-files${marked ? " is-returning" : ""}${dropping ? " is-dropping" : ""}${selected.size ? " has-selection" : ""}`} tabIndex={0} onKeyDown={keyDown}
      role={hasItems ? view === "list" ? "grid" : "listbox" : undefined} aria-multiselectable={hasItems || undefined} aria-label="文件"
      aria-rowcount={hasItems && view === "list" ? cursor ? -1 : sorted.length + 1 : undefined}
      aria-activedescendant={hasItems && lead && visible.some(item => item.key === lead) ? rowId(lead) : undefined}
      onPointerDownCapture={cancelReturn} onWheelCapture={cancelReturn} onKeyDownCapture={cancelReturn}
      onMouseDown={clearPosition} onDragEnd={() => { dragging.current = null; setDropTarget(null); }}
      onContextMenu={event => { if (!event.defaultPrevented) { event.preventDefault(); contextMenu(null, { x: event.clientX, y: event.clientY }); } }}
      onDragOver={dragOver} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropping(false); }} onDrop={drop}>
      {body}
      <div ref={sentinel} className="dk-sentinel" aria-hidden="true">{loadingMore && <span className="spinner" />}</div>
      {dropping && <div className="dk-drop-hint"><Icon name="upload" size={20} /><span>松开即可上传到「{prefix ? baseName(prefix) : "全部文件"}」</span></div>}
    </div>
    {moreFailed && <div className="dk-sentinel dk-more-retry">
      <button type="button" className="dk-button" onClick={() => {
        surface.current?.focus({ preventScroll: true });
        if (source) void loadMore(); else void load(true);
      }}>{source ? "重试加载更多" : "重新读取目录"}</button>
    </div>}

    {menu.popup}
    {infoTargets && <Inspector selection={infoTargets} current={infoTargets[0].kind === "folder" && infoTargets[0].key === prefix} index={indexActions?.info} onShare={file => { setInfoTargets(null); setSharing(file); }} local={local[infoTargets[0].key]} privateSpace={privateSpace} onClose={() => setInfoTargets(null)}
      onOpen={entry => {
        setInfoTargets(null);
        // 弹框关闭并把焦点还给列表后再打开预览或文件夹。
        window.setTimeout(() => { if (surface.current) open(entry); }, 0);
      }}
      onAsk={onAsk && (targets => { setInfoTargets(null); askSelected(targets); })} />}
    {organize && !source && !privateSpace && organize.folder === prefix && <Organize tool={organize.tool} files={listedFiles} targets={organize.files}
      existing={existingNames} history={changes} remember={remember} forget={forget}
      onClose={() => setOrganize(undefined)} onRefresh={() => { setSelected(new Set()); void load(true); onChanged(); }}
      select={keys => { setOrganize(undefined); setFilter(emptyFilter); setSelected(new Set(keys)); setLead(keys[0]); setAnchor(keys[0]); }} />}
    {renaming && <NameDialog icon="edit" title={renaming.kind === "folder" ? "重命名文件夹" : "重命名文件"} label="新名称" confirm="重命名" initial={entryName(renaming)} onClose={() => setRenaming(null)}
      onSubmit={async value => {
        const folder = renaming.kind === "folder";
        const target = `${parentPath(renaming.key)}${value}${folder ? "/" : ""}`;
        if (target === renaming.key) { setRenaming(null); return; }
        if (entries.some(entry => entry.key === target)) throw new Error("这个位置已有同名项目");
        const result = await api.moveFile(renaming.key, target, "skip");
        if (!result.moved || result.skipped) throw new Error("这个位置已有同名项目");
        if (!source && !privateSpace && online && renaming.kind === "file") remember({ title: "重命名", time: Date.now(),
          items: [{ from: renaming.key, to: target, etag: renaming.file.etag }] });
        toast.success(`已重命名为“${value}”`); setRenaming(null);
        await load(true); focusOn(target);
      }} />}
    {folderOpen && <NameDialog icon="folderPlus" title="新建文件夹" label="文件夹名称" confirm="创建" initial="未命名文件夹" onClose={() => setFolderOpen(false)}
      onSubmit={async value => { await api.makeFolder(`${prefix}${value}`); setFolderOpen(false); await load(true); focusOn(`${prefix}${value}/`); }} />}
    {quickFile && <QuickLook file={quickFile} position={[files.indexOf(quickFile) + 1, files.length]} onClose={() => setQuick(null)}
      onOpen={file => { setQuick(null); openPreview(file); }}
      onMove={delta => {
        const next = files[(files.indexOf(quickFile) + delta + files.length) % files.length];
        setQuick(next.key); focusOn(next.key);
        revealKey(next.key);
      }} />}
    {editingInfo && <MetadataEditor file={editingInfo} onClose={() => setEditingInfo(null)}
      fileIcon={file => <TypeIcon kind={getFileKind(file.content_type, file.key)} size="large" />}
      onSaved={file => { if (file.key !== editingInfo.key) focusOn(file.key); }} />}
    {editingImage && <ImageEditorDialog file={editingImage} onClose={() => setEditingImage(null)}
      onSaved={(item, replaced) => { if (!replaced) void load(true).then(() => focusOn(item.key)); }} />}
    {sharing && <ShareDialog file={sharing} onClose={() => setSharing(null)}
      update={async (isPublic, options) => (await api.setPublic([sharing.key], isPublic, options)).objects[0]}
      onChange={file => {
        const updated = withShare(sharing, file);
        setSharing(updated);
        applyShares([file]);
        if (!file.key.endsWith("/")) preview.update(updated);
      }} />}
    {revoking && <ConfirmDialog title={`停止分享「${baseName(revoking.key)}」？`} description="原链接会立即失效。再次分享时会生成新的链接。"
      confirmLabel="停止分享" onClose={() => setRevoking(null)} onConfirm={async () => {
        const result = await api.setPublic([revoking.key], false);
        applyShares(result.objects);
        if (!revoking.key.endsWith("/")) preview.update(withShare(revoking, result.objects[0]));
        setRevoking(null);
        toast.success("已停止分享");
      }} />}
    {moving && <MoveDialog targets={moving} startPrefix={prefix} onClose={() => setMoving(null)} onMove={(destination, conflict) => move(moving, destination, conflict)} />}
    {compressing && <CompressDialog keys={compressing} onClose={() => setCompressing(null)} onOpenFolder={onOpenFolder} />}
    {extracting && <ExtractDialog file={extracting.file} volumes={extracting.volumes} onClose={() => setExtracting(null)} onOpenFolder={onOpenFolder} />}
    {transferring && <PrivateTransferDialog paths={transferring.map(item => item.key)} into={!privateSpace} onClose={() => setTransferring(null)}
      onDone={() => { setTransferring(null); setSelected(new Set()); void load(true); onChanged?.(); }} />}
    {playlistAdding.dialog}
    {libraryPolicy.dialog}
    {remuxing && <ConfirmDialog title={remuxing.length > 1 ? `优化 ${remuxing.length} 个视频的播放？` : `优化「${baseName(remuxing[0].key)}」的播放？`}
      description="有的视频把画面拆成了很多段，打开、拖动和生成封面都很慢。应用会先检查，需要时下载到这台电脑，转成普通 MP4（不重新压缩，画质不变），再作为新版本替换原文件；原版本放进回收站，可以还原。结构正常的视频不会改动。进度在「传输 → 下载任务」里查看。"
      confirmLabel="开始优化" onClose={() => setRemuxing(null)} onConfirm={async () => {
        const items = remuxing.map(file => ({ path: file.key, etag: file.etag, size: file.size, type: file.content_type }));
        setRemuxing(null);
        try {
          await localFetch!.remux!(items);
          toast.success(items.length > 1 ? `已开始优化 ${items.length} 个视频` : "已开始优化，进度在「下载任务」里查看");
        } catch (reason) { toast.error(api.errorMessage(reason, "无法开始优化视频")); }
      }} />}
    {trashing && <ConfirmDialog title={`把 ${trashing.length} 项移到回收站？`} description="文件夹会连同其中的内容一起移走，可以在回收站里恢复。" confirmLabel="移到回收站"
      onConfirm={async () => { const targets = trashing; setTrashing(null); await trash(targets); }} onClose={() => setTrashing(null)} />}
  </div>;
}

/** 拖动分隔线时保持相邻列总宽度，名称列吸收剩余宽度。列宽偏好保存在本机。 */
type ColumnKey = "modified" | "size" | "kind";
const COLUMN_DEFAULTS: Record<ColumnKey, number> = { modified: 150, size: 80, kind: 110 };
const COLUMN_STORE = "tessera.desktop.columns";

function previousVisibleColumn(handle: HTMLElement) {
  let column = handle.parentElement?.previousElementSibling;
  while (column && !column.getClientRects().length) column = column.previousElementSibling;
  return column instanceof HTMLElement ? column : null;
}

function columnBoundary(handle: HTMLElement, key: ColumnKey, widths: Record<ColumnKey, number>) {
  const right = handle.parentElement, left = previousVisibleColumn(handle);
  const container = handle.closest<HTMLElement>(".dk-content");
  if (!left || !right || !container) return null;
  const leftKey = left.dataset.column as ColumnKey | "name";
  const layout = getComputedStyle(right);
  const bounds = (column: ColumnKey) => {
    const min = parseFloat(layout.getPropertyValue(`--dk-${column}-min`));
    const max = parseFloat(layout.getPropertyValue(`--dk-${column}-max`)) * container.clientWidth / 100;
    return [min, Math.min(480, Math.max(min, max))];
  };
  const leftWidth = left.getBoundingClientRect().width, rightWidth = right.getBoundingClientRect().width;
  const [leftMin, leftMax] = leftKey === "name" ? [Math.min(leftWidth, 120), Infinity] : bounds(leftKey);
  const [rightMin, rightMax] = bounds(key);
  // 窄窗会限制已保存的宽度，从当前显示值计算，并同时遵守两边的可用范围。
  const minDelta = Math.min(0, Math.max(leftMin - leftWidth, rightWidth - rightMax));
  const maxDelta = Math.max(0, Math.min(leftMax - leftWidth, rightWidth - rightMin));
  return (offset: number) => {
    const delta = Math.min(maxDelta, Math.max(minDelta, offset));
    if (Math.abs(delta) < .1) return widths;
    return { ...widths, [key]: rightWidth - delta, ...(leftKey === "name" ? {} : { [leftKey]: leftWidth + delta }) };
  };
}

function useColumnWidths() {
  const [widths, setWidths] = useState<Record<ColumnKey, number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(COLUMN_STORE) ?? "{}") as Partial<Record<ColumnKey, unknown>>;
      const pick = (key: ColumnKey) => typeof saved[key] === "number" ? Math.min(480, Math.max(50, saved[key] as number)) : COLUMN_DEFAULTS[key];
      return { modified: pick("modified"), size: pick("size"), kind: pick("kind") };
    } catch { return { ...COLUMN_DEFAULTS }; }
  });
  const save = (next: Record<ColumnKey, number>) => { try { localStorage.setItem(COLUMN_STORE, JSON.stringify(next)); } catch { /* 存不下时只在本次有效 */ } };
  const endResize = useRef<(() => void) | null>(null);
  useEffect(() => () => endResize.current?.(), []);

  const resizeColumn = (event: MouseEvent<HTMLElement>, key: ColumnKey) => {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const resize = columnBoundary(handle, key, widths);
    if (!resize) return;
    event.preventDefault(); event.stopPropagation();
    endResize.current?.();
    const startX = event.clientX;
    let latest = widths;
    const move = (next: globalThis.MouseEvent) => {
      latest = resize(next.clientX - startX);
      setWidths(latest);
    };
    const end = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", end);
      window.removeEventListener("blur", end);
      window.removeEventListener("resize", end);
      document.body.classList.remove("dk-resizing");
      delete handle.dataset.resizing;
      endResize.current = null;
      if (latest !== widths) save(latest);
    };
    endResize.current = end;
    handle.dataset.resizing = "true";
    document.body.classList.add("dk-resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    window.addEventListener("blur", end);
    window.addEventListener("resize", end);
  };
  const nudgeColumn = (handle: HTMLElement, key: ColumnKey, offset: number) => {
    const next = columnBoundary(handle, key, widths)?.(offset);
    if (next && next !== widths) { setWidths(next); save(next); }
  };
  const resetColumn = (handle: HTMLElement, key: ColumnKey) => {
    const left = previousVisibleColumn(handle)?.dataset.column as ColumnKey | "name" | undefined;
    const next = { ...widths, [key]: COLUMN_DEFAULTS[key], ...(left && left !== "name" ? { [left]: COLUMN_DEFAULTS[left] } : {}) };
    setWidths(next);
    save(next);
  };
  return { widths, resizeColumn, nudgeColumn, resetColumn };
}

/** 列表里的图标：有封面的文件（图片、视频、音乐）显示小封面，其余显示类型图标。 */
function RowIcon({ entry, kind }: { entry: Entry; kind: FileKind }) {
  return <TypeIcon reuse kind={kind} cover={entry.kind === "file" ? rowCover(entry.file) : undefined} />;
}

const rowId = (key: string) => `dk-item-${encodeURIComponent(key)}`;

function gridColumns(node: HTMLElement | null) {
  const grid = node?.querySelector<HTMLElement>(".dk-grid");
  if (!grid) return 1;
  return Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length);
}

type ItemHandlers = {
  locate: (entry: Entry) => void; toggle: (entry: Entry, range: boolean) => void;
  open: (entry: Entry) => void; onOpenFolder: (prefix: string) => void;
  contextMenu: (entry: Entry, point: { x: number; y: number }) => void;
  dragStart: (event: DragEvent, entry: Entry) => void; folderDragOver: (event: DragEvent, entry: Entry) => void;
  folderDrop: (event: DragEvent, entry: Entry) => void; leave: (entry: Entry) => void;
};
type ItemProps = { menuOpen: boolean; position: number; total: number; entry: Entry; selected: boolean; active: boolean; target: boolean;
  local: LocalState | undefined; unavailable: boolean; where?: string; actions: { current: ItemHandlers } };
const itemEvents = ({ entry, actions }: ItemProps) => ({
  "data-key": entry.key, draggable: true,
  onMouseDown: (event: MouseEvent) => {
    if (event.button === 0 && !(event.target as Element).closest("button, a, input, label")) actions.current.locate(entry);
  },
  onDoubleClick: () => actions.current.open(entry),
  onContextMenu: (event: MouseEvent) => { event.preventDefault(); actions.current.contextMenu(entry, { x: event.clientX, y: event.clientY }); },
  onDragStart: (event: DragEvent) => actions.current.dragStart(event, entry),
  onDragOver: (event: DragEvent) => actions.current.folderDragOver(event, entry),
  onDragLeave: () => actions.current.leave(entry),
  onDrop: (event: DragEvent) => actions.current.folderDrop(event, entry),
});

function ShareFlag({ entry }: { entry: Entry }) {
  const item = entry.kind === "file" ? entry.file : entry.share;
  if (!item?.public_token || api.isPrivatePath(entry.key)) return null;
  const expired = shareHasExpired(item);
  const label = expired ? "分享已过期" : item.public_has_password ? "已分享，需要访问密码" : "已分享";
  return <span className={`dk-flag ${expired ? "is-expired" : "is-public"}`} role="img" aria-label={label} title={label}>
    <Icon name={expired ? "clock" : item.public_has_password ? "lock" : "globe"} size={13} />
  </span>;
}

const Row = memo(function Row(props: ItemProps) {
  const { entry, selected, target } = props;
  const kind = entryKind(entry);
  const file = entry.kind === "file" ? entry.file : null;
  const size = file ? file.size : entry.kind === "folder" ? entry.size : undefined;
  return <div id={rowId(entry.key)} className={`dk-row${selected ? " is-selected" : ""}${props.active ? " is-keyboard-target" : ""}${props.menuOpen ? " is-menu-target" : ""}${target ? " is-drop-target" : ""}${props.unavailable ? " is-unavailable" : ""}`} title={props.unavailable ? "离线时无法打开（仅云端）" : undefined} role="row" aria-rowindex={props.position + 1} aria-selected={selected} {...itemEvents(props)}>
    <span className="dk-col-check" role="gridcell"><SelectCheck selected={selected} name={entryName(entry)} onToggle={range => props.actions.current.toggle(entry, range)} /></span>
    <span className="dk-col-name" role="gridcell">
      <span className="dk-glyph"><RowIcon entry={entry} kind={kind} /></span>
      <span className="dk-name" title={entryName(entry)}>{file ? <GridName name={entryName(entry)} /> : entryName(entry)}</span>
      <ShareFlag entry={entry} />
      {file?.starred_at && <span className="dk-flag is-star" role="img" aria-label="已收藏" title="已收藏"><Icon name="star" size={12} filled /></span>}
      {entry.kind === "folder" && <SyncFlag folder={entry.key} />}
    </span>
    <span className="dk-col-date" role="gridcell" title={formatDateTime(file?.modified_at ?? (entry.kind === "folder" ? entry.modified : null))}>{formatWhen(file?.modified_at ?? (entry.kind === "folder" ? entry.modified : null))}</span>
    <span className="dk-col-size" role="gridcell">{size == null ? "—" : formatBytes(size)}</span>
    {props.where !== undefined
      ? <span className="dk-col-kind dk-col-where" role="gridcell"><button type="button" title={`打开「${api.privatePathLabel(props.where)}」`}
        onClick={event => { event.stopPropagation(); props.actions.current.onOpenFolder(props.where!); }} onDoubleClick={event => event.stopPropagation()}>{!props.where ? "全部文件" : props.where === api.PRIVATE_PREFIX ? "私密空间" : baseName(props.where)}</button></span>
      : <span className="dk-col-kind" role="gridcell">{kindLabel(kind)}</span>}
    {localAvailable && <span className="dk-col-local" role="gridcell"><LocalBadge state={props.local} folder={entry.kind === "folder"} /></span>}
  </div>;
});

const GridItem = memo(function GridItem(props: ItemProps & { gridSize?: number }) {
  const { entry, selected, target } = props;
  const kind = entryKind(entry);
  const file = entry.kind === "file" ? entry.file : null;
  const thumb = file ? api.fileThumbnail(file) : undefined;
  const grid = file ? api.fileThumbnail(file, "grid") : undefined;
  const small = (grid !== thumb ? recentCover(thumb) : undefined) ?? compactCover(grid) ?? compactCover(thumb);
  const fallbackIcon = <TypeIcon kind={kind} size="grid" />;
  const previews = entry.kind === "folder" ? entry.previews : undefined;
  return <div id={rowId(entry.key)} className={`dk-tile${selected ? " is-selected" : ""}${props.active ? " is-keyboard-target" : ""}${props.menuOpen ? " is-menu-target" : ""}${target ? " is-drop-target" : ""}${props.unavailable ? " is-unavailable" : ""}`} title={props.unavailable ? "离线时无法打开（仅云端）" : undefined} role="option" aria-posinset={props.position} aria-setsize={props.total} aria-selected={selected} {...itemEvents(props)}>
    <div className="dk-tile-cover">
      {grid ? <FileThumbnail kind={kind} url={grid} cache={gridCovers} placeholder={small} fallbackIcon={fallbackIcon} /> : previews?.length ? <FolderCover previews={previews} size={props.gridSize} /> : fallbackIcon}
      <ShareFlag entry={entry} />
      {entry.kind === "folder" && <SyncFlag folder={entry.key} />}
      {props.local?.state !== "cloud" && <LocalBadge state={props.local} folder={entry.kind === "folder"} overlay />}
      <SelectCheck selected={selected} name={entryName(entry)} onToggle={range => props.actions.current.toggle(entry, range)} />
    </div>
    <span className="dk-tile-name" title={entryName(entry)}>{file ? <GridName name={entryName(entry)} /> : entryName(entry)}</span>
    <span className="dk-tile-meta">{file ? formatBytes(file.size) : formatWhen(entry.kind === "folder" ? entry.modified : null)}</span>
  </div>;
});
