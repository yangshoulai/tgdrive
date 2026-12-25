import { useEffect, useRef, type RefObject } from "react";
import { Icon } from "../ui";
import { baseName, shareHasExpired } from "../files";
import { taskType, TRANSFER_TYPES } from "./task-batch";
import { isMac } from "./native";
import type { Entry } from "./file-entries";

export const emptyFilter = { query: "", types: [] as string[], shared: false };
type Filter = typeof emptyFilter;

export function filterDirectory(entries: Entry[], filter: Filter) {
  const query = filter.query.trim().toLowerCase();
  const { types, shared } = filter;
  if (!query && !types.length && !shared) return entries;
  return entries.filter(entry => {
    if (query && !baseName(entry.key).toLowerCase().includes(query)) return false;
    if (shared) {
      const item = entry.kind === "folder" ? entry.share : entry.file;
      if (!item?.public_token || shareHasExpired(item)) return false;
    }
    if (!types.length) return true;
    if (entry.kind === "folder") return types.includes("folder");
    return types.includes("file") || types.includes(taskType(entry.key, entry.file.content_type));
  });
}

export function useFilterShortcut(enabled: boolean, setOpen: (open: boolean) => void) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!enabled) return;
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey || !(isMac ? event.metaKey : event.ctrlKey)
        || event.key.toLowerCase() !== "f" || document.querySelector(".modal-backdrop:not(.is-minimized), .menu")) return;
      if (event.target !== input.current && event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest("input, textarea, select, [role=textbox], [role=dialog]"))) return;
      event.preventDefault();
      if (input.current) { input.current.focus(); input.current.select(); }
      else setOpen(true);
    };
    document.addEventListener("keydown", find);
    return () => document.removeEventListener("keydown", find);
  }, [enabled, setOpen]);
  return input;
}

const options = { file: "文件", ...TRANSFER_TYPES };
export function DirectoryFilter({ value, change, close, focusList, input, canShare, count, total }: {
  value: Filter; change: (next: Filter) => void; close: () => void; focusList: () => void;
  input: RefObject<HTMLInputElement>; canShare: boolean; count?: number; total: number;
}) {
  const { types, query, shared } = value;
  const toggle = (type: string) => {
    // 「文件」概括所有文件类型，选具体类型后自动改用具体范围。
    const next = types.includes(type) ? types.filter(item => item !== type)
      : type === "file" ? ["file"] : [...types.filter(item => item !== "file"), type];
    change({ ...value, types: next });
  };
  return <div className="dk-directory-filter" role="search" aria-label="筛选当前目录" onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); close(); }
    else if (event.key === "Enter" && event.target === input.current) { event.preventDefault(); focusList(); }
  }}>
    <label className="dk-task-search"><Icon name="search" size={14} />
      <input ref={input} autoFocus aria-label="按名称或扩展名筛选" placeholder="筛选当前文件夹" value={query}
        onChange={event => change({ ...value, query: event.target.value })} />
      {count !== undefined && <span className="dk-filter-result" role="status">{count} / {total}</span>}
    </label>
    <div className="dk-directory-types" role="group" aria-label="文件类型（可多选）">
      <button type="button" aria-pressed={!types.length} onClick={() => change({ ...value, types: [] })}>全部</button>
      {Object.entries(options).map(([type, label]) => <button type="button" key={type} aria-pressed={types.includes(type)}
        onClick={() => toggle(type)}>{types.includes(type) && <Icon name="check" size={12} />}{label}</button>)}
    </div>
    {canShare && <button type="button" className="dk-directory-shared" aria-pressed={shared} onClick={() => change({ ...value, shared: !shared })}>已分享</button>}
    <button type="button" className="dk-directory-reset" disabled={!query && !types.length && !shared}
      onClick={() => { change(emptyFilter); input.current?.focus(); }}>清除筛选</button>
    <button type="button" className="dk-icon-button" aria-label="关闭筛选" title="关闭筛选（Esc）" onClick={close}><Icon name="x" size={14} /></button>
  </div>;
}
