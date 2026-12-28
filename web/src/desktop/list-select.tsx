/**
 * 回收站、分享列表的选择（desktop/DESIGN.md「列表」）：单击只选这一项，⌘（Windows 为 Ctrl）单击追加或取消，
 * Shift 单击从锚点选一段；勾选框切换单项（Shift 点勾选框选一段），表头勾选框全选；⌘A 全选，Esc 取消，
 * 方向键移动选中，Shift+方向键从锚点扩展，空格切换当前项。
 * 操作作用于已选项目，没有已选时作用于键盘位置上的那一项。回收站、我的分享等列表页共用。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Checkbox } from "../ui";
import { platform } from "./native";
import { useEscapeSelection } from "../escape-selection";

/** 勾选列（与网页端的勾选列一致）：点选框多选，不影响其他已选项目，也不触发行的点按。 */
export function SelectCheck({ selected, name, onToggle }: { selected: boolean; name: string; onToggle: (range: boolean) => void }) {
  const shift = useRef(false);
  return <span className="dk-check" onMouseDown={event => { event.stopPropagation(); shift.current = event.shiftKey; }} onDoubleClick={event => event.stopPropagation()}>
    <Checkbox checked={selected} label={`选择 ${name}`} onChange={() => { onToggle(shift.current); shift.current = false; }} />
  </span>;
}

export function useListSelection<T>(items: T[], idOf: (item: T) => string) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [lead, setLead] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const ids = useMemo(() => items.map(idOf), [items]); // eslint-disable-line react-hooks/exhaustive-deps
  const position = useMemo(() => new Map(ids.map((id, index) => [id, index])), [ids]);

  // 列表刷新后去掉已不在列表里的选择与位置。
  useEffect(() => {
    setSelected(current => {
      if (!current.size) return current;
      const next = new Set([...current].filter(id => position.has(id)));
      return next.size === current.size ? current : next;
    });
    setLead(current => current && position.has(current) ? current : null);
    setAnchor(current => current && position.has(current) ? current : null);
  }, [position]);

  const chosen = useMemo(() => items.filter(item => selected.has(idOf(item))), [items, selected]); // eslint-disable-line react-hooks/exhaustive-deps
  const leadItem = lead !== null && position.has(lead) ? items[position.get(lead)!] : null;
  /** 操作对象：已选项目；没有已选时是键盘位置上的那一项。 */
  const targets = chosen.length ? chosen : leadItem ? [leadItem] : [];

  function range(to: string, additive = true) {
    const from = anchor ?? lead ?? to;
    setAnchor(from);
    const [a, b] = [position.get(from) ?? 0, position.get(to) ?? 0].sort((x, y) => x - y);
    setSelected(current => new Set(additive ? [...current, ...ids.slice(a, b + 1)] : ids.slice(a, b + 1)));
    setLead(to);
  }
  function only(id: string) { setSelected(new Set([id])); setLead(id); setAnchor(id); }
  // 在多选中的已选项目上按下时先不收缩，松开时（click）才改为只选它，以便拖动或右键整组。
  const pending = useRef<string | null>(null);
  /** 行的 mousedown（左键）。 */
  function click(id: string, event: MouseEvent) {
    pending.current = null;
    if (platform === "mac" ? event.metaKey : event.ctrlKey) { toggle(id); return; }
    if (event.shiftKey && (anchor ?? lead) !== null && position.has((anchor ?? lead)!)) { range(id, false); return; }
    if (selected.has(id) && selected.size > 1) { pending.current = id; setLead(id); return; }
    only(id);
  }
  /** 行的 click：配合 click 收缩多选。 */
  function release(id: string, event: MouseEvent) {
    if (pending.current !== id) return;
    pending.current = null;
    if (!event.shiftKey && !event.metaKey && !event.ctrlKey) only(id);
  }
  function toggle(id: string, extend = false) {
    if (extend && anchor && position.has(anchor)) { range(id); return; }
    setSelected(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
    setLead(id); setAnchor(id);
  }
  function clear() { pending.current = null; setSelected(new Set()); setLead(null); setAnchor(null); }
  // 焦点不在列表里（点过工具栏等）时，Esc 同样取消选择。
  useEscapeSelection(selected.size > 0, clear);
  function selectAll(on: boolean) { if (on) setSelected(new Set(ids)); else clear(); }
  function focus(id: string) { setLead(id); setAnchor(id); }

  /** 通用按键：返回 true 表示已处理。scrollTo 用于把新位置滚入可见范围。 */
  function keys(event: KeyboardEvent, scrollTo: (id: string, index: number) => void) {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "a") { event.preventDefault(); selectAll(true); return true; }
    if (event.key === "Escape") { clear(); return true; }
    if (event.key === " " && leadItem) { event.preventDefault(); toggle(lead!); return true; }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && !mod && ids.length) {
      event.preventDefault();
      const at = lead !== null ? position.get(lead) ?? -1 : -1;
      const index = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1
        : Math.min(ids.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
      const next = ids[index];
      if (event.shiftKey) range(next, false); else only(next);
      scrollTo(next, index);
      return true;
    }
    return false;
  }

  /** 表头的全选勾选框。 */
  const header = <Checkbox checked={ids.length > 0 && selected.size === ids.length} indeterminate={selected.size > 0 && selected.size < ids.length}
    label="选择全部" onChange={value => selectAll(value)} />;

  const activeIndex = lead === null ? -1 : position.get(lead) ?? -1;
  const menuTarget = lead !== null && selected.has(lead) ? leadItem : targets[0] ?? null;
  return { selected, chosen, lead, leadItem, activeIndex, menuTarget, targets, toggle, clear, selectAll, focus, click, release, keys, header };
}

/** 列表的按键是否由列表处理：焦点在列表本身，或在列表里的勾选框上（点过全选或某行的勾选框后焦点停在勾选框），
 * 勾选框上只接管 Esc 与 ⌘A，空格等仍由勾选框自己处理。Esc 之后把焦点还给列表，后续方向键照常可用。 */
export function listKeyTarget(event: { target: EventTarget | null; key: string; metaKey: boolean; ctrlKey: boolean }, surface: HTMLElement | null): boolean {
  if (!surface) return false;
  if (event.target === surface) return true;
  const box = event.target instanceof HTMLInputElement && event.target.type === "checkbox" && surface.contains(event.target);
  const listKey = event.key === "Escape" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a");
  if (!box || !listKey) return false;
  if (event.key === "Escape") surface.focus({ preventScroll: true });
  return true;
}
