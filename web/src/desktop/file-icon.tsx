/**
 * 文件类型图标（desktop/DESIGN.md「文件图标」）：实心彩色图形，不加底框。文件夹是浅强调色的双层文件夹，
 * 文件是按类型着色的纸张（折角半透明白），中间的白色标记区分类型；颜色令牌是 00-tokens.css 的 --kind-*。
 * 有封面（图片、视频、音乐）时显示封面，封面读取失败时退回类型图标。网格图标的外框跟随封面尺寸，列表与信息面板按各自规格显示。
 * 虚拟列表复用 cover-cache 的小图，文件夹拼图同样只读取视口附近的封面。
 */
import { memo, startTransition, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fileThumbnail, type FileItem } from "../api";
import type { FileKind } from "../files";
import { compactCover, recentCover, rememberPreview, watchCover } from "./cover-cache";

/** 纸张上的白色标记（24×24 坐标，纸张正文区约为 x 7–17、y 10.5–19）。标记统一用圆角、相近的面积，小尺寸下也清楚。 */
const MARKS: Partial<Record<FileKind, ReactNode>> = {
  image: <><circle cx="9.4" cy="11.9" r="1.55" /><path d="M6.6 18.6 10 14.7c.3-.3.7-.3 1 0l1.5 1.6 1.9-2.4c.3-.4.9-.4 1.2 0l2.4 3.4c.3.5 0 1.1-.6 1.1H7.2c-.5 0-.8-.5-.6-.8z" /></>,
  video: <path d="M10.1 11.4c0-.7.7-1.1 1.3-.7l4.7 3c.5.3.5 1.1 0 1.4l-4.7 3c-.6.4-1.3 0-1.3-.7z" />,
  audio: <path d="M15.6 10.7v6a1.75 1.75 0 1 1-1.2-1.65v-2.5l-3.7.85v3.9a1.75 1.75 0 1 1-1.2-1.65v-4.85c0-.4.3-.8.7-.9l4.6-1.05c.4-.1.8.2.8.6z" />,
  pdf: <text x="12" y="17.6" textAnchor="middle" fontSize="5.6" fontWeight="800" letterSpacing="-.1" className="dk-paper-label">PDF</text>,
  document: <><rect x="7.6" y="10.9" width="8.8" height="1.5" rx=".75" /><rect x="7.6" y="13.9" width="8.8" height="1.5" rx=".75" /><rect x="7.6" y="16.9" width="5.6" height="1.5" rx=".75" /></>,
  spreadsheet: <path fillRule="evenodd" d="M8.3 10.6h7.4c.6 0 1 .4 1 1v6.4c0 .6-.4 1-1 1H8.3c-.6 0-1-.4-1-1v-6.4c0-.6.4-1 1-1zm.3 1.3v1.8h2.6v-1.8zm3.9 0v1.8h2.9v-1.8zm-3.9 3.1v2.7h2.6v-2.7zm3.9 0v2.7h2.9v-2.7z" />,
  presentation: <><path d="M11.4 11a4.2 4.2 0 1 0 4.5 4.5h-4c-.3 0-.5-.2-.5-.5z" /><path d="M12.6 10.1v3.7c0 .2.1.3.3.3h3.7a4.1 4.1 0 0 0-4-4z" /></>,
  text: <><rect x="7.6" y="11" width="8.8" height="1.3" rx=".65" /><rect x="7.6" y="13.75" width="7" height="1.3" rx=".65" /><rect x="7.6" y="16.5" width="8" height="1.3" rx=".65" /></>,
  code: <path d="M10.4 11.6c.3.3.3.8 0 1.1l-1.8 1.8 1.8 1.8c.3.3.3.8 0 1.1s-.8.3-1.1 0L7 15.1c-.3-.3-.3-.8 0-1.1l2.3-2.4c.3-.3.8-.3 1.1 0zm3.2 0c.3-.3.8-.3 1.1 0L17 14c.3.3.3.8 0 1.1l-2.3 2.3c-.3.3-.8.3-1.1 0s-.3-.8 0-1.1l1.8-1.8-1.8-1.8c-.3-.3-.3-.8 0-1.1z" />,
  archive: <path fillRule="evenodd" d="M11 2.25h2v1.5h-2zm0 3h2v1.5h-2zm0 3h2v1.5h-2zM10.6 11.6c0-.4.3-.6.6-.6h1.6c.3 0 .6.2.6.6v3.6a1.4 1.4 0 0 1-2.8 0zm.9 3.1v.8h1v-.8z" />,
};

function Glyph({ kind }: { kind: FileKind }) {
  if (kind === "folder") return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg">
    <path className="dk-folder-back" d="M2.75 6A2.25 2.25 0 0 1 5 3.75h3.9c.55 0 1.05.2 1.45.55l1.45 1.35h7.2A2.25 2.25 0 0 1 21.25 7.9V10h-18.5z" />
    <path className="dk-folder-front" d="M2.75 10.1c0-.9.7-1.6 1.6-1.6h15.3c.9 0 1.6.7 1.6 1.6v8.15A2.25 2.25 0 0 1 19 20.5H5a2.25 2.25 0 0 1-2.25-2.25z" />
  </svg>;
  return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg">
    <path className="dk-paper" d="M6.5 2.25h7.25l5.75 5.75v11.75a2 2 0 0 1-2 2H6.5a2 2 0 0 1-2-2V4.25a2 2 0 0 1 2-2z" />
    <path className="dk-paper-fold" d="M13.75 2.25v4.25a1.5 1.5 0 0 0 1.5 1.5h4.25z" />
    {MARKS[kind] && <g className="dk-paper-mark">{MARKS[kind]}</g>}
  </svg>;
}

const SEEN_LIMIT = 600;
const seen = new Map<string, HTMLImageElement>();
if (typeof window !== "undefined") for (const event of ["tessera:release-memory", "tessera:logout", "tgdrive:session-expired", "tessera:private-locked", "tessera:private-access"]) {
  window.addEventListener(event, () => seen.clear());
}
function remember(url: string, image: HTMLImageElement) {
  if (image.naturalWidth * image.naturalHeight > 160 * 160) return;
  // 不保留挂着 React 事件和整行数据的节点。复用近期小图的解码资源，回滚时无需再等懒加载。
  const copy = url.startsWith("blob:") ? seen.get(url) ?? new Image() : image;
  if (copy.src !== image.src) copy.src = image.src;
  seen.delete(url); seen.set(url, copy);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value as string);
}

/** [外框边长, 图形边长, 封面圆角] */
const SIZES = { row: [24, 24, 6], grid: [64, 52, 14], large: [96, 76, 18] } as const;

/** 只能从同一条文件记录取得备选规格，不能按 ETag 猜测另一文件的自定义封面。 */
export function rowCover(file: Parameters<typeof fileThumbnail>[0]) {
  const thumb = fileThumbnail(file);
  if (!thumb || recentCover(thumb) || compactCover(thumb)) return thumb;
  const grid = fileThumbnail(file, "grid");
  return grid !== thumb && (compactCover(grid) || recentCover(grid)) ? grid : thumb;
}

const cachedIcon = (url: string) => url.includes("variant=thumb")
  ? recentCover(url) ?? compactCover(url)
  : compactCover(url) ?? recentCover(url);

export const TypeIcon = memo(function TypeIcon({ kind, cover, size = "row", reuse = false }: { kind: FileKind; cover?: string; size?: keyof typeof SIZES; reuse?: boolean }) {
  const icon = useRef<HTMLSpanElement>(null);
  const cached = reuse && cover ? cachedIcon(cover) : undefined;
  const [loaded, setLoaded] = useState(() => cached && cover ? { url: cover, src: cached } : undefined);
  // 本机存储行以路径和 ETag 为键；同一行核对修订号期间保留首屏小图。
  const preview = loaded?.url.endsWith("&local_cover=1") ? loaded.src : undefined;
  const src = reuse ? cached ?? (loaded?.url === cover ? loaded?.src : preview) : cover;
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!reuse || !cover || !icon.current) return;
    const hit = cachedIcon(cover);
    if (hit) {
      if (loaded?.url !== cover || loaded.src !== hit) setLoaded({ url: cover, src: hit });
      return;
    }
    return watchCover(icon.current, cover, src => startTransition(() => setLoaded({ url: cover, src })),
      () => { if (!preview) setFailed(cover); });
  }, [cover, reuse]);
  const [box, glyph, radius] = SIZES[size];
  const style = { "--type-size": `${box}px`, "--type-radius": `${radius}px` } as CSSProperties;
  if (cover && src && failed !== cover) return <span ref={icon} className="dk-type has-cover" style={style}>
    <img src={src} alt="" draggable={false} decoding="async" loading={reuse || seen.has(cover) ? undefined : "lazy"}
      onLoad={event => {
        remember(reuse ? src : cover, event.currentTarget);
        if (reuse) rememberPreview(cover, event.currentTarget);
      }} onError={() => setFailed(cover)} />
  </span>;
  return <span ref={icon} className={`dk-type is-${kind}`} style={{ ...style, "--type-glyph": `${glyph}px` } as CSSProperties} aria-hidden="true"><Glyph kind={kind} /></span>;
});

/** 拼图按显示像素选择规格。优先使用已有小图占位，高清图失败时回退。 */
function FolderPart({ url, thumb, onError }: { url: string; thumb: string; onError: () => void }) {
  const node = useRef<HTMLSpanElement>(null);
  const [fallback, setFallback] = useState(false);
  const target = fallback ? thumb : url;
  const [src, setSrc] = useState(() => recentCover(url) ?? recentCover(thumb) ?? compactCover(url) ?? compactCover(thumb));
  const fail = () => { if (target !== thumb) setFallback(true); else onError(); };
  useEffect(() => {
    if (!node.current) return;
    return watchCover(node.current, target, value => startTransition(() => setSrc(value)), fail);
  }, [target]);
  return <span className="dk-folder-part" ref={node}>
    {src && <img src={src} alt="" draggable={false} decoding="async" onLoad={event => rememberPreview(target, event.currentTarget)} onError={fail} />}
  </span>;
}

export function FolderCover({ previews, size = 96 }: { previews: FileItem[]; size?: number }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = previews.flatMap(item => {
    const thumb = fileThumbnail(item);
    return thumb && !failed.has(thumb) ? [{ item, thumb }] : [];
  });
  const shown = usable.slice(0, usable.length >= 4 ? 4 : usable.length >= 2 ? 2 : 1);
  if (!shown.length) return <TypeIcon kind="folder" size="grid" />;
  const edge = shown.length === 4 ? size / 2 : size;
  const large = size >= 208 || edge * window.devicePixelRatio > 120;
  return <span className={`dk-folder-cover is-${shown.length}`} aria-hidden="true">
    {shown.map(({ item, thumb }) => {
      const url = large ? fileThumbnail(item, "grid") ?? thumb : thumb;
      return <FolderPart key={item.key + ":" + url} url={url} thumb={thumb}
        onError={() => setFailed(current => new Set(current).add(thumb))} />;
    })}
    <span className="dk-folder-cover-mark"><span className="dk-type is-folder" style={{ "--type-size": "18px", "--type-glyph": "18px" } as CSSProperties}><Glyph kind="folder" /></span></span>
  </span>;
}
