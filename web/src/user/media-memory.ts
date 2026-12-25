/** 桌面工作区持有的媒体库短期记忆：回访时先显示上次内容再刷新。 */
import { useEffect, useMemo, useState } from "react";
import * as api from "../api";

export const MEMORY_MS = 30_000;
export type Snapshot<T> = { value: T; at: number };
export type MediaMemory = {
  folders: Map<string, Snapshot<Awaited<ReturnType<typeof api.libraryFolders>>>>;
  albums: Map<string, Snapshot<Awaited<ReturnType<typeof api.libraryAlbums>>>>;
  playlists: Map<string, Snapshot<api.Playlist[]>>;
  details: Map<string, Snapshot<{ items: api.LibraryItem[]; cursor: string | null }>>;
};

/** 由登录后的工作区持有。换账号或服务器时随宿主卸载，文件变化时旧请求只能写回旧的一份。 */
export function useMediaMemory(revision: number, unlocked: boolean) {
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    const events = [api.FILE_UPDATED_EVENT, api.LIBRARY_UPDATED_EVENT, "tessera:files-mutated", "tessera:files-added",
      "tessera:downloads-completed", "tessera:playlists-changed"];
    const invalidate = () => setChanges(value => value + 1);
    for (const event of events) window.addEventListener(event, invalidate);
    return () => { for (const event of events) window.removeEventListener(event, invalidate); };
  }, []);
  return useMemo<MediaMemory>(() => ({ folders: new Map(), albums: new Map(), playlists: new Map(), details: new Map() }),
    [changes, revision, unlocked]);
}
