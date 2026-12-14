/**
 * 文件类型图标（desktop/DESIGN.md「文件图标」）：实心彩色图形，不加底框。文件夹是浅强调色的双层文件夹，
 * 文件是按类型着色的纸张（折角半透明白），中间的白色标记区分类型；颜色令牌是 00-tokens.css 的 --kind-*。
 * 有封面（图片、视频、音乐）时显示封面，封面读取失败时退回类型图标。网格图标的外框跟随封面尺寸，列表与信息面板按各自规格显示。
 * 虚拟列表复用 cover-cache 的小图，普通图标和文件夹拼图保持浏览器懒加载。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { FileKind } from "../files";
import { loadCover, recentCover } from "./cover-cache";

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
if (typeof window !== "undefined") for (const event of ["tessera:logout", "tgdrive:session-expired", "tessera:private-locked"]) {
  window.addEventListener(event, () => seen.clear());
}
function remember(url: string, image: HTMLImageElement) {
  seen.delete(url); seen.set(url, image);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value as string);
}

/** [外框边长, 图形边长, 封面圆角] */
const SIZES = { row: [24, 24, 6], grid: [64, 52, 14], large: [96, 76, 18] } as const;

export function TypeIcon({ kind, cover, size = "row", reuse = false }: { kind: FileKind; cover?: string; size?: keyof typeof SIZES; reuse?: boolean }) {
  const [loaded, setLoaded] = useState<{ url: string; src: string }>();
  const cached = reuse && cover ? recentCover(cover) : undefined;
  // 本机存储行以路径和 ETag 为键；同一行核对修订号期间保留首屏小图。
  const preview = loaded?.url.endsWith("&local_cover=1") ? loaded.src : undefined;
  const src = reuse ? cached ?? (loaded?.url === cover ? loaded?.src : preview) : cover;
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!reuse || !cover) return;
    const hit = recentCover(cover);
    if (hit) {
      setLoaded({ url: cover, src: hit });
      return;
    }
    let active = true;
    const job = loadCover(cover);
    void job.request.then(value => { if (active) setLoaded({ url: cover, src: value }); },
      () => { if (active && !preview) setFailed(cover); });
    return () => { active = false; job.release(); };
  }, [cover, reuse]);
  const [box, glyph, radius] = SIZES[size];
  const style = { "--type-size": `${box}px`, "--type-radius": `${radius}px` } as CSSProperties;
  if (cover && src && failed !== cover) return <span className="dk-type has-cover" style={style}>
    <img src={src} alt="" draggable={false} decoding="async" loading={reuse || seen.has(cover) ? undefined : "lazy"}
      onLoad={event => { if (!reuse) remember(cover, event.currentTarget); }} onError={() => setFailed(cover)} />
  </span>;
  return <span className={`dk-type is-${kind}`} style={{ ...style, "--type-glyph": `${glyph}px` } as CSSProperties} aria-hidden="true"><Glyph kind={kind} /></span>;
}

/**
 * 网格视图的文件夹封面（与网页端 FolderCover 相同的规则）：用文件夹里已有封面的列表小图拼成 1／2／4 格，
 * 左下角叠一个实心小文件夹（右下角是本机状态），读取失败的图去掉；一张都没有时显示文件夹图标。
 */
export function FolderCover({ previews }: { previews: { key: string; url: string }[] }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = previews.filter(item => !failed.has(item.key));
  const shown = usable.slice(0, usable.length >= 4 ? 4 : usable.length >= 2 ? 2 : 1);
  if (!shown.length) return <TypeIcon kind="folder" size="grid" />;
  return <span className={`dk-folder-cover is-${shown.length}`} aria-hidden="true">
    {shown.map(item => <img key={item.key} src={item.url} alt="" draggable={false} loading={seen.has(item.url) ? undefined : "lazy"} decoding="async"
      onLoad={event => remember(item.url, event.currentTarget)} onError={() => setFailed(current => new Set(current).add(item.key))} />)}
    <span className="dk-folder-cover-mark"><span className="dk-type is-folder" style={{ "--type-size": "18px", "--type-glyph": "18px" } as CSSProperties}><Glyph kind="folder" /></span></span>
  </span>;
}
