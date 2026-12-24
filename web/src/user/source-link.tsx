/** 原文位置：智能索引、知识库和助手引用共用的位置写法与「打开并跳到该处」。 */
import * as api from "../api";
import type { PreviewRequest } from "./preview-host";

export type Place = { rect?:{x:number;y:number;w:number;h:number}; segment?:number; index?:number; page?: number; chapter?: number; line?: number; second?: number };

/** 位置的说法按格式区分：Word 没有固定页码，按段落；Excel 按工作表。没有位置时返回空字符串。 */
export function placeLabel(path: string, place: Place) {
  const ext = path.toLowerCase().split(".").pop() ?? "";
  if (place.chapter) return `第 ${place.chapter} 章`;
  if (place.page) return ext.startsWith("xls") || ext === "ods" ? `第 ${place.page} 个工作表` : `第 ${place.page} 页`;
  if (place.line) return ext.startsWith("doc") || ext === "odt" ? `第 ${place.line} 段` : `第 ${place.line} 行`;
  if (place.second !== undefined) return `${Math.floor(place.second / 60)}:${String(Math.floor(place.second % 60)).padStart(2, "0")}`;
  return "";
}

/** 核对当前版本后在预览中打开，并跳到指定位置。changed 表示文件在引用之后更新过。 */
export async function openSource(preview: { open: (request: PreviewRequest) => void }, source: Place & { path: string; etag?: string }, requireCurrent = false): Promise<{ changed: boolean }> {
  const file = await api.fileInfo(source.path);
  if (requireCurrent && source.etag && source.etag !== file.etag) throw new Error("文件版本已变化，请等待更新或重新查找");
  const changed = !!source.etag && source.etag!==file.etag;
  const { page, chapter, line, second, rect } = source;
  preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key), poster: api.fileThumbnail(file, "poster"),
    position: !changed && (page || chapter || line || second !== undefined || rect) ? { page, chapter, line, second, rect, segment:source.segment ?? source.index } : undefined });
  return { changed };
}
