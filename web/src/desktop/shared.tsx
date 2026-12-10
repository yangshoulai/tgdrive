/**
 * 我的分享的桌面设计（docs/desktop-client-design.md §5 第二版「复用页面改为桌面设计」，desktop/DESIGN.md「列表」）。
 * 与文件列表同一套行、选择与原生右键菜单。双击打开（文件预览、文件夹进入），回车「管理分享」，Delete 停止分享。
 * 数据与网页端相同（api.listPublicPage／setPublic），分享设置沿用网页的 ShareDialog。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import * as api from "../api";
import { ShareDialog, baseName, getFileKind, parentPath, shareHasExpired } from "../files";
import { mergeObjectPages, useDirectory } from "../pagination";
import { ConfirmDialog, EmptyState, Icon, SkeletonRows, copyText, formatBytes, formatDateTime, toast } from "../ui";
import { usePreview } from "../user/preview-host";
import { TypeIcon } from "./file-icon";
import { formatWhen } from "./files";
import { keyHint, nativeMenu, openOnServer } from "./native";
import { onPreviewFileChange } from "./file-preview-window";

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
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [sharing, setSharing] = useState<api.FileItem | null>(null);
  const [revoking, setRevoking] = useState<api.FileItem[] | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const preview = usePreview();
  const chosen = useMemo(() => items.filter(item => selected.has(item.key)), [items, selected]);
  const links = (file: api.FileItem) => api.publicLinks(file.public_token!, baseName(file.key), session.public_base_url);

  useEffect(() => {
    setSelected(current => {
      if (!current.size) return current;
      const present = new Set(items.map(item => item.key));
      const next = new Set([...current].filter(key => present.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [items]);
  useEffect(() => {
    if (pagination.error) { onStats("读取失败"); return; }
    if (!pagination.page) { onStats("正在读取…"); return; }
    onStats(`${items.length}${pagination.page.next_cursor ? "+" : ""} 个分享${chosen.length ? `，已选 ${chosen.length} 个` : ""}`);
  }, [onStats, pagination.page, pagination.error, items.length, chosen.length]);
  useEffect(() => { surface.current?.focus({ preventScroll: true }); }, []);

  const files = items.filter(item => !item.key.endsWith("/"));
  const open = (file: api.FileItem) => {
    if (file.key.endsWith("/")) { onOpenFolder(file.key); return; }
    preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: files, poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file), onShare: item => setSharing(item) });
  };
  async function revoke(targets: api.FileItem[]) {
    try {
      await api.setPublic(targets.map(item => item.key), false);
      toast.success(targets.length === 1 ? `已停止分享“${baseName(targets[0].key)}”` : `已停止分享 ${targets.length} 项`);
      setRevoking(null); setSelected(new Set()); pagination.reload(); onChanged();
    } catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
  }

  function click(event: MouseEvent, item: api.FileItem) {
    surface.current?.focus({ preventScroll: true });
    if (event.shiftKey && anchor) {
      const from = items.findIndex(value => value.key === anchor), to = items.findIndex(value => value.key === item.key);
      const range = items.slice(Math.min(from, to), Math.max(from, to) + 1).map(value => value.key);
      setSelected(current => new Set([...(event.metaKey || event.ctrlKey ? current : []), ...range]));
      return;
    }
    setAnchor(item.key);
    if (event.metaKey || event.ctrlKey) {
      setSelected(current => { const next = new Set(current); if (next.has(item.key)) next.delete(item.key); else next.add(item.key); return next; });
      return;
    }
    setSelected(new Set([item.key]));
  }
  async function contextMenu(event: MouseEvent, item: api.FileItem | null) {
    event.preventDefault();
    let targets = chosen;
    if (item && !selected.has(item.key)) { targets = [item]; setSelected(new Set([item.key])); setAnchor(item.key); }
    const single = targets.length === 1 ? targets[0] : null;
    const folder = single?.key.endsWith("/") ?? false;
    const live = single ? !shareHasExpired(single) : false;
    const choice = await nativeMenu(item ? [
      ...(single ? [
        { id: "open", label: folder ? "打开文件夹" : "打开预览" },
        { id: "manage", label: "管理分享…" },
        { separator: true } as const,
        { id: "copy", label: "拷贝分享链接", enabled: live },
        ...(folder ? [] : [{ id: "direct", label: "拷贝直链", enabled: live }]),
        { id: "browser", label: "在浏览器中打开分享页", enabled: live },
        { separator: true } as const,
        ...(folder ? [] : [{ id: "where", label: "打开所在文件夹" }]),
      ] : []),
      { id: "revoke", label: targets.length > 1 ? `停止分享 ${targets.length} 项…` : "停止分享…" },
    ] : [{ id: "refresh", label: "刷新" }]);
    if (choice === "open" && single) open(single);
    else if (choice === "manage" && single) setSharing(single);
    else if (choice === "copy" && single) void copyText(links(single).page, "分享链接已复制");
    else if (choice === "direct" && single) void copyText(links(single).direct, "直链已复制");
    else if (choice === "browser" && single) openOnServer(`/s/${encodeURIComponent(single.public_token!)}`);
    else if (choice === "where" && single) onOpenFolder(parentPath(single.key));
    else if (choice === "revoke") setRevoking(targets);
    else if (choice === "refresh") pagination.reload();
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.target !== surface.current || !items.length) return;
    const mod = event.metaKey || event.ctrlKey;
    const single = chosen.length === 1 ? chosen[0] : null;
    if (mod && event.key.toLowerCase() === "a") { event.preventDefault(); setSelected(new Set(items.map(item => item.key))); return; }
    if (mod && event.key.toLowerCase() === "c" && single && !shareHasExpired(single)) { event.preventDefault(); void copyText(links(single).page, "分享链接已复制"); return; }
    if (event.key === "Escape") { setSelected(new Set()); return; }
    if (event.key === "Enter" && single) { event.preventDefault(); setSharing(single); return; }
    if (event.key === "Delete" || (mod && event.key === "Backspace")) { event.preventDefault(); if (chosen.length) setRevoking(chosen); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const at = anchor ? items.findIndex(item => item.key === anchor) : -1;
      const next = items[Math.min(items.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))];
      setAnchor(next.key); setSelected(new Set([next.key]));
      document.getElementById(`dk-share-${items.indexOf(next)}`)?.scrollIntoView({ block: "nearest" });
    }
  }

  let body;
  if (pagination.error) body = <EmptyState icon="alert" title="加载失败" description={pagination.error} action={<button type="button" className="dk-button" onClick={() => pagination.reload()}>重试</button>} />;
  else if (!pagination.page) body = <div className="dk-files-loading"><SkeletonRows rows={6} /></div>;
  else if (!items.length) body = <EmptyState icon="globe" title="还没有分享" description="在文件或文件夹上右键「分享…」，生成的链接会出现在这里。" />;
  else body = <div className="dk-table dk-shared-table" role="presentation">
    <div className="dk-thead" role="row">
      <div className="dk-th-cell dk-col-name" role="columnheader"><span className="dk-th">名称</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">位置</span></div>
      <div className="dk-th-cell dk-col-size" role="columnheader"><span className="dk-th">大小</span></div>
      <div className="dk-th-cell dk-col-hits" role="columnheader"><span className="dk-th">下载</span></div>
      <div className="dk-th-cell dk-col-date" role="columnheader"><span className="dk-th">分享时间</span></div>
      <div className="dk-th-cell" role="columnheader"><span className="dk-th">状态</span></div>
    </div>
    {items.map((item, index) => {
      const folder = item.key.endsWith("/");
      const expired = shareHasExpired(item);
      const size = folder ? pagination.page?.folder_sizes?.[item.key] : item.size;
      return <div key={item.key} id={`dk-share-${index}`} className={`dk-row${selected.has(item.key) ? " is-selected" : ""}${anchor === item.key ? " is-keyboard-target" : ""}`} role="row" aria-selected={selected.has(item.key)}
        onMouseDown={event => { if (event.button === 0) click(event, item); }} onDoubleClick={() => open(item)} onContextMenu={event => void contextMenu(event, item)}>
        <span className="dk-col-name" role="gridcell">
          <span className="dk-glyph"><TypeIcon kind={folder ? "folder" : getFileKind(item.content_type, item.key)} cover={folder ? undefined : api.fileThumbnail(item)} /></span>
          <span className="dk-name" title={baseName(item.key)}>{baseName(item.key)}</span>
          {item.public_has_password && <Icon name="lock" size={12} className="dk-flag" />}
        </span>
        <span className="dk-col-kind dk-col-where" role="gridcell"><button type="button" title={`打开「${parentPath(item.key) ? "/" + parentPath(item.key) : "全部文件"}」`}
          onMouseDown={event => event.stopPropagation()} onClick={() => onOpenFolder(parentPath(item.key))}>{where(item.key)}</button></span>
        <span className="dk-col-size" role="gridcell">{size == null ? "—" : formatBytes(size)}</span>
        <span className="dk-col-hits" role="gridcell">{(item.public_downloads ?? 0).toLocaleString("zh-CN")}</span>
        <span className="dk-col-date" role="gridcell" title={item.public_at ? formatDateTime(item.public_at) : undefined}>{formatWhen(item.public_at)}</span>
        <span className={`dk-share-state${expired ? " is-expired" : item.public_expires_at ? " is-limited" : ""}`} role="gridcell"
          title={item.public_expires_at ? `有效期至 ${formatDateTime(item.public_expires_at)}` : undefined}>
          {expired ? "已过期" : item.public_expires_at ? `至 ${new Date(item.public_expires_at * 1000).toLocaleDateString("zh-CN")}` : "长期有效"}
        </span>
      </div>;
    })}
  </div>;

  const selectedShare = chosen.length === 1 ? chosen[0] : null;
  const activeRow = anchor ? items.findIndex(item => item.key === anchor) : -1;
  return <div className="dk-page">
    <div className="dk-page-note">
      <Icon name="globe" size={14} />
      <span>可管理分享链接的密码与有效期。</span>
      {items.length > 0 && <div className="dk-page-actions">
        <button type="button" className="dk-button" disabled={!selectedShare} onClick={() => setSharing(selectedShare)}>管理分享</button>
        <button type="button" className="dk-button is-primary" disabled={!selectedShare || shareHasExpired(selectedShare)} title={`复制链接（${keyHint("C")}）`}
          onClick={() => selectedShare && void copyText(links(selectedShare).page, "分享链接已复制")}><Icon name="link" size={14} />复制链接</button>
      </div>}
    </div>
    <div ref={surface} className="dk-files" tabIndex={0} onKeyDown={keyDown}
      role={!pagination.error && items.length ? "grid" : undefined} aria-label="我的分享" aria-multiselectable={(!pagination.error && items.length > 0) || undefined}
      aria-rowcount={!pagination.error && items.length ? (pagination.page?.next_cursor ? -1 : items.length + 1) : undefined}
      aria-activedescendant={!pagination.error && activeRow >= 0 ? `dk-share-${activeRow}` : undefined}
      onMouseDown={event => { if (!(event.target as HTMLElement).closest(".dk-row, button")) { setSelected(new Set()); setAnchor(null); } }}
      onContextMenu={event => { if (!(event.target as HTMLElement).closest(".dk-row")) void contextMenu(event, null); }}>
      {body}
      {pagination.loadingMore && <div className="dk-sentinel"><span className="spinner" /></div>}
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
    {revoking && <ConfirmDialog title={revoking.length === 1 ? `停止分享“${baseName(revoking[0].key)}”？` : `停止分享 ${revoking.length} 项？`}
      description="原链接会立即失效。再次分享时会生成新的链接。" confirmLabel="停止分享"
      onClose={() => setRevoking(null)} onConfirm={() => revoke(revoking)} />}
  </div>;
}
