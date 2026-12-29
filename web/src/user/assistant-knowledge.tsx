/**
 * 助手的知识库选择与引用（docs/assistant-design.md §46）。知识库由宿主提供（目前只有桌面端），网页组件不判断是否桌面端。
 * 引用编号由服务端生成并随工具消息保存，这里只认对话里保存过的编号：模型编造的编号不会变成可点击的来源。
 */
import { createContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import type { ChatMessage, Citation } from "../assistant-api";
import { FileGlyph, getFileKind } from "../files";
import { Icon, IconButton, Menu, toast, type MenuItem } from "../ui";
import { quoteFocus } from "./citation-quote";
import { usePreview } from "./preview-host";
import { openSource, placeLabel } from "./source-link";

export type KnowledgePicker = {
  /** detail：文件数与授权方式。blocked：不允许助手使用时的说明。 */
  only?:boolean; onOnly?:(on:boolean)=>void;
  question?:{text:string; count:number; nonce:number}; onClearQuestion?:()=>void;
  items: { id: string; name: string; readable?:number; total?:number; detail: string; blocked?: string }[];
  selected: string[]; onChange: (ids: string[]) => void; onManage?: () => void;
};

const CITE = "kb:[0-9a-f]{8}";
const GROUP = new RegExp("`?[\\[（(【]?(" + CITE + "(?:[\\s,，、;；`]+" + CITE + ")*)[\\]）)】]?`?", "g");
const EACH = new RegExp(CITE, "g");
export const isCitation = (code: string) => new RegExp(`^${CITE}$`).test(code);
/** GPT 自带的引用标记（不可见字符包着 cite 与编号）。服务端已在接收时换成普通写法，这里处理更新前保存的对话。 */
const MARK = /\ue200([^\ue200\ue201]*)\ue201?/g;
const plainMarks = (text: string) => /[\ue200-\ue20f]/.test(text)
  ? text.replace(MARK, (_all, body: string) => (body.match(EACH) ?? []).map(id => `\`${id}\``).join(" ")).replace(/[\ue200-\ue20f]/g, "") : text;
/** 模型偶尔漏写反引号或把几个编号写在一起，统一成逐个的行内代码。 */
export const citationSource = (raw: string) => citationJoin(plainMarks(raw));
const citationJoin = (text: string) => text.includes("kb:") ? text.replace(GROUP, (_all, ids: string) => ids.match(EACH)!.map(id => `\`${id}\``).join(" ")) : text;
export const citationLabel = (item: Citation) => [item.path.split("/").pop()!, placeLabel(item.path, item)].filter(Boolean).join(" ");
/** 复制回复时把编号换成文件名和位置，粘贴到别处仍能看懂。 */
export const citationPlain = (raw: string, known: Map<string, Citation>) => { const text = plainMarks(raw); return text.includes("kb:")
  ? text.replace(GROUP, (_all, ids: string) => { const names = [...new Set(ids.match(EACH)!.flatMap(id => known.has(id) ? [citationLabel(known.get(id)!)] : []))]; return names.length ? `（${names.join("；")}）` : ""; }) : text; };

export const CitationContext = createContext<Map<string, Citation>>(new Map());
export function useCitations(messages: ChatMessage[]) {
  return useMemo(() => new Map(messages.flatMap(message => message.event?.type === "citations" ? message.event.items.map(item => [item.id, item] as const) : [])), [messages]);
}

/** 停留多久才显示、离开多久才收起：移到卡片上选择文字时不会消失。 */
const SHOW_MS = 300, HIDE_MS = 180, EDGE = 8, GAP = 6;
/** 编号所在段落里、编号之前的文字：用来在原文里找最接近的一句。 */
function claimOf(node: HTMLElement) {
  const block = node.closest("li, p, td, h1, h2, h3, h4, blockquote");
  if (!block) return "";
  const range = document.createRange();
  range.setStart(block, 0); range.setEndBefore(node);
  const text = range.toString();
  // 一段里常有几条结论，只看最近的一句；太短时（如「见」）再往前取。
  const sentences = text.split(/(?<=[。！？!?；;])/).filter(part => part.trim());
  let claim = "";
  while (sentences.length && claim.length < 12) claim = sentences.pop() + claim;
  return claim.slice(-300);
}

/** 悬停或聚焦引用时显示原文，不用打开文件就能核对。 */
function QuoteCard({ item, anchor, id, onEnter, onLeave }: { item: Citation; anchor: HTMLElement; id: string; onEnter: () => void; onLeave: () => void }) {
  const card = useRef<HTMLDivElement>(null), place = placeLabel(item.path, item);
  const quote = useMemo(() => quoteFocus(item.quote ?? "", claimOf(anchor)), [item, anchor]);
  useLayoutEffect(() => {
    const node = card.current;
    if (!node) return;
    const box = anchor.getClientRects()[0] ?? anchor.getBoundingClientRect(), { offsetWidth: width, offsetHeight: height } = node;
    const above = box.top - GAP - height;
    node.style.left = `${Math.round(Math.max(EDGE, Math.min(box.left, innerWidth - width - EDGE)))}px`;
    node.style.top = `${Math.round(above >= EDGE ? above : Math.min(box.bottom + GAP, Math.max(EDGE, innerHeight - height - EDGE)))}px`;
  }, [anchor, quote]);
  return createPortal(<div ref={card} id={id} role="tooltip" className="ai-quote" onPointerEnter={onEnter} onPointerLeave={onLeave}>
    <header><FileGlyph kind={getFileKind(null, item.path)} size={14} /><strong>{item.path.split("/").pop()}</strong>{place && <em>{place}</em>}</header>
    <blockquote>{quote.before}{quote.hit && <mark>{quote.hit}</mark>}{quote.after}</blockquote>
    <footer>{[item.libraries?.join("、"), item.near ? "意思相近" : "", item.partial ? "文件只分析了一部分" : "", "点击引用打开原文"].filter(Boolean).join(" · ")}</footer>
  </div>, (document.fullscreenElement as HTMLElement | null) ?? document.body);
}

export function CitationChip({ item }: { item?: Citation }) {
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  const chip = useRef<HTMLButtonElement>(null), timer = useRef<number | undefined>(undefined), id = useId();
  const [shown, setShown] = useState(false);
  const turn = (on: boolean, wait: number) => { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setShown(on), wait); };
  const close = () => { window.clearTimeout(timer.current); setShown(false); };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!shown) return;
    // 滚动后位置不对，直接收起；在卡片里滚动不算。
    const scroll = (event: Event) => { if (!(event.target instanceof Element && event.target.closest(".ai-quote"))) close(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
    document.addEventListener("scroll", scroll, true); document.addEventListener("keydown", key, true); window.addEventListener("blur", close);
    return () => { document.removeEventListener("scroll", scroll, true); document.removeEventListener("keydown", key, true); window.removeEventListener("blur", close); };
  }, [shown]);
  if (!item) return <span className="ai-cite is-unknown" title="找不到对应的来源：可能在更早的消息里，或不是从知识库查到的"><Icon name="info" size={12} />来源未核对</span>;
  const place = placeLabel(item.path, item), name = item.path.split("/").pop()!;
  const open = async () => {
    setBusy(true);
    try { if ((await openSource(preview, item)).changed) toast.info("这个文件在回答之后更新过，位置可能有变化"); }
    catch (reason) { toast.error(api.errorMessage(reason, "无法打开原文，文件可能已移动或删除")); }
    finally { setBusy(false); }
  };
  const title = ["打开原文", "/"+item.path, place, item.libraries?.join("、"), item.near ? "意思相近" : ""].filter(Boolean).join("\n");
  // 旧对话的引用没有保存原文，仍用普通提示。
  const quoted = !!item.quote;
  return <><button ref={chip} type="button" className="ai-cite" data-cite={place ? item.id : undefined} disabled={busy} title={quoted ? undefined : title} aria-describedby={shown ? id : undefined}
    onPointerEnter={quoted ? event => { if (event.pointerType !== "touch") turn(true, SHOW_MS); } : undefined} onPointerLeave={quoted ? () => turn(false, HIDE_MS) : undefined}
    onFocus={quoted ? event => { if (event.currentTarget.matches(":focus-visible")) turn(true, 0); } : undefined} onBlur={quoted ? () => turn(false, 0) : undefined}
    onClick={() => { close(); void open(); }}>
    <FileGlyph kind={getFileKind(null, item.path)} size={12} /><span>{name}</span>{place && <em>{place}</em>}</button>
    {shown && chip.current && <QuoteCard item={item} anchor={chip.current} id={id} onEnter={() => window.clearTimeout(timer.current)} onLeave={() => turn(false, HIDE_MS)} />}</>;
}

/** 同一回复里再次出现的同一处引用只显示位置，不重复写文件名（在页面上标记，流式输出时跟着更新）。 */
export function useRepeatedCites(text: string, known: Map<string, Citation>) {
  const node = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const seen = new Set<string>();
    for (const chip of node.current?.querySelectorAll<HTMLElement>("[data-cite]") ?? []) {
      const id = chip.dataset.cite!;
      chip.toggleAttribute("data-repeat", seen.has(id));
      seen.add(id);
    }
  }, [text, known]);
  return node;
}

/** 只归纳本轮工具实际给出的引用，不能从当前选库或会话其他轮次推断。 */
export function turnSources(messages:ChatMessage[],answer:string) {
  const ids = new Set(plainMarks(answer).match(/\bkb:[0-9a-f]{8}\b/g) ?? []);
  const files = new Map<string,Map<string,Citation>>();
  for (const message of messages) {
    if (message.role!=="tool" || message.status && message.status!=="ok" || message.event?.type!=="citations") continue;
    for (const item of message.event.items) {
      const key = JSON.stringify([item.path,item.etag]);
      const file = files.get(key) ?? new Map<string,Citation>();
      const previous = file.get(item.id);
      file.set(item.id,{...previous,...item,libraries:[...new Set([...(previous?.libraries ?? []),...(item.libraries ?? [])])]});
      files.set(key,file);
    }
  }
  return [...files].map(([key,file])=>{
    const all = [...file.values()];
    const cited = all.filter(item=>ids.has(item.id) && !item.nameOnly);
    return {key,cited,all,libraries:[...new Set(all.flatMap(item=>item.libraries ?? []))]};
  }).sort((a,b)=>Number(!!b.cited.length)-Number(!!a.cited.length));
}

export function TurnSources({messages,answer}:{messages:ChatMessage[];answer:string}) {
  const [show,setShow] = useState(false);
  const sources = useMemo(()=>turnSources(messages,answer),[messages,answer]);
  if (!sources.length) return null;
  const used = sources.filter(file=>file.cited.length).length;
  return <details className="ai-sources-used" onToggle={event=>setShow(event.currentTarget.open)}>
    <summary>本轮查到 {sources.length} 份资料 · 回答引用 {used} 份</summary>
    {show && sources.map(({key,all,cited,libraries})=><div key={key}>
      <small>{[cited.length ? "回答引用" : "仅检索到", libraries.join("、"),
        all.some(x=>x.selected) && "指定片段", all.some(x=>x.partial) && "部分可读",
        all.every(x=>x.nameOnly) && "仅文件名"].filter(Boolean).join(" · ")}</small>
      {(cited.length ? cited : all.slice(0,1)).map(item=><span key={item.id}><CitationChip item={item}/>{item.near && <small>意思相近</small>}</span>)}
    </div>)}
  </details>;
}

/** 输入框上方的知识库选择。没有知识库时不显示。 */
export function KnowledgeBar({ items, selected, onChange, onManage, suggestions }: KnowledgePicker & {suggestions?:MenuItem[]}) {
  if (!items.length) return null;
  const chosen = items.filter(item => selected.includes(item.id));
  return <div className={`assistant-knowledge${chosen.length ? " is-on" : ""}`}>
    <Menu label="选择知识库" align="start" above className="assistant-knowledge-trigger" items={[
      ...items.map((item, index) => ({ label: item.name, description: item.blocked ?? item.detail, icon: "graduation" as const, checked: selected.includes(item.id), disabled: !!item.blocked,
        heading: index ? undefined : "新增选择从下一轮生效，取消立即生效。查到的原文会发送给模型",
        onSelect: () => onChange(selected.includes(item.id) ? selected.filter(id => id !== item.id) : [...selected, item.id]) })),
      ...(chosen.length && suggestions?.length ? [{label:"根据所选资料提问",icon:"sparkle" as const,divider:true,
        children:suggestions,onSelect:()=>undefined}] : []),
      ...(onManage ? [{ label: "管理知识库", icon: "settings" as const, divider: true, onSelect: onManage }] : []),
    ]}>
      <Icon name="graduation" size={14} /><span>{chosen.length ? chosen.map(item => item.name).join("、") : "使用知识库"}</span><Icon name="chevronDown" size={12} />
    </Menu>
    {chosen.length > 0 && <IconButton icon="x" size="sm" label="不使用知识库" onClick={() => onChange([])} />}
  </div>;
}
