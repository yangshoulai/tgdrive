/** 从文件右键菜单打开，单项显示文件信息，多选显示数量与合计大小。 */
import { Fragment, useEffect, useMemo, useState } from "react";
import * as api from "../api";
import { TypeIcon } from "./file-icon";
import { FileThumbnail, baseName, getFileKind, kindLabel, parentPath, shareHasExpired } from "../files";
import { Button, Icon, IconButton, Modal, formatBytes, formatDateTime, formatFileDate, type IconName } from "../ui";
import type { Entry } from "./file-entries";
import { IndexCard, type IndexInvoke } from "./index-info";
import { LocalCard, useLocalStates } from "./local";
import type { LocalState } from "./native";
import { downloadEntries, openWithApp, transfersAvailable } from "./transfers";
import { KIND_LABEL } from "../user/stat-kinds";
import { ReplicaFolderSwitch } from "../user/replica-folder";

export function Inspector({ selection, local, privateSpace, current = false, index, onOpen, onAsk, onShare, onClose }: {
  /** 查看的是当前打开的文件夹：不提供「打开」，本机状态自己读取。 */ current?: boolean; /** 智能索引开启时传入。 */ index?: IndexInvoke;
  selection: Entry[]; local?: LocalState; privateSpace: boolean; onShare: (file: api.FileItem) => void;
  onOpen: (entry: Entry) => void; onAsk?: (entries: Entry[]) => void; onClose: () => void;
}) {
  const own = useLocalStates(useMemo(() => current ? selection : [], [current, selection]));
  const folder = selection.length === 1 && selection[0].kind === "folder" ? selection[0].key : undefined;
  const { stats, error, retry } = useFolderStats(folder);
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
  const root = !file && (!entry.key || entry.key === api.PRIVATE_PREFIX);
  const shareRow = shared?.public_token && !privateSpace && !api.isPrivatePath(entry.key) && <div className={`dk-ins-row${expired ? " is-warning" : ""}`}>
        <Icon name={expired ? "clock" : shared.public_has_password ? "lock" : "globe"} size={16} />
        <div>
          <strong>{expired ? "分享已过期" : shared.public_has_password ? "已分享，需要访问密码" : "已分享，持有链接即可访问"}</strong>
          <p>{shared.public_expires_at ? `${expired ? "过期时间" : "有效期至"} ${formatDateTime(shared.public_expires_at)}` : "长期有效"}</p>
        </div>
        <div className="dk-ins-row-end"><button type="button" className="dk-button is-sm is-ghost" onClick={() => onShare(shared)}>分享设置</button></div>
      </div>;
  if (!file) {
    const updated = stats?.latest_modified ?? (entry.kind === "folder" ? entry.modified : null);
    const about = [root ? "" : api.privatePathLabel(parentPath(entry.key)), updated ? `${formatFileDate(updated)} 更新` : ""].filter(Boolean).join(" · ");
    return <Modal title="文件夹信息" size="sm" className={`${className} dk-folder-info`} onClose={onClose}>
      <div className="dk-folder-head">
        <TypeIcon kind="folder" size="medium" />
        <div><h3 className="dk-ins-name">{root ? entry.key ? "私密空间" : "全部文件" : baseName(entry.key)}</h3>
          <p className="dk-ins-kind">{about || "包含全部子文件夹"}</p></div>
        {!root && <div className="dk-folder-tools">
          {!current && <IconButton icon="folder" label="打开" onClick={() => onOpen(entry)} />}
          <IconButton icon="download" label="下载" onClick={() => void downloadEntries([entry])} />
          {onAsk && <IconButton icon="sparkle" label="问助手" onClick={() => onAsk([entry])} />}
        </div>}
      </div>
      <FolderSummary stats={stats} error={error} onRetry={retry} />
      <div className="dk-folder-rows">
        {!root && <LocalCard entry={entry} state={current ? own[entry.key] : local} />}
        {!root && <ReplicaFolderSwitch path={entry.key} />}
        {index && !privateSpace && !api.isPrivatePath(entry.key) && <IndexCard key={entry.key} path={entry.key} invoke={index} />}
        {shareRow}
      </div>
    </Modal>;
  }
  const rows: [string, string][] = [
    ["大小", formatBytes(file.size)],
    ["修改时间", formatDateTime(file.modified_at)],
    ...(file?.dimensions ? [["尺寸", `${file.dimensions.width} × ${file.dimensions.height}`] as [string, string]] : []),
    ...(media?.title ? [["标题", media.title] as [string, string]] : []),
    ...(media?.artist ? [["艺人", media.artist] as [string, string]] : []),
    ...(media?.album ? [["专辑", media.album] as [string, string]] : []),
    ["位置", api.privatePathLabel(parentPath(entry.key))],
  ];
  return <Modal title="文件信息" size="sm" className={className} onClose={onClose}>
    <div className="dk-ins-summary">
      <div className={`dk-ins-cover${cover ? " has-image" : ""}`}>
        <FileThumbnail kind={kind} url={cover} fallbackIcon={<TypeIcon kind={kind} size="large" />} />
      </div>
      <div>
        <h3 className="dk-ins-name">{baseName(entry.key)}</h3>
        <p className="dk-ins-kind">{kindLabel(kind)}{file.starred_at ? " · 已收藏" : ""}</p>
      </div>
    </div>
    <div className="dk-ins-tools">
      <InsTool icon="eye" label="预览" onClick={() => onOpen(entry)} />
      <InsTool icon="download" label="下载" onClick={() => void downloadEntries([entry])} />
      {transfersAvailable && !api.isPrivatePath(file.key) && <InsTool icon="external" label="本机打开" title="用本机应用打开" onClick={() => void openWithApp(file)} />}
      {onAsk && <InsTool icon="sparkle" label="问助手" onClick={() => onAsk([entry])} />}
    </div>
    <dl className="dk-ins-card dk-ins-list">{rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>
    <div className="dk-ins-card">
      <LocalCard entry={entry} state={local} />
      {index && !privateSpace && !api.isPrivatePath(entry.key) && <IndexCard key={entry.key} path={entry.key} file={file} invoke={index} />}
      {shareRow}
    </div>
  </Modal>;
}

/** 文件夹统计由服务器汇总（含全部子文件夹），打开弹框时读取一次。 */
function useFolderStats(prefix?: string) {
  const [state, setState] = useState<{ stats?: api.FolderStats; error?: string }>({}), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setState({});
    if (prefix === undefined) return;
    const controller = new AbortController();
    void api.folderStats(prefix, controller.signal).then(stats => setState({ stats }), reason => { if (!controller.signal.aborted) setState({ error: api.errorMessage(reason, "统计读取失败") }); });
    return () => controller.abort();
  }, [prefix, attempt]);
  return { ...state, retry: () => setAttempt(value => value + 1) };
}

const KIND_ICON: Record<api.FolderStats["kinds"][number]["kind"], IconName> = { image: "image", video: "video", audio: "audio", document: "fileText", text: "code", archive: "archive", other: "file" };
/** 总大小、数量与各类型的占比，按大小从多到少排列。 */
function FolderSummary({ stats, error, onRetry }: { stats?: api.FolderStats; error?: string; onRetry: () => void }) {
  const number = (value: number) => value.toLocaleString("zh-CN");
  if (error) return <p className="dk-folder-note">{error}<button type="button" className="dk-button is-sm" onClick={onRetry}>重试</button></p>;
  if (!stats) return <p className="dk-folder-note" role="status">正在统计文件…</p>;
  const kinds = [...stats.kinds].sort((a, b) => b.bytes - a.bytes || b.count - a.count);
  return <section className="dk-folder-stats" aria-label="文件统计">
    <p><strong>{formatBytes(stats.bytes)}</strong><span>{stats.files ? `${number(stats.files)} 个文件` : "还没有文件"}{stats.folders > 0 && `，${number(stats.folders)} 个文件夹`}</span></p>
    {kinds.length > 0 && <ul>{kinds.map(item => <li key={item.kind}>
      <Icon name={KIND_ICON[item.kind]} size={16} /><span>{KIND_LABEL[item.kind]}</span>
      <i aria-hidden="true"><b style={{ width: `${stats.bytes ? item.bytes / stats.bytes * 100 : 0}%` }} /></i>
      <span>{number(item.count)} 个</span><span>{formatBytes(item.bytes)}</span></li>)}</ul>}
  </section>;
}

/** 信息面板的快捷操作：图标在上、文字在下，几个按钮等宽排成一行。 */
export function InsTool({ icon, label, title, onClick }: { icon: IconName; label: string; title?: string; onClick: () => void }) {
  return <button type="button" className="dk-ins-tool" title={title} onClick={onClick}><Icon name={icon} size={18} /><span>{label}</span></button>;
}
