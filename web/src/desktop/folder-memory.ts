import * as api from "../api";
import type { Entry } from "./file-entries";

/**
 * 本次运行里读过的文件夹列表（只在内存，不落盘）：再次进入或返回时先显示，服务器结果到达后替换。
 * 私密空间锁定、退出登录时清掉私密或全部记录。
 */
const FOLDER_MEMORY = 60;
// 保持原来的总量上限，允许常用的大目录也能直接显示上一次完整排序的结果。
const FOLDER_MEMORY_ITEMS = 60_000;
const FOLDER_SNAPSHOT_LIMIT = 10_000;
export type FolderPosition = { key: string; offset: number };
export const folderMemory = new Map<string, { entries: Entry[]; opened?: FolderPosition }>();
export let folderMemoryGeneration = 0;
export function rememberFolder(prefix: string, entries: Entry[]) {
  const opened = folderMemory.get(prefix)?.opened;
  folderMemory.delete(prefix);
  if (entries.length > FOLDER_SNAPSHOT_LIMIT) return;
  folderMemory.set(prefix, { entries, opened });
  let count = 0;
  for (const record of folderMemory.values()) count += record.entries.length;
  while (folderMemory.size > FOLDER_MEMORY || count > FOLDER_MEMORY_ITEMS) {
    const oldest = folderMemory.keys().next().value!;
    count -= folderMemory.get(oldest)!.entries.length;
    folderMemory.delete(oldest);
  }
}
export function folderAffected(event: Event, prefix: string) {
  const detail = (event as CustomEvent<{ folders?: string[]; all?: boolean }>).detail;
  return !detail || detail.all || detail.folders?.some(folder =>
    api.isPrivatePath(folder) === api.isPrivatePath(prefix) && folder.startsWith(prefix));
}

if (typeof window !== "undefined") {
  window.addEventListener("tessera:release-memory", () => folderMemory.clear());
  window.addEventListener("tessera:private-locked", () => {
    folderMemoryGeneration++;
    for (const key of folderMemory.keys()) if (api.isPrivatePath(key)) folderMemory.delete(key);
  });
  for (const event of ["tessera:files-added", "tessera:downloads-completed"]) {
    window.addEventListener(event, change => {
      for (const key of folderMemory.keys()) if (folderAffected(change, key)) folderMemory.delete(key);
    });
  }
  for (const event of ["tessera:logout", "tgdrive:session-expired", "tessera:files-mutated"]) {
    window.addEventListener(event, () => { folderMemoryGeneration++; folderMemory.clear(); });
  }
}
