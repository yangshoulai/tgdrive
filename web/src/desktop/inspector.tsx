/**
 * 信息面板（desktop/DESIGN.md「信息面板」）：封面、名称与类型、动作按钮、信息键值、分享状态。
 * 没有选中时显示当前文件夹的概况，多选时显示数量与合计大小。
 * 单选时在动作按钮下方显示「本机」卡片（三种本机状态与操作，./local.tsx）。
 */
import { Fragment, useMemo } from "react";
import * as api from "../api";
import { TypeIcon } from "./file-icon";
import { FileThumbnail, baseName, kindLabel, parentPath } from "../files";
import { Icon, formatBytes, formatDateTime } from "../ui";
import { usePreview } from "../user/preview-host";
import { entryKind, entryName, type Entry, type FolderStats } from "./files";
import { LocalCard, useLocalStates } from "./local";
import { downloadEntries, openWithApp, transfersAvailable } from "./transfers";

export function Inspector({ folder, selection, stats, onOpenFolder, onAsk }: {
  folder: string; selection: Entry[]; stats: FolderStats; onOpenFolder: (prefix: string) => void; onAsk?: (entries: Entry[]) => void;
}) {
  const preview = usePreview();
  const single = useMemo(() => selection.length === 1 ? [selection[0]] : [], [selection]);
  const local = useLocalStates(single);
  if (selection.length > 1) {
    const files = selection.filter(entry => entry.kind === "file").length;
    const bytes = selection.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.file.size : entry.size ?? 0), 0);
    return <div className="dk-inspector">
      <div className="dk-ins-cover is-stack"><Icon name="copy" size={36} /></div>
      <h2 className="dk-ins-name">已选 {selection.length} 项</h2>
      <p className="dk-ins-kind">{files} 个文件，{selection.length - files} 个文件夹</p>
      <dl className="dk-ins-list"><dt>合计大小</dt><dd>{formatBytes(bytes)}</dd></dl>
      {onAsk && <div className="dk-ins-actions"><button type="button" className="dk-button" onClick={() => onAsk(selection)}><Icon name="sparkle" size={14} />问助手</button></div>}
    </div>;
  }
  const entry = selection[0];
  if (!entry) {
    return <div className="dk-inspector">
      <div className="dk-ins-cover"><TypeIcon kind="folder" size="large" /></div>
      <h2 className="dk-ins-name">{folder ? baseName(folder) : "全部文件"}</h2>
      <p className="dk-ins-kind">文件夹</p>
      <dl className="dk-ins-list">
        <dt>项目</dt><dd>{stats.loading && !stats.count ? "…" : `${stats.count}${stats.complete ? "" : "+"} 个`}</dd>
        <dt>位置</dt><dd>/{folder}</dd>
      </dl>
      <p className="dk-ins-hint">选中文件查看详细信息。</p>
    </div>;
  }
  const kind = entryKind(entry);
  const file = entry.kind === "file" ? entry.file : null;
  const cover = file ? api.fileThumbnail(file, "poster") ?? api.fileThumbnail(file, "grid") : undefined;
  const media = file?.media;
  const rows: [string, string][] = [
    ["大小", file ? formatBytes(file.size) : entry.kind === "folder" && entry.size != null ? formatBytes(entry.size) : "—"],
    ["修改时间", formatDateTime(file ? file.modified_at : entry.kind === "folder" ? entry.modified : null)],
    ...(file?.dimensions ? [["尺寸", `${file.dimensions.width} × ${file.dimensions.height}`] as [string, string]] : []),
    ...(media?.title ? [["标题", media.title] as [string, string]] : []),
    ...(media?.artist ? [["艺人", media.artist] as [string, string]] : []),
    ...(media?.album ? [["专辑", media.album] as [string, string]] : []),
    ["位置", "/" + parentPath(entry.key)],
  ];
  return <div className="dk-inspector">
    <div className={`dk-ins-cover${cover ? " has-image" : ""}`}>{cover ? <FileThumbnail kind={kind} url={cover} /> : <TypeIcon kind={kind} size="large" />}</div>
    <h2 className="dk-ins-name" title={entryName(entry)}>{entryName(entry)}</h2>
    <p className="dk-ins-kind">{kindLabel(kind)}{file?.starred_at ? " · 已收藏" : ""}</p>
    <div className="dk-ins-actions">
      {entry.kind === "folder"
        ? <button type="button" className="dk-button" onClick={() => onOpenFolder(entry.key)}><Icon name="folder" size={14} />打开</button>
        : <button type="button" className="dk-button" onClick={() => preview.open({ file: file!, url: api.contentUrl(file!.key), downloadUrl: api.contentUrl(file!.key, true),
            assetUrl: key => api.contentUrl(key), poster: api.fileThumbnail(file!, "poster"), thumbnail: api.fileThumbnail(file!) })}><Icon name="eye" size={14} />预览</button>}
      <button type="button" className="dk-button" onClick={() => void downloadEntries([entry])}><Icon name="download" size={14} />下载</button>
      {file && transfersAvailable && <button type="button" className="dk-button" aria-label="用本机应用打开" title="用本机应用打开" onClick={() => void openWithApp(file)}><Icon name="external" size={14} /></button>}
      {onAsk && <button type="button" className="dk-button" aria-label="问助手" title="问助手" onClick={() => onAsk([entry])}><Icon name="sparkle" size={14} /></button>}
    </div>
    <LocalCard entry={entry} state={local[entry.key]} />
    <section className="dk-ins-section">
      <h3>信息</h3>
      <dl className="dk-ins-list">{rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>
    </section>
    {file && <section className="dk-ins-section">
      <h3>分享</h3>
      {file.public_token
        ? <p className="dk-ins-public"><Icon name="globe" size={13} />已公开{file.public_expires_at ? `，${formatDateTime(file.public_expires_at)} 到期` : ""}{file.public_has_password ? "，需要访问密码" : ""}</p>
        : <p className="dk-ins-hint">未公开。分享设置在预览窗口的「分享」中修改。</p>}
    </section>}
  </div>;
}
