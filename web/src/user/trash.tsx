import { useCallback, useEffect, useMemo, useState } from "react";
import { useDirectory, mergeTrashPages } from "../pagination";
import { BRAND } from "../brand";
import * as api from "../api";
import { usePrivateToast } from "./private-session";

import { FileTile, baseName, getFileKind, parentPath } from "../files";

import { LoadingState, Button, Checkbox, ConfirmDialog, EmptyState, IconButton, Menu, PageHeader, SkeletonRows, formatBytes, formatDate, useDocumentTitle } from "../ui";

/* ---------- 回收站 ---------- */

export function TrashView({ onChanged, onOpenFolder, root = "" }: { onChanged: () => void; onOpenFolder: (prefix: string) => void; root?: string }) {
  const notify = usePrivateToast(Boolean(root));
  const fetchPage = useCallback((cursor: string | null, signal: AbortSignal) => api.listTrashPage(cursor, 200, root, signal), [root]);
  const pagination = useDirectory(fetchPage, mergeTrashPages);
  const data = pagination.page;
  const load = pagination.reload;
  const [purging, setPurging] = useState<api.TrashItem[] | "all" | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const items = data?.items;
  const chosen = useMemo(() => items?.filter(item => selected.has(item.id)) ?? [], [items, selected]);
  const allSelected = Boolean(items?.length) && chosen.length === items?.length;
  // 列表刷新后去掉已不在回收站里的选择（已还原、已删除或到期清理）。
  useEffect(() => {
    if (!items) return;
    setSelected(current => {
      if (!current.size) return current;
      const present = new Set(items.map(item => item.id));
      const next = new Set([...current].filter(id => present.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);
  useEffect(() => { setSelected(new Set()); }, [root]);
  const toggle = (id: string, value: boolean) => setSelected(current => { const next = new Set(current); if (value) next.add(id); else next.delete(id); return next; });
  useDocumentTitle(`${root ? "私密回收站" : "回收站"} · ${BRAND}`);
  async function restore(targets: api.TrashItem[]) {
    setBusy(true);
    try {
      const { restored } = await api.restoreTrash(targets.map(item => item.id), root);
      const location = parentPath(restored[0]?.path ?? "");
      notify.success(restored.length === 1 ? `已还原“${baseName(restored[0].path)}”` : `已还原 ${restored.length} 项`,
        { label: "打开位置", onClick: () => onOpenFolder(location) });
      load(); onChanged();
      setSelected(new Set());
    } catch (reason) { notify.error(api.errorMessage(reason, "还原失败，请稍后重试")); }
    finally { setBusy(false); }
  }
  async function purge(target: api.TrashItem[] | "all") {
    try {
      const { purged } = await api.purgeTrash(target === "all" ? "all" : target.map(item => item.id), root);
      notify.success(`已永久删除 ${purged} 项`);
      setPurging(null); setSelected(new Set()); load(); onChanged();
    } catch (reason) { notify.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
  }
  const days = (until: number) => Math.max(0, Math.ceil((until * 1000 - Date.now()) / 86400000));
  return (
    <>
      <PageHeader title={root ? "私密回收站" : "回收站"} description={`删除的文件会在这里保留 ${data?.retention_days ?? 30} 天，之后自动永久删除。回收站中的文件仍占用存储空间，其公开链接暂停访问。`}
        actions={data && data.items.length > 0 ? <Button variant="danger" icon="trash" onClick={() => setPurging("all")}>清空回收站</Button> : undefined} />
      {chosen.length > 0 && <div className="toolbar selection-bar trash-selection" role="toolbar" aria-label="批量操作">
        <span className="selection-count" role="status">已选择 {chosen.length} 项<span className="trash-selection-size"> · {formatBytes(chosen.reduce((sum, item) => sum + item.size, 0))}</span></span>
        <div className="toolbar-actions">
          <Button size="sm" icon="rotate" loading={busy} disabled={busy} onClick={() => void restore(chosen)}>还原</Button>
          <Button size="sm" variant="danger" icon="trash" disabled={busy} onClick={() => setPurging(chosen)}>永久删除</Button>
          <IconButton icon="x" label="取消选择" size="sm" onClick={() => setSelected(new Set())} />
        </div>
      </div>}
      <section className="file-surface">
        {pagination.error ? <EmptyState icon="alert" title="回收站加载失败" description={pagination.error} action={<Button onClick={() => void load()}>重试</Button>} /> : data === null ? <SkeletonRows rows={4} /> : data.items.length === 0 ? (
          <EmptyState icon="trash" title="回收站是空的" description="删除的文件和文件夹会先放到这里，可以随时还原。" />
        ) : (
          <div className="data-table trash-table" role="table" aria-label="回收站">
            <div className="data-row data-head" role="row">
              <span role="columnheader" className="cell-check"><Checkbox checked={allSelected} indeterminate={chosen.length > 0 && !allSelected} label="全选回收站中的项目"
                onChange={value => setSelected(value ? new Set(data.items.map(item => item.id)) : new Set())} /></span>
              <span role="columnheader">名称</span><span role="columnheader">大小</span><span role="columnheader">删除时间</span><span role="columnheader"><span className="sr-only">操作</span></span>
            </div>
            {data.items.map(item => (
              <div key={item.id} role="row" className={`data-row${selected.has(item.id) ? " is-selected" : ""}`}>
                <span role="cell" className="cell-check"><Checkbox checked={selected.has(item.id)} label={`选择 ${baseName(item.path)}`} onChange={value => toggle(item.id, value)} /></span>
                <span role="cell" className="cell-name">
                  <FileTile kind={item.is_folder ? "folder" : getFileKind(null, item.path)} />
                  <span className="name-stack">
                    <strong>{baseName(item.path)}</strong>
                    <small>原位置：{api.privatePathLabel(parentPath(item.path))}{item.is_folder ? ` · ${item.item_count - 1 > 0 ? `${item.item_count - 1} 个项目` : "空文件夹"}` : ""}</small>
                  </span>
                </span>
                <span role="cell" className="muted">{formatBytes(item.size)}</span>
                <span role="cell" className="name-stack"><span className="muted">{formatDate(item.deleted_at)}</span><small>{days(item.purge_at)} 天后永久删除</small></span>
                <span role="cell" className="cell-actions">
                  <Button size="sm" variant="ghost" icon="rotate" disabled={busy} onClick={() => void restore([item])}>还原</Button>
                  <Menu label={`${baseName(item.path)} 的更多操作`} items={[
                    { label: "永久删除", icon: "trash", danger: true, onSelect: () => setPurging([item]) },
                  ]} />
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
      {data && <footer className="list-footer"><span>共 {data.total} 项，占用 {formatBytes(data.total_size)}</span>{pagination.loadingMore && <LoadingState inline label="正在读取其余项目…" />}</footer>}
      {purging && <ConfirmDialog className={root ? "private-dialog" : undefined} title={purging === "all" ? "清空回收站？" : purging.length === 1 ? `永久删除“${baseName(purging[0].path)}”？` : `永久删除 ${purging.length} 项？`}
        description={purging === "all" ? "回收站中的所有文件都会被永久删除并释放空间，无法恢复。" : purging.length === 1 ? "文件会被永久删除并释放空间，无法恢复。" : "所选文件和文件夹会被永久删除并释放空间，无法恢复。"}
        confirmLabel="永久删除" onConfirm={() => purge(purging)} onClose={() => setPurging(null)} />}
    </>
  );
}
