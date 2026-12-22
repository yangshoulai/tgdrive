/** 从文件右键菜单打开，单项显示文件信息，多选显示数量与合计大小。 */
import { Fragment } from "react";
import * as api from "../api";
import { TypeIcon } from "./file-icon";
import { FileThumbnail, baseName, getFileKind, kindLabel, parentPath, shareHasExpired } from "../files";
import { Button, Icon, Modal, formatBytes, formatDateTime, type IconName } from "../ui";
import type { Entry } from "./files";
import { LocalCard } from "./local";
import type { LocalState } from "./native";
import { downloadEntries, openWithApp, transfersAvailable } from "./transfers";

export function Inspector({ selection, local, privateSpace, onOpen, onAsk, onShare, onClose }: {
  selection: Entry[]; local?: LocalState; privateSpace: boolean; onShare: (file: api.FileItem) => void;
  onOpen: (entry: Entry) => void; onAsk?: (entries: Entry[]) => void; onClose: () => void;
}) {
  const className = `dk-info-dialog${privateSpace ? " private-dialog" : ""}`;
  if (selection.length > 1) {
    const files = selection.filter(entry => entry.kind === "file").length;
    const bytes = selection.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.file.size : entry.size ?? 0), 0);
    return <Modal title="项目信息" size="sm" className={className} onClose={onClose}>
      <div>
        <h3 className="dk-ins-name">已选 {selection.length} 项</h3>
        <p className="dk-ins-kind">{files} 个文件，{selection.length - files} 个文件夹</p>
      </div>
      <dl className="dk-ins-list"><dt>合计大小</dt><dd>{formatBytes(bytes)}</dd></dl>
      {onAsk && <div className="dk-ins-actions"><Button icon="sparkle" onClick={() => onAsk(selection)}>问助手</Button></div>}
    </Modal>;
  }
  const entry = selection[0];
  if (!entry) return null;
  const file = entry.kind === "file" ? entry.file : null;
  const kind = file ? getFileKind(file.content_type, entry.key) : "folder";
  const cover = file ? api.fileThumbnail(file, "poster") ?? api.fileThumbnail(file, "grid") : undefined;
  const media = file?.media;
  const shared = entry.kind === "folder" ? entry.share : entry.file;
  const expired = shared && shareHasExpired(shared);
  const rows: [string, string][] = [
    ["大小", file ? formatBytes(file.size) : entry.kind === "folder" && entry.size != null ? formatBytes(entry.size) : "—"],
    ["修改时间", formatDateTime(file ? file.modified_at : entry.kind === "folder" ? entry.modified : null)],
    ...(file?.dimensions ? [["尺寸", `${file.dimensions.width} × ${file.dimensions.height}`] as [string, string]] : []),
    ...(media?.title ? [["标题", media.title] as [string, string]] : []),
    ...(media?.artist ? [["艺人", media.artist] as [string, string]] : []),
    ...(media?.album ? [["专辑", media.album] as [string, string]] : []),
    ["位置", api.privatePathLabel(parentPath(entry.key))],
  ];
  return <Modal title={file ? "文件信息" : "文件夹信息"} size="sm" className={className} onClose={onClose}>
    <div className="dk-ins-summary">
      <div className={`dk-ins-cover${cover ? " has-image" : ""}`}>
        <FileThumbnail kind={kind} url={cover} fallbackIcon={<TypeIcon kind={kind} size="large" />} />
      </div>
      <div>
        <h3 className="dk-ins-name">{baseName(entry.key)}</h3>
        <p className="dk-ins-kind">{kindLabel(kind)}{file?.starred_at ? " · 已收藏" : ""}</p>
      </div>
    </div>
    <div className="dk-ins-tools">
      <InsTool icon={file ? "eye" : "folder"} label={file ? "预览" : "打开"} onClick={() => onOpen(entry)} />
      <InsTool icon="download" label="下载" onClick={() => void downloadEntries([entry])} />
      {file && transfersAvailable && !api.isPrivatePath(file.key) && <InsTool icon="external" label="本机打开" title="用本机应用打开" onClick={() => void openWithApp(file)} />}
      {onAsk && <InsTool icon="sparkle" label="问助手" onClick={() => onAsk([entry])} />}
    </div>
    <section className="dk-ins-section">
      <h3>详细信息</h3>
      <dl className="dk-ins-list">{rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>
    </section>
    <LocalCard entry={entry} state={local} />
    {shared?.public_token && !privateSpace && !api.isPrivatePath(entry.key) && <section className="dk-ins-section">
      <h3>分享</h3>
      <div className="dk-ins-share">
        <div>
          <p className={`dk-ins-public${expired ? " is-expired" : ""}`}>
            <Icon name={expired ? "clock" : shared.public_has_password ? "lock" : "globe"} size={14} />
            {expired ? "分享已过期" : shared.public_has_password ? "需要访问密码" : "持有链接即可访问"}
          </p>
          <p className="dk-ins-hint">{shared.public_expires_at
            ? `${expired ? "过期时间" : "有效期至"} ${formatDateTime(shared.public_expires_at)}` : "长期有效"}</p>
        </div>
        <button type="button" className="dk-button is-sm" onClick={() => onShare(shared)}>分享设置</button>
      </div>
    </section>}
  </Modal>;
}

/** 信息面板的快捷操作：图标在上、文字在下，几个按钮等宽排成一行。 */
export function InsTool({ icon, label, title, onClick }: { icon: IconName; label: string; title?: string; onClick: () => void }) {
  return <button type="button" className="dk-ins-tool" title={title} onClick={onClick}><Icon name={icon} size={18} /><span>{label}</span></button>;
}
