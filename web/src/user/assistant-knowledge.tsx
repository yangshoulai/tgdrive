/**
 * 助手的知识库选择与引用（docs/assistant-design.md §46）。知识库由宿主提供（目前只有桌面端），网页组件不判断是否桌面端。
 * 引用编号由服务端生成并随工具消息保存，这里只认对话里保存过的编号：模型编造的编号不会变成可点击的来源。
 */
import { createContext, useMemo, useState } from "react";
import * as api from "../api";
import type { ChatMessage, Citation } from "../assistant-api";
import { FileGlyph, getFileKind } from "../files";
import { Icon, IconButton, Menu, toast } from "../ui";
import { usePreview } from "./preview-host";
import { openSource, placeLabel } from "./source-link";

export type KnowledgePicker = {
  /** detail：文件数与授权方式。blocked：不允许助手使用时的说明。 */
  items: { id: string; name: string; detail: string; blocked?: string }[];
  selected: string[]; onChange: (ids: string[]) => void; onManage?: () => void;
};

const CITE = "kb:[0-9a-f]{8}";
const GROUP = new RegExp("`?[\\[（(【]?(" + CITE + "(?:[\\s,，、;；`]+" + CITE + ")*)[\\]）)】]?`?", "g");
const EACH = new RegExp(CITE, "g");
export const isCitation = (code: string) => new RegExp(`^${CITE}$`).test(code);
/** 模型偶尔漏写反引号或把几个编号写在一起，统一成逐个的行内代码。 */
export const citationSource = (text: string) => text.includes("kb:") ? text.replace(GROUP, (_all, ids: string) => ids.match(EACH)!.map(id => `\`${id}\``).join(" ")) : text;
export const citationLabel = (item: Citation) => [item.path.split("/").pop()!, placeLabel(item.path, item)].filter(Boolean).join(" ");
/** 复制回复时把编号换成文件名和位置，粘贴到别处仍能看懂。 */
export const citationPlain = (text: string, known: Map<string, Citation>) => text.includes("kb:")
  ? text.replace(GROUP, (_all, ids: string) => { const names = [...new Set(ids.match(EACH)!.flatMap(id => known.has(id) ? [citationLabel(known.get(id)!)] : []))]; return names.length ? `（${names.join("；")}）` : ""; }) : text;

export const CitationContext = createContext<Map<string, Citation>>(new Map());
export function useCitations(messages: ChatMessage[]) {
  return useMemo(() => new Map(messages.flatMap(message => message.event?.type === "citations" ? message.event.items.map(item => [item.id, item] as const) : [])), [messages]);
}

export function CitationChip({ item }: { item?: Citation }) {
  const preview = usePreview();
  const [busy, setBusy] = useState(false);
  if (!item) return <span className="ai-cite is-unknown" title="找不到对应的来源：可能在更早的消息里，或不是从知识库查到的"><Icon name="info" size={12} />来源未核对</span>;
  const place = placeLabel(item.path, item), name = item.path.split("/").pop()!;
  const open = async () => {
    setBusy(true);
    try { if ((await openSource(preview, item)).changed) toast.info("这个文件在回答之后更新过，位置可能有变化"); }
    catch (reason) { toast.error(api.errorMessage(reason, "无法打开原文，文件可能已移动或删除")); }
    finally { setBusy(false); }
  };
  return <button type="button" className="ai-cite" disabled={busy} title={`打开原文\n/${item.path}${place ? `\n${place}` : ""}`} onClick={() => void open()}>
    <FileGlyph kind={getFileKind(null, item.path)} size={12} /><span>{name}</span>{place && <em>{place}</em>}</button>;
}

/** 输入框上方的知识库选择。没有知识库时不显示。 */
export function KnowledgeBar({ items, selected, onChange, onManage }: KnowledgePicker) {
  if (!items.length) return null;
  const chosen = items.filter(item => selected.includes(item.id));
  return <div className={`assistant-knowledge${chosen.length ? " is-on" : ""}`}>
    <Menu label="选择知识库" align="start" above className="assistant-knowledge-trigger" items={[
      ...items.map((item, index) => ({ label: item.name, description: item.blocked ?? item.detail, icon: "graduation" as const, checked: selected.includes(item.id), disabled: !!item.blocked,
        heading: index ? undefined : "回答时只查所选知识库，查到的原文会发送给模型",
        onSelect: () => onChange(selected.includes(item.id) ? selected.filter(id => id !== item.id) : [...selected, item.id]) })),
      ...(onManage ? [{ label: "管理知识库", icon: "settings" as const, divider: true, onSelect: onManage }] : []),
    ]}>
      <Icon name="graduation" size={14} /><span>{chosen.length ? chosen.map(item => item.name).join("、") : "使用知识库"}</span><Icon name="chevronDown" size={12} />
    </Menu>
    {chosen.length > 0 && <IconButton icon="x" size="sm" label="不使用知识库" onClick={() => onChange([])} />}
  </div>;
}
