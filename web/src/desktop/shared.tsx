/**
 * 我的分享的桌面设计（docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」，desktop/DESIGN.md「列表」）。
 * 与文件列表同一套行、选择方式（list-select.tsx：单击选中，⌘／Ctrl 追加，Shift 选一段，勾选框切换单项）与右键菜单；有已选项目时页头显示批量操作。双击打开（文件预览、文件夹进入），回车「管理分享」，Delete 停止分享。
 * 数据与网页端相同（api.listPublicPage／setPublic），分享设置沿用网页的 ShareDialog。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import * as api from "../api";
import { ShareDialog, baseName, getFileKind, parentPath, shareHasExpired, sharePageAvailable } from "../files";
import { mergeObjectPages, useDirectory } from "../pagination";
import { LoadingState, ConfirmDialog, EmptyState, Icon, Notice, SkeletonRows, copyText, formatBytes, formatDateTime, toast } from "../ui";
import { usePreview } from "../user/preview-host";
import { TypeIcon } from "./file-icon";
import { formatWhen } from "./task-table";
import { keyHint, menuGroups, openOnServer } from "./native";
import { onPreviewFileChange } from "./file-preview-window";
import { useFileMenu } from "./file-menu";
import { useFileViewport } from "./file-viewport";
import { SelectCheck, listKeyTarget, useListSelection } from "./list-select";

const where = (key: string) => { const folder = parentPath(key); return folder ? baseName(folder) : "全部文件"; };

export function DesktopShared({ session, onChanged, onOpenFolder, onStats }: {
  session: api.Session;
  onChanged: () => void;
  onOpenFolder: (prefix: string) => void;
  onStats: (text: string) => void;
}) {
  const fetchPage = useCallback((cursor: string | null, signal: AbortSignal) => api.listPublicPage(cursor, 200, signal), []);
  const pagination = useDirectory(fetchPage, mergeObjectPages);
  useEffect(() => onPreviewFileChange(() => { void pagination.refresh(); }), [pagination.refresh]);
  const items = useMemo(() => pagination.page?.objects ?? [], [pagination.page]);
  const pick = useListSelection(items, item => item.key);
  const { selected, chosen, targets } = pick;
  const [sharing, setSharing] = useState<api.FileItem | null>(null);
  const [revoking, setRevoking] = useState<api.FileItem[] | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const menu = useFileMenu(surface, "shared");
  const viewport = useFileViewport(surface, items.length, false);
  const preview = usePreview();
  const links = (file: api.FileItem) => api.publicLinks(file.public_token!, baseName(file.key), session.public_base_url);

  useEffect(() => {
    if (pagination.error) { onStats("读取失败"); return; }
    if (!pagination.page) { onStats("正在读取…"); return; }
    onStats(`${items.length}${pagination.page.next_cursor ? "+" : ""} 个分享${chosen.length ? `，已选 ${chosen.length} 个` : ""}`);
  }, [onStats, pagination.page, pagination.error, items.length, chosen.length]);
  useEffect(() => { surface.current?.focus({ preventScroll: true }); }, []);

  const files = useMemo(() => items.filter(item => !item.key.endsWith("/")), [items]);
  const open = (file: api.FileItem) => {
    if (file.key.endsWith("/")) { onOpenFolder(file.key); return; }
    preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: files, poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file), onShare: item => setSharing(item) });
  };
  async function revoke(targets: api.FileItem[]) {
    try {
      await api.setPublic(targets.map(item => item.key), false);
      toast.success(targets.length === 1 ? `已停止分享「${baseName(targets[0].key)}」` : `已停止分享 ${targets.length} 项`);
      setRevoking(null); pick.clear(); pagination.reload(); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
  }

  /** 点行按系统习惯选择（list-select.tsx）：单击只选这一项，⌘／Ctrl 追加，Shift 选一段。 */
  function click(item: api.FileItem, event: MouseEvent) {
    surface.current?.focus({ preventScroll: true });
    pick.click(item.key, event);
  }
  function contextMenu(item: api.FileItem | null, event?: MouseEvent) {
    event?.preventDefault();
    // 右键已选的项目作用于全部已选项目；右键未选的项目只作用于它自己，不改变选中。
    let targets = chosen;
    if (item && !selected.has(item.key)) { targets = [item]; pick.focus(item.key); }
    const single = targets.length === 1 ? targets[0] : null;
    const folder = single?.key.endsWith("/") ?? false;
    const live = single ? !shareHasExpired(single) : false;
    const page = single ? sharePageAvailable(single) : false;
    const actions = item ? menuGroups<{ id: string; label: string; enabled?: boolean }>(
      [single && { id: "open", label: "打开" }, single && !folder && { id: "where", label: "打开所在文件夹" }],
      [single && { id: "manage", label: "分享设置" },
        single && { id: "copy", label: "复制分享链接", enabled: page },
        single && !folder && { id: "direct", label: "复制直链", enabled: live },
        single && { id: "browser", label: "在浏览器中打开分享页", enabled: page }],
      [{ id: "revoke", label: targets.length > 1 ? `停止分享（${targets.length} 项）` : "停止分享" }],
    ) : [{ id: "refresh", label: "刷新" }];
    menu.show(actions, choice => {
      if (choice === "open" && single) open(single);
      else if (choice === "manage" && single) setSharing(single);
      else if (choice === "copy" && single) void copyText(links(single).page, "已复制分享链接");
      else if (choice === "direct" && single) void copyText(links(single).direct, "已复制直链");
      else if (choice === "browser" && single) openOnServer(`/s/${encodeURIComponent(single.public_token!)}`);
      else if (choice === "where" && single) onOpenFolder(parentPath(single.key));
      else if (choice === "revoke") setRevoking(targets);
      else if (choice === "refresh") void pagination.refresh();
    }, { target: item?.key, rowId: item && `dk-share-${items.indexOf(item)}`,
      point: event && { x: event.clientX, y: event.clientY } });
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || !listKeyTarget(event, surface.current)) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault(); contextMenu(pick.menuTarget); return;
    }
    if (!items.length) return;
    const mod = event.metaKey || event.ctrlKey;
    const single = targets.length === 1 ? targets[0] : null;
    if (pick.keys(event, (_id, index) => viewport.reveal(index, `dk-share-${index}`))) return;
    if (mod && event.key.toLowerCase() === "c" && single && sharePageAvailable(single)) { event.preventDefault(); void copyText(links(single).page, "已复制分享链接"); return; }
    if (event.key === "Enter" && single) { event.preventDefault(); setSharing(single); return; }
    if (event.key === "Delete" || (mod && event.key === "Backspace")) { event.preventDefault(); if (targets.length) setRevoking(targets); }
  }

  let body;
  if (pagination.error) body = <EmptyState icon="alert" title="加载失败" description={pagination.error} action={<button type="button" className="dk-button" onClick={() => pagination.reload()}>重试</button>} />;
  else if (!pagination.page) body = <div className="dk-files-loading"><SkeletonRows rows={6} /></div>;
  else if (!items.length) body = <EmptyState icon="globe" title="还没有分享" description="在文件或文件夹上右键「分享」，生成的链接会出现在这里。" action={<button type="button" className="dk-button" onClick={() => onOpenFolder("")}>去全部文件</button>} />;
  else body = <div className="dk-table dk-shared-table has-check" role="presentation">
    <div className="dk-thead" role="row">
      <span className="dk-th dk-col-check" role="columnheader">{pick.header}</span>
      <div className="dk-th-cell dk-col-name" role="columnheader"><span className="dk-th">名称</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">位置</span></div>
      <div className="dk-th-cell dk-col-size" role="columnheader"><span className="dk-th">大小</span></div>
      <div className="dk-th-cell dk-col-hits" role="columnheader"><span className="dk-th">下载次数</span></div>
      <div className="dk-th-cell dk-col-date" role="columnheader"><span className="dk-th">分享时间</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">状态</span></div>
    </div>
    <div className="dk-file-rows" role="rowgroup" style={{ paddingTop: viewport.before, paddingBottom: viewport.after }}>
      {items.slice(viewport.start, viewport.end).map((item, offset) => {
        const index = viewport.start + offset;
        const folder = item.key.endsWith("/");
        const expired = shareHasExpired(item);
        const size = folder ? pagination.page?.folder_sizes?.[item.key] : item.size;
        return <div key={item.key} id={`dk-share-${index}`} className={`dk-row${selected.has(item.key) ? " is-selected" : ""}${menu.target === item.key ? " is-menu-target" : ""}${pick.lead === item.key ? " is-keyboard-target" : ""}`} role="row" aria-rowindex={index + 2} aria-selected={selected.has(item.key)}
          onMouseDown={event => { if (event.button === 0) click(item, event); }} onClick={event => pick.release(item.key, event)} onDoubleClick={() => open(item)} onContextMenu={event => contextMenu(item, event)}>
          <span className="dk-col-check" role="gridcell"><SelectCheck selected={selected.has(item.key)} name={baseName(item.key)} onToggle={range => { surface.current?.focus({ preventScroll: true }); pick.toggle(item.key, range); }} /></span>
          <span className="dk-col-name" role="gridcell">
            <span className="dk-glyph"><TypeIcon kind={folder ? "folder" : getFileKind(item.content_type, item.key)} cover={folder ? undefined : api.fileThumbnail(item)} /></span>
            <span className="dk-name" title={baseName(item.key)}>{baseName(item.key)}</span>
            {item.public_has_password && <Icon name="lock" size={12} className="dk-flag" />}
          </span>
          <span className="dk-col-kind dk-col-where" role="gridcell"><button type="button" title={`打开「${api.privatePathLabel(parentPath(item.key))}」`}
            onMouseDown={event => event.stopPropagation()} onClick={() => onOpenFolder(parentPath(item.key))}>{where(item.key)}</button></span>
          <span className="dk-col-size" role="gridcell">{size == null ? "—" : formatBytes(size)}</span>
          <span className="dk-col-hits" role="gridcell">{(item.public_downloads ?? 0).toLocaleString("zh-CN")}</span>
          <span className="dk-col-date" role="gridcell" title={item.public_at ? formatDateTime(item.public_at) : undefined}>{formatWhen(item.public_at)}</span>
          <span className={`dk-share-state${expired ? " is-expired" : item.public_expires_at ? " is-limited" : ""}`} role="gridcell"
            title={[item.public_browse === false && "仅提供直链，访客不能浏览文件夹", item.public_expires_at && `有效期至 ${formatDateTime(item.public_expires_at)}`].filter(Boolean).join("\n") || undefined}>
            {expired ? "已过期" : item.public_browse === false ? "仅直链" : item.public_expires_at ? `至 ${new Date(item.public_expires_at * 1000).toLocaleDateString("zh-CN")}` : "长期有效"}
          </span>
        </div>;
      })}
    </div>
  </div>;

  const selectedShare = targets.length === 1 ? targets[0] : null;
  return <div className="dk-page dk-collection">
    <div className="dk-page-note">
      <span />
      {chosen.length > 1 ? <div className="dk-page-actions dk-selection-actions" role="group" aria-label="所选项目的操作">
        <span className="dk-selection-count">已选 {chosen.length} 项</span>
        <button type="button" className="dk-button is-sm is-ghost is-danger" onClick={() => setRevoking(chosen)}><Icon name="x" size={14} />停止分享</button>
        <button type="button" className="dk-button is-sm is-ghost" title="取消选择（Esc）" onClick={() => { pick.clear(); surface.current?.focus({ preventScroll: true }); }}>取消选择</button>
      </div> : items.length > 0 && <div className="dk-page-actions">
        {chosen.length === 1 && <span className="dk-selection-count">已选 1 项</span>}
        <button type="button" className="dk-button" disabled={!selectedShare} onClick={() => setSharing(selectedShare)}>分享设置</button>
        <button type="button" className="dk-button is-primary" disabled={!selectedShare || !sharePageAvailable(selectedShare)} title={`复制链接（${keyHint("C")}）`}
          onClick={() => selectedShare && void copyText(links(selectedShare).page, "已复制分享链接")}><Icon name="link" size={14} />复制链接</button>
        {chosen.length === 1 && <button type="button" className="dk-button is-sm is-ghost" title="取消选择（Esc）" onClick={() => { pick.clear(); surface.current?.focus({ preventScroll: true }); }}>取消选择</button>}
      </div>}
    </div>
    {pagination.partialError && <Notice tone="warning" className="dk-collection-warning" role="alert">
      <span>{pagination.partialError}</span> <button type="button" className="link-button" disabled={pagination.refreshing} onClick={() => void pagination.refresh()}>重试</button>
    </Notice>}
    {menu.popup}
    <div ref={surface} className="dk-files" tabIndex={0} onKeyDown={keyDown}
      role={!pagination.error && items.length ? "grid" : undefined} aria-label="我的分享" aria-multiselectable={(!pagination.error && items.length > 0) || undefined}
      aria-rowcount={!pagination.error && items.length ? (pagination.page?.next_cursor ? -1 : items.length + 1) : undefined}
      aria-activedescendant={!pagination.error && pick.activeIndex >= viewport.start && pick.activeIndex < viewport.end ? `dk-share-${pick.activeIndex}` : undefined}
      onMouseDown={event => { if (!(event.target as HTMLElement).closest(".dk-row, .dk-thead, button, input")) { surface.current?.focus({ preventScroll: true }); pick.clear(); } }}
      onContextMenu={event => { if (!(event.target as HTMLElement).closest(".dk-row")) contextMenu(null, event); }}>
      {body}
      {pagination.loadingMore && <div className="dk-sentinel"><LoadingState inline label="正在读取更多项目…" /></div>}
    </div>
    {sharing && <ShareDialog file={sharing} publicBase={session.public_base_url} onClose={() => setSharing(null)}
      update={async (isPublic, options) => (await api.setPublic([sharing.key], isPublic, options)).objects[0]}
      onChange={file => {
        setSharing(file.public_token ? file : null);
        pagination.setPage(current => current && { ...current, objects: file.public_token
          ? current.objects.map(item => item.key === file.key ? { ...item, ...file } : item)
          : current.objects.filter(item => item.key !== file.key) });
        onChanged();
      }} />}
    {revoking && <ConfirmDialog title={revoking.length === 1 ? `停止分享「${baseName(revoking[0].key)}」？` : `停止分享 ${revoking.length} 项？`}
      description="原链接会立即失效。再次分享时会生成新的链接。" confirmLabel="停止分享"
      onClose={() => setRevoking(null)} onConfirm={() => revoke(revoking)} />}
  </div>;
}
