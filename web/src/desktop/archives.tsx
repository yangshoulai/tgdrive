/**
 * 桌面端的「压缩与解压」页：与传输页同一套任务表（task-table.tsx）。
 * 任务数据、私密队列、取消确认、详情与重新发起沿用网页端的 useArchiveTasks，这里只换成桌面的列表。
 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { EmptyState, Icon, formatBytes } from "../ui";
import { canOpenResult, jobFilter, jobName, jobStatus, operation, useArchiveTasks } from "../user/archive-tasks";
import { archiveJobActive } from "../user/archive-job-tracking";
import { TypeIcon } from "./file-icon";
import { menuGroups } from "./native";
import { batchActions, TaskTypeFilter } from "./task-batch";
import { RowAction, TaskFilterBar, TaskTable, formatWhen, matchQuery, type FilterOption, type TaskAction, type TaskRow } from "./task-table";

/** 侧栏「压缩与解压」的数字：普通队列里进行中（排队或运行）的任务数。有任务时每 5 秒、没有时每 30 秒读取一次，revision 变化时立即读取。 */
export function useArchiveActivity(revision: number) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let timer: number | undefined, pending: AbortController | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const read = async () => {
      if (document.hidden) { stop(); return; }
      // 慢请求期间的多次聚焦共用这一次读取，避免产生多条独立轮询。
      if (pending) return;
      window.clearTimeout(timer);
      const controller = new AbortController();
      pending = controller;
      let delay = 30000;
      try {
        const { jobs } = await api.listArchiveJobs(false, controller.signal);
        if (controller.signal.aborted) return;
        const active = jobs.filter(archiveJobActive).length;
        setCount(active);
        if (active) delay = 5000;
      } catch { /* 读取失败时保留上次的数字 */ }
      if (controller.signal.aborted) return;
      pending = undefined;
      timer = window.setTimeout(read, delay);
    };
    void read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      stop();
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [revision]);
  return count;
}

type Group = "all" | "active" | "attention" | "done";
const GROUP_ORDER = { active: 0, attention: 1, done: 2 } as const;
function groupOf(job: api.ArchiveJob): Exclude<Group, "all"> {
  const value = jobFilter(job);
  return value === "active" ? "active" : value === "interrupted" || value === "error" ? "attention" : "done";
}

function progressText(job: api.ArchiveJob, cancelling: boolean) {
  const status = jobStatus(job, cancelling).label;
  if (job.status === "queued") return { text: "排队中", progress: 0 as number | null };
  if (archiveJobActive(job)) {
    const amount = job.staging ? job.read_bytes : job.done_bytes;
    const total = (job.staging ? job.archive_size : job.total_bytes) ?? 0;
    const percent = job.status === "running" && total > 0 ? Math.min(99, amount / total * 100) : null;
    return { text: `${status}${percent !== null ? ` · ${Math.round(percent)}%` : ""} · ${formatBytes(amount)}${total > 0 ? ` / ${formatBytes(total)}` : ""}`, progress: percent };
  }
  if (job.status === "interrupted") return { text: job.kind === "compress" ? "已中断 · 压缩包待检查" : `已中断 · 已记录 ${job.done_files} 个文件`, progress: undefined };
  if (job.status === "failed") return { text: `失败${job.error ? `：${job.error}` : ""}`, progress: undefined };
  if (job.status === "cancelled") return { text: "已取消", progress: undefined };
  const files = `${job.kind === "compress" ? "已处理" : "已解出"} ${job.done_files} 个文件`;
  return { text: `${status} · ${files}${job.failed ? ` · ${job.failed} 个失败` : ""}`, progress: undefined };
}

const jobKey = (job: api.ArchiveJob) => `${job.private ? "p" : "o"}:${job.id}`;
// 在线压缩生成 ZIP，format 字段在压缩任务上表示压缩方式。
const archiveFormat = (job: api.ArchiveJob) => job.kind === "compress" ? "zip" : job.format;

export function ArchivesPage({ onOpenFolder, onStats }: { onOpenFolder: (prefix: string, privateSpace: boolean) => void; /** 状态栏左侧的摘要。 */ onStats?: (text: string) => void }) {
  const tasks = useArchiveTasks(onOpenFolder);
  const { jobs, access, scope, pending, loading, failed, readFailure, retryRead, refresh } = tasks;
  const [group, setGroup] = useState<Group>("all");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [format, setFormat] = useState("");
  const formats = [...new Set([...jobs.map(archiveFormat), format].filter(Boolean))].sort();
  const counts = { all: jobs.length, active: 0, attention: 0, done: 0 };
  for (const job of jobs) counts[groupOf(job)]++;
  const summary = loading && !jobs.length ? "" : [`${counts.all} 个任务`, counts.active ? `${counts.active} 个进行中` : ""].filter(Boolean).join(" · ");
  useEffect(() => { if (summary) onStats?.(summary); }, [summary, onStats]);
  useEffect(() => { if (group !== "all" && !counts[group]) setGroup("all"); }, [group, counts[group as Exclude<Group, "all">]]);
  const options: FilterOption<Group>[] = [
    { value: "all", label: "全部", count: counts.all },
    { value: "active", label: "进行中", count: counts.active },
    { value: "attention", label: "需处理", count: counts.attention },
    { value: "done", label: "已结束", count: counts.done },
  ];
  const shown = jobs.filter(job => (group === "all" || groupOf(job) === group) && (!kind || job.kind === kind)
    && (!format || archiveFormat(job) === format) && matchQuery(query, jobName(job), api.privatePathLabel(job.destination), job.error))
    .sort((a, b) => GROUP_ORDER[groupOf(a)] - GROUP_ORDER[groupOf(b)] || b.created_at - a.created_at);
  const batch = batchActions(shown, jobKey, [
    { label: "复制任务名称", icon: "copy", accepts: () => true, limit: Infinity,
      apply: items => navigator.clipboard.writeText(items.map(jobName).join("\n")) },
    { label: "取消任务", icon: "x", accepts: job => archiveJobActive(job) && !tasks.isCancelling(job),
      confirm: "将停止所选的压缩和解压任务。已经解出的文件会保留在保存位置。",
      apply: async ([job]) => await tasks.cancel(job) ? { done: 1, skipped: 0 } : { done: 0, skipped: 1 } },
  ]);
  const rows = shown.map((job): TaskRow => {
    const cancelling = tasks.isCancelling(job), active = archiveJobActive(job), name = jobName(job);
    const where = api.privatePathLabel(job.destination);
    const { text, progress } = progressText(job, cancelling);
    const open = canOpenResult(job) ? () => tasks.openResult(job) : undefined;
    const detail = active ? undefined : () => tasks.showDetail(job);
    const cancel = active && !cancelling ? () => tasks.askCancel(job) : undefined;
    const size = job.kind === "compress" ? (job.status === "completed" ? job.read_bytes : job.total_bytes) : job.archive_size ?? job.total_bytes;
    return {
      key: jobKey(job),
      icon: <TypeIcon kind="archive" size="row" />,
      name, sub: `${operation(job)}到 ${where}`, title: `${operation(job)} · ${name} → ${where}`,
      status: text, progress: active ? progress : undefined,
      tone: job.status === "failed" || (job.status === "completed" && job.failed > 0) ? "error" : groupOf(job) === "done" ? "muted" : undefined,
      size: size ? formatBytes(size) : "—", time: formatWhen(job.created_at),
      sort: { status: `${GROUP_ORDER[groupOf(job)]}${text}`, size: size ?? -1, time: job.created_at },
      pinActions: groupOf(job) === "attention",
      onOpen: open ?? detail,
      actions: <>
        {open && <RowAction icon={job.private ? "lock" : "folder"} label={job.status === "interrupted" ? "检查保存位置" : "打开保存位置"} onClick={open} />}
        {detail && <RowAction icon="info" label="任务详情" text={groupOf(job) === "attention" ? "详情" : undefined} onClick={detail} />}
        {cancel && <RowAction icon="x" label="取消任务" onClick={cancel} />}
      </>,
      menu: () => menuGroups<TaskAction>(
        [open && { id: "open", label: job.status === "interrupted" ? "检查保存位置" : "打开保存位置", run: open },
          detail && { id: "detail", label: "任务详情", run: detail }],
        [cancel && { id: "cancel", label: "取消任务", run: cancel }],
      ),
    };
  });
  const locked = access.available && !access.restoring && !scope;
  return <div className="dk-transfers dk-archives">
    <section className="dk-transfer-section" aria-label="压缩与解压任务">
      <TaskFilterBar label="任务状态" value={group} options={jobs.length ? options : []} onChange={setGroup}
        types={<>
          <TaskTypeFilter label="任务类型" options={{ compress: "压缩", extract: "解压" }} value={kind} onChange={setKind} />
          <TaskTypeFilter label="压缩格式" options={Object.fromEntries(formats.map(id => [id, id.toUpperCase()]))} value={format} onChange={setFormat} />
        </>}
        query={query} onQuery={setQuery} placeholder="搜索任务" actions={<>
          {locked && <button type="button" className="dk-button is-ghost" onClick={tasks.unlock}><Icon name="lock" size={14} />显示私密任务</button>}
          <button type="button" className="dk-button is-ghost" onClick={refresh}><Icon name="refresh" size={14} />刷新</button>
        </>} />
      {failed.length > 0 && <p className="dk-task-notice" role="status"><Icon name="alert" size={14} /><span>{readFailure}</span>
        <button type="button" className="dk-button is-ghost" onClick={retryRead}>重试</button></p>}
      <TaskTable label="压缩与解压任务" batch={batch} scope={JSON.stringify([group, kind, format, query, Boolean(scope)])}
        sortKey="archives" columns={{ status: "状态", size: "大小", time: "开始时间" }} rows={rows}
        empty={loading || pending && !failed.length ? <div className="dk-transfer-loading" role="status"><span className="spinner" aria-hidden="true" />正在读取任务</div>
          : !jobs.length ? <EmptyState icon="archive" title="还没有压缩与解压任务"
            description={`右键选择「压缩」或「解压」。完成记录保留 7 天，最多 50 条。`} />
          : <p className="dk-task-none">没有符合条件的任务。</p>} />
    </section>
    {tasks.dialogs}
  </div>;
}
