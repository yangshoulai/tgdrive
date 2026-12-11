/**
 * 文件类型图标（desktop/DESIGN.md「文件图标」）：实心彩色图形，不加底框。文件夹是强调色的实心文件夹，
 * 文件是按类型着色的纸张，中间的白色标记区分类型；颜色令牌是 00-tokens.css 的 --kind-*。
 * 有封面（图片、视频、音乐）时显示封面，封面读取失败时退回类型图标。网格图标的外框跟随封面尺寸，列表与信息面板按各自规格显示。
 * 任务表只渲染可见行，滚出去的行会卸载：读取过的封面留在 `seen` 里（保留图片对象，浏览器就不丢掉已解码的图），
 * 再次出现时不延迟加载、同步解码，直接显示而不是先空白再重新读取。
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import type { FileKind } from "../files";

/** 纸张上的白色标记（24×24 坐标，纸张正文区约为 x 6–18、y 10–19）。 */
const MARKS: Partial<Record<FileKind, ReactNode>> = {
  image: <><circle cx="9.5" cy="11.5" r="1.4" /><path d="M6.5 18.5 10 14.6l2.2 2.3 2.3-3.1 3 4.7z" /></>,
  video: <path d="M10 11.2v6.6l5.4-3.3z" />,
  audio: <path d="M14.8 9.8v6.1a2 2 0 1 1-1.3-1.9V12l-3.4.8v4.3a2 2 0 1 1-1.3-1.9v-4.4z" />,
  pdf: <><rect x="7" y="12" width="10" height="1.6" rx=".8" /><rect x="7" y="15" width="7" height="1.6" rx=".8" /></>,
  document: <><rect x="7" y="11" width="10" height="1.5" rx=".75" /><rect x="7" y="14" width="10" height="1.5" rx=".75" /><rect x="7" y="17" width="6" height="1.5" rx=".75" /></>,
  text: <><rect x="7" y="11" width="10" height="1.5" rx=".75" /><rect x="7" y="14" width="8" height="1.5" rx=".75" /><rect x="7" y="17" width="9" height="1.5" rx=".75" /></>,
  spreadsheet: <path fillRule="evenodd" d="M7 11h10v8H7zm1.4 1.4v1.9h3v-1.9zm4.2 0v1.9h3v-1.9zm-4.2 3.3v1.9h3v-1.9zm4.2 0v1.9h3v-1.9z" />,
  presentation: <><rect x="7.5" y="15" width="2.2" height="4" rx=".5" /><rect x="10.9" y="12" width="2.2" height="7" rx=".5" /><rect x="14.3" y="13.6" width="2.2" height="5.4" rx=".5" /></>,
  code: <path d="m10.2 11.6 1 1-2.4 2.4 2.4 2.4-1 1L6.8 15zm3.6 0 3.4 3.4-3.4 3.4-1-1 2.4-2.4-2.4-2.4z" />,
  archive: <><rect x="11" y="2.5" width="2" height="1.6" /><rect x="11" y="5.6" width="2" height="1.6" /><rect x="11" y="8.7" width="2" height="1.6" /><path d="M10.4 11.8h3.2v4.6a1.6 1.6 0 0 1-3.2 0z" /></>,
};

function Glyph({ kind }: { kind: FileKind }) {
  if (kind === "folder") return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg">
    <path className="dk-folder-back" d="M2.5 5.7A2.2 2.2 0 0 1 4.7 3.5h4.2c.6 0 1.1.2 1.5.6l1.6 1.6h7.3a2.2 2.2 0 0 1 2.2 2.2V11h-19z" />
    <path className="dk-folder-front" d="M2.5 10.4a1.7 1.7 0 0 1 1.7-1.7h15.6a1.7 1.7 0 0 1 1.7 1.7v7.9a2.2 2.2 0 0 1-2.2 2.2H4.7a2.2 2.2 0 0 1-2.2-2.2z" />
  </svg>;
  return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg">
    <path className="dk-paper" d="M6.6 2h7.2L20 8.2v11.6A2.2 2.2 0 0 1 17.8 22H6.6a2.2 2.2 0 0 1-2.2-2.2V4.2A2.2 2.2 0 0 1 6.6 2z" />
    <path className="dk-paper-fold" d="M13.8 2v4.4a1.8 1.8 0 0 0 1.8 1.8H20z" />
    {MARKS[kind] && <g className="dk-paper-mark">{MARKS[kind]}</g>}
  </svg>;
}

const SEEN_LIMIT = 600;
const seen = new Map<string, HTMLImageElement>();
function remember(url: string, image: HTMLImageElement) {
  seen.delete(url); seen.set(url, image);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value as string);
}

/** [外框边长, 图形边长, 封面圆角] */
const SIZES = { row: [24, 24, 6], grid: [64, 52, 14], large: [96, 76, 18] } as const;

export function TypeIcon({ kind, cover, size = "row" }: { kind: FileKind; cover?: string; size?: keyof typeof SIZES }) {
  const [failed, setFailed] = useState<string | null>(null);
  const [box, glyph, radius] = SIZES[size];
  const style = { "--type-size": `${box}px`, "--type-radius": `${radius}px` } as CSSProperties;
  if (cover && failed !== cover) return <span className="dk-type has-cover" style={style}>
    {seen.has(cover)
      ? <img src={cover} alt="" draggable={false} decoding="sync" onError={() => setFailed(cover)} />
      : <img src={cover} alt="" draggable={false} loading="lazy" onLoad={event => remember(cover, event.currentTarget)} onError={() => setFailed(cover)} />}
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
    {shown.map(item => <img key={item.key} src={item.url} alt="" draggable={false} loading={seen.has(item.url) ? undefined : "lazy"} decoding={seen.has(item.url) ? "sync" : "async"}
      onLoad={event => remember(item.url, event.currentTarget)} onError={() => setFailed(current => new Set(current).add(item.key))} />)}
    <span className="dk-folder-cover-mark"><span className="dk-type is-folder" style={{ "--type-size": "18px", "--type-glyph": "18px" } as CSSProperties}><Glyph kind="folder" /></span></span>
  </span>;
}
