/** 文件列表的条目、排序与拖动约定：文件浏览、侧栏、索引与传输等桌面页面共用，不含界面。 */
import * as api from "../api";
import { baseName, getFileKind, kindLabel, parentPath, type FileKind } from "../files";
import { comparePath } from "../pagination";
import type { IconName } from "../ui";
import type { Entry } from "../user/files";

export type { Entry };
export type ViewMode = "list" | "grid";
export type SortKey = "name" | "modified" | "size" | "kind" | "where";
export type Sort = { key: SortKey; desc: boolean };
export type FolderStats = { prefix: string; count: number; filtered?: number; loading: boolean; complete: boolean; reading: number };

/** 应用内拖动文件时 dataTransfer 里的类型：值是被拖动的路径数组（JSON）。 */
export const DRAG_TYPE = "application/x-tessera-keys";
/** 把文件拖到路径栏、侧栏等文件列表以外的位置：外壳派发这个事件，由文件列表执行移动（它知道条目的类型与名称）。 */
export const MOVE_EVENT = "tessera-desktop:move";
export function requestMove(keys: string[], destination: string) {
  window.dispatchEvent(new CustomEvent(MOVE_EVENT, { detail: { keys, destination } }));
}
export const draggedKeys = (transfer: DataTransfer): string[] | null => {
  try { const value = JSON.parse(transfer.getData(DRAG_TYPE)); return Array.isArray(value) ? value.filter(item => typeof item === "string") : null; } catch { return null; }
};

const COLLATOR = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
export const SORT_KEY = "tessera-desktop:sort";

export const entryName = (entry: Entry) => baseName(entry.key);
export const entryKind = (entry: Entry): FileKind => entry.kind === "folder" ? "folder" : getFileKind(entry.file.content_type, entry.key);

export function readSort(store = SORT_KEY, fallback: Sort = { key: "name", desc: false }): Sort {
  try {
    const value = JSON.parse(localStorage.getItem(store) ?? "") as Sort;
    if (["name", "modified", "size", "kind", "where"].includes(value.key)) return { key: value.key, desc: Boolean(value.desc) };
  } catch { /* 使用默认排序 */ }
  return fallback;
}

/**
 * 平铺的文件集合（最近、收藏，docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」）：
 * 列表、网格、选择、右键菜单、快速查看都与文件夹相同；「类型」列换成「位置」，没有新建文件夹和拖入上传。
 */
export type FileSource = {
  /** 区分来源（排序记忆、重新读取）。 */
  id: string;
  load: (cursor: string | null, signal: AbortSignal) => Promise<{ items: api.FileItem[]; next: string | null }>;
  /** 用户没有改过排序时的默认排序。 */
  sort: Sort;
  empty: { icon: IconName; title: string; description: string };
  /** 改了收藏状态后重新读取（收藏页取消收藏后移出列表）。 */
  reloadOnStar?: boolean;
};

export function sortEntries(entries: Entry[], sort: Sort) {
  const value = (entry: Entry, name: string): number | string => {
    if (sort.key === "modified") return (entry.kind === "file" ? entry.file.modified_at : entry.modified) ?? 0;
    if (sort.key === "size") return (entry.kind === "file" ? entry.file.size : entry.size) ?? -1;
    if (sort.key === "kind") return kindLabel(entryKind(entry));
    if (sort.key === "where") return parentPath(entry.key);
    return name;
  };
  const indexed = entries.map(entry => {
    const name = entryName(entry);
    return { entry, name, value: value(entry, name) };
  });
  indexed.sort((a, b) => {
    // 文件夹始终在前，与访达和资源管理器的默认习惯一致。
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === "folder" ? -1 : 1;
    const x = a.value, y = b.value;
    const order = typeof x === "number" && typeof y === "number" ? x - y : COLLATOR.compare(String(x), String(y));
    const result = order || COLLATOR.compare(a.name, b.name) || comparePath(a.entry.key, b.entry.key);
    return sort.desc ? -result : result;
  });
  return indexed.map(item => item.entry);
}

export const isDirectorySnapshot = (value: unknown): value is api.ListPage & { done: true } =>
  (value as { done?: unknown } | null)?.done === true &&
  Array.isArray((value as api.ListPage).objects) && Array.isArray((value as api.ListPage).common_prefixes);

export function appendPage(target: Entry[], keys: Set<string>, items: Entry[]) {
  for (const item of items) {
    if (keys.has(item.key)) continue;
    keys.add(item.key);
    target.push(item);
  }
}

export const sourceEntries = (files: api.FileItem[]) => files.map((file): Entry => ({ kind: "file", key: file.key, file }));

export function pageEntries(page: api.ListPage): Entry[] {
  // 文件夹带上服务端给的预览文件（folder_previews，与网页端网格的四宫格相同），网格视图用来拼封面。
  const folders: Entry[] = page.common_prefixes.map(key => ({ kind: "folder", key, size: page.folder_sizes?.[key], modified: page.folder_modified?.[key] ?? null,
    previews: page.folder_previews?.[key], share: page.public_folders?.[key] }));
  const files = sourceEntries(page.objects.filter(file => !file.key.endsWith("/")));
  return [...folders, ...files];
}
