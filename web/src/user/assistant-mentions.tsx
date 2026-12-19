/** 输入框里的 @ 引用：输入 @ 列出当前目录，继续输入在当前目录及其子文件夹中搜索（不超出当前目录）；选中后插入 @/路径，发送时随消息提交。
 * 私密空间（§37）：在私密空间页面列出当前私密目录，或输入「@私密:」在私密空间中搜索（需已解锁）；插入 @私密:/路径。 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { FileVisual, baseName, getFileKind, parentPath, type FileKind } from "../files";
import { Icon } from "../ui";

export type Mention = { key: string; folder: boolean };
/** file：列出或搜索得到的文件记录，用来显示封面和按内容类型判断图标。 */
type Candidate = Mention & { name: string; parent: string; file?: api.FileItem };

const LIMIT = 20;

/** 对象键 → 显示路径：普通文件为 /路径，私密空间为 私密:/路径（与服务端、模型看到的写法一致）。 */
export const mentionLabel = (key: string) => api.isPrivatePath(key) ? PRIVATE_LABEL + "/" + key.slice(api.PRIVATE_PREFIX.length) : "/" + key;
export const PRIVATE_LABEL = "私密:";
const PRIVATE_QUERY = /^私密[:：]\/?/;

/** 列出与搜索的范围：私密空间页面或「@私密:」进入私密空间（需已解锁），否则是普通文件；返回（区域根、当前目录）。 */
function scopeOf(query: string, location: string, privateUnlocked: boolean) {
  const root = privateUnlocked && (PRIVATE_QUERY.test(query) || api.isPrivatePath(location)) ? api.PRIVATE_PREFIX : "";
  const inside = (key: string) => root ? key.startsWith(root) : !key.startsWith(".tgdrive/");
  return { root, inside, folder: inside(location) ? location : root };
}

const candidate = (key: string, folder: boolean, file?: api.FileItem): Candidate => ({ key, folder, name: baseName(key), parent: mentionLabel(parentPath(key)), file });

/** 一组引用的公共上级目录（对象键，"" 表示根目录）：文件取所在目录，文件夹取自身。 */
export function commonFolder(keys: string[]): string {
  const dirs = keys.map(key => key.endsWith("/") ? key : parentPath(key));
  if (!dirs.length) return "";
  let parts = dirs[0].split("/").filter(Boolean);
  for (const dir of dirs.slice(1)) {
    const other = dir.split("/").filter(Boolean);
    let index = 0;
    while (index < parts.length && index < other.length && parts[index] === other[index]) index += 1;
    parts = parts.slice(0, index);
  }
  return parts.length ? parts.join("/") + "/" : "";
}

export function useMentions({ draft, location, enabled, onPick, privateUnlocked = false, fileIcon }: {
  /** location：当前目录的对象键（私密空间页面带私密前缀）。 */
  draft: string; location: string; enabled: boolean;
  /** 私密空间已解锁：可以列出和搜索私密文件。 */
  privateUnlocked?: boolean;
  /** 选中候选后由输入框把 @ 片段替换为 @显示路径。 */
  onPick: (from: number, path: string) => void;
  /** 宿主替换候选项的图标（桌面端用自己的类型图标与封面）；file 为文件记录（文件夹没有），有封面时应显示封面。 */
  fileIcon?: (kind: FileKind, file?: api.FileItem) => ReactNode;
}) {
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [token, setTokenState] = useState<{ query: string; from: number } | null>(null);
  const [items, setItems] = useState<Candidate[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  // Esc 关闭候选后，同一个 @ 片段不再弹出，直到光标离开或片段变化。
  const dismissed = useRef<number | null>(null);
  // 文本里已删掉的引用不再提交。
  const present = mentions.filter(item => draft.includes(`@${mentionLabel(item.key)}`));

  function setToken(next: { query: string; from: number } | null) {
    if (!enabled || !next) { dismissed.current = null; setTokenState(null); return; }
    if (dismissed.current === next.from) return;
    dismissed.current = null;
    setTokenState(current => current?.query === next.query && current?.from === next.from ? current : next);
  }

  useEffect(() => {
    if (!token) { setItems([]); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        // 区域：私密空间页面或「@私密:」前缀进入私密空间（需已解锁），其他情况是普通文件（排除系统区域）。
        if (PRIVATE_QUERY.test(token.query) && !privateUnlocked) { setItems([]); return; }
        const { root, inside, folder } = scopeOf(token.query, location, privateUnlocked);
        const text = token.query.replace(PRIVATE_QUERY, "").trim();
        const query = text.toLowerCase();
        const here = await api.listFiles(folder, null, false, 60, "", controller.signal);
        const folders = here.common_prefixes.filter(inside).map(key => candidate(key, true));
        const files = here.objects.filter(item => !item.key.endsWith("/") && inside(item.key)).map(item => candidate(item.key, false, item));
        let found = [...folders, ...files].filter(item => !query || item.name.toLowerCase().includes(query));
        if (query) {
          // 只在当前目录及其子文件夹里搜索：服务端按 prefix 限定范围，关键词只匹配当前目录之下的相对路径。
          const search = await api.searchFiles(text, "", false, LIMIT, root, "", controller.signal, folder !== root ? folder : "");
          const seen = new Set(found.map(item => item.key));
          found = [...found, ...search.objects.filter(item => !item.key.endsWith("/") && item.key.startsWith(folder) && inside(item.key) && !seen.has(item.key))
            .map(item => candidate(item.key, false, item))];
        }
        if (!controller.signal.aborted) { setItems(found.slice(0, LIMIT)); setActive(0); }
      } catch { if (!controller.signal.aborted) setItems([]); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    }, token.query ? 160 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [token?.query, location, privateUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps

  function choose(item: Candidate) {
    if (!token) return;
    setMentions(current => current.some(value => value.key === item.key) ? current : [...current, { key: item.key, folder: item.folder }]);
    setTokenState(null);
    onPick(token.from, mentionLabel(item.key));
  }

  /** 候选列表打开时接管方向键、回车、Tab 与 Esc；返回 true 表示已处理（并已阻止默认行为）。 */
  function onKey(event: KeyboardEvent) {
    if (!token || event.isComposing) return false;
    const handled = () => { event.preventDefault(); event.stopPropagation(); return true; };
    if (event.key === "Escape") { dismissed.current = token.from; setTokenState(null); return handled(); }
    if (!items.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      setActive(value => (value + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return handled();
    }
    if (event.key === "Enter" || event.key === "Tab") { choose(items[active]); return handled(); }
    return false;
  }

  const currentFolder = scopeOf(token?.query ?? "", location, privateUnlocked).folder;
  const menu = token ? <div className="assistant-mention-menu" role="listbox" aria-label="引用文件或文件夹">
    <div className="assistant-mention-head"><Icon name="at" size={13} /><span>{token.query ? `在 ${mentionLabel(currentFolder)} 中搜索“${token.query.replace(PRIVATE_QUERY, "")}”` : `当前位置 ${mentionLabel(currentFolder)}`}</span><kbd>↑↓</kbd><kbd>Enter</kbd></div>
    {items.length ? items.map((item, index) => <button key={item.key} type="button" role="option" aria-selected={index === active}
      className={`assistant-mention-item${index === active ? " is-active" : ""}`}
      onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActive(index)} onClick={() => choose(item)}>
      {(() => {
        const kind = item.folder ? "folder" : getFileKind(item.file?.content_type ?? null, item.key);
        return fileIcon ? fileIcon(kind, item.file) : <FileVisual kind={kind} src={item.file ? api.fileThumbnail(item.file) : undefined} />;
      })()}
      <span className="assistant-mention-name">{item.name}{item.folder ? "/" : ""}</span>
      {/* 列出当前位置时每项的上级都相同，只在搜索结果里显示所在目录。 */}
      <span className="assistant-mention-path">{token.query ? item.parent : ""}</span>
    </button>) : <p className="assistant-mention-empty">{loading ? "正在查找…" : PRIVATE_QUERY.test(token.query) && !privateUnlocked ? "解锁私密空间后才能引用私密文件"
      : token.query ? "没有匹配的文件" : "这里还没有文件"}</p>}
  </div> : null;

  return { mentions: present, known: mentions, open: token !== null, menu, setToken, onKey, reset: () => { setMentions([]); setTokenState(null); dismissed.current = null; } };
}
