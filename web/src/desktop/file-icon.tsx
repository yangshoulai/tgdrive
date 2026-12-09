/**
 * 文件类型图标（desktop/DESIGN.md「文件图标」）：彩色淡底加同色线性图标，两个平台一致。
 * 有封面（图片、视频、音乐）时显示封面，封面读取失败时退回类型图标。尺寸与圆角按场景固定：列表 24、网格 64、信息面板 96。
 */
import { useState, type CSSProperties } from "react";
import type { FileKind } from "../files";
import { Icon, type IconName } from "../ui";

const GLYPHS: Record<FileKind, IconName> = {
  folder: "folder", image: "image", video: "film", audio: "music", pdf: "fileText", document: "fileText", spreadsheet: "chart",
  presentation: "chart", text: "fileText", code: "code", archive: "archive", other: "file",
};
const SIZES = { row: [24, 14, 6], grid: [64, 30, 14], large: [96, 40, 18] } as const;

export function TypeIcon({ kind, cover, size = "row" }: { kind: FileKind; cover?: string; size?: keyof typeof SIZES }) {
  const [failed, setFailed] = useState<string | null>(null);
  const [box, glyph, radius] = SIZES[size];
  const style = { "--type-size": `${box}px`, "--type-radius": `${radius}px` } as CSSProperties;
  if (cover && failed !== cover) return <span className="dk-type has-cover" style={style}>
    <img src={cover} alt="" draggable={false} loading="lazy" onError={() => setFailed(cover)} />
  </span>;
  return <span className={`dk-type is-${kind}`} style={style} aria-hidden="true"><Icon name={GLYPHS[kind]} size={glyph} /></span>;
}
