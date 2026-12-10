/**
 * 侧栏分组的展开／收起（与网页端 shell.tsx 的分组一致）：点分组标题切换，箭头在悬停或收起时显示；
 * 收起的分组里有当前页时标题旁显示一个圆点；状态按分组名保存在本机。侧栏缩成图标栏时所有分组都展开。
 */
import { useState, type HTMLAttributes, type ReactNode } from "react";
import { Icon } from "../ui";

const KEY = "tessera.desktop.nav-collapsed";
function read(): string[] {
  try { const value = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return Array.isArray(value) ? value.filter(item => typeof item === "string") : []; }
  catch { return []; }
}

export function useNavCollapsed() {
  const [collapsed, setCollapsed] = useState(read);
  const update = (change: (current: string[]) => string[]) => setCollapsed(current => {
    const next = change(current);
    if (next === current) return current;
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* 不能保存时只影响下次打开 */ }
    return next;
  });
  return {
    isCollapsed: (label: string) => collapsed.includes(label),
    toggle: (label: string) => update(current => current.includes(label) ? current.filter(item => item !== label) : [...current, label]),
    expand: (label: string) => update(current => current.includes(label) ? current.filter(item => item !== label) : current),
  };
}

export function NavSection({ label, closed, holdsActive, onToggle, children, className, ...rest }: {
  label: string; closed: boolean; holdsActive?: boolean; onToggle: () => void; children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">) {
  const id = `dk-nav-${label}`;
  return <div className={`dk-nav-group is-collapsible${closed ? " is-collapsed" : ""}${className ? ` ${className}` : ""}`} {...rest}>
    <h2><button type="button" className="dk-nav-toggle" aria-expanded={!closed} aria-controls={id} onClick={onToggle}>
      <span>{label}</span>
      {closed && holdsActive && <i className="dk-nav-dot" aria-label="当前页在此分组中" />}
      <Icon name="chevronDown" size={12} />
    </button></h2>
    <div className="dk-nav-items" id={id} {...(closed ? { inert: "" } as object : {})}><div className="dk-nav-list">{children}</div></div>
  </div>;
}
