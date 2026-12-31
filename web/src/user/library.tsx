/** 媒体库：跨文件夹浏览「最近」「收藏夹」与「相册」（图片）、「影视」（视频）、「音乐」（音频）、「书籍」。
 * 相册、影视与书籍首页按所在文件夹分组（GET /api/user/v1/library/folders），打开文件夹只列其中直接包含的这类文件；
 * 音乐分「专辑」与「歌单」两个标签：专辑按标签里的专辑名归类（GET /library/albums，同名专辑合为一张，没有专辑的歌曲按所在文件夹分组），
 * 歌单是用户自己整理的歌曲列表（/playlists，顺序可调整）。
 * 搜索按相对路径（音乐另含歌名、艺人、专辑）匹配，结果按文件夹（音乐按专辑）分段。数据只含普通文件；预览挂在应用外壳上，播放列表不限同一文件夹。 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { rootLabel } from "./root-label";
import * as api from "../api";
import { FileThumbnail, FileVisual, baseName, canPreview, getFileKind, kindLabel, parentPath } from "../files";
import { coverTint, useCoverPalette } from "../cover-tint";
import { useEscapeSelection } from "../escape-selection";
import { Button, Checkbox, ConfirmDialog, ContextMenu, EmptyState, Icon, IconButton, Menu, PageHeader, SearchInput, Segmented, SkeletonCards, SkeletonRows, SkeletonTracks, Tabs, formatBytes, toast, useDocumentTitle, type IconName, type MenuItem } from "../ui";
import { BRAND } from "../brand";
import { usePreview } from "./preview-host";
import { useLibraryBackfill } from "./thumbnail-backfill";
import { ContinueStrip } from "./continue-strip";
import { PlaylistBadge, PlaylistNameDialog, PlaylistShareDialog, SongPickerDialog, playlistsChanged, useAddToPlaylist, usePlaylistMembership } from "./playlists";
import { LibraryRulesDialog, useLibraryPolicyEditor } from "./library-policy";
import { MetadataEditor } from "./dialogs";
import { coverMorph } from "./cover-morph";
import { MEMORY_MS, type Snapshot, type MediaMemory } from "./media-memory";
import { Blocks } from "../virtual-blocks";


export type MediaView = "photos" | "videos" | "music" | "books";
type FolderMediaView = Exclude<MediaView, "music">;

type ThumbnailProps = Parameters<typeof FileThumbnail>[0];
type LibraryCache = NonNullable<ThumbnailProps["cache"]> & { small: (url: string) => string | undefined };
function LibraryThumbnail(props: ThumbnailProps) {
  const cache = useContext(LibraryContext).thumbnailCache;
  // 已有小图可先展示，视口外不要为占位再启动独立下载。
  const placeholder = cache ? (props.placeholder && cache.lookup(props.placeholder)) || (props.url && cache.small(props.url)) : props.placeholder;
  return <FileThumbnail {...props} cache={cache} placeholder={placeholder} />;
}

const LibraryContext = createContext<{ pathHost?: HTMLElement | null; collection: api.LibraryCollection; setCollection: (value: api.LibraryCollection) => void;
  openPolicy: (paths: string[]) => void; openRules: () => void; editMetadata: (file: api.FileItem) => void; report?: (text: string) => void;
  memory?: MediaMemory; workspace?: boolean; thumbnailCache?: LibraryCache; useBadges?: ItemBadges;
  /** 从卡片点开的那一组：详情还在读取时先用卡片上的封面，展开过程中封面不会闪成占位。 */ opening?: { current: { place: string; samples: api.LibraryItem[] } | null } }>({
    collection: "included", setCollection: () => undefined, openPolicy: () => undefined, openRules: () => undefined, editMetadata: () => undefined });

/** 宿主给每一项加的状态角标（桌面的本机状态）。这是一个 hook：宿主固定，每次渲染都调用同一个函数。 */
type ItemBadges = (files: api.FileItem[]) => (file: api.FileItem) => ReactNode;
const noBadges: ItemBadges = () => () => null;

/** 把当前页的数量摘要交给宿主（桌面状态栏）；没有宿主接收时什么也不做。 */
/** 把统计交给外壳（桌面端的状态栏）；返回是否已交出，已交出时页面内不再重复显示同样的统计。 */
function useReport(text: string | null) {
  const { report } = useContext(LibraryContext);
  useEffect(() => { if (report && text !== null) report(text); }, [report, text]);
  return Boolean(report);
}
/** 一个文件夹最多读多少个文件（影视与音乐按名称排序，需要读完）。 */
const FOLDER_LIMIT = 20_000;
/** 进入音乐文件夹时，最多为多少首还没有标签记录的歌曲补读标签（每首只读文件头）。 */
const TAG_FILL = 60;
const collator = new Intl.Collator("zh-CN", { numeric: true });
const COLLECTION_OPTIONS: { value: api.LibraryCollection; label: string }[] = [
  { value: "included", label: "已收录" }, { value: "excluded", label: "未收录" }, { value: "all", label: "全部" },
];

const VIEWS: Record<MediaView, { title: string; icon: IconName; unit: string; noun: string; description: string }> = {
  photos: { title: "相册", icon: "image", unit: "张", noun: "照片", description: "按文件夹分组，按拍摄时间排列。" },
  videos: { title: "影视", icon: "film", unit: "个", noun: "视频", description: "按文件夹分组，剧集按集数排列。" },
  music: { title: "音乐", icon: "music", unit: "首", noun: "音乐", description: "按歌曲标签里的专辑归类。" },
  books: { title: "书籍", icon: "book", unit: "本", noun: "书籍", description: "按文件夹分组。PDF、TXT 可在文件的收录设置里加入。" },
};

/** 输入后稍等再搜索，避免每个字都请求一次。 */
function useSearch() {
  const [text, setText] = useState(""), [query, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [text]);
  return { text, setText, query, submit: () => setQuery(text.trim()), clear: () => { setText(""); setQuery(""); } };
}

/** 读媒体库的文件：all 为真时按游标读完（上限 FOLDER_LIMIT），否则按滚动逐页读取。 */
function useLibrary(view: api.LibraryView, options: { q?: string; folder?: string; album?: string; all?: boolean; page?: number }) {
  const { collection, memory } = useContext(LibraryContext);
  const { q = "", folder, album, all = false, page = 200 } = options;
  const details = !q && (folder !== undefined || album !== undefined) ? memory?.details : undefined;
  const key = JSON.stringify([view, collection, folder, album]);
  const [items, setItems] = useState<api.LibraryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true), [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false), generation = useRef(0);
  const displayed = useRef<string | null>(null);
  const load = useCallback(async (from: string | null, reset: boolean, signal?: AbortSignal) => {
    busy.current = true;
    const current = generation.current;
    try {
      let next = from, collected: api.LibraryItem[] = [];
      do {
        const result = await api.library(view, { cursor: next ?? "", limit: all ? 500 : page, q, folder, album, collection }, signal);
        collected = collected.concat(result.objects); next = result.next_cursor;
      } while (all && next && collected.length < FOLDER_LIMIT && !signal?.aborted);
      if (signal?.aborted || current !== generation.current) return;
      if (reset) displayed.current = key;
      if (reset && details) {
        // 相册只记第一页及其游标。完整读取的影视、书籍和专辑各自受 FOLDER_LIMIT 限制。
        details.delete(key);
        details.set(key, { value: { items: collected, cursor: next }, at: Date.now() });
        if (details.size > 6) details.delete(details.keys().next().value!);
      }
      setItems(list => reset ? collected : list.concat(collected));
      if (details && !reset) {
        const previous = details.get(key);
        if (previous) details.set(key, { value: { items: previous.value.items.concat(collected), cursor: next }, at: Date.now() });
      }
      setCursor(next); setError("");
    } catch (reason) {
      if (!signal?.aborted && current === generation.current) {
        if (reset) {
          details?.delete(key);
          displayed.current = null;
          setItems([]); setCursor(null);
        }
        setError(api.errorMessage(reason, "读取失败，请稍后重试"));
      }
    } finally {
      if (current === generation.current) { busy.current = false; setLoading(false); setLoadingMore(false); }
    }
  }, [view, q, folder, album, all, page, collection, details, key]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    generation.current += 1;
    busy.current = false;
    const saved = details?.get(key);
    setError(""); setLoadingMore(false);
    const fresh = saved && Date.now() - saved.at < MEMORY_MS;
    if (saved) {
      displayed.current = key;
      setItems(saved.value.items); setLoading(false);
    } else if (!details || displayed.current !== key) {
      displayed.current = null;
      setItems([]); setLoading(true);
    }
    // 核对首页期间不使用旧游标，避免哨兵先追加过期的下一页。
    setCursor(fresh ? saved.value.cursor : null);
    if (!fresh) void load(null, true, controller.signal);
    return () => { generation.current++; controller.abort(); };
  }, [load]);
  const more = useCallback(() => {
    if (!cursor || busy.current) return;
    setLoadingMore(true); void load(cursor, false);
  }, [cursor, load]);
  const reload = useCallback(() => { generation.current += 1; setLoading(true); void load(null, true); }, [load]);
  useEffect(() => {
    if (details) return;
    const changed = () => reload();
    window.addEventListener(api.FILE_UPDATED_EVENT, changed);
    window.addEventListener(api.LIBRARY_UPDATED_EVENT, changed);
    return () => { window.removeEventListener(api.FILE_UPDATED_EVENT, changed); window.removeEventListener(api.LIBRARY_UPDATED_EVENT, changed); };
  }, [reload, details]);
  return { items, setItems, loading, loadingMore, error, hasMore: Boolean(cursor), more, reload };
}

/** 工作区只滚动结果，网页沿用文档滚动。 */
function LibraryResults({ children }: { children: ReactNode }) {
  const { workspace } = useContext(LibraryContext);
  return workspace ? <div className="library-results">{children}</div> : <>{children}</>;
}

/** 列表底部的哨兵：滚到附近时读下一页。 */
function LoadMore({ active, loading, onMore }: { active: boolean; loading: boolean; onMore: () => void }) {
  const node = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active || !node.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) onMore(); }, { root: node.current.closest(".library-results"), rootMargin: "600px" });
    observer.observe(node.current);
    return () => observer.disconnect();
  }, [active, onMore]);
  if (!active) return null;
  return <div ref={node} className="library-more">{loading ? <><span className="spinner" aria-hidden="true" />正在加载</> : null}</div>;
}

function previewRequest(file: api.FileItem, playlist: api.FileItem[], playlistLabel?: string) {
  return { file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true),
    assetUrl: (key: string) => api.contentUrl(key), playlistFiles: playlist, anyFolder: true, playlistLabel,
    poster: api.fileThumbnail(file, "poster"), grid: api.fileThumbnail(file, "grid"), thumbnail: api.fileThumbnail(file) };
}

function usePreviewOpener(items: api.FileItem[], playlistLabel?: string) {
  const preview = usePreview();
  return (file: api.FileItem, playlist: api.FileItem[] = items) => preview.open(previewRequest(file, playlist, playlistLabel));
}

/** 专辑与歌单卡片封面右下角的播放键：读出整张专辑或整个歌单，直接从第一首开始播放，不用先进入详情页。
 * 与打开详情的按钮是兄弟元素（按钮不能嵌套）；悬停卡片或键盘聚焦时浮现，触屏上常显。 */
function CoverPlay({ label, load }: { label: string; load: () => Promise<api.LibraryItem[]> }) {
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  async function play() {
    if (busy) return;
    setBusy(true);
    try {
      const tracks = await load();
      if (!tracks.length) { toast.info(`「${label}」里还没有可以播放的歌曲`); return; }
      preview.open(previewRequest(tracks[0], tracks, label));
    } catch (reason) {
      toast.error(api.errorMessage(reason, "读取歌曲失败，请稍后重试"));
    } finally { setBusy(false); }
  }
  return <span className="cover-play-anchor">
    <button type="button" className={`cover-play${busy ? " is-busy" : ""}`} aria-label={`播放「${label}」`} title="播放" aria-busy={busy || undefined} onClick={() => void play()}>
      {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="play" size={18} />}
    </button>
  </span>;
}

const DAY = 86400;
function startOfDay(date: Date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / 1000; }
/** 最近：今天、昨天、本周（7 天内）、本月，之后按年月分组。 */
function dayGroup(seconds: number) {
  const now = new Date(), today = startOfDay(now);
  if (seconds >= today) return "今天";
  if (seconds >= today - DAY) return "昨天";
  if (seconds >= today - 6 * DAY) return "7 天内";
  const date = new Date(seconds * 1000);
  if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()) return "本月";
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
}
/** 相册的月份：EXIF 时间没有时区，按记录时的 UTC 读出「墙上时间」；没有 EXIF 时用本地时间的修改时间。 */
function photoMonth(item: api.LibraryItem) {
  const date = new Date((item.taken_at ?? item.modified_at) * 1000);
  const [year, month] = item.taken_at != null ? [date.getUTCFullYear(), date.getUTCMonth()] : [date.getFullYear(), date.getMonth()];
  return `${year} 年 ${month + 1} 月`;
}

/** 记录尺寸缺失时保留方形。限制全景或长图占行宽，避免把同一行的照片挤得过小。 */
function photoRatio(size: api.MediaSize | null | undefined) {
  if (!size || size.width <= 0 || size.height <= 0) return 1;
  return Math.max(0.5, Math.min(2.5, size.width / size.height));
}
function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = key(item), last = groups.at(-1);
    if (last?.label === label) last.items.push(item); else groups.push({ label, items: [item] });
  }
  return groups;
}
const clock = (seconds?: number) => seconds ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}` : "";
/** 专辑、歌单与影视文件夹的总时长写成「4 小时 35 分」「8 分 6 秒」，比 274:51 好读。 */
const totalTime = (seconds: number) => {
  const value = Math.round(seconds), hours = Math.floor(value / 3600), minutes = Math.floor(value % 3600 / 60);
  return hours ? `${hours} 小时 ${minutes} 分` : minutes ? `${minutes} 分 ${value % 60} 秒` : `${value % 60} 秒`;
};
const time = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
const folderName = (path: string) => path ? baseName(path.replace(/\/$/, "")) : rootLabel();
const folderLabel = (path: string) => path ? `/${path.replace(/\/$/, "")}` : rootLabel();

/** 每种视图首屏的骨架，形状与真实内容一致：文件夹／专辑卡片、照片方格、影视横封面、书籍竖封面、曲目列表。 */
function itemsSkeleton(view: MediaView) {
  if (view === "music") return <SkeletonTracks rows={8} />;
  if (view === "photos") return <SkeletonCards className="photo-grid" count={18} lines={0} />;
  return view === "books" ? <SkeletonCards className="book-grid" shape="book" count={12} /> : <SkeletonCards className="video-grid" shape="wide" count={8} />;
}
const foldersSkeleton = (view: MediaView) =>
  <SkeletonCards className={`media-folders is-${view}`} shape={view === "videos" ? "wide" : view === "books" ? "book" : "square"} count={view === "books" ? 12 : 8} />;

function LibraryState({ loading, error, empty, onRetry, skeleton, children }: { loading: boolean; error: string; empty: ReactNode; onRetry: () => void; skeleton?: ReactNode; children: ReactNode }) {
  if (loading) return <>{skeleton ?? <SkeletonRows rows={6} />}</>;
  if (error) return <EmptyState icon="alert" title="读取失败" description={error} action={<Button icon="refresh" onClick={onRetry}>重试</Button>} />;
  return <>{empty ?? children}</>;
}

function LibrarySearch({ search, placeholder }: { search: ReturnType<typeof useSearch>; placeholder: string }) {
  return <div className="library-toolbar">
    <SearchInput value={search.text} onChange={search.setText} onSubmit={search.submit} onClear={search.clear} placeholder={placeholder} label="搜索媒体库" />
  </div>;
}

/** 网页详情页头图后面的一层光晕，颜色取自封面。只有静态渐变，不影响滚动。桌面端的详情页不取封面颜色。 */
function Ambience({ art }: { art?: api.LibraryItem }) {
  const cache = useContext(LibraryContext).thumbnailCache;
  const small = art && api.fileThumbnail(art);
  const palette = useCoverPalette(small ? cache?.lookup(small) || cache?.small(small) || small : undefined);
  return <div className={`collection-ambience${palette ? " is-ready" : ""}`} aria-hidden="true" style={palette ? { "--ambience-a": palette[0], "--ambience-b": palette[1] } as CSSProperties : undefined} />;
}

function CollectionHeader({ title, parent, onBack, kind, latin, summary, cover, art, view, workspace, children }: {
  title: string; parent: string; onBack: () => void; kind?: string; latin?: string; summary?: string; cover: ReactNode;
  /** 取氛围色的封面；没有封面的集合保持素色。 */ art?: api.LibraryItem;
  /** 工作区布局（宿主自己不显示页面标题）：上方只留一级路径「上级 ›」，标题由头图给出。 */
  view?: FolderMediaView | "music"; workspace?: boolean; children: ReactNode;
}) {
  const { pathHost } = useContext(LibraryContext);
  const path = <nav className="library-path" aria-label="位置">
    <button type="button" onClick={onBack} title={`返回${parent}`}>{parent}</button><Icon name="chevronRight" size={11} />
    {pathHost && <span aria-current="page" title={title}>{title}</span>}
  </nav>;
  return <>
    {!workspace && <Ambience art={art} />}
    {workspace
      ? pathHost === undefined ? path : pathHost && createPortal(path, pathHost)
      : <nav className="library-breadcrumbs" aria-label="当前位置">
        <button type="button" className="library-back" onClick={onBack}>{parent}</button>
        <Icon name="chevronRight" size={13} /><span aria-current="page" title={title}>{title}</span>
      </nav>}
    <header className={`album-header${view ? ` is-${view}` : ""}`}>
      {cover}
      <div className="album-header-text">
        {kind && <span className="album-header-kind">{kind}{latin && <span lang="en">{latin}</span>}</span>}
        <h1 title={workspace ? title : undefined}>{title}</h1>
        {summary && <p title={workspace ? summary : undefined}>{summary}</p>}
      </div>
      <div className="album-header-actions">{children}</div>
    </header>
  </>;
}

/* ---------- 最近 ---------- */

export function RecentView({ onOpenFolder }: { onOpenFolder: (prefix: string) => void }) {
  useDocumentTitle(`最近 · ${BRAND}`);
  const search = useSearch();
  const library = useLibrary("recent", { q: search.query, page: 120 });
  useLibraryBackfill(library.items, !library.loading, library.setItems);
  const open = usePreviewOpener(library.items);
  const groups = useMemo(() => groupBy(library.items, item => dayGroup(item.modified_at)), [library.items]);
  return <div className="library-view">
    <PageHeader title="最近" />
    <LibrarySearch search={search} placeholder="按文件名或文件夹名搜索最近的文件" />
    {!search.query && <ContinueStrip view="recent" onOpen={(file, list) => open(file, list)} menu={item => mediaMenu(item, onOpenFolder)} />}
    <LibraryState loading={library.loading} error={library.error} onRetry={library.reload}
      empty={!library.items.length ? search.query
        ? <EmptyState icon="search" title="没有找到文件" description={`没有路径包含「${search.query}」的文件。`} />
        : <EmptyState icon="clock" title="还没有文件" description="上传或保存的文件会按时间出现在这里。" /> : null}>
      {groups.map(group => <section key={group.label} className="library-group">
        <h2 className="library-group-title">{group.label}<span>{group.items.length} 个</span></h2>
        <ul className="library-list">
          {group.items.map(item => {
            const kind = getFileKind(item.content_type, item.key), folder = parentPath(item.key);
            return <li key={item.key} className="library-row">
              <button type="button" className="library-row-main" onClick={() => canPreview(kind, item.key, item.content_type) ? open(item) : onOpenFolder(folder)}>
                <FileVisual kind={kind} src={api.fileThumbnail(item)} size="lg" />
                <span className="library-row-text"><strong>{baseName(item.key)}</strong>
                  <span>{kindLabel(kind)} · {formatBytes(item.size)} · {time(item.modified_at)}</span></span>
              </button>
              <button type="button" className="library-row-folder" title={`打开 ${folderLabel(folder)}`} onClick={() => onOpenFolder(folder)}>
                <Icon name="folder" size={14} /><span>{folderLabel(folder)}</span>
              </button>
            </li>;
          })}
        </ul>
      </section>)}
      <LoadMore active={library.hasMore} loading={library.loadingMore} onMore={library.more} />
    </LibraryState>
  </div>;
}

/* ---------- 星标 ---------- */

/** 收藏夹：普通空间里收藏的文件，最近收藏的在前，按收藏日期分组；行尾的星形按钮取消收藏。 */
export function StarredView({ onOpenFolder }: { onOpenFolder: (prefix: string) => void }) {
  useDocumentTitle(`收藏夹 · ${BRAND}`);
  const search = useSearch();
  const [items, setItems] = useState<api.FileItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true), [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const busy = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setItems([]); setCursor(null); setLoading(true); setError("");
    api.starredFiles({ q: search.query, limit: 120 }, controller.signal).then(page => { setItems(page.objects); setCursor(page.next_cursor); setLoading(false); },
      reason => { if (!controller.signal.aborted) { setError(api.errorMessage(reason, "读取失败，请稍后重试")); setLoading(false); } });
    return () => controller.abort();
  }, [search.query, attempt]);
  const more = useCallback(() => {
    if (!cursor || busy.current) return;
    busy.current = true; setLoadingMore(true);
    api.starredFiles({ q: search.query, limit: 120, cursor }).then(page => { setItems(list => list.concat(page.objects)); setCursor(page.next_cursor); },
      reason => toast.error(api.errorMessage(reason, "读取失败，请稍后重试"))).finally(() => { busy.current = false; setLoadingMore(false); });
  }, [cursor, search.query]);
  useLibraryBackfill(items, !loading, setItems);
  const open = usePreviewOpener(items);
  const groups = useMemo(() => groupBy(items, item => dayGroup(item.starred_at ?? item.modified_at)), [items]);
  async function unstar(item: api.FileItem) {
    try {
      await api.setStarred([item.key], false);
      setItems(list => list.filter(entry => entry.key !== item.key));
      toast.success(`已取消收藏「${baseName(item.key)}」`, { label: "撤销", onClick: () => void api.setStarred([item.key], true).then(() => setAttempt(value => value + 1)) });
    } catch (reason) { toast.error(api.errorMessage(reason, "操作失败，请稍后重试")); }
  }
  return <div className="library-view">
    <PageHeader title="收藏夹" description="在文件的更多操作里收藏，或选中后按 * 键。" />
    <LibrarySearch search={search} placeholder="按文件名或文件夹名搜索收藏的文件" />
    <LibraryState loading={loading} error={error} onRetry={() => setAttempt(value => value + 1)}
      empty={!items.length ? search.query
        ? <EmptyState icon="search" title="没有找到文件" description={`没有路径包含「${search.query}」的收藏文件。`} />
        : <EmptyState icon="star" title="还没有收藏的文件" description="在文件的更多操作里选择「收藏」，常用的文件会集中出现在这里。" /> : null}>
      {groups.map(group => <section key={group.label} className="library-group">
        <h2 className="library-group-title">{group.label}<span>{group.items.length} 个</span></h2>
        <ul className="library-list">
          {group.items.map(item => {
            const kind = getFileKind(item.content_type, item.key), folder = parentPath(item.key);
            return <li key={item.key} className="library-row">
              <button type="button" className="library-row-main" onClick={() => canPreview(kind, item.key, item.content_type) ? open(item) : onOpenFolder(folder)}>
                <FileVisual kind={kind} src={api.fileThumbnail(item)} size="lg" />
                <span className="library-row-text"><strong>{baseName(item.key)}</strong>
                  <span>{kindLabel(kind)} · {formatBytes(item.size)}</span></span>
              </button>
              <button type="button" className="library-row-folder" title={`打开 ${folderLabel(folder)}`} onClick={() => onOpenFolder(folder)}>
                <Icon name="folder" size={14} /><span>{folderLabel(folder)}</span>
              </button>
              <button type="button" className="icon-btn icon-btn-ghost icon-btn-sm star-toggle is-starred" aria-label={`取消收藏「${baseName(item.key)}」`}
                title="取消收藏" onClick={() => void unstar(item)}><Icon name="star" filled size={16} /></button>
            </li>;
          })}
        </ul>
      </section>)}
      <LoadMore active={Boolean(cursor)} loading={loadingMore} onMore={more} />
    </LibraryState>
  </div>;
}

/* ---------- 相册、影视、音乐 ---------- */

const trackNumber = (item: api.FileItem) => parseInt(item.media?.track ?? "", 10) || Number.MAX_SAFE_INTEGER;
const trackTitle = (item: api.FileItem) => item.media?.title || baseName(item.key).replace(/\.[^.]+$/, "");
/** 影视与音乐的文件夹内顺序：音乐先按曲目号；都按文件名自然排序（第 2 集排在第 10 集之前）。 */
function ordered(view: MediaView, items: api.LibraryItem[]) {
  if (view === "photos") return items;
  return [...items].sort((a, b) => (view === "music" ? trackNumber(a) - trackNumber(b) : 0) || collator.compare(baseName(a.key), baseName(b.key)));
}

const albumName = (album: string) => album || "没有专辑信息的歌曲";
const albumOf = (item: api.FileItem) => item.media?.album?.trim() ?? "";

type MediaGroup = { place: string; title: string; icon: IconName; items: api.LibraryItem[] };
/** 歌曲按专辑分组（专辑名自然排序），没有专辑的按所在文件夹排在后面；组内按曲目号与文件名。 */
function musicGroups(items: api.LibraryItem[]): MediaGroup[] {
  const albums = new Map<string, api.LibraryItem[]>(), folders = new Map<string, api.LibraryItem[]>();
  for (const item of items) {
    const album = albumOf(item), [groups, name] = album ? [albums, album] : [folders, parentPath(item.key)];
    const list = groups.get(name);
    if (list) list.push(item); else groups.set(name, [item]);
  }
  const sorted = (groups: typeof albums) => [...groups.entries()].sort(([a], [b]) => collator.compare(a, b));
  return [...sorted(albums).map(([album, list]) => ({ place: `/${album}`, title: album, icon: "music" as const, items: ordered("music", list) })),
    ...sorted(folders).map(([folder, list]) => ({ place: `folder:${folder}`, title: folderLabel(folder), icon: "folder" as const, items: ordered("music", list) }))];
}

/** 媒体库的入口。place 是地址里的位置（user.tsx 的 prefix）：空串为首页；"/<名称>" 打开一组——相册、影视与书籍是文件夹（"" 为根目录），
 * 音乐是专辑；音乐另有 "folder:<路径>"（一个文件夹里没有专辑的歌曲）、"playlists"（歌单标签）与 "playlist:<编号>"（打开一个歌单）。 */
type MediaLibraryProps = {
  view: MediaView; place: string; onPlace: (place: string) => void; onOpenLocation: (prefix: string) => void;
  folderLayout?: "workspace";
  memory?: MediaMemory;
  /** 宿主的状态栏：当前页的数量摘要（例如「6 张照片」）。 */
  onStats?: (text: string) => void;
  /** 宿主给照片、视频、书籍和曲目加的状态角标（桌面的本机状态）。 */
  thumbnailCache?: LibraryCache;
  useBadges?: ItemBadges;
  /** 工作区布局下放浏览工具（收录范围、规则、搜索、播放）的位置：宿主的页头工具区，与文件页的工具栏同一行。不传时放在内容顶部。 */
  toolsHost?: HTMLElement | null;
  /** 工作区布局下放详情页路径与标题的位置：宿主的页头。不传时放在头图上方。 */
  pathHost?: HTMLElement | null;
};

export function MediaLibraryView(props: MediaLibraryProps) {
  const [collection, setCollection] = useState<api.LibraryCollection>("included");
  const [rules, setRules] = useState(false);
  const [metadataEditing, setMetadataEditing] = useState<api.FileItem | null>(null);
  const editor = useLibraryPolicyEditor();
  const opening = useRef<{ place: string; samples: api.LibraryItem[] } | null>(null);
  return <LibraryContext.Provider value={{ pathHost: props.pathHost, opening, memory: props.memory, thumbnailCache: props.thumbnailCache, collection, setCollection, openPolicy: editor.open, openRules: () => setRules(true), editMetadata: setMetadataEditing, report: props.onStats, workspace: props.folderLayout === "workspace", useBadges: props.useBadges }}>
    <MediaLibraryContent {...props} />
    {rules && <LibraryRulesDialog onClose={() => setRules(false)} />}
    {editor.dialog}
    {metadataEditing && <MetadataEditor file={metadataEditing} onClose={() => setMetadataEditing(null)} />}
  </LibraryContext.Provider>;
}

/** 收录范围与收录规则：平时用默认的「已收录」，收进菜单，不占工具栏。 */
function useScopeMenu(): MenuItem[] {
  const { collection, setCollection, openRules } = useContext(LibraryContext);
  return [
    ...COLLECTION_OPTIONS.map((option, index): MenuItem => ({ label: option.label, icon: "eye", heading: index ? undefined : "显示范围", checkable: true, checked: collection === option.value, onSelect: () => setCollection(option.value) })),
    { label: "收录规则", icon: "settings", divider: true, onSelect: openRules, restoreFocusOnSelect: true },
  ];
}
function ScopeMenu() {
  return <Menu className="library-scope-menu" icon="filter" size="md" label="显示范围与收录规则" items={useScopeMenu()} />;
}
/** 不是默认范围时的提示：说明当前只看到什么，点一下恢复。 */
function ScopeChip() {
  const { collection, setCollection } = useContext(LibraryContext);
  if (collection === "included") return null;
  const label = collection === "excluded" ? "只看未收录" : "包含未收录";
  return <button type="button" className="library-scope-chip" title="恢复为只看已收录" aria-label={`${label}，点按恢复为只看已收录`} onClick={() => setCollection("included")}>
    {label}<Icon name="x" size={12} /></button>;
}
/** 空白页上的切换：默认范围里没有内容时去看未收录的文件，其他范围回到已收录。 */
function ScopeSwitch() {
  const { collection, setCollection } = useContext(LibraryContext);
  return collection === "included" ? <Button onClick={() => setCollection("excluded")}>查看未收录的文件</Button> : <Button onClick={() => setCollection("included")}>返回已收录</Button>;
}

/** 打开一张卡片：地址、卡片里的封面元素（用于展开动画）与封面样本。 */
type OpenCard = (place: string, card: HTMLElement, samples: api.LibraryItem[]) => void;

function MediaLibraryContent({ view, place, onPlace, onOpenLocation, folderLayout, toolsHost }: MediaLibraryProps) {
  const search = useSearch();
  const resume = usePreviewOpener([]);
  const config = VIEWS[view];
  const folder = place.startsWith("/") ? place.slice(1) : null;
  const playlist = view === "music" && place.startsWith("playlist:") ? Number(place.slice(9)) || null : null;
  const tab = place === "playlists" ? "playlists" : "albums";
  const workspace = folderLayout === "workspace";
  // toolsHost 为 null：宿主的页头还没挂好，先不渲染，免得工具先出现在内容顶部再跳到页头。
  const hosted = (node: ReactNode) => !workspace || toolsHost === undefined ? node : toolsHost ? createPortal(node, toolsHost) : null;
  const [hasMatches, setHasMatches] = useState(false);
  const { collection, opening } = useContext(LibraryContext);
  /** 音乐里没有专辑的歌曲：按所在文件夹打开。 */
  const loose = view === "music" && place.startsWith("folder:") ? place.slice(7) : null;
  /** 从卡片打开一组，封面从卡片展开成详情页的头图。 */
  const openCard: OpenCard = (next, card, samples) => { if (opening) opening.current = { place: next, samples }; coverMorph.open(card, () => onPlace(next)); };
  const goBack = (to: string) => coverMorph.back(place, () => onPlace(to));
  useDocumentTitle(`${loose !== null ? `${folderName(loose)} · ` : folder !== null ? `${view === "music" ? albumName(folder) : folderName(folder)} · ` : tab === "playlists" ? "歌单 · " : ""}${config.title} · ${BRAND}`);
  if (view === "music") {
    if (playlist !== null) return <PlaylistPage key={playlist} id={playlist} onBack={() => goBack("playlists")} onOpenLocation={onOpenLocation} workspace={workspace} />;
    if (folder !== null || loose !== null) return <MusicAlbum key={place} place={place} album={folder ?? ""} folder={loose} onBack={() => goBack("")} onOpenLocation={onOpenLocation} workspace={workspace} />;
    const browse = (value: string) => onPlace(value === "playlists" ? "playlists" : "");
    const action = tab === "albums" ? <PlayAllMusic query={search.query}
      disabled={search.text.trim() !== search.query || !hasMatches} /> : <NewPlaylistButton onCreated={id => onPlace(`playlist:${id}`)} />;
    const results = tab === "playlists" ? <PlaylistsHome onOpen={openCard} />
      : search.query ? <MediaSearch key={JSON.stringify([collection, search.query])} onMatches={setHasMatches} onClear={search.clear} view={view} query={search.query} onOpenPlace={onPlace} onOpenLocation={onOpenLocation} />
      : <>{collection === "included" && <ContinueStrip view="music" onOpen={resume} menu={item => mediaMenu(item, onOpenLocation)} />}
        <MusicAlbums onOpen={openCard} onMatches={setHasMatches} /></>;
    if (workspace) return <div className="library-view">
      {hosted(<div className="library-browse-tools is-music">
        <Segmented label="音乐浏览方式" value={tab} showLabels onChange={browse}
          options={[{ value: "albums", label: "专辑", icon: "music" }, { value: "playlists", label: "歌单", icon: "playlist" }]} />
        <span className="library-browse-end">
          {tab === "albums" && <><ScopeChip /><LibrarySearch search={search} placeholder="搜索歌曲、艺人或专辑" /><ScopeMenu /></>}
          {action}
        </span>
      </div>)}
      <LibraryResults key={JSON.stringify([tab, collection, search.query])}>{results}</LibraryResults>
    </div>;
    return <div className="library-view">
      <PageHeader title={config.title} description={tab === "playlists" ? "从专辑、搜索结果或文件列表加入歌曲。" : config.description} actions={action} />
      <Tabs label="音乐浏览方式" className="library-tabs" value={tab} onChange={browse}
        options={[{ value: "albums", label: "专辑", icon: "music" }, { value: "playlists", label: "歌单", icon: "playlist" }]} />
      {tab === "albums" && <div className="library-browse-tools">
        <LibrarySearch search={search} placeholder="搜索歌名、艺人、专辑、文件名或文件夹" />
        <span className="library-scope"><ScopeChip /><ScopeMenu /></span>
      </div>}
      {results}
    </div>;
  }
  if (folder !== null) return <MediaFolder key={`${view}:${folder}`} view={view} folder={folder} onBack={() => goBack("")} onOpenLocation={onOpenLocation}
    workspace={workspace} />;
  return <div className="library-view">
    {!workspace && <PageHeader title={config.title} description={config.description} />}
    {hosted(<div className="library-browse-tools">
      <LibrarySearch search={search} placeholder={`按文件名或文件夹名搜索${config.noun}`} />
      <span className="library-scope"><ScopeChip /><ScopeMenu /></span>
    </div>)}
    <LibraryResults key={workspace ? JSON.stringify([view, collection, search.query]) : undefined}>
      {search.query
        ? <MediaSearch key={`${view}:${search.query}`} onClear={search.clear} view={view} query={search.query} onOpenPlace={onPlace} onOpenLocation={onOpenLocation} />
        : <>{view !== "photos" && collection === "included" && <ContinueStrip view={view} onOpen={resume} menu={item => mediaMenu(item, onOpenLocation)} />}
          <MediaFolders key={view} view={view} onOpen={openCard} /></>}
    </LibraryResults>
  </div>;
}

/** 同一收录范围短时间内直接复用，过期后保留原内容并在后台核对。 */
const GROUP_PAGE = 120;
/** 各分组页已经显示到第几项：刷新、或打开文件夹再返回时按这个数量重新读取，内容不会缩回第一段，也能回到原来的位置。 */
const groupsShown = new Map<string, number>();
const groupCount = (key: string) => Math.min(2000, Math.max(GROUP_PAGE, groupsShown.get(key) ?? 0));

/** 滚动到底部时续取下一段分组，合并进当前内容与短期记忆。各段取自服务器上的同一份快照；快照过期时服务器从头返回，整份替换。 */
function useMoreGroups<T extends { next: number | null; snapshot?: string; restarted?: boolean }>(key: string, state: T | null, update: (value: T) => void, load: (offset: number, signal: AbortSignal, snapshot?: string) => Promise<T>, merge: (current: T, page: T) => T) {
  const [loading, setLoading] = useState(false), request = useRef<AbortController | null>(null), latest = useRef(state);
  latest.current = state;
  const next = state?.next ?? null, total = (state as { total?: number } | null)?.total ?? 0;
  useEffect(() => { if (state) groupsShown.set(key, next ?? total); }, [key, state, next, total]);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, [load]);
  // 每读完一段换一个函数，哨兵随之重新观察：内容不足一屏时会接着读下一段。
  const more = useCallback(() => {
    const current = latest.current;
    if (!current || current.next === null || request.current) return;
    const controller = new AbortController();
    request.current = controller; setLoading(true);
    load(current.next, controller.signal, current.snapshot).then(page => { if (!controller.signal.aborted && latest.current === current) update(page.restarted ? page : merge(current, page)); })
      .catch(reason => { if (!controller.signal.aborted) toast.error(api.errorMessage(reason, "没有读取到更多内容，请稍后重试")); })
      .finally(() => { if (request.current === controller) request.current = null; setLoading(false); });
  }, [load, merge, update, next]);  // eslint-disable-line react-hooks/exhaustive-deps
  return { loading, more };
}
function appendGroups<T, K extends keyof T>(current: T[], page: T[], name: K): T[] {
  const seen = new Set(current.map(item => item[name]));
  return [...current, ...page.filter(item => !seen.has(item[name]))];
}
type FolderIndex = Awaited<ReturnType<typeof api.libraryFolders>>;
type AlbumIndex = Awaited<ReturnType<typeof api.libraryAlbums>>;
const mergeFolders = (current: FolderIndex, page: FolderIndex): FolderIndex => ({ ...page, folders: appendGroups(current.folders, page.folders, "path") });
const mergeAlbums = (current: AlbumIndex, page: AlbumIndex): AlbumIndex => ({ ...page, albums: appendGroups(current.albums, page.albums, "album"), folders: appendGroups(current.folders, page.folders, "path") });

function useMediaIndex<T>(key: string, records: Map<string, Snapshot<T>> | undefined, read: (signal: AbortSignal) => Promise<T>) {
  const [result, setResult] = useState<{ key: string; value: T } | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const update = useCallback((value: T) => {
    const saved = records?.get(key);
    records?.set(key, { value, at: saved?.at ?? Date.now() });
    setResult({ key, value });
  }, [key, records]);
  useEffect(() => {
    if (records) return;
    window.addEventListener(api.FILE_UPDATED_EVENT, retry);
    window.addEventListener(api.LIBRARY_UPDATED_EVENT, retry);
    return () => { window.removeEventListener(api.FILE_UPDATED_EVENT, retry); window.removeEventListener(api.LIBRARY_UPDATED_EVENT, retry); };
  }, [records, retry]);
  useLayoutEffect(() => {
    const saved = records?.get(key);
    setError("");
    if (saved) setResult({ key, value: saved.value });
    else if (!records) setResult(null);
    if (saved && Date.now() - saved.at < MEMORY_MS) return;
    const controller = new AbortController();
    read(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      records?.set(key, { value, at: Date.now() });
      setResult({ key, value });
    }, reason => {
      if (controller.signal.aborted) return;
      records?.delete(key);
      setResult(null);
      setError(api.errorMessage(reason, "读取失败，请稍后重试"));
    });
    return () => controller.abort();
  }, [key, records, read, attempt]);
  return { state: result?.key === key ? result.value : null, error, retry, update };
}

function MediaFolders({ view, onOpen }: { view: FolderMediaView; onOpen: OpenCard }) {
  const { collection, memory } = useContext(LibraryContext);
  const config = VIEWS[view];
  const read = useCallback((signal: AbortSignal) => api.libraryFolders(view, signal, collection, 0, groupCount(view + ":" + collection)), [view, collection]);
  const { state, error, retry, update } = useMediaIndex(view + ":" + collection, memory?.folders, read);
  const load = useCallback((offset: number, signal: AbortSignal, snapshot?: string) => api.libraryFolders(view, signal, collection, offset, undefined, snapshot), [view, collection]);
  const { loading, more } = useMoreGroups(view + ":" + collection, state, update, load, mergeFolders);
  const folders = state?.folders ?? [];
  const total = state?.files ?? 0;
  const reported = useReport(state ? `${state.total} 个文件夹 · ${total} ${config.unit}${config.noun}` : null);
  return <LibraryState loading={!state && !error} error={error} onRetry={retry} skeleton={foldersSkeleton(view)}
    empty={state && !folders.length ? <EmptyState icon={config.icon} title={collection === "excluded" ? "没有未收录的文件" : `还没有${config.noun}`} description={collection === "excluded" ? "被排除或尚未指定收录的文件会出现在这里。"
      : `上传的${config.noun}会按文件夹出现在这里。${view === "books" ? "PDF、TXT 需要在文件的「收录设置」里加入。" : ""}`} action={<ScopeSwitch />} /> : null}>
    {!reported && <p className="library-summary">{state?.total ?? 0} 个文件夹 · {total} {config.unit}</p>}
    <div className={`media-folders is-${view}`}>
      <Blocks items={folders} itemKey={item => item.path} estimate={240}>{item => <button key={item.path} type="button" className="media-folder" data-place={`/${item.path}`} onClick={event => onOpen(`/${item.path}`, event.currentTarget, item.samples)} title={folderLabel(item.path)}>
        <FolderCover view={view} folder={item} />
        <strong>{folderName(item.path)}</strong>
        <span>{item.count} {config.unit} · {formatBytes(item.size)}</span>
        <span className="media-folder-path">{item.path ? folderLabel(parentPath(item.path.replace(/\/$/, ""))) : "根目录"}</span>
      </button>}</Blocks>
    </div>
    <LoadMore active={state?.next != null} loading={loading} onMore={more} />
  </LibraryState>;
}

/** 文件夹封面：相册是最新四张照片的拼图，影视用第一个有封面的视频；没有封面时用按名称选的色调。 */
function FolderCover({ view, folder, detail = false }: { view: FolderMediaView; folder: Pick<api.LibraryFolder, "path" | "samples">; detail?: boolean }) {
  const kind = view === "photos" ? "image" : view === "books" ? "document" : "video";
  const tint = { "--cover-tint": coverTint(folder.path || "root") } as CSSProperties;
  const covers = view === "photos" && !detail ? folder.samples.slice(0, 4).filter(item => api.fileThumbnail(item)) : [];
  if (covers.length === 4) {
    return <span className="media-folder-cover is-mosaic" aria-hidden="true">{covers.map(item =>
      <span key={item.key}><LibraryThumbnail kind="image" url={api.fileThumbnail(item, "grid")} placeholder={api.fileThumbnail(item)} /></span>)}</span>;
  }
  const cover = view === "photos" && !detail ? covers[0] : folder.samples.find(item => api.fileThumbnail(item));
  return <span className="media-folder-cover" style={tint} aria-hidden="true">
    {cover && api.fileThumbnail(cover) ? <LibraryThumbnail kind={kind} url={api.fileThumbnail(cover, "grid")} placeholder={api.fileThumbnail(cover)} />
      : <span className="tint-cover"><Icon name={VIEWS[view].icon} size={28} /></span>}
  </span>;
}

function MediaSearch({ view, query, onClear, onMatches, onOpenPlace, onOpenLocation }: {
  view: MediaView; query: string; onClear: () => void; onMatches?: (value: boolean) => void; onOpenPlace: (place: string) => void; onOpenLocation: (prefix: string) => void }) {
  const config = VIEWS[view];
  const library = useLibrary(view, { q: query, page: 200 });
  const matched = !library.loading && !library.error && library.items.length > 0;
  useEffect(() => {
    onMatches?.(matched);
    return () => onMatches?.(false);
  }, [matched, onMatches]);
  useReport(library.loading ? "正在搜索…" : library.error ? "读取失败" : !matched ? "没有匹配结果"
    : `找到 ${library.items.length}${library.hasMore ? "+" : ""} ${config.unit}${view === "music" ? "歌曲" : config.noun}`);
  useLibraryBackfill(library.items, !library.loading, library.setItems);
  const open = usePreviewOpener(library.items);
  const adding = useAddToPlaylist();
  const selection = useTrackSelection(view === "music" ? library.items : []);
  const membership = usePlaylistMembership(view === "music" ? library.items.map(item => item.key) : []);
  // 音乐按专辑分段，没有专辑的按文件夹；其余按文件夹（服务端按路径返回，同一文件夹相邻）。
  const groups = useMemo((): MediaGroup[] => {
    if (view !== "music") return groupBy(library.items, item => parentPath(item.key)).map(group => ({ place: `/${group.label}`, title: folderLabel(group.label), icon: "folder" as const, items: ordered(view, group.items) }));
    return musicGroups(library.items);
  }, [library.items, view]);
  return <LibraryState loading={library.loading} error={library.error} onRetry={library.reload} skeleton={itemsSkeleton(view)}
    empty={!library.items.length ? <EmptyState icon="search" title={`没有找到${config.noun}`} description={`没有与「${query}」匹配的${config.noun}。`}
      action={<Button onClick={onClear}>清除搜索</Button>} /> : null}>
    {view === "music" && <TrackSelectionBar selection={selection} items={library.items} onAdd={adding.open} />}
    {groups.map(group => <section key={group.place} className="library-group">
      <h2 className="library-group-title">
        <button type="button" className="library-group-link" onClick={() => onOpenPlace(group.place)}>
          <Icon name={group.icon} size={16} />{group.title}</button>
        <span>{group.items.length} {config.unit}</span>
      </h2>
      <MediaItems view={view} items={group.items} open={file => open(file, group.items)}
        menu={view === "music" ? track => trackMenu(track, adding.open, onOpenLocation) : item => mediaMenu(item, onOpenLocation)}
        selection={view === "music" ? selection : undefined} membership={view === "music" ? membership : undefined} />
    </section>)}
    <LoadMore active={library.hasMore} loading={library.loadingMore} onMore={library.more} />
    {adding.dialog}
  </LibraryState>;
}

/** 影视与相册卡片的更多操作（与右键菜单相同）：打开所在文件夹；「播放／查看」由 MediaItems 放在最前。 */
function mediaMenu(item: api.LibraryItem, onOpenLocation: (prefix: string) => void): MenuItem[] {
  return [{ label: "打开所在文件夹", icon: "folder", onSelect: () => onOpenLocation(parentPath(item.key)) }];
}

/** 曲目的更多操作：加入歌单、打开所在文件夹；歌单页在前面另加调整顺序与移除。 */
function trackMenu(track: api.LibraryItem, addToPlaylist: (files: api.FileItem[]) => void, onOpenLocation: (prefix: string) => void): MenuItem[] {
  return [
    { label: "添加到歌单", icon: "playlist", onSelect: () => addToPlaylist([track]) },
    { label: "打开所在文件夹", icon: "folder", onSelect: () => onOpenLocation(parentPath(track.key)) },
  ];
}

function MediaFolder({ view, folder, onBack, onOpenLocation, workspace }: {
  view: FolderMediaView; folder: string; onBack: () => void; onOpenLocation: (prefix: string) => void; workspace: boolean;
}) {
  const config = VIEWS[view];
  const { collection, openPolicy, opening } = useContext(LibraryContext);
  const scope = useScopeMenu();
  // 照片按拍摄时间分页读取；影视要按名称排序，读完整个文件夹。
  const library = useLibrary(view, { folder, all: view !== "photos", page: 200 });
  useLibraryBackfill(library.items, !library.loading, library.setItems);
  const items = useMemo(() => ordered(view, library.items), [library.items, view]);
  const open = usePreviewOpener(items);
  const total = items.reduce((sum, track) => sum + (track.media?.duration ?? 0), 0);
  const count = `${items.length}${library.hasMore ? "+" : ""} ${config.unit}${view === "photos" ? "照片" : workspace ? config.noun : ""}`;
  // 有些视频还没有读到时长，总数只含已知的部分，要写明还差几个。
  const unknown = view === "videos" && total ? items.filter(item => !item.media?.duration).length : 0;
  const summary = [count, view !== "photos" && total ? totalTime(total) : null, unknown ? `另有 ${unknown} 个时长未知` : null].filter(Boolean).join(" · ");
  useReport(library.loading ? null : summary);
  const months = useMemo(() => view === "photos" ? groupBy(items, photoMonth) : [], [view, items]);
  const firstMonth = !library.loading && !library.error ? months[0] : undefined;
  const folderParent = parentPath(folder.replace(/\/$/, ""));
  const samples = items.length ? items : opening?.current?.place === `/${folder}` ? opening.current.samples : [];
  return <div className={`library-view${workspace ? " is-workspace-folder" : ""}`}>
    <CollectionHeader title={folderName(folder)} parent={config.title} onBack={onBack} workspace={workspace} kind={folderParent ? folderLabel(folderParent) : undefined}
      summary={!library.loading ? summary : undefined} view={view} art={samples.find(item => api.fileThumbnail(item))} cover={<FolderCover view={view} folder={{ path: folder, samples }} detail />}>
      {view === "videos" && items.length > 0 && <Button variant="primary" icon="play" onClick={() => open(items[0])}>从头播放</Button>}
      <Button variant={workspace ? "ghost" : "secondary"} icon="folder" onClick={() => onOpenLocation(folder)}>在文件中打开</Button>
      <Menu label="文件夹的更多操作" size="md" items={[
        { label: "文件夹收录设置", icon: "book", onSelect: () => openPolicy([folder]), restoreFocusOnSelect: true }, ...scope,
      ]} />
    </CollectionHeader>
    {(workspace || firstMonth || collection !== "included") && <div className="library-detail-toolbar">
      {workspace && <h2>全部{config.noun}</h2>}
      {!workspace && firstMonth && <h2 className="photo-month">{firstMonth.label}<span>{firstMonth.items.length} 张</span></h2>}
      <ScopeChip />
    </div>}
    <LibraryResults key={workspace ? collection : undefined}>
      <LibraryState loading={library.loading} error={library.error} onRetry={library.reload} skeleton={itemsSkeleton(view)}
        empty={!items.length ? <EmptyState icon={config.icon} title={`当前范围没有${config.noun}`} description="可以切换显示范围，或在更多操作里调整文件夹的收录设置。" action={<ScopeSwitch />} /> : null}>
        {view === "photos"
          ? months.map((group, index) => <div key={group.label} className="photo-month-group">
            {(index > 0 || workspace) && <h2 className="photo-month">{group.label}<span>{group.items.length} 张</span></h2>}
            <MediaItems view={view} items={group.items} open={file => open(file)} timeline menu={item => mediaMenu(item, onOpenLocation)} />
          </div>)
          : <MediaItems view={view} items={items} open={file => open(file)} menu={item => mediaMenu(item, onOpenLocation)} />}
        <LoadMore active={library.hasMore} loading={library.loadingMore} onMore={library.more} />
      </LibraryState>
    </LibraryResults>
  </div>;
}

/** 一组文件：相册内按比例排照片，搜索仍用方形网格；影视、书籍和音乐各用对应的封面比例或曲目列表。 */
function MediaItems({ view, items, open, menu, selection, membership, playlist, timeline = false }: { view: MediaView; items: api.LibraryItem[]; open: (file: api.LibraryItem) => void;
  timeline?: boolean;
  /** 音乐曲目行尾的更多操作菜单。 */ menu?: (track: api.LibraryItem, index: number) => MenuItem[];
  /** 音乐曲目的多选（行首复选框；有选中项时一直显示）。 */ selection?: TrackSelection;
  /** 每首歌所在的歌单（行内标记）；playlist 是当前打开的歌单，标记里不再列出它。 */ membership?: (key: string) => api.Playlist[]; playlist?: number }) {
  const { collection, openPolicy, editMetadata, workspace, useBadges = noBadges } = useContext(LibraryContext);
  const badge = useBadges(items);
  const [context, setContext] = useState<{ key: string; x: number; y: number } | null>(null);
  const contextIndex = context ? items.findIndex(item => item.key === context.key) : -1;
  const contextFile = items[contextIndex];
  useEffect(() => { if (context && !contextFile) setContext(null); }, [context, contextFile]);
  const policyMenu = (item: api.LibraryItem): MenuItem[] => {
    const included = item.library?.included ?? collection !== "excluded";
    return [
      { label: included ? "从媒体库排除" : "加入媒体库", icon: "book", onSelect: () => {
        void api.setLibraryPolicy([item.key], included ? "exclude" : "include")
          .then(() => toast.success(included ? "已从媒体库排除，原文件仍可正常访问" : "已加入媒体库"))
          .catch(reason => toast.error(api.errorMessage(reason, "更新收录设置失败")));
      } },
      { label: "收录设置", icon: "settings", onSelect: () => openPolicy([item.key]) },
    ];
  };
  const itemMenu = (item: api.LibraryItem, index: number): MenuItem[] => {
    const custom = menu?.(item, index) ?? [];
    // 影视与相册的菜单以「播放／查看」开头（与单击卡片相同）；音乐曲目单击即播放，菜单里不重复。
    const primary: MenuItem[] = view === "videos" ? [{ label: "播放", icon: "play", onSelect: () => open(item) }]
      : view === "photos" ? [{ label: "查看", icon: "image", onSelect: () => open(item) }] : [];
    return [...primary, { label: "编辑信息", icon: "edit", onSelect: () => editMetadata(item) },
      ...custom.filter(action => !action.danger), ...policyMenu(item), ...custom.filter(action => action.danger)];
  };
  const onContextMenu = (event: MouseEvent<HTMLElement>, item: api.LibraryItem) => {
    if ((event.target as Element).closest("input, a, [role=menu]")) return;
    event.preventDefault(); event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setContext({ key: item.key, x: event.clientX || rect.left + 16, y: event.clientY || rect.bottom });
  };
  let content: ReactNode;
  if (view === "photos") content = <div className={`photo-grid${timeline ? " is-timeline" : ""}`}>
    {items.map((item, index) => <div key={item.key} className="library-media-item" style={timeline ? { "--photo-ratio": photoRatio(item.dimensions) } as CSSProperties : undefined}
      onContextMenu={event => onContextMenu(event, item)}><button type="button" className="photo-tile" title={baseName(item.key)} onClick={() => open(item)}>
      <LibraryThumbnail kind="image" url={api.fileThumbnail(item, "grid")} placeholder={api.fileThumbnail(item)} />
      {collection === "all" && <span className="library-item-state">{item.library?.included ? "已收录" : "未收录"}</span>}
      {badge(item)}
    </button><span className="library-media-menu"><Menu label={`${baseName(item.key)} 的更多操作`} items={itemMenu(item, index)} /></span></div>)}
  </div>;
  else if (view === "videos" || view === "books") content = <div className={view === "books" ? "book-grid" : "video-grid"}>
    <Blocks items={items} itemKey={item => item.key} estimate={220}>{(item, index) => <div key={item.key} className="library-media-item" onContextMenu={event => onContextMenu(event, item)}><button type="button" className="video-card" title={baseName(item.key)} onClick={() => open(item)}>
      <span className={`video-card-poster${view === "books" ? " is-book" : ""}`} style={{ "--cover-tint": coverTint(item.key) } as CSSProperties}>
        {api.fileThumbnail(item) ? <LibraryThumbnail kind={view === "books" ? "document" : "video"} url={api.fileThumbnail(item, "grid")} placeholder={api.fileThumbnail(item)} />
          : <span className="tint-cover"><Icon name={VIEWS[view].icon} size={28} /></span>}
        {item.media?.duration ? <span className="photo-tile-duration">{clock(item.media.duration)}</span> : null}
        {badge(item)}
      </span>
      <strong>{baseName(item.key).replace(/\.[^.]+$/, "")}</strong>
      <span>{[view === "books" ? item.key.split(".").pop()?.toUpperCase() : item.dimensions ? `${item.dimensions.height}p` : null, formatBytes(item.size), collection === "all" ? item.library?.included ? "已收录" : "未收录" : null].filter(Boolean).join(" · ")}</span>
    </button><span className="library-media-menu"><Menu label={`${baseName(item.key)} 的更多操作`} items={itemMenu(item, index)} /></span></div>}</Blocks>
  </div>;
  else content = <>{workspace && <div className="track-head" aria-hidden="true"><span className="track-head-number">#</span><span className="track-head-title">标题</span><span className="track-head-duration">时长</span></div>}
  <ol className={`track-list${selection ? " is-selectable" : ""}${selection?.selected.size ? " is-selecting" : ""}`}>
    {items.map((track, index) => <li key={track.key} className={selection?.selected.has(track.key) ? "is-selected" : undefined} onContextMenu={event => onContextMenu(event, track)}>
      {selection && <span className="track-check"><Checkbox label={`选择 ${trackTitle(track)}`} checked={selection.selected.has(track.key)}
        onChange={value => selection.toggle(track.key, value)} /></span>}
      <button type="button" className="track-row" onClick={() => selection?.selected.size ? selection.toggle(track.key, !selection.selected.has(track.key)) : open(track)}>
        {/* 左侧是在这份列表里的序号（已按曲目号排好）；标签里的原曲目号在只收录部分曲目或合并同名专辑时会跳号，不直接显示。 */}
        <span className="track-number"><span>{String(index + 1).padStart(2, "0")}</span><Icon name="play" size={14} /></span>
        <span className="track-cover" style={{ "--cover-tint": coverTint(track.key) } as CSSProperties}>
          {api.fileThumbnail(track) ? <LibraryThumbnail kind="audio" url={api.fileThumbnail(track)} />
            : <span className="tint-cover"><Icon name="music" size={16} /></span>}
        </span>
        <span className="track-text"><strong>{trackTitle(track)}</strong>
          <span title={track.key}>{[track.media?.artist, folderLabel(parentPath(track.key)), collection === "all" ? track.library?.included ? "已收录" : "未收录" : null].filter(Boolean).join(" · ")}</span></span>
        {membership && <PlaylistBadge lists={membership(track.key)} exclude={playlist} />}
        {badge(track)}
        <span className="track-duration">{clock(track.media?.duration)}</span>
      </button>
      <span className="track-menu"><Menu label={`${trackTitle(track)} 的更多操作`} items={itemMenu(track, index)} /></span>
    </li>)}
  </ol></>;
  return <>{content}{context && contextFile && <ContextMenu key={`${context.key}:${context.x}:${context.y}`} x={context.x} y={context.y}
    label={`${view === "music" ? trackTitle(contextFile) : baseName(contextFile.key)} 的更多操作`} items={itemMenu(contextFile, contextIndex)} onClose={() => setContext(null)} />}</>;
}

/* ---------- 音乐：多选 ---------- */

type TrackSelection = { selected: Set<string>; toggle: (key: string, value: boolean) => void };

/** 曲目多选：列表变化时去掉已不在列表里的选择。 */
function useTrackSelection(items: api.LibraryItem[]) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => setSelected(current => {
    const keys = new Set(items.map(item => item.key));
    const next = new Set([...current].filter(key => keys.has(key)));
    return next.size === current.size ? current : next;
  }), [items]);
  const toggle = useCallback((key: string, value: boolean) => setSelected(current => {
    const next = new Set(current);
    if (value) next.add(key); else next.delete(key);
    return next;
  }), []);
  useEscapeSelection(selected.size > 0, () => setSelected(new Set()));
  return { selected, toggle, setSelected, picked: items.filter(item => selected.has(item.key)) };
}

/** 选中歌曲后出现在列表上方的操作栏：全选、加入歌单，以及调用方给出的其他操作（歌单页的「从歌单移除」）。 */
function TrackSelectionBar({ selection, items, onAdd, children }: { selection: ReturnType<typeof useTrackSelection>; items: api.LibraryItem[];
  onAdd: (files: api.LibraryItem[]) => void; children?: ReactNode }) {
  const { openPolicy } = useContext(LibraryContext);
  const count = selection.selected.size;
  const all = count > 0 && items.every(item => selection.selected.has(item.key));
  return <div className={`toolbar selection-bar track-selection-bar${count ? "" : " is-idle"}`} role="toolbar" aria-label="所选歌曲的操作">
    <label className="track-selection-all"><Checkbox label="全选" checked={all} indeterminate={count > 0 && !all}
      onChange={value => selection.setSelected(value ? new Set(items.map(item => item.key)) : new Set())} />
      <span className="selection-count">{count ? `已选择 ${count} 首` : "选择歌曲"}</span></label>
    {count > 0 && <div className="toolbar-actions">
      <Button size="sm" icon="playlist" onClick={() => onAdd(selection.picked)}>加入歌单</Button>
      <Button size="sm" icon="book" onClick={() => openPolicy(selection.picked.map(item => item.key))}>媒体库收录</Button>
      {children}
      <IconButton icon="x" label="取消选择" size="sm" onClick={() => selection.setSelected(new Set())} />
    </div>}
  </div>;
}

/* ---------- 音乐：按专辑 ---------- */

/** 专辑封面：用排在最前的歌曲的封面（第一首没有封面时依次往后找）；都没有时用按专辑名选的色调。 */
function AlbumCover({ album, tracks, size = "md", icon = "music" }: { album: string; tracks: api.LibraryItem[]; size?: "md" | "lg"; icon?: IconName }) {
  const cover = tracks.find(track => api.fileThumbnail(track));
  return <span className={`album-cover album-cover-${size}`} style={{ "--cover-tint": coverTint(album) } as CSSProperties} aria-hidden="true">
    {cover ? <LibraryThumbnail kind="audio" url={api.fileThumbnail(cover, "grid")} placeholder={api.fileThumbnail(cover)} />
      : <span className="tint-cover"><Icon name={icon} size={size === "lg" ? 40 : 28} /></span>}
  </span>;
}

function MusicAlbums({ onOpen, onMatches }: { onOpen: OpenCard; onMatches: (value: boolean) => void }) {
  const { collection, memory } = useContext(LibraryContext);
  const read = useCallback((signal: AbortSignal) => api.libraryAlbums(signal, collection, 0, groupCount("music:" + collection)), [collection]);
  const { state, error, retry, update } = useMediaIndex(collection, memory?.albums, read);
  const albums = state?.albums ?? [];
  const load = useCallback((offset: number, signal: AbortSignal, snapshot?: string) => api.libraryAlbums(signal, collection, offset, undefined, snapshot), [collection]);
  const { loading, more } = useMoreGroups("music:" + collection, state, update, load, mergeAlbums);
  // 一段就能读完时按本地语言排序；分段读取时保持服务器的顺序，续取时已显示的不会移动。
  const folders = useMemo(() => state && state.total <= GROUP_PAGE ? [...state.folders].sort((a, b) => collator.compare(a.path, b.path)) : state?.folders ?? [], [state]);
  const loose = state?.loose_files ?? 0;
  const total = state?.files ?? 0;
  const playable = total > 0 && !error;
  useEffect(() => {
    onMatches(playable);
    return () => onMatches(false);
  }, [playable, onMatches]);
  const reported = useReport(state ? `${state.total_albums} 张专辑 · ${total} 首` : null);
  return <LibraryState loading={!state && !error} error={error} onRetry={retry} skeleton={foldersSkeleton("music")}
    empty={state && !total ? <EmptyState icon="music" title={collection === "excluded" ? "没有未收录的音乐" : "还没有音乐"}
      description={collection === "excluded" ? "被排除的歌曲会出现在这里。" : "上传的歌曲会按专辑出现在这里，没有专辑信息的按文件夹分组。"} action={<ScopeSwitch />} /> : null}>
    {!reported && <p className="library-summary">{state?.total_albums ?? 0} 张专辑 · {total} 首</p>}
    {albums.length > 0 && <div className="media-folders is-music">
      <Blocks items={albums} itemKey={item => item.album} estimate={240}>{item => <div key={item.album} className="media-folder-card">
        <button type="button" className="media-folder" data-place={`/${item.album}`} onClick={event => onOpen(`/${item.album}`, event.currentTarget, item.samples)} title={item.album}>
          <AlbumCover album={item.album} tracks={item.samples} />
          <strong>{item.album}</strong>
          <span>{[item.artist, `${item.count} 首`].filter(Boolean).join(" · ")}</span>
        </button>
        <CoverPlay label={item.album} load={() => albumTracks({ album: item.album }, collection)} />
      </div>}</Blocks>
    </div>}
    {folders.length > 0 && <section className="library-group">
      <h2 className="library-group-title">没有专辑信息，按文件夹<span>{loose} 首</span></h2>
      <div className="media-folders is-music">
        <Blocks items={folders} itemKey={item => item.path} estimate={240}>{item => <div key={item.path} className="media-folder-card">
          <button type="button" className="media-folder" data-place={`folder:${item.path}`} onClick={event => onOpen(`folder:${item.path}`, event.currentTarget, item.samples)} title={folderLabel(item.path)}>
            <AlbumCover album={item.path || "root"} tracks={item.samples} icon="folder" />
            <strong>{folderName(item.path)}</strong>
            <span>{[`${item.count} 首`, item.path && parentPath(item.path.replace(/\/$/, "")) ? folderLabel(parentPath(item.path.replace(/\/$/, ""))) : null].filter(Boolean).join(" · ")}</span>
          </button>
          <CoverPlay label={folderName(item.path)} load={() => albumTracks({ album: "", folder: item.path }, collection)} />
        </div>}</Blocks>
      </div>
    </section>}
    <LoadMore active={state?.next != null} loading={loading} onMore={more} />
  </LibraryState>;
}

/** 一张专辑（或一个文件夹里没有专辑的歌曲）的全部歌曲（上限 FOLDER_LIMIT），按曲目号与文件名排好，供卡片上的播放键使用。 */
async function albumTracks(group: { album: string; folder?: string }, collection: api.LibraryCollection) {
  let cursor: string | null = "", items: api.LibraryItem[] = [];
  do {
    const page = await api.library("music", { cursor: cursor ?? "", limit: 500, ...group, collection });
    items = items.concat(page.objects); cursor = page.next_cursor;
  } while (cursor && items.length < FOLDER_LIMIT);
  return ordered("music", items);
}

/** 歌单里的全部歌曲，保持歌单顺序。 */
async function playlistTracks(id: number) {
  let cursor: string | null = "", items: api.LibraryItem[] = [];
  do {
    const page = await api.playlistItems(id, cursor ?? "", 500);
    items = items.concat(page.objects); cursor = page.next_cursor;
  } while (cursor);
  return items;
}

/** 按当前搜索词和收录范围读取音乐（上限 FOLDER_LIMIT），沿用搜索页的专辑和曲目顺序。 */
function PlayAllMusic({ query, disabled }: { query: string; disabled: boolean }) {
  const { collection } = useContext(LibraryContext);
  const open = usePreviewOpener([]);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  // 搜索词、收录范围改变，或进入详情页时，旧请求不能再打开播放器。
  useEffect(() => {
    setBusy(false);
    return () => { request.current?.abort(); request.current = null; };
  }, [query, collection, disabled]);
  const play = async () => {
    if (busy || disabled || request.current) return;
    const controller = request.current = new AbortController();
    setBusy(true);
    try {
      let cursor: string | null = "", items: api.LibraryItem[] = [];
      do {
        const page = await api.library("music", { cursor: cursor ?? "", limit: 500, q: query, collection }, controller.signal);
        if (controller.signal.aborted) return;
        items.push(...page.objects); cursor = page.next_cursor;
      } while (cursor && items.length < FOLDER_LIMIT);
      if (!items.length) { toast.info(query ? "没有匹配的歌曲" : "还没有音乐"); return; }
      const tracks = musicGroups(items).flatMap(group => group.items);
      open(tracks[0], tracks);
    } catch (reason) {
      if (!controller.signal.aborted) toast.error(api.errorMessage(reason, "读取音乐失败，请稍后重试"));
    } finally {
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  };
  return <Button variant="primary" icon="play" loading={busy} disabled={disabled} onClick={() => void play()}>
    {query ? "播放搜索结果" : "全部播放"}
  </Button>;
}

/** 一张专辑；folder 不为 null 时是这个文件夹里没有专辑信息的歌曲。 */
function MusicAlbum({ place, album, folder, onBack, onOpenLocation, workspace = false }: { place: string; album: string; folder: string | null; onBack: () => void; onOpenLocation: (prefix: string) => void; workspace?: boolean }) {
  const library = useLibrary("music", { album, folder: folder ?? undefined, all: true });
  const { opening } = useContext(LibraryContext);
  const scope = useScopeMenu();
  const adding = useAddToPlaylist();
  useLibraryBackfill(library.items, !library.loading, library.setItems);
  const tracks = useMemo(() => ordered("music", library.items), [library.items]);
  const selection = useTrackSelection(tracks);
  const membership = usePlaylistMembership(tracks.map(track => track.key));
  const title = folder === null ? albumName(album) : folderName(folder);
  const covers = tracks.length ? tracks : opening?.current?.place === place ? opening.current.samples : [];
  const open = usePreviewOpener(tracks, title);
  useTagFill(library.items, library.setItems);
  const total = tracks.reduce((sum, track) => sum + (track.media?.duration ?? 0), 0);
  const artists = new Set(tracks.map(track => track.media?.artist).filter(Boolean));
  const artist = artists.size === 1 ? [...artists][0] : artists.size > 1 ? "多位艺人" : null;
  const year = tracks.map(track => track.media?.year).find(Boolean);
  useReport(library.loading ? null : [`${tracks.length} 首`, total ? totalTime(total) : null].filter(Boolean).join(" · "));
  return <div className={`library-view${workspace ? " is-workspace-folder" : ""}`}>
    <CollectionHeader title={title} parent="音乐" onBack={onBack} workspace={workspace} kind={album ? "专辑" : folder ? `${folderLabel(parentPath(folder.replace(/\/$/, "")))} · 没有专辑信息的歌曲` : "没有专辑信息的歌曲"} latin={album ? "Album" : undefined} view="music"
      summary={!library.loading ? [album ? artist : null, album ? year : null, `${tracks.length} 首`, total ? totalTime(total) : null].filter(Boolean).join(" · ") : undefined}
      art={covers.find(track => api.fileThumbnail(track))} cover={<AlbumCover album={folder === null ? album : folder || "root"} tracks={covers} size="lg" icon={folder === null ? "music" : "folder"} />}>
      {tracks.length > 0 && <Button variant="primary" icon="play" onClick={() => open(tracks[0])}>全部播放</Button>}
      {tracks.length > 0 && <Button icon="playlist" onClick={() => adding.open(tracks)}>{folder === null ? "整张加入歌单" : "全部加入歌单"}</Button>}
      <Menu label={folder === null ? "专辑的更多操作" : "文件夹的更多操作"} size="md" items={[
        ...(folder === null ? [] : [{ label: "在文件中打开", icon: "folder" as const, onSelect: () => onOpenLocation(folder) }]), ...scope]} />
    </CollectionHeader>
    {workspace ? <div className="library-detail-toolbar"><h2>曲目</h2><ScopeChip /></div> : <ScopeChip />}
    <div className="panel library-track-panel">
      <LibraryState loading={library.loading} error={library.error} onRetry={library.reload} skeleton={<SkeletonTracks rows={8} />}
        empty={!tracks.length ? <EmptyState icon="music" title="当前范围没有歌曲" description="可以切换显示范围，或检查歌曲的收录设置与专辑信息。" action={<ScopeSwitch />} /> : null}>
        <TrackSelectionBar selection={selection} items={tracks} onAdd={adding.open} />
        <MediaItems view="music" items={tracks} open={file => open(file)} menu={track => trackMenu(track, adding.open, onOpenLocation)}
          selection={selection} membership={membership} />
        <LoadMore active={library.hasMore} loading={library.loadingMore} onMore={library.more} />
      </LibraryState>
    </div>
    {adding.dialog}
  </div>;
}

/* ---------- 音乐：歌单 ---------- */

function shuffled<T>(items: T[]) {
  const list = [...items];
  for (let index = list.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [list[index], list[other]] = [list[other], list[index]];
  }
  return list;
}

function NewPlaylistButton({ onCreated }: { onCreated: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="primary" icon="plus" onClick={() => setOpen(true)}>新建歌单</Button>
    {open && <PlaylistNameDialog title="新建歌单" confirm="创建" onClose={() => setOpen(false)}
      onSubmit={async name => { const playlist = await api.createPlaylist(name); playlistsChanged(); setOpen(false); onCreated(playlist.id); }} />}
  </>;
}

/** 歌单封面：前四首都有封面时拼成四宫格，否则用第一张封面；都没有时用按名称选的色调。 */
function PlaylistCover({ playlist, size = "md" }: { playlist: Pick<api.Playlist, "name" | "samples">; size?: "md" | "lg" }) {
  const covers = playlist.samples.filter(item => api.fileThumbnail(item));
  if (covers.length >= 4) return <span className={`album-cover album-cover-${size} is-mosaic`} aria-hidden="true">{covers.slice(0, 4).map(item =>
    <span key={item.key}><LibraryThumbnail kind="audio" url={api.fileThumbnail(item, "grid")} placeholder={api.fileThumbnail(item)} /></span>)}</span>;
  return <AlbumCover album={playlist.name} tracks={covers} size={size} icon="playlist" />;
}

function PlaylistsHome({ onOpen }: { onOpen: OpenCard }) {
  const { memory } = useContext(LibraryContext);
  const read = useCallback((signal: AbortSignal) => api.playlists(signal).then(result => result.playlists), []);
  const { state: lists, error, retry } = useMediaIndex("playlists", memory?.playlists, read);
  const reported = useReport(lists ? `${lists.length} 个歌单` : null);
  return <LibraryState loading={!lists && !error} error={error} onRetry={retry} skeleton={foldersSkeleton("music")}
    empty={lists && !lists.length ? <EmptyState icon="playlist" title="还没有歌单" description="点右上角「新建歌单」，或在专辑、搜索结果和文件列表里选择「添加到歌单」。" /> : null}>
    {!reported && <p className="library-summary">{lists?.length ?? 0} 个歌单</p>}
    <div className="media-folders is-music">
      {(lists ?? []).map(item => <div key={item.id} className="media-folder-card">
        <button type="button" className="media-folder" data-place={`playlist:${item.id}`} onClick={event => onOpen(`playlist:${item.id}`, event.currentTarget, item.samples)} title={item.name}>
          <PlaylistCover playlist={item} />
          <strong>{item.shared && <Icon name="globe" size={14} className="playlist-shared-mark" />}{item.name}</strong>
          <span>{[`${item.count} 首`, item.duration ? totalTime(item.duration) : null, item.shared ? "已分享" : null].filter(Boolean).join(" · ")}</span>
        </button>
        {item.count > 0 && <CoverPlay label={item.name} load={() => playlistTracks(item.id)} />}
      </div>)}
    </div>
  </LibraryState>;
}

function PlaylistPage({ id, onBack, onOpenLocation, workspace = false }: { id: number; onBack: () => void; onOpenLocation: (prefix: string) => void; workspace?: boolean }) {
  const [info, setInfo] = useState<api.PlaylistInfo | null>(null);
  const [tracks, setTracks] = useState<api.LibraryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [sharing, setSharing] = useState(false);
  const adding = useAddToPlaylist();
  const { opening } = useContext(LibraryContext);
  const covers = tracks.length ? tracks : opening?.current?.place === `playlist:${id}` ? opening.current.samples : [];
  useEffect(() => {
    const updated = (event: Event) => {
      const file = (event as CustomEvent<api.FileItem>).detail;
      setTracks(current => current.map(track => track.key === file.key ? { ...track, ...file } : track));
    };
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, updated);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError("");
    void (async () => {
      try {
        let cursor: string | null = "", items: api.LibraryItem[] = [], playlist: api.PlaylistInfo | null = null;
        do {
          const page = await api.playlistItems(id, cursor ?? "", 500, controller.signal);
          playlist = page.playlist; items = items.concat(page.objects); cursor = page.next_cursor;
        } while (cursor && !controller.signal.aborted);
        setInfo(playlist); setTracks(items);
      } catch (reason) {
        if (!controller.signal.aborted) setError(api.errorMessage(reason, "歌单读取失败，请稍后重试"));
      } finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => controller.abort();
  }, [id, attempt]);
  useLibraryBackfill(tracks, !loading, setTracks);
  useTagFill(tracks, setTracks);
  const open = usePreviewOpener(tracks, info?.name);
  const selection = useTrackSelection(tracks);
  const membership = usePlaylistMembership(tracks.map(track => track.key));
  useDocumentTitle(`${info?.name ?? "歌单"} · 音乐 · ${BRAND}`);
  const total = tracks.reduce((sum, track) => sum + (track.media?.duration ?? 0), 0);
  useReport(loading ? null : [`${tracks.length} 首`, total ? totalTime(total) : null].filter(Boolean).join(" · "));
  async function change(update: Parameters<typeof api.updatePlaylist>[1], apply: (list: api.LibraryItem[]) => api.LibraryItem[], message?: string) {
    const before = tracks;
    setTracks(apply);
    try { const result = await api.updatePlaylist(id, update); setInfo(result); playlistsChanged(); if (message) toast.success(message); }
    catch (reason) { setTracks(before); toast.error(api.errorMessage(reason, "操作失败，请稍后重试")); }
  }
  const moveTo = (track: api.LibraryItem, target: number) => {
    const without = tracks.filter(item => item.key !== track.key);
    const before = without[target]?.key ?? null;
    void change({ move: { path: track.key, before } }, () => [...without.slice(0, target), track, ...without.slice(target)]);
  };
  const menu = (track: api.LibraryItem, index: number): MenuItem[] => {
    const order: MenuItem[] = [
      ...(index > 0 ? [{ label: "移到最前", icon: "arrowUp" as const, onSelect: () => moveTo(track, 0) },
        { label: "上移", icon: "chevronUp" as const, onSelect: () => moveTo(track, index - 1) }] : []),
      ...(index < tracks.length - 1 ? [{ label: "下移", icon: "chevronDown" as const, onSelect: () => moveTo(track, index + 1) }] : []),
    ];
    const [first, ...rest] = trackMenu(track, adding.open, onOpenLocation);
    return [...order, { ...first, divider: order.length > 0 }, ...rest,
      { label: "从歌单移除", icon: "x", danger: true, divider: true, onSelect: () => void change({ remove: [track.key] }, list => list.filter(item => item.key !== track.key), `已从歌单移除「${trackTitle(track)}」`) }];
  };
  return <div className={`library-view${workspace ? " is-workspace-folder" : ""}`}>
    <CollectionHeader title={info?.name ?? "歌单"} parent="歌单" onBack={onBack} workspace={workspace} kind="歌单" latin="Playlist" view="music"
      summary={!loading ? [`${tracks.length} 首`, total ? totalTime(total) : null].filter(Boolean).join(" · ") : undefined}
      art={covers.find(track => api.fileThumbnail(track))} cover={<PlaylistCover playlist={{ name: info?.name ?? "", samples: covers.slice(0, 4) }} size="lg" />}>
      {tracks.length > 0 && <Button variant="primary" icon="play" onClick={() => open(tracks[0])}>全部播放</Button>}
      {info && <Button variant={tracks.length ? "secondary" : "primary"} icon="plus" onClick={() => setPicking(true)}>添加歌曲</Button>}
      {tracks.length > 1 && <Button variant="ghost" icon="shuffle" onClick={() => { const list = shuffled(tracks); open(list[0], list); }}>随机播放</Button>}
      {info && <Button variant="ghost" icon={info.share ? "globe" : "link"} onClick={() => setSharing(true)}>{info.share ? "已分享" : "分享"}</Button>}
      {info && <Menu label="歌单的更多操作" size="md" items={[
        { label: "重命名", icon: "edit", onSelect: () => setRenaming(true) },
        { label: "删除歌单", icon: "trash", danger: true, divider: true, onSelect: () => setDeleting(true) },
      ]} />}
    </CollectionHeader>
    <div className="panel library-track-panel">
      <LibraryState loading={loading} error={error} onRetry={() => setAttempt(value => value + 1)} skeleton={<SkeletonTracks rows={8} />}
        empty={!tracks.length ? <EmptyState icon="playlist" title="歌单里还没有歌曲" description="点「添加歌曲」从全部音乐里搜索并勾选，或在专辑、搜索结果与文件列表里选择「添加到歌单」。移入回收站的歌曲暂不显示，还原后回到原位置。" /> : null}>
        <TrackSelectionBar selection={selection} items={tracks} onAdd={adding.open}>
          <Button size="sm" variant="danger" icon="x" onClick={() => {
            const keys = new Set(selection.selected);
            void change({ remove: [...keys] }, list => list.filter(item => !keys.has(item.key)), `已从歌单移除 ${keys.size} 首歌`);
            selection.setSelected(new Set());
          }}>从歌单移除</Button>
        </TrackSelectionBar>
        <MediaItems view="music" items={tracks} open={file => open(file)} menu={menu} selection={selection} membership={membership} playlist={id} />
      </LibraryState>
    </div>
    {adding.dialog}
    {sharing && info && <PlaylistShareDialog playlist={info} onClose={() => setSharing(false)} onChange={share => setInfo(current => current && { ...current, share })} />}
    {picking && info && <SongPickerDialog playlist={info} existing={new Set(tracks.map(track => track.key))} onClose={() => setPicking(false)}
      onAdded={() => setAttempt(value => value + 1)} />}
    {renaming && info && <PlaylistNameDialog title="重命名歌单" confirm="保存" initial={info.name} onClose={() => setRenaming(false)}
      onSubmit={async name => { setInfo(await api.updatePlaylist(id, { name })); playlistsChanged(); setRenaming(false); }} />}
    {deleting && info && <ConfirmDialog title="删除歌单" confirmLabel="删除" onClose={() => setDeleting(false)}
      description={<>删除歌单「{info.name}」？歌单里的歌曲文件不会被删除。</>}
      onConfirm={async () => { await api.deletePlaylist(id); playlistsChanged(); toast.success(`已删除歌单「${info.name}」`); onBack(); }} />}
  </div>;
}

/** 还没有标签记录的歌曲（例如升级前上传、从未播放过）：打开文件夹时在后台补读一部分，读到后原地更新。 */
function useTagFill(items: api.LibraryItem[], setItems: (update: (items: api.LibraryItem[]) => api.LibraryItem[]) => void) {
  const filling = useRef(new Set<string>());
  useEffect(() => {
    const missing = items.filter(item => !item.media && !filling.current.has(item.key)).slice(0, TAG_FILL);
    if (!missing.length) return;
    const controller = new AbortController();
    for (const item of missing) filling.current.add(item.key);
    void (async () => {
      for (let index = 0; index < missing.length && !controller.signal.aborted; index += 2) {
        await Promise.all(missing.slice(index, index + 2).map(item => api.mediaInfo(item.key, controller.signal).then(info => {
          const media = { title: info.title ?? undefined, artist: info.artist ?? undefined, album: info.album ?? undefined, album_artist: info.album_artist ?? undefined,
            track: info.track ?? undefined, year: info.year ?? undefined, duration: info.duration ?? undefined };
          setItems(current => current.map(entry => entry.key === item.key ? { ...entry, media } : entry));
        }, () => undefined)));
      }
    })();
    return () => controller.abort();
    // 只在文件数量变化时检查；补读结果原地更新不会再触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, setItems]);
}
