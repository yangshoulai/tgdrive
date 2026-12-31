/** 视频的字幕全文：搜索任意一句，点击跳到对应时间；没有搜索时跟随播放。沿用播放列表的面板外观，挂在预览舞台上。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clockLabel } from "./media-resume";
import { SECOND_MARK, type Cue } from "./subtitle-merge";
import { Button, Icon, IconButton } from "./ui";

const LIMIT = 500;
const plain = (line: string) => line.replaceAll(SECOND_MARK, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&nbsp;", " ").replaceAll("&amp;", "&");

/** 空格分隔多个关键词，都要命中（与播放列表的搜索一致）。 */
export function findCues(cues: Cue[], query: string): { cue: Cue; index: number }[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = cues.map((cue, index) => ({ cue, index }));
  return terms.length ? rows.filter(({ cue }) => { const text = plain(cue.lines.join("\n")).toLowerCase(); return terms.every(term => text.includes(term)); }) : rows;
}
/** 正在显示的一句；两句之间停在前一句。 */
export function cueAt(cues: Cue[], time: number): number {
  let low = 0, high = cues.length;
  while (low < high) { const middle = (low + high) >> 1; if (cues[middle].start <= time + .05) low = middle + 1; else high = middle; }
  return low - 1;
}

export function TranscriptPanel({ cues, offset, media, onSeek, onClose }: {
  cues: Cue[]; /** 字幕偏移（秒，正数为延后）。 */ offset: number; media: () => HTMLMediaElement | null; onSeek: (time: number) => void; onClose: () => void;
}) {
  const search = useRef<HTMLInputElement>(null), list = useRef<HTMLOListElement>(null);
  const [query, setQuery] = useState(""), [active, setActive] = useState(-1), [browsing, setBrowsing] = useState(false);
  const searching = Boolean(query.trim());
  const found = useMemo(() => findCues(cues, query), [cues, query]);
  // 只列一段：没有搜索时跟着正在播放的一句移动窗口，几千句的字幕也不会一次画出全部。
  const start = searching ? 0 : Math.max(0, Math.min(found.length - LIMIT, Math.floor((active - LIMIT / 2) / 100) * 100));
  const shown = found.slice(start, start + LIMIT);
  useLayoutEffect(() => { search.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const node = media();
    if (!node) return;
    const update = () => setActive(cueAt(cues, node.currentTime - offset));
    update();
    node.addEventListener("timeupdate", update); node.addEventListener("seeked", update);
    return () => { node.removeEventListener("timeupdate", update); node.removeEventListener("seeked", update); };
  }, [cues, offset, media]);
  useLayoutEffect(() => {
    const node = list.current, current = node?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!node || !current || browsing || searching) return;
    node.scrollTop = current.offsetTop - (node.clientHeight - current.offsetHeight) / 2;
  }, [active, browsing, searching, start]);
  return <aside className="preview-playlist-panel preview-transcript" aria-label="字幕全文"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
      event.preventDefault(); event.stopPropagation();
      if (event.repeat) return;
      if (query) { setQuery(""); search.current?.focus({ preventScroll: true }); } else onClose();
    }}>
    <header>
      <div className="preview-playlist-title"><strong>字幕全文</strong>
        <span className="preview-playlist-count">{searching ? `${found.length.toLocaleString()} / ${cues.length.toLocaleString()} 句` : `${cues.length.toLocaleString()} 句`}</span></div>
      <IconButton icon="x" label="收起字幕全文" size="sm" className="preview-playlist-close" onClick={onClose} />
    </header>
    <label className="preview-playlist-search">
      <Icon name="search" size={14} />
      <input ref={search} type="search" placeholder="搜索字幕" aria-label="搜索字幕" value={query} spellCheck={false}
        onChange={event => { setQuery(event.target.value); setBrowsing(false); }}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && searching && found[0]) { event.preventDefault(); onSeek(Math.max(0, found[0].cue.start + offset)); } }} />
      {query && found.length > 0 && <button type="button" aria-label="清除搜索" title="清除搜索" onClick={() => { setQuery(""); search.current?.focus({ preventScroll: true }); }}><Icon name="x" size={14} /></button>}
    </label>
    <ol ref={list} className="preview-playlist-items" aria-label="字幕" onWheel={() => setBrowsing(true)} onTouchMove={() => setBrowsing(true)}>
      {shown.map(({ cue, index }) => <li key={index}>
        <button type="button" className={`preview-track${index === active ? " is-current" : ""}`} aria-current={index === active ? "true" : undefined}
          onClick={() => { onSeek(Math.max(0, cue.start + offset)); setBrowsing(false); }}>
          <span className="preview-transcript-time">{clockLabel(Math.max(0, cue.start + offset))}</span>
          <span className="preview-transcript-text">{cue.lines.map((line, at) => <span key={at} className={line.startsWith(SECOND_MARK) ? "is-second" : undefined}>{plain(line)}</span>)}</span>
        </button>
      </li>)}
      {searching && found.length > LIMIT && <li className="preview-transcript-more">只列出前 {LIMIT} 句，请补充关键词</li>}
      {!shown.length && <li className="preview-playlist-empty"><span role="status">没有匹配的字幕</span><Button size="sm" variant="ghost" onClick={() => { setQuery(""); search.current?.focus({ preventScroll: true }); }}>清除搜索</Button></li>}
    </ol>
    {browsing && !searching && active >= 0 && <button type="button" className="preview-transcript-follow" onClick={() => setBrowsing(false)}><Icon name="fitScreen" size={14} />回到当前句</button>}
  </aside>;
}
