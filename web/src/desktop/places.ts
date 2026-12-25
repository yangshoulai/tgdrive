/** 工作区的位置：页面名称、位置的保存与规范化，以及浏览历史和文件夹标签（useWorkspacePlaces）。 */
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { parentPath } from "../files";
import { toast } from "../ui";
import { folderName } from "../user/favorites";
import { folderSync, isMac, smartIndex } from "./native";

export type Section = "files" | "recent" | "starred" | "shared" | "inbox" | "trash" | "private" | "music" | "photos" | "videos" | "books"
  | "uploads" | "downloads" | "archives" | "storage" | "share" | "index" | "knowledge" | "sync";
export type Place = { section: Section; prefix: string };
const HISTORY_LIMIT = 100;
export const TITLES: Record<Section, string> = {
  files: "全部文件", recent: "最近", starred: "收藏", shared: "我的分享", inbox: "收件箱", trash: "回收站", private: "私密空间",
  music: "音乐", photos: "相册", videos: "影视", books: "书籍", uploads: "传输", downloads: "下载任务",
  archives: "压缩与解压", storage: "本机存储", index:"智能索引", knowledge: "知识库", sync: "同步", share: "分享",
};
const PLACE_KEY = "tessera-desktop:place:";
const LEGACY_TABS_KEY = "tessera-desktop:tabs:";

export function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try { const value = localStorage.getItem(key) as T; return allowed.includes(value) ? value : fallback; } catch { return fallback; }
}
export function store(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* 忽略 */ } }

function parsePlace(value: unknown): Place | undefined {
  if (!value || typeof value !== "object" || !("section" in value) || !("prefix" in value)) return;
  if (value.section === "sync" && !folderSync) return;
  if (value.section === "index" && !smartIndex || value.section === "knowledge" && !smartIndex) return;
  if (typeof value.section === "string" && Object.hasOwn(TITLES, value.section) && typeof value.prefix === "string") {
    return { section: value.section as Section, prefix: value.prefix };
  }
}

function restorePlace(owner: string): Place {
  try {
    const current = parsePlace(JSON.parse(localStorage.getItem(PLACE_KEY + owner) ?? "null"));
    if (current) return current;
    // 旧版有多个标签，只继承最近使用的标签所在位置。
    const saved = JSON.parse(localStorage.getItem(LEGACY_TABS_KEY + owner) ?? "null") as { places?: unknown[]; active?: number } | null;
    if (Array.isArray(saved?.places)) {
      const legacy = parsePlace(saved.places[saved.active ?? 0]);
      if (legacy) return legacy;
    }
  } catch { /* 读不出来时打开全部文件 */ }
  return { section: "files", prefix: "" };
}

/**
 * 私密路径只在「私密空间」里打开：从本机存储、传输、最近、搜索、链接等处打开 .tgdrive/private/ 下的位置时转到私密空间
 * （路径导航从「私密空间」开始，不出现 .tgdrive／private）；其他 .tgdrive/ 系统区不可浏览，回到全部文件。
 */
function normalizePlace(place: Place): Place {
  if (place.section === "private") return { section: "private", prefix: api.isPrivatePath(place.prefix) ? place.prefix : api.PRIVATE_PREFIX + place.prefix };
  if (place.section === "files" && api.isPrivatePath(place.prefix)) return { section: "private", prefix: place.prefix };
  if (place.section === "files" && place.prefix.startsWith(".tgdrive/")) return { section: "files", prefix: "" };
  return place;
}

/** 搜索结果优先显示与文件最接近的目录，悬停和读屏仍提供完整路径。 */
export function searchLocation(key: string) {
  const parts = parentPath(key.replace(/\/$/, "")).split("/").filter(Boolean);
  if (parts.length > 4) parts.splice(1, parts.length - 3, "…");
  return parts.length ? parts.join("  ›  ") : "全部文件";
}

/** 当前文件夹显示文件夹名，其余显示页面名。 */
export function placeTitle(place: Place) {
  if ((place.section === "files" || place.section === "private") && place.prefix) {
    const root = place.section === "private" ? api.PRIVATE_PREFIX : "";
    if (place.prefix !== root) return folderName(place.prefix);
  }
  return TITLES[place.section];
}

export function historyTitle(place: Place) {
  return place.section === "private" ? TITLES.private : placeTitle(place);
}

/** 当前位置、前进后退与文件夹标签。标签只保存位置，不保留后台文件列表、选中项或私密目录。 */
export function useWorkspacePlaces(owner: string) {
  const [history, setHistory] = useState(() => ({ entries: [normalizePlace(restorePlace(owner))], index: 0 }));
  const place = history.entries[history.index];
  const back = history.entries[history.index - 1], forward = history.entries[history.index + 1];
  // 仅记住当前工作区的位置。访问历史、私密子目录和分享令牌不写入本机设置。
  const previousPlace = useRef(place);
  const previousPrefix = previousPlace.current.section === place.section ? previousPlace.current.prefix : undefined;
  useEffect(() => {
    previousPlace.current = place;
    const saved = place.section === "private" ? { section: "private", prefix: api.PRIVATE_PREFIX }
      : place.section === "share" ? { section: "files", prefix: "" } : place;
    store(PLACE_KEY + owner, JSON.stringify(saved));
  }, [owner, place]);
  const section = place.section;
  const navigate = useCallback((wanted: Section, prefix = "") => {
    const next = normalizePlace({ section: wanted, prefix });
    setHistory(current => {
      const here = current.entries[current.index];
      if (here.section === next.section && here.prefix === next.prefix) return current;
      // 回退后进入新位置时，放弃原来的前进记录。
      const entries = current.entries.slice(Math.max(0, current.index + 2 - HISTORY_LIMIT), current.index + 1);
      entries.push(next);
      return { entries, index: entries.length - 1 };
    });
  }, []);
  const [tabs, setTabs] = useState({ paths: [""], current: 0 });
  const paths = tabs.paths.map((path,i) => section === "files" && tabs.current === i ? place.prefix : path);
  useEffect(() => {
    if (section !== "files") return;
    setTabs(prev => prev.paths[prev.current] === place.prefix ? prev : { ...prev, paths: prev.paths.map((path,i) => i === prev.current ? place.prefix : path) });
  }, [section, place.prefix]);
  function newTab(path: string) {
    if (api.isPrivatePath(path) || path.startsWith(".tgdrive/") || path && (!path.endsWith("/") ||
        path.startsWith("/") || path.includes("\\") || path.split("/").some(part => part === "." || part === ".."))) return;
    if (paths.length >= 12) { toast.info("最多同时打开 12 个文件夹标签"); return; }
    setTabs({ paths: [...paths,path], current: paths.length });
    navigate("files",path);
  }
  function selectTab(current: number) {
    setTabs({ paths, current });
    navigate("files",paths[current]);
  }
  function closeTab(index: number) {
    if (paths.length < 2) return;
    const next = paths.filter((_,i) => i !== index);
    const current = index < tabs.current ? tabs.current-1 : Math.min(next.length-1,tabs.current);
    setTabs({ paths:next, current });
    if (index === tabs.current) navigate("files",next[current]);
  }
  useEffect(() => {
    const add = (event: Event) => {
      const path = (event as CustomEvent).detail;
      if (typeof path === "string" && ["files","recent","starred"].includes(section)) newTab(path);
    };
    const shortcut = (event: KeyboardEvent) => {
      if (section !== "files" || event.defaultPrevented || event.isComposing || event.altKey || !(isMac ? event.metaKey : event.ctrlKey) ||
        document.querySelector(".modal-backdrop:not(.is-minimized), .menu") || (event.target instanceof HTMLElement && event.target.closest("input,textarea,[contenteditable=true]"))) return;
      if (event.key.toLowerCase() === "t" && !event.shiftKey) { event.preventDefault(); if (!event.repeat) newTab(""); }
      else if (event.key === "Tab" && paths.length>1) { event.preventDefault(); selectTab((tabs.current + (event.shiftKey ? -1 : 1) + paths.length) % paths.length); }
    };
    window.addEventListener("tessera:folder-tab",add);
    document.addEventListener("keydown",shortcut);
    return () => { window.removeEventListener("tessera:folder-tab",add); document.removeEventListener("keydown",shortcut); };
  }, [section, tabs, place.prefix, navigate]);
  const moveHistory = useCallback((step: -1 | 1) => {
    setHistory(current => {
      const index = current.index + step;
      return current.entries[index] ? { ...current, index } : current;
    });
  }, []);
  useEffect(() => {
    // 锁定时相邻私密目录合并成一个解锁入口，前后普通页面仍可访问。
    const locked = () => setHistory(current => {
      if (!current.entries.some(entry => entry.section === "private" && entry.prefix !== api.PRIVATE_PREFIX)) return current;
      const entries: Place[] = [];
      let index = 0;
      current.entries.forEach((entry, i) => {
        if (entry.section !== "private") entries.push(entry);
        else if (entries.at(-1)?.section !== "private") entries.push({ section: "private", prefix: api.PRIVATE_PREFIX });
        if (i === current.index) index = entries.length - 1;
      });
      return { entries, index };
    });
    window.addEventListener("tessera:private-locked", locked);
    return () => window.removeEventListener("tessera:private-locked", locked);
  }, []);
  return { place, section, back, forward, previousPrefix, navigate, moveHistory, paths, tab: tabs.current, newTab, selectTab, closeTab };
}
