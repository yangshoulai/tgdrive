/** 文件类型识别、预览与公开分享对话框。 */
import { startTransition, useEffect, useRef, useState, type ReactNode } from "react";
import * as api from "./api";
import { fileFormatOf } from "./preview-formats";
import { Notice, ButtonLink, Badge, Button, CopyField, Field, Icon, KeyValue, Menu, Modal, Switch, formatDateTime, toast, type IconName, type MenuItem } from "./ui";


export type FileKind = "folder" | "image" | "video" | "audio" | "pdf" | "document" | "spreadsheet" | "presentation" | "text" | "code" | "archive" | "other";

export type EntryFilter = "all" | "folder" | "file";
/** 本机缓存筛选：cached 为完整文件已在这台设备（手动或自动缓存），uncached 为没有完整副本（含只缓存了一部分）。 */
export type CacheFilter = "" | "cached" | "uncached";
const CACHE_FILTERS: { value: Exclude<CacheFilter, "">; label: string; title: string }[] = [
  { value: "cached", label: "已缓存", title: "完整文件已缓存到这台设备（手动或自动）" },
  { value: "uncached", label: "未缓存", title: "这台设备上没有完整副本，含只缓存了一部分的文件" },
];
export type FileSort = { key: "name" | "type" | "size" | "modified"; desc: boolean };
const ENTRY_FILTERS: { value: EntryFilter; label: string }[] = [
  { value: "all", label: "全部" }, { value: "folder", label: "文件夹" }, { value: "file", label: "文件" },
];

/** 一行筛选：「全部」与文件类型按钮常驻（类型可多选，取并集）；项目（文件夹／文件）、公开范围与本机缓存收进末尾的「筛选」菜单，
 * 按钮上显示已启用的条件数。选类型或缓存条件即切到「文件」，选「只看文件夹」会清除类型与缓存条件，「全部」清除一切条件。 */
export function FileFilters({ entry, kind, onEntryChange, onKindChange, cache, onCacheChange, scope, onScopeChange, compact = false }: {
  entry: EntryFilter; kind: api.KindFilter; onEntryChange: (value: EntryFilter) => void; onKindChange: (value: api.KindFilter) => void;
  /** 本机缓存可用时传入：菜单里多一组「已缓存／未缓存」。 */
  cache?: CacheFilter; onCacheChange?: (value: CacheFilter) => void;
  /** 我的文件传入：菜单里多一组「全部／仅公开」。 */
  scope?: "all" | "public"; onScopeChange?: (value: "all" | "public") => void;
  /** 文件工作区把类型选项一起收进工具栏菜单。 */
  compact?: boolean;
}) {
  const chosen = api.kindValues(kind);
  const extra = (entry !== "all" ? 1 : 0) + (scope === "public" ? 1 : 0) + (cache ? 1 : 0);
  const everything = !chosen.length && !extra;
  const count = extra + (compact ? chosen.length : 0);
  const reset = () => { onKindChange(""); onEntryChange("all"); onCacheChange?.(""); onScopeChange?.("all"); };
  const toggleKind = (value: api.KindName) => {
    const next = api.toggleKind(kind, value);
    onKindChange(next);
    if (next && entry === "folder") onEntryChange("file");
  };
  const items: MenuItem[] = [
    ...(compact && !everything ? [{ label: "清除筛选", icon: "x" as const, onSelect: reset }] : []),
    ...ENTRY_FILTERS.map((option, index) => ({ heading: index === 0 ? "项目" : undefined, label: option.value === "all" ? "文件夹和文件" : option.value === "folder" ? "只看文件夹" : "只看文件",
      icon: (option.value === "folder" ? "folder" : "file") as IconName, checked: entry === option.value,
      onSelect: () => { onEntryChange(option.value); if (option.value === "folder") { onKindChange(""); onCacheChange?.(""); } } })),
    ...(compact ? api.KIND_FILTERS.map((option, index) => ({ heading: index === 0 ? "文件类型（可多选）" : undefined, divider: index === 0,
      label: option.label, icon: "file" as const, checked: chosen.includes(option.value), checkable: true, onSelect: () => toggleKind(option.value) })) : []),
    ...(onScopeChange ? [{ heading: "公开", label: "全部文件", icon: "file" as IconName, checked: scope !== "public", divider: true, onSelect: () => onScopeChange("all") },
      { label: "只看已公开", icon: "globe" as IconName, checked: scope === "public", onSelect: () => onScopeChange("public") }] : []),
    ...(onCacheChange ? [{ heading: "本机缓存", label: "不限", icon: "hardDrive" as IconName, checked: !cache, divider: true, onSelect: () => onCacheChange("") },
      ...CACHE_FILTERS.map(option => ({ label: option.label, description: option.title, icon: (option.value === "cached" ? "check" : "hardDrive") as IconName, checked: cache === option.value,
        onSelect: () => { onCacheChange(option.value); if (entry === "folder") onEntryChange("file"); } }))] : []),
    ...(!compact && extra ? [{ label: "清除这些条件", icon: "x" as IconName, divider: true, onSelect: () => { onEntryChange("all"); onCacheChange?.(""); onScopeChange?.("all"); } }] : []),
  ];
  return <div className="file-filters">
    {!compact && <div className="filter-chips" role="group" aria-label="文件类型（可多选）">
      <button type="button" aria-pressed={everything} className={`filter-chip${everything ? " is-active" : ""}`} onClick={reset}>全部</button>
      {api.KIND_FILTERS.map(option => {
        const active = chosen.includes(option.value);
        return <button key={option.value} type="button" aria-pressed={active} className={`filter-chip is-multi${active ? " is-active" : ""}`}
          onClick={() => toggleKind(option.value)}>
          {active && <Icon name="check" size={12} />}{option.label}</button>;
      })}
    </div>}
    <Menu items={compact ? items.map(item => ({ ...item, restoreFocusOnSelect: true })) : items}
      label={count ? `更多筛选（已启用 ${count} 项）` : "更多筛选"} align={compact ? "end" : "start"} className={`filter-chip filter-more${count ? " is-active" : ""}`}>
      <Icon name="filter" size={14} /><span>筛选</span>{count > 0 && <span className="filter-more-count">{count}</span>}
      {compact && <Icon name="chevronDown" size={12} />}
    </Menu>
  </div>;
}

export function SortHeader({ label, column, sort, onSort, className }: {
  label: string; column: FileSort["key"]; sort: FileSort; onSort: (sort: FileSort) => void; className: string;
}) {
  const active = sort.key === column;
  return <span role="columnheader" className={className} aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}>
    <button type="button" className={`sort-button${active ? " is-active" : ""}`} onClick={() => onSort({ key: column, desc: active ? !sort.desc : column === "size" || column === "modified" })}>
      {label}<Icon name="chevronDown" size={13} className={active && !sort.desc ? "is-flipped" : ""} />
    </button>
  </span>;
}

/** 列表在窄屏显示，网格始终显示；与表头共用同一个排序状态。 */
export function FileSortSelect({ sort, onSort, grid }: { sort: FileSort; onSort: (sort: FileSort) => void; grid: boolean }) {
  return <label className={`mobile-file-sort${grid ? " is-grid-sort" : ""}`}><span className="sr-only">排序</span><select aria-label="排序" value={`${sort.key}:${sort.desc ? "desc" : "asc"}`} onChange={event => {
    const [key, direction] = event.target.value.split(":"); onSort({ key: key as FileSort["key"], desc: direction === "desc" });
  }}><option value="name:asc">名称升序</option><option value="name:desc">名称降序</option><option value="type:asc">类型升序</option><option value="type:desc">类型降序</option><option value="size:desc">容量从大到小</option><option value="size:asc">容量从小到大</option><option value="modified:desc">最近修改优先</option><option value="modified:asc">最早修改优先</option></select><Icon name="chevronDown" size={14} /></label>;
}

export function matchesKindFilter(file: { content_type?: string | null; key: string }, filter: api.KindFilter): boolean {
  if (!filter) return true;
  const kind = getFileKind(file.content_type, file.key);
  return api.kindValues(filter).some(value => value === "document" ? ["pdf", "document", "spreadsheet", "presentation"].includes(kind)
    : value === "text" ? kind === "text" || kind === "code" : kind === value);
}

const GENERIC_TYPES = ["application/octet-stream", "binary/", "application/force-download", "application/x-download", "application/download",
  "application/unknown", "application/x-unknown", "application/binary", "unknown/"];

/** 内容是文本的 application 类型（字幕、脚本、配置），与 filekinds.py 的 TEXT_TYPES 一致。 */
const TEXT_TYPES = ["application/x-subrip", "application/xml", "application/yaml", "application/x-yaml", "application/toml", "application/sql",
  "application/x-sql", "application/javascript", "application/x-javascript", "application/x-sh"];

export function getFileKind(type: string | null | undefined, name: string): FileKind {
  const lower = name.toLowerCase();
  const mime = (type || "").split(";", 1)[0].trim().toLowerCase();
  if (lower.endsWith("/")) return "folder";
  // 类型以内容为准（服务器写入时按内容判断）：只有 MIME 缺失或是通用二进制时才看扩展名，与 filekinds.py 一致。
  // 与 filekinds.py 的 GENERIC_TYPES 一致：通用二进制与下载站的「强制下载」类类型都按扩展名判断。
  const generic = !mime || GENERIC_TYPES.some(prefix => mime.startsWith(prefix));
  const textual = mime.startsWith("text/") || mime.startsWith("application/json") || /^application\/[\w.-]+\+json/.test(mime);
  const named = (pattern: RegExp) => generic && pattern.test(lower);
  if (mime.startsWith("image/") || named(/\.(png|jpe?g|gif|webp|avif|bmp|svg|ico|heic)$/)) return "image";
  if (mime === "video/mp2t" || named(/\.(mts|m2ts)$/)) return "other";
  // 明确的音频扩展名优先于 video/* MIME：同一种容器看不出音频与视频，来源也常把 FLAC、MP3 标成 video/*。
  const audioName = /\.(mp3|wav|ogg|oga|opus|flac|m4a|aac)$/.test(lower) && (generic || mime.startsWith("video/") || mime.startsWith("audio/"));
  if (!audioName && (mime.startsWith("video/") || named(/\.(mp4|webm|mov|mkv|avi|m4v|ogv)$/))) return "video";
  if (audioName || mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf" || named(/\.pdf$/)) return "pdf";
  // EPUB 电子书归文档（内容是 ZIP，必须排在压缩包之前）。
  if (named(/\.(docx?|dotx?|odt|rtf|pages|wps|epub)$/) || /wordprocessingml|msword|opendocument\.text/.test(mime) || mime.startsWith("application/epub")) return "document";
  if (named(/\.(xlsx?|xlsm|xltx?|ods|numbers|et)$/) || /spreadsheetml|ms-excel|opendocument\.spreadsheet/.test(mime)) return "spreadsheet";
  if (named(/\.(pptx?|potx?|odp|key|dps)$/) || /presentationml|ms-powerpoint|opendocument\.presentation/.test(mime)) return "presentation";
  if ((generic || textual) && (/\.(js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cc|cpp|cxx|h|hpp|cs|sh|bash|zsh|ps1|bat|html?|css|scss|sass|less|vue|svelte|sql|rb|php|swift|kt|kts|scala|dart|gradle|lua|diff|patch)$/.test(lower) || /(^|\/)(dockerfile|makefile)$/.test(lower))) return "code";
  if (textual || TEXT_TYPES.some(prefix => mime.startsWith(prefix)) || named(/\.(md|markdown|mdx|rst|txt|json|jsonc|jsonl|ndjson|geojson|ipynb|csv|tsv|log|xml|ya?ml|toml|ini|conf|cfg|properties|env|gitignore|editorconfig|lrc|srt|vtt)$/) || generic && /(^|\/)\.env(\.[\w.-]+)?$/.test(lower)) return "text";
  if (named(/\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|dmg|iso)$/) || /zip|compressed|x-tar|vnd\.rar|x-rar/.test(mime)) return "archive";
  return "other";
}

const KIND_LABEL: Record<FileKind, string> = { folder: "文件夹", image: "图片", video: "视频", audio: "音频", pdf: "PDF 文档", document: "文档", spreadsheet: "表格", presentation: "演示文稿", text: "文本", code: "源代码", archive: "压缩包", other: "文件" };

export function kindLabel(kind: FileKind) { return KIND_LABEL[kind]; }

/* 文件类型图标：文件是一张细描边、折角的纸，类型用纸面的形状记号或格式标签区分；
 * 文件夹是双色扁平文件夹。纸的描边不随尺寸变粗（non-scaling-stroke），记号随尺寸等比放大。 */
const PAPER = "M6.5 2.5h7l5 5v13a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1Z";
const FOLD = "M13.5 2.5v4a1 1 0 0 0 1 1h4";
function formatLabel(text: string) {
  return <><rect className="glyph-fill" x="3.5" y="12.25" width="12" height="6" rx="1.25" /><text className="glyph-label" x="9.5" y="16.6" textAnchor="middle">{text}</text></>;
}
const KIND_MARK: Record<Exclude<FileKind, "folder">, ReactNode> = {
  text: <path className="glyph-stroke" d="M8.75 12h6.5M8.75 14.75h6.5M8.75 17.5h4" />,
  code: <path className="glyph-stroke" d="M10.25 12.25 8.5 14.5l1.75 2.25m3.5-4.5 1.75 2.25-1.75 2.25" />,
  image: <><circle className="glyph-fill" cx="14.6" cy="11.6" r="1.25" /><path className="glyph-fill" d="M7.9 18.4 10.6 14.3a.5.5 0 0 1 .83 0l1.7 2.45 1.05-1.2a.5.5 0 0 1 .78.04l1.67 2.4a.25.25 0 0 1-.2.4H8.1a.25.25 0 0 1-.2-.38Z" /></>,
  video: <path className="glyph-fill" d="M10.25 11.6a.6.6 0 0 1 .9-.52l4.6 2.9a.6.6 0 0 1 0 1.02l-4.6 2.9a.6.6 0 0 1-.9-.51Z" />,
  audio: <><path className="glyph-stroke" d="M10.75 17.25V12l4.25-.9v5.25" /><circle className="glyph-fill" cx="9.6" cy="17.3" r="1.3" /><circle className="glyph-fill" cx="13.85" cy="16.4" r="1.3" /></>,
  pdf: formatLabel("PDF"),
  document: formatLabel("DOC"),
  spreadsheet: formatLabel("XLS"),
  presentation: formatLabel("PPT"),
  archive: <><path className="glyph-stroke" d="M11.5 2.75v1.25m0 1.75V7m0 1.75V10" /><rect className="glyph-fill" x="10" y="11.25" width="3" height="4.25" rx=".75" /></>,
  other: null,
};

/** 桌面端用自己的线稿图标，由桌面入口启动时设置一次（同 setRootLabel），共用组件不判断是否桌面端。 */
let customGlyph: ((kind: FileKind, size: number) => ReactNode) | undefined;
export function setFileGlyph(render: typeof customGlyph) { customGlyph = render; }

export function FileGlyph({ kind, size = 24 }: { kind: FileKind; size?: number }) {
  if (customGlyph) return customGlyph(kind, size);
  return (
    <svg className={`file-glyph glyph-${kind}`} viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      {kind === "folder" ? <>
        <path className="folder-back" d="M2.5 6.25c0-.97.78-1.75 1.75-1.75h4.3c.47 0 .92.19 1.25.52L11.3 6.5h8.45c.97 0 1.75.78 1.75 1.75V10h-19Z" />
        <path className="folder-front" d="M2.5 9.25c0-.69.56-1.25 1.25-1.25h16.5c.69 0 1.25.56 1.25 1.25v9c0 .97-.78 1.75-1.75 1.75H4.25c-.97 0-1.75-.78-1.75-1.75Z" />
      </> : <>
        <path className="glyph-paper" d={PAPER} vectorEffect="non-scaling-stroke" />
        <path className="glyph-fold" d={FOLD} vectorEffect="non-scaling-stroke" />
        {KIND_MARK[kind]}
      </>}
    </svg>
  );
}

const TILE_SIZE = { md: 24, lg: 32, xl: 56 } as const;

export function FileTile({ kind, size = "md" }: { kind: FileKind; size?: "md" | "lg" | "xl" }) {
  return <span className={`file-tile tile-${kind} tile-${size}`} aria-hidden="true"><FileGlyph kind={kind} size={TILE_SIZE[size]} /></span>;
}

/** 有缩略图时显示缩略图，否则（或加载失败时）显示文件类型图标。 */
/** 缩略图读取失败（多为服务器繁忙的 503）后隔一会儿重新加载同一地址；几次后仍失败才换成类型图标。
 *  地址不变，浏览器缓存与服务端的长期缓存判断都不受影响。 */
const THUMBNAIL_RETRIES = [3000, 10000, 30000];
function useImageRetry(src?: string) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const timer = useRef(0);
  useEffect(() => { setAttempt(0); setFailed(false); return () => window.clearTimeout(timer.current); }, [src]);
  const onError = () => {
    if (attempt >= THUMBNAIL_RETRIES.length) { setFailed(true); return; }
    setFailed(true);
    timer.current = window.setTimeout(() => { setAttempt(value => value + 1); setFailed(false); }, THUMBNAIL_RETRIES[attempt]);
  };
  // failed 在等待重试期间也为真；gaveUp 才是重试用尽，之前仍按「加载中」显示骨架。
  return { failed, gaveUp: failed && attempt >= THUMBNAIL_RETRIES.length, onError, key: `${src}#${attempt}` };
}

export function FileVisual({ kind, src, size = "md" }: { kind: FileKind; src?: string; size?: "md" | "lg" | "xl" }) {
  const retry = useImageRetry(src);
  // 记下已加载的地址而不是布尔值：换地址时自动回到加载中，不需要在 effect 里重置（缓存图片的 load 可能早于 effect）。
  const [loadedKey, setLoadedKey] = useState("");
  const loaded = loadedKey === retry.key;
  if (!src || retry.gaveUp) return <FileTile kind={kind} size={size} />;
  // 加载中（含等待重试）显示骨架闪光，图片到达后淡入。
  return <span className={`file-tile file-visual tile-${size}${loaded ? "" : " is-loading"}`} aria-hidden="true">
    {!retry.failed && <img key={retry.key} src={src} alt="" loading="lazy" decoding="async" onLoad={() => setLoadedKey(retry.key)} onError={retry.onError} />}
  </span>;
}

/** 网格视图文件夹卡片左侧的封面：用文件夹里已有的列表小图拼成 1／2／4 格，没有时显示文件夹图标。
 *  角上保留一个小文件夹标记，有封面时也能一眼认出是文件夹。 */
export function FolderCover({ previews = [] }: { previews?: { key: string; url: string }[] }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = previews.filter(item => !failed.has(item.key));
  const shown = usable.slice(0, usable.length >= 4 ? 4 : usable.length >= 2 ? 2 : 1);
  if (!shown.length) return <FileTile kind="folder" size="lg" />;
  return <span className={`folder-cover is-${shown.length}`} aria-hidden="true">
    {shown.map(item => <img key={item.key} src={item.url} alt="" loading="lazy" decoding="async"
      onError={() => setFailed(current => new Set(current).add(item.key))} />)}
    <span className="folder-cover-mark"><FileGlyph kind="folder" size={14} /></span>
  </span>;
}

/** 网格卡片的占位小图：只有本页已经加载过的列表小图才用来占位（从列表切到网格时，来自内存缓存、不产生请求）。
 *  没加载过就不占位——否则每张卡片要多读一次存储，与网格图挤在同一条缩略图读取通道里，封面整体变慢。 */
// 浏览器默认只保留 250 条资源计时记录；上千张缩略图的目录需要更大的缓冲，判断才不会在前几百张之后失效。
if (typeof performance !== "undefined") performance.setResourceTimingBufferSize?.(5000);
export function loadedPlaceholder(url?: string) {
  if (!url || typeof performance === "undefined") return undefined;
  const absolute = new URL(url, location.href).href;
  return performance.getEntriesByName(absolute, "resource").length ? url : undefined;
}

type FileThumbnailProps = { kind: FileKind; url?: string; placeholder?: string; fallbackIcon?: ReactNode; cache?: {
  lookup: (url: string) => string | undefined;
  remember?: (url: string, image: HTMLImageElement) => void;
  watch: (node: Element, url: string, loaded: (src: string) => void, failed: () => void) => () => void;
  forget: (url: string) => void;
} };

/** placeholder：大图加载完成前先显示的小图（用 loadedPlaceholder 判断是否已在本页加载过）。 */
export function FileThumbnail({ kind, url, placeholder, fallbackIcon, cache }: FileThumbnailProps) {
  // 按资源地址重建状态，避免缓存图片的 load 事件被挂载后的 effect 重置。
  return <ThumbnailImage key={url} kind={kind} url={url} placeholder={placeholder === url ? undefined : placeholder} fallbackIcon={fallbackIcon} cache={cache} />;
}

/** 网格里的文件夹封面：用文件夹里已有的缩略图铺满封面区，按张数拼成 1／2／4 格（不留空格子）；
 * 加载失败的图片去掉后重新排版，一张也没有时显示文件夹图标。左下角的小标记表明这是文件夹。 */
export function FolderThumbnail({ previews = [] }: { previews?: { key: string; content_type: string | null; url: string }[] }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = previews.filter(item => !failed.has(item.key));
  const shown = usable.slice(0, usable.length >= 4 ? 4 : usable.length >= 2 ? 2 : 1);
  if (!shown.length) return <FileThumbnail kind="folder" />;
  return <div className={`folder-thumbnail is-${shown.length}`} role="img" aria-label="文件夹内容预览">
    {shown.map(item => <span key={item.key} className="folder-thumbnail-cell" aria-hidden="true">
      <img src={item.url} alt="" loading="lazy" decoding="async" onError={() => setFailed(current => new Set(current).add(item.key))} />
    </span>)}
    <span className="folder-preview-badge" aria-hidden="true"><FileGlyph kind="folder" size={16} /></span>
  </div>;
}

/** 本页读取过的封面：保留图片对象（浏览器不丢已解码的图），再次挂载（返回目录、滚回来）时直接显示，不再闪骨架、淡入。 */
// 大图按解码像素另设上限，避免滚动长目录时一直持有数百张高清封面。
const SEEN_THUMBNAILS = 800, SEEN_PIXELS = 32_000_000;
const seenThumbnails = new Map<string, { image: HTMLImageElement; pixels: number }>();
let seenPixels = 0;
export function releaseThumbnailMemory() {
  seenThumbnails.clear();
  seenPixels = 0;
}
function rememberThumbnail(url: string, image: HTMLImageElement) {
  const pixels = image.naturalWidth * image.naturalHeight;
  seenPixels += pixels - (seenThumbnails.get(url)?.pixels ?? 0);
  seenThumbnails.delete(url); seenThumbnails.set(url, { image, pixels });
  while (seenThumbnails.size > SEEN_THUMBNAILS || seenPixels > SEEN_PIXELS) {
    const [oldest, item] = seenThumbnails.entries().next().value!;
    seenPixels -= item.pixels;
    seenThumbnails.delete(oldest);
  }
}

function ThumbnailImage({ kind, url, placeholder, fallbackIcon, cache }: FileThumbnailProps) {
  const node = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState(() => cache && url ? cache.lookup(url) : url);
  const seen = Boolean(url && (cache ? src : seenThumbnails.has(url)));
  const [state, setState] = useState<"loading" | "ready" | "failed">(seen ? "ready" : "loading");
  const [fallback, setFallback] = useState<"loading" | "ready" | "failed">("loading");
  const retry = useImageRetry(url);
  useEffect(() => {
    if (!node.current || !cache || !url || src || retry.failed) return;
    return cache.watch(node.current, url, value => startTransition(() => setSrc(value)), retry.onError);
  }, [cache, url, src, retry.failed, retry.key]);
  const failed = state === "failed" || retry.gaveUp;
  const covered = state === "ready" || (placeholder && fallback === "ready");
  const showPlaceholder = url && placeholder && state !== "ready" && fallback !== "failed";
  // 封面到达前（含等待重试）铺满骨架闪光；没有封面或重试用尽才显示文件类型图标。
  return <div ref={node} className={`file-thumbnail thumbnail-${failed ? "failed" : state}`}>
    {(!url || (failed && !(cache && showPlaceholder))) && (fallbackIcon ?? <FileTile kind={kind} size="xl" />)}
    {url && !failed && !covered && <span className="skeleton thumbnail-skeleton" aria-hidden="true" />}
    {showPlaceholder && <img className="thumbnail-placeholder" src={placeholder} alt="" loading={cache ? "eager" : "lazy"} onLoad={() => setFallback("ready")} onError={() => setFallback("failed")} />}
    {url && src && !retry.failed && state !== "failed" && <img key={retry.key} src={src} alt="" loading={seen ? undefined : "lazy"} decoding="async"
      onLoad={event => {
        const image = event.currentTarget;
        if (!cache) { rememberThumbnail(url, image); setState("ready"); return; }
        if (state === "ready") { cache.remember?.(url, image); return; }
        // load 只保证字节到达。保留原有占位，直到当前图片可以直接绘制。
        void image.decode().then(() => {
          if (node.current?.contains(image)) { setState("ready"); cache.remember?.(url, image); }
        }, () => {
          if (!node.current?.contains(image)) return;
          if (image.naturalWidth) setState("ready");
          else { cache.forget(url); setSrc(undefined); retry.onError(); }
        });
      }}
      onError={() => { if (cache) { cache.forget(url); setSrc(undefined); setState("loading"); } retry.onError(); }} />}
    {url && covered && (kind === "video" || kind === "audio") && <span className="thumbnail-badge" aria-hidden="true"><Icon name={kind === "video" ? "play" : "audio"} size={12} /></span>}
  </div>;
}

export function baseName(key: string) {
  return key.replace(/\/$/, "").split("/").at(-1) || key;
}
export function parentPath(key: string) {
  const parts = key.replace(/\/$/, "").split("/");
  parts.pop();
  return parts.length ? `${parts.join("/")}/` : "";
}

const PREVIEWABLE: FileKind[] = ["image", "video", "audio", "pdf", "text", "code"];
/** 浏览器原生 <video>/<audio> 都无法播放的格式：直接提示下载，不让播放器反复重连。 */
const UNPLAYABLE = /\.(ts|m2ts|mts|avi|wmv|asf|flv|f4v|rm|rmvb|vob|mpg|mpeg|wma|ape|amr|ra)$/i;
const UNPLAYABLE_TYPES = /^(video\/(mp2t|x-msvideo|avi|x-ms-wmv|x-ms-asf|x-flv|mpeg)|audio\/(x-ms-wma|ape|x-ape|amr))$/i;
export function isPlayable(name: string, type?: string | null) {
  return !UNPLAYABLE.test(name) && !UNPLAYABLE_TYPES.test((type || "").split(";")[0].trim());
}
/** 能在线查看：常见类型，以及有专门查看器的字体与电子书（压缩包浏览只给本人的文件，由预览窗口单独判断）。 */
export function canPreview(kind: FileKind, name?: string, type?: string | null) {
  if (PREVIEWABLE.includes(kind)) return true;
  const format = name === undefined ? null : fileFormatOf(kind, name, type);
  return format === "font" || format === "epub";
}

/** 公开分享：开关即时生效，开启后可设置有效期与访问密码，并查看下载次数。 */
export function shareHasExpired(file: Pick<api.FileItem, "public_expires_at">) {
  return file.public_expires_at != null && file.public_expires_at <= Date.now() / 1000;
}
/** 分享页能否打开：已公开、未过期，且不是只提供直链的文件夹（那种文件夹的分享页不列出内容）。 */
export function sharePageAvailable(file: Pick<api.FileItem, "key" | "public_token" | "public_expires_at" | "public_browse">) {
  return Boolean(file.public_token) && !shareHasExpired(file) && !(file.key.endsWith("/") && file.public_browse === false);
}

export function ShareDialog({ file, publicBase, onClose, onChange, update }: {
  file: api.FileItem; publicBase?: string | null; onClose: () => void; onChange: (file: api.FileItem) => void;
  update: (isPublic: boolean, options?: api.ShareOptions) => Promise<api.FileItem>;
}) {
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [editingPassword, setEditingPassword] = useState(false);
  const [error, setError] = useState("");
  const isPublic = Boolean(file.public_token);
  const folder = file.key.endsWith("/");
  const name = baseName(file.key);
  const links = file.public_token ? api.publicLinks(file.public_token, name, publicBase) : null;
  const publicFileHint = links ? `${links.direct.replace(/\/[^/]*$/, "")}/<文件路径>` : "";
  async function apply(next: boolean, options?: api.ShareOptions, message?: string) {
    if (busy) return false;
    setBusy(true); setError("");
    try {
      const updated = await update(next, options);
      onChange(updated);
      toast.success(message ?? (next ? "已开启公开访问" : "已关闭公开访问，原链接立即失效"));
      return true;
    } catch (reason) { setError(api.errorMessage(reason, "更新分享设置失败，请稍后重试")); return false; }
    finally { setBusy(false); }
  }
  const expiresAt = file.public_expires_at;
  const expired = shareHasExpired(file);
  // 只提供直链的文件夹：访客不能打开分享页浏览，只能用 /p/<令牌>/<相对路径> 读取已知的文件。
  const directOnly = folder && file.public_browse === false;
  const expiry = expiresAt ? "custom" : "never";
  const expirySummary = expiresAt ? (expired ? "链接已过期" : `有效至 ${formatDateTime(expiresAt)}`) : "永久有效";
  const setExpiry = (days: number | null) => void apply(true, { expires_at: days === null ? null : Date.now() / 1000 + days * 86400 },
    days === null ? "链接已设为永久有效" : `链接将在 ${days} 天后失效`);
  async function savePassword() {
    if (password.length < 4) { setError("访问密码至少 4 个字符"); return; }
    if (await apply(true, { password }, editingPassword ? "已修改访问密码，访客需要重新验证" : "已设置访问密码")) { setPassword(""); setEditingPassword(false); }
  }
  return (
    <Modal className="share-dialog" title={folder ? "分享文件夹" : "分享文件"} description={name} icon="link" onClose={onClose} dismissible={!busy}
      footer={<>{links && !expired && !directOnly && <ButtonLink variant="ghost" size="md" icon="external" href={links.page} target="_blank" rel="noreferrer">打开分享页</ButtonLink>}<Button variant={links && !expired && !directOnly ? "secondary" : "primary"} disabled={busy} onClick={onClose}>完成</Button></>}>
      <div className={`share-status${isPublic ? " is-public" : ""}${expired ? " is-expired" : ""}`}>
        <Switch checked={isPublic} disabled={busy} onChange={value => void apply(value)}
          label={!isPublic ? "仅自己可见" : expired ? "公开分享已开启" : file.public_has_password ? "持链接和密码可访问" : "持链接可访问"}
          description={isPublic ? directOnly ? `${expirySummary} · 仅直链` : expirySummary : folder ? "开启后，持链接的人可访问此文件夹及子文件夹中的现有和新增文件。" : "开启公开访问后生成分享链接，可随时关闭。"} />
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      <p className="share-save-status" role="status">{busy ? "正在保存设置…" : ""}</p>
      {links && <>
        {!expired && !directOnly && <Field label="分享链接" hint={folder ? "此文件夹以后新增的文件也会出现在分享页。" : undefined}>
          <CopyField value={links.page} label="分享页链接" copyMessage="已复制分享链接" primary />
        </Field>}
        {!expired && directOnly && <Notice icon="link">访客无法浏览这个文件夹，只能通过直链访问其中的文件，格式为 <code>{publicFileHint}</code>。</Notice>}
        <details className="settings-disclosure" open={expired || undefined}>
          <summary><span>访问设置</span><Icon name="chevronDown" size={16} /></summary>
          <div className="disclosure-body form">
            <Field label="有效期" hint={expiresAt ? "重新选择有效期后，原链接继续使用。" : "链接一直有效，直到你关闭分享。"}>
              <select className="input" value={expiry} disabled={busy} onChange={event => setExpiry(event.target.value === "never" ? null : Number(event.target.value))}>
                {expiresAt && <option value="custom" disabled>{expirySummary}</option>}
                <option value="never">永久有效</option><option value="1">从现在起 1 天</option><option value="7">从现在起 7 天</option><option value="30">从现在起 30 天</option>
              </select>
            </Field>
            {folder && <Field label="访问方式" hint={directOnly ? "访客只能打开已知文件的直链，不能列出文件或整体保存。" : "访客可以打开分享页，浏览、下载和保存其中的文件。"}>
              <select className="input" value={directOnly ? "direct" : "browse"} disabled={busy}
                onChange={event => void apply(true, { browse: event.target.value === "browse" }, event.target.value === "browse" ? "访客现在可以浏览这个文件夹" : "已改为仅直链，访客不能再浏览文件夹")}>
                <option value="browse">可浏览文件夹</option><option value="direct">仅直链（不列出文件）</option>
              </select>
            </Field>}
            <Field label="访问密码" htmlFor="share-password" hint="至少 4 个字符。修改密码后，访问者需重新验证。">
              {file.public_has_password && !editingPassword ? <div className="share-password-set">
                <Badge tone="accent" icon="lock">已设置</Badge>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditingPassword(true)}>修改</Button>
                <Button size="sm" variant="ghost-danger" disabled={busy} onClick={() => void apply(true, { password: null }, "已取消访问密码")}>取消密码</Button>
              </div> : <form className="share-password-form" noValidate onSubmit={event => { event.preventDefault(); void savePassword(); }}>
                <input id="share-password" className="input" type="text" autoComplete="off" placeholder="不设置则无需密码" value={password} disabled={busy} onChange={event => { setPassword(event.target.value); setError(""); }} />
                <Button size="sm" type="submit" disabled={busy || !password}>{editingPassword ? "保存密码" : "设置密码"}</Button>
                {editingPassword && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditingPassword(false); setPassword(""); }}>取消</Button>}
              </form>}
            </Field>
          </div>
        </details>
        <details className="settings-disclosure">
          <summary><span>{folder || expired ? "分享详情" : "直链与分享详情"}</span><Icon name="chevronDown" size={16} /></summary>
          <div className="disclosure-body form">
            {!folder && !expired && <Field label="文件直链" hint={file.public_has_password ? "需要先在分享页输入密码，直链才能使用。" : "适合嵌入网页或用于下载工具。"}><CopyField value={links.direct} label="文件直链" copyMessage="已复制直链" /></Field>}
            <KeyValue items={[["开启时间", formatDateTime(file.public_at)], ["下载次数", `${file.public_downloads ?? 0} 次`], [folder ? "移动或重命名" : "覆盖、移动或重命名", "链接与设置保持不变"]]} />
          </div>
        </details>
      </>}
    </Modal>
  );
}
