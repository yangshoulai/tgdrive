/**
 * 桌面端文件浏览（docs/desktop-client-design.md §5.3–5.4，desktop/DESIGN.md「列表」「网格」）。
 * 单击定位、双击打开、勾选多选、方向键移动、空格快速查看、回车重命名、⌘⌫ 移到回收站、
 * 右键打开文件操作菜单。数据接口与网页端相同；重命名、移动沿用网页端的弹窗。
 */
import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, parentPath, shareHasExpired } from "../files";
import { type PreviewPlayback } from "../preview-modal";
import { Checkbox, EmptyState, Icon, Menu, SkeletonCards, SkeletonRows, toast, type IconName } from "../ui";
import { isArchive } from "../user/archive-name";
import { useFilesBridge } from "../user/assistant-bridge";
import { pinFolder, unpinFolder } from "../user/favorites";
import { useLibraryPolicyEditor } from "../user/library-policy";
import { useAddToPlaylist } from "../user/playlists";
import { usePreview } from "../user/preview-host";
import { coverFields, useThumbnailBackfill } from "../user/thumbnail-backfill";
import { DirectoryFilter, emptyFilter, filterDirectory, useFilterShortcut } from "./directory-filter";
import { entryMenu, shareTarget, withShare } from "./file-actions";
import { useColumnWidths } from "./file-columns";
import { FileDialogs, type FileDialog } from "./file-dialogs";
import { DRAG_TYPE, MOVE_EVENT, SORT_KEY, draggedKeys, entryName, readSort, sortEntries, type Entry, type FileSource, type FolderStats, type Sort, type SortKey, type ViewMode } from "./file-entries";
import { useListing } from "./file-listing";
import { useFileMenu } from "./file-menu";
import { GridItem, Row, gridColumns, rowId, type ItemHandlers, type ItemProps } from "./file-rows";
import { useFileViewport } from "./file-viewport";
import { folderMemory, rememberFolder } from "./folder-memory";
import type { IndexInvoke } from "./index-info";
import { listKeyTarget } from "./list-select";
import { localAvailable, runLocalAction, useLocalStates } from "./local";
import { copyExternalLink, isDesktopShell, isMac, keyHint, localStore, platform, tesseraLink, useOnline, writeClipboard } from "./native";
import { Organize, type Change, type OrganizeTool } from "./organize";
import { QuickLook } from "./quicklook";
import { downloadEntries, openWithApp } from "./transfers";

/** 一次移到回收站的项目达到这个数量时先确认。 */
const TRASH_CONFIRM_COUNT = 5;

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
  indexActions?: { onSearch: (request: { root?: string; similar?: string }) => void; onKnowledge?: (folder: string) => void; /** 查询文件与文件夹的索引状态。 */ info?: IndexInvoke };
  onChanged: () => void;
}) {
  const [localRefresh, setLocalRefresh] = useState(0);
  const { entries, setEntries, cursor, reading, loading, loadingMore, moreFailed, error, load, loadMore, current: listingCurrent } = useListing({
    prefix, source, revision,
    refreshing: setLocalRefresh,
    reset: () => { setCovers(new Map()); setSelected(new Set()); setLead(null); setAnchor(null); },
    // 用户可能已在本机目录记录中勾选或定位。网络结果到达时只移除已经不存在的项目。
    loaded: keys => {
      setSelected(current => current.size ? new Set([...current].filter(key => keys.has(key))) : current);
      setLead(current => current && keys.has(current) ? current : null);
      setAnchor(current => current && keys.has(current) ? current : null);
    },
  });
  // 私密空间：不提供分享与 Tessera 链接（私密文件不能公开，链接也不指向私密区）。
  const privateSpace = api.isPrivatePath(prefix);
  const [organize, setOrganize] = useState<{ tool: OrganizeTool; files: api.FileItem[]; folder: string }>();
  const existingNames = useMemo(() => organize?.tool === "batch" ? entries.map(entry => entry.key) : [], [organize, entries]);
  const changes = journal?.entries ?? [];
  const remember = (entry: Change) => journal?.update(old => [entry, ...old].slice(0,20));
  const forget = (entry: Change) => journal?.update(old => old.filter(item => item !== entry));
  useEffect(() => { setOrganize(undefined); }, [prefix, source?.id]);
  // 与网页端相同的批量操作：压缩、解压、公开分享、加入歌单、媒体库收录、移入或移出私密空间。
  const playlistAdding = useAddToPlaylist();
  const libraryPolicy = useLibraryPolicyEditor();
  const sortStore = source ? `${SORT_KEY}:${source.id}` : SORT_KEY;
  const [sort, setSortState] = useState(() => readSort(sortStore, source?.sort));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lead, setLead] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  // 同一时间只打开一个弹窗。异步操作结束时只关闭自己的那个。
  const [dialog, setDialog] = useState<FileDialog | null>(null);
  const closeDialog = (kind: FileDialog["kind"]) => setDialog(current => current?.kind === kind ? null : current);
  const [quick, setQuick] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragging = useRef<string[] | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const menu = useFileMenu(surface, "files");
  const preview = usePreview();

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
  const local = useLocalStates(stateTargets, localRefresh);
  // 文件夹不淡化：去过的文件夹离线时也能浏览（目录记录）。
  const offlineOnly = (key: string) => !online && !key.endsWith("/") && local[key]?.state === "cloud";

  useLayoutEffect(() => {
    menu.reset();
    const area = surface.current;
    area?.closest(".dk-content")?.scrollTo(0, 0);
    area?.focus({ preventScroll: true });
  }, [load]);
  // 应用菜单「文件 → 新建文件夹」（⇧⌘N）：只有文件夹视图响应，平铺集合没有当前文件夹。
  useEffect(() => {
    const newFolder = () => { if (!source && surface.current?.isConnected) setDialog({ kind: "folder" }); };
    window.addEventListener("tessera:new-folder", newFolder);
    return () => window.removeEventListener("tessera:new-folder", newFolder);
  }, [source]);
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
  useEffect(() => {
    if (!source && !loading && !error && !cursor && !moreFailed && listingCurrent() && (!privateSpace || api.getPrivateAccess())) {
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

  const files = useMemo(() => sorted.flatMap(entry => entry.kind === "file" ? [entry.file] : []), [sorted]);
  const openPreview = useCallback((file: api.FileItem) => {
    if (offlineOnly(file.key)) { toast.info("离线时无法打开仅云端的文件，联网后再试"); return; }
    preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: files, poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file),
      onShare: api.isPrivatePath(file.key) ? undefined : item => setDialog({ kind: "share", file: item }), onPlaybackActivity: onPlayback });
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
  /** 从 anchor（没有时从定位处）到这一项全部勾选，替换原来的勾选：Shift 点按与 Shift+方向键。 */
  function extendTo(key: string) {
    const from = index.get(anchor ?? "") ?? index.get(lead ?? "") ?? index.get(key), to = index.get(key);
    if (from === undefined || to === undefined) return;
    if (anchor === null || !index.has(anchor)) setAnchor(sorted[from].key);
    setSelected(new Set(sorted.slice(Math.min(from, to), Math.max(from, to) + 1).map(item => item.key)));
    setLead(key);
  }
  function focusOn(key: string) { setLead(key); }
  /** 按下行或封面：只定位；⌘（Windows 为 Ctrl）追加或取消勾选，Shift 从起点勾选一段。 */
  function locate(entry: Entry, event: MouseEvent) {
    surface.current?.focus({ preventScroll: true });
    if (platform === "mac" ? event.metaKey : event.ctrlKey) { toggle(entry); return; }
    if (event.shiftKey) { event.preventDefault(); extendTo(entry.key); return; }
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
    // move：拖进文件夹、路径栏移动；link：拖到侧栏「常用文件夹」固定。少了 link，浏览器会直接取消那里的放下。
    event.dataTransfer.effectAllowed = "linkMove";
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
      const message = targets.length === 1 ? `已将「${entryName(targets[0])}」移到回收站` : `已将 ${targets.length} 项移到回收站`;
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
    if (targets.length >= TRASH_CONFIRM_COUNT || targets.some(target => target.kind === "folder")) setDialog({ kind: "trash", targets }); else void trash(targets);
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
      closeDialog("move"); setSelected(new Set());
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
    const { items, single, share, external, files, audio, remuxable, multiVolume } = entryMenu(targets, {
      privateSpace, source, externalFolder, online, local, journal: Boolean(journal), canAsk: Boolean(onAsk), indexed: Boolean(indexActions), knowledge: Boolean(indexActions?.onKnowledge), readable: !loading && !error });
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
        case "rename": if (single) setDialog({ kind: "rename", entry: single }); break;
        case "move": setDialog({ kind: "move", targets }); break;
        case "edit-info": if (single?.kind === "file") setDialog({ kind: "edit-info", file: single.file }); break;
        case "edit-image": if (single?.kind === "file") setDialog({ kind: "edit-image", file: single.file }); break;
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
          setDialog({ kind: "info", targets: targets.length ? targets : [{ kind: "folder", key: prefix }] });
          break;
        case "share": if (share) setDialog({ kind: "share", file: share }); break;
        case "copy": case "browser": {
          if (!share?.public_token) break;
          if (shareHasExpired(share)) { toast.info("分享已过期，请在分享设置中调整有效期"); break; }
          const link = api.publicLinks(share.public_token, baseName(share.key)).page;
          if (choice === "browser") window.open(link, "_blank", "noopener,noreferrer");
          else void writeClipboard(link).then(() => toast.success("已复制分享链接")).catch(() => toast.error("无法复制，请在分享设置中手动复制链接"));
          break;
        }
        case "revoke": if (share?.public_token) setDialog({ kind: "revoke", file: share }); break;
        case "public": case "unpublic": void bulkPublic(files, choice === "public"); break;
        case "extract":
          if (single?.kind === "file" && isArchive(single.file)) setDialog({ kind: "extract", file: single.file });
          else if (multiVolume) setDialog({ kind: "extract", file: files.find(file => api.archiveVolumeName(file.key)?.first) ?? files[0], volumes: files.map(file => file.key) });
          break;
        case "compress": setDialog({ kind: "compress", keys: targets.map(target => target.key) }); break;
        case "playlist": playlistAdding.open(audio); break;
        case "library": libraryPolicy.open(targets.map(target => target.key)); break;
        case "private": setDialog({ kind: "private", targets }); break;
        case "trash": requestTrash(targets); break;
        case "remux": setDialog({ kind: "remux", files: remuxable }); break;
        case "new-folder": setDialog({ kind: "folder" }); break;
        case "refresh": void load(true); break;
        case "local:keep": case "local:release": case "local:remove": void runLocalAction(choice, targets); break;
      }
    };
    menu.show(items, choose, { target: entry?.key, rowId: entry && rowId(entry.key), point });
  }

  const typed = useRef({ text: "", at: 0 });
  /** 连续输入拼成名称开头；只按同一个字母时在以它开头的项目间轮换。 */
  function typeAhead(letter: string, from: number): number | null {
    const now = performance.now(), state = typed.current, char = letter.toLocaleLowerCase();
    const text = now - state.at > 900 ? char : state.text + char;
    typed.current = { text, at: now };
    const repeated = [...text].every(item => item === char), wanted = repeated ? char : text;
    const start = repeated ? from + 1 : Math.max(from, 0);
    for (let step = 0; step < sorted.length; step++) {
      const at = (start + step) % sorted.length;
      if (entryName(sorted[at]).toLocaleLowerCase().startsWith(wanted)) return at;
    }
    return null;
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
      if (event.shiftKey) extendTo(next.key); else focusOn(next.key);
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
      if (platform === "mac") setDialog({ kind: "rename", entry: leadEntry }); else open(leadEntry);
      return;
    }
    if (event.key === "F2" && leadEntry) { event.preventDefault(); setDialog({ kind: "rename", entry: leadEntry }); return; }
    if ((mod && event.key === "Backspace") || event.key === "Delete") { event.preventDefault(); if (targets.length) requestTrash(targets); return; }
    // 直接输入名称开头定位（与访达、资源管理器一致），停顿后重新开始。
    if (!mod && !event.altKey && event.key.length === 1 && event.key !== " " && !event.nativeEvent.isComposing) {
      const hit = typeAhead(event.key, current);
      if (hit !== null) { event.preventDefault(); focusOn(sorted[hit].key); revealKey(sorted[hit].key); }
    }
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
    if (!quickFile || !localStore || files.length < 2) return;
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
  const selectedShare = shareTarget(selectedEntries.length === 1 ? selectedEntries[0] : null, privateSpace);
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
      onClick={() => setDialog({ kind: "share", file: selectedShare })}><Icon name="share" size={15} /><span>{shareLabel}</span></button>}
    <button type="button" className="dk-button is-sm is-ghost" aria-label="移动" title="移动" onClick={() => setDialog({ kind: "move", targets: selectedEntries })}><Icon name="move" size={15} /><span>移动</span></button>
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
        <button type="button" className="dk-button" onClick={() => setDialog({ kind: "folder" })}><Icon name="folderPlus" size={14} />新建文件夹</button>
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
  const sortOptions: [SortKey, string, IconName][] = [["name", "名称", "fileText"], ["modified", "修改时间", "clock"], ["size", "大小", "hardDrive"], source ? ["where", "位置", "folder"] : ["kind", "类型", "gridView"]];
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
        <Icon name="filter" size={16} />
      </button>}
      <Menu label="排序" className="dk-sort" size="md" items={[
        ...sortOptions.map(([key, label, icon]) => ({ label, icon, checked: sort.key === key, onSelect: () => { if (sort.key !== key) chooseSort(key); } })),
        { label: "升序", icon: "arrowUp", divider: true, checked: !sort.desc, onSelect: () => setSort({ ...sort, desc: false }) },
        { label: "降序", icon: "arrowDown", checked: sort.desc, onSelect: () => setSort({ ...sort, desc: true }) },
      ]}><Icon name="sort" size={16} /></Menu>
      {!source && <div className="dk-folder-actions" role="group" aria-label="文件操作">
        {!privateSpace && <button type="button" className="dk-icon-button" aria-label="目录工具" aria-haspopup="menu" title="目录工具" onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect();
          contextMenu(null, { x: bounds.left, y: bounds.bottom });
        }}><Icon name="more" size={16} /></button>}
        <button type="button" className="dk-icon-button dk-new-folder" aria-label="新建文件夹" title="新建文件夹" onClick={() => setDialog({ kind: "folder" })}><Icon name="folderPlus" size={16} /></button>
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
    {organize && !source && !privateSpace && organize.folder === prefix && <Organize tool={organize.tool} files={listedFiles} targets={organize.files}
      existing={existingNames} history={changes} remember={remember} forget={forget}
      onClose={() => setOrganize(undefined)} onRefresh={() => { setSelected(new Set()); void load(true); onChanged(); }}
      select={keys => { setOrganize(undefined); setFilter(emptyFilter); setSelected(new Set(keys)); setLead(keys[0]); setAnchor(keys[0]); }} />}
    {quickFile && <QuickLook file={quickFile} position={[files.indexOf(quickFile) + 1, files.length]} onClose={() => setQuick(null)}
      onOpen={file => { setQuick(null); openPreview(file); }}
      onMove={delta => {
        const next = files[(files.indexOf(quickFile) + delta + files.length) % files.length];
        setQuick(next.key); focusOn(next.key);
        revealKey(next.key);
      }} />}
    {playlistAdding.dialog}
    {libraryPolicy.dialog}
    {dialog && <FileDialogs dialog={dialog} show={setDialog} close={closeDialog} prefix={prefix} entries={entries} local={local} privateSpace={privateSpace}
      indexInfo={indexActions?.info} remember={!source && !privateSpace && online ? remember : undefined}
      reload={() => load(true)} focusOn={focusOn} open={entry => { if (surface.current) open(entry); }} onAsk={onAsk && askSelected}
      move={move} trash={trash} shared={file => applyShares([file])} updatePreview={preview.update} onOpenFolder={onOpenFolder}
      onTransferred={() => { setSelected(new Set()); void load(true); onChanged(); }} />}
  </div>;
}
