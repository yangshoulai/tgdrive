import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { toast } from "../ui";

export function archiveLabel(key: string) {
  const volume = api.archiveVolumeName(key);
  return baseName(volume?.part ? volume.base : key);
}

export function archiveJobActive(job: api.ArchiveJob | null): job is api.ArchiveJob & { status: "queued" | "running" } {
  return job?.status === "queued" || job?.status === "running";
}

export const openArchiveTasks = () => window.dispatchEvent(new Event("tessera:open-archive-tasks"));
const taskAction = { label: "查看任务", onClick: openArchiveTasks };

function bindAccess(access: string | null) {
  const controller = new AbortController();
  const signal = controller.signal;
  const stop = () => controller.abort();
  const valid = () => !signal.aborted && (access === null || Boolean(access) && api.getPrivateAccess() === access
    && (!api.getPrivateAccessExpires() || Date.now() < api.getPrivateAccessExpires()));
  window.addEventListener("tgdrive:session-expired", stop, { signal });
  window.addEventListener("tessera:logout", stop, { signal });
  if (access !== null) {
    window.addEventListener("tessera:private-access", () => { if (!valid()) stop(); }, { signal });
    window.addEventListener("tessera:private-locked", event => { if ((event as CustomEvent<string>).detail === access) stop(); }, { signal });
  }
  if (!valid()) stop();
  return { signal, stop, valid };
}

function terminalAccessError(reason: unknown) {
  return reason instanceof api.ApiError && (reason.status === 401 || reason.code === "private_locked");
}

function watchArchiveJob(id: string, access: string | null, delay: number, onRead: (job: api.ArchiveJob | null) => void) {
  const scope = bindAccess(access);
  if (!scope.valid()) return scope.stop;
  let timer: number;
  async function tick() {
    if (!scope.valid()) { scope.stop(); return; }
    let job: api.ArchiveJob | null;
    try {
      const result = await api.archiveJobs([id], access !== null, scope.signal);
      job = result.jobs.find(item => item.id === id && item.private === (access !== null)) ?? null;
    } catch (reason) {
      if (!scope.valid() || terminalAccessError(reason)) { scope.stop(); return; }
      timer = window.setTimeout(tick, delay);
      return;
    }
    if (!scope.valid()) { scope.stop(); return; }
    onRead(job);
    if (archiveJobActive(job) && scope.valid()) timer = window.setTimeout(tick, delay);
    else scope.stop();
  }
  timer = window.setTimeout(tick, delay);
  scope.signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  return scope.stop;
}

function announceArchiveResult(job: api.ArchiveJob) {
  // 私密路径不必离开已授权的文件页。通用刷新也能让目标目录更新。
  if (job.private) {
    window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { all: true } }));
    return;
  }
  const folders = new Set([job.destination]);
  if (job.kind === "extract") {
    for (let folder = job.destination; folder;) {
      folder = parentPath(folder);
      folders.add(folder);
    }
    folders.add(parentPath(job.archive));
  }
  window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { folders: [...folders] } }));
}

function runInBackground(job: api.ArchiveJob, access: string | null, onOpen?: (folder: string) => void) {
  const verb = job.kind === "compress" ? "压缩" : "解压";
  toast.info(`${verb}在后台继续，完成后会提示`, taskAction);
  watchArchiveJob(job.id, access, 2000, current => {
    if (!current || archiveJobActive(current)) return;
    announceArchiveResult(current);
    if (current.status === "interrupted") {
      toast.info(`${verb}任务已中断`, taskAction);
      return;
    }
    if (current.private) {
      if (current.status !== "cancelled") toast.info(`${verb}任务已结束`, taskAction);
      return;
    }
    const name = archiveLabel(current.archive);
    if (current.status === "completed" && !current.failed) {
      const open = onOpen ? { label: "打开", onClick: () => onOpen(current.destination) } : taskAction;
      toast.success(current.kind === "compress" ? `已生成「${name}」` : `「${name}」已解压，共 ${current.done_files} 个文件`, open);
    } else if (current.status === "completed") toast.error(`「${name}」解压完成，${current.failed} 个文件失败`);
    else if (current.status === "failed") toast.error(`「${name}」${verb}失败：${current.error}`);
  });
}

/** 任务由服务端继续执行。前端仅在当前会话与原私密授权下跟踪。 */
export function useArchiveJobTracking(privateJob: boolean) {
  const [access] = useState(() => privateJob ? api.getPrivateAccess() : null);
  const scope = useRef<ReturnType<typeof bindAccess> | null>(null);
  const latest = useRef<api.ArchiveJob | null>(null);
  const [job, setJob] = useState<api.ArchiveJob | null>(null);
  const [missing, setMissing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => {
    const lifetime = bindAccess(access);
    scope.current = lifetime;
    return lifetime.stop;
  }, [access]);
  const update = useCallback((next: api.ArchiveJob | null) => {
    if (!scope.current?.valid()) return;
    const previous = latest.current;
    if (next && previous?.id === next.id && !archiveJobActive(previous)) return;
    latest.current = next;
    setJob(next);
    if (!archiveJobActive(next)) {
      setCancelling(false);
      if (next && archiveJobActive(previous)) announceArchiveResult(next);
    }
  }, []);
  const activeId = archiveJobActive(job) ? job.id : null;
  useEffect(() => {
    if (!activeId) return;
    return watchArchiveJob(activeId, access, 800, next => {
      if (latest.current?.id !== activeId || !archiveJobActive(latest.current)) return;
      if (!next) setMissing(true);
      update(next);
    });
  }, [activeId, access, update]);
  async function cancel() {
    const lifetime = scope.current;
    if (!archiveJobActive(job) || !lifetime?.valid() || cancelling) return;
    setCancelling(true);
    try {
      const next = await api.cancelArchiveJob(job.id, job.private, lifetime.signal);
      if (latest.current?.id === job.id) update(next);
    } catch (reason) {
      if (!lifetime.valid() || latest.current?.id !== job.id || !archiveJobActive(latest.current) || terminalAccessError(reason)) return;
      setCancelling(false);
      if (reason instanceof api.ApiError && reason.status === 404) { setMissing(true); update(null); }
      else toast.error(job.private ? "取消任务失败，请稍后重试" : api.errorMessage(reason, "取消失败"));
    }
  }
  return {
    job, missing, cancelling, update, cancel,
    requestScope: () => scope.current?.valid() ? scope.current : null,
    runInBackground: (onOpen?: (folder: string) => void) => {
      if (archiveJobActive(job) && scope.current?.valid()) runInBackground(job, access, onOpen);
    },
  };
}
