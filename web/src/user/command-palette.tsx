/** 命令面板（⌘K／Ctrl+K）：跳转到任意页面与收藏的文件夹、按名称查找文件并直接打开，以及常用操作。
 * 列表上下键选择、回车执行、Esc 关闭；搜索只在普通文件中进行（私密空间请在私密页面内搜索）。 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { FileVisual, baseName, canPreview, getFileKind, parentPath } from "../files";
import { Button, Icon, IS_MAC, lockPageScroll, type IconName } from "../ui";
import { usePreview } from "./preview-host";

export type Command = { id: string; label: string; group: string; icon: IconName; run: () => void; hint?: string; keywords?: string };
type Visual = { icon: ReactNode; name: ReactNode; location: ReactNode };
type Entry = Command & { file?: api.FileItem; visual?: Visual; folder?: string };
/** 按内容找到的文件（桌面端的智能索引）。hint 是读屏文字，visual 是显示内容。 */
export type ContentResult = { key: string; name: string; hint: string; visual: Visual; run: () => void };

const SEARCH_LIMIT = 8;
const DEFAULT_COMMANDS = ["act:upload", "nav:files", "nav:recent", "act:account"];

/** 全局快捷键：⌘K／Ctrl+K 切换面板。输入法组合中、或已有其他对话框在最上层时不打开。 */
export function useCommandPaletteShortcut(enabled: boolean, toggle: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(IS_MAC ? event.metaKey : event.ctrlKey)) return;
      if (event.key.toLowerCase() !== "k") return;
      if (!document.querySelector(".command-palette") && document.querySelector(".modal-backdrop:not(.is-minimized), .sidebar[aria-modal='true']")) return;
      event.preventDefault();
      if (!event.repeat) toggle();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [enabled, toggle]);
}

const matches = (command: Command, terms: string[]) => {
  const text = `${command.label} ${command.group} ${command.hint ?? ""} ${command.keywords ?? ""}`.toLowerCase();
  return terms.every(term => text.includes(term));
};

export function CommandPalette({ commands, preferredIds = DEFAULT_COMMANDS, showAllByDefault = false, showCloseButton = true, fileResult, contentSearch, onMoreContent, locationModifier = IS_MAC ? "⌘" : "Ctrl", onClose, onOpenFolder }: {
  commands: Command[]; preferredIds?: readonly string[]; showAllByDefault?: boolean; showCloseButton?: boolean;
  locationModifier?: "⌘" | "Ctrl";
  fileResult?: (file: api.FileItem, name: string) => Visual;
  /** 给出时多一组「内容匹配」，与按名称查找互不等待；失败时只是不显示。 */
  contentSearch?: (query: string) => Promise<ContentResult[]>; onMoreContent?: (query: string) => void;
  onClose: () => void; onOpenFolder: (prefix: string) => void;
}) {
  const preview = usePreview();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null), dialog = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<api.FileItem[]>([]);
  const [search, setSearch] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [contents, setContents] = useState<ContentResult[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [allCommands, setAllCommands] = useState(false);
  const [activeId, setActiveId] = useState("");
  const text = query.trim();
  useEffect(() => {
    const unlock = lockPageScroll();
    const previous = document.activeElement as HTMLElement | null;
    // 触屏先聚焦面板，选择常用项时软键盘不会挡住结果。
    const focus = window.matchMedia("(max-width: 640px), (pointer: coarse)").matches ? dialog.current : input.current;
    focus?.focus({ preventScroll: true });
    return () => { unlock(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  // 输入停顿 200 ms 后查找文件；新输入会取消上一次请求。
  useEffect(() => {
    setFiles([]);
    if (!text) { setSearch("idle"); return; }
    const controller = new AbortController();
    setSearch("loading");
    const timer = window.setTimeout(() => {
      void api.searchFiles(text, "", false, SEARCH_LIMIT, "", "", controller.signal)
        .then(page => {
          if (controller.signal.aborted) return;
          setFiles(page.objects.slice(0, SEARCH_LIMIT));
          setSearch("ready");
        })
        .catch(() => { if (!controller.signal.aborted) setSearch("error"); });
    }, 200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [text, attempt]);
  // 单个字命中太多，从两个字开始按内容查找。
  useEffect(() => {
    setContents([]);
    if (!contentSearch || text.length < 2) return;
    let live = true;
    const timer = window.setTimeout(() => void contentSearch(text).then(items => { if (live) setContents(items); }, () => undefined), 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [text, contentSearch]);
  const openFile = (file: api.FileItem) => {
    const kind = getFileKind(file.content_type, file.key);
    if (!canPreview(kind, file.key, file.content_type)) { onOpenFolder(parentPath(file.key)); return; }
    preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: [file], poster: api.fileThumbnail(file, "poster"), grid: api.fileThumbnail(file, "grid"), thumbnail: api.fileThumbnail(file) });
  };
  const terms = text.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = terms.length ? commands.filter(command => matches(command, terms)) : commands;
  const pageCommand = (command: Command) => /^(nav|fav):/.test(command.id);
  const commandLimit = terms.length ? SEARCH_LIMIT : shown.length;
  const common = [...new Set([...preferredIds, ...DEFAULT_COMMANDS])]
    .flatMap(id => commands.find(command => command.id === id) ?? []).slice(0, 4);
  const found: Entry[] = files.map(file => {
    const folder = file.key.endsWith("/"), path = file.key.replace(/\/$/, ""), parent = parentPath(path);
    return { id: `file:${file.key}`, label: baseName(path) || file.key, group: "文件", icon: folder ? "folder" : "file",
      hint: parent ? `/${parent}` : "我的文件", file, run: () => folder ? onOpenFolder(file.key) : openFile(file) };
  });
  const inside: Entry[] = !contentSearch || text.length < 2 ? [] : [
    ...contents.filter(item => !files.some(file => file.key === item.key)).map(item => ({ id: `content:${item.key}`, label: item.name, group: "内容匹配", icon: "file" as const,
      hint: item.hint, visual: item.visual, folder: parentPath(item.key), run: item.run })),
    ...(onMoreContent ? [{ id: "content-more", label: `在智能索引里搜索「${text}」`, group: "内容匹配", icon: "search" as const, run: () => onMoreContent(text) }] : []),
  ];
  const pages = { label: "页面与文件夹", entries: shown.filter(pageCommand).slice(0, commandLimit) };
  const operations = { label: "操作", entries: shown.filter(command => !pageCommand(command)).slice(0, commandLimit) };
  const groups: { label: string; entries: Entry[] }[] = text || allCommands || showAllByDefault ? [
    { label: "文件", entries: found },
    { label: "内容匹配", entries: inside },
    ...(showAllByDefault && !text ? [operations, pages] : [pages, operations]),
  ] : [{ label: "常用", entries: common }];
  const entries = groups.flatMap(group => group.entries);
  const active = Math.max(0, entries.findIndex(entry => entry.id === activeId));
  const activeEntry = entries[active];
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeEntry?.id]);
  const run = (entry: Entry | undefined) => {
    if (!entry) return;
    onClose();
    // 先关闭面板再执行，执行时打开的预览或对话框不会被面板的焦点恢复抢走。
    window.setTimeout(entry.run, 0);
  };
  /** 文件和内容匹配所在的文件夹；其他项没有。 */
  const folderOf = (entry: Entry | undefined) => !fileResult || !entry ? undefined : entry.folder ?? (entry.file && !entry.file.key.endsWith("/") ? parentPath(entry.file.key) : undefined);
  const activeFolder = folderOf(activeEntry);
  const openLocation = (folder: string) => {
    onClose();
    window.setTimeout(() => onOpenFolder(folder), 0);
  };
  const changeQuery = (value: string) => {
    if (value.trim() !== text) { setFiles([]); setActiveId(""); setSearch(value.trim() ? "loading" : "idle"); }
    setQuery(value);
  };
  const retry = () => { setSearch("loading"); setAttempt(value => value + 1); input.current?.focus({ preventScroll: true }); };
  return createPortal(<div className="modal-backdrop command-palette-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget) {
      event.preventDefault();
      onClose();
    }
  }}>
    <div ref={dialog} className="command-palette" role="dialog" aria-modal="true" aria-label="命令面板" tabIndex={-1}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
        else if (event.key === "Tab") {
          const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("input, button:not([disabled])")];
          const index = controls.indexOf(document.activeElement as HTMLElement);
          if (index < 0 || (event.shiftKey ? index === 0 : index === controls.length - 1)) {
            event.preventDefault();
            (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
          }
        } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && entries.length && (event.target === input.current || event.target === dialog.current)) {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          setActiveId(entries[(active + step + entries.length) % entries.length].id);
        } else if (event.key === "Enter" && (event.target === input.current || event.target === dialog.current)) {
          event.preventDefault();
          if (activeFolder !== undefined && (event.metaKey || event.ctrlKey)) openLocation(activeFolder);
          else run(activeEntry);
        }
      }}>
      <header className="command-palette-search">
        <label>
          <Icon name="search" size={18} />
          <input ref={input} value={query} onChange={event => changeQuery(event.target.value)} placeholder={contentSearch ? "查找文件、文件内容、页面和操作…" : "查找文件、页面和操作…"} aria-label="搜索命令或文件" enterKeyHint="go"
            role="combobox" aria-expanded="true" aria-controls={listId}
            aria-keyshortcuts={fileResult ? "Control+Enter Meta+Enter" : undefined} aria-activedescendant={activeEntry ? `${listId}-${active}` : undefined} spellCheck={false} />
        </label>
        {!showCloseButton && query && <button type="button" className="command-palette-clear" aria-label="清空搜索" title="清空搜索"
          onClick={() => { changeQuery(""); input.current?.focus({ preventScroll: true }); }}><Icon name="x" size={15} /></button>}
        {showCloseButton && <button type="button" className="command-palette-close" aria-label="关闭命令面板" onClick={onClose}>
          <Icon name="x" size={18} /><kbd aria-hidden="true">Esc</kbd>
        </button>}
      </header>
      <div className="command-palette-scroll">
        {search === "loading" && <div className="command-palette-state" role="status"><span className="spinner" aria-hidden="true" />正在查找文件…</div>}
        {search === "error" && <div className="command-palette-state is-error"><span role="alert">文件搜索暂不可用。{entries.length > 0 && "仍可使用下方的页面和操作。"}</span><Button size="sm" onClick={retry}>重试</Button></div>}
        <div ref={list} id={listId} role="listbox" aria-label="命令与文件结果">
          {groups.map(group => group.entries.length > 0 && <div role="group" aria-label={group.label} key={group.label}>
            <div className="command-palette-group" aria-hidden="true">{group.label}</div>
            {group.entries.map(entry => {
              const index = entries.indexOf(entry);
              const file = entry.file;
              const visual = entry.visual ?? (file && fileResult?.(file, entry.label)), folder = folderOf(entry);
              return <div key={entry.id} id={`${listId}-${index}`} role="option" aria-selected={index === active} aria-label={entry.label}
                aria-describedby={entry.hint ? `${listId}-hint-${index}` : undefined}
                className={`command-palette-item${index === active ? " is-active" : ""}${entry.file || entry.visual ? " is-file" : ""}${entry.visual ? " is-content" : ""}`}
                onPointerMove={event => { if (event.pointerType === "mouse" && index !== active) setActiveId(entry.id); }} onClick={() => run(entry)}>
                <span className="command-palette-icon">{visual?.icon ?? (entry.file && !entry.file.key.endsWith("/")
                  ? <FileVisual kind={getFileKind(entry.file.content_type, entry.file.key)} src={api.fileThumbnail(entry.file)} size="md" />
                  : <Icon name={entry.icon} size={16} />)}</span>
                <span className="command-palette-copy">
                  <span className="command-palette-label" title={entry.label}>{visual?.name ?? entry.label}</span>
                  {entry.hint && <span className="command-palette-hint" id={`${listId}-hint-${index}`} title={entry.hint}>{visual ? <><bdi dir="ltr" aria-hidden="true">{visual.location}</bdi><span className="sr-only">{entry.hint}</span></> : entry.hint}</span>}
                </span>
                {visual && folder !== undefined && <span className="command-palette-location" aria-hidden="true"
                  title="打开所在文件夹" onClick={event => { event.stopPropagation(); openLocation(folder); }}>
                  <Icon name="folder" size={16} />
                </span>}
              </div>;
            })}
          </div>)}
        </div>
        {text && search === "ready" && !entries.length && <p className="command-palette-state" role="status">没有匹配结果，请换个关键词。</p>}
      </div>
      <footer className="command-palette-footer">
        <div className="command-palette-keys">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>↵</kbd> {(activeEntry?.file || activeEntry?.visual) && fileResult ? "打开" : "执行"}</span>
          {activeFolder !== undefined && <span>
            <kbd>{locationModifier}</kbd><kbd>↵</kbd> 打开所在文件夹
          </span>}
        </div>
        {!showCloseButton && <button type="button" className="command-palette-dismiss" onClick={onClose} aria-label="关闭命令面板">
          <kbd>Esc</kbd> 关闭
        </button>}
        {!text && !showAllByDefault && <Button size="sm" variant="ghost" onClick={() => { setAllCommands(value => !value); setActiveId(""); }}>{allCommands ? "返回常用" : "查看所有命令"}</Button>}
      </footer>
    </div>
  </div>, document.body);
}
