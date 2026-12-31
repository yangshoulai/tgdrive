/** 「继续观看」：各台设备上没看完的视频、长音频和书籍，最近看的在前。显示在「最近」与媒体库首页的顶部，没有内容时不占位置。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import * as api from "../api";
import { FileVisual, baseName, getFileKind } from "../files";
import { clockLabel } from "../media-resume";
import { forgetPosition, recordKey } from "../local-records";
import { PROGRESS_EVENT, viewProgress } from "../view-progress";
import { ContextMenu, IconButton, toast, type MenuItem } from "../ui";

const TITLES = { recent: "", videos: "继续观看", music: "继续收听", books: "继续阅读" };

/** 「最近」里可能混有视频、音频和书籍，标题按实际内容写。 */
function stripTitle(view: keyof typeof TITLES, items: api.UnfinishedItem[]) {
  if (TITLES[view]) return TITLES[view];
  const kinds = new Set(items.map(item => getFileKind(item.content_type, item.key)).map(kind => kind === "video" || kind === "audio" ? kind : "book"));
  if (kinds.size > 1) return kinds.has("book") ? "继续观看和阅读" : "继续观看";
  return kinds.has("book") ? "继续阅读" : kinds.has("audio") ? "继续收听" : "继续观看";
}
/** 只有集数的名称（01、第 2 集、E03、S01E02），单看认不出是哪部。 */
const BARE_NUMBER = /^(?:第\s*)?(?:s\d+\s*)?(?:ep?|vol|part|p)?[\s.\-_]*(?:\d{1,4}|[一二三四五六七八九十百]+)\s*[集话話回期章部季卷讲講]?$/i;
/** 卡片标题。名称与别的卡片相同（各部剧的「第一集」）、只有集数，或没有封面可认时，前面加上所在文件夹。 */
export function continueTitles(items: api.UnfinishedItem[]) {
  const plain = items.map(item => item.media?.title || baseName(item.key).replace(/\.[^.]+$/, ""));
  return items.map((item, index) => {
    const folder = item.key.split("/").at(-2);
    return folder && (BARE_NUMBER.test(plain[index].trim()) || plain.indexOf(plain[index]) !== plain.lastIndexOf(plain[index]) || !api.fileThumbnail(item, "grid")) ? `${folder} · ${plain[index]}` : plain[index];
  });
}

export function progressLabel(item: api.UnfinishedItem) {
  const { position, total } = item.progress, kind = getFileKind(item.content_type, item.key);
  if (kind === "video" || kind === "audio") return `剩余 ${clockLabel(Math.max(0, total - position))}`;
  if (kind === "pdf") return `第 ${Math.round(position)}／${Math.round(total)} 页`;
  return `读到 ${Math.round(position / total * 100)}%`;
}

const CARD = 176, GAP = 16;
/** 按宽度算出一屏放几张完整的卡片，以及两侧还有没有内容。触控板、触屏仍可直接滑动，按钮一次翻一屏。 */
function usePages(count: number) {
  const list = useRef<HTMLUListElement>(null);
  const [columns, setColumns] = useState(4), [edge, setEdge] = useState({ start: true, end: true });
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const measure = () => {
      setColumns(Math.max(2, Math.floor((node.clientWidth - 10 + GAP) / (CARD + GAP))));
      const next = { start: node.scrollLeft <= 1, end: node.scrollLeft + node.clientWidth >= node.scrollWidth - 1 };
      setEdge(old => old.start === next.start && old.end === next.end ? old : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener("scroll", measure, { passive: true });
    return () => { observer.disconnect(); node.removeEventListener("scroll", measure); };
  }, [count, columns]);
  const turn = (direction: 1 | -1) => {
    const node = list.current, first = node?.querySelector<HTMLElement>("li");
    if (!node || !first) return;
    node.scrollBy({ left: direction * columns * (first.offsetWidth + GAP), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  return { list, columns, edge, turn };
}

export function ContinueStrip({ view, onOpen, menu }: { view: keyof typeof TITLES; onOpen: (file: api.UnfinishedItem, list: api.UnfinishedItem[]) => void; menu?: (file: api.UnfinishedItem) => MenuItem[] }) {
  const [items, setItems] = useState<api.UnfinishedItem[]>([]);
  const [context, setContext] = useState<{ item: api.UnfinishedItem; x: number; y: number } | null>(null);
  const load = useCallback((signal?: AbortSignal) => {
    // 旧版服务器没有这个接口，或暂时连不上时保留原来的内容。
    void api.unfinished(view, signal).then(list => setItems(list.filter(item => !viewProgress.cleared(recordKey(api.currentBucket(), item.etag))))).catch(() => undefined);
  }, [view]);
  useEffect(() => {
    const controller = new AbortController();
    setItems([]); load(controller.signal);
    const refresh = () => load(controller.signal);
    // 视频在独立窗口播放、或在另一台设备上看过之后，回到这里时更新。
    window.addEventListener(PROGRESS_EVENT, refresh); window.addEventListener("focus", refresh);
    return () => { controller.abort(); window.removeEventListener(PROGRESS_EVENT, refresh); window.removeEventListener("focus", refresh); };
  }, [load]);
  const pages = usePages(items.length);
  if (!items.length) return null;
  const remove = (item: api.UnfinishedItem) => {
    setItems(list => list.filter(other => other !== item));
    // 本机与服务器都清掉，下次打开从头开始。与播放器走同一条路：断网时留在待发送清单里，联网后补发。
    const key = recordKey(api.currentBucket(), item.etag), { position, total } = item.progress;
    forgetPosition(key);
    viewProgress.record(key, 0, total, true);
    toast.success("已移除，下次从头开始", { label: "撤销", onClick: () => { viewProgress.record(key, position, total, true); setItems(list => list.includes(item) ? list : items); } });
  };
  const names = continueTitles(items), title = stripTitle(view, items);
  return <section className="continue-strip" aria-label={title}>
    <header><h2>{title}</h2>
      {!(pages.edge.start && pages.edge.end) && <span className="continue-pages">
        <IconButton icon="chevronLeft" size="sm" label="上一页" disabled={pages.edge.start} onClick={() => pages.turn(-1)} />
        <IconButton icon="chevronRight" size="sm" label="下一页" disabled={pages.edge.end} onClick={() => pages.turn(1)} />
      </span>}</header>
    <ul ref={pages.list} style={{ "--continue-columns": pages.columns } as CSSProperties}>{items.map((item, index) => {
      const name = names[index], kind = getFileKind(item.content_type, item.key);
      return <li key={item.key} className={`is-${kind}`}>
        <button type="button" className="continue-card" title={item.key} onClick={() => onOpen(item, items)}
          onContextMenu={event => { event.preventDefault(); setContext({ item, x: event.clientX, y: event.clientY }); }}>
          <span className="continue-cover"><FileVisual kind={kind} src={api.fileThumbnail(item, "grid")} size="lg" />
            <i aria-hidden="true"><b style={{ width: `${Math.min(100, item.progress.position / item.progress.total * 100)}%` }} /></i></span>
          <strong>{name}</strong><span>{progressLabel(item)}</span>
        </button>
        <IconButton icon="x" size="sm" className="continue-remove" label={`移除 ${name} 并从头开始`} onClick={() => remove(item)} />
      </li>;
    })}</ul>
    {context && <ContextMenu label={baseName(context.item.key)} x={context.x} y={context.y} onClose={() => setContext(null)}
      items={[...(menu?.(context.item) ?? []), { label: "移除并从头开始", icon: "x", divider: Boolean(menu), onSelect: () => remove(context.item) }]} />}
  </section>;
}
