/** 任务中心的「上传任务」页。 */
import { useState, type ReactNode } from "react";
import * as api from "../api";
import { FileTile, FileVisual, baseName, getFileKind } from "../files";
import { BRAND } from "../brand";
import { Notice, Badge, Button, Checkbox, ConfirmDialog, EmptyState, Icon, IconButton, Menu, PageHeader, Progress, copyText, formatBytes, useDocumentTitle } from "../ui";
import { LocationText, TaskControls, TaskListFooter, TaskStats, remainingText, useTaskList, useTransferRates, type TaskFilter } from "./task-list";
import { UploadPicker, uploadFiles, type UploadFile } from "./upload-selection";
import { type UploadJob, type UploadQueue } from "./uploads";
import { UploadDialog } from "./dialogs";


const uploadGroup = (job: UploadJob): TaskFilter => job.status === "done" ? "done" : job.status === "error" ? "error" : job.status === "canceled" ? "paused" : "active";
const uploadDescription = (job: UploadJob) => `${job.file.name} ${api.privatePathLabel(job.path)}`;
const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
const duration = (ms: number) => ms < 1000 ? "不到 1 秒" : ms < 60000 ? `${Math.round(ms / 1000)} 秒` : ms < 3600000 ? `${Math.floor(ms / 60000)} 分 ${Math.round(ms % 60000 / 1000)} 秒` : `${Math.floor(ms / 3600000)} 小时 ${Math.round(ms % 3600000 / 60000)} 分`;
const UPLOAD_LABEL: Record<UploadJob["status"], string> = { queued: "排队中", uploading: "上传中", done: "已完成", error: "失败", canceled: "已取消" };
const UPLOAD_TONE: Record<UploadJob["status"], "neutral" | "accent" | "success" | "danger"> = { queued: "neutral", uploading: "accent", done: "success", error: "danger", canceled: "neutral" };
const sentBytes = (job: UploadJob) => job.status === "done" ? job.file.size : job.status === "uploading" && !job.phase ? job.file.size * job.percent / 100 : 0;

/** 任务中心 · 上传任务。队列由应用外壳持有：离开本页不会取消上传，但关闭或刷新网页会中断（大文件下次可续传）。 */
export function UploadsPage({ queue, onOpenFolder, fileFilter }: {
  queue: UploadQueue; onOpenFolder: (prefix: string) => void;
  fileFilter?: { control: ReactNode; matches: (file: File) => boolean; clear: () => void };
}) {
  useDocumentTitle(`上传任务 · ${BRAND}`);
  const { jobs, folderShares } = queue;
  const shown = fileFilter ? jobs.filter(job => fileFilter.matches(job.file)) : jobs;
  const list = useTaskList(shown, uploadDescription, uploadGroup, "tessera:upload-task-page-size");
  const [confirm, setConfirm] = useState<{ action: "cancel" | "delete" | "clear" | "cancelAll"; ids: string[] } | null>(null);
  const [pending, setPending] = useState<UploadFile[] | null>(null);
  const running = jobs.filter(job => uploadGroup(job) === "active");
  const uploading = running.filter(job => job.status === "uploading" && !job.phase && job.percent < 100);
  const rates = useTransferRates(uploading.map(job => [job.id, sentBytes(job)]));
  const speed = uploading.reduce((sum, job) => sum + (rates.get(job.id) ?? 0), 0);
  const runningSize = running.reduce((sum, job) => sum + job.file.size, 0), runningSent = running.reduce((sum, job) => sum + sentBytes(job), 0);
  const instant = shown.filter(job => job.instant && job.status === "done").length;
  const sent = jobs.reduce((sum, job) => sum + sentBytes(job), 0);
  const runningChosen = list.chosen.filter(job => uploadGroup(job) === "active");
  const retryChosen = list.chosen.filter(job => job.status === "error" || job.status === "canceled");
  const toggle = (filter: TaskFilter) => list.setFilter(list.filter === filter ? "" : filter);
  const privateHere = jobs.some(job => api.isPrivatePath(job.path));
  const open = (job: UploadJob) => onOpenFolder(folderOf(job.path));
  const shareLink = (job: UploadJob) => job.result?.public_token ? api.publicLinks(job.result.public_token, job.file.name).page : null;
  const uploadPicker = <UploadPicker onPick={files => { if (files?.length) setPending(uploadFiles(files)); }} />;
  return <div className="task-page upload-page">
    <PageHeader title="上传任务" description="站内切页时继续上传。关闭或刷新网页会中断上传，重新选择相同的大文件可尝试续传。"
      actions={jobs.length > 0 && <>
        {running.length > 0 && <Button icon="x" onClick={() => setConfirm({ action: "cancelAll", ids: [] })}>全部取消</Button>}
        {uploadPicker}
      </>} />
    {jobs.length > 0 && <TaskStats label="上传概览" progress={running.length ? { percent: runningSize ? runningSent / runningSize * 100 : null, label: "进行中任务的总进度" } : null} items={[
      { key: "active", label: "进行中", icon: "upload", tone: "accent", live: running.length > 0, value: running.length.toLocaleString("zh-CN"),
        detail: running.length ? speed > 0 ? `${formatBytes(speed)}/s${speed > 0 && runningSize > runningSent ? ` · ${remainingText((runningSize - runningSent) / speed)}` : ""}` : "准备中" : "没有进行中的上传",
        selected: list.filter === "active", onSelect: () => toggle("active") },
      { key: "done", label: "已完成", icon: "checkCircle", tone: "success", value: list.counts.done.toLocaleString("zh-CN"), detail: instant ? `其中 ${instant} 个秒传` : "保存到你的文件",
        selected: list.filter === "done", onSelect: () => toggle("done") },
      { key: "error", label: "失败", icon: "alert", tone: list.counts.error ? "danger" : "neutral", value: list.counts.error.toLocaleString("zh-CN"), detail: list.counts.error ? "可重新上传" : "一切正常",
        selected: list.filter === "error", onSelect: () => toggle("error") },
      { key: "bytes", label: "已传输", icon: "hardDrive", value: formatBytes(sent), detail: `共 ${formatBytes(jobs.reduce((sum, job) => sum + job.file.size, 0))}` },
    ]} />}
    {folderShares.length > 0 && <div className="task-folder-notices">{folderShares.map(folder => {
      const name = baseName(folder.path), token = folder.result?.public_token;
      return <Notice key={folder.id} className="task-folder-notice" icon={folder.status === "done" ? "globe" : "folder"} tone={folder.status === "error" ? "danger" : folder.status === "done" ? "success" : "info"}>
        <div className="task-folder-notice-main"><strong>{folder.status === "done" ? `文件夹“${name}”已公开` : folder.status === "error" ? `文件夹“${name}”未能公开` : folder.status === "canceled" ? `已取消公开“${name}”` : `上传完成后公开“${name}”`}</strong>
          <p>{folder.status === "waiting" ? `已上传 ${folder.uploaded} / ${folder.total} 个文件` : folder.status === "sharing" ? "正在生成分享链接…" : folder.status === "done" ? "任何拥有链接的人都可以浏览其中的文件。" : folder.status === "canceled" ? "部分文件没有上传完成，文件夹保持私有。" : folder.error}</p>
        </div>
        <div className="task-folder-notice-actions">
          {folder.status === "sharing" && <span className="spinner" aria-label="正在公开文件夹" />}
          {folder.status === "error" && <Button size="sm" icon="refresh" onClick={() => queue.retryFolder(folder.id)}>重试公开</Button>}
          {token && <Button size="sm" icon="copy" onClick={() => void copyText(api.publicLinks(token, name).page, "已复制分享链接")}>复制链接</Button>}
        </div>
      </Notice>;
    })}</div>}
    {(jobs.length > 0 || folderShares.length > 0) && <TaskControls list={list} filters={fileFilter?.control} noun="上传" pausedLabel="已取消" menu={<Menu label="清理上传记录" icon="trash" items={[
      { label: "清理已结束的记录", icon: "trash", danger: true, disabled: !jobs.some(job => uploadGroup(job) !== "active") && !folderShares.some(folder => ["done", "error", "canceled"].includes(folder.status)), onSelect: () => setConfirm({ action: "clear", ids: [] }) },
    ]} />} actions={<>
      {runningChosen.length > 0 && <Button size="sm" icon="x" onClick={() => setConfirm({ action: "cancel", ids: runningChosen.map(job => job.id) })}>取消上传</Button>}
      {retryChosen.length > 0 && <Button size="sm" icon="refresh" onClick={() => { retryChosen.forEach(job => queue.retry(job.id)); list.clearSelection(); }}>重新上传</Button>}
      <Button size="sm" variant="danger" icon="trash" onClick={() => setConfirm({ action: "delete", ids: list.chosen.map(job => job.id) })}>删除记录</Button>
    </>} />}
    {privateHere && <Notice icon="lock">私密空间的上传只在本次登录有效：锁定私密空间或退出后，未完成的私密上传会取消。</Notice>}
    <div className="file-surface task-surface">
      {!list.visible.length ? <EmptyState icon="upload" title={jobs.length ? "没有符合条件的上传" : "还没有上传任务"}
        description={jobs.length ? "试试其他名称或任务状态。" : "也可以把文件拖到「我的文件」。"}
        action={jobs.length ? <Button onClick={() => { list.clearFilters(); fileFilter?.clear(); }}>清除筛选</Button> : uploadPicker} />
        : <div className="data-table task-table upload-table" role="table" aria-label="上传任务">
          <div className="data-row data-head" role="row">
            <span className="cell-check" role="columnheader"><Checkbox checked={list.allSelected} indeterminate={list.chosen.length > 0 && !list.allSelected} label="选择本页全部上传任务" onChange={list.selectPage} /></span>
            <span role="columnheader">文件</span><span role="columnheader">进度</span><span role="columnheader">保存到</span><span role="columnheader">状态</span>
            <span className="cell-actions" role="columnheader"><span className="sr-only">操作</span></span>
          </div>
          {list.visible.map(job => {
            const active = uploadGroup(job) === "active", folder = folderOf(job.path), link = shareLink(job);
            const thumbnail = job.result ? api.fileThumbnail(job.result) : undefined, kind = getFileKind(job.file.type, job.file.name);
            const checked = list.selected.has(job.id);
            const quick = active ? <IconButton icon="x" size="sm" label={`取消上传 ${job.file.name}`} onClick={() => setConfirm({ action: "cancel", ids: [job.id] })} />
              : job.status !== "done" ? <IconButton icon="refresh" size="sm" label={`重新上传 ${job.file.name}`} onClick={() => queue.retry(job.id)} />
                : link ? <IconButton icon="copy" size="sm" label={`复制 ${job.file.name} 的分享链接`} onClick={() => void copyText(link, "已复制分享链接")} />
                  : <IconButton icon="folder" size="sm" label={`打开所在文件夹：${api.privatePathLabel(folder)}`} onClick={() => open(job)} />;
            return <div key={job.id} className={`data-row task-item is-${job.status}${checked ? " is-selected" : ""}`} role="row">
              <span className="cell-check" role="cell"><Checkbox checked={checked} label={`选择 ${job.file.name}`} onChange={value => list.toggle(job.id, value)} /></span>
              <div className="cell-name" role="cell">
                {thumbnail ? <FileVisual kind={kind} src={thumbnail} /> : <FileTile kind={kind} />}
                <div className="name-stack">
                  <strong className="task-name" title={job.file.name}>{job.file.name}{job.isPublic && <Icon name="globe" size={13} />}</strong>
                  <small className="task-subline">{formatBytes(job.file.size)}{job.instant ? " · 秒传" : job.resumed ? " · 断点续传" : ""}</small>
                </div>
              </div>
              <div role="cell"><UploadProgress job={job} rate={rates.get(job.id) ?? 0} /></div>
              <div role="cell" className="muted">
                <button type="button" className="task-location" title={`打开所在文件夹：${api.privatePathLabel(folder)}`} onClick={() => open(job)}>
                  <Icon name={api.isPrivatePath(job.path) ? "lock" : "folder"} size={12} /><LocationText folder={folder} /></button>
              </div>
              <div className="task-state" role="cell"><Badge tone={UPLOAD_TONE[job.status]} dot={job.status !== "done"} icon={job.status === "done" ? "check" : undefined}>
                {job.status === "uploading" ? job.phase === "hashing" ? "检查秒传" : job.phase === "waiting" ? "等待秒传" : job.percent >= 100 ? "正在保存" : "上传中" : UPLOAD_LABEL[job.status]}</Badge></div>
              <div className="cell-actions" role="cell">{quick}<Menu label={`${job.file.name} 的更多操作`} items={[
                { label: "打开所在文件夹", icon: "folder", onSelect: () => open(job) },
                ...(link ? [{ label: "复制分享链接", icon: "copy" as const, onSelect: () => void copyText(link, "已复制分享链接") }] : []),
                ...(job.status === "error" && job.error ? [{ label: "复制失败原因", icon: "alert" as const, onSelect: () => void copyText(job.error!, "已复制失败原因") }] : []),
                ...(job.status === "error" || job.status === "canceled" ? [{ label: "重新上传", icon: "refresh" as const, onSelect: () => queue.retry(job.id) }] : []),
                ...(active ? [{ label: "取消上传", icon: "x" as const, onSelect: () => setConfirm({ action: "cancel", ids: [job.id] }) }] : []),
                { label: "删除记录", icon: "trash", danger: true, divider: true, onSelect: () => setConfirm({ action: "delete", ids: [job.id] }) },
              ]} /></div>
            </div>;
          })}
        </div>}
    </div>
    <TaskListFooter list={list} />
    {pending && <UploadDialog files={pending} destination="" onClose={() => setPending(null)}
      onStart={(items, isPublic, destination) => {
        setPending(null);
        queue.enqueue(items.map(({ file, path }) => ({ file, path: `${destination}${path}`, isPublic,
          publicFolder: isPublic && path.includes("/") ? `${destination}${path.slice(0, path.indexOf("/") + 1)}` : undefined })));
      }} />}
    {confirm && <ConfirmDialog title={confirm.action === "clear" ? "清理已结束的上传记录？" : confirm.action === "cancelAll" ? `取消全部 ${running.length} 个上传？` : `${confirm.action === "cancel" ? "取消" : "删除"} ${confirm.ids.length} 个上传任务？`}
      description={confirm.action === "cancel" || confirm.action === "cancelAll" ? "取消正在进行的大文件上传会丢弃续传进度。已上传成功的文件会保留。" : confirm.action === "clear" ? "移除已完成、失败和取消的记录，正在上传的任务和已保存的文件会保留。" : "移除所选记录；正在上传的任务会先取消，已保存的文件会保留。"}
      confirmLabel={confirm.action === "cancel" || confirm.action === "cancelAll" ? "取消上传" : confirm.action === "clear" ? "清理记录" : "删除记录"} onClose={() => setConfirm(null)}
      onConfirm={() => {
        if (confirm.action === "cancel") confirm.ids.forEach(queue.cancel);
        else if (confirm.action === "cancelAll") queue.cancelAll();
        else if (confirm.action === "delete") queue.remove(confirm.ids); else queue.clear();
        setConfirm(null); list.clearSelection();
      }} />}
  </div>;
}

/** 进度列：上传中显示进度条、已传大小、速度与剩余时间；完成后显示用时，失败时显示原因（点击展开全文）。 */
function UploadProgress({ job, rate }: { job: UploadJob; rate: number }) {
  const [expanded, setExpanded] = useState(false);
  if (job.status === "done") {
    const spent = job.startedAt && job.completedAt ? job.completedAt - job.startedAt : null;
    return <div className="task-progress is-done"><span className="task-figure">{formatBytes(job.file.size)}</span>
      <small>{job.instant ? "内容已存在，秒传完成" : [spent !== null && `用时 ${duration(spent)}`, spent && spent > 500 && `平均 ${formatBytes(job.file.size / (spent / 1000))}/s`].filter(Boolean).join(" · ") || "已保存"}</small></div>;
  }
  if (job.status === "error") return <button type="button" className={`task-failure${expanded ? " is-expanded" : ""}`} title={expanded ? "收起" : job.error} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
    <Icon name="alert" size={13} /><span>{job.error || "上传失败"}</span></button>;
  if (job.status === "canceled") return <div className="task-progress is-stopped"><small>已取消，可重新上传</small></div>;
  const indeterminate = job.status === "uploading" && (job.phase === "waiting" || !job.phase && job.percent >= 100);
  const percent = job.status === "queued" ? 0 : job.percent;
  const sent = job.file.size * percent / 100;
  const detail = job.status === "queued" ? "等待开始" : job.phase === "hashing" ? "计算内容指纹，检查是否可秒传" : job.phase === "waiting" ? "等待相同内容的文件完成后秒传"
    : job.percent >= 100 ? "正在保存…" : [`${formatBytes(sent)} / ${formatBytes(job.file.size)}`, rate > 0 && `${formatBytes(rate)}/s`, rate > 0 && remainingText((job.file.size - sent) / rate)].filter(Boolean).join(" · ");
  return <div className={`task-progress is-${job.status}`}>
    <div className="task-progress-bar">
      {indeterminate ? <div className="task-unknown is-running" role="status" aria-label={detail} /> : <Progress value={percent} tone={job.status === "queued" ? "neutral" : "accent"} label={`${job.file.name} 上传进度`} />}
      {!indeterminate && <span className="task-percent">{Math.floor(percent)}%</span>}
    </div>
    <small title={detail}>{detail}</small>
  </div>;
}
