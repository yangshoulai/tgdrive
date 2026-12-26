import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type DragEvent, type FormEvent, type MouseEvent } from "react";
import { comparePath, useDirectory, mergeFilePages, reconcileFilePage } from "../pagination";
import { DestinationPicker, FolderPicker } from "./folders";
import { BRAND } from "../brand";
import * as api from "../api";
import { cacheFileId, type CacheFile } from "../cache-client";

import { isArchive } from "./archive-name";
import { FileFilters, FileSortSelect, FileThumbnail, FileTile, FileVisual, FolderCover, loadedPlaceholder, ShareDialog, SortHeader, baseName, getFileKind, kindLabel, parentPath, sharePageAvailable, type CacheFilter, type EntryFilter, type FileSort } from "../files";
import { generateLoadedThumbnails, svgThumbnails, thumbnailsFromImage, videoPreviewThumbnails, type ThumbnailResult } from "../thumbnails";

import { LoadingState, type IconName, BackToTop, Notice, ButtonLink, Badge, Button, Checkbox, ConfirmDialog, ContextMenu, EmptyState, Field, Icon, IconButton, IS_MAC, Menu, menuSections, Modal, SearchInput, Segmented, SkeletonCards, SkeletonRows, copyText, downloadFile, formatBytes, formatFileDate as formatDate, formatDateTime, isShortcutControl, useDocumentTitle, type MenuItem } from "../ui";

import { type UploadQueue } from "./uploads";
import { UploadPicker, droppedUploadFiles, uploadFiles, type UploadFile } from "./upload-selection";
import { PrivateTransferDialog } from "./private-access";
import type { PreviewPlayback } from "../preview-modal";
import { usePrivateToast } from "./private-session";
import { usePreview } from "./preview-host";
import { CacheFileMenu, FileCacheStatus, cacheMenuItems, cacheSelection, useCurrentCacheQueue, useDirectoryCacheIndex, useFileCacheQueue } from "./cache";
import { coverFields, useThumbnailBackfill, useVisibleCoverPriority } from "./thumbnail-backfill";
import { favoriteIcon, favoriteMenuItem, useFavorites } from "./favorites";
import { useFilesBridge } from "./assistant-bridge";
import { useAddToPlaylist } from "./playlists";
import { useLibraryPolicyEditor } from "./library-policy";
import { FolderStatsDialog, FileDropDialog, MetadataEditor, ExtractDialog, CompressDialog, ImageEditorDialog, ShortcutsDialog, UploadDialog } from "./dialogs";
import { Blocks, type BlocksHandle } from "../virtual-blocks";
import { rootLabel } from "./root-label";

const entryKey = (entry: { key: string }) => entry.key;

/* ---------- 文件 ---------- */

export type Entry = { kind: "folder"; key: string; size?: number; modified?: number | null; previews?: api.FileItem[]; share?: api.FileItem }
  | { kind: "file"; key: string; file: api.FileItem };

/** 隐式文件夹可能没有目录标记。只在打开分享弹框时补齐展示字段，保留路径末尾的斜杠。 */
export const folderShareItem = (key: string, shared?: api.FileItem): api.FileItem =>
  shared ?? { key, size: 0, etag: "", content_type: "application/x-directory", modified_at: 0 };

/** 标签把留白也纳入勾选区域，原生复选框仍可通过键盘操作。 */
function FileCheckbox({ className, ...props }: ComponentProps<typeof Checkbox> & { className?: string }) {
  return <label className={className ? `file-checkbox ${className}` : "file-checkbox"} onClick={event => event.stopPropagation()}><Checkbox {...props} /></label>;
}

/** 文件夹大小：未统计时留空，没有内容时写“空”，不显示生硬的“0 B”或“—”。 */
const folderSize = (size?: number) => size == null ? "" : size === 0 ? "空" : formatBytes(size);
const DELETE_KEY = IS_MAC ? "⌘⌫" : "Del";
/** 图标上已经印了格式标签（PDF、DOC…）的类型，网格卡片不再重复显示扩展名。 */
const LABELLED_KINDS = new Set(["pdf", "document", "spreadsheet", "presentation"]);

const SEARCH_PAGES = 5;
/** 空白处右键菜单用的特殊键（不会与真实路径冲突）。 */
const BACKGROUND = "\u0000background";
/** 可以新建的文本文件；新增类型时在这里加一项。 */
const NEW_FILES = {
  markdown: { label: "Markdown 文件", description: "可预览排版的 .md 文档", name: "未命名.md", extension: ".md", type: "text/markdown; charset=utf-8" },
  text: { label: "文本文件", description: "纯文本 .txt", name: "未命名.txt", extension: ".txt", type: "text/plain; charset=utf-8" },
} as const;
type NewFileKind = keyof typeof NEW_FILES;
/** 当前目录里不重名的默认文件名：「未命名.md」已存在时依次用「未命名 (2).md」……。 */
function freeName(name: string, taken: Set<string>) {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf("."), stem = name.slice(0, dot), extension = name.slice(dot);
  for (let index = 2; ; index++) if (!taken.has(`${stem} (${index})${extension}`)) return `${stem} (${index})${extension}`;
}
const COLLATOR = new Intl.Collator("zh-CN", { numeric: true });
const directoryMemory = new Map<string, { page: api.ListPage; expires: number }>();
const directoryCount = (page: api.ListPage) => page.objects.length + page.common_prefixes.length;
let directoryGeneration = 0;
const clearDirectoryMemory = () => { directoryGeneration++; directoryMemory.clear(); };
if (typeof window !== "undefined") {
  for (const event of ["tessera:logout", "tgdrive:session-expired", "tessera:files-mutated", "tessera:files-added", "tessera:downloads-completed", api.FILE_UPDATED_EVENT]) {
    window.addEventListener(event, clearDirectoryMemory);
  }
}

export function FilesView({ session, prefix, onOpenFolder, onChanged, uploads, uploadRevision, onPlayback, incoming, onIncomingTaken, pageTitle, folderOptions, archiveShortcuts }: { session: api.Session; prefix: string; onOpenFolder: (prefix: string) => void; onChanged: () => void; uploads: UploadQueue; uploadRevision: number; onPlayback?: (state: PreviewPlayback) => void;
  pageTitle?: string; folderOptions?: { triggerId: string; items: MenuItem[] }; archiveShortcuts?: boolean;
  /** 外部转交来的待上传文件（抓取脚本转交到私密空间），打开上传对话框确认后交给上传队列。 */
  incoming?: File[] | null; onIncomingTaken?: () => void }) {
  const privateSpace = api.isPrivatePath(prefix);
  const notify = usePrivateToast(privateSpace);
  useFavorites(); // 文件夹菜单的「固定到侧栏／从侧栏移除」随收藏变化
  const root = privateSpace ? api.PRIVATE_PREFIX : "";
  const rootName = privateSpace ? "私密空间" : "我的文件";
  const recentArchiveKey = archiveShortcuts && !privateSpace ? `tessera:inbox-archive:last:${session.bucket_id ?? ""}:${session.username}` : undefined;
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "public">("all");
  const [entryFilter, setEntryFilter] = useState<EntryFilter>("all");
  const [cacheFilter, setCacheFilter] = useState<CacheFilter>("");
  // 本机缓存筛选读的是 CacheTasksProvider 统一维护的缓存索引，不逐个文件查询。
  const directoryCache = useDirectoryCacheIndex(Boolean(cacheFilter));
  const getCacheQueue = useCurrentCacheQueue();
  const cacheFilterReady = Boolean(directoryCache?.available && (!privateSpace || directoryCache.privateReady));
  const cachedIndex = cacheFilter && cacheFilterReady ? directoryCache?.cached : null;
  const [kind, setKind] = useState<api.KindFilter>("");
  const [layout, setLayout] = useState<"list" | "grid">(() => (localStorage.getItem("tgdrive:layout") as "list" | "grid") || "list");
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  // 默认按名称升序（数字按大小比较）；用户切换的排序在切换目录后保留。
  const [sort, setSort] = useState<FileSort>({ key: "name", desc: false });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const preview = usePreview();
  const libraryPolicy = useLibraryPolicyEditor();
  const [sharing, setSharing] = useState<api.FileItem | null>(null);
  const [fileDropPath, setFileDropPath] = useState<string | null>(null);
  const [metadataEditing, setMetadataEditing] = useState<api.FileItem | null>(null);
  const [extracting, setExtracting] = useState<{ file: api.FileItem; picks?: string[]; volumes?: string[] } | null>(null);
  const [compressing, setCompressing] = useState<string[] | null>(null);
  const [editingImage, setEditingImage] = useState<api.FileItem | null>(null);
  const [renaming, setRenaming] = useState<Entry | null>(null);
  const [transferring, setTransferring] = useState<Entry[] | null>(null);
  const [moving, setMoving] = useState<Entry[] | null>(null);
  // 拖放移动多项或含文件夹、批量删除较多项目或含文件夹时，先确认再执行。
  const [dragMove, setDragMove] = useState<{ targets: Entry[]; dest: string } | null>(null);
  const [trashing, setTrashing] = useState<Entry[] | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  /** 键盘焦点所在的项目（方向键移动）；与勾选状态分开，和桌面文件管理器一致。 */
  const [cursor, setCursor] = useState<string | null>(null);
  const [context, setContext] = useState<{ x: number; y: number; key: string } | null>(null);
  /** 新建文本文件的对话框：Markdown 或纯文本。 */
  const [newFile, setNewFile] = useState<NewFileKind | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [statsFor, setStatsFor] = useState<{ prefix: string; title: string } | null>(null);
  const [folderCache, setFolderCache] = useState<{ prefixes: string[]; files: CacheFile[] } | null>(null);
  const surface = useRef<HTMLElement>(null);
  const viewActions = useRef<HTMLDivElement>(null);
  const dragKeys = useRef<string[]>([]);
  const [folderOpen, setFolderOpen] = useState(false);
  const [pendingUpload, setPendingUpload] = useState<UploadFile[] | null>(null);
  useEffect(() => { if (incoming?.length) { startUpload(incoming); onIncomingTaken?.(); } }, [incoming, onIncomingTaken]);
  const [dragging, setDragging] = useState(false);
  const [readingUpload, setReadingUpload] = useState(false);
  const uploadReadVersion = useRef(0);
  useEffect(() => { uploadReadVersion.current++; setReadingUpload(false); return () => { uploadReadVersion.current++; }; }, [prefix]);
  const lastUploadRevision = useRef(uploadRevision);
  const breadcrumbNav = useRef<HTMLElement>(null);
  const dragDepth = useRef(0);
  const name = prefix !== root ? baseName(prefix) : rootName;
  const heading = query ? `搜索「${query}」` : pageTitle ?? name;
  useDocumentTitle(`${heading} · ${BRAND}`);

  const fetchPage = useCallback((cursor: string | null, signal: AbortSignal, progress?: (count: number) => void) => query
    // 在当前文件夹及其子文件夹里搜索；在根目录时就是整个空间。
    ? api.searchFiles(query, cursor ?? "", filter === "public", 200, root, kind, signal, prefix !== root ? prefix : "")
    : api.readDirectory(prefix, filter === "public", kind, signal, progress, layoutRef.current === "grid"), [prefix, query, filter, kind, root]);
  // 普通目录短时间内返回即见上次结果，继续从服务器读最新数据。搜索和私密目录按需读。
  const snapshot = useMemo(() => {
    if (privateSpace || query || filter !== "all" || kind) return undefined;
    const key = JSON.stringify([session.bucket_id, session.username, prefix]);
    return {
      read: () => {
        const previous = directoryMemory.get(key);
        if (previous && previous.expires > Date.now()) return previous.page;
        directoryMemory.delete(key);
      },
      save: (page: api.ListPage) => {
        directoryMemory.delete(key);
        if (directoryCount(page) > 10_000) return;
        directoryMemory.set(key, { page, expires: Date.now() + 60_000 });
        // 总项目数仍受原来的 24 × 1000 预算约束，大目录回访也能显示完整记录。
        let count = 0;
        for (const record of directoryMemory.values()) count += directoryCount(record.page);
        while (directoryMemory.size > 24 || count > 24_000) {
          const oldest = directoryMemory.keys().next().value!;
          count -= directoryCount(directoryMemory.get(oldest)!.page);
          directoryMemory.delete(oldest);
        }
      },
      clear: () => directoryMemory.delete(key),
      generation: () => directoryGeneration,
    };
  }, [privateSpace, query, filter, kind, session.bucket_id, session.username, prefix]);
  const pagination = useDirectory(fetchPage, query ? mergeFilePages : null, {
    maxPages: query ? SEARCH_PAGES : Infinity, reconcile: reconcileFilePage, snapshot, countBeforeSort: directoryCount,
  });
  const load = pagination.reload;
  /** 修改后的原地刷新：保留列表、滚动位置与选择，读完后整体替换；失败时保留原列表并提示。 */
  const refreshList = useCallback(() => pagination.refresh().then(message => { if (message) notify.error(message); }), [pagination.refresh, notify]);
  // 上传与离线下载完成后的后台刷新：静止 800 ms 后合并执行（最长等 3 秒），两次刷新至少相隔 3 秒；
  // 不显示刷新状态、不清空列表，未变化的行原地保留，避免批量任务逐个完成时列表持续闪动。
  const backgroundRefresh = useRef<{ timer?: number; since?: number; last?: number }>({});
  const quietRefresh = useRef(pagination.refresh);
  quietRefresh.current = pagination.refresh;
  const scheduleRefresh = useCallback(() => {
    const state = backgroundRefresh.current, now = Date.now();
    state.since ??= now;
    window.clearTimeout(state.timer);
    const due = Math.max(Math.min(now + 800, state.since + 3000), (state.last ?? 0) + 3000);
    state.timer = window.setTimeout(() => { state.since = undefined; state.last = Date.now(); void quietRefresh.current(true); }, Math.max(0, due - now));
  }, []);
  useEffect(() => {
    if (lastUploadRevision.current === uploadRevision) return;
    lastUploadRevision.current = uploadRevision;
    scheduleRefresh();
  }, [uploadRevision, scheduleRefresh]);
  // 离线下载完成：只有保存目录就是当前目录（或正在搜索）时才刷新。
  useEffect(() => {
    const completed = (event: Event) => {
      const detail = (event as CustomEvent<{ folders: string[]; all?: boolean }>).detail;
      // all：文件助手执行了改名、移动、删除等操作，影响的目录不确定，当前目录一律刷新。
      if (query || detail?.all || (detail?.folders ?? []).includes(prefix)) scheduleRefresh();
    };
    // 其他入口（如文件助手把附件保存到我的文件）写入文件后同样按目录判断。
    window.addEventListener("tessera:downloads-completed", completed);
    window.addEventListener("tessera:files-added", completed);
    return () => { window.removeEventListener("tessera:downloads-completed", completed); window.removeEventListener("tessera:files-added", completed); };
  }, [prefix, query, scheduleRefresh]);
  // 预览里保存了文本：所在目录正是当前目录（或正在搜索）时刷新，列表里的大小与修改时间随之更新。
  useEffect(() => {
    const updated = (event: Event) => {
      const key = (event as CustomEvent<api.FileItem>).detail.key;
      if (query || key.slice(0, key.lastIndexOf("/") + 1) === prefix) scheduleRefresh();
    };
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, updated);
  }, [prefix, query, scheduleRefresh]);
  useLayoutEffect(() => () => {
    window.clearTimeout(backgroundRefresh.current.timer);
    backgroundRefresh.current = {};
  }, [fetchPage]);
  const loading = pagination.loading;
  const loadError = pagination.error;
  const files = useMemo(() => (pagination.page?.objects ?? []).filter(item => !item.key.endsWith("/")), [pagination.page]);
  const folders = pagination.page?.common_prefixes ?? [];
  const publicFolders = pagination.page?.public_folders ?? {};
  const folderSizes = pagination.page?.folder_sizes ?? {};
  const folderModified = pagination.page?.folder_modified ?? {};
  const folderPreviews = pagination.page?.folder_previews ?? {};
  const previousLayout = useRef(layout);
  const previewRequest = useRef<string>();
  useEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = layout;
    if (layout !== "grid" || query || loading || !folders.length) return;
    const missing = folders.filter(path => !Object.prototype.hasOwnProperty.call(folderPreviews, path));
    if (!missing.length) return;
    const requestKey = prefix + "\n" + missing.join("\n");
    if (previewRequest.current === requestKey && previous === layout) return;
    previewRequest.current = requestKey;
    const controller = new AbortController();
    void (async () => {
      const received: Record<string, api.FileItem[]> = {};
      for (let index = 0; index < missing.length; index += 200) {
        if (controller.signal.aborted) return;
        const result = await api.folderPreviews(missing.slice(index, index + 200), controller.signal);
        Object.assign(received, result.folder_previews);
      }
      if (controller.signal.aborted) return;
      pagination.setPage(current => current && { ...current, folder_previews: { ...current.folder_previews, ...received } });
    })().catch(() => {
      if (previewRequest.current === requestKey) previewRequest.current = undefined;
    });
    return () => controller.abort();
  }, [layout, query, loading, prefix, folders, folderPreviews, pagination.setPage]);
  const setFiles = (update: (files: api.FileItem[]) => api.FileItem[]) => pagination.setPage(current => current && { ...current, objects: update(current.objects) });
  const setThumbnails = (file: Pick<api.FileItem, "key" | "etag">, result: string[]) => setFiles(current =>
    current.map(item => item.key === file.key && item.etag === file.etag ? { ...item, ...coverFields(result) } : item));
  // 预览打开时，把页面上最新的文件信息（补上的缩略图、覆盖后的新版本）同步给预览的当前文件与底部列表。
  useEffect(() => { preview.sync(files); }, [files, preview.sync]);
  const coverPriority = useVisibleCoverPriority(surface, files, layout);
  // 补封面：离线下载、机器人、接口写入的文件没有封面，由浏览器生成（thumbnail-backfill.ts）。
  useThumbnailBackfill(files, !loading, (file, variants) => setThumbnails(file, variants), fetchPage, coverPriority);
  const previewThumbnailAttempts = useRef(new Set<string>());
  function savePreviewThumbnail(item: api.FileItem, produce: (signal: AbortSignal) => Promise<ThumbnailResult>, force = false) {
    const identity = `${item.key}:${item.etag}`;
    if (previewThumbnailAttempts.current.has(identity)) return;
    previewThumbnailAttempts.current.add(identity);
    void generateLoadedThumbnails(item, produce, force).then(thumbnails => {
      if (thumbnails) { setThumbnails(item, thumbnails); scheduleRefresh(); }
    }).catch(() => undefined);
  }
  const setPublicFolders = (update: (items: Record<string, api.FileItem>) => Record<string, api.FileItem>) => pagination.setPage(current => current && { ...current, public_folders: update(current.public_folders ?? {}) });
  useLayoutEffect(() => { setSelected(new Set()); }, [fetchPage, entryFilter, cacheFilter]);
  // 切换目录：搜索与顶部筛选（全部／公开、文件夹／文件、文件类型、本机缓存）都回到默认，不把上一个目录的筛选带过去。
  useLayoutEffect(() => { setSearch(""); setQuery(""); setFilter("all"); setEntryFilter("all"); setKind(""); setCacheFilter(""); setFileDropPath(null); setCursor(null); }, [prefix]);
  useEffect(() => { localStorage.setItem("tgdrive:layout", layout); }, [layout]);
  useEffect(() => {
    // 深路径始终先展示当前位置；祖先目录仍可横向滚动或通过键盘访问。
    const nav = breadcrumbNav.current;
    if (!nav) return;
    const revealCurrent = () => { nav.scrollLeft = nav.scrollWidth; };
    revealCurrent();
    // 同时观察导航与其内容：字体加载完成或目录名变化只改变内容宽度，导航本身的尺寸不变。
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(nav);
    if (nav.firstElementChild) observer.observe(nav.firstElementChild);
    return () => observer.disconnect();
  }, [prefix, query]);

  const entries = useMemo<Entry[]>(() => {
    const direction = sort.desc ? -1 : 1;
    // 名称与类型先算好再排序：大目录有数千项，比较函数里重复解析会拖慢每次提交。
    const fileEntries = files
      .filter(file => filter === "all" || file.public_token)
      .filter(file => !cachedIndex || (cachedIndex.get(cacheFileId(file))?.complete === true) === (cacheFilter === "cached"))
      .map(file => ({ file, name: baseName(file.key), type: sort.key === "type" ? kindLabel(getFileKind(file.content_type, file.key)) : "" }))
      .sort((a, b) => {
        const name = COLLATOR.compare(a.name, b.name);
        const primary = sort.key === "size" ? a.file.size - b.file.size : sort.key === "modified" ? a.file.modified_at - b.file.modified_at
          : sort.key === "type" ? COLLATOR.compare(a.type, b.type) : name;
        return direction * (primary || name || comparePath(a.file.key, b.file.key));
      })
      .map(({ file }) => ({ kind: "file" as const, key: file.key, file }));
    const folderEntries = [...folders].filter(key => filter === "all" || publicFolders[key])
      .sort((a, b) => {
        const name = COLLATOR.compare(a, b) || comparePath(a, b);
        if (sort.key === "size") return direction * ((folderSizes[a] ?? 0) - (folderSizes[b] ?? 0)) || name;
        if (sort.key === "modified") return direction * ((folderModified[a] ?? 0) - (folderModified[b] ?? 0)) || name;
        return sort.key === "name" ? direction * name : name;
      })
      .map(key => ({ kind: "folder" as const, key, size: folderSizes[key], modified: folderModified[key] ?? null }));
    return [...(entryFilter === "file" ? [] : folderEntries), ...(entryFilter === "folder" ? [] : fileEntries)];
  }, [files, folders, publicFolders, folderSizes, folderModified, filter, sort, entryFilter, cacheFilter, cachedIndex]);
  useEffect(() => {
    if (loading || pagination.loadingMore || loadError) return;
    const keys = new Set(entries.map(entry => entry.key));
    setSelected(current => {
      const next = new Set([...current].filter(key => keys.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [entries, loading, pagination.loadingMore, loadError]);
  function openPreview(file: api.FileItem, startEditing = false) {
    // 打开文件时记录当前结果顺序作为播放列表；预览挂在应用外壳上，切换页面后继续播放。
    preview.open({ file, startEditing, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: entries.flatMap(entry => entry.kind === "file" ? [entry.file] : []),
      poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file), onPlaybackActivity: onPlayback,
      onShare: privateSpace ? undefined : item => { preview.update(item); setSharing(item); },
      onExtract: (item, picks) => setExtracting({ file: item, picks }),
      onEditImage: item => setEditingImage(item),
      onImageLoad: (image, item) => {
        // 预览过的图片顺便补上缩略图和封面图（例如通过 S3 上传、没有缩略图的图片），不必再下载一次原图。
        // 只在能补上缺少的规格时生成（阈值与 thumbnails.ts 的 renderSet 一致）：没有小图；原图超过 240px 却没有网格图或封面；
        // 原图超过 800px 却没有封面。旧版文件的 960px 封面可以代替网格图，不重复生成；矢量图跳过。
        const longest = Math.max(image.naturalWidth, image.naturalHeight), has = (variant: string) => item.thumbnails?.includes(variant);
        const missing = !has("thumb") || (longest > 240 && !has("grid") && !has("poster")) || (longest > 800 && !has("poster"));
        if (!missing) return;
        if (/\.svg$/i.test(item.key) || (item.content_type ?? "").includes("svg")) {
          // 矢量图由浏览器栅格化成封面（服务器不处理 SVG）；已有任何封面时不覆盖。
          if (!item.thumbnails?.length) savePreviewThumbnail(item, signal => svgThumbnails(image, signal));
          return;
        }
        savePreviewThumbnail(item, () => thumbnailsFromImage(image), Boolean(item.thumbnails?.length));
      },
      onVideoFrame: (video, item) => {
        // 预览只按范围读取内嵌封面，没有时交还生成权由后台截图，不把当前播放画面设为封面。
        if (item.thumbnails?.length || item.thumbnail_status === "unavailable" || previewThumbnailAttempts.current.has(`${item.key}:${item.etag}`)) return;
        const source = video.currentSrc;
        savePreviewThumbnail(item, signal => video.currentSrc === source ? videoPreviewThumbnails(video, item.size, signal) : Promise.resolve(null));
      },
    });
  }
  // 文件助手的浏览器工具读取当前目录、可见条目与选中状态（私密空间不登记）。
  // 私密空间也登记（prefix 带私密前缀），只有私密对话读取。
  useFilesBridge(!query, prefix, {
    ready: () => !loading && !pagination.loadingMore && !loadError && pagination.page !== null,
    visible: () => entries.slice(0, 200).map(entry => ({ key: entry.key, size: entry.kind === "file" ? entry.file.size : entry.size })),
    total: () => entries.length,
    selected: () => [...selected],
    select: keys => { const found = keys.filter(key => entries.some(entry => entry.key === key)); setSelected(new Set(found)); return found.length; },
    preview: key => { const entry = entries.find(item => item.key === key && item.kind === "file"); if (entry?.kind !== "file") return false; openPreview(entry.file); return true; },
  });
  const folderItem = (key: string) => folderShareItem(key, publicFolders[key]);
  const selectedEntries = entries.filter(entry => selected.has(entry.key));
  const selectionLabel = selectedEntries.length > 0 ? `已选 ${selectedEntries.length} 项` : "";
  const selectedFiles = selectedEntries.filter((entry): entry is Extract<Entry, { kind: "file" }> => entry.kind === "file");
  const selectedCacheFiles = selectedFiles.map(entry => entry.file);
  const selectionQueue = useFileCacheQueue(selectedCacheFiles);
  const downloadLimit = () => notify.error("一次最多打包 200 项，请减少选择，或直接下载整个文件夹");
  const selectionStarred = selectedFiles.length > 0 && selectedFiles.every(entry => entry.file.starred_at);
  const selectedAudio = selectedFiles.map(entry => entry.file).filter(file => getFileKind(file.content_type, file.key) === "audio");
  const selectedFile = selected.size === 1 ? selectedFiles[0]?.file : undefined;
  const selectedArchive = selectedFile && isArchive(selectedFile) ? selectedFile : undefined;
  const selectedVolumes = selectedFiles.map(entry => api.archiveVolumeName(entry.key));
  const volume = selectedVolumes[0];
  const canExtractVolumes = Boolean(volume && (volume.part || selectedFiles.length > 1) && selectedFiles.length === selected.size
    && selectedVolumes.every(part => part?.base === volume.base && part.style === volume.style));

  function extractSelection() {
    if (selectedArchive) {
      setExtracting({ file: selectedArchive });
      return;
    }
    if (!canExtractVolumes) return;
    const first = selectedFiles.find((_, index) => selectedVolumes[index]?.first) ?? selectedFiles[0];
    setExtracting({ file: first.file, volumes: selectedFiles.map(entry => entry.key) });
  }

  function toggleSelect(key: string, value: boolean) {
    setSelected(current => { const next = new Set(current); if (value) next.add(key); else next.delete(key); return next; });
  }
  function clearSelection() {
    if (document.activeElement?.closest(".file-selection-actions")) viewActions.current?.querySelector<HTMLElement>(".filter-more")?.focus({ preventScroll: true });
    setSelected(new Set());
  }
  function replaceFile(updated: api.FileItem) {
    if (updated.key.endsWith("/")) {
      setPublicFolders(current => {
        const next = { ...current };
        if (updated.public_token) next[updated.key] = updated; else delete next[updated.key];
        return next;
      });
      setSharing(current => current && current.key === updated.key ? { ...current, ...updated } : current);
      return;
    }
    setFiles(current => current.map(item => item.key === updated.key ? { ...item, ...updated } : item));
    setSharing(current => current && current.key === updated.key ? { ...current, ...updated } : current);
    preview.update(updated);
  }
  /** 加上或去掉星标（普通空间的文件），原地更新列表。 */
  async function star(targets: api.FileItem[], value: boolean) {
    const keys = new Set(targets.map(file => file.key));
    if (!keys.size) return;
    try {
      await api.setStarred([...keys], value);
      const now = Date.now() / 1000;
      setFiles(current => current.map(item => keys.has(item.key) ? { ...item, starred_at: value ? item.starred_at ?? now : undefined } : item));
      const label = keys.size === 1 ? `「${baseName(targets[0].key)}」` : `${keys.size} 个文件`;
      notify.success(value ? `已收藏${label}` : `已取消收藏${label}`);
    } catch (reason) { notify.error(api.errorMessage(reason, "收藏失败，请稍后重试")); }
  }
  const playlistAdding = useAddToPlaylist();
  async function bulkPublic(isPublic: boolean) {
    try {
      const result = await api.setPublic(selectedFiles.map(entry => entry.key), isPublic);
      result.objects.forEach(replaceFile);
      notify.success(isPublic ? `已公开 ${result.objects.length} 个文件` : `已取消公开 ${result.objects.length} 个文件`);
      setSelected(new Set()); onChanged();
    } catch (reason) { notify.error(api.errorMessage(reason, "更新分享设置失败，请稍后重试")); }
  }
  /** 删除即移到回收站（可恢复）：单个文件或少量文件直接执行并在提示中提供撤销；
   *  5 项及以上或包含文件夹时先确认，避免误按快捷键、误点菜单把整批内容移走。 */
  function requestTrash(targets: Entry[]) {
    if (!targets.length) return;
    if (targets.length >= TRASH_CONFIRM_COUNT || targets.some(target => target.kind === "folder")) setTrashing(targets);
    else void moveToTrash(targets);
  }
  async function moveToTrash(targets: Entry[]) {
    try {
      const { items } = await api.moveToTrash(targets.map(target => target.key));
      setSelected(new Set());
      await refreshList(); onChanged();
      notify.success(targets.length === 1 ? `已将「${baseName(targets[0].key)}」移到回收站` : `已将 ${targets.length} 项移到回收站`, {
        label: "撤销",
        onClick: () => void api.restoreTrash(items.map(item => item.id), root)
          .then(() => { notify.success("已撤销删除"); return refreshList(); }).then(onChanged)
          .catch(reason => notify.error(api.errorMessage(reason, "撤销失败，请稍后重试"))),
      });
    } catch (reason) { notify.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
  }
  function startUpload(list: FileList | File[] | null) {
    if (!list) return;
    uploadReadVersion.current++; setReadingUpload(false);
    try {
      const picked = uploadFiles(list);
      if (picked.length) setPendingUpload(picked);
      else notify.info("没有可上传的文件，空文件夹不会上传");
    } catch (reason) { notify.error(api.errorMessage(reason, "无法读取所选文件，请重新选择")); }
  }
  async function dropUpload(transfer: DataTransfer) {
    const version = ++uploadReadVersion.current;
    setReadingUpload(true);
    try {
      const picked = await droppedUploadFiles(transfer);
      if (version !== uploadReadVersion.current) return;
      if (picked.length) setPendingUpload(picked);
      else notify.info("没有可上传的文件，空文件夹不会上传");
    } catch (reason) { if (version === uploadReadVersion.current) notify.error(api.errorMessage(reason, "无法读取文件夹，请重新选择")); }
    finally { if (version === uploadReadVersion.current) setReadingUpload(false); }
  }
  /** 批量移动（每批最多 MOVE_BATCH_LIMIT 项，一次请求）；文件夹连同内容一起移动，公开链接随文件保留。 */
  async function moveEntries(targets: Entry[], dest: string, conflict: api.MoveConflict = "rename") {
    const items = targets.filter(target => canMoveInto(target, dest));
    if (!items.length) { notify.info("所选项目已经在这个文件夹中"); return false; }
    const destName = dest === root ? rootName : baseName(dest);
    let movedItems = 0, skippedFiles = 0, kept = 0;
    const failures: string[] = [];
    const undo: { from: string; to: string }[] = [];
    for (let start = 0; start < items.length; start += api.MOVE_BATCH_LIMIT) {
      const batch = items.slice(start, start + api.MOVE_BATCH_LIMIT);
      try {
        const result = await api.moveFiles(batch.map(target => ({ from: target.key, to: `${dest}${baseName(target.key)}${target.kind === "folder" ? "/" : ""}` })), conflict);
        for (const item of result.results) {
          if (item.error) failures.push(`${baseName(item.from)}：${item.error}`);
          else if ((item.moved ?? 0) > 0) {
            movedItems++;
            // 并入已有同名文件夹的项目不能整体移回（会带走目标里原有的内容），撤销时保留在新位置。
            if (item.to && !item.merged) undo.push({ from: item.to, to: item.from });
            else kept++;
          }
          skippedFiles += item.skipped ?? 0;
        }
      } catch (reason) {
        const message = api.errorMessage(reason, "移动失败，请稍后重试");
        failures.push(...batch.map(target => `${baseName(target.key)}：${message}`));
      }
    }
    if (movedItems) notify.success(`已将 ${movedItems} 项移动到「${destName}」${skippedFiles ? `，${skippedFiles} 个同名文件已跳过` : ""}`,
      undo.length ? { label: "撤销", onClick: () => void undoMove(undo, kept) } : undefined);
    else if (skippedFiles) notify.error(`「${destName}」中已有同名文件，未移动任何项目`);
    if (failures.length) notify.error(failures.length === 1 ? failures[0] : `${failures.length} 项移动失败：${failures[0]}`);
    setSelected(new Set());
    await refreshList();
    return movedItems > 0;
  }
  /** 把刚移动的项目移回原位置；原位置出现同名文件时跳过，不覆盖任何内容。 */
  async function undoMove(pairs: { from: string; to: string }[], kept: number) {
    let restored = 0, skipped = 0;
    const failures: string[] = [];
    try {
      for (let start = 0; start < pairs.length; start += api.MOVE_BATCH_LIMIT) {
        const result = await api.moveFiles(pairs.slice(start, start + api.MOVE_BATCH_LIMIT), "skip");
        for (const item of result.results) {
          if (item.error) failures.push(`${baseName(item.from)}：${item.error}`);
          else if ((item.moved ?? 0) > 0) restored++;
          skipped += item.skipped ?? 0;
        }
      }
    } catch (reason) { failures.push(api.errorMessage(reason, "撤销失败，请稍后重试")); }
    if (restored) notify.success(`已将 ${restored} 项移回原位置${skipped ? `，${skipped} 个文件因原位置已有同名文件留在新位置` : ""}${kept ? `；${kept} 个文件夹已与同名文件夹合并，请手动移回` : ""}`);
    if (failures.length) notify.error(failures.length === 1 ? `撤销失败：${failures[0]}` : `${failures.length} 项撤销失败：${failures[0]}`);
    setSelected(new Set());
    await refreshList(); onChanged();
  }
  function dragProps(entry: Entry) {
    return {
      draggable: true,
      onDragStart: (event: DragEvent) => {
        const keys = selected.has(entry.key) ? selectedEntries.map(item => item.key) : [entry.key];
        dragKeys.current = keys;
        event.dataTransfer.setData(INTERNAL_DRAG, JSON.stringify(keys));
        // move：拖进文件夹移动；link：拖到侧栏收藏固定文件夹。
        event.dataTransfer.effectAllowed = "linkMove";
      },
      onDragEnd: () => { dragKeys.current = []; setDropTarget(null); },
    };
  }
  /** 文件夹行、网格卡片和面包屑都可以作为拖放目标。 */
  function dropProps(dest: string) {
    const valid = () => {
      const dragged = entries.filter(entry => dragKeys.current.includes(entry.key));
      return dragged.length > 0 && dragged.some(entry => canMoveInto(entry, dest));
    };
    return {
      onDragOver: (event: DragEvent) => {
        if (!event.dataTransfer.types.includes(INTERNAL_DRAG) || !valid()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (dropTarget !== dest) setDropTarget(dest);
      },
      onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTarget(current => current === dest ? null : current); },
      onDrop: (event: DragEvent) => {
        if (!event.dataTransfer.types.includes(INTERNAL_DRAG)) return;
        event.preventDefault(); event.stopPropagation();
        setDropTarget(null);
        const keys: string[] = JSON.parse(event.dataTransfer.getData(INTERNAL_DRAG) || "[]");
        const targets = entries.filter(entry => keys.includes(entry.key) && canMoveInto(entry, dest));
        if (!targets.length) return;
        // 拖动已选中的项目会带上整批选择：多项或含文件夹时先确认，避免松手时误落到相邻文件夹。
        if (targets.length > 1 || targets.some(entry => entry.kind === "folder")) setDragMove({ targets, dest });
        else void moveEntries(targets, dest);
      },
    };
  }
  const dropClass = (dest: string) => dropTarget === dest ? " is-drop-target" : "";
  function fileMenu(file: api.FileItem, cacheQueue: Parameters<typeof cacheMenuItems>[0] = getCacheQueue()): MenuItem[] {
    const cacheItems = cacheMenuItems(cacheQueue, file);
    const entry: Entry = { kind: "file", key: file.key, file };
    const archive = isArchive(file);
    const fileKind = getFileKind(file.content_type, file.key);
    const shareUrl = !privateSpace && file.public_token && sharePageAvailable(file) ? api.publicLinks(file.public_token, baseName(file.key), session.public_base_url).page : null;
    return menuSections(
      [query && { label: "打开所在文件夹", icon: "folder", onSelect: () => onOpenFolder(parentPath(file.key)) }],
      [{ label: "下载", icon: "download", shortcut: "D", onSelect: () => undefined, href: api.versionedContentUrl(api.contentUrl(file.key, true), file.etag, file.size) },
        ...cacheItems],
      [{ label: "重命名", icon: "edit", shortcut: "F2", onSelect: () => setRenaming(entry) },
        { label: "移动到", icon: "move", shortcut: "M", onSelect: () => setMoving([entry]) },
        { label: "编辑信息", icon: "edit", onSelect: () => setMetadataEditing(file) },
        fileKind === "image" && !/\.svg$/i.test(file.key) && { label: "编辑图片", icon: "crop", onSelect: () => setEditingImage(file) },
        !archive && { label: "压缩为 ZIP", icon: "archive", onSelect: () => setCompressing([file.key]) },
        archive && { label: "解压", icon: "archive", onSelect: () => setExtracting({ file }) }],
      [!privateSpace && { label: file.starred_at ? "取消收藏" : "收藏", icon: "star", shortcut: "*", onSelect: () => void star([file], !file.starred_at) },
        fileKind === "audio" && !privateSpace && { label: "添加到歌单", icon: "playlist", onSelect: () => playlistAdding.open([file]) },
        !privateSpace && { label: "媒体库收录", icon: "book", onSelect: () => libraryPolicy.open([file.key]) },
        !privateSpace && { label: file.public_token ? "管理分享" : "公开分享", icon: "link", shortcut: "S", onSelect: () => setSharing(file) },
        shareUrl && { label: "打开分享页", icon: "external", onSelect: () => window.open(shareUrl, "_blank", "noreferrer") },
        shareUrl && { label: "复制分享链接", icon: "copy", onSelect: () => void copyText(shareUrl, "已复制分享链接") },
        { label: privateSpace ? "移出到我的文件" : "移入私密空间", icon: "lock", onSelect: () => setTransferring([entry]) }],
      [{ label: "删除", icon: "trash", danger: true, shortcut: DELETE_KEY, onSelect: () => requestTrash([entry]) }],
    );
  }
  function fileVisual(file: api.FileItem) {
    return <FileVisual kind={getFileKind(file.content_type, file.key)} src={api.fileThumbnail(file)} size="lg" />;
  }
  function folderMenu(key: string): MenuItem[] {
    const shared = publicFolders[key];
    const shareUrl = shared?.public_token && sharePageAvailable(shared) ? api.publicLinks(shared.public_token, baseName(key), session.public_base_url).page : null;
    return menuSections(
      [{ label: "打开", icon: "folder", shortcut: "↵", onSelect: () => onOpenFolder(key) }],
      [{ label: "下载（ZIP）", icon: "download", shortcut: "D", onSelect: () => undefined, href: api.archiveUrl([key]) },
        canCacheFolders && { label: "缓存到本机", icon: "monitor", onSelect: () => setFolderCache({ prefixes: [key], files: [] }) },
        canCacheFolders && { label: "清除本机缓存", icon: "trash", danger: true, onSelect: () => getCacheQueue()?.removeFolders([key]) }],
      [{ label: "重命名", icon: "edit", shortcut: "F2", onSelect: () => setRenaming({ kind: "folder", key }) },
        { label: "移动到", icon: "move", shortcut: "M", onSelect: () => setMoving([{ kind: "folder", key }]) },
        { label: "压缩为 ZIP", icon: "archive", onSelect: () => setCompressing([key]) },
        { label: "目录统计", icon: "chart", onSelect: () => setStatsFor({ prefix: key, title: baseName(key) }) }],
      [favoriteMenuItem(key),
        !privateSpace && { label: "媒体库收录", icon: "book", onSelect: () => libraryPolicy.open([key]) },
        !privateSpace && { label: shared ? "管理分享" : "公开分享", icon: "link", shortcut: "S", onSelect: () => setSharing(folderItem(key)) },
        shareUrl && { label: "打开分享页", icon: "external", onSelect: () => window.open(shareUrl, "_blank", "noreferrer") },
        shareUrl && { label: "复制分享链接", icon: "copy", onSelect: () => void copyText(shareUrl, "已复制分享链接") },
        { label: privateSpace ? "移出到我的文件" : "移入私密空间", icon: "lock", onSelect: () => setTransferring([{ kind: "folder", key }]) }],
      [{ label: "删除", icon: "trash", danger: true, shortcut: DELETE_KEY, onSelect: () => requestTrash([{ kind: "folder", key }]) }],
    );
  }
  const crumbs = prefix.slice(root.length).split("/").filter(Boolean);
  const allSelected = entries.length > 0 && entries.every(entry => selected.has(entry.key));
  const openEntry = (entry: Entry) => entry.kind === "folder" ? onOpenFolder(entry.key) : openPreview(entry.file);
  const downloadUrl = (targets: Entry[]) => targets.length === 1 && targets[0].kind === "file"
    ? api.versionedContentUrl(api.contentUrl(targets[0].key, true), targets[0].file.etag, targets[0].file.size) : api.archiveUrl(targets.map(target => target.key));
  useEffect(() => { setCursor(current => current && entries.some(entry => entry.key === current) ? current : null); }, [entries]);
  // 大目录按块挂载；网格分成文件夹与文件两段，各自管理。
  const folderBlocks = useRef<BlocksHandle>(null), fileBlocks = useRef<BlocksHandle>(null);
  const folderCount = layout === "grid" ? entries.findIndex(entry => entry.kind === "file") : 0;
  // 列表只显示手动缓存的状态（索引由 CacheTasksProvider 统一读取），不逐个文件查询本机缓存。
  const selectionCache = cacheSelection(selectionQueue, selectedCacheFiles);
  const canCacheFolders = cacheFilterReady;
  const selectedCacheFolders = canCacheFolders ? selectedEntries.filter(entry => entry.kind === "folder").map(entry => entry.key) : [];
  const canCacheSelection = Boolean(selectionCache.cacheable.length || selectedCacheFolders.length);
  // 清除所选项目的本机缓存：有文件夹时连同文件夹（含子文件夹）里已缓存的文件一起统计后确认。
  const canClearSelection = Boolean(selectionCache.cached.length || selectedCacheFolders.length);
  function clearSelectedCache() {
    if (selectedCacheFolders.length) getCacheQueue()?.removeFolders(selectedCacheFolders, selectionCache.cached);
    else getCacheQueue()?.remove(selectionCache.cached);
  }
  function cacheSelected() {
    if (selectedCacheFolders.length) setFolderCache({ prefixes: selectedCacheFolders, files: selectionCache.cacheable });
    else getCacheQueue()?.enqueueMany(selectionCache.cacheable);
  }
  // 焦点项可能还没挂载（End、跨批移动）：先放宽渲染范围，等它出现在 DOM 后只滚动一次，之后滚动加载不再拉回焦点。
  const pendingScroll = useRef<string | null>(null);
  useEffect(() => {
    if (!cursor) return;
    pendingScroll.current = cursor;
    const index = entries.findIndex(entry => entry.key === cursor);
    if (layout === "grid" && (folderCount < 0 || index < folderCount)) folderBlocks.current?.reveal(index);
    else fileBlocks.current?.reveal(index - Math.max(0, folderCount));
    scrollToPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor]);
  const scrollToPending = useCallback(() => {
    const key = pendingScroll.current;
    const node = key && surface.current?.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (!node) return;
    pendingScroll.current = null;
    node.scrollIntoView({ block: "nearest" });
  }, []);

  /** 网格中按位置找上下左右相邻的项目（文件夹区和文件区是两个网格，按几何位置跨区移动）。 */
  function neighbour(key: string | null, direction: "up" | "down" | "left" | "right") {
    if (layout === "list" || direction === "left" || direction === "right") {
      // 屏外的项目没有挂载，前后移动按列表顺序计算。
      const back = direction === "up" || direction === "left", at = entries.findIndex(entry => entry.key === key);
      return entries[at < 0 ? back ? entries.length - 1 : 0 : Math.max(0, Math.min(entries.length - 1, at + (back ? -1 : 1)))]?.key ?? null;
    }
    const items = Array.from(surface.current?.querySelectorAll<HTMLElement>("[data-key]") ?? []);
    const index = items.findIndex(item => item.dataset.key === key);
    if (index < 0) return items[direction === "up" ? items.length - 1 : 0]?.dataset.key ?? null;
    const current = items[index].getBoundingClientRect(), center = current.left + current.width / 2;
    const candidates = items.map(item => ({ key: item.dataset.key ?? null, rect: item.getBoundingClientRect() }))
      .filter(({ rect }) => direction === "down" ? rect.top >= current.bottom - 1 : rect.bottom <= current.top + 1);
    if (!candidates.length) return key;
    const row = direction === "down" ? Math.min(...candidates.map(item => item.rect.top)) : Math.max(...candidates.map(item => item.rect.bottom));
    const sameRow = candidates.filter(item => direction === "down" ? item.rect.top === row : item.rect.bottom === row);
    return sameRow.reduce((best, item) => Math.abs(item.rect.left + item.rect.width / 2 - center) < Math.abs(best.rect.left + best.rect.width / 2 - center) ? item : best).key;
  }
  const handleKey = useRef<(event: KeyboardEvent) => void>(() => undefined);
  // 最近一次是否用 Tab 移动了焦点：只有这时按钮上的空格／回车才交给按钮。鼠标点过的按钮会残留焦点，弹窗关闭（含 Esc）
  // 也会把焦点还给触发按钮，浏览器的 :focus-visible 无法区分；点击页面或用方向键移动焦点项都算回到列表。
  const tabbed = useRef(false);
  handleKey.current = event => {
    if (event.key === "Tab") { tabbed.current = true; return; }
    if (event.defaultPrevented || event.isComposing || document.body.classList.contains("has-modal") || context) return;
    const target = event.target as Element;
    // 点过全选或某行的勾选框后焦点停在勾选框上：Esc 与 ⌘A 仍交给文件列表（空格等由勾选框自己处理）。
    const listCheckbox = target instanceof HTMLInputElement && target.type === "checkbox" && Boolean(target.closest(".file-surface"))
      && (event.key === "Escape" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a"));
    if (target instanceof Element && !listCheckbox && (isShortcutControl(target) || target.closest(".modal, .system-tray, .tray-stack, .sidebar, .assistant-drawer, .assistant-page"))) return;
    const control = target instanceof Element ? target.closest("button, a, summary, [role='button']") : null;
    if ((event.key === " " || event.key === "Enter") && control && (tabbed.current || control.closest(".file-workspace-header"))) return;
    const mod = event.metaKey || event.ctrlKey;
    const current = entries.find(entry => entry.key === cursor) ?? null;
    const arrows: Record<string, "up" | "down" | "left" | "right"> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    const plain = !mod && !event.altKey;
    if (event.repeat && !arrows[event.key] && event.key !== "Home" && event.key !== "End") {
      if ((plain && ["/", "?", "n", "u", "r", "v", "m", "d", "s", "f2", "delete", "backspace", " ", "enter"].includes(event.key.toLowerCase())) || (mod && !event.altKey && event.key.toLowerCase() === "a")) event.preventDefault();
      return;
    }
    const actionKey = plain && !event.shiftKey ? event.key.toLowerCase() : "";
    const targets = selected.size ? selectedEntries : current ? [current] : [];
    let handled = true;
    if (actionKey === "n") setFolderOpen(true);
    else if (actionKey === "u") surface.current?.closest(".files-view")?.querySelector<HTMLButtonElement>(".upload-picker-trigger")?.click();
    else if (actionKey === "r") { if (!loading && !pagination.refreshing) void refreshList(); }
    else if (actionKey === "v") setLayout(value => value === "list" ? "grid" : "list");
    else if (actionKey === "m" && targets.length) setMoving(targets);
    else if (actionKey === "d" && targets.length) { if (targets.length > 200) downloadLimit(); else downloadFile(downloadUrl(targets)); }
    else if (plain && (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) && (current || targets[0])) {
      const entry = current ?? targets[0];
      const node = [...(surface.current?.querySelectorAll<HTMLElement>("[data-key]") ?? [])].find(item => item.dataset.key === entry.key);
      const rect = node?.getBoundingClientRect() ?? surface.current?.getBoundingClientRect();
      if (rect) setContext({ key: entry.key, x: rect.left + 24, y: Math.min(rect.bottom, window.innerHeight - 8) });
    } else if (event.key === "ArrowUp" && (IS_MAC ? event.metaKey && !event.altKey : event.altKey && !mod) && !event.shiftKey) {
      if (query || prefix === root) handled = false;
      else onOpenFolder(parentPath(prefix));
    } else if ((event.key === "Home" || event.key === "End") && plain && entries.length) {
      const next = (event.key === "Home" ? entries[0] : entries[entries.length - 1]).key;
      if (next && event.shiftKey) setSelected(value => new Set([...value, ...(cursor ? [cursor] : []), next]));
      setCursor(next);
    } else if (event.key === "/" && plain && !event.shiftKey) {
      surface.current?.closest(".files-view")?.querySelector<HTMLInputElement>(".toolbar input[type=search], .toolbar input")?.focus();
    } else if (event.key === "?" && plain) {
      setShortcutsOpen(true);
    } else if (arrows[event.key] && !mod && !event.altKey && (layout === "grid" || event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const next = neighbour(cursor, arrows[event.key]);
      if (next && event.shiftKey) setSelected(value => new Set([...value, ...(cursor ? [cursor] : []), next]));
      setCursor(next);
    } else if ((event.key === "a" || event.key === "A") && mod && !event.shiftKey && !event.altKey) {
      setSelected(new Set(entries.map(entry => entry.key)));
    } else if (event.key === "Escape" && plain && (selected.size || cursor)) {
      if (selected.size) clearSelection(); else setCursor(null);
    } else if (event.key === " " && plain && !event.shiftKey) {
      // 还没有焦点项时先落到第一项，避免空格激活残留焦点的按钮或滚动页面。
      if (current) toggleSelect(current.key, !selected.has(current.key));
      else setCursor(neighbour(null, "down"));
    } else if (event.key === "Enter" && current && plain && !event.shiftKey) {
      openEntry(current);
    } else if ((event.key === "s" || event.key === "S") && !mod && !event.altKey && !event.shiftKey && current && !privateSpace) {
      setSharing(current.kind === "folder" ? folderItem(current.key) : current.file);
    } else if (event.key === "*" && !mod && !event.altKey && !privateSpace && targets.some(entry => entry.kind === "file")) {
      const files = targets.flatMap(entry => entry.kind === "file" ? [entry.file] : []);
      void star(files, !files.every(file => file.starred_at));
    } else if (event.key === "F2" && current && plain && !event.shiftKey) {
      setRenaming(current);
    } else if (!event.altKey && !event.shiftKey && (event.key === "Delete" && !mod || event.key === "Backspace" && IS_MAC && event.metaKey && !event.ctrlKey) && (selected.size || current)) {
      requestTrash(selected.size ? selectedEntries : [current!]);
    } else if (event.key === "Backspace" && plain && !event.shiftKey && !IS_MAC) {
      // Windows／Linux 习惯：Backspace 返回上一级（与资源管理器一致），不再删除所选项目。
      if (query || prefix === root) handled = false;
      else onOpenFolder(parentPath(prefix));
    } else handled = false;
    if (handled) { event.preventDefault(); tabbed.current = false; document.documentElement.dataset.input = "keyboard"; }
    // 残留焦点的按钮不响应回车（例如刚关闭的弹窗的触发按钮）。
    else if (event.key === "Enter" && control) event.preventDefault();
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKey.current(event);
    const pointer = () => { tabbed.current = false; };
    document.addEventListener("keydown", listener);
    document.addEventListener("pointerdown", pointer, true);
    return () => { document.removeEventListener("keydown", listener); document.removeEventListener("pointerdown", pointer, true); };
  }, []);
  /** 「新建」菜单：顶部按钮与空白处右键共用。 */
  const newItems = (): MenuItem[] => [
    { label: "新建文件夹", icon: "folderPlus", shortcut: "N", onSelect: () => setFolderOpen(true) },
    { label: "新建文件", icon: "file", onSelect: () => undefined, children: (Object.keys(NEW_FILES) as NewFileKind[]).map(kind => ({
      label: NEW_FILES[kind].label, description: NEW_FILES[kind].description, icon: "fileText" as const, onSelect: () => setNewFile(kind) })) },
  ];
  /** 空白处（或空目录）的右键菜单：在当前文件夹里新建、上传、刷新与全选。 */
  function backgroundItems(): MenuItem[] {
    const view = surface.current?.closest(".files-view");
    const pick = (label: string) => view?.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)?.click();
    return [
      ...newItems(),
      { label: "上传文件", icon: "upload", shortcut: "U", divider: true, onSelect: () => pick("选择上传文件") },
      ...("webkitdirectory" in document.createElement("input") ? [{ label: "上传文件夹", icon: "folder" as const, onSelect: () => pick("选择上传文件夹") }] : []),
      { label: "刷新", icon: "refresh", divider: true, onSelect: () => void refreshList() },
      ...(entries.length ? [{ label: "全选", icon: "check" as const, shortcut: "Mod+A", onSelect: () => setSelected(new Set(entries.map(entry => entry.key))) }] : []),
    ];
  }
  function selectionItems(): MenuItem[] {
    return [
      ...((selectedArchive || canExtractVolumes) ? [{ label: "解压", icon: "archive" as const, onSelect: extractSelection, restoreFocusOnSelect: true }] : []),
      ...(selectedEntries.length <= 200 ? [{ label: "压缩为 ZIP", icon: "archive" as const, onSelect: () => setCompressing(selectedEntries.map(entry => entry.key)), restoreFocusOnSelect: true }] : []),
      ...(!privateSpace && selectedFiles.length ? [
        { label: "公开分享", icon: "globe" as const, onSelect: () => void bulkPublic(true) },
        { label: selectionStarred ? "取消收藏" : `收藏 ${selectedFiles.length} 个文件`, icon: "star" as const, shortcut: "*",
          onSelect: () => void star(selectedFiles.map(entry => entry.file), !selectionStarred) },
      ] : []),
      ...(!privateSpace && selectedFiles.some(entry => entry.file.public_token) ? [{ label: "取消公开", icon: "lock" as const, onSelect: () => void bulkPublic(false) }] : []),
      ...(!privateSpace && selectedAudio.length ? [{ label: `把 ${selectedAudio.length} 首歌加入歌单`, icon: "playlist" as const, onSelect: () => playlistAdding.open(selectedAudio), restoreFocusOnSelect: true }] : []),
      ...(!privateSpace ? [{ label: "媒体库收录", icon: "book" as const, onSelect: () => libraryPolicy.open(selectedEntries.map(entry => entry.key)), restoreFocusOnSelect: true }] : []),
      { label: privateSpace ? "移出到我的文件" : "移入私密空间", icon: "lock", onSelect: () => setTransferring(selectedEntries), restoreFocusOnSelect: true },
      ...(canCacheSelection ? [{ label: selectedCacheFolders.length ? "缓存所选项目到本机" : `缓存 ${selectionCache.cacheable.length} 个文件到本机`, icon: "monitor" as const, onSelect: cacheSelected, restoreFocusOnSelect: true }] : []),
      ...(canClearSelection ? [{ label: selectedCacheFolders.length ? "清除所选项目的本机缓存" : `清除 ${selectionCache.cached.length} 个文件的本机缓存`, icon: "trash" as const, danger: true, divider: true, onSelect: clearSelectedCache, restoreFocusOnSelect: true }] : []),
      { label: `删除 ${selected.size} 项`, icon: "trash", danger: true, divider: true, shortcut: DELETE_KEY, onSelect: () => requestTrash(selectedEntries) },
    ];
  }
  /** 右键：点在已选中的多项之一上时对整个选择操作，否则只针对这一项。 */
  function contextItems(key: string): MenuItem[] {
    if (key === BACKGROUND) return backgroundItems();
    if (selected.size > 1 && selected.has(key)) return [
      { label: `下载 ${selected.size} 项（ZIP）`, icon: "download", shortcut: "D", onSelect: selectedEntries.length > 200 ? downloadLimit : () => undefined,
        href: selectedEntries.length > 200 ? undefined : downloadUrl(selectedEntries) },
      { label: "移动到", icon: "move", shortcut: "M", onSelect: () => setMoving(selectedEntries) },
      ...selectionItems(),
    ];
    const entry = entries.find(item => item.key === key);
    if (!entry) return [];
    return entry.kind === "folder" ? folderMenu(entry.key) : [{ label: "打开", icon: "eye", shortcut: "↵", onSelect: () => openPreview(entry.file) }, ...fileMenu(entry.file)];
  }
  const rowProps = (entry: Entry) => ({
    "data-key": entry.key,
    onMouseDown: () => setCursor(entry.key),
    onContextMenu: (event: MouseEvent) => {
      if ((event.target as Element).closest("input:not([type=checkbox]), a")) return;
      event.preventDefault();
      setCursor(entry.key);
      setContext({ x: event.clientX, y: event.clientY, key: entry.key });
    },
  });
  const cursorClass = (key: string) => cursor === key ? " is-cursor" : "";

  const canOpenFileDrop = !privateSpace && prefix !== root && !query;
  return (
    <div className="files-view"
      onContextMenu={event => {
        // 行上的右键已经处理（preventDefault）；空白处与空目录打开当前文件夹的菜单，输入框、链接与按钮保留浏览器默认菜单。
        if (event.defaultPrevented || query || (event.target as Element).closest("input, textarea, a, button, select, .file-workspace-header, .toolbar, .file-filters, [role=dialog]")) return;
        event.preventDefault();
        setContext({ x: event.clientX, y: event.clientY, key: BACKGROUND });
      }}
      onDragEnter={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current++; setDragging(true); }}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
      onDrop={event => { event.preventDefault(); dragDepth.current = 0; setDragging(false); if (!pendingUpload && event.dataTransfer.types.includes("Files")) void dropUpload(event.dataTransfer); }}>
      <BackToTop />
      <header className="file-workspace-header">
        {(prefix !== root || query) && <nav ref={breadcrumbNav} className="breadcrumbs file-breadcrumbs" aria-label="当前位置">
          <ol>
            <li><button type="button" className={dropClass(root)} {...dropProps(root)} onClick={() => onOpenFolder(root)} title={rootName}><Icon name={privateSpace ? "lock" : "home"} size={15} /><span className="crumb-label">{rootName}</span></button></li>
            {crumbs.map((part, index) => {
              const path = `${root}${crumbs.slice(0, index + 1).join("/")}/`;
              return <li key={path}><Icon name="chevronRight" size={12} /><button type="button" className={dropClass(path)} {...dropProps(path)} onClick={() => onOpenFolder(path)} title={part} aria-current={index === crumbs.length - 1 && !query ? "page" : undefined}><span className="crumb-label">{part}</span></button></li>;
            })}
            {query && <li><Icon name="chevronRight" size={12} /><span className="crumb-current" aria-current="page">搜索结果</span></li>}
          </ol>
        </nav>}
        <div className="file-heading-row">
          <div className="file-heading-main">
            <h1 className="file-workspace-title" title={heading}>{heading}</h1>
          </div>
          <div className="file-creation-actions">
            <Menu label="新建" size="md" align="end" className="new-picker-trigger" items={newItems()}><Icon name="plus" size={16} /><span>新建</span><Icon name="chevronDown" size={13} /></Menu>
            <UploadPicker shortcut="U" onPick={startUpload} onFileDrop={canOpenFileDrop ? () => setFileDropPath(prefix) : undefined} />
          </div>
        </div>
        <div className="toolbar file-toolbar">
          <span className="sr-only" role="status">{selectionLabel}</span>
          {selectedEntries.length > 0 ? (
            <div className="file-selection-actions" role="group" aria-label="批量操作">
              <span className="selection-count" aria-hidden="true">{selectionLabel}</span>
              {selectedEntries.length > 200 ? <Button size="sm" variant="ghost" icon="download" shortcut="D" onClick={downloadLimit}>下载</Button>
                : <ButtonLink variant="ghost" size="sm" shortcut="D" icon="download" href={downloadUrl(selectedEntries)}>下载</ButtonLink>}
              <Button variant="ghost" size="sm" icon="move" shortcut="M" onClick={() => setMoving(selectedEntries)}>移动</Button>
              <Menu label="更多批量操作" items={selectionItems()} />
              <IconButton icon="x" label="取消选择" size="sm" onClick={clearSelection} />
            </div>
          ) : <SearchInput value={search} onChange={setSearch} onSubmit={() => setQuery(search.trim())} onClear={() => setQuery("")}
            placeholder={prefix !== root ? "搜索此文件夹及子文件夹" : privateSpace ? "搜索私密空间" : "搜索全部文件"} label="搜索文件" shortcut="/" />}
          <div className="file-view-actions" ref={viewActions}>
            <FileSortSelect sort={sort} onSort={setSort} grid={layout === "grid"} />
            <FileFilters compact entry={entryFilter} kind={kind} onEntryChange={setEntryFilter} onKindChange={setKind}
              cache={cacheFilterReady ? cacheFilter : ""} onCacheChange={cacheFilterReady ? setCacheFilter : undefined}
              scope={privateSpace ? undefined : filter} onScopeChange={privateSpace ? undefined : setFilter} />
            <Segmented label="视图" shortcut="V" value={layout} onChange={setLayout} options={[{ value: "list", label: "列表视图", icon: "list" }, { value: "grid", label: "网格视图", icon: "gridView" }]} />
            <span className="file-view-tools" role="group" aria-label={pageTitle ? `${pageTitle}操作` : "文件夹操作"}>
              {folderOptions?.items.map((item, index) => <IconButton key={item.label} id={index === 0 ? folderOptions.triggerId : undefined} icon={item.icon} label={item.label} onClick={item.onSelect} />)}
              <IconButton icon="chart" label="目录统计" onClick={() => setStatsFor({ prefix, title: name })} />
              <IconButton icon="refresh" label="刷新" shortcut="R" spinning={pagination.refreshing} disabled={loading || pagination.refreshing} onClick={() => void refreshList()} />
            </span>
          </div>
        </div>
      </header>

      {readingUpload && <Notice icon={false} role="status"><span className="spinner" />正在读取待上传的文件夹…</Notice>}
      {pagination.partialError && <Notice tone="warning"><span>{pagination.partialError}</span> <button type="button" className="link-button" onClick={() => void refreshList()}>重试</button></Notice>}

      <section ref={surface} className={`file-surface${layout === "grid" && (loading || !loadError && entries.length > 0) ? " is-grid" : ""}${dragging ? " is-dragging" : ""}`} aria-label="文件列表">
        {loading ? layout === "grid" ? <div className="grid-layout"><SkeletonCards className="file-grid" count={10} /></div> : <SkeletonRows rows={6} /> : loadError ? (
          <EmptyState icon="alert" title="文件列表加载失败" description={loadError} action={<Button icon="refresh" onClick={() => void load()}>重试</Button>} />
        ) : entries.length === 0 ? (
          cacheFilter && cacheFilterReady && !query ? <EmptyState icon={cacheFilter === "cached" ? "hardDrive" : "check"} title={cacheFilter === "cached" ? `这个文件夹里没有已缓存的${kind ? api.kindFilterLabel(kind) : "文件"}` : `这个文件夹里的${kind ? api.kindFilterLabel(kind) : "文件"}都已缓存`}
            description="缓存筛选只看当前文件夹，不包含子文件夹；部分缓存的文件算作未缓存。" action={<Button onClick={() => setCacheFilter("")}>显示全部文件</Button>} />
          : entryFilter === "folder" ? <EmptyState icon="folder" title="没有符合条件的文件夹" description={query ? "搜索目前按文件名查找文件；清除搜索可浏览当前目录的文件夹。" : "当前目录没有符合筛选条件的文件夹。"} action={<Button onClick={() => setEntryFilter("all")}>显示全部项目</Button>} />
          : entryFilter === "file" && !kind && !query ? <EmptyState icon="file" title="这个目录没有符合条件的文件" description="文件筛选只看当前目录，不包含子文件夹中的内容。" action={<Button onClick={() => setEntryFilter("all")}>显示全部项目</Button>} />
          : kind && !query ? <EmptyState icon="search" title={`${filter === "public" ? "这个文件夹里没有公开的" : "这个文件夹里没有"}${api.kindFilterLabel(kind)}`} description="类型筛选只看当前文件夹，不包含子文件夹；搜索时会在全部文件中按类型查找。" action={<Button onClick={() => setKind("")}>显示全部类型</Button>} />
          : query ? <EmptyState icon="search" title={`没有找到包含「${query}」的${kind ? api.kindFilterLabel(kind) : "文件"}`} description="换个关键词，或检查拼写。" action={<Button onClick={() => { setSearch(""); setQuery(""); }}>清除搜索</Button>} />
            : filter === "public" ? <EmptyState icon="globe" title="这个文件夹里没有公开内容" description="在文件或文件夹的菜单中选择“公开分享”，即可生成任何人可访问的链接。" />
              : <EmptyState icon="upload" title={prefix ? "这个文件夹是空的" : "上传你的第一个文件"} description="把文件或文件夹拖到这里，或点击上传按钮。" action={<UploadPicker onPick={startUpload} />} />
        ) : layout === "list" ? (
          <div className="data-table file-table" role="table" aria-label="文件">
            <div className="data-row data-head" role="row">
              <span role="columnheader" className="cell-check"><FileCheckbox label="全选当前结果" checked={allSelected} indeterminate={selected.size > 0 && !allSelected} onChange={value => setSelected(value ? new Set(entries.map(entry => entry.key)) : new Set())} /></span>
              <SortHeader label="名称" column="name" sort={sort} onSort={setSort} className="cell-name" />
              <SortHeader label="类型" column="type" sort={sort} onSort={setSort} className="cell-type" />
              <SortHeader label="大小" column="size" sort={sort} onSort={setSort} className="cell-size" />
              <SortHeader label="修改时间" column="modified" sort={sort} onSort={setSort} className="cell-date" />
              <span role="columnheader" className="cell-actions"><span className="sr-only">操作</span></span>
            </div>
            <Blocks items={entries} itemKey={entryKey} estimate={49} handle={fileBlocks} onMounted={scrollToPending}>{entry => entry.kind === "folder" ? (
              <div key={entry.key} role="row" className={`data-row is-clickable${selected.has(entry.key) ? " is-selected" : ""}${cursorClass(entry.key)}${dropClass(entry.key)}`} {...rowProps(entry)} {...dragProps(entry)} {...dropProps(entry.key)} onClick={() => onOpenFolder(entry.key)}>
                <span role="cell" className="cell-check"><FileCheckbox label={`选择 ${baseName(entry.key)}`} checked={selected.has(entry.key)} onChange={value => toggleSelect(entry.key, value)} /></span>
                <span role="cell" className="cell-name"><FileTile kind="folder" size="lg" /><span className="name-stack"><button type="button" className="name-button" title={baseName(entry.key)} onClick={event => { event.stopPropagation(); onOpenFolder(entry.key); }}>{baseName(entry.key)}</button>
                  <span className="file-mobile-meta"><span>{["文件夹", folderSize(entry.size), entry.modified ? formatDate(entry.modified) : ""].filter(Boolean).join(" · ")}</span>{publicFolders[entry.key] && <Badge tone="public" icon="globe">公开</Badge>}</span></span>
                  {publicFolders[entry.key] && <Badge tone="public" icon="globe">公开</Badge>}</span>
                <span role="cell" className="cell-type muted">文件夹</span>
                <span role="cell" className="cell-size muted" title="包含所有子文件夹中的文件">{folderSize(entry.size)}</span>
                <span role="cell" className="cell-date muted" title={entry.modified ? `目录内最近修改：${formatDateTime(entry.modified)}` : undefined}>{formatDate(entry.modified)}</span>
                <span role="cell" className="cell-actions" onClick={event => event.stopPropagation()}>
                  {!privateSpace && <span className="row-quick"><IconButton icon="link" size="sm" label={`分享 ${baseName(entry.key)}`} onClick={() => setSharing(folderItem(entry.key))} /></span>}
                  <Menu label={`${baseName(entry.key)} 的更多操作`} items={folderMenu(entry.key)} />
                </span>
              </div>
            ) : (
              <div key={entry.key} role="row" className={`data-row is-clickable${selected.has(entry.key) ? " is-selected" : ""}${cursorClass(entry.key)}`} {...rowProps(entry)} {...dragProps(entry)} onClick={() => openPreview(entry.file)}>
                <span role="cell" className="cell-check"><FileCheckbox label={`选择 ${baseName(entry.key)}`} checked={selected.has(entry.key)} onChange={value => toggleSelect(entry.key, value)} /></span>
                <span role="cell" className="cell-name">
                  {fileVisual(entry.file)}
                  <span className="name-stack">
                    <button type="button" className="name-button" title={baseName(entry.key)} onClick={event => { event.stopPropagation(); openPreview(entry.file); }}>{baseName(entry.key)}</button>
                    <span className="file-mobile-meta"><span>{kindLabel(getFileKind(entry.file.content_type, entry.key))} · {formatBytes(entry.file.size)} · {formatDate(entry.file.modified_at)}</span>{entry.file.public_token && <Badge tone="public" icon="globe">公开</Badge>}<FileCacheStatus file={entry.file} /></span>
                    {query && parentPath(entry.key) && <small>{privateSpace ? api.privatePathLabel(parentPath(entry.key)) : parentPath(entry.key)}</small>}
                  </span>
                  {entry.file.starred_at && <span className="star-mark" title="已收藏"><Icon name="star" filled size={14} /></span>}
                  {entry.file.public_token && <Badge tone="public" icon="globe">公开</Badge>}
                  <FileCacheStatus file={entry.file} className="cell-cache" />
                </span>
                <span role="cell" className="cell-type muted">{kindLabel(getFileKind(entry.file.content_type, entry.key))}</span>
                <span role="cell" className="cell-size muted">{formatBytes(entry.file.size)}</span>
                <span role="cell" className="cell-date muted" title={formatDateTime(entry.file.modified_at)}>{formatDate(entry.file.modified_at)}</span>
                <span role="cell" className="cell-actions" onClick={event => event.stopPropagation()}>
                  {!privateSpace && <span className="row-quick"><IconButton icon="link" size="sm" label={`分享 ${baseName(entry.key)}`} onClick={() => setSharing(entry.file)} /></span>}
                  <CacheFileMenu file={entry.file} label={`${baseName(entry.key)} 的更多操作`} getItems={queue => fileMenu(entry.file, queue)} />
                </span>
              </div>
            )}</Blocks>
          </div>
        ) : (() => {
          // 网格：文件夹是紧凑的横向卡片（左侧用内部图片拼成封面，名称最多两行），文件才用缩略图卡片，避免文件夹占满一屏的大空卡片。
          const folderEntries = entries.filter((entry): entry is Extract<Entry, { kind: "folder" }> => entry.kind === "folder");
          const fileEntries = entries.filter((entry): entry is Extract<Entry, { kind: "file" }> => entry.kind === "file");
          const both = folderEntries.length > 0 && fileEntries.length > 0;
          return <div className="grid-layout">
            {folderEntries.length > 0 && <div className="grid-section">
              {both && <h2 className="grid-section-title">文件夹</h2>}
              <div className="folder-strip">
                <Blocks items={folderEntries} itemKey={entryKey} estimate={88} handle={folderBlocks} onMounted={scrollToPending}>{entry => {
                  const isSelected = selected.has(entry.key);
                  return (
                    <div key={entry.key} className={`folder-card${isSelected ? " is-selected" : ""}${cursorClass(entry.key)}${dropClass(entry.key)}`} {...rowProps(entry)} {...dragProps(entry)} {...dropProps(entry.key)} onClick={() => onOpenFolder(entry.key)}>
                      <span className="folder-card-lead">
                        <FolderCover previews={(folderPreviews[entry.key] ?? []).flatMap(item => { const url = api.fileThumbnail(item); return url ? [{ key: item.key, url }] : []; })} />
                        <FileCheckbox className="folder-card-check" label={`选择 ${baseName(entry.key)}`} checked={isSelected} onChange={value => toggleSelect(entry.key, value)} />
                      </span>
                      <span className="folder-card-copy">
                        <button type="button" className="name-button folder-card-name" title={baseName(entry.key)} onClick={event => { event.stopPropagation(); onOpenFolder(entry.key); }}><span className="folder-card-name-text">{baseName(entry.key)}</span></button>
                        <span className="folder-card-sub">{publicFolders[entry.key] && <span className="folder-card-public"><Icon name="globe" size={12} />公开</span>}{folderSize(entry.size) || "文件夹"}</span>
                      </span>
                      <span className="grid-menu" onClick={event => event.stopPropagation()}><Menu label={`${baseName(entry.key)} 的更多操作`} items={folderMenu(entry.key)} /></span>
                    </div>
                  );
                }}</Blocks>
              </div>
            </div>}
            {fileEntries.length > 0 && <div className="grid-section">
              {both && <h2 className="grid-section-title">文件</h2>}
              <div className="file-grid">
                <Blocks items={fileEntries} itemKey={entryKey} estimate={250} handle={fileBlocks} onMounted={scrollToPending}>{entry => {
                  const kind = getFileKind(entry.file.content_type, entry.key);
                  const isSelected = selected.has(entry.key);
                  const thumbnail = api.fileThumbnail(entry.file, "grid");
                  const extension = entry.key.match(/\.([a-z\d]{1,6})$/i)?.[1].toUpperCase();
                  return (
                    <div key={entry.key} className={`grid-card${isSelected ? " is-selected" : ""}${cursorClass(entry.key)}`} {...rowProps(entry)} {...dragProps(entry)} onClick={() => openPreview(entry.file)}>
                      <div className={`grid-thumb${thumbnail ? "" : " is-paper"}`}>
                        {/* 缩略图尚未生成时一直显示类型图标，不在文件列表中拉取原图。 */}
                        <FileThumbnail kind={kind} url={thumbnail} placeholder={loadedPlaceholder(api.fileThumbnail(entry.file))} />
                        {!thumbnail && extension && !LABELLED_KINDS.has(kind) && <span className="grid-extension" aria-hidden="true">{extension}</span>}
                        <FileCheckbox className="grid-check" label={`选择 ${baseName(entry.key)}`} checked={isSelected} onChange={value => toggleSelect(entry.key, value)} />
                        {entry.file.public_token && <span className="grid-public"><Badge tone="public" icon="globe">公开</Badge></span>}
                        {entry.file.starred_at && <span className="grid-star" title="已收藏"><Icon name="star" filled size={14} /></span>}
                        <FileCacheStatus file={entry.file} className="grid-cache" />
                      </div>
                      <div className="grid-meta">
                        {/* 卡片本身只响应鼠标；文件名按钮是键盘与读屏用户的打开入口。 */}
                        <button type="button" className="grid-name name-button" title={baseName(entry.key)}
                          onClick={event => { event.stopPropagation(); openPreview(entry.file); }}>
                          <GridName name={baseName(entry.key)} />
                        </button>
                        <span className="grid-sub"><span className="grid-size">{formatBytes(entry.file.size)}</span>{" · "}<span className="grid-kind">{formatDate(entry.file.modified_at)}</span></span>
                        <span className="grid-menu" onClick={event => event.stopPropagation()}><CacheFileMenu file={entry.file} label={`${baseName(entry.key)} 的更多操作`} getItems={queue => fileMenu(entry.file, queue)} /></span>
                      </div>
                    </div>
                  );
                }}</Blocks>
              </div>
            </div>}
          </div>;
        })()}
        {dragging && <div className="drop-overlay" aria-hidden="true"><Icon name="upload" size={28} /><strong>松开以上传到「{name}」</strong></div>}
      </section>

      <footer className="list-footer">
        <span className="list-footer-summary">{loading ? (pagination.reading ? `正在读取目录，已读取 ${pagination.reading} 项…` : "正在加载") : [entries.some(item => item.kind === "folder") && `${entries.filter(item => item.kind === "folder").length} 个文件夹`, entries.some(item => item.kind === "file") && `${entries.filter(item => item.kind === "file").length} 个文件`, entries.some(item => item.kind === "file") && formatBytes(entries.reduce((sum, item) => sum + (item.kind === "file" ? item.file.size : 0), 0))].filter(Boolean).join(" · ") || (kind || entryFilter !== "all" || filter === "public" ? "没有符合条件的项目" : "空文件夹")}
        </span>
        <span className="list-footer-end">
          {pagination.loadingMore ? <LoadingState inline label="正在读取其余项目…" />
            : pagination.truncated && <span role="status">仅显示前 {SEARCH_PAGES * 200} 个结果，请细化关键词</span>}
          <button type="button" className="link-button shortcut-hint" onClick={() => setShortcutsOpen(true)} aria-keyshortcuts="?"><Icon name="keyboard" size={15} /><span>快捷键</span><kbd>?</kbd></button>
        </span>
      </footer>

      {context && <ContextMenu x={context.x} y={context.y} label={context.key === BACKGROUND ? `${name} 的操作` : `${baseName(context.key)} 的操作`} items={contextItems(context.key)} onClose={() => setContext(null)} />}
      {statsFor && <FolderStatsDialog prefix={statsFor.prefix} title={statsFor.prefix === root ? rootName : api.privatePathLabel(statsFor.prefix).replace(/\/$/, "")} onClose={() => setStatsFor(null)} onOpenFolder={onOpenFolder} />}
      {extracting && <ExtractDialog file={extracting.file} picks={extracting.picks} volumes={extracting.volumes} onClose={() => setExtracting(null)} onOpenFolder={onOpenFolder} />}
      {compressing && <CompressDialog keys={compressing} onClose={() => setCompressing(null)} onOpenFolder={onOpenFolder} />}
      {editingImage && <ImageEditorDialog file={editingImage} onClose={() => setEditingImage(null)} onSaved={(item, replaced) => { if (replaced) preview.update(item); }} />}
      {metadataEditing && <MetadataEditor file={metadataEditing} onClose={() => setMetadataEditing(null)} />}
      {libraryPolicy.dialog}
      {playlistAdding.dialog}
      {shortcutsOpen && <ShortcutsDialog area="files" privateSpace={privateSpace} onClose={() => setShortcutsOpen(false)} />}
      {dragMove && <ConfirmDialog danger={false} className={privateSpace ? "private-dialog" : undefined}
        title={dragMove.targets.length === 1 ? `把「${baseName(dragMove.targets[0].key)}」移动到「${dragMove.dest === root ? rootName : baseName(dragMove.dest)}」？` : `把 ${dragMove.targets.length} 项移动到「${dragMove.dest === root ? rootName : baseName(dragMove.dest)}」？`}
        description={<>{entrySummary(dragMove.targets)}将移入 <strong>{api.privatePathLabel(dragMove.dest)}</strong>。文件夹会连同其中的全部内容一起移动，同名文件保留两者。</>}
        confirmLabel="移动" onClose={() => setDragMove(null)}
        onConfirm={async () => { const { targets, dest } = dragMove; setDragMove(null); await moveEntries(targets, dest); }} />}
      {trashing && <ConfirmDialog className={privateSpace ? "private-dialog" : undefined}
        title={trashing.length === 1 ? `删除「${baseName(trashing[0].key)}」？` : `删除 ${trashing.length} 项？`}
        description={<>{entrySummary(trashing)}会移到{privateSpace ? "私密回收站" : "回收站"}，保留 30 天，可以随时还原。{trashing.some(entry => entry.kind === "folder") ? "文件夹中的全部内容会一起移走。" : ""}</>}
        confirmLabel="移到回收站" onClose={() => setTrashing(null)}
        onConfirm={async () => { const targets = trashing; setTrashing(null); await moveToTrash(targets); }} />}
      {folderCache && <ConfirmDialog title="缓存文件夹到本机？" danger={false} className={privateSpace ? "private-dialog" : ""} confirmLabel="开始缓存" onClose={() => setFolderCache(null)}
        description={<>{folderCache.prefixes.length === 1 ? `将缓存「${baseName(folderCache.prefixes[0])}」中的所有文件，以及全部子目录中的文件。` : `将缓存所选 ${folderCache.prefixes.length} 个文件夹中的所有文件，以及全部子目录中的文件。`}
          {folderCache.files.length > 0 && `另外 ${folderCache.files.length} 个所选文件也会一起缓存。`}缓存保存在当前浏览器中，会占用本机存储空间；空间不足时旧缓存可能被清理。可在系统托盘的「本机缓存」中查看进度、暂停或继续文件任务。</>}
        onConfirm={() => {
          const cacheQueue = getCacheQueue();
          if (!cacheQueue?.available || (privateSpace && !cacheQueue.privateReady)) { notify.error("本机缓存不可用，请检查缓存设置和私密空间的解锁状态"); return; }
          cacheQueue.enqueueMany(folderCache.files); cacheQueue.enqueueFolders(folderCache.prefixes); setFolderCache(null);
        }} />}

      {pendingUpload && <UploadDialog files={pendingUpload} destination={prefix} onClose={() => setPendingUpload(null)}
        onStart={(list, isPublic, destination) => {
          setPendingUpload(null);
          uploads.enqueue(list.map(({ file, path }) => ({ file, path: `${destination}${path}`, isPublic,
            publicFolder: isPublic && path.includes("/") ? `${destination}${path.slice(0, path.indexOf("/") + 1)}` : undefined })));
        }} />}
      {newFile && <NameDialog icon="fileText" title={`新建${NEW_FILES[newFile].label}`} label="文件名" confirm="创建" location={prefix} initial={freeName(NEW_FILES[newFile].name, new Set(files.map(item => baseName(item.key))))}
        onClose={() => setNewFile(null)}
        onSubmit={async (value, destination) => {
          const spec = NEW_FILES[newFile];
          // 没写扩展名时补上，写了别的扩展名就按用户写的。
          const filename = /\.[^./]+$/.test(value) ? value : `${value}${spec.extension}`;
          const path = `${destination}${filename}`;
          if ((await api.checkFiles([path])).paths.length) throw new Error(`已有名为「${filename}」的文件，请换一个名称`);
          const created = await api.createTextFile(path, spec.type);
          setNewFile(null);
          notify.success(`已创建「${filename}」`);
          await refreshList(); onChanged();
          openPreview(created, true);
        }} />}
      {folderOpen && <NameDialog icon="folderPlus" title="新建文件夹" label="文件夹名称" confirm="创建" location={prefix} onClose={() => setFolderOpen(false)}
        onSubmit={async (value, destination) => { await api.makeFolder(`${destination}${value}`); notify.success(`已创建文件夹「${value}」`); setFolderOpen(false); await refreshList(); }} />}
      {renaming && <NameDialog icon="edit" privateSpace={privateSpace} title={renaming.kind === "folder" ? "重命名文件夹" : "重命名文件"} label="新名称" confirm="重命名" initial={baseName(renaming.key)} onClose={() => setRenaming(null)}
        onSubmit={async value => {
          const folder = renaming.kind === "folder";
          const target = `${parentPath(renaming.key)}${value}${folder ? "/" : ""}`;
          if (target === renaming.key) { setRenaming(null); return; }
          // 重命名不合并：目标已存在时直接提示，而不是并入同名文件夹。
          if (entries.some(entry => entry.key === target)) throw new Error("这个位置已有同名项目");
          const result = await api.moveFile(renaming.key, target, "skip");
          if (!result.moved || result.skipped) throw new Error("这个位置已有同名项目");
          notify.success(`已重命名为「${value}」`); setRenaming(null); await refreshList();
        }} />}
      {moving && <MoveDialog targets={moving} startPrefix={query ? root : prefix} recentArchiveKey={recentArchiveKey} onClose={() => setMoving(null)}
        onMove={async (dest, conflict) => {
          if (await moveEntries(moving, dest, conflict) && recentArchiveKey) {
            try { localStorage.setItem(recentArchiveKey, dest); } catch { /* 本机存储不可用时仍可完成移动 */ }
          }
          setMoving(null);
        }} />}
      {transferring && <PrivateTransferDialog paths={transferring.map(item => item.key)} into={!privateSpace} onClose={() => setTransferring(null)} onDone={() => { setSelected(new Set()); void refreshList(); onChanged(); }} />}
      {sharing && <ShareDialog file={sharing} publicBase={session.public_base_url} onClose={() => setSharing(null)}
        update={async (isPublic, options) => (await api.setPublic([sharing.key], isPublic, options)).objects[0]} onChange={file => { replaceFile(file); onChanged(); }} />}
      {canOpenFileDrop && fileDropPath === prefix && <FileDropDialog key={prefix} path={prefix} onClose={() => setFileDropPath(null)}
        onReceived={() => { scheduleRefresh(); onChanged(); }} />}
    </div>
  );
}

const INTERNAL_DRAG = "application/x-tgdrive-keys";
/** 一次删除达到这个数量（或包含文件夹）时先确认。 */
const TRASH_CONFIRM_COUNT = 5;

/** 确认框里的「N 个文件夹、M 个文件」摘要，后面直接接动词。 */
function entrySummary(targets: Entry[]) {
  const folders = targets.filter(entry => entry.kind === "folder").length, files = targets.length - folders;
  if (targets.length === 1) return `「${baseName(targets[0].key)}」`;
  return [folders ? `${folders} 个文件夹` : "", files ? `${files} 个文件` : ""].filter(Boolean).join("、");
}

/** 目标文件夹是否是一个有效的移动位置：不能原地移动，文件夹不能移入自身或其子文件夹。 */
function canMoveInto(entry: Entry, dest: string) {
  if (parentPath(entry.key) === dest) return false;
  return !(entry.kind === "folder" && dest.startsWith(entry.key));
}

/** 列表包含显式空目录的标记，也能确认只有子项的隐式目录。目录浏览接口对失效路径同样返回空列表。 */
async function archiveFolderExists(path: string, signal: AbortSignal): Promise<boolean> {
  if (!path) return true;
  const page = await api.listFiles(path, null, false, 1, "", signal);
  return page.objects.length > 0 || page.common_prefixes.length > 0;
}

const isArchiveShortcutPath = (path: string) => path === "" || (path.endsWith("/") && !path.startsWith("/") && !path.startsWith(".tgdrive/"));

export function MoveDialog({ targets, startPrefix, recentArchiveKey, onClose, onMove }: { targets: Entry[]; startPrefix: string; recentArchiveKey?: string; onClose: () => void; onMove: (dest: string, conflict: api.MoveConflict) => Promise<void> }) {
  const blocked = (key: string) => targets.some(target => target.kind === "folder" && key.startsWith(target.key));
  const root = api.isPrivatePath(startPrefix) ? api.PRIVATE_PREFIX : "";
  const initial = blocked(startPrefix) ? root : startPrefix;
  const [browse, setBrowse] = useState(initial);
  const [ready, setReady] = useState(false);
  const [conflict, setConflict] = useState<api.MoveConflict>("rename");
  const [busy, setBusy] = useState(false);
  const [favorites, setFavorites] = useState<api.Favorite[]>([]);
  const [recent, setRecent] = useState<string | null>(null);
  const [shortcut, setShortcut] = useState(false);
  const [error, setError] = useState("");
  const archiveRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!recentArchiveKey) return;
    const controller = new AbortController();
    archiveRequest.current = controller;
    void api.favorites(controller.signal).then(result => {
      if (!controller.signal.aborted) setFavorites(result.items.filter(item => !item.private && !item.missing && isArchiveShortcutPath(item.path)));
    }).catch(() => undefined);
    try {
      const path = localStorage.getItem(recentArchiveKey);
      if (path !== null && isArchiveShortcutPath(path)) {
        void archiveFolderExists(path, controller.signal).then(exists => {
          if (exists && !controller.signal.aborted) setRecent(path);
        }).catch(() => undefined);
      }
    } catch { /* 本机存储不可用时仍可浏览目录 */ }
    return () => controller.abort();
  }, [recentArchiveKey]);
  const alreadyHere = targets.every(target => !canMoveInto(target, browse));
  const canChoose = (path: string) => !blocked(path) && targets.some(target => canMoveInto(target, path));
  const recentChoice = recent !== null && canChoose(recent) ? recent : null;
  const favoriteChoices = favorites.filter(item => item.path !== recentChoice && canChoose(item.path));
  const locked = busy && Boolean(recentArchiveKey);
  const title = targets.length === 1 ? `移动「${baseName(targets[0].key)}」` : `移动 ${targets.length} 个项目`;

  function choose(path: string, fromShortcut = false) {
    setError("");
    setShortcut(fromShortcut);
    if (path !== browse) { setReady(false); setBrowse(path); }
  }

  async function submit() {
    if (busy || !ready || alreadyHere || blocked(browse)) return;
    const signal = archiveRequest.current?.signal;
    setBusy(true);
    setError("");
    try {
      if (shortcut && signal) {
        const exists = await archiveFolderExists(browse, signal);
        if (signal.aborted) return;
        if (!exists) {
          setFavorites(items => items.filter(item => item.path !== browse));
          setRecent(path => path === browse ? null : path);
          choose(initial);
          setError("这个文件夹已不存在，请选择其他位置。");
          return;
        }
      }
      await onMove(browse, conflict);
    } catch (reason) {
      if (!signal?.aborted) setError(api.errorMessage(reason, "无法确认保存位置，请稍后重试"));
    } finally { if (!signal?.aborted) setBusy(false); }
  }

  return <Modal title={title} className={root ? "private-dialog" : ""} description={root ? "选择私密空间中的目标文件夹。" : "选择目标文件夹。文件的公开链接在移动后保持不变。"} icon="move" onClose={onClose} dismissible={!locked}
    footer={<><Button onClick={onClose} disabled={locked}>取消</Button><Button variant="primary" loading={busy} disabled={alreadyHere || !ready || blocked(browse)} onClick={() => void submit()}>
      {alreadyHere ? "已在此文件夹中" : `移动到「${browse !== root ? baseName(browse) : root ? "私密空间" : rootLabel()}」`}</Button></>}>
    <fieldset className="settings-fieldset form" disabled={locked}>
      {(recentChoice !== null || favoriteChoices.length > 0) && <div className="move-shortcuts" role="group" aria-label="快捷位置">
        <span className="field-label">快捷位置</span>
        {recentChoice !== null && <Button size="sm" icon="clock" aria-pressed={shortcut && browse === recentChoice} title={api.privatePathLabel(recentChoice)}
          onClick={() => choose(recentChoice, true)}>上次归档位置 · {recentChoice ? recentChoice.slice(0, -1) : rootLabel()}</Button>}
        {favoriteChoices.length > 0 && <Menu label="常用文件夹" className="move-shortcuts-menu" align="start" items={favoriteChoices.map(item => ({
          label: item.path.slice(0, -1), icon: favoriteIcon(item), checked: shortcut && browse === item.path, onSelect: () => choose(item.path, true),
        }))}><Icon name="pin" size={15} /><span>常用文件夹</span><Icon name="chevronDown" size={13} /></Menu>}
      </div>}
      <FolderPicker value={browse} onChange={choose} blocked={blocked} onReady={setReady} />
      <div className="move-conflict"><span>遇到同名文件时</span><Segmented label="同名冲突处理" value={conflict} onChange={setConflict} options={[{ value: "rename", label: "保留两者" }, { value: "skip", label: "跳过" }, { value: "overwrite", label: "覆盖" }]} /></div>
      {conflict === "overwrite" && <Notice tone="warning">目标位置的同名文件会被替换且无法恢复。</Notice>}
      {error && <Notice tone="danger" role="alert">{error}</Notice>}
    </fieldset>
  </Modal>;
}

export function NameDialog({ title, label, confirm, initial = "", location, onClose, onSubmit, privateSpace = false, icon }: { title: string; label: string; confirm: string; initial?: string; location?: string; privateSpace?: boolean; icon?: IconName; onClose: () => void; onSubmit: (value: string, destination: string) => Promise<void> }) {
  const [destination, setDestination] = useState(location ?? "");
  const [ready, setReady] = useState(true);
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const dot = initial.lastIndexOf(".");
    input.current?.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = value.trim();
    if (!ready || busy) return;
    if (!trimmed) { setError("名称不能为空"); return; }
    if (/[/\\]/.test(trimmed) || trimmed === "." || trimmed === "..") { setError("名称不能包含斜杠，也不能是 . 或 .."); return; }
    setBusy(true);
    try { await onSubmit(trimmed, destination); }
    catch (reason) { setError(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
    finally { setBusy(false); }
  }
  return (
    <Modal title={title} icon={icon} className={privateSpace || location && api.isPrivatePath(location) ? "private-dialog" : ""} onClose={onClose} dismissible={!busy} size={location === undefined ? "sm" : "md"}
      footer={<><Button disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" type="submit" form="name-form" loading={busy} disabled={!ready || !value.trim()}>{confirm}</Button></>}>
      <form id="name-form" className="form" onSubmit={submit} noValidate>
        <Field label={label} htmlFor="name-input" error={error}>
          <input id="name-input" ref={input} className="input" value={value} onChange={event => { setValue(event.target.value); setError(""); }} autoFocus />
        </Field>
        {location !== undefined && <DestinationPicker value={destination} onChange={next => { setReady(false); setDestination(next); }} onReady={setReady} />}
      </form>
    </Modal>
  );
}

/** 网格文件名：拆成主体、主体末尾与扩展名。桌面按普通文本两行截断；手机单行显示，在中间省略，保留主体末尾几位与扩展名
 *  （如 IMG_20…6000.png），同一批相似文件仍能区分，也不会在扩展名中间断行。 */
export function GridName({ name }: { name: string }) {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
  const stem = ext ? name.slice(0, dot) : name;
  const tail = [...stem].length > 8 ? [...stem].slice(-4).join("") : "";
  const head = tail ? stem.slice(0, stem.length - tail.length) : stem;
  return <span className="grid-name-text"><span className="grid-name-stem">{head}</span>{(tail || ext) && <span className="grid-name-ext">{tail}{ext}</span>}</span>;
}
