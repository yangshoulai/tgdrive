/** 「继续观看」：各台设备上没看完的视频、长音频和书籍，最近看的在前。显示在「最近」与媒体库首页的顶部，没有内容时不占位置。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { FileVisual, baseName, getFileKind } from "../files";
import { clockLabel } from "../media-resume";
import { PROGRESS_EVENT } from "../view-progress";
import { ContextMenu, IconButton, toast, type MenuItem } from "../ui";

const TITLES = { recent: "继续观看", videos: "继续观看", music: "继续收听", books: "继续阅读" };

export function progressLabel(item: api.UnfinishedItem) {
  const { position, total } = item.progress, kind = getFileKind(item.content_type, item.key);
  if (kind === "video" || kind === "audio") return `剩余 ${clockLabel(Math.max(0, total - position))}`;
  if (kind === "pdf") return `第 ${Math.round(position)}／${Math.round(total)} 页`;
  return `读到 ${Math.round(position / total * 100)}%`;
}

export function ContinueStrip({ view, onOpen, menu }: { view: keyof typeof TITLES; onOpen: (file: api.UnfinishedItem, list: api.UnfinishedItem[]) => void; menu?: (file: api.UnfinishedItem) => MenuItem[] }) {
  const [items, setItems] = useState<api.UnfinishedItem[]>([]);
  const [context, setContext] = useState<{ item: api.UnfinishedItem; x: number; y: number } | null>(null);
  const load = useCallback((signal?: AbortSignal) => {
    // 旧版服务器没有这个接口，或暂时连不上时保留原来的内容。
    void api.unfinished(view, signal).then(setItems).catch(() => undefined);
  }, [view]);
  useEffect(() => {
    const controller = new AbortController();
    setItems([]); load(controller.signal);
    const refresh = () => load(controller.signal);
    // 视频在独立窗口播放、或在另一台设备上看过之后，回到这里时更新。
    window.addEventListener(PROGRESS_EVENT, refresh); window.addEventListener("focus", refresh);
    return () => { controller.abort(); window.removeEventListener(PROGRESS_EVENT, refresh); window.removeEventListener("focus", refresh); };
  }, [load]);
  if (!items.length) return null;
  const remove = (item: api.UnfinishedItem) => {
    setItems(list => list.filter(other => other !== item));
    // 本机与服务器都清掉；下次打开从头开始。
    void api.saveViewProgress([{ etag: item.etag, position: 0, total: item.progress.total, age: 0 }])
      .then(() => window.dispatchEvent(new Event(PROGRESS_EVENT)), reason => { toast.error(api.errorMessage(reason, "没有移除，请稍后重试")); load(); });
  };
  return <section className="continue-strip" aria-label={TITLES[view]}>
    <h2>{TITLES[view]}</h2>
    <ul>{items.map(item => {
      const name = item.media?.title || baseName(item.key).replace(/\.[^.]+$/, ""), kind = getFileKind(item.content_type, item.key);
      return <li key={item.key} className={`is-${kind}`}>
        <button type="button" className="continue-card" title={item.key} onClick={() => onOpen(item, items)}
          onContextMenu={event => { event.preventDefault(); setContext({ item, x: event.clientX, y: event.clientY }); }}>
          <span className="continue-cover"><FileVisual kind={kind} src={api.fileThumbnail(item, "grid")} size="lg" />
            <i aria-hidden="true"><b style={{ width: `${Math.min(100, item.progress.position / item.progress.total * 100)}%` }} /></i></span>
          <strong>{name}</strong><span>{progressLabel(item)}</span>
        </button>
        <IconButton icon="x" size="sm" className="continue-remove" label={`把 ${name} 从${TITLES[view]}移除`} onClick={() => remove(item)} />
      </li>;
    })}</ul>
    {context && <ContextMenu label={baseName(context.item.key)} x={context.x} y={context.y} onClose={() => setContext(null)}
      items={[...(menu?.(context.item) ?? []), { label: "移除并从头开始", icon: "x", divider: Boolean(menu), onSelect: () => remove(context.item) }]} />}
  </section>;
}
