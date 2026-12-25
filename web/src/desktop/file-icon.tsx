/** 文件类型使用单色线稿。封面和文件夹拼图只读取视口附近的内容。 */
import { memo, startTransition, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fileThumbnail, type FileItem } from "../api";
import type { FileKind } from "../files";
import { compactCover, recentCover, rememberPreview, watchCover } from "./cover-cache";

/** 按类型保留容易辨认的轮廓，小尺寸下避免依赖颜色或细小文字。 */
const MARKS: Partial<Record<FileKind, ReactNode>> = {
  folder: <path d="M2.5 6a2 2 0 0 1 2-2h5l2.5 2.5h7.5a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2Zm0 3.5h19" />,
  image: <><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m3 17 4-4 3 3 6-6 5 5" /></>,
  video: <><rect x="2" y="5" width="14" height="14" rx="3" /><path d="m16 10 6-4v12l-6-4" /></>,
  audio: <><path d="M9 18V6l11-3v12M9 10l11-3" /><ellipse cx="6" cy="18" rx="3" ry="2.5" /><ellipse cx="17" cy="15" rx="3" ry="2.5" /></>,
  spreadsheet: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M3 14.5h18M9 9v11" /></>,
  presentation: <path d="M2.5 4h19M4 4v12h16V4M12 16v3m-4 2 4-2 4 2M8 12l3-3 2 2 3-3" />,
  code: <path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16" />,
  archive: <><rect x="2.5" y="4" width="19" height="5" rx="1.5" /><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9m-10 4h4" /></>,
};

function Glyph({ kind }: { kind: FileKind }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    {MARKS[kind] ?? <>
      <path d="M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8Zm0 0V7a1 1 0 0 0 1 1h4.5" />
      {kind === "document" && <path d="M8.5 11h7m-7 3h7m-7 3H13" />}
      {kind === "text" && <path d="M9 12v-1h6v1m-3-1v6m-1.5 0h3" />}
      {kind === "pdf" && <text x="12" y="17" textAnchor="middle" stroke="none" fill="currentColor" fontSize="6" fontWeight="700">PDF</text>}
    </>}
  </svg>;
}

/** 共用组件（文件夹选择、解压、压缩包预览、助手的文件标签）里的类型图标，与文件列表同一套线稿。 */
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
const SIZES = { row: [24, 21, 6], medium: [40, 26, 7], grid: [64, 52, 14], large: [96, 76, 18] } as const;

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
