/**
 * 桌面端的「下载任务」页：与传输页同一套任务表（task-table.tsx）。
 * 本机任务（外壳 v29 起，§7.9：直链与 M3U8 在这台电脑上下载后上传）排在最前，在页面里按状态筛选与搜索；
 * 服务器任务按服务端分页、排序与筛选，数据、操作和对话框沿用网页端的 useDownloadTasks。新建对话框可选择执行位置。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import { appSettings, localFetch, menuGroups, type FetchTask, type TransferList } from "./native";
import { EmptyState, Icon, Pagination, Segmented, copyText, formatBytes, toast, type IconName } from "../ui";
import { getFileKind } from "../files";
import {
  canOpenDownloadFolder, canPreviewDownload, canRestartServerDownload, copySource, downloadInputHint, downloadPercent, downloadStatusLabel, downloadTaskFolder, downloadTaskName,
  elapsed, isActiveDownload, movableDownload, openSource, parentFolder, seconds, useDownloadTasks, type DownloadFirstPage, type LocalDownloadRunner,
  type DownloadPrefill,
} from "../user/downloads";
import { usePrivateUnlocked } from "../user/private-session";
import { useFileMenu } from "./file-menu";
import { TypeIcon } from "./file-icon";
import { TransferReadError } from "./transfers";
import { coverFields, useThumbnailBackfill } from "../user/thumbnail-backfill";
import { batchActions, taskType, TaskTypeFilter, type BatchAction } from "./task-batch";
import { RowAction, TaskTable, formatWhen, type SortState, type TaskAction, type TaskRow } from "./task-table";

const SORT_TO_STATE: Record<api.DownloadSort, NonNullable<SortState>> = {
  new: { key: "time", desc: true }, old: { key: "time", desc: false }, large: { key: "size", desc: true }, small: { key: "size", desc: false },
};
const stateToSort = (value: SortState): api.DownloadSort => !value ? "new"
  : value.key === "size" ? value.desc ? "large" : "small" : value.desc ? "new" : "old";

function statusText(task: api.DownloadTask) {
  const label = downloadStatusLabel(task), percent = downloadPercent(task);
  const saved = task.stored_bytes || task.received;
  if (task.status === "completed") return [label, task.elapsed_seconds > 0 && `用时 ${elapsed(task.elapsed_seconds)}`].filter(Boolean).join(" · ");
  if (task.status === "failed") return `失败${task.error ? `：${task.error}` : ""}`;
  const received = task.kind === "hls" ? saved : task.received;
  return [
    label,
    percent !== null && task.status !== "queued" && `${Math.floor(percent)}%`,
    task.status === "running" && task.speed > 0 && `${formatBytes(task.speed)}/s`,
    task.status === "running" && task.eta_seconds !== null && `约剩 ${seconds(task.eta_seconds)}`,
    !task.size && received > 0 && `已下载 ${formatBytes(received)}`,
    task.status === "interrupted" && task.error,
  ].filter(Boolean).join(" · ");
}

/** 本机任务对应的筛选状态（与服务器任务的筛选项一致）。 */
const localFilter = (task: FetchTask) => task.status === "paused" ? "stopped" : task.status === "done" ? "completed" : task.status === "failed" ? "failed" : "active";
const localActive = (task: FetchTask) => localFilter(task) === "active";

function localStatus(task: FetchTask) {
  const percent = task.percent !== null && task.status !== "queued" ? `${Math.floor(task.percent)}%` : "";
  if (task.status === "done") return "已完成";
  if (task.status === "failed") return `失败${task.error ? `：${task.error}` : ""}`;
  if (task.status === "queued") return "排队中";
  if (task.status === "paused") return task.waitingAccess ? "等待解锁私密空间" : "已暂停";
  const label = task.status === "uploading" ? "上传中" : task.phase === "muxing" ? "封装 MP4" : task.phase === "preparing" ? "准备上传" : "下载中";
  return [label, percent, task.status === "running" && task.speed > 0 && `${formatBytes(task.speed)}/s`,
    task.status === "running" && task.phase === "downloading" && !task.size && task.bytes > 0 && `已下载 ${formatBytes(task.bytes)}`].filter(Boolean).join(" · ");
}

/** 只为已完成、当前仍可访问的本机任务读取封面信息。锁定或退出后不接受旧请求的结果。 */
const localFiles = new Map<string, api.FileItem>();
let fileGeneration = 0;
if (typeof window !== "undefined") {
  for (const name of ["tessera:logout", "tgdrive:session-expired"]) {
    window.addEventListener(name, () => { fileGeneration++; localFiles.clear(); });
  }
  window.addEventListener("tessera:private-locked", () => {
    fileGeneration++;
    for (const key of localFiles.keys()) if (api.isPrivatePath(key)) localFiles.delete(key);
  });
}
function useLocalTaskFiles(tasks: FetchTask[]) {
  const [revision, setRevision] = useState(0);
  // 进度更新会替换任务对象，只有目标变化时才重启读取。
  const targetList = useMemo(() => JSON.stringify(tasks.flatMap(task =>
    task.status === "done" && task.target ? [task.target] : [])), [tasks]);
  const targets = useMemo(() => new Set<string>(JSON.parse(targetList)), [targetList]);
  useEffect(() => {
    const controller = new AbortController(), generation = fileGeneration;
    for (const key of localFiles.keys()) if (!targets.has(key)) localFiles.delete(key);
    void (async () => {
      for (const target of targets) {
        if (localFiles.has(target)) continue;
        const file = await api.fileInfo(target, controller.signal).catch(() => null);
        if (controller.signal.aborted || generation !== fileGeneration) return;
        if (file?.key !== target) continue;
        localFiles.set(target, file);
        setRevision(value => value + 1);
      }
    })();
    return () => controller.abort();
  }, [targets]);
  const update = useCallback((file: api.FileItem) => {
    if (!localFiles.has(file.key)) return;
    localFiles.set(file.key, file);
    setRevision(value => value + 1);
  }, []);
  useEffect(() => {
    const updated = (event: Event) => update((event as CustomEvent<api.FileItem>).detail);
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, updated);
  }, [update]);
  const files = useMemo(() => [...targets].flatMap(target => localFiles.get(target) ?? []), [targets, revision]);
  return { file: (task: FetchTask) => task.target && targets.has(task.target) ? localFiles.get(task.target) ?? null : null, files, update };
}

const RUNNER_LOCAL = <span className="dk-tag is-accent">本机</span>, RUNNER_SERVER = <span className="dk-tag">服务器</span>;

const localRunner: LocalDownloadRunner | undefined = localFetch ? {
  parse: (input, type, cookies) => localFetch!.parse(input, type, cookies),
  add: async (items, destination) => (await localFetch!.add(items, destination, api.isPrivatePath(destination) ? api.getPrivateAccess() || null : null)).ids.length,
  savedLogins: appSettings?.platforms ? async () => (await appSettings!.platforms!.list()).map(item => item.site) : undefined,
} : undefined;

/** 本机逐条走外壳，服务器当前页合并为一次请求。两边的编号可能相同。 */
function downloadBatch(local: FetchTask[], server: api.DownloadTask[], refresh: () => void): BatchAction[] {
  const resume = (task: api.DownloadTask) => canRestartServerDownload(task) && task.method !== "POST";
  const operations: {
    label: string; icon: IconName; confirm?: string; command: "stop" | "resume" | "delete";
    local: (task: FetchTask) => boolean; server: (task: api.DownloadTask) => boolean;
  }[] = [
    { label: "暂停", icon: "pause", command: "stop", local: localActive, server: isActiveDownload,
      confirm: "本机任务将暂停，服务器任务将停止。支持续传的直链会保留断点，平台视频可能需要重新下载。" },
    { label: "继续", icon: "play", command: "resume", local: task => task.status === "paused" && !task.waitingAccess,
      server: task => task.status === "stopped" && resume(task) },
    { label: "重试", icon: "refresh", command: "resume", local: task => task.status === "failed" && !task.waitingAccess,
      server: task => task.status === "failed" && resume(task) },
    { label: "删除任务", icon: "trash", command: "delete", local: () => true, server: () => true,
      confirm: "删除所选下载记录并清理未完成的数据。已保存的文件会保留。" },
  ];
  const localActions = batchActions(local, task => `local:${task.id}`, operations.map(({ command, local, ...action }) => ({
    ...action, accepts: local,
    apply: ([task]) => localFetch!.control(task.id, command === "stop" ? "pause" : command === "delete" ? "cancel" : "resume"),
  })));
  const serverActions = batchActions(server, task => String(task.id), operations.map(({ command, server, ...action }) => ({
    ...action, accepts: server, limit: 500,
    apply: async tasks => {
      const result = await api.batchDownloads(command, tasks.map(task => task.id), tasks.some(task => task.private));
      window.dispatchEvent(new Event("tessera:downloads-changed"));
      refresh();
      return result;
    },
  })));
  return localActions.map((action, index) => {
    const remote = serverActions[index];
    return {
      ...action, accepts: key => action.accepts(key) || remote.accepts(key),
      async run(keys, valid) {
        const a = await action.run(keys.filter(key => key.startsWith("local:")), valid);
        const b = await remote.run(keys.filter(key => !key.startsWith("local:")), valid);
        return { done: a.done + b.done, skipped: a.skipped + b.skipped, failed: [...a.failed, ...b.failed], reason: a.reason || b.reason };
      },
    };
  });
}

export function DownloadsPage({ list, firstPage, retryLocal, onChanged, onOpenFolder, onCreated, prefill, onPrefillConsumed, onStats }: {
  firstPage?: DownloadFirstPage; retryLocal?: () => void;
  list: TransferList | null; onChanged: () => void; onOpenFolder: (prefix: string, privateSpace?: boolean) => void; onCreated?: () => void; prefill?: DownloadPrefill | null;
  onPrefillConsumed?: (nonce: number) => void;
  /** 状态栏左侧的摘要。 */ onStats?: (text: string) => void;
}) {
  // 锁定通知先于主进程的新任务列表到达，旧列表中的私密文件名、来源和操作也要立即收起。
  const unlocked = usePrivateUnlocked();
  const localTasks = useMemo(() => {
    if (!localFetch) return [];
    const tasks = list?.fetches ?? [];
    if (unlocked) return tasks;
    return tasks.map((task): FetchTask => task.private ? { ...task, name: "私密下载任务", destination: api.PRIVATE_PREFIX,
      target: null, source_host: "", kind: "http", site: null, error: null } : task);
  }, [list, unlocked]);
  const localCount = (status: string) => localTasks.filter(task => localFilter(task) === status).length;
  const localCompleted = localCount("completed");
  const [type, setType] = useState("");
  const d = useDownloadTasks({ fileType: type, onChanged, onCreated, prefill, onPrefillConsumed, firstPage, local: localRunner,
    localCleanup: localFetch ? { count: localCompleted, clear: localFetch.clear } : undefined });
  const { page, tasks, pagination, filter, counts, capabilities } = d;
  // 完成的文件显示封面；缺封面的（服务器下载的文件、刚上传还没生成的）在这一页补上，与文件列表相同。
  const local = useLocalTaskFiles(localTasks);
  const [covers, setCovers] = useState<Record<string, api.DownloadFile>>({});
  useEffect(() => {
    if (!unlocked) setCovers(current => Object.fromEntries(Object.entries(current).filter(([key]) => !api.isPrivatePath(key))));
  }, [unlocked]);
  // 本页补图刚完成时借用临时规格，服务器返回带修订号的封面后立即使用正式版本。
  const serverFile = useCallback((task: api.DownloadTask) => {
    const file = task.status === "completed" && !task.trashed ? task.file : null;
    return file && !file.thumbnails?.length && covers[file.key]?.etag === file.etag ? covers[file.key] : file;
  }, [covers]);
  const serverFiles = useMemo(() => tasks.flatMap(task => serverFile(task) ?? []), [tasks, serverFile]);
  const coverFiles = useMemo((): api.DownloadFile[] => [...local.files, ...serverFiles], [local.files, serverFiles]);
  useThumbnailBackfill(coverFiles, Boolean(page), (file, variants) => {
    const saved = local.files.find(item => item.key === file.key && item.etag === file.etag);
    if (saved) local.update({ ...saved, ...coverFields(variants) });
    else setCovers(current => ({ ...current, [file.key]: { ...file, ...coverFields(variants) } }));
  });
  const shownLocal = useMemo(() => {
    const query = d.query.toLowerCase();
    const matching = localTasks.filter(task => (!filter || localFilter(task) === filter)
      && (!type || ((!task.private || unlocked) && (task.kind === "http" ? taskType(task.name) : "video") === type))
      && (!query || `${task.name}\n${task.destination}\n${task.source_host}`.toLowerCase().includes(query)));
    const bySize = d.sort === "large" || d.sort === "small";
    const direction = d.sort === "new" || d.sort === "large" ? -1 : 1;
    return matching.sort((a, b) => {
      const difference = bySize ? (a.size ?? -1) - (b.size ?? -1) : a.created_at - b.created_at;
      return direction * difference || a.id.localeCompare(b.id);
    });
  }, [localTasks, filter, type, unlocked, d.query, d.sort]);
  const localReady = !localFetch || list !== null;
  const total = page && localReady ? page.total + shownLocal.length : null;
  const allCount = counts && localReady ? counts.active + counts.completed + counts.failed + counts.stopped + localTasks.length : undefined;
  const count = (status: "active" | "stopped" | "completed" | "failed") =>
    counts && localReady ? counts[status] + localCount(status) || undefined : undefined;
  const activeTotal = count("active");
  const summary = total !== null ? [`${total} 个任务`, activeTotal && !filter && !type && !d.query ? `${activeTotal} 个进行中` : ""].filter(Boolean).join(" · ")
    : pagination.error ? "服务器任务读取失败" : !page ? "正在读取服务器任务" : retryLocal ? "本机任务读取失败" : "正在读取本机任务";
  useEffect(() => { onStats?.(summary); }, [summary, onStats]);
  const options: { value: string; label: string; count?: number }[] = [
    { value: "", label: "全部", count: allCount || undefined },
    { value: "active", label: "进行中", count: activeTotal },
    { value: "stopped", label: "已停止", count: count("stopped") },
    { value: "completed", label: "已完成", count: count("completed") },
    { value: "failed", label: "失败", count: count("failed") },
  ];
  const cleanButton = useRef<HTMLButtonElement>(null);
  const cleanup = useFileMenu(cleanButton, "cleanup");
  const clean = () => cleanup.show([
    { id: "completed", label: "清除全部已完成的任务记录", enabled: !counts || counts.completed + localCompleted > 0 },
    { id: "failed", label: "清除全部失败的服务器任务", enabled: !counts || counts.failed > 0 },
  ], choice => {
    if (choice === "completed" || choice === "failed") d.setClearing(choice);
  }, { trigger: cleanButton.current ?? undefined });

  const localRows = shownLocal.map((task): TaskRow => {
    const folder = task.target ? parentFolder(task.target) : task.destination, location = api.privatePathLabel(folder);
    const reveal = task.status === "done" ? () => onOpenFolder(folder, task.private) : undefined;
    const file = task.status === "done" ? local.file(task) : null;
    const control = (action: "pause" | "resume" | "remove" | "cancel") =>
      void localFetch!.control(task.id, action).catch(reason => toast.error(api.errorMessage(reason, "无法操作这项任务")));
    const pause = localActive(task) ? () => control("pause") : undefined;
    const resume = task.status === "paused" || task.status === "failed" ? () => control("resume") : undefined;
    const menu = () => menuGroups<TaskAction>(
      [reveal && { id: "reveal", label: "打开所在文件夹", run: reveal }],
      [pause && { id: "pause", label: "暂停", run: pause }, resume && { id: "resume", label: task.status === "failed" ? "重试" : "继续", run: resume }],
      [task.status === "failed" && task.error && { id: "copy-error", label: "复制失败原因", run: () => void copyText(task.error!, "已复制失败原因") }],
      [{ id: "remove", label: task.status === "done" ? "移除记录" : "取消任务", run: () => control(task.status === "done" ? "remove" : "cancel") }],
    );
    const quick: { icon: IconName; label: string; run: () => void } | null = pause ? { icon: "pause", label: "暂停", run: pause }
      : resume ? { icon: task.status === "failed" ? "refresh" : "play", label: task.status === "failed" ? "重试" : "继续", run: resume }
      : reveal ? { icon: "folder", label: "打开所在文件夹", run: reveal } : null;
    return {
      key: `local:${task.id}`,
      icon: <TypeIcon reuse kind={task.kind === "http" ? getFileKind(file?.content_type ?? null, task.name) : "video"} cover={file ? api.fileThumbnail(file) : undefined} size="row" />,
      name: task.name, runner: RUNNER_LOCAL, place: location,
      title: `${task.name}\n在这台电脑上下载，保存到 ${location}${task.source_host ? `\n来源 ${task.site === "youtube" ? "YouTube · " : task.site === "x" ? "X · " : task.kind === "hls" ? "M3U8 · " : ""}${task.source_host}` : ""}`,
      status: localStatus(task),
      progress: localActive(task) || task.status === "paused" ? (task.status === "queued" ? 0 : task.percent) : undefined,
      tone: task.status === "failed" ? "error" : task.status === "done" || task.status === "paused" ? "muted" : undefined,
      size: task.size ? formatBytes(task.size) : "—", time: formatWhen(task.created_at / 1000),
      pinActions: task.status === "failed" || task.status === "paused",
      onOpen: reveal,
      actions: quick && <RowAction icon={quick.icon} label={quick.label} onClick={quick.run} />,
      menu, more: true,
    };
  });

  const rows = tasks.map((task): TaskRow => {
    const name = downloadTaskName(task), folder = downloadTaskFolder(task), location = api.privatePathLabel(folder);
    const completed = task.status === "completed", active = isActiveDownload(task);
    const canRestart = canRestartServerDownload(task);
    const file = serverFile(task);
    const preview = file && canPreviewDownload(file) ? () => void d.openDownloadedFile(task.id, file) : undefined;
    const reveal = completed && canOpenDownloadFolder(task) ? () => onOpenFolder(folder, task.private) : undefined;
    const stop = active ? () => d.setConfirm({ task, action: "stop" }) : undefined;
    const resume = canRestart && (task.status === "stopped" || task.status === "failed")
      ? () => task.method === "POST" ? d.setConfirm({ task, action: "resume" }) : void d.control(task, "resume") : undefined;
    const busy = d.busy.has(task.id);
    const menu = () => menuGroups<TaskAction>(
      [preview && { id: "preview", label: "打开", run: preview }, reveal && { id: "reveal", label: "打开所在文件夹", run: reveal }],
      [stop && { id: "stop", label: "停止下载", run: stop }, resume && { id: "resume", label: task.status === "failed" ? "重试" : "继续下载", run: resume },
        movableDownload(task) && task.status !== "running" && { id: "now", label: "立即下载", run: () => d.setNow(task) },
        task.status === "running" && d.diagnostics && { id: "diagnose", label: "下载诊断", run: () => d.setDiagnosing(task.id) }],
      [movableDownload(task) && { id: "move", label: "更改保存位置", run: () => d.setRelocating([task]) },
        canRestart && { id: "edit", label: "更新下载参数", run: () => d.setEdit(task) },
        canRestart && { id: "restart", label: "重新下载", run: () => d.setConfirm({ task, action: "restart" }) }],
      [task.source && { id: "copy-source", label: "复制来源链接", run: () => void copySource(task) },
        task.source && { id: "open-source", label: "在浏览器中打开来源", run: () => openSource(task) },
        (task.status === "failed" || task.status === "interrupted") && task.error && { id: "copy-error", label: "复制失败原因", run: () => void copyText(task.error!, "已复制失败原因") }],
      [{ id: "delete", label: "删除任务", run: () => d.setConfirm({ task, action: "delete" }) }],
    );
    const kind = task.kind === "hls" ? "video" : task.private && !api.isPrivatePath(task.key) ? "other" : getFileKind(file?.content_type ?? null, task.key);
    const percent = downloadPercent(task);
    const status = statusText(task);
    const source = task.platform === "x" ? "X" : task.platform === "youtube" ? "YouTube" : task.kind === "hls" ? "M3U8" : "";
    const size = task.size || (completed ? task.stored_bytes || task.received : 0);
    const quick: { icon: IconName; label: string; run: () => void } | null = stop ? { icon: "pause", label: "停止下载", run: stop }
      : resume ? { icon: task.status === "failed" ? "refresh" : "play", label: task.status === "failed" ? "重试" : "继续下载", run: resume }
      : reveal ? { icon: "folder", label: "打开所在文件夹", run: reveal } : null;
    return {
      key: String(task.id),
      icon: <TypeIcon reuse kind={kind} cover={file ? api.fileThumbnail(file) : undefined} size="row" />,
      name, sub: task.trashed ? "文件已删除" : undefined, runner: RUNNER_SERVER, place: location,
      title: `${name}\n保存到 ${location}${task.source_host ? `\n来源 ${source ? `${source} · ` : ""}${task.source_host}` : ""}`,
      status: busy ? "正在处理" : status,
      progress: active || task.status === "stopped" ? (task.status === "queued" ? 0 : percent) : undefined,
      tone: task.status === "failed" ? "error" : completed || task.status === "stopped" ? "muted" : undefined,
      size: size ? formatBytes(size) : "—", time: formatWhen(task.created_at),
      pinActions: task.status === "failed" || task.status === "stopped" || task.status === "interrupted",
      onOpen: preview ?? reveal,
      actions: !busy && quick && <RowAction icon={quick.icon} label={quick.label} onClick={quick.run} />,
      menu: busy ? undefined : menu, more: true,
    };
  });

  const notice = !page && pagination.error && localRows.length ? "服务器任务读取失败，当前仅显示本机任务。"
    : page && d.refreshError ? "服务器任务暂未更新，以下为上次读取的结果。" : capabilities?.pressure;
  const loadingServer = !page && pagination.loading && localRows.length > 0;
  const refreshLatest = useRef(d.refreshTasks);
  useEffect(() => { refreshLatest.current = d.refreshTasks; }, [d.refreshTasks]);
  const changingPage = d.search.trim() !== d.query || (pagination.loading && Boolean(page));
  const batch = changingPage ? [] : downloadBatch(
    shownLocal.filter(task => !task.private || unlocked),
    tasks.filter(task => (!task.private || unlocked) && !d.busy.has(task.id)), () => refreshLatest.current());
  const filtered = Boolean(d.query || filter || type);
  const empty = Boolean(localReady && page && !page.total && !localTasks.length && !filtered && !d.search && !pagination.hasPrevious && !notice);
  return <div className="dk-transfers dk-remote-downloads">
    <section className="dk-transfer-section" aria-label="下载任务">
      <div className={`dk-task-filter${empty ? " is-empty" : ""}`}>
        {!empty && <Segmented label="任务状态" showLabels value={filter} onChange={d.setFilter} options={options} />}
        {!empty && <TaskTypeFilter value={type} onChange={setType} />}
        {!empty && <label className="dk-task-search">
          <Icon name="search" size={14} />
          <input type="search" value={d.search} placeholder="搜索名称、路径或来源" aria-label="搜索下载任务" onChange={event => d.setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter") d.setQuery(d.search.trim());
              if (event.key === "Escape" && d.search) { event.stopPropagation(); d.setSearch(""); d.setQuery(""); }
            }} />
        </label>}
        <div className="dk-task-filter-actions">
          {cleanup.popup}
          {!empty && <button ref={cleanButton} type="button" className="dk-button is-ghost" aria-haspopup="menu" onClick={clean}><Icon name="trash" size={14} />清理</button>}
          <button type="button" className="dk-button is-ghost" onClick={d.refreshTasks} disabled={pagination.loading || pagination.refreshing}><Icon name="refresh" size={14} />刷新</button>
          {!empty && <button type="button" className="dk-button is-primary" onClick={() => d.setNewTask(true)}><Icon name="plus" size={14} />添加下载</button>}
        </div>
      </div>
      {localFetch && retryLocal && <TransferReadError retry={retryLocal} />}
      {notice && <p className="dk-task-notice" role="status"><Icon name="alert" size={14} /><span>{notice}</span>
        {(d.refreshError || pagination.error) && <button type="button" className="dk-button is-ghost" onClick={d.refreshTasks}>重试</button>}</p>}
      <TaskTable label="下载任务" batch={batch} scope={JSON.stringify([filter, type, d.query, d.sort, d.pageSize, pagination.number, unlocked])}
        rows={[...localRows, ...rows]} columns={{ status: "状态", size: "大小", time: "添加时间", runner: "执行", place: "保存到" }}
        sorting={{ value: SORT_TO_STATE[d.sort], onChange: value => d.setSort(stateToSort(value)), columns: ["size", "time"] }}
        empty={!page && pagination.error ? <EmptyState icon="alert" title="任务加载失败" description={pagination.error}
            action={<button type="button" className="dk-button" onClick={d.refreshTasks}>重试</button>} />
          : page && !localReady && retryLocal ? null
          : !page || !localReady ? <div className="dk-transfer-loading" role="status"><span className="spinner" aria-hidden="true" />{summary}</div>
          : filtered ? <EmptyState icon="search" title="没有匹配的任务" description="试试其他关键词或任务状态。"
            action={<button type="button" className="dk-button" onClick={() => { d.setSearch(""); d.setQuery(""); d.setFilter(""); setType(""); }}>清除筛选</button>} />
          : <EmptyState icon="download" title="还没有下载任务" description={localFetch
            ? "粘贴文件直链、M3U8、YouTube 或 X 链接，解析后选择要下载的文件。"
            : `${downloadInputHint(capabilities)}下载由服务器完成，退出 Tessera 后任务仍会继续；网络中断会自动重试，删除任务会保留已保存的文件。`}
            action={empty && <button type="button" className="dk-button is-primary" onClick={() => d.setNewTask(true)}><Icon name="plus" size={14} />添加下载</button>} />} />
      {loadingServer && <div className="dk-server-loading" role="status"><span className="spinner" aria-hidden="true" />正在读取服务器任务</div>}
      {page && (pagination.hasPrevious || pagination.hasNext) && <footer className="dk-task-pages">
        <Pagination {...pagination} loading={pagination.loading || pagination.refreshing} total={page.total} pageSize={d.pageSize} changePageSize={d.changePageSize} sizes={d.sizes} />
      </footer>}
    </section>
    {d.dialogs}
  </div>;
}
