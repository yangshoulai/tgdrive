/** 文件类型图标：彩色纸张加白色标记，文件夹为双层实心。封面和文件夹拼图只读取视口附近的内容。 */
import { memo, startTransition, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fileThumbnail, type FileItem } from "../api";
import type { FileKind } from "../files";
import { compactCover, recentCover, rememberPreview, watchCover } from "./cover-cache";

/** 纸张上的白色标记：先靠底色分大类，再靠标记分具体类型，小尺寸下仍能认出。坐标落在纸张下半部分（x 7.5–16.5，y 10.5–18.5）。 */
const MARKS: Partial<Record<FileKind, ReactNode>> = {
  document: <path d="M8 12h8m-8 3h8m-8 3h5" />,
  text: <path d="M8.5 12.7v-1.2h7v1.2M12 11.5v7m-1.4 0h2.8" />,
  pdf: <text x="12" y="17.6" textAnchor="middle" stroke="none" fill="currentColor" fontSize="6.2" fontWeight="800" letterSpacing="-.1">PDF</text>,
  spreadsheet: <path d="M8 11.5h8v7H8Zm0 3.5h8m-4-3.5v7" />,
  presentation: <path d="M8 18.5v-3m4 3v-7m4 7v-5" strokeWidth="2" />,
  code: <path d="m9.6 12-3 3 3 3m4.8-6 3 3-3 3" />,
  archive: <path d="M12 4v1.4m0 1.8v1.4m0 1.8v1.4M10.6 14.4h2.8v2.2a1.4 1.4 0 0 1-2.8 0Z" />,
  audio: <><path d="M10.4 17.2v-5.4l5-1.2v5.2" /><circle cx="9" cy="17.2" r="1.4" fill="currentColor" /><circle cx="14" cy="15.8" r="1.4" fill="currentColor" /></>,
  video: <path d="M10 11.7v6.1c0 .5.5.8.9.5l4.8-3c.4-.3.4-.8 0-1.1l-4.8-3c-.4-.3-.9 0-.9.5Z" fill="currentColor" stroke="none" />,
  image: <><path d="m6.8 18.6 3.6-4.5 2.5 2.8 1.6-1.7 2.8 3.4Z" fill="currentColor" stroke="none" /><circle cx="15" cy="12" r="1.3" fill="currentColor" stroke="none" /></>,
};

/** 文件夹是一前一后两层，文件是带折角的彩色纸张。颜色取自 00-tokens.css 的 --type-*。 */
function Glyph({ kind }: { kind: FileKind }) {
  if (kind === "folder") return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg" fill="none">
    <path className="dk-type-back" d="M2 6.4A2.4 2.4 0 0 1 4.4 4h4.3c.7 0 1.3.3 1.8.8l1.5 1.7h7.6A2.4 2.4 0 0 1 22 8.9V15H2Z" />
    <path className="dk-type-front" d="M2 10.6A1.6 1.6 0 0 1 3.6 9h16.8a1.6 1.6 0 0 1 1.6 1.6v7a2.4 2.4 0 0 1-2.4 2.4H4.4A2.4 2.4 0 0 1 2 17.6Z" />
  </svg>;
  return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path className="dk-type-page" d="M6.4 2h7.8L20 7.8v11.8a2.4 2.4 0 0 1-2.4 2.4H6.4A2.4 2.4 0 0 1 4 19.6V4.4A2.4 2.4 0 0 1 6.4 2Z" />
    <path className="dk-type-fold" d="M14.2 2 20 7.8h-4.2a1.6 1.6 0 0 1-1.6-1.6Z" />
    {MARKS[kind]}
  </svg>;
}

/** 共用组件（文件夹选择、解压、压缩包预览、助手的文件标签）里的类型图标，与文件列表同一套图标。 */
export const typeGlyph = (kind: FileKind, size: number) =>
  <span className={`file-glyph dk-type is-${kind}`} style={{ "--type-size": `${size}px`, "--type-glyph": `${size}px` } as CSSProperties} aria-hidden="true"><Glyph kind={kind} /></span>;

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
const SIZES = { row: [24, 24, 6], medium: [40, 34, 7], grid: [64, 52, 14], large: [96, 76, 18] } as const;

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
