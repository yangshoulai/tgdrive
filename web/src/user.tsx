import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { BRAND } from "./brand";
import { startViewProgress } from "./view-progress";
import * as api from "./api";
import { type CacheStats, cacheStats, cacheSupported, startLocalCache } from "./cache-client";
import { lazyView, preloadWhenIdle } from "./lazy";
import { ADMIN_MODULES, type AdminModule } from "./admin-modules";
import { LockedGate } from "./admin/lock";
import { AppShell, FullPageLoading, LoginPage, SetupPage, isPlainClick, useSessionGuard, type NavGroup } from "./shell";
import { LoadingState, Notice, Button, ButtonLink, Icon, Modal, Progress, confirmLeave, formatBytes, hasUnsavedChanges, toast, usageTone, useDocumentTitle, type IconName } from "./ui";

import { FilesView } from "./user/files";
import { CloudUsageBreakdown } from "./user/storage-usage";
import { useUploadQueue } from "./user/uploads";

import type { MediaView } from "./user/library";
import { PreviewHost } from "./user/preview-host";
import { CacheTasksProvider } from "./user/cache";
import type { CacheTab } from "./user/cache-page";
import { FavoritesNav, folderName as folderTitle, privateIcon, useFavorites } from "./user/favorites";
import { useAssistantConfig, useAssistantShortcut, type AssistantDockStatus } from "./user/assistant-hooks";
import { AssistantLauncher } from "./user/assistant-launcher";
import { type Command, useCommandPaletteShortcut } from "./user/command-shortcut";
import { CommandPalette, DIALOGS, SubtitleJobsDialog } from "./user/dialogs";
import { isActive, useSubtitleJobs, useSubtitleJobSync } from "./user/subtitle-jobs";
import { useDownloadActivity } from "./user/download-activity";
import { takePageImportRequest, usePageImport } from "./user/page-import";
import { PrivateSessionProvider, usePrivateUnlocked } from "./user/private-session";
import { appearancePreference, COLOR_THEMES, onThemeChange, setColorTheme, setThemePreference, type ColorTheme } from "./theme";

// 除文件页外，每个页面都是独立分块：首屏只下载文件列表，其余在空闲时逐个备好，点开时直接显示。
const page = (label: string) => <FullPageLoading label={label} />;
const DocsPage = lazyView(() => import("./docs/docs"), module => module.DocsPage, page("正在打开文档"));
const FileDropPage = lazyView(() => import("./file-drop"), module => module.FileDropPage, page("正在打开投递页"));
const RegisterPage = lazyView(() => import("./register"), module => module.RegisterPage, page("正在打开注册页"));
const SharePage = lazyView(() => import("./share"), module => module.SharePage, page("正在打开分享"));
const PlaylistSharePage = lazyView(() => import("./playlist-share"), module => module.PlaylistSharePage, page("正在打开歌单"));
const AdminConsole = lazyView(() => import("./admin"), module => module.AdminConsole, page("正在打开系统管理"));
const AssistantDrawer = lazyView(() => import("./user/assistant"), module => module.AssistantDrawer);
const AssistantPage = lazyView(() => import("./user/assistant"), module => module.AssistantDrawer, page("正在打开文件助手"));
const view = <LoadingState label="正在打开" />;
const InboxView = lazyView(() => import("./user/inbox"), module => module.InboxView, view);
const PrivateSpaceView = lazyView(() => import("./user/private"), module => module.PrivateSpaceView, view);
const SharedView = lazyView(() => import("./user/shared"), module => module.SharedView, view);
const TrashView = lazyView(() => import("./user/trash"), module => module.TrashView, view);
const UploadsPage = lazyView(() => import("./user/uploads-page"), module => module.UploadsPage, view);
const DownloadsView = lazyView(() => import("./user/downloads"), module => module.DownloadsView, view);
const ArchiveTasksView = lazyView(() => import("./user/archive-tasks"), module => module.ArchiveTasksView, view);
const CachePage = lazyView(() => import("./user/cache-page"), module => module.CachePage, view);
const RecentView = lazyView(() => import("./user/library"), module => module.RecentView, view);
const StarredView = lazyView(() => import("./user/library"), module => module.StarredView, view);
const MediaLibraryView = lazyView(() => import("./user/library"), module => module.MediaLibraryView, view);
const UserSettingsPage = lazyView(() => import("./user/account"), module => module.UserSettingsPage, view);
const EmailDialog = lazyView(() => import("./user/account"), module => module.EmailDialog);
const IDLE_VIEWS = [MediaLibraryView, RecentView, StarredView, InboxView, PrivateSpaceView, SharedView, TrashView, UploadsPage,
  DownloadsView, ArchiveTasksView, CachePage, UserSettingsPage, ...DIALOGS];

/* ---------- 路由 ---------- */

/**
 * 整个站点是同一个应用：所有账号从同一个登录页进入，侧栏菜单和可访问的页面由账号角色决定。
 * 管理员除了自己的文件空间，还有「系统管理」分组（/admin/...）；普通用户看不到这些菜单，
 * 直接输入地址也只会看到“没有访问权限”，并且所有管理接口都会在服务端按角色拒绝。
 */
export function App() {
  const path = window.location.pathname;
  if (path === "/register" || path === "/register/") return <RegisterPage />;
  if (path === "/drop" || path === "/drop/") return <FileDropPage />;
  if (path === "/docs" || path.startsWith("/docs/")) return <DocsPage />;
  const share = path.match(/^\/s\/([A-Za-z0-9_-]+)/);
  if (share) return <SharePage key={share[1]} token={share[1]} />;
  const playlistShare = path.match(/^\/m\/([A-Za-z0-9_-]+)/);
  if (playlistShare) return <PlaylistSharePage key={playlistShare[1]} token={playlistShare[1]} />;
  if (/^\/admin\/docs(?:\/|$)/.test(path)) {
    // 旧文档地址统一跳转，保留具体页面、查询参数与页内锚点。
    window.location.replace(path.replace(/^\/admin\/docs/, "/docs") + window.location.search + window.location.hash);
    return <FullPageLoading label="正在跳转到文档" />;
  }
  return <Workspace />;
}

function AccessDenied() {
  useDocumentTitle(`没有访问权限 · ${BRAND}`);
  return (
    <div className="locked-gate">
      <span className="locked-icon"><Icon name="lock" size={26} /></span>
      <h1>没有访问权限</h1>
      <p>这个页面只对管理员开放。如果你需要使用它，请联系管理员。</p>
      <ButtonLink variant="secondary" size="md" href="/">回到我的文件</ButtonLink>
    </div>
  );
}

/** 系统锁定期间，普通用户只能等待管理员解锁。 */
function UnavailableGate() {
  useDocumentTitle(`服务暂时不可用 · ${BRAND}`);
  return (
    <div className="locked-gate">
      <span className="locked-icon"><Icon name="lock" size={26} /></span>
      <h1>服务暂时不可用</h1>
      <p>服务刚刚重启，正在等待管理员完成启动。请稍后重试，或联系管理员。</p>
      <Button onClick={() => window.location.reload()}>重新检查</Button>
    </div>
  );
}

function Workspace() {
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [setupDone, setSetupDone] = useState(false);
  useEffect(() => { void api.adminStatus().then(status => setInitialized(status.initialized)).catch(() => setInitialized(true)); }, []);
  if (initialized === null) return <FullPageLoading label={`正在打开 ${BRAND}`} />;
  if (!initialized) return <SetupPage onComplete={() => { setInitialized(true); setSetupDone(true); }} />;
  return <WorkspaceSession justInitialized={setupDone} />;
}

function WorkspaceSession({ justInitialized }: { justInitialized: boolean }) {
  const { session, setSession, checking } = useSessionGuard(api.restoreSession);
  if (checking) return <FullPageLoading label="正在恢复登录状态" />;
  if (!session) return <LoginPage onSuccess={value => { setSession(value); void api.restoreSession().then(setSession).catch(() => undefined); }}
    notice={justInitialized ? <Notice tone="success">初始化完成，系统已解锁。请使用刚创建的管理员账号登录。</Notice> : undefined} />;
  return <MainShell session={session} onLogout={() => setSession(null)}
    onSessionChange={patch => setSession(current => current && { ...current, ...patch })} />;
}

type UserSection = "files" | "inbox" | "shared" | "trash" | "private" | "uploads" | "downloads" | "archives" | "cache" | "account" | "assistantPage" | "recent" | "starred" | "photos" | "videos" | "music" | "books";
type Section = UserSection | AdminModule;
/** 侧栏里除页面外，还有打开对话框的「字幕翻译」。 */
type NavKey = Section | "subtitles";
type Usage = { used_bytes: number; quota_bytes: number | null; id: number };

const ADMIN_KEYS: readonly string[] = ADMIN_MODULES.map(item => item.key);
const isAdminSection = (section: Section): section is AdminModule => ADMIN_KEYS.includes(section);
// 旧下载记录或书签可能包含回收站等内部地址；普通文件导航不展示系统目录。
const visibleFilesPrefix = (prefix: string) => prefix === ".tgdrive" || prefix.startsWith(".tgdrive/") ? "" : prefix;

const isMediaSection = (section: Section): section is MediaView => section === "photos" || section === "videos" || section === "music" || section === "books";

function readLocation(): { section: Section; prefix: string } {
  const { pathname, search } = window.location;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    const module = pathname.split("/")[2] ?? "";
    return { section: ADMIN_KEYS.includes(module) ? module as AdminModule : "overview", prefix: "" };
  }
  const params = new URLSearchParams(search);
  const view = params.get("view");
  if (view === "inbox") return { section: "inbox", prefix: "" };
  // 文件助手全页：prefix 字段沿用为对话编号（?view=assistant&c=<对话>）。
  if (view === "assistant") return { section: "assistantPage", prefix: params.get("c") ?? "" };
  // 设置分「账号」「访问密钥」「本机缓存」三个标签页，prefix 字段沿用为标签名；旧地址 ?view=keys 打开访问密钥标签。
  if (view === "account" || view === "keys") return { section: "account", prefix: view === "keys" ? "keys" : params.get("tab") === "keys" || params.get("tab") === "cache" ? params.get("tab")! : "" };
  // 任务中心：本机缓存页的 prefix 字段沿用为标签名（?view=cache&tab=files）。
  if (view === "cache") return { section: "cache", prefix: params.get("tab") === "files" ? "files" : "" };
  // 媒体库：prefix 字段沿用为打开的一组，前面加 "/" 与「未打开」区分——相册、影视是文件夹（?view=photos&folder=… ，根目录为空值），
  // 音乐是专辑（?view=music&album=…），没有专辑的歌曲按文件夹打开，记成 "folder:<路径>"（?view=music&folder=…）；音乐的歌单标签是 "playlists"（?view=music&tab=playlists），
  // 打开一个歌单是 "playlist:<编号>"（?view=music&playlist=…）。
  if (view === "photos" || view === "videos" || view === "music" || view === "books") {
    if (view === "music" && /^\d+$/.test(params.get("playlist") ?? "")) return { section: view, prefix: `playlist:${params.get("playlist")}` };
    if (view === "music" && params.get("tab") === "playlists") return { section: view, prefix: "playlists" };
    if (view === "music" && params.has("folder")) return { section: view, prefix: `folder:${params.get("folder")}` };
    const key = view === "music" ? "album" : "folder";
    return { section: view, prefix: params.has(key) ? `/${params.get(key)}` : "" };
  }
  const section = view === "shared" || view === "trash" || view === "private" || view === "uploads" || view === "downloads" || view === "archives" || view === "recent" || view === "starred" ? view : "files";
  const prefix = params.get("path") ?? "";
  return { section, prefix: section === "private" ? api.PRIVATE_PREFIX + prefix : section === "files" ? visibleFilesPrefix(prefix) : prefix };
}

function sectionUrl(section: Section, prefix = "") {
  if (isAdminSection(section)) return section === "overview" ? "/admin" : `/admin/${section}`;
  const params = new URLSearchParams();
  if (section !== "files") params.set("view", section === "assistantPage" ? "assistant" : section);
  if ((section === "files" || section === "private") && prefix) params.set("path", section === "private" ? prefix.replace(api.PRIVATE_PREFIX, "") : prefix);
  if (section === "assistantPage" && prefix) params.set("c", prefix);
  if (section === "account" && (prefix === "keys" || prefix === "cache")) params.set("tab", prefix);
  if (section === "cache" && prefix === "files") params.set("tab", prefix);
  if (section === "music" && prefix === "playlists") params.set("tab", "playlists");
  else if (section === "music" && prefix.startsWith("playlist:")) params.set("playlist", prefix.slice(9));
  else if (section === "music" && prefix.startsWith("folder:")) params.set("folder", prefix.slice(7));
  else if (isMediaSection(section) && prefix) params.set(section === "music" ? "album" : "folder", prefix.slice(1));
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

/** 侧栏容量：点开按「用户数据」（我的文件、回收站、私密空间）与「系统数据」（缩略图、助手附件）分组显示，两者都计入配额；
 * 另列「本机缓存」（这台设备浏览器里的副本，不计入配额，也不参与上方占比条），点「管理」进入设置。 */
function StorageMeter({ usage, percent, onOpenCache }: { usage: Usage | null; percent: number; onOpenCache: () => void }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<api.StorageUsage | null>(null);
  const [local, setLocal] = useState<CacheStats | null>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    let alive = true, pending = false, timer: number | undefined;
    void api.storageUsage().then(value => { if (alive) setDetail(value); }).catch(() => undefined);
    const readLocal = () => {
      if (pending || !cacheSupported()) return;
      pending = true;
      void cacheStats().then(value => { if (alive) setLocal(value); }).catch(() => { if (alive) setLocal(null); }).finally(() => { pending = false; });
    };
    const schedule = () => { timer ??= window.setTimeout(() => { timer = undefined; readLocal(); }, 2500); };
    readLocal();
    window.addEventListener("tessera:cache-changed", schedule);
    return () => { alive = false; window.clearTimeout(timer); window.removeEventListener("tessera:cache-changed", schedule); };
  }, [open, usage?.used_bytes]);
  return <div className={`storage-meter${open ? " is-open" : ""}`} title={usage?.quota_bytes == null ? "空间不限" : undefined}>
    <button type="button" className="storage-meter-head" aria-expanded={open} aria-controls={`${id}-detail`} onClick={() => setOpen(value => !value)}>
      <span>已用空间<Icon name="chevronDown" size={12} /></span><strong>{formatBytes(usage?.used_bytes ?? 0)}</strong></button>
    {usage?.quota_bytes != null && <>
      {usage.quota_bytes > 0 && <Progress value={percent} tone={usageTone(percent)} label="存储使用率" />}
      <p>{usage.quota_bytes > 0 ? `共 ${formatBytes(usage.quota_bytes)} · ${Math.round(percent)}%` : "没有可用空间，暂时无法上传"}</p>
    </>}
    {open && <div id={`${id}-detail`} className="storage-meter-detail" aria-label="已用空间分项">
      {!detail ? <p className="storage-meter-loading">正在统计…</p> : <>
        <CloudUsageBreakdown detail={detail} />
        {local && <section className="storage-group storage-local" title="这台设备的浏览器里保存的副本，不占用你的空间">
          <h4><Icon name="monitor" size={12} /><span>本机缓存</span><strong>{formatBytes(local.normal.bytes + local.private.bytes)}</strong></h4>
          <ul>
            <li><Icon name="folder" size={12} /><span>普通文件</span><strong>{formatBytes(local.normal.bytes)}</strong></li>
            {(local.private.count > 0 || local.settings.private) && <li><Icon name="lock" size={12} /><span>私密文件</span><strong>{formatBytes(local.private.bytes)}</strong></li>}
          </ul>
          <p className="storage-local-note">{local.settings.enabled ? "不占用空间" : "已关闭"} · <button type="button" className="link-button" onClick={onOpenCache}>管理</button></p>
        </section>}
      </>}
    </div>}
  </div>;
}

/** 系统管理的菜单：概览单独一组（无标题），其余按 ADMIN_MODULES 的 group 依次分组。 */
function adminGroups(): NavGroup<NavKey>[] {
  const result: NavGroup<NavKey>[] = [];
  for (const { group, ...item } of ADMIN_MODULES) {
    const last = result[result.length - 1];
    if (last && last.label === group) last.items.push(item);
    else result.push({ label: group, workspace: "系统管理", items: [item] });
  }
  return result;
}

function ColorThemeDialog({ color, onClose }: { color: ColorTheme; onClose: () => void }) {
  return <Modal title="主题配色" description="默认品牌蓝，保存在当前浏览器。" icon="palette" size="sm" className="color-theme-dialog" onClose={onClose}
    footer={<Button onClick={onClose}>完成</Button>}>
    <fieldset className="color-theme-options">
      <legend className="sr-only">可用配色</legend>
      {COLOR_THEMES.map(({ value, label }) => <label className="color-theme-option" data-color-choice={value} key={value}>
        <input type="radio" name="color-theme" value={value} checked={color === value} onChange={() => setColorTheme(value)} />
        <span className="color-theme-swatch" aria-hidden="true" />
        <strong>{label}</strong>
      </label>)}
    </fieldset>
  </Modal>;
}

function MainShell({ session, onLogout, onSessionChange }: { session: api.Session; onLogout: () => void; onSessionChange: (patch: Partial<api.Session>) => void }) {
  const isAdmin = session.role === "admin";
  const [location, setLocation] = useState(readLocation);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [sharedCount, setSharedCount] = useState<number | undefined>();
  const { mode, color } = useSyncExternalStore(onThemeChange, appearancePreference);
  const [colorThemeOpen, setColorThemeOpen] = useState(false);
  // 浏览器本地缓存（docs/client-cache-design.md）：登录后注册 Service Worker，不支持的浏览器保持现状。
  useEffect(() => startLocalCache(), []);
  useEffect(() => startViewProgress(), []);
  const [status, setStatus] = useState<api.SystemStatus | null>(null);
  const [, setConfigVersion] = useState(0);
  const [uploadRevision, setUploadRevision] = useState(0);
  const [downloadRevision, setDownloadRevision] = useState(0);
  const refreshTimer = useRef<number | undefined>();
  const refreshUsage = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      void api.me().then(value => setUsage({ used_bytes: value.used_bytes, quota_bytes: value.quota_bytes, id: value.id })).catch(() => undefined);
      void api.listPublicPage(null, 1).then(page => setSharedCount(page.total)).catch(() => undefined);
    }, 300);
  }, []);
  const uploads = useUploadQueue(() => { setUploadRevision(revision => revision + 1); refreshUsage(); });
  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);
  // 私密上传可以从任何页面发起（上传弹窗可选择私密空间）：私密空间锁定时统一取消，离开私密页面不再取消。
  const uploadsRef = useRef(uploads); uploadsRef.current = uploads;
  useEffect(() => {
    const locked = () => uploadsRef.current.cancelPrivate();
    window.addEventListener("tessera:private-locked", locked);
    return () => window.removeEventListener("tessera:private-locked", locked);
  }, []);
  // 只有管理员需要系统状态（是否已解锁、流量统计）；普通用户在系统锁定时根本无法登录。
  const refreshStatus = useCallback(() => {
    if (isAdmin) void api.adminStatus().then(setStatus).catch(reason => toast.error(api.errorMessage(reason, "系统状态加载失败，请稍后重试")));
  }, [isAdmin]);
  useEffect(refreshUsage, [refreshUsage]);
  useEffect(refreshStatus, [refreshStatus]);
  useEffect(() => {
    const pop = () => setLocation(readLocation());
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const navigate = useCallback((section: Section, prefix = "") => {
    // 设置页有未保存的修改时先确认；没有时同步切换，调用方不需要等待。
    if (hasUnsavedChanges()) { void confirmLeave().then(leave => { if (leave) go(section, prefix); }); return; }
    go(section, prefix);
  }, []);
  const go = (section: Section, prefix: string) => {
    if (section === "files") prefix = visibleFilesPrefix(prefix);
    window.history.pushState(null, "", sectionUrl(section, prefix));
    setLocation({ section, prefix: section === "private" ? (api.isPrivatePath(prefix) ? prefix : api.PRIVATE_PREFIX + prefix) : prefix });
    document.getElementById("main")?.scrollTo?.({ top: 0 });
    window.scrollTo({ top: 0 });
  };
  async function logout() {
    uploads.cancelAll();
    await api.logout().catch(() => undefined);
    onLogout();
  }
  const locked = isAdmin && status !== null && !status.unlocked;
  useEffect(() => { if (locked || session.unlocked === false && !isAdmin) uploads.cancelAll(); }, [locked, session.unlocked, isAdmin]);
  const percent = usage?.quota_bytes ? usage.used_bytes / usage.quota_bytes * 100 : 0;
  // 文件助手：管理员启用且对该账号开放时才显示入口；系统锁定或服务未解锁时关闭。
  const assistantReady = !locked && !(!isAdmin && session.unlocked === false) && !(isAdmin && status === null);
  const assistant = useAssistantConfig(assistantReady);
  const assistantAvailable = Boolean(assistant.config?.available);
  useSubtitleJobSync(session.bucket_id ?? null, assistantAvailable);
  const subtitleJobs = useSubtitleJobs(), subtitleTasks = subtitleJobs.filter(job => job.status !== "completed");
  const [subtitlesOpen, setSubtitlesOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantStatus, setAssistantStatus] = useState<AssistantDockStatus>({ running: false, pending: 0, private: false });
  const assistantPage = location.section === "assistantPage";
  const toggleAssistant = useCallback(() => { if (!assistantPage) setAssistantOpen(value => !value); }, [assistantPage]);
  const openCacheTasks = useCallback(() => { setAssistantOpen(false); navigate("cache"); }, [navigate]);
  useAssistantShortcut(assistantAvailable, toggleAssistant);
  useEffect(() => { if (!assistantAvailable) setAssistantOpen(false); }, [assistantAvailable]);
  useEffect(() => { if (assistantPage) setAssistantOpen(false); }, [assistantPage]);
  // 抓取脚本「发给文件助手」：收到页面快照后打开助手，由用户确认发送。
  const [pageImportRequest] = useState(takePageImportRequest);
  const [pageImport, clearPageImport] = usePageImport(pageImportRequest);
  useEffect(() => { if (pageImport && assistantAvailable && !assistantPage) setAssistantOpen(true); }, [Boolean(pageImport), assistantAvailable]);
  const filesChanged = useCallback(() => { setUploadRevision(value => value + 1); setDownloadRevision(value => value + 1); refreshUsage(); }, [refreshUsage]);
  const unlocked = () => { refreshStatus(); refreshUsage(); };
  const section = location.section;
  // 文件空间可用时才保留预览和系统托盘；系统锁定、服务未解锁时一并关闭。
  const workspaceReady = !locked && !(!isAdmin && session.unlocked === false) && !(isAdmin && status === null);
  // 其余页面在空闲时逐个备好；助手可用时最先，第一次按 ⌘J 不用等网络。
  useEffect(() => workspaceReady ? preloadWhenIdle([...(assistantAvailable ? [AssistantDrawer] : []), ...IDLE_VIEWS, ...(isAdmin ? [AdminConsole] : [])]) : undefined, [workspaceReady, assistantAvailable, isAdmin]);
  useEffect(() => {
    if (!workspaceReady) return;
    const openTasks = () => navigate("archives");
    window.addEventListener("tessera:open-archive-tasks", openTasks);
    return () => window.removeEventListener("tessera:open-archive-tasks", openTasks);
  }, [navigate, workspaceReady]);
  // 任务中心的侧栏数量：上传队列在本页，离线下载取服务端聚合，本机缓存由缓存队列回报。
  const downloadsActive = useDownloadActivity(workspaceReady, downloadRevision, refreshUsage);
  const [cacheActive, setCacheActive] = useState(0);
  const uploadsActive = uploads.jobs.filter(job => job.status === "queued" || job.status === "uploading").length;
  // 有上传在进行时离开页面会中断上传（大文件可以重新选择同一文件续传），先让浏览器确认。
  const uploading = uploadsActive > 0;
  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);
  let content: ReactNode;
  if (section === "assistantPage") {
    content = !assistantAvailable || !assistant.config ? (assistant.config ? <AccessDenied /> : <FullPageLoading label="正在读取文件助手" />)
      : <AssistantPage mode="page" open config={assistant.config} onClose={() => navigate("files")} onConfigChanged={assistant.refresh}
          onStatus={setAssistantStatus}
          location={{ view: "assistant", prefix: "" }} initialConversation={location.prefix || null} onFilesChanged={filesChanged}
          pageImport={pageImport} onPageImportDone={clearPageImport}
          onConversationChange={id => { if ((id ?? "") !== (new URLSearchParams(window.location.search).get("c") ?? "")) window.history.replaceState(null, "", sectionUrl("assistantPage", id ?? "")); }} />;
  } else if (section === "account") {
    content = <UserSettingsPage session={session} onSessionChange={onSessionChange} assistant={assistantAvailable} onOpenConversation={id => navigate("assistantPage", id)}
      tab={location.prefix === "keys" || location.prefix === "cache" ? location.prefix : "account"} onTabChange={tab => navigate("account", tab === "account" ? "" : tab)}
      bucketName={usage ? `user-${usage.id}` : null} keysAvailable={workspaceReady && !locked} />;
  } else if (isAdminSection(section)) {
    if (!isAdmin) content = <AccessDenied />;
    else if (status === null) content = <FullPageLoading label="正在读取系统状态" />;
    else content = <AdminConsole module={section} session={session} status={status} onStatus={setStatus} onRefreshStatus={unlocked}
        onNavigate={navigate} onLocked={onLogout} onConfigSaved={() => setConfigVersion(version => version + 1)} />;
  } else if (!isAdmin && session.unlocked === false) {
    // 服务刚重启、管理员还没有解锁：保持登录的普通用户进来后看到的是说明，而不是一连串错误。
    content = <UnavailableGate />;
  } else if (isAdmin && status === null) {
    // 状态未知时不渲染文件页，避免锁定状态下先发出一批 503 请求。
    content = <FullPageLoading label="正在读取系统状态" />;
  } else if (locked) {
    content = <LockedGate onUnlocked={unlocked} />;
  } else {
    content = <>
      {section === "files" && <FilesView session={session} prefix={location.prefix} uploads={uploads} uploadRevision={uploadRevision} onOpenFolder={prefix => navigate("files", prefix)} onChanged={refreshUsage} />}
      {section === "inbox" && <InboxView key={session.bucket_id ?? session.username} session={session} uploads={uploads} uploadRevision={uploadRevision} onOpenFolder={prefix => navigate("files", prefix)} onChanged={refreshUsage} />}
      {section === "private" && <PrivateSpaceView session={session} prefix={location.prefix} uploads={uploads} uploadRevision={uploadRevision} onOpenFolder={path => navigate("private", path)} onChanged={refreshUsage} />}
      {section === "shared" && <SharedView session={session} onChanged={refreshUsage} onOpenFolder={prefix => navigate("files", prefix)} />}
      {section === "uploads" && <UploadsPage queue={uploads} onOpenFolder={prefix => navigate(api.isPrivatePath(prefix) ? "private" : "files", prefix)} />}
      {section === "cache" && <CachePage tab={location.prefix === "files" ? "files" : "tasks"} onTabChange={(tab: CacheTab) => navigate("cache", tab === "files" ? "files" : "")}
        onSettings={() => navigate("account", "cache")} onOpenFolder={(prefix, privateSpace) => navigate(privateSpace ? "private" : "files", prefix)} />}
      {section === "downloads" && <DownloadsView onChanged={refreshUsage} onOpenFolder={(prefix, privateSpace) => navigate(privateSpace ? "private" : "files", prefix)} onCreated={() => setDownloadRevision(value => value + 1)} />}
      {section === "archives" && <ArchiveTasksView onOpenFolder={(prefix, privateSpace) => navigate(privateSpace ? "private" : "files", prefix)} />}
      {section === "trash" && <TrashView onChanged={refreshUsage} onOpenFolder={prefix => navigate("files", prefix)} />}
      {section === "recent" && <RecentView onOpenFolder={prefix => navigate("files", prefix)} />}
      {section === "starred" && <StarredView onOpenFolder={prefix => navigate("files", prefix)} />}
      {isMediaSection(section) && <MediaLibraryView view={section} place={location.prefix}
        onPlace={place => navigate(section, place)} onOpenLocation={prefix => navigate("files", prefix)} />}
    </>;
  }
  // 打开的正是某个收藏的文件夹时，由侧栏收藏高亮，「我的文件」「私密空间」不再同时高亮。
  const favoriteList = useFavorites();
  // 侧栏在 PrivateSessionProvider 之外，用模块级的解锁状态切换「私密空间」的锁形／开锁图标。
  const privateUnlocked = usePrivateUnlocked();
  const favoriteOpen = (section === "files" || section === "private") && favoriteList.some(item => item.path === location.prefix);
  // 个人空间与系统管理都按用途分组；管理员在两个工作区之间切换，侧栏只显示当前工作区的分组。
  const personalWorkspace = isAdmin ? "我的空间" : undefined;
  const openItem = (key: NavKey) => key === "subtitles" ? setSubtitlesOpen(true) : navigate(key);
  const groups: NavGroup<NavKey>[] = [
    { label: "文件", workspace: personalWorkspace, items: [
      { key: "files", label: "我的文件", icon: "folder" },
      { key: "inbox", label: "收件箱", icon: "box" },
      { key: "recent", label: "最近", icon: "clock" },
      { key: "starred", label: "收藏夹", icon: "star" },
      { key: "shared", label: "公开分享", icon: "globe", count: sharedCount },
      { key: "private", label: "私密空间", icon: privateUnlocked ? "unlock" : "lock" },
      { key: "trash", label: "回收站", icon: "trash" },
    ] },
    { label: "媒体库", workspace: personalWorkspace, items: [
      { key: "photos", label: "相册", icon: "image" },
      { key: "videos", label: "影视", icon: "film" },
      { key: "music", label: "音乐", icon: "music" },
      { key: "books", label: "书籍", icon: "book" },
    ] },
    { label: "任务中心", workspace: personalWorkspace, items: [
      { key: "uploads", label: "上传任务", icon: "upload", count: uploadsActive, live: uploadsActive > 0 },
      { key: "downloads", label: "离线下载", icon: "download", count: downloadsActive, live: downloadsActive > 0 },
      { key: "archives", label: "压缩与解压", icon: "archive" },
      // 打开的是对话框而不是页面，只在有任务进行或停下时出现。
      ...(subtitleTasks.length ? [{ key: "subtitles" as const, label: "字幕翻译", icon: "film" as const, count: subtitleTasks.length, live: subtitleTasks.some(isActive) }] : []),
      { key: "cache", label: "本机缓存", icon: "monitor", count: cacheActive, live: cacheActive > 0 },
    ] },
    ...(isAdmin ? adminGroups() : []),
  ];
  // 全站搜索可按名称查找文件、页面与操作；空查询提供当前工作区的快捷入口。
  const [paletteOpen, setPaletteOpen] = useState(false);
  const togglePalette = useCallback(() => setPaletteOpen(value => !value), []);
  useCommandPaletteShortcut(workspaceReady, togglePalette);
  const commands: Command[] = [
    ...groups.flatMap(group => group.items.map(item => ({ id: `nav:${item.key}`, label: item.label, group: "跳转", icon: item.icon,
      hint: group.workspace === "系统管理" ? "系统管理" : group.label, run: () => openItem(item.key) }))),
    ...favoriteList.map(item => ({ id: `fav:${item.path}`, label: folderTitle(item.path), group: "常用文件夹", icon: (item.private ? privateIcon(item) : "folder") as IconName,
      hint: item.private ? "私密空间" : `/${item.path}`, run: () => navigate(item.private ? "private" : "files", item.path) })),
    { id: "act:upload", label: "上传文件", group: "操作", icon: "upload", keywords: "上传 文件夹",
      run: () => {
        const trigger = ".files-view .upload-picker-trigger";
        if (section !== "files" && !(section === "inbox" && document.querySelector(trigger))) navigate("files", location.prefix);
        window.setTimeout(() => document.querySelector<HTMLButtonElement>(trigger)?.click(), 120);
      } },
    ...(assistantAvailable && !assistantPage ? [{ id: "act:assistant", label: "打开文件助手", group: "操作", icon: "sparkle" as IconName, hint: "⌘J", run: toggleAssistant }] : []),
    { id: "act:account", label: "账号设置", group: "操作", icon: "user", run: () => navigate("account") },
    { id: "act:keys", label: "访问密钥", group: "操作", icon: "key", run: () => navigate("account", "keys") },
    { id: "act:cache-settings", label: "缓存设置", group: "操作", icon: "monitor", run: () => navigate("account", "cache") },
    { id: "act:docs", label: "使用文档", group: "操作", icon: "book", run: () => window.open("/docs", "_blank", "noopener") },
    { id: "theme:system", label: "外观：跟随系统", group: "外观", icon: "monitor", keywords: "主题", run: () => setThemePreference("system") },
    { id: "theme:light", label: "外观：浅色", group: "外观", icon: "sun", keywords: "主题 白天", run: () => setThemePreference("light") },
    { id: "theme:dark", label: "外观：深色", group: "外观", icon: "moon", keywords: "主题 夜间 暗色", run: () => setThemePreference("dark") },
    { id: "act:logout", label: "退出登录", group: "操作", icon: "logout", run: () => void logout() },
  ];
  const preferredCommands = ADMIN_MODULES.some(module => module.key === section)
    ? ["nav:overview", "nav:maintenance", "act:account", "act:docs"]
    : section === "uploads" || section === "downloads" || section === "archives" || section === "cache"
      ? ["nav:files", "nav:uploads", "nav:downloads", "nav:cache"].filter(id => id !== `nav:${section}`)
      : ["act:upload", "nav:recent", "nav:starred", "act:assistant", "act:docs"];
  return (
    <AppShell active={section} onNavigate={openItem} hrefFor={key => sectionUrl(key === "subtitles" ? "uploads" : key)} groups={groups} onSearch={workspaceReady ? togglePalette : undefined}
      activeHighlight={!favoriteOpen}
      slot={{ label: "常用文件夹", after: "文件", render: rail => <FavoritesNav section={section} prefix={location.prefix} rail={rail}
        onOpen={path => navigate(api.isPrivatePath(path) ? "private" : "files", path)} hrefFor={path => sectionUrl(api.isPrivatePath(path) ? "private" : "files", path)} /> }}
      workspaces={isAdmin ? [{ label: "我的空间", icon: "folder" }, { label: "系统管理", icon: "shield" }] : []}
      links={[{ label: "使用文档", icon: "book", href: "/docs" }]}
      sidebarFooter={<>
        {/* 系统正常时不占位置；只有锁定（或状态读取中）才提示，点击进入安全与维护。 */}
        {isAdmin && locked && (
          <a className="system-chip is-locked" href={sectionUrl("maintenance")} aria-label="系统已锁定，进入安全与维护" title="系统已锁定，进入安全与维护" onClick={event => { if (isPlainClick(event)) { event.preventDefault(); navigate("maintenance"); } }}>
            <Icon name="lock" size={15} />
            <span><strong>系统已锁定</strong><small>输入加密口令后继续使用</small></span>
          </a>
        )}
        <StorageMeter usage={usage} percent={percent} onOpenCache={() => navigate("account", "cache")} />
      </>}
      account={{ name: api.displayName(session), caption: isAdmin ? "管理员" : "个人空间", tone: isAdmin ? "admin" : "accent", avatar: api.avatarUrl(session.avatar_version), menu: [
        // 设置从头像菜单进入，不占侧栏位置；三个标签各有入口。
        { label: "账号", icon: "user", heading: "设置", onSelect: () => navigate("account") },
        { label: "访问密钥", icon: "key", onSelect: () => navigate("account", "keys") },
        { label: "缓存设置", icon: "monitor", onSelect: () => navigate("account", "cache") },
        { label: "跟随系统", icon: "monitor", heading: "外观", divider: true, checked: mode === "system", onSelect: () => setThemePreference("system") },
        { label: "浅色", icon: "sun", checked: mode === "light", onSelect: () => setThemePreference("light") },
        { label: "深色", icon: "moon", checked: mode === "dark", onSelect: () => setThemePreference("dark") },
        { label: "主题配色", icon: "palette", restoreFocusOnSelect: true, onSelect: () => setColorThemeOpen(true) },
        { label: "退出登录", icon: "logout", onSelect: () => void logout(), divider: true },
      ] }}>
      <PrivateSessionProvider enabled={workspaceReady}>
      <CacheTasksProvider enabled={workspaceReady} owner={session.bucket_id != null ? String(session.bucket_id) : undefined} onOpenTasks={openCacheTasks} onActiveChange={setCacheActive}>
      <PreviewHost enabled={workspaceReady} privateAllowed={section === "private" || section === "cache" || section === "downloads"}>
        {content}
      <AssistantLauncher available={workspaceReady && assistantAvailable && Boolean(assistant.config) && !assistantPage} open={assistantOpen} status={assistantStatus} onToggle={toggleAssistant} />
      {/* 统一对话（§37）：只有一个助手，涉及私密空间的对话在锁定时需要解锁。 */}
      {assistantAvailable && assistant.config && !assistantPage && <AssistantDrawer open={assistantOpen} config={assistant.config} onClose={() => setAssistantOpen(false)} onStatus={setAssistantStatus}
        onConfigChanged={assistant.refresh} location={{ view: section, prefix: section === "files" || section === "private" ? location.prefix : "" }}
        onFilesChanged={filesChanged} pageImport={pageImport} onPageImportDone={clearPageImport} onNavigate={(view, prefix) => navigate(view, prefix ?? "")}
        onOpenPage={id => { setAssistantOpen(false); navigate("assistantPage", id ?? ""); }} />}
      {subtitlesOpen && <SubtitleJobsDialog onClose={() => setSubtitlesOpen(false)} />}
      {paletteOpen && <CommandPalette commands={commands} preferredIds={preferredCommands} onClose={() => setPaletteOpen(false)} onOpenFolder={prefix => navigate("files", prefix)} />}
      {/* 助手抽屉也在预览宿主内：消息里的附件图片直接打开预览。 */}
      </PreviewHost>
      </CacheTasksProvider>
      {/* 旧版用户名账号：登录后必须先设置邮箱（之后用邮箱登录，也为邮箱验证做准备）。 */}
      {session.needs_email && <EmailDialog session={session} required onSaved={onSessionChange} onLogout={() => void logout()} />}
      </PrivateSessionProvider>
      {colorThemeOpen && <ColorThemeDialog color={color} onClose={() => setColorThemeOpen(false)} />}
    </AppShell>
  );
}

