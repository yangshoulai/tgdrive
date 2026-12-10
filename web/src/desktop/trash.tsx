/**
 * 回收站的桌面设计（docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」，desktop/DESIGN.md「列表」）。
 * 与文件列表同一套行、选择与原生右键菜单：单击选中，⌘／Shift 多选，⌘A 全选，回车或右键「还原」，Delete 永久删除。
 * 数据与网页端相同（api.listTrashPage／restoreTrash／purgeTrash），只是界面换成桌面的列表。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import * as api from "../api";
import { baseName, getFileKind, parentPath } from "../files";
import { mergeTrashPages, useDirectory } from "../pagination";
import { ConfirmDialog, EmptyState, Icon, Menu, SkeletonRows, formatBytes, toast } from "../ui";
import { TypeIcon } from "./file-icon";
import { formatWhen } from "./files";
import { nativeMenu } from "./native";

const days = (until: number) => Math.max(0, Math.ceil((until * 1000 - Date.now()) / 86400000));
const location = (item: api.TrashItem) => {
  const folder = parentPath(item.path);
  return !folder ? "全部文件" : folder === api.PRIVATE_PREFIX ? "私密空间" : baseName(folder);
};

export function DesktopTrash({ onChanged, onOpenFolder, onStats, root = "" }: {
  /** 私密回收站传 api.PRIVATE_PREFIX。 */
  root?: string;
  onChanged: () => void;
  onOpenFolder: (prefix: string) => void;
  /** 状态栏：项目数与已选大小。 */
  onStats: (text: string) => void;
}) {
  const fetchPage = useCallback((cursor: string | null, signal: AbortSignal) => api.listTrashPage(cursor, 200, root, signal), [root]);
  const pagination = useDirectory(fetchPage, mergeTrashPages);
  const data = pagination.page;
  const items = useMemo(() => data?.items ?? [], [data]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [purging, setPurging] = useState<api.TrashItem[] | "all" | null>(null);
  const [busy, setBusy] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const chosen = useMemo(() => items.filter(item => selected.has(item.id)), [items, selected]);

  // 列表刷新后去掉已不在回收站里的选择（已还原、已删除或到期清理）。
  useEffect(() => {
    setSelected(current => {
      if (!current.size) return current;
      const present = new Set(items.map(item => item.id));
      const next = new Set([...current].filter(id => present.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);
  useEffect(() => {
    if (pagination.error) { onStats("读取失败"); return; }
    if (!data) { onStats("正在读取…"); return; }
    const total = `${data.total} 项，占用 ${formatBytes(data.total_size)}`;
    onStats(chosen.length ? `${total}，已选 ${chosen.length} 项（${formatBytes(chosen.reduce((sum, item) => sum + item.size, 0))}）` : total);
  }, [onStats, data, chosen, pagination.error]);
  useEffect(() => { surface.current?.focus({ preventScroll: true }); }, []);

  async function restore(targets: api.TrashItem[]) {
    if (!targets.length || busy) return;
    setBusy(true);
    try {
      const { restored } = await api.restoreTrash(targets.map(item => item.id), root);
      const folder = parentPath(restored[0]?.path ?? "");
      toast.success(restored.length === 1 ? `已还原“${baseName(restored[0].path)}”` : `已还原 ${restored.length} 项`, { label: "打开位置", onClick: () => onOpenFolder(folder) });
      setSelected(new Set()); pagination.reload(); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "还原失败，请稍后重试")); }
    finally { setBusy(false); }
  }
  async function purge(target: api.TrashItem[] | "all") {
    try {
      const { purged } = await api.purgeTrash(target === "all" ? "all" : target.map(item => item.id), root);
      toast.success(`已永久删除 ${purged} 项`);
      setPurging(null); setSelected(new Set()); pagination.reload(); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
  }

  function click(event: MouseEvent, item: api.TrashItem) {
    surface.current?.focus({ preventScroll: true });
    if (event.shiftKey && anchor) {
      const from = items.findIndex(value => value.id === anchor), to = items.findIndex(value => value.id === item.id);
      const range = items.slice(Math.min(from, to), Math.max(from, to) + 1).map(value => value.id);
      setSelected(current => new Set([...(event.metaKey || event.ctrlKey ? current : []), ...range]));
      return;
    }
    setAnchor(item.id);
    if (event.metaKey || event.ctrlKey) {
      setSelected(current => { const next = new Set(current); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next; });
      return;
    }
    setSelected(new Set([item.id]));
  }
  async function contextMenu(event: MouseEvent, item: api.TrashItem | null) {
    event.preventDefault();
    let targets = chosen;
    if (item && !selected.has(item.id)) { targets = [item]; setSelected(new Set([item.id])); setAnchor(item.id); }
    const single = targets.length === 1 ? targets[0] : null;
    const choice = await nativeMenu(item ? [
      { id: "restore", label: targets.length > 1 ? `还原 ${targets.length} 项` : "还原" },
      ...(single ? [{ id: "where", label: "打开原位置" }] : []),
      { separator: true },
      { id: "purge", label: targets.length > 1 ? `永久删除 ${targets.length} 项…` : "永久删除…" },
    ] : [
      { id: "refresh", label: "刷新" },
      ...(items.length ? [{ id: "empty", label: "清空回收站…" }] : []),
    ]);
    if (choice === "restore") void restore(targets);
    else if (choice === "where" && single) onOpenFolder(parentPath(single.path));
    else if (choice === "purge") setPurging(targets);
    else if (choice === "refresh") pagination.reload();
    else if (choice === "empty") setPurging("all");
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.target !== surface.current || !items.length) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "a") { event.preventDefault(); setSelected(new Set(items.map(item => item.id))); return; }
    if (event.key === "Escape") { setSelected(new Set()); return; }
    if (event.key === "Enter") { event.preventDefault(); void restore(chosen); return; }
    if (event.key === "Delete" || (mod && event.key === "Backspace")) { event.preventDefault(); if (chosen.length) setPurging(chosen); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const at = anchor ? items.findIndex(item => item.id === anchor) : -1;
      const next = items[Math.min(items.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))];
      setAnchor(next.id); setSelected(new Set([next.id]));
      document.getElementById(`dk-trash-${next.id}`)?.scrollIntoView({ block: "nearest" });
    }
  }

  let body;
  if (pagination.error) body = <EmptyState icon="alert" title="回收站加载失败" description={pagination.error} action={<button type="button" className="dk-button" onClick={() => pagination.reload()}>重试</button>} />;
  else if (!data) body = <div className="dk-files-loading"><SkeletonRows rows={6} /></div>;
  else if (!items.length) body = <EmptyState icon="trash" title="回收站是空的" description="删除的文件和文件夹会先放到这里，可以随时还原。" />;
  else body = <div className="dk-table dk-trash-table" role="presentation">
    <div className="dk-thead" role="row">
      <div className="dk-th-cell dk-col-name" role="columnheader"><span className="dk-th">名称</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">原位置</span></div>
      <div className="dk-th-cell dk-col-date" role="columnheader"><span className="dk-th">删除时间</span></div>
      <div className="dk-th-cell dk-col-size" role="columnheader"><span className="dk-th">大小</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">保留</span></div>
    </div>
    {items.map(item => {
      const left = days(item.purge_at);
      return <div key={item.id} id={`dk-trash-${item.id}`} className={`dk-row${selected.has(item.id) ? " is-selected" : ""}${anchor === item.id ? " is-keyboard-target" : ""}`} role="row" aria-selected={selected.has(item.id)}
        onMouseDown={event => { if (event.button === 0) click(event, item); }} onDoubleClick={() => void restore([item])} onContextMenu={event => void contextMenu(event, item)}>
        <span className="dk-col-name" role="gridcell">
          <span className="dk-glyph"><TypeIcon kind={item.is_folder ? "folder" : getFileKind(null, item.path)} /></span>
          <span className="dk-name" title={baseName(item.path)}>{baseName(item.path)}</span>
          {item.is_folder && item.item_count > 1 && <span className="dk-trash-count">{item.item_count - 1} 项</span>}
        </span>
        <span className="dk-col-kind dk-col-where" role="gridcell"><button type="button" title={`打开「${parentPath(item.path) ? "/" + parentPath(item.path) : "全部文件"}」`}
          onMouseDown={event => event.stopPropagation()} onClick={() => onOpenFolder(parentPath(item.path))}>{location(item)}</button></span>
        <span className="dk-col-date" role="gridcell">{formatWhen(item.deleted_at)}</span>
        <span className="dk-col-size" role="gridcell">{formatBytes(item.size)}</span>
        <span className={`dk-trash-left${left <= 3 ? " is-soon" : ""}`} role="gridcell">{left ? `${left} 天` : "今天删除"}</span>
      </div>;
    })}
  </div>;

  return <div className="dk-page">
    <div className="dk-page-note">
      <Icon name="info" size={14} />
      <span>文件保留 {data?.retention_days ?? 30} 天，期间仍占用存储空间。公开链接暂停访问。</span>
      {items.length > 0 && <div className="dk-page-actions">
        <button type="button" className="dk-button is-primary" disabled={!chosen.length || busy} onClick={() => void restore(chosen)}><Icon name="restore" size={14} />{chosen.length > 1 ? `还原 ${chosen.length} 项` : "还原"}</button>
        <Menu label="回收站更多操作" size="md" items={[
          ...(chosen.length ? [{ label: "永久删除所选项目…", icon: "trash" as const, danger: true, onSelect: () => setPurging(chosen) }] : []),
          { label: "清空回收站…", icon: "trash", danger: true, onSelect: () => setPurging("all") },
        ]} />
      </div>}
    </div>
    <div ref={surface} className="dk-files" tabIndex={0} onKeyDown={keyDown}
      role={!pagination.error && items.length ? "grid" : undefined} aria-label="回收站" aria-multiselectable={(!pagination.error && items.length > 0) || undefined}
      aria-rowcount={!pagination.error && items.length ? (data?.next_cursor ? -1 : items.length + 1) : undefined}
      aria-activedescendant={!pagination.error && anchor && items.some(item => item.id === anchor) ? `dk-trash-${anchor}` : undefined}
      onMouseDown={event => { if (!(event.target as HTMLElement).closest(".dk-row, button")) { setSelected(new Set()); setAnchor(null); } }}
      onContextMenu={event => { if (!(event.target as HTMLElement).closest(".dk-row")) void contextMenu(event, null); }}>
      {body}
      {pagination.loadingMore && <div className="dk-sentinel"><span className="spinner" /></div>}
    </div>
    {purging && <ConfirmDialog title={purging === "all" ? "清空回收站？" : purging.length === 1 ? `永久删除“${baseName(purging[0].path)}”？` : `永久删除 ${purging.length} 项？`}
      description={purging === "all" ? "回收站中的所有文件都会被永久删除并释放空间，无法恢复。" : "永久删除后会释放空间，无法恢复。"}
      confirmLabel="永久删除" onConfirm={() => purge(purging)} onClose={() => setPurging(null)} />}
  </div>;
}
