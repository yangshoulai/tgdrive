/**
 * 文件类型图标（desktop/DESIGN.md「文件图标」）：彩色淡底加同色线性图标，两个平台一致。
 * 有封面（图片、视频、音乐）时显示封面，封面读取失败时退回类型图标。网格图标的外框跟随封面尺寸，列表与信息面板按各自规格显示。
 * 任务表只渲染可见行，滚出去的行会卸载：读取过的封面留在 `seen` 里（保留图片对象，浏览器就不丢掉已解码的图），
 * 再次出现时不延迟加载、同步解码，直接显示而不是先空白再重新读取。
 */
import { useState, type CSSProperties } from "react";
import type { FileKind } from "../files";
import { Icon, type IconName } from "../ui";

const GLYPHS: Record<FileKind, IconName> = {
  folder: "folder", image: "image", video: "film", audio: "music", pdf: "fileText", document: "fileText", spreadsheet: "chart",
  presentation: "chart", text: "fileText", code: "code", archive: "archive", other: "file",
};
const SEEN_LIMIT = 600;
const seen = new Map<string, HTMLImageElement>();
function remember(url: string, image: HTMLImageElement) {
  seen.delete(url); seen.set(url, image);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value as string);
}

const SIZES = { row: [24, 14, 6], grid: [64, 30, 14], large: [96, 40, 18] } as const;

export function TypeIcon({ kind, cover, size = "row" }: { kind: FileKind; cover?: string; size?: keyof typeof SIZES }) {
  const [failed, setFailed] = useState<string | null>(null);
  const [box, glyph, radius] = SIZES[size];
  const style = { "--type-size": `${box}px`, "--type-radius": `${radius}px` } as CSSProperties;
  if (cover && failed !== cover) return <span className="dk-type has-cover" style={style}>
    {seen.has(cover)
      ? <img src={cover} alt="" draggable={false} decoding="sync" onError={() => setFailed(cover)} />
      : <img src={cover} alt="" draggable={false} loading="lazy" onLoad={event => remember(cover, event.currentTarget)} onError={() => setFailed(cover)} />}
  </span>;
  return <span className={`dk-type is-${kind}`} style={style} aria-hidden="true"><Icon name={GLYPHS[kind]} size={glyph} /></span>;
}
