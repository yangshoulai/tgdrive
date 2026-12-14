import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FileTile } from "../files";
import { Badge, Button, ConfirmDialog, EmptyState, formatBytes, formatDate, formatDateTime, Icon, IconButton, KeyValue, Modal, Notice, PageHeader, Progress, SkeletonRows, useDocumentTitle, type Tone } from "../ui";
import { archiveJobActive as active, archiveLabel } from "./archive-job-tracking";
import { CompressDialog } from "./compress";
import { ExtractDialog } from "./extract";
import { usePrivateAccess, usePrivateSession } from "./private-session";
import { PrivateUnlockDialog } from "./private-unlock";
import { LocationText, TaskStats, type TaskStat } from "./task-list";

type Scope = string | null | undefined;
type Snapshot = { scope: Scope; jobs: api.ArchiveJob[] | null; cancelling: string[]; readFailed: boolean };
export type ArchiveFilter = "active" | "interrupted" | "done" | "error" | "cancelled";
type JobSelection = { id: string; scope: Scope };
type RelaunchSelection = { job: api.ArchiveJob; options: api.ArchiveRelaunch; scope: Scope };

export const operation = (job: api.ArchiveJob) => job.kind === "compress" ? "压缩" : "解压";
export const jobName = (job: api.ArchiveJob) => archiveLabel(job.archive);
const emptySnapshot = (scope: Scope): Snapshot => ({ scope, jobs: null, cancelling: [], readFailed: false });

// undefined 是普通空间，null 表示未授权。私密快照及请求随获得它的授权失效。
const currentScope = (scope: Scope) => scope === undefined || scope !== null && scope === api.getPrivateAccess() && Date.now() < api.getPrivateAccessExpires();
function subscribePrivateAccess(onChange: () => void) {
  window.addEventListener("tessera:private-access", onChange);
  return () => window.removeEventListener("tessera:private-access", onChange);
}

function useArchiveQueue(scope: Scope) {
  const [state, setState] = useState(() => emptySnapshot(scope));
  const [revision, setRevision] = useState(0);
  const read = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const refresh = () => setRevision(value => value + 1);
  const snapshot = state.scope === scope && currentScope(scope) ? state : emptySnapshot(scope);

  useEffect(() => {
    const clear = () => { mutation.current?.abort(); mutation.current = null; };
    const changed = () => {
      if (currentScope(scope)) return;
      clear();
      setState(current => current.scope === scope ? emptySnapshot(null) : current);
    };
    window.addEventListener("tgdrive:session-expired", clear);
    if (scope) window.addEventListener("tessera:private-access", changed);
    return () => {
      clear();
      window.removeEventListener("tgdrive:session-expired", clear);
      if (scope) window.removeEventListener("tessera:private-access", changed);
    };
  }, [scope]);

  useEffect(() => {
    setState(current => current.scope === scope ? current : emptySnapshot(scope));
    if (scope === null) return;
    let timer: number | undefined, disposed = false;
    const stop = () => { window.clearTimeout(timer); read.current?.abort(); };
    const canRead = () => !disposed && !document.hidden && currentScope(scope) && !mutation.current;
    async function poll() {
      stop();
      if (!canRead()) return;
      const controller = new AbortController(); read.current = controller;
      const latest = () => canRead() && read.current === controller && !controller.signal.aborted;
      let delay = 15000;
      try {
        const { jobs } = await api.listArchiveJobs(Boolean(scope), controller.signal);
        if (!latest()) return;
        const visibleJobs = jobs.filter(job => job.private === Boolean(scope));
        const activeIds = new Set(visibleJobs.filter(active).map(job => job.id));
        delay = activeIds.size ? 2000 : 15000;
        setState(current => current.scope === scope && currentScope(scope)
          ? { ...current, jobs: visibleJobs, readFailed: false, cancelling: current.cancelling.filter(id => activeIds.has(id)) } : current);
      } catch {
        if (latest()) setState(current => current.scope === scope && currentScope(scope)
          ? { ...current, readFailed: true } : current);
      } finally {
        if (latest()) timer = window.setTimeout(() => void poll(), delay);
        if (read.current === controller) read.current = null;
      }
    }
    const changed = () => { if (!currentScope(scope)) stop(); };
    const visible = () => { if (document.hidden) stop(); else void poll(); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("tgdrive:session-expired", stop);
    if (scope) window.addEventListener("tessera:private-access", changed);
    void poll();
    return () => {
      disposed = true;
      stop();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("tgdrive:session-expired", stop);
      if (scope) window.removeEventListener("tessera:private-access", changed);
    };
  }, [scope, revision]);

  async function cancel(job: api.ArchiveJob) {
    if (!currentScope(scope) || mutation.current || snapshot.cancelling.includes(job.id)) return false;
    const controller = new AbortController(); mutation.current = controller;
    const latest = () => mutation.current === controller && !controller.signal.aborted && currentScope(scope);
    // 跟进取消时只使用取消响应或随后发起的读请求，避免旧快照覆盖终态。
    read.current?.abort();
    setState(current => ({ ...current, cancelling: [...current.cancelling, job.id] }));
    try {
      const result = await api.cancelArchiveJob(job.id, job.private, controller.signal);
      if (latest()) setState(current => current.scope === scope && currentScope(scope) ? {
        ...current,
        jobs: current.jobs?.map(item => item.id === result.id && result.private === item.private ? result : item) ?? null,
        cancelling: active(result) ? current.cancelling : current.cancelling.filter(id => id !== job.id),
      } : current);
      return latest();
    } catch (reason) {
      if (latest()) {
        setState(current => current.scope === scope && currentScope(scope)
          ? { ...current, cancelling: current.cancelling.filter(id => id !== job.id) } : current);
        throw reason;
      }
      return false;
    } finally {
      if (latest()) refresh();
      if (mutation.current === controller) mutation.current = null;
    }
  }
  return { ...snapshot, refresh, cancel };
}

export function jobFilter(job: api.ArchiveJob): ArchiveFilter {
  if (active(job)) return "active";
  if (job.status === "interrupted") return "interrupted";
  if (job.status === "cancelled") return "cancelled";
  return job.status === "failed" || job.failed > 0 ? "error" : "done";
}

type JobSortKey = "name" | "progress" | "destination" | "status";
type JobSort = { key: JobSortKey; desc: boolean } | null;
const STATUS_ORDER: Record<ArchiveFilter, number> = { active: 0, interrupted: 1, error: 2, cancelled: 3, done: 4 };
const jobCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

/** 表头排序（全部任务已在页面里，最多 50 条）；相同时保持按时间从新到旧。 */
function sortJobs(jobs: api.ArchiveJob[], sort: NonNullable<JobSort>) {
  const value = (job: api.ArchiveJob): string | number => sort.key === "name" ? jobName(job)
    : sort.key === "progress" ? job.done_files : sort.key === "destination" ? api.privatePathLabel(job.destination) : STATUS_ORDER[jobFilter(job)];
  const direction = sort.desc ? -1 : 1;
  return jobs.map((job, index) => ({ job, index })).sort((a, b) => {
    const x = value(a.job), y = value(b.job);
    return (typeof x === "number" && typeof y === "number" ? x - y : jobCollator.compare(String(x), String(y))) * direction || a.index - b.index;
  }).map(item => item.job);
}

/** 第一次按常用方向（进度从多到少，其余升序），再点反向，第三次回到按时间排序。 */
function JobSortHeader({ label, column, sort, onSort }: { label: string; column: JobSortKey; sort: JobSort; onSort: (sort: JobSort) => void }) {
  const active = sort?.key === column, natural = column === "progress";
  const next: JobSort = !active ? { key: column, desc: natural } : sort.desc === natural ? { key: column, desc: !natural } : null;
  return <span role="columnheader" aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}>
    <button type="button" className={`sort-button${active ? " is-active" : ""}`} onClick={() => onSort(next)}>
      {label}<Icon name="chevronDown" size={13} className={active && !sort.desc ? "is-flipped" : ""} />
    </button>
  </span>;
}

export function jobStatus(job: api.ArchiveJob, cancelling = false): { label: string; tone: Tone } {
  if (active(job) && cancelling) return { label: "正在取消", tone: "warning" };
  if (job.status === "queued") return { label: "排队中", tone: "neutral" };
  if (job.status === "running") return { label: job.staging ? "正在准备" : job.kind === "compress" ? "压缩中" : "解压中", tone: "accent" };
  if (job.status === "interrupted") return { label: "已中断", tone: "warning" };
  if (job.status === "failed") return { label: "失败", tone: "danger" };
  if (job.status === "cancelled") return { label: "已取消", tone: "neutral" };
  return job.failed ? { label: "部分失败", tone: "warning" } : { label: "已完成", tone: "success" };
}

export function canOpenResult(job: api.ArchiveJob) {
  return job.private === api.isPrivatePath(job.destination)
    && (job.status === "completed" || job.status === "interrupted" || !active(job) && job.kind === "extract" && job.done_files > 0);
}

function ArchiveProgress({ job }: { job: api.ArchiveJob }) {
  const amount = job.staging ? job.read_bytes : job.done_bytes;
  const total = (job.staging ? job.archive_size : job.total_bytes) ?? 0;
  const percent = job.status === "running" && total > 0 ? Math.min(99, amount / total * 100) : null;
  const amountLabel = job.staging ? "已读取" : job.kind === "compress" ? "已处理" : "已解出";
  if (job.status === "queued") return <span className="muted">等待执行</span>;
  if (job.status === "interrupted") return <span className="task-figure">{job.kind === "compress" ? "压缩包待检查" : `已记录写入 ${job.done_files} 个文件`}</span>;
  if (!active(job)) return <div className="task-progress is-done">
    <strong className="task-figure">{job.kind === "compress" ? "已处理" : "已解出"} {job.done_files} 个文件{job.status === "completed" && job.kind === "compress" ? ` · ${formatBytes(job.read_bytes)}` : ""}</strong>
    {job.failed > 0 && <small>{job.failed} 个失败</small>}
  </div>;
  return <div className="task-progress">
    <div className="task-progress-bar">{percent === null
      ? <div className="task-unknown is-running" role="progressbar" aria-label={`${operation(job)}进度`} />
      : <><Progress value={percent} label={`${operation(job)}进度`} /><span className="task-percent">{Math.round(percent)}%</span></>}</div>
    <small>{amountLabel} {formatBytes(amount)}{total > 0 ? ` / ${formatBytes(total)}` : ""}</small>
  </div>;
}

function ArchiveJobDetails({ job, scope, onClose, onCheck, onRelaunch }: {
  job: api.ArchiveJob; scope: Scope; onClose: () => void; onCheck: () => void; onRelaunch: (options: api.ArchiveRelaunch) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const read = useRef<AbortController | null>(null);
  useEffect(() => {
    const abort = () => read.current?.abort();
    window.addEventListener("tgdrive:session-expired", abort);
    return () => { abort(); window.removeEventListener("tgdrive:session-expired", abort); };
  }, []);
  async function prepare() {
    if (read.current || !currentScope(scope)) return;
    const controller = new AbortController();
    read.current = controller;
    const visible = () => !controller.signal.aborted && currentScope(scope);
    setLoading(true); setError("");
    try {
      const options = await api.prepareArchiveRelaunch(job.id, job.private, controller.signal);
      if (!visible()) return;
      const sources = job.kind === "compress" ? options.paths : options.volumes ?? [job.archive];
      if (!sources?.length || sources.some(path => api.isPrivatePath(path) !== job.private)
          || api.isPrivatePath(job.destination) !== job.private) {
        setError("原来源或保存位置无法确认，请在文件页重新选择。");
        return;
      }
      onRelaunch(options);
    } catch (reason) {
      if (visible()) setError(api.errorMessage(reason, "无法重新发起，请确认原文件和分卷仍在原位置"));
    } finally {
      if (read.current === controller) read.current = null;
      if (visible()) setLoading(false);
    }
  }
  const interrupted = job.status === "interrupted";
  const failures = job.failures.slice(0, 20);
  return <Modal title={`${operation(job)}任务详情`} description={jobName(job)} icon="archive" onClose={onClose}
    className={`archive-task-detail${job.private ? " private-dialog archive-task-private-dialog" : ""}`}
    footer={<><Button onClick={onClose}>关闭</Button>
      {interrupted && canOpenResult(job) && <Button icon="folder" onClick={onCheck}>检查保存位置</Button>}
      {interrupted && job.can_retry && <Button variant="primary" loading={loading} onClick={() => void prepare()}>重新发起</Button>}</>}>
    {interrupted && <Notice tone="warning">任务已中断，保存位置可能已有文件。{job.kind === "extract" && "已解出数量来自最后一次记录。"}请先检查保存位置再重新发起。</Notice>}
    <KeyValue items={[
      ["状态", jobStatus(job).label], ["保存到", api.privatePathLabel(job.destination)], ["开始时间", formatDateTime(job.created_at)],
      ...(!interrupted && job.finished_at ? [["结束时间", formatDateTime(job.finished_at)] as [string, string]] : []),
      ...(interrupted && job.checkpoint_at ? [["最后记录", formatDateTime(job.checkpoint_at)] as [string, string]] : []),
      ...(interrupted && job.kind === "compress" ? [["预期压缩包", api.privatePathLabel(job.archive)] as [string, string]] : []),
      ...(!interrupted || job.kind === "extract" ? [[job.kind === "compress" ? "已处理文件" : "已解出文件", String(job.done_files)] as [string, string]] : []),
      ...(job.skipped > 0 ? [["跳过同名", String(job.skipped)] as [string, string]] : []),
      ...(job.renamed > 0 ? [["自动改名", String(job.renamed)] as [string, string]] : []),
      ...(job.failed > 0 ? [["失败文件", String(job.failed)] as [string, string]] : []),
    ]} />
    {job.error && !interrupted && <Notice tone="danger">{job.error}</Notice>}
    {interrupted && !job.can_retry && <p className="muted">这项记录缺少重新发起所需的来源信息，可在文件页重新选择。</p>}
    {error && <Notice tone="danger" role="alert">{error}</Notice>}
    {failures.length > 0 && <div className="archive-task-failures extract-failures">
      <p>{job.failed > failures.length ? `共 ${job.failed} 个文件失败，以下显示前 ${failures.length} 个。` : `${job.failed} 个文件失败`}</p>
      <ul aria-label="失败文件">{failures.map((item, index) => <li key={index}><strong>{item.name}</strong><span>{item.error}</span></li>)}</ul>
    </div>}
  </Modal>;
}

const stats: (Omit<TaskStat, "value"> & { key: ArchiveFilter })[] = [
  { key: "active", label: "进行中", icon: "archive", tone: "accent" },
  { key: "interrupted", label: "已中断", icon: "alert", tone: "warning" },
  { key: "done", label: "已完成", icon: "checkCircle", tone: "success" },
  { key: "error", label: "失败或部分失败", icon: "alert", tone: "danger" },
  { key: "cancelled", label: "已取消", icon: "x", tone: "neutral" },
];

/**
 * 压缩与解压任务的数据与对话框（网页与桌面端共用）：普通与私密两个队列、状态计数、读取失败、取消确认、详情与重新发起。
 * 界面只负责列表本身，再把 dialogs 放进页面。
 */
export function useArchiveTasks(onOpenFolder: (prefix: string, privateSpace: boolean) => void) {
  const access = usePrivateAccess();
  const token = useSyncExternalStore(subscribePrivateAccess, api.getPrivateAccess);
  const scope = token && access.grant?.access === token && currentScope(token) ? token : null;
  const ordinary = useArchiveQueue(undefined), secret = useArchiveQueue(scope);
  const [filter, setFilter] = useState<ArchiveFilter | null>(null);
  const [unlock, setUnlock] = useState(false);
  const [detail, setDetail] = useState<JobSelection | null>(null);
  const [confirm, setConfirm] = useState<JobSelection | null>(null);
  const [relaunch, setRelaunch] = useState<RelaunchSelection | null>(null);
  usePrivateSession(scope ? access.grant : null, () => {
    setDetail(value => value?.scope ? null : value);
    setConfirm(value => value?.scope ? null : value);
    setRelaunch(value => value?.scope ? null : value);
  }, ".archive-task-page .task-item.is-private, .archive-task-private-dialog");
  useEffect(() => {
    setDetail(value => value && value.scope !== undefined && value.scope !== scope ? null : value);
    setConfirm(value => value && value.scope !== undefined && value.scope !== scope ? null : value);
    setRelaunch(value => value && value.scope !== undefined && value.scope !== scope ? null : value);
  }, [scope]);

  function selectedJob(selection: JobSelection | null) {
    if (!selection || !currentScope(selection.scope)) return undefined;
    const queue = selection.scope === undefined ? ordinary : secret;
    return selection.scope === queue.scope ? queue.jobs?.find(job => job.id === selection.id) : undefined;
  }
  const detailJob = selectedJob(detail), confirmJob = selectedJob(confirm);
  const jobs = [...ordinary.jobs ?? [], ...secret.jobs ?? []].sort((left, right) => right.created_at - left.created_at);
  const counts = { active: 0, interrupted: 0, done: 0, error: 0, cancelled: 0 };
  for (const job of jobs) counts[jobFilter(job)]++;
  const queues = [{ name: "我的文件", queue: ordinary }, ...(scope ? [{ name: "私密空间", queue: secret }] : [])];
  const pending = queues.some(({ queue }) => queue.jobs === null);
  const loading = queues.some(({ queue }) => queue.jobs === null && !queue.readFailed);
  const failed = queues.filter(({ queue }) => queue.readFailed);
  const retryRead = () => failed.forEach(({ queue }) => queue.refresh());
  const readFailure = failed.map(({ name, queue }) => queue.jobs === null ? `暂时无法读取「${name}」的任务。`
    : `「${name}」的任务暂未更新，仍使用上次读取的结果。`).join("");
  const refresh = () => { ordinary.refresh(); if (scope) secret.refresh(); };
  const retry = relaunch && currentScope(relaunch.scope) ? relaunch : null;
  const closeRetry = () => { setRelaunch(null); refresh(); };
  const openRetryFolder = (prefix: string) => {
    if (retry && currentScope(retry.scope)) onOpenFolder(prefix, retry.job.private);
  };
  const dialogs = <>
    {unlock && <PrivateUnlockDialog description="解锁后可查看私密空间的压缩和解压任务。" onClose={() => setUnlock(false)} onUnlocked={() => setUnlock(false)} />}
    {detailJob && detail && <ArchiveJobDetails key={detailJob.id} job={detailJob} scope={detail.scope} onClose={() => setDetail(null)}
      onCheck={() => { if (currentScope(detail.scope)) { setDetail(null); onOpenFolder(detailJob.destination, detailJob.private); } }}
      onRelaunch={options => { setDetail(null); setRelaunch({ job: detailJob, options, scope: detail.scope }); }} />}
    {retry?.job.kind === "compress" && retry.options.paths && <CompressDialog keys={retry.options.paths}
      restart={{ name: retry.options.name ?? archiveLabel(retry.job.archive), destination: retry.job.destination, compression: retry.job.format === "store" ? "store" : "deflate" }}
      onClose={closeRetry} onOpenFolder={openRetryFolder} />}
    {retry?.job.kind === "extract" && <ExtractDialog file={{ key: retry.job.archive }} volumes={retry.options.volumes}
      restart={{ destination: retry.job.destination, partial: Boolean(retry.job.partial) }} onClose={closeRetry} onOpenFolder={openRetryFolder} />}
    {confirmJob && active(confirmJob) && <ConfirmDialog title={`取消${operation(confirmJob)}任务？`} confirmLabel="确认取消" cancelLabel="保留任务"
      description={confirmJob.kind === "extract" ? `「${jobName(confirmJob)}」已解出的文件会保留在保存位置。` : `「${jobName(confirmJob)}」的压缩任务将停止。`}
      className={confirmJob.private ? "private-dialog archive-task-private-dialog" : undefined} onClose={() => setConfirm(null)}
      onConfirm={async () => {
        await (confirmJob.private ? secret : ordinary).cancel(confirmJob);
        setConfirm(current => current === confirm ? null : current);
      }} />}
  </>;
  const jobScope = (job: api.ArchiveJob) => job.private ? scope : undefined;
  return {
    jobs, counts, filter, setFilter, scope, access, pending, loading, failed, readFailure, retryRead, refresh, dialogs,
    unlock: () => setUnlock(true),
    showDetail: (job: api.ArchiveJob) => setDetail({ id: job.id, scope: jobScope(job) }),
    cancel: (job: api.ArchiveJob) => (job.private ? secret : ordinary).cancel(job),
    askCancel: (job: api.ArchiveJob) => setConfirm({ id: job.id, scope: jobScope(job) }),
    openResult: (job: api.ArchiveJob) => { if (currentScope(jobScope(job))) onOpenFolder(job.destination, job.private); },
    isCancelling: (job: api.ArchiveJob) => (job.private ? secret : ordinary).cancelling.includes(job.id),
  };
}

export function ArchiveTasksView({ onOpenFolder }: { onOpenFolder: (prefix: string, privateSpace: boolean) => void }) {
  useDocumentTitle(`压缩与解压 · ${BRAND}`);
  const tasks = useArchiveTasks(onOpenFolder);
  const { jobs, counts, filter, setFilter, scope, access, pending, loading, failed, readFailure, retryRead, refresh } = tasks;
  const [sort, setSort] = useState<JobSort>(null);
  const filtered = filter ? jobs.filter(job => jobFilter(job) === filter) : jobs;
  const rows = sort ? sortJobs(filtered, sort) : filtered;
  return <div className="task-page archive-task-page">
    <PageHeader title="压缩与解压" description="查看服务器任务。已结束的记录保留 7 天，每个账号最多保留 50 条。"
      actions={<Button variant="secondary" icon="refresh" onClick={refresh}>刷新</Button>} />
    {access.available && !access.restoring && !scope && <Notice className="cached-private-notice" icon="lock">
      <span>解锁后可查看私密空间的任务。</span>
      <Button size="sm" onClick={tasks.unlock}>解锁查看</Button>
    </Notice>}
    <TaskStats label="压缩与解压任务概览" items={stats.map(stat => ({ ...stat, value: pending ? "—" : counts[stat.key],
      live: stat.key === "active" && counts.active > 0 && !pending && failed.length === 0, selected: filter === stat.key,
      onSelect: () => setFilter(value => value === stat.key ? null : stat.key) }))} />
    {failed.length > 0 && (rows.length > 0 || loading) && <Notice tone="warning" role="status" className="banner task-refresh-notice">
      <span>{readFailure}</span><Button size="sm" icon="refresh" onClick={retryRead}>重试</Button>
    </Notice>}
    <div className="file-surface task-surface">
      {rows.length ? <div className="data-table task-table archive-task-table" role="table" aria-label="压缩与解压任务">
        <div className="data-row data-head" role="row">
          <JobSortHeader label="文件" column="name" sort={sort} onSort={setSort} /><JobSortHeader label="进度" column="progress" sort={sort} onSort={setSort} />
          <JobSortHeader label="保存到" column="destination" sort={sort} onSort={setSort} /><JobSortHeader label="状态" column="status" sort={sort} onSort={setSort} />
          <span role="columnheader">操作</span>
        </div>
        {rows.map(job => {
          const cancelling = tasks.isCancelling(job);
          const status = jobStatus(job, cancelling), name = jobName(job);
          const open = () => tasks.openResult(job);
          return <div key={job.id} className={`data-row task-item${job.private ? " is-private" : ""}`} role="row">
            <div className="cell-name" role="cell">
              <FileTile kind="archive" /><div className="name-stack">
                <strong className="task-name" title={name}><span className="task-name-text">{name}</span></strong>
                <small className="task-subline" title={formatDateTime(job.created_at)}>{operation(job)} · {formatDate(job.created_at)}{job.private ? " · 私密空间" : ""}</small>
              </div>
            </div>
            <div role="cell"><ArchiveProgress job={job} /></div>
            <div role="cell">{canOpenResult(job)
              ? <button type="button" className="task-location" title={api.privatePathLabel(job.destination)} onClick={open} aria-label={`${job.status === "interrupted" ? "检查保存位置" : "打开结果目录"}：${name}`}><Icon name={job.private ? "lock" : "folder"} size={16} /><LocationText folder={job.destination} /></button>
              : <span className="task-location" title={api.privatePathLabel(job.destination)}><Icon name={job.private ? "lock" : "folder"} size={16} /><LocationText folder={job.destination} /></span>}</div>
            <div className="task-state" role="cell"><Badge tone={status.tone}>{status.label}</Badge></div>
            <div className="cell-actions" role="cell">{active(job)
              ? <IconButton icon="x" size="sm" label={`取消任务：${name}`} disabled={cancelling} onClick={() => tasks.askCancel(job)} />
              : <IconButton icon="info" size="sm" label={`查看任务详情：${name}`} onClick={() => tasks.showDetail(job)} />}</div>
          </div>;
        })}
      </div> : loading ? <SkeletonRows rows={4} /> : failed.length > 0
        ? <EmptyState icon="alert" title="暂时无法读取任务" description={readFailure} action={<Button icon="refresh" onClick={retryRead}>重试</Button>} />
        : <EmptyState icon="archive" title={filter ? "当前状态没有任务" : "暂无压缩与解压任务"}
          action={filter ? <Button onClick={() => setFilter(null)}>显示全部</Button> : undefined} />}
    </div>
    {tasks.dialogs}
  </div>;
}
