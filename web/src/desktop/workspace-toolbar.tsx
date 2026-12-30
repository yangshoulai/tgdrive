/** 工具栏里的部件：路径与标题、按钮、文件夹标签，以及侧栏与路径共用的拖放目标。 */
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import * as api from "../api";
import { baseName } from "../files";
import { Icon, Menu, type IconName } from "../ui";
import { DRAG_TYPE, draggedKeys, requestMove } from "./file-entries";
import type { Section } from "./places";

/** 拖放目标：把文件列表里拖出的项目移到 path（同一区域内）。 */
export function useDropTarget(path: string | undefined) {
  const [over, setOver] = useState(false);
  if (path === undefined) return { over: false, props: {} };
  return { over, props: {
    onDragOver: (event: DragEvent) => { if (!event.dataTransfer.types.includes(DRAG_TYPE)) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (event: DragEvent) => { setOver(false); const keys = draggedKeys(event.dataTransfer); if (!keys) return; event.preventDefault(); requestMove(keys, path); },
  } };
}

export function ToolButton({ icon, label, hint, onClick, active, busy }: { icon: IconName; label: string; hint?: string; onClick: () => void; active?: boolean; busy?: boolean }) {
  return <button type="button" className={`dk-tool${active ? " is-on" : ""}${busy ? " is-busy" : ""}`} aria-label={label} aria-pressed={active} aria-busy={busy || undefined}
    title={hint ? `${label}（${hint}）` : label} onClick={onClick}>
    <Icon name={icon} size={16} />
  </button>;
}

/** 路径栏：每一级都可以点击；私密空间的根写作「私密空间」。 */
export function PathBar({ section, prefix, title, parent, onOpen }: { section: Section; prefix: string; title: string; /** 不是文件夹的上一级页面，如知识库列表。 */ parent?: { label: string; onOpen: () => void }; onOpen: (prefix: string) => void }) {
  const crumbs = useMemo(() => {
    if (section !== "files" && section !== "private") return [];
    const root = section === "private" ? api.PRIVATE_PREFIX : "";
    const rest = prefix.slice(root.length).split("/").filter(Boolean);
    return [{ label: section === "private" ? "私密空间" : "全部文件", prefix: root },
      ...rest.map((part, index) => ({ label: part, prefix: root + rest.slice(0, index + 1).join("/") + "/" }))];
  }, [section, prefix]);
  const parents = crumbs.slice(0, -1);
  const trail = parents.length > 3 ? [parents[0], parents[parents.length - 1]] : parents;
  const overflow = parents.length > 3 ? parents.slice(1, -1) : [];
  return <div className="dk-workspace-location">
    {parents.length > 0 && <nav className="dk-path" aria-label="位置">
      {trail.map((parent, index) => <span className="dk-path-step" key={parent.prefix}>
        {index === 1 && overflow.length > 0 && <span className="dk-path-step">
          <Menu label="上级文件夹" className="dk-path-more" align="start"
            items={overflow.map(item => ({ label: item.label, icon: "folder", onSelect: () => onOpen(item.prefix) }))} />
          <Icon name="chevronRight" size={11} />
        </span>}
        <Crumb label={parent.label} onOpen={() => onOpen(parent.prefix)} dropPath={parent.prefix} />
      </span>)}
    </nav>}
    {parent && <nav className="dk-path" aria-label="位置"><span className="dk-crumb"><button type="button" onClick={parent.onOpen}>{parent.label}</button><Icon name="chevronRight" size={11} /></span></nav>}
    <h1 className="dk-title" title={title}>{title}</h1>
  </div>;
}

function Crumb({ label, onOpen, dropPath }: { label: string; onOpen: () => void; dropPath: string }) {
  const drop = useDropTarget(dropPath);
  return <span className="dk-crumb"><button type="button" className={drop.over ? "is-drop-target" : ""} title={label} onClick={onOpen} {...drop.props}>{label}</button><Icon name="chevronRight" size={11} /></span>;
}

/** 只在打开多个普通文件夹时显示。 */
export function FolderTabs({ paths, current, onSelect, onClose, onNew }: { paths: string[]; current: number; onSelect: (index: number) => void; onClose: (index: number) => void; onNew: () => void }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => { strip.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [current, paths.length]);
  return <nav className="dk-folder-tabs" aria-label="文件夹标签">
    {/* 标签放不下时可以用普通滚轮左右移动。 */}
    <div ref={strip} className="dk-folder-tab-list" onWheel={event => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY; }}>
      {paths.map((path, i) => <div key={i} className={`dk-folder-tab${i === current ? " is-active" : ""}`}
        onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(i); } }}>
        <button type="button" className="dk-folder-tab-open" aria-current={i === current ? "page" : undefined} title={"/" + path} onClick={() => onSelect(i)}>
          <Icon name="folder" size={14} /><span>{baseName(path) || "全部文件"}</span></button>
        <button type="button" className="dk-folder-tab-close" title="关闭标签页" aria-label={"关闭标签 " + (baseName(path) || "全部文件")} onClick={() => onClose(i)}><Icon name="x" size={14} /></button>
      </div>)}
    </div>
    <button type="button" className="dk-folder-tab-new" aria-label="新建标签页" title="新建标签页" onClick={onNew}><Icon name="plus" size={15} /></button>
  </nav>;
}
