/**
 * 回收站的桌面设计（docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」，desktop/DESIGN.md「列表」）。
 * 与文件列表同一套行、选择方式（list-select.tsx：单击选中，⌘／Ctrl 追加，Shift 选一段，勾选框切换单项）与右键菜单；
 * 有已选项目时页头显示批量操作（还原、永久删除、取消选择）。回车或右键「还原」，Delete 永久删除，双击还原。
 * 数据与网页端相同（api.listTrashPage／restoreTrash／purgeTrash），只是界面换成桌面的列表。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import * as api from "../api";
import { baseName, getFileKind, parentPath } from "../files";
import { mergeTrashPages, useDirectory } from "../pagination";
import { LoadingState, ConfirmDialog, EmptyState, Icon, Notice, SkeletonRows, formatBytes, toast } from "../ui";
import { TypeIcon } from "./file-icon";
import { formatWhen } from "./task-table";
import { useFileMenu } from "./file-menu";
import { useFileViewport } from "./file-viewport";
import { SelectCheck, listKeyTarget, useListSelection } from "./list-select";
import { menuGroups } from "./native";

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
  const pick = useListSelection(items, item => item.id);
  const { selected, chosen, targets } = pick;
  const [purging, setPurging] = useState<api.TrashItem[] | "all" | null>(null);
  const [busy, setBusy] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const menu = useFileMenu(surface, "trash");
  const viewport = useFileViewport(surface, items.length, false);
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
      pick.clear(); pagination.reload(); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "还原失败，请稍后重试")); }
    finally { setBusy(false); }
  }
  async function purge(target: api.TrashItem[] | "all") {
    try {
      const { purged } = await api.purgeTrash(target === "all" ? "all" : target.map(item => item.id), root);
      toast.success(`已永久删除 ${purged} 项`);
      setPurging(null); pick.clear(); pagination.reload(); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
  }

  /** 点行按系统习惯选择（list-select.tsx）：单击只选这一项，⌘／Ctrl 追加，Shift 选一段。 */
  function click(item: api.TrashItem, event: MouseEvent) {
    surface.current?.focus({ preventScroll: true });
    pick.click(item.id, event);
  }
  function contextMenu(item: api.TrashItem | null, event?: MouseEvent) {
    event?.preventDefault();
    // 右键已选的项目作用于全部已选项目；右键未选的项目只作用于它自己，不改变选中。
    let targets = chosen;
    if (item && !selected.has(item.id)) { targets = [item]; pick.focus(item.id); }
    const single = targets.length === 1 ? targets[0] : null;
    const count = targets.length > 1 ? `（${targets.length} 项）` : "";
    const actions = item ? menuGroups(
      [single && { id: "where", label: "打开原位置" }],
      [{ id: "restore", label: `还原${count}` }],
      [{ id: "purge", label: `永久删除${count}` }],
    ) : menuGroups(
      [{ id: "refresh", label: "刷新" }],
      [items.length > 0 && { id: "empty", label: "清空回收站" }],
    );
    menu.show(actions, choice => {
      if (choice === "restore") void restore(targets);
      else if (choice === "where" && single) onOpenFolder(parentPath(single.path));
      else if (choice === "purge") setPurging(targets);
      else if (choice === "refresh") void pagination.refresh();
      else if (choice === "empty") setPurging("all");
    }, { target: item?.id, rowId: item && `dk-trash-${item.id}`,
      point: event && { x: event.clientX, y: event.clientY } });
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || !listKeyTarget(event, surface.current)) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault(); contextMenu(pick.menuTarget); return;
    }
    if (!items.length) return;
    const mod = event.metaKey || event.ctrlKey;
    if (pick.keys(event, (id, index) => viewport.reveal(index, `dk-trash-${id}`))) return;
    if (event.key === "Enter") { event.preventDefault(); void restore(targets); return; }
    if (event.key === "Delete" || (mod && event.key === "Backspace")) { event.preventDefault(); if (targets.length) setPurging(targets); }
  }

  let body;
  if (pagination.error) body = <EmptyState icon="alert" title="回收站加载失败" description={pagination.error} action={<button type="button" className="dk-button" onClick={() => pagination.reload()}>重试</button>} />;
  else if (!data) body = <div className="dk-files-loading"><SkeletonRows rows={6} /></div>;
  else if (!items.length) body = <EmptyState icon="trash" title="回收站是空的" description="删除的文件和文件夹会先放到这里，可以随时还原。" />;
  else body = <div className="dk-table dk-trash-table has-check" role="presentation">
    <div className="dk-thead" role="row">
      <span className="dk-th dk-col-check" role="columnheader">{pick.header}</span>
      <div className="dk-th-cell dk-col-name" role="columnheader"><span className="dk-th">名称</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">原位置</span></div>
      <div className="dk-th-cell dk-col-date" role="columnheader"><span className="dk-th">删除时间</span></div>
      <div className="dk-th-cell dk-col-size" role="columnheader"><span className="dk-th">大小</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">剩余</span></div>
    </div>
    <div className="dk-file-rows" role="rowgroup" style={{ paddingTop: viewport.before, paddingBottom: viewport.after }}>
      {items.slice(viewport.start, viewport.end).map((item, offset) => {
        const index = viewport.start + offset;
        const left = days(item.purge_at);
        return <div key={item.id} id={`dk-trash-${item.id}`} className={`dk-row${selected.has(item.id) ? " is-selected" : ""}${menu.target === item.id ? " is-menu-target" : ""}${pick.lead === item.id ? " is-keyboard-target" : ""}`} role="row" aria-rowindex={index + 2} aria-selected={selected.has(item.id)}
          onMouseDown={event => { if (event.button === 0) click(item, event); }} onClick={event => pick.release(item.id, event)} onDoubleClick={() => void restore([item])} onContextMenu={event => contextMenu(item, event)}>
          <span className="dk-col-check" role="gridcell"><SelectCheck selected={selected.has(item.id)} name={baseName(item.path)} onToggle={range => { surface.current?.focus({ preventScroll: true }); pick.toggle(item.id, range); }} /></span>
          <span className="dk-col-name" role="gridcell">
            <span className="dk-glyph"><TypeIcon kind={item.is_folder ? "folder" : getFileKind(null, item.path)} /></span>
            <span className="dk-name" title={baseName(item.path)}>{baseName(item.path)}</span>
            {item.is_folder && item.item_count > 1 && <span className="dk-trash-count">{item.item_count - 1} 项</span>}
          </span>
          <span className="dk-col-kind dk-col-where" role="gridcell"><button type="button" title={`打开「${api.privatePathLabel(parentPath(item.path))}」`}
            onMouseDown={event => event.stopPropagation()} onClick={() => onOpenFolder(parentPath(item.path))}>{location(item)}</button></span>
          <span className="dk-col-date" role="gridcell">{formatWhen(item.deleted_at)}</span>
          <span className="dk-col-size" role="gridcell">{formatBytes(item.size)}</span>
          <span className={`dk-trash-left${left <= 3 ? " is-soon" : ""}`} role="gridcell">{left ? `${left} 天` : "今天到期"}</span>
        </div>;
      })}
    </div>
  </div>;

  return <div className="dk-page dk-collection">
    <div className="dk-page-note">
      <span>{items.length > 0 && `文件保留 ${data?.retention_days ?? 30} 天，期间仍占用存储空间，公开链接暂停访问。`}</span>
      {items.length > 0 && (chosen.length ? <div className="dk-page-actions dk-selection-actions" role="group" aria-label="所选项目的操作">
        <span className="dk-selection-count">已选 {chosen.length} 项</span>
        <button type="button" className="dk-button is-sm is-ghost" disabled={busy} onClick={() => void restore(chosen)}><Icon name="restore" size={14} />还原</button>
        <button type="button" className="dk-button is-sm is-ghost is-danger" onClick={() => setPurging(chosen)}><Icon name="trash" size={14} />永久删除</button>
        <button type="button" className="dk-button is-sm is-ghost" title="取消选择（Esc）" onClick={() => { pick.clear(); surface.current?.focus({ preventScroll: true }); }}>取消选择</button>
      </div> : <div className="dk-page-actions">
        <button type="button" className="dk-button is-sm is-ghost is-danger" onClick={() => setPurging("all")}><Icon name="trash" size={14} />清空回收站</button>
      </div>)}
    </div>
    {pagination.partialError && <Notice tone="warning" className="dk-collection-warning" role="alert">
      <span>{pagination.partialError}</span> <button type="button" className="link-button" disabled={pagination.refreshing} onClick={() => void pagination.refresh()}>重试</button>
    </Notice>}
    {menu.popup}
    <div ref={surface} className="dk-files" tabIndex={0} onKeyDown={keyDown}
      role={!pagination.error && items.length ? "grid" : undefined} aria-label="回收站" aria-multiselectable={(!pagination.error && items.length > 0) || undefined}
      aria-rowcount={!pagination.error && items.length ? (data?.next_cursor ? -1 : items.length + 1) : undefined}
      aria-activedescendant={!pagination.error && pick.activeIndex >= viewport.start && pick.activeIndex < viewport.end ? `dk-trash-${pick.lead}` : undefined}
      onMouseDown={event => { if (!(event.target as HTMLElement).closest(".dk-row, .dk-thead, button, input")) { surface.current?.focus({ preventScroll: true }); pick.clear(); } }}
      onContextMenu={event => { if (!(event.target as HTMLElement).closest(".dk-row")) contextMenu(null, event); }}>
      {body}
      {pagination.loadingMore && <div className="dk-sentinel"><LoadingState inline label="正在读取更多项目…" /></div>}
    </div>
    {purging && <ConfirmDialog title={purging === "all" ? "清空回收站？" : purging.length === 1 ? `永久删除“${baseName(purging[0].path)}”？` : `永久删除 ${purging.length} 项？`}
      description={purging === "all" ? "回收站中的所有文件都会被永久删除并释放空间，无法恢复。" : "永久删除后会释放空间，无法恢复。"}
      confirmLabel="永久删除" onConfirm={() => purge(purging)} onClose={() => setPurging(null)} />}
  </div>;
}
