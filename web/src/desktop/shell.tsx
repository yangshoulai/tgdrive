/**
 * 桌面端窗口骨架（docs/desktop-client-design.md §5.4，desktop/DESIGN.md「布局」）：
 * 侧栏 · 工具栏 · 内容面板 · 右侧栏（信息面板或助手栏，§5.8）· 状态栏。
 * 页面名称（Section）与网页端一致，助手的 ui_navigate 等浏览器工具可以直接使用；
 * 「全部文件」是桌面端自己的文件浏览，其余页面先复用网页组件（§5.7）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { Loadable, lazyComponent, preload } from "../lazy";
import { FullPageLoading } from "../shell";
import { Avatar, Icon, formatBytes, toast, type IconName } from "../ui";
import { useAssistantConfig, type AssistantDockStatus } from "../user/assistant-hooks";
import { CacheTasksProvider } from "../user/cache";
import { CommandPalette, type Command } from "../user/command-palette";
import { UserSettingsPage } from "../user/account";
import { ArchiveTasksView } from "../user/archive-tasks";
import { DownloadsView } from "../user/downloads";
import { folderName, useFavorites } from "../user/favorites";
import { DesktopInbox } from "./inbox";
import { SharePage } from "../share";
import { MediaLibraryView } from "../user/library";
import { PreviewHost } from "../user/preview-host";
import type { PreviewChrome } from "../files";
import { TypeIcon } from "./file-icon";
import { PrivateSpaceView } from "../user/private";
import { PrivateSessionProvider, usePrivateUnlocked } from "../user/private-session";
import { DesktopShared } from "./shared";
import { DesktopTrash } from "./trash";
import { UploadDialog, useUploadQueue } from "../user/uploads";
import { droppedUploadFiles, uploadFiles, type UploadFile } from "../user/upload-selection";
import { useDownloadActivity } from "../user/download-activity";
import { DRAG_TYPE, FileBrowser, draggedKeys, requestMove, type Entry, type FileSource, type FolderStats, type ViewMode } from "./files";
import { Inspector } from "./inspector";
import { useDesktopAssistant } from "./assistant-tools";
import { usePlayerBridge } from "./player";
import { interceptVideo } from "./video";
import { touchIdUnlock } from "./biometric";
import { QuickUnlockContext } from "../user/private-quick-unlock";
import { StoragePage, StoreStatus, localAvailable } from "./local";
import { TransfersPage, activeDownloads, activeUploads, openWithApp, startUpload as startNativeUpload, transfersAvailable, useNativeUploadSync, useTransferList } from "./transfers";
import { appSettings, isMac, keyHint, nativeMenu, notifyInBackground, onNativeCommand, openOnServer, openServerSettings, platform, reconnect, useClipboardUrl, useDesktopLinks, useOnline, usePending } from "./native";

const loadAssistant = () => import("../user/assistant");
const AssistantDrawer = lazyComponent(loadAssistant, module => module.AssistantDrawer);

type Section = "files" | "recent" | "starred" | "shared" | "inbox" | "trash" | "private" | "music" | "photos" | "videos" | "books"
  | "uploads" | "downloads" | "archives" | "storage" | "assistantPage" | "account" | "share";
type Place = { section: Section; prefix: string };
type NavItem = { key: Section; label: string; icon: IconName; count?: number; live?: boolean };

const TITLES: Record<Section, string> = {
  files: "全部文件", recent: "最近", starred: "收藏", shared: "我的分享", inbox: "收件箱", trash: "回收站", private: "私密空间",
  music: "音乐", photos: "相册", videos: "影视", books: "书籍", uploads: "传输", downloads: "离线下载",
  archives: "压缩与解压", storage: "本机存储", assistantPage: "文件助手", account: "设置", share: "分享",
};
const PANEL_KEY = "tessera-desktop:panel";
const VIEW_KEY = "tessera-desktop:view";
type Panel = "none" | "info" | "assistant";

function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try { const value = localStorage.getItem(key) as T; return allowed.includes(value) ? value : fallback; } catch { return fallback; }
}
function store(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* 忽略 */ } }

/** 应用内导航历史：工具栏的前进后退、菜单「前往」。桌面界面不改地址栏（窗口没有地址栏），刷新后回到全部文件。 */
/**
 * 标签页（§5「多标签页」[2]）：每个标签有自己的位置与前进后退历史，只有一个标签时不显示标签栏。
 * 退出时保存每个标签的当前位置（localStorage，按账号区分），下次打开时恢复；历史不保存。
 */
type Tab = { id: number; stack: Place[]; index: number };
const TABS_KEY = "tessera-desktop:tabs:";
const MAX_TABS = 20;
let tabSeq = 0;
const newTabOf = (place: Place): Tab => ({ id: ++tabSeq, stack: [place], index: 0 });
function restoreTabs(key: string): { tabs: Tab[]; active: number } {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as { places?: Place[]; active?: number } | null;
    const places = (saved?.places ?? []).filter(place => place && typeof place.prefix === "string" && place.section in TITLES).slice(0, MAX_TABS);
    if (places.length) {
      const tabs = places.map(newTabOf);
      return { tabs, active: tabs[Math.min(Math.max(saved?.active ?? 0, 0), tabs.length - 1)].id };
    }
  } catch { /* 读不出来：从一个标签开始 */ }
  const tab = newTabOf({ section: "files", prefix: "" });
  return { tabs: [tab], active: tab.id };
}

function useTabs(owner: string) {
  const key = TABS_KEY + owner;
  const [state, setState] = useState(() => restoreTabs(key));
  const current = state.tabs.find(tab => tab.id === state.active) ?? state.tabs[0];
  const place = current.stack[current.index];
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify({ places: state.tabs.map(tab => tab.stack[tab.index]), active: state.tabs.indexOf(current) })); } catch { /* 存不下不影响使用 */ }
  }, [state, key]);
  const update = useCallback((change: (tab: Tab) => Tab) => setState(value => ({ ...value, tabs: value.tabs.map(tab => tab.id === value.active ? change(tab) : tab) })), []);
  const go = useCallback((next: Place) => update(tab => {
    const now = tab.stack[tab.index];
    if (now.section === next.section && now.prefix === next.prefix) return tab;
    return { ...tab, stack: [...tab.stack.slice(0, tab.index + 1), next].slice(-100), index: Math.min(tab.index + 1, 99) };
  }), [update]);
  const back = useCallback(() => update(tab => tab.index > 0 ? { ...tab, index: tab.index - 1 } : tab), [update]);
  const forward = useCallback(() => update(tab => tab.index < tab.stack.length - 1 ? { ...tab, index: tab.index + 1 } : tab), [update]);
  /** 新标签页：默认打开当前位置（同访达）；放在当前标签右边并切换过去。 */
  const open = useCallback((next?: Place) => setState(value => {
    if (value.tabs.length >= MAX_TABS) return value;
    const from = value.tabs.find(tab => tab.id === value.active)!;
    const tab = newTabOf(next ?? from.stack[from.index]);
    const at = value.tabs.indexOf(from) + 1;
    return { tabs: [...value.tabs.slice(0, at), tab, ...value.tabs.slice(at)], active: tab.id };
  }), []);
  /** 关闭标签；关的是最后一个时返回 false（由调用方关闭窗口）。 */
  const close = useCallback((id?: number) => {
    if (state.tabs.length <= 1) return false;
    setState(value => {
      const target = id ?? value.active;
      const at = value.tabs.findIndex(tab => tab.id === target);
      if (at < 0 || value.tabs.length <= 1) return value;
      const tabs = value.tabs.filter(tab => tab.id !== target);
      return { tabs, active: target === value.active ? tabs[Math.min(at, tabs.length - 1)].id : value.active };
    });
    return true;
  }, [state.tabs.length]);
  const select = useCallback((id: number) => setState(value => value.tabs.some(tab => tab.id === id) ? { ...value, active: id } : value), []);
  const cycle = useCallback((delta: number) => setState(value => {
    const at = value.tabs.findIndex(tab => tab.id === value.active);
    return { ...value, active: value.tabs[(at + delta + value.tabs.length) % value.tabs.length].id };
  }), []);
  const tabs = state.tabs.map(tab => ({ id: tab.id, place: tab.stack[tab.index] }));
  return { place, go, back, forward, canBack: current.index > 0, canForward: current.index < current.stack.length - 1, tabs, active: current.id, open, close, select, cycle };
}

/** 标签上显示的名字：文件夹显示文件夹名，其余显示页面名。 */
function placeTitle(place: Place) {
  if ((place.section === "files" || place.section === "private") && place.prefix) {
    const root = place.section === "private" ? api.PRIVATE_PREFIX : "";
    if (place.prefix !== root) return folderName(place.prefix);
  }
  return TITLES[place.section];
}

/** 「最近」「收藏」用桌面文件列表显示（平铺集合，FileSource）。 */
const RECENT_SOURCE: FileSource = {
  id: "recent", sort: { key: "modified", desc: true },
  load: cursor => api.library("recent", { cursor: cursor ?? "", limit: 200 }).then(page => ({ items: page.objects, next: page.next_cursor })),
  empty: { icon: "clock", title: "还没有文件", description: "上传或保存的文件会按时间出现在这里。" },
};
const STARRED_SOURCE: FileSource = {
  id: "starred", sort: { key: "modified", desc: true }, reloadOnStar: true,
  load: cursor => api.starredFiles({ cursor: cursor ?? "", limit: 200 }).then(page => ({ items: page.objects, next: page.next_cursor })),
  empty: { icon: "star", title: "还没有收藏", description: "在文件上右键「加入收藏」，常用的文件会出现在这里。" },
};

/** 预览窗口的桌面外框（desktop/DESIGN.md「查看器」）：没有「更多」菜单，头部是本类型工具、用本机应用打开、下载与分享，底部是位置与快捷键。 */
const VIEWER_CHROME: PreviewChrome = { openWith: transfersAvailable ? file => void openWithApp(file) : undefined, icon: kind => <TypeIcon kind={kind} size="row" /> };

export function DesktopShell({ session, onLogout, onSessionChange }: { session: api.Session; onLogout: () => void; onSessionChange: (patch: Partial<api.Session>) => void }) {
  const history = useTabs(session.username);
  const { place } = history;
  const section = place.section;
  const navigate = useCallback((next: Section, prefix = "") => {
    const value = next === "private" && !api.isPrivatePath(prefix) ? api.PRIVATE_PREFIX + prefix : prefix;
    history.go({ section: next, prefix: value });
  }, [history.go]);
  // 助手的桌面端执行（§7.8）：上报能力、执行下载／本机存储／传输工具、渲染桌面卡片。
  const assistantClient = useDesktopAssistant(section, navigate);
  usePlayerBridge();
  // 离线下载结束（§4.7）：窗口不在前台时发系统通知，点击打开离线下载页。
  useEffect(() => {
    const finished = (event: Event) => {
      const tasks = (event as CustomEvent<{ tasks: api.DownloadTask[] }>).detail?.tasks ?? [];
      const failed = tasks.filter(task => task.status === "failed"), done = tasks.length - failed.length;
      const name = (task: api.DownloadTask) => task.private ? "私密空间的文件" : `「${baseName(task.key)}」`;
      if (done) notifyInBackground("离线下载完成", done === 1 ? `${name(tasks.find(task => task.status !== "failed")!)}已保存` : `${done} 个任务已完成`, "go:downloads", "offline");
      if (failed.length) notifyInBackground("离线下载失败", failed.length === 1 ? `${name(failed[0])}：${failed[0].error ?? "下载失败"}` : `${failed.length} 个任务失败`, "go:downloads", "failures");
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
  /** 桌面设计的非文件页面自己提供的状态栏文字（如回收站的项目数与占用）。 */
  const [pageStatus, setPageStatus] = useState("");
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
  const uploads = useUploadQueue(() => { setRevision(value => value + 1); refreshUsage(); });
  const webUploadsActive = uploads.jobs.filter(job => job.status === "queued" || job.status === "uploading").length;
  // 下载到文件夹（主进程的传输队列）：数量显示在侧栏「传输」与状态栏。
  const { list: transferList } = useTransferList();
  const fileDownloads = activeDownloads(transferList);
  const uploadsActive = webUploadsActive + activeUploads(transferList);
  // 主进程上传完成：刷新列表与用量；封面与显示尺寸在页面里生成。
  useNativeUploadSync(() => { setRevision(value => value + 1); refreshUsage(); });
  const pendingChanges = transferList?.opens.filter(item => item.status === "modified").length ?? 0;
  const transfersActive = uploadsActive + fileDownloads;
  const downloadsActive = useDownloadActivity(true, revision, refreshUsage);
  const uploadsRef = useRef(uploads); uploadsRef.current = uploads;
  useEffect(() => {
    const locked = () => uploadsRef.current.cancelPrivate();
    window.addEventListener("tessera:private-locked", locked);
    return () => window.removeEventListener("tessera:private-locked", locked);
  }, []);

  const [view, setViewState] = useState<ViewMode>(() => stored(VIEW_KEY, ["list", "grid"] as const, "list"));
  const setView = (value: ViewMode) => { setViewState(value); store(VIEW_KEY, value); };
  const [panel, setPanelState] = useState<Panel>(() => stored(PANEL_KEY, ["none", "info", "assistant"] as const, "info"));
  const setPanel = (value: Panel) => { setPanelState(value); store(PANEL_KEY, value); };
  const togglePanel = (value: Exclude<Panel, "none">) => setPanelState(current => { const next = current === value ? "none" : value; store(PANEL_KEY, next); return next; });

  const [selection, setSelection] = useState<Entry[]>([]);
  const [stats, setStats] = useState<FolderStats>({ count: 0, loading: true, complete: false });
  useEffect(() => { setSelection([]); }, [section, place.prefix]);

  // 上传：工具栏按钮、把文件拖进列表、拖到窗口任意位置，都先弹出网页端的上传确认（可以改目标与公开设置）。
  const [pendingUpload, setPendingUpload] = useState<{ files: UploadFile[]; destination: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (folderInput.current) folderInput.current.webkitdirectory = true; }, []);
  const uploadTarget = section === "files" ? place.prefix : section === "private" ? place.prefix : "";
  const startUpload = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    const picked = uploadFiles(list);
    if (picked.length) setPendingUpload({ files: picked, destination: uploadTarget }); else toast.info("没有可上传的文件，空文件夹不会上传");
  };
  const dropUpload = async (transfer: DataTransfer, destination = uploadTarget) => {
    try {
      const picked = await droppedUploadFiles(transfer);
      if (picked.length) setPendingUpload({ files: picked, destination }); else toast.info("没有可上传的文件，空文件夹不会上传");
    } catch (reason) { toast.error(api.errorMessage(reason, "无法读取拖入的文件")); }
  };
  async function uploadMenu() {
    const choice = await nativeMenu([{ id: "files", label: "上传文件…" }, { id: "folder", label: "上传文件夹…" }]);
    if (choice === "files") fileInput.current?.click();
    else if (choice === "folder") folderInput.current?.click();
    else if (choice === null && !isMac && platform === "other") fileInput.current?.click();
  }

  // 文件助手：右侧栏（§5.8）。可用时空闲预加载分块。
  const assistant = useAssistantConfig(true);
  const assistantAvailable = Boolean(assistant.config?.available);
  const [assistantStatus, setAssistantStatus] = useState<AssistantDockStatus>({ running: false, pending: 0, private: false });
  const [assistantHost, setAssistantHost] = useState<HTMLElement | null>(null);
  useEffect(() => { if (assistantAvailable) preload(loadAssistant); }, [assistantAvailable]);
  const assistantOpen = panel === "assistant" && assistantAvailable && section !== "assistantPage";
  const askAssistant = (entries: Entry[]) => {
    if (!assistantAvailable) { toast.info("管理员还没有为你开放文件助手"); return; }
    setPanel("assistant");
    if (entries.length) toast.info(`助手能看到你选中的 ${entries.length} 项，直接提问即可`);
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
    if (assistantStatus.pending > before.pending) notifyInBackground("文件助手需要你确认", `有 ${assistantStatus.pending} 项等待处理`, "open:assistant", "assistant");
    else if (before.running && !assistantStatus.running && !assistantStatus.pending) notifyInBackground("文件助手已完成", "点击查看回复", "open:assistant", "assistant");
  }, [assistantStatus]);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const favorites = useFavorites();
  const privateUnlocked = usePrivateUnlocked();

  const goUp = () => {
    if ((section === "files" || section === "private") && place.prefix && place.prefix !== api.PRIVATE_PREFIX) navigate(section, parentPath(place.prefix.replace(/\/$/, "")));
  };
  // 菜单栏命令（desktop/src/main.ts 的「显示」「前往」菜单）。
  const commandRef = useRef<(id: string) => void>(() => undefined);
  commandRef.current = id => {
    if (id === "go:back") history.back();
    else if (id === "go:forward") history.forward();
    else if (id === "go:up") goUp();
    else if (id.startsWith("go:")) navigate(id.slice(3) as Section);
    else if (id === "view:list") setView("list");
    else if (id === "view:grid") setView("grid");
    else if (id === "toggle:inspector") togglePanel("info");
    else if (id === "toggle:assistant") { if (assistantAvailable) togglePanel("assistant"); }
    else if (id === "open:assistant") { if (section === "assistantPage") return; if (assistantAvailable) setPanel("assistant"); }
    else if (id === "search") setPaletteOpen(value => !value);
    else if (id === "tab:new") history.open();
    // 只剩一个标签时 ⌘W 关闭窗口（主进程按「关闭窗口时缩到菜单栏」处理）。
    else if (id === "tab:close") { if (!history.close()) window.close(); }
    else if (id === "tab:next") history.cycle(1);
    else if (id === "tab:previous") history.cycle(-1);
  };
  useEffect(() => onNativeCommand(id => commandRef.current(id)), []);
  // 没有应用外壳（在浏览器里调试 /desktop/）时，用键盘快捷键代替菜单栏。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(isMac ? event.metaKey : event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      const map: Record<string, string> = { k: "search", i: "toggle:inspector", j: "toggle:assistant", "[": "go:back", "]": "go:forward", "1": "view:list", "2": "view:grid" };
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
  async function accountMenu() {
    const choice = await nativeMenu([
      { id: "account", label: "账号与安全…" }, { id: "keys", label: "访问密钥…" },
      ...(appSettings ? [{ id: "settings", label: "设置…" }] : []),
      { separator: true }, { id: "docs", label: "使用文档" }, { id: "web", label: "在浏览器中打开 Tessera" },
      // 系统管理不在桌面端重做：管理员从这里到浏览器里的控制台（服务端仍按角色校验）。
      ...(session.role === "admin" ? [{ id: "admin", label: "在浏览器中打开管理后台" }] : []), { id: "server", label: "更改服务器地址…" },
      { separator: true }, { id: "logout", label: "退出登录" },
    ]);
    if (choice === "account") navigate("account");
    else if (choice === "keys") navigate("account", choice);
    else if (choice === "docs") openOnServer("/docs");
    else if (choice === "web") openOnServer("/");
    else if (choice === "admin") openOnServer("/admin/");
    else if (choice === "server") openServerSettings();
    else if (choice === "settings") void appSettings?.open();
    else if (choice === "logout") void logout();
  }

  const groups: { label?: string; items: NavItem[] }[] = [
    { label: "我的空间", items: [
      { key: "files", label: "全部文件", icon: "folder" }, { key: "recent", label: "最近", icon: "clock" }, { key: "starred", label: "收藏", icon: "star" },
      { key: "shared", label: "我的分享", icon: "globe" }, { key: "inbox", label: "收件箱", icon: "box" }, { key: "trash", label: "回收站", icon: "trash" },
    ] },
    { label: "媒体", items: [
      { key: "music", label: "音乐", icon: "music" }, { key: "photos", label: "相册", icon: "image" }, { key: "videos", label: "影视", icon: "film" }, { key: "books", label: "书籍", icon: "book" },
    ] },
    { label: "私密", items: [{ key: "private", label: "私密空间", icon: privateUnlocked ? "unlock" : "lock" }] },
    { label: "本机", items: [
      ...(localAvailable ? [{ key: "storage" as const, label: "本机存储", icon: "hardDrive" as const }] : []),
      { key: "uploads", label: "传输", icon: "upload", count: (transfersActive + pendingChanges) || undefined, live: transfersActive > 0 },
      { key: "downloads", label: "离线下载", icon: "download", count: downloadsActive || undefined, live: downloadsActive > 0 },
      { key: "archives", label: "压缩与解压", icon: "archive" },
    ] },
  ];
  const favoriteActive = (section === "files" || section === "private") && favorites.some(item => item.path === place.prefix);

  const commands: Command[] = [
    ...groups.flatMap(group => group.items.map(item => ({ id: `nav:${item.key}`, label: item.label, group: "前往", icon: item.icon, hint: group.label, run: () => navigate(item.key) }))),
    ...favorites.map(item => ({ id: `fav:${item.path}`, label: folderName(item.path), group: "常用文件夹", icon: (item.private ? "lock" : "folder") as IconName,
      hint: item.private ? "私密空间" : `/${item.path}`, run: () => navigate(item.private ? "private" : "files", item.path) })),
    { id: "act:upload", label: "上传文件", group: "操作", icon: "upload", run: () => fileInput.current?.click() },
    ...(assistantAvailable ? [{ id: "act:assistant", label: "文件助手", group: "操作", icon: "sparkle" as IconName, hint: keyHint("J"), run: () => togglePanel("assistant") }] : []),
    { id: "act:info", label: "显示信息", group: "操作", icon: "info", hint: keyHint("I"), run: () => togglePanel("info") },
    { id: "act:account", label: "账号与安全", group: "操作", icon: "user", run: () => navigate("account") },
    { id: "act:docs", label: "使用文档", group: "操作", icon: "book", run: () => openOnServer("/docs") },
    ...(session.role === "admin" ? [{ id: "act:admin", label: "系统管理", group: "操作", icon: "settings" as IconName, hint: "在浏览器中打开", run: () => openOnServer("/admin/") }] : []),
    ...(appSettings ? [{ id: "act:settings", label: "设置", group: "操作", icon: "settings" as const, run: () => void appSettings!.open() }] : []),
    { id: "act:logout", label: "退出登录", group: "操作", icon: "logout", run: () => void logout() },
  ];

  // tessera:// 链接（§4.9 [2]）：文件夹直接打开；文件打开所在文件夹后选中并预览；分享在应用内查看（复用网页的分享页，可保存到自己的文件）。
  const [reveal, setReveal] = useState<string | null>(null);
  const [dismissPreviews, setDismissPreviews] = useState(0);
  useDesktopLinks(link => {
    setDismissPreviews(value => value + 1);
    if (link.kind === "share") { navigate("share", link.token); return; }
    if (!link.path || link.path.endsWith("/")) { navigate("files", link.path); return; }
    setReveal(link.path);
    navigate("files", parentPath(link.path));
  });

  // 剪贴板离线下载（§4.7 [2]）：窗口回到前台时剪贴板里有新网址，显示一条可关闭的提示；点「离线下载」才打开新建表单并填好地址。
  const [clipOffer, setClipOffer] = useState<string | null>(null);
  const [downloadPrefill, setDownloadPrefill] = useState<{ input: string; nonce: number } | null>(null);
  const startDownload = (url: string) => { setClipOffer(null); setDownloadPrefill(value => ({ input: url, nonce: (value?.nonce ?? 0) + 1 })); navigate("downloads"); };
  useClipboardUrl(({ url, direct }) => { if (direct) startDownload(url); else setClipOffer(url); });

  // 页面内容：全部文件是桌面端的文件浏览，其余先复用网页组件。
  const openFolder = (prefix: string) => navigate("files", prefix);
  const openPlace = (prefix: string, privateSpace?: boolean) => navigate(privateSpace || api.isPrivatePath(prefix) ? "private" : "files", prefix);
  let content: ReactNode;
  switch (section) {
    case "files": content = <FileBrowser key="files" prefix={place.prefix} view={view} revision={revision} reveal={reveal} onRevealed={() => setReveal(null)} onOpenFolder={openFolder}
      onOpenInTab={prefix => history.open({ section: "files", prefix })} onSelection={setSelection} onStats={setStats}
      onDropFiles={transfer => void dropUpload(transfer)} onAsk={assistantAvailable ? askAssistant : undefined} onChanged={refreshUsage} onShowInfo={() => setPanel("info")} />; break;
    case "share": content = <SharePage key={place.prefix} token={place.prefix} openInApp={false} />; break;
    case "recent": case "starred": content = <FileBrowser key={section} prefix="" source={section === "recent" ? RECENT_SOURCE : STARRED_SOURCE} view={view} revision={revision}
      onOpenFolder={openFolder} onSelection={setSelection} onStats={setStats} onDropFiles={() => undefined}
      onAsk={assistantAvailable ? askAssistant : undefined} onChanged={refreshUsage} onShowInfo={() => setPanel("info")} />; break;
    case "shared": content = <DesktopShared session={session} onChanged={refreshUsage} onOpenFolder={openFolder} onStats={setPageStatus} />; break;
    case "inbox": content = <DesktopInbox browser={prefix => <FileBrowser key={prefix} prefix={prefix} view={view} revision={revision} onOpenFolder={openFolder}
      onOpenInTab={value => history.open({ section: "files", prefix: value })} onSelection={setSelection} onStats={setStats}
      onDropFiles={transfer => void dropUpload(transfer, prefix)} onAsk={assistantAvailable ? askAssistant : undefined} onChanged={refreshUsage} onShowInfo={() => setPanel("info")} />} />; break;
    case "trash": content = <DesktopTrash onChanged={refreshUsage} onOpenFolder={openFolder} onStats={setPageStatus} />; break;
    case "private": content = <PrivateSpaceView session={session} prefix={place.prefix} uploads={uploads} uploadRevision={revision} onOpenFolder={path => navigate("private", path)} onChanged={refreshUsage}
      renderFiles={value => <FileBrowser key={value.access} prefix={value.prefix} view={view} revision={revision} onPlayback={value.onPlayback} onOpenFolder={path => navigate("private", path)}
        onSelection={setSelection} onStats={setStats} onDropFiles={transfer => void dropUpload(transfer, value.prefix)} onChanged={refreshUsage} onShowInfo={() => setPanel("info")} />}
      renderTrash={openTrashed => <DesktopTrash root={api.PRIVATE_PREFIX} onChanged={refreshUsage} onOpenFolder={openTrashed} onStats={setPageStatus} />} />; break;
    case "music": case "photos": case "videos": case "books":
      content = <MediaLibraryView key={section} view={section} place={place.prefix} onPlace={value => navigate(section, value)} onOpenLocation={openFolder} />; break;
    case "uploads": content = <TransfersPage uploads={uploads} onOpenFolder={prefix => openPlace(prefix)} tab={place.prefix} onTab={tab => navigate("uploads", tab === "downloads" ? "" : tab)} />; break;
    case "downloads": content = <DownloadsView onChanged={refreshUsage} onOpenFolder={openPlace} onCreated={() => setRevision(value => value + 1)} prefill={downloadPrefill} />; break;
    case "archives": content = <ArchiveTasksView onOpenFolder={openPlace} />; break;
    case "storage": content = <StoragePage onOpenLocation={openFolder} />; break;
    case "account": content = <UserSettingsPage session={session} onSessionChange={onSessionChange} assistant={assistantAvailable} onOpenConversation={id => navigate("assistantPage", id)}
      tab={place.prefix === "keys" ? "keys" : "account"} tabs={["account", "keys"]} onTabChange={tab => navigate("account", tab === "account" ? "" : tab)}
      bucketName={usage ? `user-${usage.id}` : null} />; break;
    case "assistantPage": content = !assistant.config?.available ? <FullPageLoading label="正在读取文件助手" />
      : <Loadable fallback={<FullPageLoading label="正在打开文件助手" />}><AssistantDrawer mode="page" open config={assistant.config} onClose={() => navigate("files")}
        onConfigChanged={assistant.refresh} onStatus={setAssistantStatus} location={{ view: "assistant", prefix: "" }} initialConversation={place.prefix || null} client={assistantClient}
        onFilesChanged={() => setRevision(value => value + 1)} /></Loadable>; break;
  }

  const fileSection = section === "files";
  // 用桌面文件列表显示的页面：文件夹，以及平铺的「最近」「收藏」。
  const browserSection = fileSection || section === "recent" || section === "starred" || section === "inbox" || section === "private";
  // 桌面设计的页面铺满内容区；其余复用的网页页面放在 .main-inner 里。
  const fullBleed = browserSection || section === "assistantPage" || section === "trash" || section === "shared";
  const title = fileSection && place.prefix ? baseName(place.prefix) : section === "private" && place.prefix !== api.PRIVATE_PREFIX ? baseName(place.prefix) : TITLES[section];
  useEffect(() => { document.title = `${title} · Tessera`; }, [title]);
  const rightPanel = panel === "info" && browserSection ? "info" : assistantOpen ? "assistant" : "none";
  const showAssistantTool = assistantAvailable && section !== "assistantPage";

  return <QuickUnlockContext.Provider value={touchIdUnlock}><PrivateSessionProvider enabled>
    {/* 网页端的本机缓存依赖 Service Worker，桌面端不使用（docs/desktop-client-design.md §7.3）：关闭后复用的网页组件不显示缓存入口；
        本机状态由桌面界面自己显示（./local.tsx，经主进程的本机文件引擎）。 */}
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
    <PreviewHost enabled privateAllowed={section === "private" || section === "downloads"} intercept={interceptVideo} chrome={VIEWER_CHROME} dismiss={dismissPreviews}>
    <div className={`dk-window${rightPanel !== "none" ? " has-panel" : ""}`} onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => { if (event.dataTransfer.types.includes("Files") && !event.defaultPrevented) { event.preventDefault(); void dropUpload(event.dataTransfer); } }}>
      <aside className="dk-sidebar" aria-label="导航">
        <div className="dk-side-top dk-drag">{platform !== "mac" && <span className="dk-side-brand"><BrandMark /><strong>Tessera</strong></span>}</div>
        <button type="button" className="dk-side-search" onClick={() => setPaletteOpen(true)}>
          <Icon name="search" size={14} /><span>搜索文件与命令</span><kbd>{keyHint("K")}</kbd>
        </button>
        {!online && <div className="dk-offline" role="status">
          <Icon name="cloudOff" size={14} /><span><strong>离线</strong>显示本机保存的内容</span>
          <button type="button" onClick={reconnect}>重试</button>
        </div>}
        <nav className="dk-nav">
          {groups.map(group => <div className="dk-nav-group" key={group.label}>
            {group.label && <h2>{group.label}</h2>}
            {group.items.map(item => <SideItem key={item.key} item={item} active={section === item.key && !favoriteActive}
              onClick={event => { if (event.metaKey || event.ctrlKey) history.open({ section: item.key, prefix: item.key === "private" ? api.PRIVATE_PREFIX : "" }); else navigate(item.key); }}
              dropPath={item.key === "files" && section === "files" ? "" : undefined} />)}
          </div>)}
          {favorites.length > 0 && <div className="dk-nav-group">
            <h2>常用文件夹</h2>
            {favorites.map(item => <SideItem key={item.path} item={{ key: item.private ? "private" : "files", label: folderName(item.path), icon: item.private ? (item.locked ? "lock" : "unlock") : "folder" }}
              active={(section === "files" || section === "private") && place.prefix === item.path} muted={item.missing}
              dropPath={(item.private ? section === "private" : section === "files") && !item.missing ? item.path : undefined}
              onClick={() => navigate(item.private ? "private" : "files", item.path)} />)}
          </div>}
        </nav>
        <button type="button" className="dk-account" onClick={() => void accountMenu()} aria-label="账号菜单">
          <Avatar name={api.displayName(session)} src={api.avatarUrl(session.avatar_version)} size={26} />
          <span className="dk-account-text">
            <strong>{api.displayName(session)}</strong>
            <small>{usage ? usage.quota_bytes ? `${formatBytes(usage.used_bytes)} / ${formatBytes(usage.quota_bytes)}` : `已用 ${formatBytes(usage.used_bytes)}` : "　"}</small>
          </span>
          {usage?.quota_bytes ? <span className="dk-usage" aria-hidden="true"><i style={{ width: `${Math.min(100, usage.used_bytes / usage.quota_bytes * 100)}%` }} /></span> : null}
        </button>
      </aside>

      <div className="dk-main">
        <section className="dk-panel">
          <header className="dk-toolbar dk-drag">
            <div className="dk-tool-group">
              <ToolButton icon="chevronLeft" label="返回" hint={keyHint("[")} disabled={!history.canBack} onClick={history.back} />
              <ToolButton icon="chevronRight" label="前进" hint={keyHint("]")} disabled={!history.canForward} onClick={history.forward} />
            </div>
            <PathBar section={section} prefix={place.prefix} title={title} onOpen={prefix => navigate(section === "private" ? "private" : "files", prefix)} />
            <div className="dk-tool-group dk-tool-end">
              {browserSection && <div className="dk-seg" role="radiogroup" aria-label="显示方式">
                <ToolButton icon="list" label="列表" hint={keyHint("1")} active={view === "list"} onClick={() => setView("list")} />
                <ToolButton icon="gridView" label="网格" hint={keyHint("2")} active={view === "grid"} onClick={() => setView("grid")} />
              </div>}
              {(showAssistantTool || browserSection) && <div className="dk-tool-group">
                {showAssistantTool && <ToolButton icon="sparkle" label="文件助手" hint={keyHint("J")} active={assistantOpen} onClick={() => togglePanel("assistant")}
                  badge={assistantStatus.pending || undefined} live={assistantStatus.running} />}
                {browserSection && <ToolButton icon="info" label="显示信息" hint={keyHint("I")} active={rightPanel === "info"} onClick={() => togglePanel("info")} />}
              </div>}
              {(fileSection || section === "private") && <button type="button" className="dk-button is-primary" onClick={() => void uploadMenu()}><Icon name="upload" size={14} /><span>上传</span></button>}
            </div>
          </header>
          {clipOffer && <div className="dk-clip" role="status">
            <Icon name="download" size={14} /><span>从剪贴板离线下载？<code title={clipOffer}>{clipOffer}</code></span>
            <button type="button" className="dk-button is-primary" onClick={() => startDownload(clipOffer)}>离线下载</button>
            <button type="button" className="dk-icon-button" aria-label="关闭" title="关闭" onClick={() => setClipOffer(null)}><Icon name="x" size={14} /></button>
          </div>}
          {history.tabs.length > 1 && <TabBar tabs={history.tabs} active={history.active} onSelect={history.select} onClose={id => history.close(id)} onNew={() => history.open()} />}
          <div key={history.active} className={`dk-content is-${section}`} id="main">{fullBleed ? content : <div className="main-inner">{content}</div>}</div>
        </section>
        {rightPanel === "info" && <aside className="dk-side-panel dk-inspector-panel" aria-label="信息">
          <Inspector folder={place.prefix} selection={selection} stats={stats} onOpenFolder={openFolder} onAsk={assistantAvailable ? askAssistant : undefined} />
        </aside>}
        {/* 助手栏：抽屉挂在这里（portal），关闭时保留挂载，运行和对话不中断。 */}
        <aside className="dk-side-panel dk-assistant-panel" aria-label="文件助手" hidden={rightPanel !== "assistant"} ref={setAssistantHost} />
      </div>

      <footer className="dk-status">
        <span>{section === "trash" || section === "shared" ? pageStatus : statusText(section, stats, selection)}</span>
        <span className="dk-status-end">
          {!online && <button type="button" className="is-offline" onClick={reconnect} title="连不上服务器，点击重试"><Icon name="cloudOff" size={12} />离线</button>}
          {pendingOps.length > 0 && <button type="button" className={pendingOps.some(item => item.status === "failed") ? "is-offline" : undefined} onClick={() => navigate("uploads", "pending")}>
            <Icon name={pendingOps.some(item => item.status === "failed") ? "alert" : "clock"} size={12} />{pendingOps.length} 项待同步</button>}
          {privateUnlocked && <button type="button" onClick={() => navigate("private")}><Icon name="unlock" size={12} />私密空间已解锁</button>}
          {uploadsActive > 0 && <button type="button" onClick={() => navigate("uploads", "uploads")}><Icon name="upload" size={12} />上传 {uploadsActive}</button>}
          {fileDownloads > 0 && <button type="button" onClick={() => navigate("uploads")}><Icon name="download" size={12} />下载 {fileDownloads}</button>}
          {pendingChanges > 0 && <button type="button" onClick={() => navigate("uploads", "opened")}><Icon name="edit" size={12} />{pendingChanges} 个本机修改未上传</button>}
          {downloadsActive > 0 && <button type="button" onClick={() => navigate("downloads")}><Icon name="download" size={12} />离线下载 {downloadsActive}</button>}
          <StoreStatus onOpen={() => navigate("storage")} />
        </span>
      </footer>
    </div>

    {assistantAvailable && assistant.config && assistantHost && section !== "assistantPage" && <Loadable fallback={null}>
      <AssistantDrawer open={assistantOpen} config={assistant.config} portal={assistantHost} client={assistantClient} onClose={() => setPanel("none")} onStatus={setAssistantStatus}
        onConfigChanged={assistant.refresh} location={{ view: section, prefix: section === "files" || section === "private" ? place.prefix : "" }}
        onFilesChanged={() => setRevision(value => value + 1)} onNavigate={(next, prefix) => navigate(next, prefix ?? "")}
        onOpenPage={id => { setPanel("none"); navigate("assistantPage", id ?? ""); }} />
    </Loadable>}
    {paletteOpen && <CommandPalette commands={commands} preferredIds={["act:upload", "nav:recent", "nav:starred", "act:assistant"]} onClose={() => setPaletteOpen(false)} onOpenFolder={openFolder} />}
    {pendingUpload && <UploadDialog files={pendingUpload.files} destination={pendingUpload.destination} onClose={() => setPendingUpload(null)}
      onStart={(list, isPublic, destination) => {
        setPendingUpload(null);
        void startNativeUpload(list, isPublic, destination, rest => uploads.enqueue(rest.map(({ file, path }) => ({ file, path: `${destination}${path}`, isPublic,
          publicFolder: isPublic && path.includes("/") ? `${destination}${path.slice(0, path.indexOf("/") + 1)}` : undefined }))));
      }} />}
    <input ref={fileInput} type="file" multiple hidden aria-label="选择上传文件" onChange={event => { startUpload(event.target.files); event.target.value = ""; }} />
    <input ref={folderInput} type="file" multiple hidden aria-label="选择上传文件夹" onChange={event => { startUpload(event.target.files); event.target.value = ""; }} />
    </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider></QuickUnlockContext.Provider>;
}

function statusText(section: Section, stats: FolderStats, selection: Entry[]) {
  if (section !== "files" && section !== "recent" && section !== "starred" && section !== "inbox" && section !== "private") return TITLES[section];
  if (stats.loading && !stats.count) return "正在读取…";
  const total = `${stats.count}${stats.complete ? "" : "+"} 个项目`;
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

function SideItem({ item, active, muted, onClick, dropPath }: { item: NavItem; active: boolean; muted?: boolean; onClick: (event: MouseEvent) => void; dropPath?: string }) {
  const drop = useDropTarget(dropPath);
  return <button type="button" className={`dk-side-item${active ? " is-active" : ""}${muted ? " is-muted" : ""}${drop.over ? " is-drop-target" : ""}`} aria-current={active ? "page" : undefined} onClick={onClick} {...drop.props}>
    <Icon name={item.icon} size={16} /><span>{item.label}</span>
    {item.count ? <em className={item.live ? "is-live" : ""}>{item.count}</em> : item.live ? <i className="dk-live" aria-label="进行中" /> : null}
  </button>;
}

/** 标签栏：只有一个标签时不显示（同访达）。把文件拖到文件夹标签上即移动到那里。 */
function TabBar({ tabs, active, onSelect, onClose, onNew }: { tabs: { id: number; place: Place }[]; active: number; onSelect: (id: number) => void; onClose: (id: number) => void; onNew: () => void }) {
  return <div className="dk-tabs" role="tablist" aria-label="标签页">
    {tabs.map(tab => <TabItem key={tab.id} place={tab.place} active={tab.id === active} onSelect={() => onSelect(tab.id)} onClose={() => onClose(tab.id)} />)}
    <button type="button" className="dk-tab-new" aria-label="新建标签页" title={`新建标签页（${keyHint("T")}）`} onClick={onNew}><Icon name="plus" size={14} /></button>
  </div>;
}

function TabItem({ place, active, onSelect, onClose }: { place: Place; active: boolean; onSelect: () => void; onClose: () => void }) {
  const folder = place.section === "files" || place.section === "private";
  const drop = useDropTarget(folder ? place.prefix : undefined);
  const title = placeTitle(place);
  return <div className={`dk-tab${active ? " is-active" : ""}${drop.over ? " is-drop-target" : ""}`} role="tab" aria-selected={active} title={title}
    onMouseDown={event => { if (event.button === 1) { event.preventDefault(); onClose(); } }} onClick={onSelect} {...drop.props}>
    <button type="button" className="dk-tab-close" aria-label={`关闭「${title}」`} onClick={event => { event.stopPropagation(); onClose(); }}><Icon name="x" size={11} /></button>
    <span>{title}</span>
  </div>;
}

function ToolButton({ icon, label, hint, onClick, disabled, active, badge, live }: { icon: IconName; label: string; hint?: string; onClick: () => void; disabled?: boolean; active?: boolean; badge?: number; live?: boolean }) {
  return <button type="button" className={`dk-tool${active ? " is-on" : ""}`} aria-label={label} aria-pressed={active} title={hint ? `${label}（${hint}）` : label} disabled={disabled} onClick={onClick}>
    <Icon name={icon} size={16} />{badge ? <em>{badge}</em> : live ? <i className="dk-live" /> : null}
  </button>;
}

/** 路径栏：每一级都可以点击；私密空间的根写作「私密空间」。 */
function PathBar({ section, prefix, title, onOpen }: { section: Section; prefix: string; title: string; onOpen: (prefix: string) => void }) {
  const crumbs = useMemo(() => {
    if (section !== "files" && section !== "private") return [];
    const root = section === "private" ? api.PRIVATE_PREFIX : "";
    const rest = prefix.slice(root.length).split("/").filter(Boolean);
    return [{ label: section === "private" ? "私密空间" : "全部文件", prefix: root },
      ...rest.map((part, index) => ({ label: part, prefix: root + rest.slice(0, index + 1).join("/") + "/" }))];
  }, [section, prefix]);
  if (crumbs.length <= 1) return <h1 className="dk-title">{title}</h1>;
  return <nav className="dk-path" aria-label="位置">
    {crumbs.map((crumb, index) => index === crumbs.length - 1
      ? <h1 key={crumb.prefix} className="dk-title">{crumb.label}</h1>
      : <Crumb key={crumb.prefix} label={crumb.label} onOpen={() => onOpen(crumb.prefix)} dropPath={crumb.prefix} />)}
  </nav>;
}

function Crumb({ label, onOpen, dropPath }: { label: string; onOpen: () => void; dropPath: string }) {
  const drop = useDropTarget(dropPath);
  return <span className="dk-crumb"><button type="button" className={drop.over ? "is-drop-target" : ""} onClick={onOpen} {...drop.props}>{label}</button><Icon name="chevronRight" size={11} /></span>;
}

function BrandMark() {
  return <svg width="18" height="18" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="currentColor" opacity=".9" />
    <rect x="5" y="5" width="10" height="10" rx="2.4" fill="var(--surface)" /><rect x="5" y="17" width="10" height="10" rx="2.4" fill="var(--surface)" opacity=".6" />
    <rect x="17" y="17" width="10" height="10" rx="2.4" fill="var(--surface)" opacity=".32" /></svg>;
}

