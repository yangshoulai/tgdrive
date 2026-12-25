/**
 * 桌面端的「下载任务」页：与传输页同一套任务表（task-table.tsx）。
 * 任务少时本机与服务器合并显示，超出一页时按执行位置切换。v38 起本机下载任务由主进程分页；
 * 服务器任务按服务端分页、排序与筛选，数据、操作和对话框沿用网页端的 useDownloadTasks。新建对话框可选择执行位置。
 */
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import { appSettings, localFetch, menuGroups, transfers, type FetchPage, type FetchTask, type TransferList } from "./native";
import { LoadingState, EmptyState, Icon, Segmented, copyText, formatBytes, toast, type IconName } from "../ui";
import { getFileKind } from "../files";
import { canOpenDownloadFolder, canPreviewDownload, canRestartServerDownload, copySource, downloadInputHint, downloadPercent, downloadStatusLabel, downloadTaskName, elapsed, movableDownload, openSource, seconds, useDownloadTasks, type DownloadFirstPage, type LocalDownloadRunner } from "../user/downloads";
import { parentFolder } from "../user/download-query";
import { downloadTaskFolder, isActiveDownload, type DownloadPrefill } from "../user/download-state";
import { usePrivateUnlocked } from "../user/private-session";
import { useFileMenu } from "./file-menu";
import { TypeIcon, rowCover } from "./file-icon";
import { TransferReadError, priorityAction } from "./transfers";
import { coverFields, useThumbnailBackfill } from "../user/thumbnail-backfill";
import { batchActions, taskType, TaskTypeFilter, type BatchAction } from "./task-batch";
import { RowAction, TaskPagination, TaskTable, formatWhen, type DeferredTaskRow, type SortState, type TaskAction, type TaskRow } from "./task-table";

const SORT_TO_STATE: Record<api.DownloadSort, NonNullable<SortState>> = {
  new: { key: "time", desc: true }, old: { key: "time", desc: false }, large: { key: "size", desc: true }, small: { key: "size", desc: false },
};
const stateToSort = (value: SortState): api.DownloadSort => !value ? "new"
  : value.key === "size" ? value.desc ? "large" : "small" : value.desc ? "new" : "old";

function statusText(task: api.DownloadTask) {
  // 桌面端的任务列表统一用「等待中」（与传输、压缩一致），网页端沿用「排队中」。
  const label = task.status === "queued" && !(task.priority > 0) ? "等待中" : downloadStatusLabel(task), percent = downloadPercent(task);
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
  if (task.status === "done") return task.kind === "remux" ? (task.phase === "unchanged" ? "结构正常，不需要优化" : "已优化为普通 MP4，原版本在回收站") : "已完成";
  if (task.status === "failed") return `失败${task.error ? `：${task.error}` : ""}`;
  if (task.status === "queued") return "等待中";
  if (task.status === "paused") return task.waitingAccess ? "等待解锁私密空间" : "已暂停";
  const remux = task.kind === "remux";
  const label = task.status === "uploading" ? (remux ? "上传新版本" : "上传中") : task.phase === "muxing" ? (remux ? "转换为普通 MP4" : "封装 MP4")
    : task.phase === "preparing" ? "准备上传" : task.detail || (remux ? "下载原视频" : "下载中");
  return [label, percent, task.status === "running" && task.speed > 0 && `${formatBytes(task.speed)}/s`,
    task.status === "running" && task.phase === "downloading" && !task.size && task.bytes > 0 && `已下载 ${formatBytes(task.bytes)}`].filter(Boolean).join(" · ");
}

/** 只为已完成、当前仍可访问的本机任务读取封面信息。锁定或退出后不接受旧请求的结果。 */
const localFiles = new Map<string, { file: api.FileItem; until: number }>();
let fileGeneration = 0;
if (typeof window !== "undefined") {
  for (const name of ["tessera:logout", "tgdrive:session-expired"]) {
    window.addEventListener(name, () => { fileGeneration++; localFiles.clear(); });
  }
  const clearPrivate = () => {
    fileGeneration++;
    for (const key of localFiles.keys()) if (api.isPrivatePath(key)) localFiles.delete(key);
  };
  window.addEventListener("tessera:private-locked", clearPrivate);
  window.addEventListener("tessera:private-access", event => { if (!(event as CustomEvent).detail) clearPrivate(); });
}
function useLocalTaskFiles(tasks: FetchTask[]) {
  const [revision, setRevision] = useState(0);
  const [refresh, setRefresh] = useState(0);
  // 进度更新会替换任务对象，只有目标变化时才重启读取。
  const targetList = useMemo(() => JSON.stringify(tasks.flatMap(task =>
    task.status === "done" && task.target ? [task.target] : [])), [tasks]);
  const targets = useMemo(() => new Set<string>(JSON.parse(targetList)), [targetList]);
  useEffect(() => {
    const controller = new AbortController(), generation = fileGeneration;
    let retry: number | undefined;
    const missing = [...targets].filter(key => (localFiles.get(key)?.until ?? 0) <= Date.now());
    // 只核对本页，普通与私密路径分别提交。重进或回翻时先沿用同一会话已知的封面。
    void (async () => {
      for (const secret of [false, true]) {
        const paths = missing.filter(key => api.isPrivatePath(key) === secret);
        for (let offset = 0; offset < paths.length; offset += 200) {
          const batch = paths.slice(offset, offset + 200);
          const result = await api.thumbnailStatus(batch, controller.signal).catch(() => null);
          if (controller.signal.aborted || generation !== fileGeneration) return;
          if (!result) {
            if (retry === undefined) retry = window.setTimeout(() => setRefresh(n => n + 1), 15000);
            continue;
          }
          for (const key of batch) {
            const info = result.files[key];
            localFiles.delete(key);
            if (info) localFiles.set(key, { file: { key, content_type: null, ...info }, until: Date.now() + 60_000 });
          }
          while (localFiles.size > 4096) localFiles.delete(localFiles.keys().next().value!);
          startTransition(() => setRevision(value => value + 1));
        }
      }
    })();
    return () => { controller.abort(); window.clearTimeout(retry); };
  }, [targets, refresh]);
  const update = useCallback((file: api.FileItem) => {
    if (!localFiles.has(file.key)) return;
    localFiles.set(file.key, { file, until: Date.now() + 60_000 });
    setRevision(value => value + 1);
  }, []);
  useEffect(() => {
    const updated = (event: Event) => update((event as CustomEvent<api.FileItem>).detail);
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, updated);
  }, [update]);
  const files = useMemo(() => [...targets].flatMap(target => localFiles.get(target)?.file ?? []), [targets, revision]);
  const reload = () => {
    for (const key of targets) {
      const cached = localFiles.get(key);
      if (cached) cached.until = 0;
    }
    setRefresh(n => n + 1);
  };
  return { reload, file: (task: FetchTask) => task.target && targets.has(task.target) ? localFiles.get(task.target)?.file ?? null : null, files, update };
}

const RUNNER_LOCAL = <span className="dk-tag is-accent">本机</span>, RUNNER_SERVER = <span className="dk-tag">服务器</span>;

const localRunner: LocalDownloadRunner | undefined = localFetch ? {
  parse: (input, type, cookies) => localFetch!.parse(input, type, cookies),
  add: async (items, destination) => (await localFetch!.add(items, destination, api.isPrivatePath(destination) ? api.getPrivateAccess() || null : null)).ids.length,
  magnet: localFetch.magnet && {
    parse: localFetch.magnet.parse,
    cancel: localFetch.magnet.cancel,
    select: (id, indexes, destination) => localFetch!.magnet!.select(id, indexes, destination, api.isPrivatePath(destination) ? api.getPrivateAccess() : null),
    onProgress: localFetch.magnet.onProgress,
    route: localFetch.magnet.route,
    openSettings: appSettings ? () => void appSettings!.open("proxy") : undefined,
  },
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

function maskedTask(task: FetchTask, unlocked: boolean): FetchTask {
  return !unlocked && task.private
    ? { ...task, name: "私密下载任务", destination: api.PRIVATE_PREFIX, target: null, source_host: "", kind: "http", site: null, error: null } : task;
}

function localMatches(task: FetchTask, type: string, query: string, unlocked: boolean) {
  if (type && ((task.private && !unlocked) || (task.kind === "http" || task.kind === "magnet" ? taskType(task.name) : "video") !== type)) return false;
  return !query || [task.name, task.destination, task.source_host].some(value => value.toLowerCase().includes(query));
}

function sortLocal(tasks: FetchTask[], sort: api.DownloadSort) {
  const bySize = sort === "large" || sort === "small", direction = sort === "new" || sort === "large" ? -1 : 1;
  return tasks.sort((a, b) => direction * (bySize ? (a.size ?? -1) - (b.size ?? -1) : a.created_at - b.created_at)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** v38 按页查询本机任务。只有按名称、来源或文件类型筛选时才分批查找匹配项。 */
function useLocalPage(list: TransferList | null, unlocked: boolean, filter: string, type: string, query: string, sort: api.DownloadSort, size: number) {
  const scope = JSON.stringify([unlocked, filter, type, query, sort, size]);
  const [position, setPosition] = useState({ scope, number: 1 });
  useEffect(() => { setPosition(old => old.scope === scope ? old : { scope, number: 1 }); }, [scope]);
  const number = position.scope === scope ? position.number : 1;
  const goto = (value: number) => setPosition({ scope, number: value });
  const [result, setResult] = useState<{ scope: string; number: number; page: FetchPage }>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const read = localFetch?.page;
  const hasUploads = useRef(false);
  useEffect(() => {
    if (!read) return;
    let active = true, running = false, dirty = false, timer: number | undefined;
    const schedule = () => {
      if (!active || timer !== undefined || document.hidden) return;
      if (running) { dirty = true; return; }
      timer = window.setTimeout(load, query || type ? 2500 : 600);
    };
    async function load() {
      timer = undefined;
      if (!active || running || document.hidden) return;
      running = true;
      try {
        const start = (number - 1) * size, match = query.toLowerCase();
        const search = (match || type) && localFetch?.search;
        const scan = !search && Boolean(match || type);
        const limit = scan ? 500 : size;
        let offset = scan ? 0 : start;
        let page = search ? await search({ offset, limit, filter, sort, query, type, unlocked })
          : await read!({ offset, limit, filter, sort, after: scan ? "" : undefined });
        if (!active || document.hidden) return;
        if (scan) {
          const tasks: FetchTask[] = [];
          const end = page.total;
          while (true) {
            for (const value of page.tasks) {
              const task = maskedTask(value, unlocked);
              if (localMatches(task, type, match, unlocked)) tasks.push(task);
            }
            offset += limit;
            if (offset >= end || page.tasks.length < limit) break;
            const after = page.tasks[page.tasks.length - 1].id;
            page = await read!({ offset, limit, filter, sort, after });
            if (!active || document.hidden) return;
          }
          page = { ...page, total: tasks.length, tasks: sortLocal(tasks, sort).slice(start, start + size) };
        }
        if (start && start >= page.total) { goto(Math.max(1, Math.ceil(page.total / size))); return; }
        hasUploads.current = page.tasks.some(task => task.status === "uploading");
        setResult({ scope, number, page }); setFailed(false);
      } catch {
        if (active) { setFailed(true); timer = window.setTimeout(load, 5000); }
      } finally {
        running = false;
        if (dirty) { dirty = false; schedule(); }
      }
    }
    const stop = localFetch?.onChanged?.(schedule);
    const stopUploads = transfers?.onChanged(() => { if (!stop || hasUploads.current) schedule(); });
    document.addEventListener("visibilitychange", schedule);
    void load();
    return () => {
      active = false; window.clearTimeout(timer); stop?.(); stopUploads?.();
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [read, scope, number, refresh]);
  const legacy = useMemo(() => {
    if (read || (localFetch && !list)) return null;
    const tasks = (list?.fetches ?? []).map(task => maskedTask(task, unlocked));
    const counts = { active: 0, completed: 0, stopped: 0, failed: 0 };
    const match = query.toLowerCase();
    const matching = tasks.filter(task => {
      counts[localFilter(task)]++;
      return (!filter || filter === localFilter(task)) && localMatches(task, type, match, unlocked);
    });
    return { counts, total: matching.length, tasks: sortLocal(matching, sort).slice((number - 1) * size, number * size) };
  }, [list, scope, number, read]);
  const page = read ? (result?.scope === scope ? result.page : null) : legacy;
  const pending = Boolean(read && (!page || result?.number !== number));
  useEffect(() => {
    if (legacy && number > 1 && !legacy.tasks.length) goto(Math.max(1, Math.ceil(legacy.total / size)));
  }, [legacy, number, size]);
  const tasks = useMemo(() => (page?.tasks ?? []).map(task => maskedTask(task, unlocked)), [page, unlocked]);
  return { page, tasks, failed, pending, number: pending ? result?.number ?? 1 : number, goto, reload: () => setRefresh(value => value + 1) };
}

export function DownloadsPage({ list, firstPage, retryLocal, onChanged, onOpenFolder, onCreated, prefill, onPrefillConsumed, onStats }: {
  firstPage?: DownloadFirstPage; retryLocal?: () => void;
  list: TransferList | null; onChanged: () => void; onOpenFolder: (prefix: string, privateSpace?: boolean) => void; onCreated?: () => void; prefill?: DownloadPrefill | null;
  onPrefillConsumed?: (nonce: number) => void;
  /** 状态栏左侧的摘要。 */ onStats?: (text: string) => void;
}) {
  const unlocked = usePrivateUnlocked();
  const [type, setType] = useState("");
  const [localCompleted, setLocalCompleted] = useState(0);
  const d = useDownloadTasks({ fileType: type, onChanged, onCreated, prefill, onPrefillConsumed, firstPage, local: localRunner,
    localCleanup: localFetch ? { count: localCompleted, clear: localFetch.clear } : undefined });
  const { page, pagination, filter, counts, capabilities } = d;
  const native = useLocalPage(list, unlocked, filter, type, d.query, d.sort, d.pageSize);
  const localCounts = native.page?.counts;
  const localTotal = native.page?.total ?? 0;
  const localAll = localCounts ? Object.values(localCounts).reduce((sum, n) => sum + n, 0) : 0;
  useEffect(() => { if (localCounts) setLocalCompleted(localCounts.completed); }, [localCounts]);
  const [runner, setRunner] = useState<"local" | "server">("local");
  const split = Boolean(localTotal && page?.total && page.total + localTotal > d.pageSize);
  const showServer = !split || runner === "server";
  const tasks = useMemo(() => showServer ? d.tasks : [], [d.tasks, showServer]);
  const shownLocal = useMemo(() => split && showServer ? [] : native.tasks, [split, showServer, native.tasks]);
  const local = useLocalTaskFiles(shownLocal);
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
  const localReady = Boolean(native.page);
  const total = page && localReady ? page.total + localTotal : null;
  const allCount = counts && localReady ? counts.active + counts.completed + counts.failed + counts.stopped + localAll : undefined;
  const count = (status: "active" | "stopped" | "completed" | "failed") =>
    counts && localCounts ? counts[status] + localCounts[status] || undefined : undefined;
  const activeTotal = count("active");
  const summary = total !== null ? [`${total} 个任务`, activeTotal && !filter && !type && !d.query ? `${activeTotal} 个进行中` : ""].filter(Boolean).join(" · ")
    : pagination.error ? "服务器任务读取失败" : !page ? "正在读取服务器任务" : retryLocal || native.failed ? "本机任务读取失败" : "正在读取本机任务";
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

  const localRow = (task: FetchTask): TaskRow => {
    const folder = task.target ? parentFolder(task.target) : task.destination, location = api.privatePathLabel(folder);
    const reveal = task.status === "done" ? () => onOpenFolder(folder, task.private) : undefined;
    const file = task.status === "done" ? local.file(task) : null;
    const control = (action: "pause" | "resume" | "remove" | "cancel") =>
      void localFetch!.control(task.id, action).catch(reason => toast.error(api.errorMessage(reason, "无法操作这项任务")));
    const pause = localActive(task) ? () => control("pause") : undefined;
    const resume = task.status === "paused" || task.status === "failed" ? () => control("resume") : undefined;
    const menu = () => menuGroups<TaskAction>(
      [reveal && { id: "reveal", label: "打开所在文件夹", run: reveal }],
      [task.status === "queued" && (!task.private || unlocked) && priorityAction("fetch", task.id), pause && { id: "pause", label: "暂停", run: pause }, resume && { id: "resume", label: task.status === "failed" ? "重试" : "继续", run: resume }],
      [task.status === "failed" && task.error && { id: "copy-error", label: "复制失败原因", run: () => void copyText(task.error!, "已复制失败原因") }],
      [{ id: "remove", label: "删除任务", run: () => control(task.status === "done" ? "remove" : "cancel") }],
    );
    const quick: { icon: IconName; label: string; run: () => void } | null = pause ? { icon: "pause", label: "暂停", run: pause }
      : resume ? { icon: task.status === "failed" ? "refresh" : "play", label: task.status === "failed" ? "重试" : "继续", run: resume }
      : reveal ? { icon: "folder", label: "打开所在文件夹", run: reveal } : null;
    return {
      key: `local:${task.id}`,
      icon: <TypeIcon reuse kind={task.kind === "http" || task.kind === "magnet" ? getFileKind(file?.content_type ?? null, task.name) : "video"} cover={file ? rowCover(file) : undefined} size="row" />,
      name: task.name, runner: RUNNER_LOCAL, place: location,
      title: task.kind === "remux" ? `${task.name}\n优化视频播放：在这台电脑上转成普通 MP4，再替换 ${location} 里的原文件` : `${task.name}\n在这台电脑上下载，保存到 ${location}${task.source_host ? `\n来源 ${task.site === "youtube" ? "YouTube · " : task.site === "x" ? "X · " : task.kind === "hls" ? "M3U8 · " : ""}${task.source_host}` : ""}`,
      status: localStatus(task),
      progress: localActive(task) || task.status === "paused" ? (task.status === "queued" ? 0 : task.percent) : undefined,
      tone: task.status === "failed" ? "error" : task.status === "done" || task.status === "paused" ? "muted" : undefined,
      size: task.size ? formatBytes(task.size) : "—", time: formatWhen(task.created_at / 1000),
      pinActions: task.status === "failed" || task.status === "paused",
      onOpen: reveal,
      actions: quick && <RowAction icon={quick.icon} label={quick.label} text={task.status === "failed" && resume ? "重试" : undefined} onClick={quick.run} />,
      menu, more: true,
    };
  };
  const localRows = shownLocal.map((task): DeferredTaskRow => ({ key: `local:${task.id}`, name: task.name, render: () => localRow(task) }));

  const serverRow = (task: api.DownloadTask): TaskRow => {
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
      [stop && { id: "stop", label: "停止", run: stop }, resume && { id: "resume", label: task.status === "failed" ? "重试" : "继续", run: resume },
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
    const quick: { icon: IconName; label: string; run: () => void } | null = stop ? { icon: "pause", label: "停止", run: stop }
      : resume ? { icon: task.status === "failed" ? "refresh" : "play", label: task.status === "failed" ? "重试" : "继续", run: resume }
      : reveal ? { icon: "folder", label: "打开所在文件夹", run: reveal } : null;
    return {
      key: String(task.id),
      icon: <TypeIcon reuse kind={kind} cover={file ? rowCover(file) : undefined} size="row" />,
      name, sub: task.trashed ? "文件已删除" : undefined, runner: RUNNER_SERVER, place: location,
      title: `${name}\n保存到 ${location}${task.source_host ? `\n来源 ${source ? `${source} · ` : ""}${task.source_host}` : ""}`,
      status: busy ? "正在处理" : status,
      progress: active || task.status === "stopped" ? (task.status === "queued" ? 0 : percent) : undefined,
      tone: task.status === "failed" ? "error" : completed || task.status === "stopped" ? "muted" : undefined,
      size: size ? formatBytes(size) : "—", time: formatWhen(task.created_at),
      pinActions: task.status === "failed" || task.status === "stopped" || task.status === "interrupted",
      onOpen: preview ?? reveal,
      actions: !busy && quick && <RowAction icon={quick.icon} label={quick.label} text={task.status === "failed" && resume ? "重试" : undefined} onClick={quick.run} />,
      menu: busy ? undefined : menu, more: true,
    };
  };
  const rows = tasks.map((task): DeferredTaskRow => ({ key: String(task.id), name: task.key, render: () => serverRow(task) }));

  // 两个来源都能在一页展示时，统一添加时间的单位，再按用户选定的列合并。
  const combined = [...localRows, ...rows];
  if (localRows.length && rows.length) {
    const bySize = d.sort === "large" || d.sort === "small";
    const direction = d.sort === "large" || d.sort === "new" ? -1 : 1;
    const values = new Map<string, number>();
    shownLocal.forEach((task, i) => values.set(localRows[i].key, bySize ? task.size ?? -1 : task.created_at));
    tasks.forEach((task, i) => values.set(rows[i].key, bySize ? task.size ?? -1 : task.created_at * 1000));
    combined.sort((a, b) => direction * (values.get(a.key)! - values.get(b.key)!));
  }
  const notice = !page && pagination.error && localRows.length ? "服务器任务读取失败，当前仅显示本机任务。"
    : page && d.refreshError ? "服务器任务暂未更新，以下为上次读取的结果。" : capabilities?.pressure;
  const loadingServer = !page && pagination.loading && localRows.length > 0;
  const refreshLatest = useRef(d.refreshTasks);
  useEffect(() => { refreshLatest.current = d.refreshTasks; }, [d.refreshTasks]);
  const changingPage = (native.pending && Boolean(native.page)) || d.search.trim() !== d.query || (pagination.loading && Boolean(page));
  const batch = changingPage ? [] : downloadBatch(
    shownLocal.filter(task => !task.private || unlocked),
    tasks.filter(task => (!task.private || unlocked) && !d.busy.has(task.id)), () => refreshLatest.current());
  const filtered = Boolean(d.query || filter || type);
  const empty = Boolean(localReady && page && !page.total && !localAll && !filtered && !d.search && !pagination.hasPrevious && !notice);
  return <div className="dk-transfers dk-remote-downloads">
    <section className="dk-transfer-section" aria-label="下载任务">
      {/* 没有任务时不显示筛选栏：只剩「刷新」会孤零零占一行，列表本身每 15 秒自动刷新。 */}
      {empty ? cleanup.popup : <div className="dk-task-filter">
        {!empty && <Segmented label="任务状态" showLabels value={filter} onChange={d.setFilter} options={options} />}
        {!empty && <TaskTypeFilter value={type} onChange={setType} />}
        <div className="dk-task-commands">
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
            <button type="button" className="dk-button is-ghost" onClick={() => { d.refreshTasks(); native.reload(); local.reload(); }} disabled={pagination.loading || pagination.refreshing}><Icon name="refresh" size={14} />刷新</button>
            {!empty && <button type="button" className="dk-button is-primary" onClick={() => d.setNewTask(true)}><Icon name="plus" size={14} />添加下载</button>}
          </div>
        </div>
      </div>}
      {split && <div className="dk-task-runners"><Segmented label="执行位置" showLabels value={runner} onChange={setRunner}
        options={[{ value: "local", label: "本机", count: localTotal }, { value: "server", label: "服务器", count: page!.total }]} /></div>}
      {localFetch && (native.failed || retryLocal) && <TransferReadError retry={native.failed ? native.reload : retryLocal!} />}
      {notice && <p className="dk-task-notice" role="status"><Icon name="alert" size={14} /><span>{notice}</span>
        {(d.refreshError || pagination.error) && <button type="button" className="dk-button is-ghost" onClick={d.refreshTasks}>重试</button>}</p>}
      <TaskTable label="下载任务" batch={batch} scope={JSON.stringify([filter, type, d.query, d.sort, d.pageSize, pagination.number, native.number, split && runner, unlocked])}
        rows={combined} columns={{ status: "状态", size: "大小", time: "添加时间", runner: "执行", place: "保存到" }}
        sorting={{ value: SORT_TO_STATE[d.sort], onChange: value => d.setSort(stateToSort(value)), columns: ["size", "time"] }}
        empty={!page && pagination.error ? <EmptyState icon="alert" title="任务加载失败" description={pagination.error}
            action={<button type="button" className="dk-button" onClick={d.refreshTasks}>重试</button>} />
          : page && !localReady && (retryLocal || native.failed) ? null
          : !page || !localReady ? <LoadingState label={summary} />
          : filtered ? <EmptyState icon="search" title="没有匹配的任务" description="试试其他关键词或任务状态。"
            action={<button type="button" className="dk-button" onClick={() => { d.setSearch(""); d.setQuery(""); d.setFilter(""); setType(""); }}>清除筛选</button>} />
          : <EmptyState icon="link" title="还没有下载任务" description={localFetch
            ? "粘贴文件直链、M3U8、YouTube 或 X 链接。"
            : `${downloadInputHint(capabilities)}退出应用后，服务器仍会继续下载。`}
            action={empty && <button type="button" className="dk-button is-primary" onClick={() => d.setNewTask(true)}><Icon name="plus" size={14} />添加下载</button>} />} />
      {loadingServer && <div className="dk-server-loading" role="status"><span className="spinner" aria-hidden="true" />正在读取服务器任务</div>}
      {localTotal > d.sizes[0] && (!split || !showServer) &&
        <TaskPagination number={native.number} hasPrevious={native.number > 1} hasNext={native.number * d.pageSize < localTotal}
          previous={() => native.goto(native.number - 1)} next={() => native.goto(native.number + 1)} goto={native.goto}
          loading={native.pending} total={localTotal} pageSize={d.pageSize} changePageSize={d.changePageSize} sizes={d.sizes} />}
      {showServer && page && (pagination.hasPrevious || pagination.hasNext || (page.total > d.sizes[0] && (split || localTotal <= d.sizes[0]))) &&
        <TaskPagination {...pagination} loading={pagination.loading || pagination.refreshing} total={page.total}
          pageSize={d.pageSize} changePageSize={d.changePageSize} sizes={d.sizes} />}
    </section>
    {d.dialogs}
  </div>;
}
