/**
 * 桌面端窗口骨架（docs/desktop-client-design.md §5.4，desktop/DESIGN.md「布局」）：
 * 工具栏 · 侧栏 · 内容区 · 状态栏。文件助手在内容区上方浮动（§5.8）。
 * 页面名称（Section）与网页端一致，助手的 ui_navigate 等浏览器工具可以直接使用；
 * 「全部文件」是桌面端自己的文件浏览，其余页面先复用网页组件（§5.7）。
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import * as api from "../api";
import { baseName, getFileKind, parentPath } from "../files";
import { GridName } from "../user/files";
import { BRAND } from "../brand";
import { lazyView, preloadWhenIdle } from "../lazy";
import { LoadingState, Avatar, Button, EmptyState, Icon, LogoMark, Menu, formatBytes, toast, type IconName } from "../ui";
import { useAssistantConfig, type AssistantDockStatus } from "../user/assistant-hooks";
import { CacheTasksProvider } from "../user/cache";
import { type Command } from "../user/command-shortcut";
import { favoriteIcon, folderName, useFavorites, useFavoritesSync } from "../user/favorites";
import { DesktopFavorites } from "./favorites";
import { NavSection, useNavCollapsed, useNavHidden } from "./nav-section";
import { SpaceUsage } from "./space-usage";
import { useMediaMemory } from "../user/media-memory";
import { PreviewHost } from "../user/preview-host";
import type { PreviewChrome } from "../preview-modal";
import { TypeIcon, rowCover } from "./file-icon";
import { PrivateSessionProvider, usePrivateUnlocked } from "../user/private-session";
import { useUploadQueue } from "../user/uploads";
import { droppedUploadFiles, uploadFiles, type UploadFile } from "../user/upload-selection";
import { useDownloadActivity } from "../user/download-activity";
import { DRAG_TYPE, FileBrowser, draggedKeys, requestMove, type Entry, type FileSource, type FolderStats, type ViewMode } from "./files";
import { useDesktopAssistant } from "./assistant-tools";
import { IndexContext, type ContextTarget } from "./index-context";
import { knowledgePicker, useKnowledge } from "./knowledge";
import { SyncedFolders, syncOverview, useFolderSyncEnabled, useSyncPairs, useSyncedFolders } from "./sync";
import { type IndexRequest, reportIndexChange, usePlaybackCapture, useSmartIndexEnabled } from "./smart-index";
import { interceptAudio, WorkspacePlayer, usePlayerBridge } from "./player";
import { attachPlaybackSampler, deliverVideoSample, interceptVideo } from "./video";
import { interceptDocument, interceptImage, onPreviewFileChange } from "./file-preview-window";
import { touchIdUnlock } from "./biometric";
import { QuickUnlockContext } from "../user/private-quick-unlock";
import { coverQueue, gridCovers } from "./cover-cache";
import type { Change } from "./organize";
import { ResourceStatus, TransferSpeed, releaseWorkspaceMemory } from "./resource-status";
import { StoreStatus, localAvailable, localImageCopies, useMediaBadges, useStoreUsage } from "./local";
import { activeDownloads, activeUploads, openWithApp, startUpload as startNativeUpload, transfersAvailable, useNativeUploadSync, useTransferList } from "./transfers";
import { useArchiveActivity } from "./archives";
import { useDesktopUpload } from "./upload";
import { accountLabel, switchAccount } from "./accounts";
import { TaskPagerHost } from "./task-table";
import { useDownloadFirstPage, type DownloadPrefill } from "../user/download-state";
import { accountStore, folderSync, smartIndex, supportsIndexInfo, supportsIndexSearch, supportsKnowledge, supportsQuickSearch, onVideoSample, appSettings, localFetch, isMac, localStore, keyHint, nativeMenu, notifyInBackground, onNativeCommand, openOnServer, openServerSettings, platform, type UpdateState, reconnect, useClipboardUrl, useDesktopLinks, useOnline, usePending } from "./native";

const view = <LoadingState label="正在打开" />;
const SharePage = lazyView(() => import("../share"), module => module.SharePage, view);
const PrivateSpaceView = lazyView(() => import("../user/private"), module => module.PrivateSpaceView, view);
const MediaLibraryView = lazyView(() => import("../user/library"), module => module.MediaLibraryView, view);
const DesktopInbox = lazyView(() => import("./inbox"), module => module.DesktopInbox, view);
const DesktopShared = lazyView(() => import("./shared"), module => module.DesktopShared, view);
const DesktopTrash = lazyView(() => import("./trash"), module => module.DesktopTrash, view);
const KnowledgePage = lazyView(() => import("./knowledge-page"), module => module.KnowledgePage, view);
const DesktopPalette = lazyView(() => import("./palette"), module => module.DesktopPalette);
const SyncPage = lazyView(() => import("./sync-page"), module => module.SyncPage, view);
const IndexPage = lazyView(() => import("./index-page"), module => module.IndexPage, view);
const StoragePage = lazyView(() => import("./storage-page"), module => module.StoragePage, view);
const TransfersPage = lazyView(() => import("./transfers-page"), module => module.TransfersPage, view);
const ArchivesPage = lazyView(() => import("./archives-page"), module => module.ArchivesPage, view);
const DownloadsPage = lazyView(() => import("./downloads"), module => module.DownloadsPage, view);
const AssistantDrawer = lazyView(() => import("../user/assistant"), module => module.AssistantDrawer);
const IDLE_VIEWS = [PrivateSpaceView, MediaLibraryView, DesktopInbox, DesktopShared, DesktopTrash, KnowledgePage, DesktopPalette, SyncPage, IndexPage, StoragePage, TransfersPage, ArchivesPage, DownloadsPage];

type Section = "files" | "recent" | "starred" | "shared" | "inbox" | "trash" | "private" | "music" | "photos" | "videos" | "books"
  | "uploads" | "downloads" | "archives" | "storage" | "share" | "index" | "knowledge" | "sync";
type Place = { section: Section; prefix: string };
const HISTORY_LIMIT = 100;
type NavItem = { key: Section; label: string; icon: IconName; count?: number; live?: boolean };

const TITLES: Record<Section, string> = {
  files: "全部文件", recent: "最近", starred: "收藏", shared: "我的分享", inbox: "收件箱", trash: "回收站", private: "私密空间",
  music: "音乐", photos: "相册", videos: "影视", books: "书籍", uploads: "传输", downloads: "下载任务",
  archives: "压缩与解压", storage: "本机存储", index:"智能索引", knowledge: "知识库", sync: "同步", share: "分享",
};
const VIEW_KEY = "tessera-desktop:view";
const PLACE_KEY = "tessera-desktop:place:";
const INDEX_ACCESS_KEY = "tessera-desktop:index-access:";
const LEGACY_TABS_KEY = "tessera-desktop:tabs:";

function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try { const value = localStorage.getItem(key) as T; return allowed.includes(value) ? value : fallback; } catch { return fallback; }
}
function store(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* 忽略 */ } }

function parsePlace(value: unknown): Place | undefined {
  if (!value || typeof value !== "object" || !("section" in value) || !("prefix" in value)) return;
  if (value.section === "sync" && !folderSync) return;
  if (value.section === "index" && !smartIndex || value.section === "knowledge" && !supportsKnowledge) return;
  if (typeof value.section === "string" && Object.hasOwn(TITLES, value.section) && typeof value.prefix === "string") {
    return { section: value.section as Section, prefix: value.prefix };
  }
}

function restorePlace(owner: string): Place {
  try {
    const current = parsePlace(JSON.parse(localStorage.getItem(PLACE_KEY + owner) ?? "null"));
    if (current) return current;
    // 旧版有多个标签，只继承最近使用的标签所在位置。
    const saved = JSON.parse(localStorage.getItem(LEGACY_TABS_KEY + owner) ?? "null") as { places?: unknown[]; active?: number } | null;
    if (Array.isArray(saved?.places)) {
      const legacy = parsePlace(saved.places[saved.active ?? 0]);
      if (legacy) return legacy;
    }
  } catch { /* 读不出来时打开全部文件 */ }
  return { section: "files", prefix: "" };
}

/**
 * 私密路径只在「私密空间」里打开：从本机存储、传输、最近、搜索、链接等处打开 .tgdrive/private/ 下的位置时转到私密空间
 * （路径导航从「私密空间」开始，不出现 .tgdrive／private）；其他 .tgdrive/ 系统区不可浏览，回到全部文件。
 */
function normalizePlace(place: Place): Place {
  if (place.section === "private") return { section: "private", prefix: api.isPrivatePath(place.prefix) ? place.prefix : api.PRIVATE_PREFIX + place.prefix };
  if (place.section === "files" && api.isPrivatePath(place.prefix)) return { section: "private", prefix: place.prefix };
  if (place.section === "files" && place.prefix.startsWith(".tgdrive/")) return { section: "files", prefix: "" };
  return place;
}

/** 搜索结果优先显示与文件最接近的目录，悬停和读屏仍提供完整路径。 */
function searchLocation(key: string) {
  const parts = parentPath(key.replace(/\/$/, "")).split("/").filter(Boolean);
  if (parts.length > 4) parts.splice(1, parts.length - 3, "…");
  return parts.length ? parts.join("  ›  ") : "全部文件";
}

/** 当前文件夹显示文件夹名，其余显示页面名。 */
function placeTitle(place: Place) {
  if ((place.section === "files" || place.section === "private") && place.prefix) {
    const root = place.section === "private" ? api.PRIVATE_PREFIX : "";
    if (place.prefix !== root) return folderName(place.prefix);
  }
  return TITLES[place.section];
}

function historyTitle(place: Place) {
  return place.section === "private" ? TITLES.private : placeTitle(place);
}

/** 「最近」「收藏」用桌面文件列表显示（平铺集合，FileSource）。 */
const RECENT_SOURCE: FileSource = {
  id: "recent", sort: { key: "modified", desc: true },
  load: (cursor, signal) => api.library("recent", { cursor: cursor ?? "", limit: 200 }, signal).then(page => ({ items: page.objects, next: page.next_cursor })),
  empty: { icon: "clock", title: "还没有文件", description: "按时间查看最近上传或保存的文件。" },
};
const STARRED_SOURCE: FileSource = {
  id: "starred", sort: { key: "modified", desc: true }, reloadOnStar: true,
  load: (cursor, signal) => api.starredFiles({ cursor: cursor ?? "", limit: 200 }, signal).then(page => ({ items: page.objects, next: page.next_cursor })),
  empty: { icon: "star", title: "还没有收藏", description: "右键点击文件，选择「加入收藏」。" },
};

/** 预览窗口的桌面外框（desktop/DESIGN.md「查看器」）：没有「更多」菜单，头部是本类型工具、用本机应用打开、下载与分享，底部是位置与快捷键。 */
const VIEWER_CHROME: PreviewChrome = { openWith: transfersAvailable ? file => void openWithApp(file) : undefined, icon: kind => <TypeIcon kind={kind} size="row" />, imageDock: true,
  localCopies: localStore ? localImageCopies : undefined, preloadImages: true };

// 传输进度和状态栏变化频繁，媒体集合只跟随自身参数和数据更新。
const DesktopMedia = memo(MediaLibraryView);

export function DesktopShell({ session, origin, onLogout, onSessionChange, externalFolder }: { externalFolder?: string | null; session: api.Session; origin?: string | null; onLogout: () => void; onSessionChange: (patch: Partial<api.Session>) => void }) {
  const owner = origin ? JSON.stringify([origin, session.username]) : session.username;
  const [history, setHistory] = useState(() => ({ entries: [normalizePlace(restorePlace(owner))], index: 0 }));
  const place = history.entries[history.index];
  const back = history.entries[history.index - 1], forward = history.entries[history.index + 1];
  // 仅记住当前工作区的位置。访问历史、私密子目录和分享令牌不写入本机设置。
  const previousPlace = useRef(place);
  const previousPrefix = previousPlace.current.section === place.section ? previousPlace.current.prefix : undefined;
  useEffect(() => {
    previousPlace.current = place;
    const saved = place.section === "private" ? { section: "private", prefix: api.PRIVATE_PREFIX }
      : place.section === "share" ? { section: "files", prefix: "" } : place;
    store(PLACE_KEY + owner, JSON.stringify(saved));
  }, [owner, place]);
  const section = place.section;
  const navigate = useCallback((wanted: Section, prefix = "") => {
    const next = normalizePlace({ section: wanted, prefix });
    setHistory(current => {
      const here = current.entries[current.index];
      if (here.section === next.section && here.prefix === next.prefix) return current;
      // 回退后进入新位置时，放弃原来的前进记录。
      const entries = current.entries.slice(Math.max(0, current.index + 2 - HISTORY_LIMIT), current.index + 1);
      entries.push(next);
      return { entries, index: entries.length - 1 };
    });
  }, []);
  // 仅普通文件夹可开标签。只保存位置，不保留后台文件列表、选中项或私密目录。
  const [changes, setChanges] = useState<Change[]>([]);
  const [tabs, setTabs] = useState({ paths: [""], current: 0 });
  const tabStrip = useRef<HTMLElement>(null);
  useEffect(() => {
    if (section === "files") tabStrip.current?.querySelector(".is-active")?.scrollIntoView({block:"nearest", inline:"nearest"});
  }, [section, tabs.current, tabs.paths.length]);
  const paths = tabs.paths.map((path,i) => section === "files" && tabs.current === i ? place.prefix : path);
  useEffect(() => {
    if (section !== "files") return;
    setTabs(prev => prev.paths[prev.current] === place.prefix ? prev : { ...prev, paths: prev.paths.map((path,i) => i === prev.current ? place.prefix : path) });
  }, [section, place.prefix]);
  function newTab(path: string) {
    if (api.isPrivatePath(path) || path.startsWith(".tgdrive/") || path && (!path.endsWith("/") ||
        path.startsWith("/") || path.includes("\\") || path.split("/").some(part => part === "." || part === ".."))) return;
    if (paths.length >= 12) { toast.info("最多同时打开 12 个文件夹标签"); return; }
    setTabs({ paths: [...paths,path], current: paths.length });
    navigate("files",path);
  }
  function selectTab(current: number) {
    setTabs({ paths, current });
    navigate("files",paths[current]);
  }
  function closeTab(index: number) {
    if (paths.length < 2) return;
    const next = paths.filter((_,i) => i !== index);
    const current = index < tabs.current ? tabs.current-1 : Math.min(next.length-1,tabs.current);
    setTabs({ paths:next, current });
    if (index === tabs.current) navigate("files",next[current]);
  }
  useEffect(() => {
    const add = (event: Event) => {
      const path = (event as CustomEvent).detail;
      if (typeof path === "string" && ["files","recent","starred"].includes(section)) newTab(path);
    };
    const shortcut = (event: KeyboardEvent) => {
      if (section !== "files" || event.defaultPrevented || event.isComposing || event.altKey || !(isMac ? event.metaKey : event.ctrlKey) ||
        document.querySelector(".modal-backdrop:not(.is-minimized), .menu") || (event.target instanceof HTMLElement && event.target.closest("input,textarea,[contenteditable=true]"))) return;
      if (event.key.toLowerCase() === "t" && !event.shiftKey) { event.preventDefault(); if (!event.repeat) newTab(""); }
      else if (event.key === "Tab" && paths.length>1) { event.preventDefault(); selectTab((tabs.current + (event.shiftKey ? -1 : 1) + paths.length) % paths.length); }
    };
    window.addEventListener("tessera:folder-tab",add);
    document.addEventListener("keydown",shortcut);
    return () => { window.removeEventListener("tessera:folder-tab",add); document.removeEventListener("keydown",shortcut); };
  }, [section, tabs, place.prefix, navigate]);
  const moveHistory = useCallback((step: -1 | 1) => {
    setHistory(current => {
      const index = current.index + step;
      return current.entries[index] ? { ...current, index } : current;
    });
  }, []);
  // 助手的桌面端执行（§7.8）：上报能力、执行下载／本机存储／传输工具、渲染桌面卡片。
  // 助手的上传卡片：用户选好文件后走与工具栏相同的上传流程（desktopUpload 在下面定义，回调执行时已经可用）。
  // 智能索引总开关（按设备，默认关闭）：关闭时不显示入口，也不向主进程发任何索引请求。
  const indexSetting = useSmartIndexEnabled();
  const indexOn = !!smartIndex && indexSetting === true;
  // 文件夹同步（实验功能，按设备，默认关闭）。
  const syncSetting = useFolderSyncEnabled();
  const syncPairs = useSyncPairs(syncSetting === true);
  const syncState = syncOverview(syncPairs), syncedFolders = useSyncedFolders(syncPairs);
  // 同步写过云端文件后刷新文件列表与用量；第一次读到的状态不算变化。
  const syncChanges = syncPairs?.length ? syncPairs.map(pair => `${pair.id}:${pair.changes}`).join() : "", seenChanges = useRef("");
  useEffect(() => {
    if (seenChanges.current && syncChanges && seenChanges.current !== syncChanges) { setRevision(value => value + 1); refreshUsage(); }
    seenChanges.current = syncChanges;
  }, [syncChanges]);
  useEffect(() => { if (section === "sync" && syncSetting === false) navigate("files"); }, [section, syncSetting, navigate]);
  // 「查询本机内容」按账号记住选择；总开关关闭时不生效，但保留选择。
  const accessKey = INDEX_ACCESS_KEY + session.bucket_id;
  const [indexChoice, setIndexChoice] = useState({ key: accessKey, on: stored(accessKey, ["1", "0"], "0") === "1" });
  if (indexChoice.key !== accessKey) setIndexChoice({ key: accessKey, on: stored(accessKey, ["1", "0"], "0") === "1" });
  const indexAccess = indexOn && indexChoice.key === accessKey && indexChoice.on;
  const setIndexAccess = useCallback((on: boolean) => { store(accessKey, on ? "1" : "0"); setIndexChoice({ key: accessKey, on }); }, [accessKey]);
  // 关闭后（或恢复上次位置时已经关闭）离开智能索引页。
  useEffect(() => { if ((section === "index" || section === "knowledge") && indexSetting === false) navigate("files"); }, [section, indexSetting, navigate]);
  useEffect(() => {
    const bucket = session.bucket_id;
    if (!indexAccess || !smartIndex || !bucket) return;
    return () => { void smartIndex?.({csrf:session.csrf_token,bucket,op:"revokeAssistant"}).catch(()=>undefined); };
  },[indexAccess,session.csrf_token,session.bucket_id]);
  // 个人知识库：列表给知识库页和助手的选择器共用，助手只能查这里选用的。
  const assistant = useAssistantConfig(true);
  const [assistantVisible, setAssistantVisible] = useState(false);
  const [excerpt,setExcerpt]=useState<ContextTarget>();
  useEffect(()=>{ if (!indexOn) setExcerpt(undefined); },[indexOn]);
  const knowledge = useKnowledge(session, indexOn, section === "knowledge" || assistantVisible);
  const assistantClient = useDesktopAssistant(session, section, navigate, (files, target) => void desktopUpload.begin(uploadFiles(files), target), indexOn ? indexAccess : undefined,
    knowledge.on ? knowledge.list?.bases.filter(base => knowledge.selected.includes(base.id)) : undefined, knowledge.only && !!assistant.config?.knowledge_only, knowledge.question?.focus);
  usePlayerBridge();
  useEffect(() => onVideoSample?.(value => deliverVideoSample(value)), []);
  usePlaybackCapture(session, indexOn);
  // 离线下载结束（§4.7）：窗口不在前台时发系统通知，点击打开离线下载页。
  useEffect(() => {
    const finished = (event: Event) => {
      const tasks = (event as CustomEvent<{ tasks: api.DownloadTask[] }>).detail?.tasks ?? [];
      const failed = tasks.filter(task => task.status === "failed"), done = tasks.length - failed.length;
      const name = (task: api.DownloadTask) => task.private ? "私密空间的文件" : `「${baseName(task.key)}」`;
      if (done) notifyInBackground("下载任务完成", done === 1 ? `${name(tasks.find(task => task.status !== "failed")!)}已保存` : `${done} 个任务已完成`, "go:downloads", "offline");
      if (failed.length) notifyInBackground("下载任务失败", failed.length === 1 ? `${name(failed[0])}：${failed[0].error ?? "下载失败"}` : `${failed.length} 个任务失败`, "go:downloads", "failures");
    };
    window.addEventListener("tessera:downloads-finished", finished);
    return () => window.removeEventListener("tessera:downloads-finished", finished);
  }, []);

  const [usage, setUsage] = useState<{ used_bytes: number; quota_bytes: number | null; id: number } | null>(null);
  const refreshTimer = useRef<number | undefined>();
  const refreshUsage = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      void api.me().then(value => setUsage({ used_bytes: value.used_bytes, quota_bytes: value.quota_bytes, id: value.id })).catch(() => undefined);
    }, 300);
  }, []);
  useEffect(() => { refreshUsage(); return () => window.clearTimeout(refreshTimer.current); }, [refreshUsage]);

  const [revision, setRevision] = useState(0);
  const mediaMemory = useMediaMemory(revision, session.unlocked !== false);
  useEffect(() => {
    const release = () => { for (const snapshots of Object.values(mediaMemory)) snapshots.clear(); };
    window.addEventListener("tessera:release-memory", release);
    return () => window.removeEventListener("tessera:release-memory", release);
  }, [mediaMemory]);
  useEffect(() => onPreviewFileChange(key => {
    void api.fileInfo(key).then(api.announceFileUpdated).catch(() => undefined);
  }, () => {
    if (section === "private") setRevision(value => value + 1);
  }), [section]);
  /** 状态与当前页面及路径绑定，切换或锁定私密空间时不沿用上一页的项目。 */
  const location = JSON.stringify([section, place.prefix]);
  const [pageStatus, setPageStatus] = useState<{ location: string; text: string } | null>(null);
  const reportPage = useCallback((text: string) => setPageStatus(current =>
    current?.location === location && current.text === text ? current : { location, text }), [location]);
  // 断网使用（§4.9 [2]）：离线时显示本机保存的内容；重新连上后刷新会话、用量与当前列表。
  const online = useOnline();
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) {
      void api.restoreSession().then(onSessionChange).catch(() => undefined);
      refreshUsage();
      setRevision(value => value + 1);
      toast.success("已重新连接到服务器");
    }
    wasOnline.current = online;
  }, [online]);
  // 待同步的操作提交后刷新列表与用量。
  const pendingOps = usePending(() => { setRevision(value => value + 1); refreshUsage(); });
  const uploads = useUploadQueue(() => {
    window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { all: true } }));
    refreshUsage();
  });
  const webUploadsActive = uploads.jobs.filter(job => job.status === "queued" || job.status === "uploading").length;
  // 下载到文件夹（主进程的传输队列）：数量显示在侧栏「传输」与状态栏。
  const transferState = useTransferList(true, section === "uploads" ? "transfers" :
    section === "downloads" && !localFetch?.page ? "all" : "activity");
  const { list: transferList, activity } = transferState;
  const fileDownloads = activity?.downloads ?? activeDownloads(transferList);
  const uploadsActive = webUploadsActive + (activity?.uploads ?? activeUploads(transferList));
  // 主进程上传完成：刷新列表与用量；封面与显示尺寸在页面里生成。
  useNativeUploadSync(refreshUsage);
  const pendingChanges = activity?.modified ?? transferList?.opens.filter(item => item.status === "modified").length ?? 0;
  const transfersActive = uploadsActive + fileDownloads;
  // 下载任务：服务器上的进行中任务＋本机任务（排队、下载、封装、上传）。
  const downloadsActive = useDownloadActivity(true, revision, refreshUsage)
    + (activity?.fetches ?? transferList?.fetches?.filter(task => task.status === "queued" || task.status === "running" || task.status === "uploading").length ?? 0);
  // 本机存储：正在保存（下载中与排队）的文件数；压缩与解压：进行中的任务数。
  const storageState = useStoreUsage(section !== "storage");
  const { usage: storeUsage } = storageState;
  const storeActive = storeUsage && !storeUsage.signedOut ? (storeUsage.downloading ?? 0) + (storeUsage.queued ?? 0) : 0;
  const archivesActive = useArchiveActivity(revision);
  const uploadsRef = useRef(uploads); uploadsRef.current = uploads;
  useEffect(() => {
    const locked = () => {
      uploadsRef.current.cancelPrivate();
      setHistory(current => {
        if (!current.entries.some(entry => entry.section === "private" && entry.prefix !== api.PRIVATE_PREFIX)) return current;
        // 锁定时相邻私密目录合并成一个解锁入口，前后普通页面仍可访问。
        const entries: Place[] = [];
        let index = 0;
        current.entries.forEach((entry, i) => {
          if (entry.section !== "private") entries.push(entry);
          else if (entries.at(-1)?.section !== "private") entries.push({ section: "private", prefix: api.PRIVATE_PREFIX });
          if (i === current.index) index = entries.length - 1;
        });
        return { entries, index };
      });
    };
    window.addEventListener("tessera:private-locked", locked);
    return () => window.removeEventListener("tessera:private-locked", locked);
  }, []);

  const [view, setViewState] = useState<ViewMode>(() => stored(VIEW_KEY, ["list", "grid"] as const, "list"));
  const setView = (value: ViewMode) => { setViewState(value); store(VIEW_KEY, value); };
  const [gridStep, setGridStepState] = useState(() => Math.max(0, Math.min(GRID_SIZES.length - 1, Number(localStorage.getItem(GRID_SIZE_KEY)) || 0)));
  const setGridStep = (value: number) => { setGridStepState(value); try { localStorage.setItem(GRID_SIZE_KEY, String(value)); } catch { /* 只在本次有效 */ } };
  const [pagerHost, setPagerHost] = useState<HTMLDivElement | null>(null);
  const [filterHost, setFilterHost] = useState<HTMLDivElement | null>(null);
  const [folderActions, setFolderActions] = useState<HTMLDivElement | null>(null);

  const [reportedSelection, setSelection] = useState<{ location: string; items: Entry[] } | null>(null);
  const [reportedStats, setStats] = useState<{ location: string; value: FolderStats } | null>(null);
  const reportSelection = useCallback((items: Entry[]) => setSelection({ location, items }), [location]);
  const reportStats = useCallback((value: FolderStats | null) => {
    if (value) setStats({ location, value });
    else setStats(current => current?.location === location ? null : current);
  }, [location]);
  const selection = reportedSelection?.location === location ? reportedSelection.items : [];
  const stats = reportedStats?.location === location ? reportedStats.value : null;
  // 刷新：按钮转动到列表读完（文件夹会读完全部页再按当前排序整体替换），至少转半秒，让点击有反馈。
  const [refreshing, setRefreshing] = useState(false);
  const refreshState = useRef<{ started: number; sawLoading: boolean; timer?: number }>({ started: 0, sawLoading: false });
  const refreshList = () => {
    window.clearTimeout(refreshState.current.timer);
    refreshState.current = { started: Date.now(), sawLoading: false, timer: window.setTimeout(() => setRefreshing(false), 30000) };
    setRefreshing(true);
    setRevision(value => value + 1);
  };
  useEffect(() => {
    if (!refreshing) return;
    const state = refreshState.current;
    if (stats?.loading) { state.sawLoading = true; return; }
    if (!state.sawLoading && Date.now() - state.started < 3000) return;
    const timer = window.setTimeout(() => { window.clearTimeout(state.timer); setRefreshing(false); }, Math.max(0, 500 - (Date.now() - state.started)));
    return () => window.clearTimeout(timer);
  }, [refreshing, stats?.loading]);

  // 上传：工具栏按钮、把文件拖进列表、拖到窗口任意位置，都先弹出网页端的上传确认（可以改目标与公开设置）。
  // 选好文件直接上传；同名时才询问（./upload.tsx）。原生上传接不住的项目（如粘贴的图片）交给网页上传队列。
  const desktopUpload = useDesktopUpload((list, destination) => void startNativeUpload(list, false, destination,
    rest => uploads.enqueue(rest.map(({ file, path }) => ({ file, path: `${destination}${path}`, isPublic: false })))));
  const fileInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null);
  const chosenUploadTarget = useRef("");
  useEffect(() => { if (folderInput.current) folderInput.current.webkitdirectory = true; }, []);
  const uploadTarget = section === "files" || section === "private" ? place.prefix : section === "inbox" ? stats?.prefix ?? "" : "";
  const startUpload = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    if (api.isPrivatePath(chosenUploadTarget.current) && !api.getPrivateAccess()) return;
    void desktopUpload.begin(uploadFiles(list), chosenUploadTarget.current);
  };
  const dropUpload = async (transfer: DataTransfer, destination = uploadTarget) => {
    try {
      const picked = await droppedUploadFiles(transfer);
      if (api.isPrivatePath(destination) && !api.getPrivateAccess()) return;
      void desktopUpload.begin(picked, destination);
    } catch (reason) { toast.error(api.errorMessage(reason, "无法读取拖入的文件")); }
  };
  const chooseUpload = (prefix: string, directory = false) => {
    chosenUploadTarget.current = prefix;
    (directory ? folderInput : fileInput).current?.click();
  };
  async function uploadMenu(prefix: string) {
    const choice = await nativeMenu([{ id: "files", label: "上传文件" }, { id: "folder", label: "上传文件夹" }]);
    if (api.isPrivatePath(prefix) && !api.getPrivateAccess()) return;
    if (choice === "files" || (choice === null && platform === "other")) chooseUpload(prefix);
    else if (choice === "folder") chooseUpload(prefix, true);
  }

  // 文件助手：右侧浮层（§5.8）。可用时空闲预加载分块。
  const assistantAvailable = Boolean(assistant.config?.available);
  const [assistantStatus, setAssistantStatus] = useState<AssistantDockStatus>({ running: false, pending: 0, private: false });
  const [assistantHost, setAssistantHost] = useState<HTMLElement | null>(null);
  const [conversationRequest, setConversationRequest] = useState<{ id: string } | null>(null);
  const closeAssistant = () => {
    setReferenceRequest(null);
    if (assistantHost?.contains(document.activeElement)) document.querySelector<HTMLButtonElement>('.dk-toolbar [aria-label="文件助手"]')?.focus({ preventScroll: true });
    setAssistantVisible(false);
    setConversationRequest(null);
  };
  useEffect(() => preloadWhenIdle([...(assistantAvailable ? [AssistantDrawer] : []), ...IDLE_VIEWS]), [assistantAvailable]);
  // 助手不可用时，用户多半会去浏览器里的管理后台配置：回到窗口时重新读取，不必重启应用。
  const assistantOff = assistant.config !== null && !assistantAvailable, refreshAssistant = assistant.refresh;
  useEffect(() => {
    if (!assistantOff) return;
    window.addEventListener("focus", refreshAssistant);
    return () => window.removeEventListener("focus", refreshAssistant);
  }, [assistantOff, refreshAssistant]);
  const explainAssistant = () => {
    refreshAssistant();
    const reason = assistant.config ? assistant.config.reason ?? "文件助手暂时不可用" : "正在读取文件助手的状态，请稍后再试";
    toast.info(reason, assistantOff && session.role === "admin" ? { label: "去配置", onClick: () => openOnServer("/admin/assistant") } : undefined);
  };
  const assistantOpen = assistantVisible && assistantAvailable;
  const toggleAssistant = () => {
    if (!assistantAvailable) return;
    if (assistantOpen) closeAssistant();
    else setAssistantVisible(true);
  };
  /** 「问助手」要引用的文件，助手面板加入草稿后清空。 */
  const [referenceRequest, setReferenceRequest] = useState<string[] | null>(null);
  const askAssistant = (entries: Entry[]) => {
    if (!assistantAvailable) { explainAssistant(); return; }
    setAssistantVisible(true);
    if (entries.length) setReferenceRequest(entries.map(entry => entry.key));
  };

  // 系统通知：一批上传结束、助手需要确认、助手的运行结束（窗口不在前台时，§5.8）。
  const uploadBatch = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const job of uploads.jobs) if (job.status === "queued" || job.status === "uploading") uploadBatch.current.add(job.id);
    if (webUploadsActive > 0 || !uploadBatch.current.size) return;
    const batch = uploads.jobs.filter(job => uploadBatch.current.has(job.id));
    uploadBatch.current = new Set();
    const done = batch.filter(job => job.status === "done").length, failed = batch.filter(job => job.status === "error").length;
    if (done || failed) notifyInBackground(failed ? "上传结束，有文件失败" : "上传完成", failed ? `${done} 个成功，${failed} 个失败` : `${done} 个文件已上传`, "go:uploads", failed ? "failures" : "transfers");
    // 主进程上传的通知由主进程发出（desktop/src/transfers.ts）。
  }, [uploads.jobs, webUploadsActive]);
  const previousAssistant = useRef(assistantStatus);
  useEffect(() => {
    const before = previousAssistant.current;
    previousAssistant.current = assistantStatus;
    // 正文写对话标题与回复的第一行；私密对话只写「私密对话」，不把内容放进系统通知。
    const title = assistantStatus.private ? "私密对话" : assistantStatus.title || "";
    if (assistantStatus.pending > before.pending)
      notifyInBackground("文件助手需要你确认", `${title ? `${title} · ` : ""}有 ${assistantStatus.pending} 项等待处理`, "open:assistant", "assistant");
    else if (before.running && !assistantStatus.running && !assistantStatus.pending)
      notifyInBackground(title ? `文件助手已完成 · ${title}` : "文件助手已完成", assistantStatus.reply || "点击查看回复", "open:assistant", "assistant");
  }, [assistantStatus]);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const sidebarId = useId();
  const favorites = useFavorites();
  useFavoritesSync(section, place.prefix);
  const privateUnlocked = usePrivateUnlocked();
  const downloadFirstPage = useDownloadFirstPage(session.unlocked !== false, online, privateUnlocked);
  const privateLocked = section === "private" && !privateUnlocked;
  const browserSection = section === "files" || section === "recent" || section === "starred" || ((section === "private" || section === "inbox") && !privateLocked && stats !== null);
  const canDropFiles = section !== "private" && section !== "inbox" || browserSection;

  const goUp = () => {
    if ((section === "files" || section === "private") && place.prefix && place.prefix !== api.PRIVATE_PREFIX) navigate(section, parentPath(place.prefix.replace(/\/$/, "")));
  };
  // 菜单栏命令（desktop/src/main.ts 的「显示」「前往」菜单）。
  const commandRef = useRef<(id: string) => void>(() => undefined);
  commandRef.current = id => {
    if (id === "performance:covers") appSettings?.reportCovers?.(coverQueue());
    else if (id === "go:memory") window.dispatchEvent(new Event("tessera:show-memory"));
    else if (id === "memory:release") releaseWorkspaceMemory();
    else if (id === "go:up") goUp();
    else if (id === "go:opened") navigate("uploads", "opened");
    else if (id === "go:account" || id === "go:keys") void appSettings?.open(id.slice(3));
    // 托盘「文件夹同步」：打开某个同步文件夹的详情，或对应的云端文件夹。
    else if (id.startsWith("go:sync:")) navigate("sync", id.slice(8));
    else if (id.startsWith("go:folder:")) navigate("files", id.slice(10));
    else if (id.startsWith("go:") && Object.hasOwn(TITLES, id.slice(3))) navigate(id.slice(3) as Section);
    else if (id === "view:list") setView("list");
    else if (id === "view:grid") setView("grid");
    else if (id === "view:refresh") refreshList();
    else if (id === "view:sidebar") setSidebarCollapsed(value => !value);
    // 与页面快捷键的条件一致：macOS 上页面没有处理的按键会落到菜单（如焦点在输入框里），此时不执行。
    else if ((id === "history:back" || id === "history:forward" || id === "tab:new") && (document.querySelector(".modal-backdrop:not(.is-minimized), .menu")
      || document.activeElement?.closest("input, textarea, select, [contenteditable=true], [role=textbox]"))) return;
    else if (id === "history:back") moveHistory(-1);
    else if (id === "history:forward") moveHistory(1);
    else if (id === "tab:new") { if (section === "files") newTab(""); }
    else if (id === "file:upload") { if (canDropFiles) chooseUpload(uploadTarget); }
    else if (id === "file:upload-folder") { if (canDropFiles) chooseUpload(uploadTarget, true); }
    else if (id === "file:new-folder") { if (browserSection) window.dispatchEvent(new Event("tessera:new-folder")); }
    else if (id === "toggle:assistant") toggleAssistant();
    else if (id === "open:assistant" && assistantAvailable) setAssistantVisible(true);
    else if (id === "search") setPaletteOpen(value => !value);
  };
  useEffect(() => onNativeCommand(id => commandRef.current(id)), []);
  // 在网格处理方向键之前接收历史快捷键，保留输入框、菜单、预览窗口自己的操作。
  useEffect(() => {
    const travel = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.ctrlKey) return;
      const step = isMac && event.metaKey && !event.altKey ? (event.key === "[" ? -1 : event.key === "]" ? 1 : 0)
        : !isMac && event.altKey && !event.metaKey ? (event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0) : 0;
      if (!step || document.querySelector(".modal-backdrop:not(.is-minimized), .menu") ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest("input, textarea, select, [role=textbox]")))) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) moveHistory(step);
    };
    document.addEventListener("keydown", travel, true);
    return () => document.removeEventListener("keydown", travel, true);
  }, [moveHistory]);
  // 没有应用外壳（在浏览器里调试 /desktop/）时，用键盘快捷键代替菜单栏。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(isMac ? event.metaKey : event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      const map: Record<string, string> = { k: "search", j: "toggle:assistant", "1": "view:list", "2": "view:grid", r: "view:refresh" };
      if (event.shiftKey || !map[key]) return;
      if (key !== "k" && document.querySelector(".modal-backdrop:not(.is-minimized)")) return;
      event.preventDefault();
      if (!event.repeat) commandRef.current(map[key]);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  async function logout() {
    uploads.cancelAll();
    await api.logout().catch(() => undefined);
    onLogout();
  }
  // 新版本：头像旁显示提示点，账号菜单第一项可直接更新（系统通知只出现一次）。
  const [update, setUpdate] = useState<UpdateState | null>(null);
  useEffect(() => {
    const updates = appSettings?.updates;
    if (!updates) return;
    let alive = true;
    void updates.state().then(value => { if (alive) setUpdate(value); }).catch(() => undefined);
    const stop = updates.subscribe(setUpdate);
    return () => { alive = false; stop(); };
  }, []);
  const install = update?.available && update.install?.version === update.available.version ? update.install : null;
  const updateItem = update?.available ? install?.phase === "ready" ? { id: "update", label: `重启并更新到 ${update.available.version}` }
    : install?.phase === "downloading" ? { id: "update", label: `正在下载新版本 ${update.available.version}（${install.percent}%）`, enabled: false }
    : { id: "update", label: `下载新版本 ${update.available.version}` } : null;
  const navHidden = useNavHidden();
  /** 侧栏条目的右键菜单：隐藏这一项，或恢复隐藏的项目（「全部文件」始终保留）。 */
  async function sideMenu(event: MouseEvent<HTMLButtonElement>, item: NavItem) {
    const hiddenItems = groups.flatMap(group => group.items).filter(entry => navHidden.hidden.includes(entry.key) && entry.key !== item.key);
    const menu = nativeMenu([
      { id: "hide", label: `从侧栏隐藏「${item.label}」`, enabled: item.key !== "files" },
      ...(hiddenItems.length ? [{ separator: true } as const, { id: "restore", label: "显示隐藏的项目", submenu: [
        ...hiddenItems.map(entry => ({ id: `show:${entry.key}`, label: entry.label })),
        ...(hiddenItems.length > 1 ? [{ separator: true } as const, { id: "show-all", label: "全部显示" }] : []),
      ] }] : []),
    ]);
    if (!menu) return;
    event.preventDefault();
    const choice = await menu;
    if (choice === "hide") { navHidden.hide(item.key); toast.info(`已从侧栏隐藏「${item.label}」，可在命令面板或菜单栏「前往」中打开`); }
    else if (choice === "show-all") navHidden.showAll();
    else if (choice?.startsWith("show:")) navHidden.show(choice.slice(5));
  }
  async function accountMenu(event: MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    const avatar = (button.querySelector(".avatar") ?? button).getBoundingClientRect();
    const x = Math.max(event.detail ? event.clientX : 0, avatar.right + 6);
    const saved = await accountStore?.list().catch(() => []) ?? [];
    const choice = await nativeMenu([
      ...(updateItem ? [updateItem, { separator: true } as const] : []),
      // 有多个账号时，打勾的那一项就是当前账号；只有一个时用一行文字说明登录的是谁。
      ...(saved.length > 1 ? saved.map(item => ({ id: `account:${item.id}`, label: accountLabel(item), checked: item.active }))
        : [{ id: "profile", label: accountLabel({ name: api.displayName(session), username: session.username, signedIn: true }), enabled: false }]),
      ...(accountStore ? [{ id: "add-account", label: "添加账号" }] : []), { separator: true },
      ...(appSettings ? [{ id: "settings", label: "设置", accelerator: "CommandOrControl+," }, { separator: true } as const] : []),
      { id: "docs", label: "浏览文档" }, { id: "web", label: "打开网页版" },
      ...(session.role === "admin" ? [{ id: "admin", label: "打开管理后台" }] : []),
      { separator: true }, { id: "server", label: "更换服务器" }, { id: "logout", label: "退出登录" },
    ], { x, bottom: avatar.bottom });
    const account = saved.find(item => choice === `account:${item.id}`);
    if (account) { if (!account.active) void switchAccount(account, origin ?? null); }
    else if (choice === "add-account") void switchAccount(null, origin ?? null);
    else if (choice === "docs") openOnServer("/docs");
    else if (choice === "web") openOnServer("/");
    else if (choice === "admin") openOnServer("/admin/");
    else if (choice === "server") openServerSettings();
    else if (choice === "settings") void appSettings?.open();
    else if (choice === "update") {
      const updates = appSettings?.updates;
      if (install?.phase === "ready" && updates?.install) void updates.install().catch(reason => toast.error(api.errorMessage(reason, "无法安装更新")));
      else void appSettings?.open("advanced");
    }
    else if (choice === "logout") void logout();
  }

  const groups: { label: string; items: NavItem[] }[] = [
    { label: "我的空间", items: [
      { key: "files", label: "全部文件", icon: "folder" }, { key: "recent", label: "最近", icon: "clock" }, { key: "starred", label: "收藏", icon: "star" },
      { key: "shared", label: "我的分享", icon: "globe" }, { key: "inbox", label: "收件箱", icon: "box" }, { key: "trash", label: "回收站", icon: "trash" },
      { key: "private", label: "私密空间", icon: privateUnlocked ? "unlock" : "lock" },
    ] },
    { label: "任务与存储", items: [
      { key: "uploads", label: "传输", icon: "upload", count: (transfersActive + pendingChanges) || undefined, live: transfersActive > 0 },
      ...(syncSetting ? [{ key: "sync" as const, label: "同步", icon: "refresh" as const, count: syncState.attention || undefined, live: syncState.running > 0 }] : []),
      { key: "downloads", label: "下载任务", icon: "link", count: downloadsActive || undefined, live: downloadsActive > 0 },
      ...(indexOn ? [{ key: "index" as const, label: "智能索引", icon: "search" as const }] : []),
      ...(knowledge.on ? [{ key: "knowledge" as const, label: "知识库", icon: "graduation" as const }] : []),
      ...(localAvailable ? [{ key: "storage" as const, label: "本机存储", icon: "hardDrive" as const, count: storeActive || undefined, live: storeActive > 0 }] : []),
      { key: "archives", label: "压缩与解压", icon: "archive", count: archivesActive || undefined, live: archivesActive > 0 },
    ] },
    { label: "媒体", items: [
      { key: "music", label: "音乐", icon: "music" }, { key: "photos", label: "相册", icon: "image" }, { key: "videos", label: "影视", icon: "film" }, { key: "books", label: "书籍", icon: "book" },
    ] },
  ];
  const favoriteActive = (section === "files" || section === "private") && favorites.some(item => item.path === place.prefix);
  // 进入某个页面时展开它所在的分组：当前页总是看得见（与网页端一致）。
  const navFold = useNavCollapsed();
  const activeGroup = groups.find(group => group.items.some(item => item.key === section))?.label;
  const nav = useRef<HTMLElement>(null);
  const currentGroup = favoriteActive ? "常用文件夹" : activeGroup;
  useEffect(() => { if (currentGroup) navFold.expand(currentGroup); }, [section, currentGroup, favoriteActive ? place.prefix : null]);
  useEffect(() => {
    if (!currentGroup) return;
    // 从命令面板或系统菜单跳转时，当前项可能在侧栏可见区域之外。只滚动侧栏，保留工作区位置。
    const panel = nav.current;
    if (!panel) return;
    const reveal = (item: HTMLElement | null) => {
      if (!item || item.closest(".is-collapsed")) return;
      const bounds = panel.getBoundingClientRect(), row = item.getBoundingClientRect();
      const inset = parseFloat(getComputedStyle(panel).scrollPaddingTop) || 0;
      if (row.top < bounds.top + inset) panel.scrollTop += row.top - bounds.top - inset;
      else if (row.bottom > bounds.bottom - inset) panel.scrollTop += row.bottom - bounds.bottom + inset;
    };
    const revealCurrent = () => reveal(panel.querySelector<HTMLElement>('[aria-current="page"]'));
    // 只为键盘移入的焦点滚动，且滚到获得焦点的那一项。鼠标按下侧栏下方的条目时它也会获得焦点，
    // 这时若退回去滚到当前页（如顶部的「全部文件」），条目会在松开鼠标前移走，点击落空、页面不切换。
    const revealFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) reveal(event.target);
    };
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(panel);
    panel.addEventListener("focusin", revealFocus);
    const group = panel.querySelector('[aria-current="page"]')?.closest(".dk-nav-items");
    if (group?.closest(".is-collapsed")) group.addEventListener("transitionend", revealCurrent, { once: true });
    return () => {
      observer.disconnect();
      panel.removeEventListener("focusin", revealFocus);
      group?.removeEventListener("transitionend", revealCurrent);
    };
  }, [section, currentGroup, favoriteActive ? place.prefix : null, sidebarCollapsed]);

  const commands: Command[] = [
    ...(indexOn ? [{ id:"act:index-search", label:"搜内容 · 中文搜图与文档全文", group:"操作", icon:"search" as const, run:()=>navigate("index") }] : []),
    ...(knowledge.on ? [{ id: "act:knowledge", label: "知识库 · 用自己的文件回答问题", group: "操作", icon: "graduation" as const, run: () => navigate("knowledge") }] : []),
    ...groups.flatMap(group => group.items.map(item => ({ id: `nav:${item.key}`, label: item.label, group: "前往", icon: item.icon, hint: group.label, run: () => navigate(item.key) }))),
    ...favorites.map(item => ({ id: `fav:${item.path}`, label: folderName(item.path), group: "常用文件夹", icon: favoriteIcon(item),
      hint: item.private ? "私密空间" : `/${item.path}`, run: () => navigate(item.private ? "private" : "files", item.path) })),
    ...(canDropFiles ? [{ id: "act:upload", label: "上传文件", group: "操作", icon: "upload" as const, run: () => chooseUpload(uploadTarget) }] : []),
    ...(assistantAvailable ? [{ id: "act:assistant", label: "文件助手", group: "操作", icon: "sparkle" as IconName, hint: keyHint("J"), run: toggleAssistant }] : []),
    ...(appSettings ? [
      { id: "act:account", label: "账号与安全", group: "操作", icon: "user" as const, run: () => void appSettings?.open("account") },
      { id: "act:keys", label: "访问密钥", group: "操作", icon: "key" as const, run: () => void appSettings?.open("keys") },
    ] : []),
    { id: "act:docs", label: "浏览文档", group: "操作", icon: "book", run: () => openOnServer("/docs") },
    ...(session.role === "admin" ? [{ id: "act:admin", label: "系统管理", group: "操作", icon: "settings" as IconName, hint: "在浏览器中打开", run: () => openOnServer("/admin/") }] : []),
    ...(appSettings ? [{ id: "act:settings", label: "设置", group: "操作", icon: "settings" as const, run: () => void appSettings!.open() }] : []),
    ...(accountStore ? [{ id: "act:switch-account", label: "切换账号", group: "操作", icon: "users" as IconName, hint: "选择或添加账号", run: () => void switchAccount(null, origin ?? null) }] : []),
    { id: "act:logout", label: "退出登录", group: "操作", icon: "logout", run: () => void logout() },
  ];

  // tessera:// 链接（§4.9 [2]）：文件夹直接打开；文件打开所在文件夹后选中并预览；分享在应用内查看（复用网页的分享页，可保存到自己的文件）。
  const [reveal, setReveal] = useState<string | null>(null);
  const [dismissPreviews, setDismissPreviews] = useState(0);
  useDesktopLinks(link => {
    setDismissPreviews(value => value + 1);
    if (link.kind === "conversation") {
      setConversationRequest({ id: link.id });
      setAssistantVisible(true);
      return;
    }
    if (link.kind === "share") { navigate("share", link.token); return; }
    // 资源抓取脚本的下载交接由用户在桌面确认，按本机执行。
    if (link.kind === "download") { startDownload(link.input, { path: link.path, private: link.private }, link.cookies, link.handoff); return; }
    if (!link.path || link.path.endsWith("/")) { navigate("files", link.path); return; }
    setReveal(link.path);
    navigate("files", parentPath(link.path));
  });

  // 剪贴板离线下载（§4.7 [2]）：窗口回到前台时剪贴板里有新网址，显示一条可关闭的提示；点「离线下载」才打开新建表单并填好地址。
  const [clipOffer, setClipOffer] = useState<string | null>(null);
  const [downloadPrefill, setDownloadPrefill] = useState<DownloadPrefill | null>(null);
  const downloadPrefillNonce = useRef(0);
  const consumeDownloadPrefill = useCallback((nonce: number) => {
    setDownloadPrefill(current => current?.nonce === nonce ? null : current);
  }, []);
  const startDownload = (input: string, destination?: { path: string; private: boolean }, cookies?: string, handoff?: true) => {
    setClipOffer(null);
    setDownloadPrefill({ input, nonce: ++downloadPrefillNonce.current, ...(destination ? { destination, local: true, cookies, handoff } : {}) });
    navigate("downloads");
  };
  useClipboardUrl(({ url, direct }) => { if (direct) startDownload(url); else setClipOffer(url); });

  // 文件浏览器把排序、创建和上传挂到工作区页头，锁定态和私密回收站不挂载这些入口。
  const openFolder = useCallback((prefix: string) => navigate("files", prefix), [navigate]);
  const openSync = useCallback((id: string) => navigate("sync", id), [navigate]);
  const openTrash = useCallback(() => navigate("trash"), [navigate]);
  const openLocalTrash = useCallback(() => {
    if (!folderSync?.openTrash) { toast.error(`请更新桌面版后再打开本机${isMac ? "废纸篓" : "回收站"}`); return; }
    void folderSync.openTrash().catch(() => toast.error(`没能打开本机${isMac ? "废纸篓" : "回收站"}`));
  }, []);
  const openMedia = useCallback((value: string) => navigate(section, value), [navigate, section]);
  const openPlace = (prefix: string, privateSpace?: boolean) => navigate(privateSpace || api.isPrivatePath(prefix) ? "private" : "files", prefix);
  // 从文件页带着文件夹或图片进入智能索引、知识库。离开后清掉，下次从侧栏进入是空白的查询。
  const [indexRequest, setIndexRequest] = useState<IndexRequest>();
  const [newBase, setNewBase] = useState<string>();
  const searchIndex = useCallback((request: Omit<IndexRequest, "nonce">) => { setIndexRequest({ ...request, nonce: Date.now() }); navigate("index"); }, [navigate]);
  const createBase = useCallback((folder: string) => { setNewBase(folder); navigate("knowledge"); }, [navigate]);
  useEffect(() => { if (section !== "index") setIndexRequest(undefined); if (section !== "knowledge") setNewBase(undefined); }, [section]);
  const usedNewBase = useCallback(() => setNewBase(undefined), []);
  const findSimilar = useCallback((key: string) => searchIndex({ similar: key }), [searchIndex]);
  // 索引里的文件只有路径、版本和大小，交给助手前取完整信息。
  const askIndexed = (entries: Entry[]) => {
    if (!assistantAvailable) { explainAssistant(); return; }
    void Promise.all(entries.map(entry => api.fileInfo(entry.key))).then(files => askAssistant(files.map(file => ({ kind: "file", key: file.key, file }))),
      reason => toast.error(api.errorMessage(reason, "无法读取文件信息")));
  };
  const indexActions = indexOn ? { onSearch: searchIndex, onKnowledge: knowledge.on ? createBase : undefined, info: supportsIndexInfo ? knowledge.invoke : undefined } : undefined;
  const browserProps = { externalFolder, view, gridSize: GRID_SIZES[gridStep], revision, filterHost, actionsHost: folderActions, onSelection: reportSelection, onStats: reportStats, onChanged: refreshUsage };
  const folderProps = (prefix: string) => ({ previousPrefix, onChooseUpload: () => chooseUpload(prefix),
    onUploadMenu: () => void uploadMenu(prefix), onDropFiles: (transfer: DataTransfer) => void dropUpload(transfer, prefix) });
  // 媒体的详情页（文件夹、专辑、歌单）由集合页头给出路径与标题，工作区不再显示自己的页头。
  const mediaDetail = (section === "music" || section === "photos" || section === "videos" || section === "books")
    && (place.prefix.startsWith("/") || place.prefix.startsWith("playlist:"));
  let content: ReactNode;
  switch (section) {
    case "files": content = <FileBrowser journal={{entries:changes,update:setChanges}} key={place.prefix} {...browserProps} {...folderProps(place.prefix)} indexActions={indexActions} prefix={place.prefix} reveal={reveal} onRevealed={() => setReveal(null)} onOpenFolder={openFolder}
      onAsk={assistantAvailable ? askAssistant : undefined} />; break;
    case "share": content = <SharePage key={place.prefix} token={place.prefix} openInApp={false} />; break;
    case "recent": case "starred": content = <FileBrowser key={section} {...browserProps} indexActions={indexActions} prefix="" source={section === "recent" ? RECENT_SOURCE : STARRED_SOURCE}
      onOpenFolder={openFolder} onAsk={assistantAvailable ? askAssistant : undefined} />; break;
    case "shared": content = <DesktopShared session={session} onChanged={refreshUsage} onOpenFolder={openFolder} onStats={reportPage} />; break;
    case "inbox": content = <DesktopInbox browser={prefix => <FileBrowser key={prefix} {...browserProps} {...folderProps(prefix)} prefix={prefix} onOpenFolder={openFolder}
      onAsk={assistantAvailable ? askAssistant : undefined} />} onStats={reportPage} />; break;
    case "trash": content = <DesktopTrash onChanged={refreshUsage} onOpenFolder={openFolder} onStats={reportPage} />; break;
    case "private": content = <PrivateSpaceView session={session} prefix={place.prefix} uploads={uploads} uploadRevision={revision} onOpenFolder={path => navigate("private", path)} onChanged={refreshUsage}
      autoUnlock={false} renderLocked={value => <DesktopPrivateGate {...value} />}
      renderFiles={value => <FileBrowser key={`${value.access}:${value.prefix}`} {...browserProps} {...folderProps(value.prefix)} prefix={value.prefix} onPlayback={value.onPlayback} onOpenFolder={path => navigate("private", path)} />}
      renderTrash={openTrashed => <DesktopTrash root={api.PRIVATE_PREFIX} onChanged={refreshUsage} onOpenFolder={openTrashed} onStats={reportPage} />} />; break;
    case "music": case "photos": case "videos": case "books":
      content = <DesktopMedia key={section + String(session.unlocked)} view={section} place={place.prefix} onPlace={openMedia} onOpenLocation={openFolder}
        folderLayout="workspace" thumbnailCache={gridCovers} memory={mediaMemory} onStats={reportPage} useBadges={useMediaBadges} toolsHost={folderActions} />; break;
    case "uploads": content = <TransfersPage state={transferState} pending={pendingOps} uploads={uploads} onOpenFolder={prefix => openPlace(prefix)} tab={place.prefix} onTab={tab => navigate("uploads", tab === "downloads" ? "" : tab)} onStats={reportPage} />; break;
    case "downloads": content = <DownloadsPage list={transferList} firstPage={downloadFirstPage} retryLocal={transferState.failed ? transferState.retry : undefined} onChanged={refreshUsage} onOpenFolder={openPlace} onCreated={() => setRevision(value => value + 1)}
      prefill={downloadPrefill} onPrefillConsumed={consumeDownloadPrefill} onStats={reportPage} />; break;
    case "archives": content = <ArchivesPage onOpenFolder={openPlace} onStats={reportPage} />; break;
    case "index": content = <IndexPage session={session} request={indexRequest} toolsHost={folderActions} onStats={reportPage} onOpenFolder={openFolder} onAsk={askIndexed} />; break;
    case "knowledge": content = <KnowledgePage newFolder={newBase} onNewFolderUsed={usedNewBase} onAskFiles={askIndexed} onSimilar={findSimilar} knowledge={knowledge} current={place.prefix} onOpen={id => navigate("knowledge", id)} toolsHost={folderActions} onStats={reportPage} onOpenFolder={openFolder} onAsk={(id,question,items) => {
      if (!assistantAvailable) { explainAssistant(); return; }
      knowledge.select([id]); knowledge.prepare(question ?? "",items); setAssistantVisible(true);
    }} />; break;
    case "sync": content = <SyncPage pairs={syncPairs} current={place.prefix} online={online} onOpen={openSync} toolsHost={folderActions} onStats={reportPage} onOpenFolder={openFolder} onOpenTrash={openTrash} onOpenLocalTrash={openLocalTrash} />; break;
    case "storage": content = <StoragePage state={storageState} onOpenLocation={openFolder} onStats={reportPage} />; break;
  }

  // 桌面设计的页面铺满内容区；其余复用的网页页面放在 .main-inner 里。
  const fullBleed = browserSection || section === "private" || section === "inbox" || section === "trash" || section === "shared";
  const shownPrefix = privateLocked ? api.PRIVATE_PREFIX : place.prefix;
  const privateTrash = section === "private" && !privateLocked && !stats && pageStatus?.location === location;
  const openBase = section === "knowledge" ? knowledge.list?.bases.find(base => base.id === place.prefix) : undefined;
  const openPair = section === "sync" ? syncPairs?.find(pair => pair.id === place.prefix) : undefined;
  const title = privateTrash ? "私密回收站" : openBase?.name ?? openPair?.local.split(/[\\/]/).filter(Boolean).pop() ?? placeTitle({ section, prefix: shownPrefix });
  useEffect(() => { document.title = `${title} · Tessera`; }, [title]);
  const status = privateLocked ? "已锁定" : stats ? statusText(stats, selection)
    : section === "files" || section === "recent" || section === "starred" ? "正在读取…"
    : pageStatus?.location === location ? pageStatus.text : "";
  const activities: { id: string; label: string; icon: IconName; open: () => void; warning?: boolean }[] = [];
  if (pendingOps.length) activities.push({ id: "pending", label: `${pendingOps.length} 项待同步`, icon: "clock", open: () => navigate("uploads", "pending"), warning: pendingOps.some(item => item.status === "failed") });
  if (syncState.label) activities.push({ id: "sync", label: syncState.label, icon: "refresh", open: () => navigate("sync"), warning: syncState.attention > 0 });
  if (privateUnlocked) activities.push({ id: "private", label: "私密空间已解锁", icon: "unlock", open: () => navigate("private") });
  if (uploadsActive) activities.push({ id: "uploads", label: `上传 ${uploadsActive}`, icon: "upload", open: () => navigate("uploads", "uploads") });
  if (fileDownloads) activities.push({ id: "downloads", label: `下载到本机 ${fileDownloads}`, icon: "download", open: () => navigate("uploads") });
  if (pendingChanges) activities.push({ id: "edited", label: `${pendingChanges} 个本机修改未上传`, icon: "edit", open: () => navigate("uploads", "opened") });
  if (downloadsActive) activities.push({ id: "offline", label: `下载任务 ${downloadsActive}`, icon: "link", open: () => navigate("downloads") });
  const sidebarToggleLabel = sidebarCollapsed ? "展开侧栏" : "收起侧栏";

  return <QuickUnlockContext.Provider value={touchIdUnlock}><PrivateSessionProvider enabled>
    {/* 网页端的本机缓存依赖 Service Worker，桌面端不使用（docs/desktop-client-design.md §7.3）：关闭后复用的网页组件不显示缓存入口；
        本机状态由桌面界面自己显示（./local.tsx，经主进程的本机文件引擎）。 */}
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
    <PreviewHost enabled privateAllowed={section === "private" || section === "downloads"} intercept={request => {
      if (indexOn && supportsIndexSearch && request.position && /\.(?:docx|xlsx|xlsm|pptx)$/i.test(request.file.key) && !api.isPrivatePath(request.file.key)) {
        setExcerpt({...request.position,key:request.file.key,etag:request.file.etag});
        return true;
      }
      const taken = request.position ? false : interceptAudio(request) || interceptVideo(request) || interceptImage(request) || interceptDocument(request);
      // 留在工作区播放的视频：开启播放采样时挂上画面回调（交给播放窗口的由窗口自己回传）。
      if (!taken) attachPlaybackSampler(request);
      return taken;
    }} chrome={VIEWER_CHROME} dismiss={dismissPreviews}>
    <div className={`dk-window${sidebarCollapsed ? " is-sidebar-collapsed" : ""}`} onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => { if (event.dataTransfer.types.includes("Files") && !event.defaultPrevented) { event.preventDefault(); if (canDropFiles) void dropUpload(event.dataTransfer); } }}>
      <header className="dk-toolbar dk-drag">
        <div className="dk-toolbar-start">
          <button type="button" className="dk-tool dk-sidebar-toggle" aria-label={sidebarToggleLabel} title={sidebarToggleLabel}
            aria-controls={sidebarId} aria-expanded={!sidebarCollapsed} onClick={() => setSidebarCollapsed(value => !value)}>
            <Icon name="sidebar" size={16} />
          </button>
          <span className="dk-window-brand"><LogoMark size={20} />{BRAND}</span>
          <div className="dk-history" role="group" aria-label="浏览历史">
            <button type="button" className="dk-tool" aria-label="后退" disabled={!back} onClick={() => moveHistory(-1)}
              aria-keyshortcuts={isMac ? "Meta+[" : "Alt+ArrowLeft"} title={`后退${back ? "到" + historyTitle(back) : ""}（${isMac ? "⌘[" : "Alt+←"}）`}>
              <Icon name="chevronLeft" size={18} />
            </button>
            <button type="button" className="dk-tool" aria-label="前进" disabled={!forward} onClick={() => moveHistory(1)}
              aria-keyshortcuts={isMac ? "Meta+]" : "Alt+ArrowRight"} title={`前进${forward ? "到" + historyTitle(forward) : ""}（${isMac ? "⌘]" : "Alt+→"}）`}>
              <Icon name="chevronRight" size={18} />
            </button>
          </div>
        </div>
        <button type="button" className="dk-toolbar-search" title={`搜索文件与命令（${keyHint("K")}）`} aria-label="搜索文件与命令"
          aria-haspopup="dialog" aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"} onClick={() => setPaletteOpen(true)}>
          <Icon name="search" size={15} /><span>搜索文件与命令</span><kbd aria-hidden="true">{keyHint("K")}</kbd>
        </button>
        {assistantAvailable && <button type="button" className="dk-toolbar-assistant dk-tool" aria-label="文件助手"
          aria-description={assistantStatus.pending ? `${assistantStatus.pending} 项等待处理` : assistantStatus.running ? "正在处理" : undefined}
          aria-pressed={assistantOpen} aria-keyshortcuts={isMac ? "Meta+J" : "Control+J"} title={`文件助手（${keyHint("J")}）`} onClick={toggleAssistant}>
          <Icon name="sparkle" size={16} />
          {!!assistantStatus.pending ? <span className="dk-count is-muted" aria-hidden="true">{assistantStatus.pending}</span>
            : assistantStatus.running ? <i className="dk-live" aria-hidden="true" /> : null}
        </button>}
      </header>

      <aside id={sidebarId} className="dk-sidebar" aria-label="导航">
        {!online && <div className="dk-offline" role="status">
          <Icon name="cloudOff" size={14} /><span><strong>离线</strong>显示本机保存的内容</span>
          <button type="button" onClick={reconnect}>重试</button>
        </div>}
        <nav className="dk-nav" ref={nav}>
          {groups.map(group => ({ ...group, items: group.items.filter(item => !navHidden.hidden.includes(item.key) || item.key === section || item.count || item.live) }))
            .filter(group => group.items.length).map(group => <NavSection key={group.label} label={group.label} closed={!sidebarCollapsed && navFold.isCollapsed(group.label)}
            holdsActive={!favoriteActive && group.items.some(item => item.key === section)} onToggle={() => navFold.toggle(group.label)}>
            {group.items.map(item => <SideItem key={item.key} item={item} active={section === item.key && !favoriteActive}
              onClick={() => navigate(item.key)} onContextMenu={event => void sideMenu(event, item)}
              dropPath={item.key === "files" && section === "files" ? "" : undefined} />)}
          </NavSection>)}
          <DesktopFavorites current={section === "files" || section === "private" ? place.prefix : null}
            closed={!sidebarCollapsed && navFold.isCollapsed("常用文件夹")} onToggle={() => navFold.toggle("常用文件夹")}
            canMoveInto={item => item.private ? section === "private" : section === "files"}
            onOpen={item => navigate(item.private ? "private" : "files", item.path)} />
        </nav>
        <SpaceUsage summary={usage} local={localAvailable ? storeUsage : undefined} unlocked={privateUnlocked}
          collapsed={sidebarCollapsed} online={online} onManage={() => navigate("storage")} />
        <button type="button" className="dk-account" onClick={event => void accountMenu(event)} aria-label="账号菜单"
          aria-description={updateItem ? `有新版本 ${update!.available!.version}` : undefined} title={updateItem ? `账号菜单 · 有新版本 ${update!.available!.version}` : "账号菜单"} aria-haspopup="menu">
          <span className="dk-account-avatar"><Avatar name={api.displayName(session)} src={api.avatarUrl(session.avatar_version)} size={26} />
            {updateItem && <i className="dk-update-dot" aria-hidden="true" />}</span>
          <strong className="dk-account-text">{api.displayName(session)}</strong>
          <Icon name="more" size={15} />
        </button>
      </aside>

      <div className="dk-main">
        {section === "files" && paths.length > 1 && <nav ref={tabStrip} className="dk-folder-tabs" aria-label="文件夹标签">
          {paths.map((path,i) => <div key={i} className={i === tabs.current ? "is-active" : ""}>
            <button type="button" aria-current={i===tabs.current ? "page" : undefined} title={"/"+path} onClick={() => selectTab(i)}>
              <Icon name="folder" size={14}/><span>{baseName(path) || "全部文件"}</span></button>
            <button type="button" aria-label={"关闭标签 "+(baseName(path)||"全部文件")} onClick={() => closeTab(i)}><Icon name="x" size={13}/></button>
          </div>)}
          <button type="button" aria-label="新建标签页" title="新建标签页" onClick={() => newTab("")}><Icon name="plus" size={15}/></button>
        </nav>}
        {!mediaDetail && <header className="dk-workspace-header">
          <PathBar section={section} prefix={privateTrash ? api.PRIVATE_PREFIX : shownPrefix} title={title}
            parent={openBase ? { label: TITLES.knowledge, onOpen: () => navigate("knowledge") } : openPair && { label: TITLES.sync, onOpen: () => navigate("sync") }}
            onOpen={prefix => navigate(section === "private" ? "private" : "files", prefix)} />
          <div className="dk-workspace-tools">
            {browserSection && <ToolButton icon="refresh" label={refreshing ? "正在刷新" : "刷新"} hint={keyHint("R")} busy={refreshing} onClick={refreshList} />}
            {browserSection && <div className="dk-seg" role="group" aria-label="显示方式">
              <ToolButton icon="list" label="列表" hint={keyHint("1")} active={view === "list"} onClick={() => setView("list")} />
              <ToolButton icon="gridView" label="网格" hint={keyHint("2")} active={view === "grid"} onClick={() => setView("grid")} />
            </div>}
            {browserSection && view === "grid" && <div className="dk-seg dk-grid-size" role="group" aria-label="封面大小">
              {GRID_LABELS.map((label, step) => <button key={label} type="button" className={`dk-tool is-text${gridStep === step ? " is-on" : ""}`}
                aria-pressed={gridStep === step} title={`${label}封面`} onClick={() => setGridStep(step)}>{label}</button>)}
            </div>}
            <div className="dk-file-tools" ref={setFolderActions} />
          </div>
        </header>}
        <div className="dk-directory-filter-host" ref={setFilterHost} />
        {clipOffer && <div className="dk-clip" role="status">
          <Icon name="download" size={14} /><span>从剪贴板添加下载？<code title={clipOffer}>{clipOffer}</code></span>
          <button type="button" className="dk-button is-primary" onClick={() => startDownload(clipOffer)}>添加下载</button>
          <button type="button" className="dk-icon-button" aria-label="关闭" title="关闭" onClick={() => setClipOffer(null)}><Icon name="x" size={14} /></button>
        </div>}
        <div className="dk-workspace">
          <div key={section} className={`dk-content is-${section}`} id="main">
            <SyncedFolders.Provider value={syncedFolders}>{fullBleed ? content : <TaskPagerHost.Provider value={pagerHost}><div className="main-inner">{content}</div></TaskPagerHost.Provider>}</SyncedFolders.Provider>
          </div>
        </div>
        <div className="dk-task-pager-host" ref={setPagerHost} />
        {/* 助手浮层盖住整个主区（含页头），从工具栏下方到状态栏上方；关闭后保留组件及对话。 */}
        <div className="dk-assistant-panel" ref={setAssistantHost} />
      </div>

      <footer className="dk-status">
        <span>{status}</span>
        <span className={`dk-status-end${activities.length > 3 ? " has-many" : ""}`}>
          {!online && <button type="button" className="is-offline" onClick={reconnect} title="连不上服务器，点击重试"><Icon name="cloudOff" size={12} />离线</button>}
          {activities.map(item => <button type="button" key={item.id} className={`dk-status-activity${item.warning ? " is-offline" : ""}`} onClick={item.open}>
            <Icon name={item.warning ? "alert" : item.icon} size={12} />{item.label}</button>)}
          {!!activities.length && <Menu label="活动状态" className={`dk-status-menu${activities.some(item => item.warning) ? " is-offline" : ""}`} above
            items={activities.map(item => ({ label: item.label, icon: item.warning ? "alert" : item.icon, onSelect: item.open }))}>
            <Icon name={activities.some(item => item.warning) ? "alert" : "clock"} size={12} />活动
          </Menu>}
          <WorkspacePlayer />
          <TransferSpeed onOpen={() => navigate("uploads")} />
          <ResourceStatus />
          <StoreStatus usage={storeUsage} onOpen={() => navigate("storage")} />
        </span>
      </footer>
    </div>

    {excerpt && indexOn && <IndexContext target={excerpt} invoke={knowledge.invoke} close={()=>setExcerpt(undefined)}/>}
    {assistantAvailable && assistant.config && assistantHost && <>
      <AssistantDrawer knowledge={knowledgePicker(knowledge, () => navigate("knowledge"))} indexAccess={indexOn ? indexAccess : undefined} onIndexAccess={setIndexAccess} compactWelcome referenceRequest={referenceRequest} onReferenceRequestDone={() => setReferenceRequest(null)} selectedFiles={assistantOpen && !privateLocked && browserSection ? selection : undefined}
        composerPlaceholder="输入指令，或用 @ 引用文件" fileIcon={(kind, file) => <TypeIcon reuse kind={kind} cover={file ? rowCover(file) : undefined} size="row" />} open={assistantOpen} config={assistant.config} portal={assistantHost} client={assistantClient}
        onClose={closeAssistant} onStatus={setAssistantStatus}
        conversationRequest={conversationRequest}
        onConfigChanged={assistant.refresh} location={{ view: section, prefix: section === "files" || section === "private" ? place.prefix : "" }}
        onFilesChanged={() => { setRevision(value => value + 1); reportIndexChange(session); }} onNavigate={(next, prefix) => navigate(next, prefix ?? "")} />
    </>}
    {paletteOpen && <DesktopPalette session={session} contents={!!indexOn && supportsQuickSearch} onSearchIndex={q => searchIndex({ q })} commands={commands} showAllByDefault showCloseButton={false} locationModifier={isMac ? "⌘" : "Ctrl"}
      fileResult={(file, name) => ({
        icon: <TypeIcon kind={file.key.endsWith("/") ? "folder" : getFileKind(file.content_type, file.key)} cover={api.fileThumbnail(file)} />,
        name: file.key.endsWith("/") ? name : <GridName name={name} />,
        location: searchLocation(file.key),
      })}
      onClose={() => setPaletteOpen(false)} onOpenFolder={openFolder} />}
    {desktopUpload.dialog}
    <input ref={fileInput} type="file" multiple hidden aria-label="选择上传文件" onChange={event => { startUpload(event.target.files); event.target.value = ""; }} />
    <input ref={folderInput} type="file" multiple hidden aria-label="选择上传文件夹" onChange={event => { startUpload(event.target.files); event.target.value = ""; }} />
    </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider></QuickUnlockContext.Provider>;
}

function statusText(stats: FolderStats, selection: Entry[]) {
  if (stats.loading && !stats.count) return stats.reading ? `正在读取目录，已读取 ${stats.reading} 项…` : "正在读取…";
  const total = stats.filtered === undefined ? `${stats.complete ? "" : "已载入 "}${stats.count} 个项目`
    : `已筛选 ${stats.filtered} / ${stats.count} 项`;
  if (!selection.length) return total;
  const bytes = selection.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.file.size : entry.size ?? 0), 0);
  return `${total}，已选 ${selection.length} 个（${formatBytes(bytes)}）`;
}

/** 拖放目标：把文件列表里拖出的项目移到 path（同一区域内）。 */
function useDropTarget(path: string | undefined) {
  const [over, setOver] = useState(false);
  if (path === undefined) return { over: false, props: {} };
  return { over, props: {
    onDragOver: (event: DragEvent) => { if (!event.dataTransfer.types.includes(DRAG_TYPE)) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (event: DragEvent) => { setOver(false); const keys = draggedKeys(event.dataTransfer); if (!keys) return; event.preventDefault(); requestMove(keys, path); },
  } };
}

function SideItem({ item, active, muted, onClick, onContextMenu, dropPath }: { item: NavItem; active: boolean; muted?: boolean; onClick: () => void; onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void; dropPath?: string }) {
  const drop = useDropTarget(dropPath);
  const accessibleName = item.count ? `${item.label}，${item.count} 项` : item.live ? `${item.label}，进行中` : item.label;
  return <button type="button" className={`dk-nav-item dk-side-item${active ? " is-active" : ""}${muted ? " is-muted" : ""}${drop.over ? " is-drop-target" : ""}`}
    aria-label={accessibleName} title={item.label} aria-current={active ? "page" : undefined} onClick={onClick} onContextMenu={onContextMenu} {...drop.props}>
    <Icon name={item.icon} size={16} /><span>{item.label}</span>
    {item.count ? <em className={item.live ? "is-live" : ""}>{item.count}</em> : item.live ? <i className="dk-live" aria-label="进行中" /> : null}
  </button>;
}

function DesktopPrivateGate({ restoring, onUnlock }: { restoring: boolean; onUnlock: () => void }) {
  // 与其他页面的空状态同一套排版（字号、灰色图标、常规主按钮、位置），不单独放大。
  const heading = useId();
  return <section className="dk-page dk-private-gate" aria-labelledby={heading} aria-busy={restoring}>
    <EmptyState headingId={heading} icon="lock" title={restoring ? "正在检查解锁状态" : "私密空间已锁定"}
      description={restoring ? undefined : "验证后查看私密文件，闲置时自动锁定。"}
      action={restoring ? <span className="spinner" aria-hidden="true" /> : <Button variant="primary" onClick={onUnlock}>解锁</Button>} />
  </section>;
}

/** 网格封面的三档边长（px）：小即原来的大小，默认小。 */
const GRID_SIZES = [96, 144, 208];
const GRID_LABELS = ["小", "中", "大"];
const GRID_SIZE_KEY = "tessera.desktop.grid-cover";

function ToolButton({ icon, label, hint, onClick, active, busy }: { icon: IconName; label: string; hint?: string; onClick: () => void; active?: boolean; busy?: boolean }) {
  return <button type="button" className={`dk-tool${active ? " is-on" : ""}${busy ? " is-busy" : ""}`} aria-label={label} aria-pressed={active} aria-busy={busy || undefined}
    title={hint ? `${label}（${hint}）` : label} onClick={onClick}>
    <Icon name={icon} size={16} />
  </button>;
}

/** 路径栏：每一级都可以点击；私密空间的根写作「私密空间」。 */
function PathBar({ section, prefix, title, parent, onOpen }: { section: Section; prefix: string; title: string; /** 不是文件夹的上一级页面，如知识库列表。 */ parent?: { label: string; onOpen: () => void }; onOpen: (prefix: string) => void }) {
  const crumbs = useMemo(() => {
    if (section !== "files" && section !== "private") return [];
    const root = section === "private" ? api.PRIVATE_PREFIX : "";
    const rest = prefix.slice(root.length).split("/").filter(Boolean);
    return [{ label: section === "private" ? "私密空间" : "全部文件", prefix: root },
      ...rest.map((part, index) => ({ label: part, prefix: root + rest.slice(0, index + 1).join("/") + "/" }))];
  }, [section, prefix]);
  const parents = crumbs.slice(0, -1);
  const trail = parents.length > 3 ? [parents[0], parents[parents.length - 1]] : parents;
  const overflow = parents.length > 3 ? parents.slice(1, -1) : [];
  return <div className="dk-workspace-location">
    {parents.length > 0 && <nav className="dk-path" aria-label="位置">
      {trail.map((parent, index) => <span className="dk-path-step" key={parent.prefix}>
        {index === 1 && overflow.length > 0 && <span className="dk-path-step">
          <Menu label="上级文件夹" className="dk-path-more" align="start"
            items={overflow.map(item => ({ label: item.label, icon: "folder", onSelect: () => onOpen(item.prefix) }))} />
          <Icon name="chevronRight" size={11} />
        </span>}
        <Crumb label={parent.label} onOpen={() => onOpen(parent.prefix)} dropPath={parent.prefix} />
      </span>)}
    </nav>}
    {parent && <nav className="dk-path" aria-label="位置"><span className="dk-crumb"><button type="button" onClick={parent.onOpen}>{parent.label}</button><Icon name="chevronRight" size={11} /></span></nav>}
    <h1 className="dk-title" title={title}>{title}</h1>
  </div>;
}

function Crumb({ label, onOpen, dropPath }: { label: string; onOpen: () => void; dropPath: string }) {
  const drop = useDropTarget(dropPath);
  return <span className="dk-crumb"><button type="button" className={drop.over ? "is-drop-target" : ""} title={label} onClick={onOpen} {...drop.props}>{label}</button><Icon name="chevronRight" size={11} /></span>;
}
