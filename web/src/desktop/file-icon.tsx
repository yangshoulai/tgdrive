/**
 * 文件类型图标（desktop/DESIGN.md「文件图标」）：素色线条，不加底框，也不按类型换颜色。
 * 文件夹与文件同一种灰色描边（00-tokens.css 的 --kind-stroke），文件的类型只靠纸张上的线条标记区分。
 * 有封面（图片、视频、音乐）时显示封面，封面读取失败时退回类型图标。网格图标的外框跟随封面尺寸，列表与信息面板按各自规格显示。
 * 任务表只渲染可见行，滚出去的行会卸载：读取过的封面留在 `seen` 里（保留图片对象，浏览器就不丢掉已解码的图），
 * 再次出现时不延迟加载、同步解码，直接显示而不是先空白再重新读取。
 */
import { useState, type CSSProperties, type ReactNode } from "react";
import type { FileKind } from "../files";

/** 纸张上的线条标记（24×24 坐标，纸张正文区约为 x 7–17、y 10–19）。 */
const MARKS: Partial<Record<FileKind, ReactNode>> = {
  image: <><circle cx="9.5" cy="12" r="1.3" /><path d="m7 18.5 3.2-3.3 2 2 2.3-2.8 2.5 4.1" /></>,
  video: <path d="M10.2 11.6v5.8l4.7-2.9z" />,
  audio: <><path d="M14.5 10.5v5.6M10.5 11.4l4-.9M10.5 11.4v5.2" /><circle cx="9.6" cy="16.8" r="1.1" /><circle cx="13.6" cy="16.2" r="1.1" /></>,
  pdf: <path d="M8 13h8M8 16h5" />,
  document: <path d="M8 12h8M8 15h8M8 18h5" />,
  text: <path d="M8 12h8M8 15h6M8 18h7" />,
  spreadsheet: <path d="M7.8 11.5h8.4v6.8H7.8zM7.8 14.9h8.4M12 11.5v6.8" />,
  presentation: <path d="M8.5 18.5v-3M12 18.5v-6M15.5 18.5v-4" />,
  code: <path d="m10.3 12-2.6 2.6 2.6 2.6M13.7 12l2.6 2.6-2.6 2.6" />,
  archive: <><path d="M12 3v1.3M12 6v1.3M12 9v1.3" /><path d="M10.8 12.2h2.4v3.8a1.2 1.2 0 0 1-2.4 0z" /></>,
};

function Glyph({ kind }: { kind: FileKind }) {
  if (kind === "folder") return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg">
    <path d="M3 7.2A2 2 0 0 1 5 5.2h3.8c.5 0 1 .2 1.4.6l1.4 1.4H19a2 2 0 0 1 2 2v8.6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M3 10h18" />
  </svg>;
  return <svg viewBox="0 0 24 24" aria-hidden="true" className="dk-type-svg">
    <path d="M7 2.8h6.6L19 8.2v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4.8a2 2 0 0 1 2-2z" />
    <path d="M13.4 2.8v4.4a1.2 1.2 0 0 0 1.2 1.2H19" />
    {MARKS[kind]}
  </svg>;
}

const SEEN_LIMIT = 600;
const seen = new Map<string, HTMLImageElement>();
function remember(url: string, image: HTMLImageElement) {
  seen.delete(url); seen.set(url, image);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value as string);
}

/** [外框边长, 图形边长, 封面圆角, 线宽（24 坐标下；大图标放大后线条也变粗，所以线宽相应减小）] */
const SIZES = { row: [24, 24, 6, 1.5], grid: [64, 52, 14, 0.95], large: [96, 76, 18, 0.9] } as const;

export function TypeIcon({ kind, cover, size = "row" }: { kind: FileKind; cover?: string; size?: keyof typeof SIZES }) {
  const [failed, setFailed] = useState<string | null>(null);
  const [box, glyph, radius, stroke] = SIZES[size];
  const style = { "--type-size": `${box}px`, "--type-radius": `${radius}px` } as CSSProperties;
  if (cover && failed !== cover) return <span className="dk-type has-cover" style={style}>
    {seen.has(cover)
      ? <img src={cover} alt="" draggable={false} decoding="sync" onError={() => setFailed(cover)} />
      : <img src={cover} alt="" draggable={false} loading="lazy" onLoad={event => remember(cover, event.currentTarget)} onError={() => setFailed(cover)} />}
  </span>;
  return <span className={`dk-type is-${kind}`} style={{ ...style, "--type-glyph": `${glyph}px`, "--type-stroke": String(stroke) } as CSSProperties} aria-hidden="true"><Glyph kind={kind} /></span>;
}

/**
 * 网格视图的文件夹封面（与网页端 FolderCover 相同的规则）：用文件夹里已有封面的列表小图拼成 1／2／4 格，
 * 左下角叠一个小文件夹标记（右下角是本机状态），读取失败的图去掉；一张都没有时显示文件夹图标。
 */
export function FolderCover({ previews }: { previews: { key: string; url: string }[] }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = previews.filter(item => !failed.has(item.key));
  const shown = usable.slice(0, usable.length >= 4 ? 4 : usable.length >= 2 ? 2 : 1);
  if (!shown.length) return <TypeIcon kind="folder" size="grid" />;
  return <span className={`dk-folder-cover is-${shown.length}`} aria-hidden="true">
    {shown.map(item => <img key={item.key} src={item.url} alt="" draggable={false} loading={seen.has(item.url) ? undefined : "lazy"} decoding={seen.has(item.url) ? "sync" : "async"}
      onLoad={event => remember(item.url, event.currentTarget)} onError={() => setFailed(current => new Set(current).add(item.key))} />)}
    <span className="dk-folder-cover-mark"><span className="dk-type is-folder" style={{ "--type-size": "18px", "--type-glyph": "18px", "--type-stroke": "1.6" } as CSSProperties}><Glyph kind="folder" /></span></span>
  </span>;
}
