/**
 * 桌面端传输页与下载入口（docs/desktop-client-design.md §4.3、§4.4、§7.4）。
 * 下载、上传、用本机应用打开由主进程执行（native.ts 的 transfers）；没有本机路径的项目（如粘贴的图片）仍用网页端的上传队列。
 * 没有外壳（在浏览器里打开 /desktop/）时，下载退回浏览器下载。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { bookCoverSource, createBookThumbnails, createThumbnails, generateLoadedThumbnails, readImageSize, svgThumbnails, thumbnailSource } from "../thumbnails";
import type { UploadFile } from "../user/upload-selection";
import { ConfirmDialog, EmptyState, Icon, Notice, Segmented, Switch, downloadFile, formatBytes, toast } from "../ui";
import { getFileKind } from "../files";
import { PathSetting } from "./path-setting";
import { TypeIcon } from "./file-icon";
import { batchActions, taskType, TaskTypeFilter, TRANSFER_TYPES } from "./task-batch";
import { usePageSize } from "../pagination";
import { TaskPagination, readSort, type SortState, type SortColumn, RowAction, TaskFilterBar, TaskTable, formatWhen, matchQuery, type DeferredTaskRow, type FilterOption, type TaskAction, type TaskRow } from "./task-table";
import { usePrivateUnlocked } from "../user/private-session";
import type { UploadQueue } from "../user/uploads";
import { UploadsPage } from "../user/uploads";
import { appSettings, isMac, menuGroups, pendingSync, revealLabel, transfers, type DownloadTask, type OpenedFile, type PendingItem, type HistoryPage, type TransferActivity, type TransferList, type UploadTask } from "./native";
import type { Entry } from "./files";

export const transfersAvailable = Boolean(transfers);

/** 下载文件或文件夹：交给主进程的下载队列，保存到下载位置；没有外壳时用浏览器逐个下载文件。 */
export async function downloadEntries(entries: Entry[], ask = false) {
  if (!entries.length) return;
  // 私密空间的文件不进主进程的下载队列（它只处理普通空间）：由页面发起下载，地址带当前的私密授权；私密文件夹暂不能整体下载。
  const privateEntries = entries.filter(entry => api.isPrivatePath(entry.key));
  if (privateEntries.length) {
    const files = privateEntries.flatMap(entry => entry.kind === "file" ? [entry.file] : []);
    if (files.length < privateEntries.length) toast.info("私密空间的文件夹暂时不能整体下载，请进入文件夹选择文件");
    // 「下载到」只传递询问意图，本机路径由系统保存对话框决定。
    const access = api.getPrivateAccess(), csrf = api.getCsrf();
    let next = 0;
    const start = () => {
      if (!access || api.getPrivateAccess() !== access || api.getCsrf() !== csrf || Date.now() >= api.getPrivateAccessExpires()) return;
      const file = files[next++];
      downloadFile(api.contentUrl(file.key, true) + (ask ? "&ask_save=1" : ""), file.key.split("/").pop() ?? "下载");
      if (next < files.length) window.setTimeout(start, 200);
    };
    if (files.length) start();
    entries = entries.filter(entry => !api.isPrivatePath(entry.key));
    if (!entries.length) return;
  }
  if (!transfers) {
    const files = entries.flatMap(entry => entry.kind === "file" ? [entry.file] : []);
    if (!files.length) { toast.info("在浏览器中打开时不能下载文件夹"); return; }
    files.forEach((file, i) => window.setTimeout(() => downloadFile(api.contentUrl(file.key, true), file.key.split("/").pop() ?? "下载"), i * 200));
    return;
  }
  try {
    const result = await transfers.download(entries.map(entry => entry.kind === "file" ? { path: entry.key, etag: entry.file.etag, size: entry.file.size } : { path: entry.key }), ask);
    if (result.ids.length) toast.success(entries.length === 1 ? `开始下载「${entries[0].key.replace(/\/$/, "").split("/").pop()}」` : `开始下载 ${entries.length} 项`);
  } catch (reason) { toast.error(reason instanceof Error ? reason.message : "无法下载"); }
}

/** 用本机应用打开（§4.4）：修改保存后主进程会询问是否上传。 */
export async function openWithApp(file: api.FileItem) {
  if (!transfers) return;
  try {
    await transfers.openFile({ path: file.key, etag: file.etag, size: file.size, contentType: file.content_type ?? undefined });
    toast.info(`正在打开「${file.key.split("/").pop()}」，在本机修改并保存后可以上传为新版本`);
  } catch (reason) { toast.error(reason instanceof Error ? reason.message : "无法打开"); }
}

export const nativeUploads = Boolean(transfers?.upload);

/**
 * 确认上传后：有本机路径的文件交给主进程上传（关闭窗口、退出后继续），其余（粘贴的图片等）交给网页上传队列。
 * 规则与网页端相同：文件夹上传后公开时，全部成功后公开顶层文件夹；单独选择的文件分别公开。
 */
export async function startUpload(list: UploadFile[], isPublic: boolean, destination: string, fallback: (items: UploadFile[]) => void) {
  const privateSpace = api.isPrivatePath(destination);
  const shares = new Set<string>();
  const items = list.map(({ file, path }) => {
    const folder = isPublic && !privateSpace && path.includes("/") ? `${destination}${path.slice(0, path.indexOf("/") + 1)}` : undefined;
    if (folder) shares.add(folder);
    return { file, path: `${destination}${path}`, public: privateSpace ? undefined : isPublic && !folder };
  });
  if (!transfers?.upload) { fallback(list); return; }
  try {
    const result = await transfers.upload(items, destination, { share: [...shares], access: privateSpace ? api.getPrivateAccess() : undefined });
    if (result.rest.length) fallback(result.rest.map(index => list[index]));
    if (result.id) toast.success(list.length === 1 ? `开始上传「${list[0].file.name}」` : `开始上传 ${list.length} 个文件`);
  } catch (reason) { toast.error(reason instanceof Error ? reason.message : "无法上传"); }
}

/** 主进程上传的配合：同步私密空间的访问凭据；上传完成的文件在页面里生成封面、记录显示尺寸（与网页端上传相同）。 */
export function useNativeUploadSync(onUploaded: () => void) {
  useEffect(() => {
    if (!transfers?.setPrivateAccess) return;
    const sync = () => void transfers!.setPrivateAccess!(api.getPrivateAccess()).catch(() => undefined);
    sync();
    window.addEventListener("tessera:private-access", sync);
    window.addEventListener("tessera:private-locked", sync);
    return () => { window.removeEventListener("tessera:private-access", sync); window.removeEventListener("tessera:private-locked", sync); };
  }, []);
  const notify = useRef(onUploaded); notify.current = onUploaded;
  useEffect(() => {
    let timer: number | undefined, usageTimer: number | undefined;
    const folders = new Set<string>();
    // 队列随工作区销毁。旧账号未处理的文件不能在下一个账号下继续读取。
    const session = new AbortController();
    let privateJobs = new AbortController();
    let queue = Promise.resolve();
    const lock = () => {
      privateJobs.abort();
      privateJobs = new AbortController();
      for (const path of folders) if (api.isPrivatePath(path)) folders.delete(path);
    };
    window.addEventListener("tessera:private-locked", lock);
    const stop = transfers?.onUploaded?.(value => {
      // 单个文件立即通知当前目录，连续完成的文件按目录合并核对。
      const file = value as api.FileItem;
      if (file && typeof file.key === "string") {
        folders.add(file.key.slice(0, file.key.lastIndexOf("/") + 1));
        window.dispatchEvent(new CustomEvent<api.FileItem>(NATIVE_UPLOADED_EVENT, { detail: file }));
      }
      if (file && typeof file.key === "string" && typeof file.etag === "string") {
        const access = api.isPrivatePath(file.key) ? api.getPrivateAccess() : null;
        const signal = access === null ? session.signal : privateJobs.signal;
        queue = queue.then(() => {
          if (signal.aborted || (access !== null && (!access || access !== api.getPrivateAccess()))) return;
          return afterUpload(file, signal);
        }).catch(() => undefined);
      }
      window.clearTimeout(usageTimer);
      usageTimer = window.setTimeout(() => notify.current(), 500);
      if (timer === undefined) timer = window.setTimeout(() => {
        timer = undefined;
        if (folders.size) {
          window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { folders: [...folders] } }));
          folders.clear();
        }
      }, 500);
    });
    return () => {
      stop?.(); window.clearTimeout(timer); window.clearTimeout(usageTimer);
      window.removeEventListener("tessera:private-locked", lock);
      session.abort(); privateJobs.abort();
    };
  }, []);
}

/** 主进程上传完成的文件（detail 是服务端返回的文件信息）。 */
export const NATIVE_UPLOADED_EVENT = "tessera:native-uploaded";

/** 逐个处理：封面从内容地址读取（刚上传的文件已保存在本机，不走网络）；失败不影响上传结果。 */
async function afterUpload(file: api.FileItem, signal: AbortSignal) {
  const name = file.key.split("/").pop() ?? "";
  const url = api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size) + "&cover_read=1";
  const source = thumbnailSource(name, file.content_type, file.size);
  const book = bookCoverSource(file.key, file.content_type);
  let updated = false;
  let size: api.MediaSize | null = null;
  if (source === "video" && !file.dimensions) size = await videoSize(url, signal);
  if (!file.thumbnails?.length && !source && /\.svg$/i.test(name) && file.size <= 8 * 1024 * 1024) {
    const saved = await generateLoadedThumbnails(file, async claim => {
      const response = await fetch(url, { signal: claim });
      return response.ok ? svgThumbnails(await response.blob(), claim) : null;
    }, false, signal).catch(() => null);
    updated = Boolean(saved);
  } else if (!file.thumbnails?.length && file.thumbnail_status !== "unavailable" && (source || book)) {
    const saved = await generateLoadedThumbnails(file, claim => source
      ? createThumbnails({ url, size: file.size, signal: claim, onImageSize: value => { size = value; } }, source)
      : createBookThumbnails(file, claim), false, signal).catch(() => null);
    updated = Boolean(saved);
  }
  // 优先复用生成封面时的解码尺寸。已有封面或未取得生成权时仍可单独补尺寸。
  if (!file.dimensions && !signal.aborted) {
    if (source === "image" && !size) {
      size = await fetch(url, { signal }).then(async response => response.ok ? readImageSize(await response.blob()) : null).catch(() => null);
    }
    if (size && !signal.aborted) {
      const saved = await api.setMediaSize(file, size).then(value => value.saved, () => false);
      updated ||= saved;
    }
  }
  if (updated && !signal.aborted) {
    const latest = await api.fileInfo(file.key, signal);
    if (!signal.aborted && latest.etag === file.etag) api.announceFileUpdated(latest);
  }
}

/** 视频的显示尺寸：只读取元数据（按区间读取，不需要整个文件）。 */
function videoSize(url: string, signal: AbortSignal): Promise<api.MediaSize | null> {
  return new Promise(resolve => {
    const video = document.createElement("video");
    const done = (value: api.MediaSize | null) => {
      signal.removeEventListener("abort", cancel);
      window.clearTimeout(timer);
      video.onloadedmetadata = video.onerror = null;
      video.removeAttribute("src"); video.load(); resolve(value);
    };
    const cancel = () => done(null);
    const timer = window.setTimeout(cancel, 15000);
    signal.addEventListener("abort", cancel, { once: true });
    video.muted = true; video.preload = "metadata";
    video.onloadedmetadata = () => done(video.videoWidth && video.videoHeight ? { width: video.videoWidth, height: video.videoHeight } : null);
    video.onerror = cancel;
    video.src = url;
  });
}

/** 工作区各入口共用一份传输列表。设置窗口只在进入分区或重新打开时读取配置。 */
export function useTransferList(live = true, view: "all" | "activity" | "transfers" = "all") {
  const [activity, setActivity] = useState<TransferActivity | null>(null);
  const [list, setList] = useState<TransferList | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const bridge = transfers;
    if (!bridge) return;
    let active = true, reading = false, dirty = false, failures = 0;
    let timer: number | undefined, lastRead = 0;
    const summaryOnly = view === "activity" && Boolean(bridge.activity);
    const refresh = async () => {
      if (!active) return;
      window.clearTimeout(timer);
      if (document.hidden) return;
      if (reading) { dirty = true; return; }
      reading = true;
      lastRead = Date.now();
      try {
        let hasTransfers = false;
        if (view !== "all" && bridge.activity) {
          const counts = await bridge.activity();
          hasTransfers = counts.downloads + counts.uploads > 0;
          if (!active) return;
          setActivity(old => old && old.downloads === counts.downloads && old.uploads === counts.uploads
            && old.fetches === counts.fetches && old.modified === counts.modified ? old : counts);
          if (summaryOnly) {
            failures = 0; setFailed(false);
            return;
          }
        }
        const next = await bridge.list(bridge.history && (!live || view === "transfers") ? "overview" : view === "transfers" ? "transfers" : undefined);
        if (!active) return;
        failures = 0;
        setFailed(false);
        setList(next);
        // 进度通知到来时重置计时；仅在有传输且一秒没有新消息时补读速度。
        if (live && (hasTransfers || activeDownloads(next) || activeUploads(next) ||
            next.fetches?.some(task => task.status === "running" || task.status === "uploading" || task.status === "queued"))) {
          timer = window.setTimeout(refresh, 1000);
        }
      } catch {
        if (!active) return;
        dirty = false;
        setFailed(true);
        // 数据库或磁盘持续异常时，进度事件不能绕过退避反复触发失败的 IPC。
        failures = Math.min(5, failures + 1);
        if (!document.hidden) timer = window.setTimeout(refresh, Math.min(30000, 3000 * 2 ** (failures - 1)));
      } finally {
        reading = false;
        if (dirty && active) { dirty = false; schedule(); }
      }
    };
    const schedule = () => {
      if (!active || failures || document.hidden) return;
      if (reading) { dirty = true; return; }
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, Math.max(0, lastRead + (summaryOnly ? 900 : 500) - Date.now()));
    };
    const stop = live ? bridge.onChanged(schedule) : undefined;
    // 最小化或收进托盘时，任务仍由主进程执行。窗口重新显示后再取一次最新进度。
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      active = false; stop?.(); window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [live, attempt, view]);
  return { list, activity, setList, failed, retry: () => { setFailed(false); setAttempt(value => value + 1); } };
}

export function TransferReadError({ retry }: { retry: () => void }) {
  return <Notice tone="warning" role="alert">暂时无法读取传输记录，将自动重试。若持续失败，请在「{appSettings?.performance ? "性能与诊断" : "帮助与关于"}」中导出诊断信息。
    <button className="link-button" type="button" onClick={retry}>立即重试</button>
  </Notice>;
}

/** 进行中的下载数量（侧栏角标、状态栏）。 */
export function activeDownloads(list: TransferList | null) {
  return list?.downloads.filter(task => task.status === "running" || task.status === "queued" || task.status === "listing").length ?? 0;
}

/** 进行中的主进程上传批次。 */
export function activeUploads(list: TransferList | null) {
  return list?.uploads?.filter(task => task.status === "running" || task.status === "queued").length ?? 0;
}

type Tab = "downloads" | "uploads" | "opened" | "pending";
type Group = "all" | "active" | "attention" | "done";

/** 任务分三组：进行中、需处理（失败、暂停、等待解锁）、已完成；筛选与排序都按这个分组。 */
function groupOf(task: DownloadTask | UploadTask): Exclude<Group, "all"> {
  if (task.status === "done") return "done";
  if (task.status === "failed" || task.status === "paused" || ("waitingAccess" in task && task.waitingAccess)) return "attention";
  return "active";
}
const GROUP_ORDER: Record<Exclude<Group, "all">, number> = { active: 0, attention: 1, done: 2 };

/** 按分组筛选、按名称搜索，进行中在前，同组内新的在前。 */
function useTaskFilter<T extends DownloadTask | UploadTask>(kind: "downloads" | "uploads", list: TransferList, tasks: T[], text: (task: T) => (string | null | undefined)[]) {
  const [group, setGroup] = useState<Group>("all");
  const [type, setType] = useState("");
  const [query, setQuery] = useState("");
  const read = transfers?.history, upload = kind === "uploads";
  const unlocked = usePrivateUnlocked();
  const [sort, setSort] = useState<SortState>(() => readSort(kind));
  const { pageSize, changePageSize, sizes } = usePageSize("tessera:task-page:" + kind);
  const scope = JSON.stringify([kind, group, type, query, unlocked, sort, pageSize]);
  const [position, setPosition] = useState({ scope, number: 1 });
  const page = position.scope === scope ? position.number : 1;
  const goto = (number: number) => setPosition({ scope, number });
  const [result, setResult] = useState<{ scope: string; value: HistoryPage }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const data = result?.scope === scope ? result.value : undefined;
  const refresh = useRef<() => void>();
  useEffect(() => {
    if (!read) return;
    let active = true, busy = false, dirty = false, timer: number | undefined;
    async function load() {
      timer = undefined;
      if (!active || document.hidden) return;
      if (busy) { dirty = true; return; }
      busy = true;
      try {
        const value = await read!({ upload, page, size: pageSize, sort, group, type, query, unlocked });
        if (!active) return;
        setFailed(false);
        setResult({ scope, value });
        if (value.page !== page) goto(value.page);
      } catch {
        if (active) { setFailed(true); dirty = false; timer = window.setTimeout(load, 5000); }
      } finally {
        busy = false;
        if (dirty && active) { dirty = false; void load(); }
      }
    }
    setFailed(false);
    const schedule = () => { if (timer === undefined && !document.hidden) void load(); };
    refresh.current = schedule;
    timer = window.setTimeout(() => { timer = undefined; void load(); }, query ? 160 : 0);
    document.addEventListener("visibilitychange", schedule);
    return () => { active = false; refresh.current = undefined; window.clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [read, scope, page, attempt]);
  useEffect(() => refresh.current?.(), [list]);
  const order = (next: SortState) => {
    setSort(next);
    try { localStorage.setItem("tessera:task-sort:" + kind, JSON.stringify(next)); } catch { /* 当前会话有效 */ }
  };
  const sorting = read ? { value: sort, onChange: order, columns: ["name", "status", "size", "time"] as SortColumn[] } : undefined;
  const pager = data && data.total > sizes[0] && <TaskPagination number={data.page} hasPrevious={data.page > 1}
    hasNext={data.page * pageSize < data.total} previous={() => goto(data.page - 1)} next={() => goto(data.page + 1)}
    goto={goto} loading={data.page !== page} total={data.total} pageSize={pageSize} changePageSize={changePageSize} sizes={sizes} />;
  const notice = failed ? <TransferReadError retry={() => setAttempt(value => value + 1)} /> : null;
  const localCounts = { all: tasks.length, active: 0, attention: 0, done: 0 };
  for (const task of tasks) localCounts[groupOf(task)]++;
  const shown = read ? (data?.rows ?? []) as T[] : tasks.filter(task => {
    if ((group !== "all" && groupOf(task) !== group) || !matchQuery(query, ...text(task))) return false;
    const folder = "kind" in task ? task.kind === "folder" : task.files > 1;
    return !type || (folder ? "folder" : taskType(task.name)) === type;
  })
    .sort((a, b) => GROUP_ORDER[groupOf(a)] - GROUP_ORDER[groupOf(b)] || b.created_at - a.created_at);
  const counts = data?.counts ?? (read ? result?.value.counts : undefined) ?? localCounts;
  const options: FilterOption<Group>[] = [
    { value: "all", label: "全部", count: counts.all },
    { value: "active", label: "进行中", count: counts.active },
    { value: "attention", label: "需处理", count: counts.attention },
    { value: "done", label: "已完成", count: counts.done },
  ];
  // 当前分组被清空（如清除已完成）时回到「全部」。
  useEffect(() => { if ((!read || data) && group !== "all" && !counts[group]) setGroup("all"); }, [group, counts[group], data, read]);
  return { group, setGroup, query, setQuery, shown, options, counts, sorting, notice, pager, loading: Boolean(read && !data), retryable: data?.retryable, filtered: Boolean(type || query.trim() || group !== "all"), scope: JSON.stringify([scope, data?.page]),
    types: <TaskTypeFilter value={type} onChange={setType} options={TRANSFER_TYPES} /> };
}

const run = (action: Promise<unknown> | undefined) => void action?.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
const percentText = (bytes: number, size: number) => size ? `${Math.floor(bytes / size * 100)}%` : "";
const parentOf = (path: string) => path.replace(/\/$/, "").slice(0, path.replace(/\/$/, "").lastIndexOf("/") + 1);
const fileIcon = (name: string, folder = false) => <TypeIcon kind={folder ? "folder" : getFileKind(null, name)} size="row" />;

export function TransfersPage({ uploads, onOpenFolder, tab, onTab, onStats, state, pending }: {
  state: ReturnType<typeof useTransferList>; pending: PendingItem[];
  uploads: UploadQueue; onOpenFolder: (prefix: string) => void; tab: string; onTab: (tab: Tab) => void;
  /** 状态栏左侧的摘要。 */ onStats?: (text: string) => void }) {
  const { list, setList, activity } = state;
  const [totals, setTotals] = useState({ downloads: 0, uploads: 0 });
  const summary = tab === "uploads" ? `${uploads.jobs.length + (transfers?.history ? totals.uploads : list?.uploads?.length ?? 0)} 个上传` : tab === "opened" ? `${list?.opens.length ?? 0} 个本机打开的文件`
    : tab === "pending" ? `${pending.length} 项待同步` : `${transfers?.history ? totals.downloads : list?.downloads.length ?? 0} 个下载`;
  const ready = Boolean(list) || tab === "uploads" || tab === "pending";
  useEffect(() => { if (ready) onStats?.(summary); }, [summary, ready, onStats]);
  const transferBridge = transfers;
  // 粘贴的图片等没有本机路径，在页面上传队列里沿用原有的勾选和批量操作。
  const [fileType, setFileType] = useState("");
  const pageUploads = <UploadsPage queue={uploads} onOpenFolder={onOpenFolder} fileFilter={{
    control: <TaskTypeFilter value={fileType} onChange={setFileType} />,
    matches: file => !fileType || taskType(file.name, file.type) === fileType, clear: () => setFileType(""),
  }} />;
  if (!transferBridge) return pageUploads;
  const current: Tab = tab === "uploads" || tab === "opened" || tab === "pending" ? tab : "downloads";
  const showDownloadLocation = current === "downloads" && list !== null;
  const pendingChanges = list?.opens.filter(item => item.status === "modified").length ?? 0;
  const uploading = uploads.jobs.filter(job => job.status === "queued" || job.status === "uploading").length + (activity?.uploads ?? activeUploads(list));
  const tabs: { value: Tab; label: string; count?: number }[] = [
    { value: "downloads", label: "下载", count: (activity?.downloads ?? activeDownloads(list)) || undefined },
    { value: "uploads", label: "上传", count: uploading || undefined },
    { value: "opened", label: "本机打开", count: pendingChanges || undefined },
    // 断网时排队的操作（§4.9 [2]）：有操作或正在查看时才显示这个标签。
    ...(pending.length || current === "pending" ? [{ value: "pending" as Tab, label: "待同步", count: pending.length || undefined }] : []),
  ];
  return <div className="dk-transfers">
    <div className="dk-transfer-navigation">
      <Segmented label="传输类别" showLabels options={tabs} value={current} onChange={onTab} />
      {(showDownloadLocation || appSettings) && <div className="dk-transfer-actions">
        {showDownloadLocation && <button type="button" className="dk-button is-ghost" title={isMac ? "在访达中显示下载位置" : undefined}
          onClick={() => void transferBridge.reveal().catch(reason => toast.error(api.errorMessage(reason, "无法打开下载位置")))}>
          <Icon name="folder" size={14} />打开下载位置
        </button>}
        {appSettings && <button type="button" className="dk-button is-ghost" onClick={() => void appSettings?.open("transfers")}>
          <Icon name="settings" size={15} />传输设置
        </button>}
      </div>}
    </div>
    {state.failed && current !== "pending" && <TransferReadError retry={state.retry} />}
    {current === "pending" ? <PendingSection items={pending} />
      : current === "uploads" ? <>
        {list && nativeUploads && <UploadsSection onTotal={n => setTotals(old => old.uploads === n ? old : { ...old, uploads: n })} list={list} setList={setList} onOpenFolder={onOpenFolder} />}
        {(!nativeUploads || uploads.jobs.length > 0) && pageUploads}
      </>
      : !list ? !state.failed && <div className="dk-transfer-loading" role="status"><span className="spinner" aria-hidden="true" />正在读取传输记录</div>
      : current === "downloads" ? <DownloadsSection onTotal={n => setTotals(old => old.downloads === n ? old : { ...old, downloads: n })} list={list} setList={setList} onOpenFolder={onOpenFolder} />
      : <OpenedSection items={list.opens} onOpenFolder={onOpenFolder} />}
  </div>;
}

export function priorityAction(kind: "upload" | "download" | "fetch", id: string): TaskAction | false {
  const prioritize = transfers?.prioritize;
  return !!prioritize && { id: "now", label: "优先执行", run: () => run(prioritize(kind, id).then(() => {
    toast.success("已优先排队，当前任务完成后执行");
  })) };
}

function transferBatch(tasks: (DownloadTask | UploadTask)[], upload: boolean) {
  const bridge = transfers!;
  const pause = upload ? bridge.pauseUpload : bridge.pause;
  const resume = upload ? bridge.resumeUpload : bridge.resume;
  const cancel = upload ? bridge.cancelUpload : bridge.cancel;
  const remove = upload ? bridge.removeUpload : bridge.remove;
  const ready = (task: DownloadTask | UploadTask) => !("waitingAccess" in task && task.waitingAccess) && !("browser" in task && task.browser && task.resumable === false);
  const finished = (task: DownloadTask | UploadTask) => task.status === "done" || task.status === "failed";
  return batchActions(tasks, task => task.id, [
    { label: "暂停", icon: "pause", accepts: task => Boolean(pause) && groupOf(task) === "active", apply: ([task]) => pause!(task.id) },
    { label: "继续", icon: "play", accepts: task => Boolean(resume) && ready(task) && task.status === "paused", apply: ([task]) => resume!(task.id) },
    { label: "重试", icon: "refresh", accepts: task => Boolean(resume) && ready(task) && task.status === "failed" && (!("browser" in task) || !task.browser || Boolean(task.resumable)),
      apply: ([task]) => resume!(task.id) },
    { label: upload ? "取消上传" : "取消下载", icon: "x", accepts: task => Boolean(cancel) && !finished(task),
      confirm: "将放弃未完成的传输，已传完的文件会保留。", apply: ([task]) => cancel!(task.id) },
    { label: "移除记录", icon: "trash", accepts: task => Boolean(remove) && finished(task),
      confirm: "只移除已结束的传输记录，已保存的文件不受影响。", apply: ([task]) => remove!(task.id) },
  ]);
}

function DownloadsSection({ list, setList, onOpenFolder, onTotal }: { onTotal: (n: number) => void; list: TransferList; setList: (list: TransferList) => void; onOpenFolder: (prefix: string) => void }) {
  const [cancel, setCancel] = useState<DownloadTask | null>(null);
  const filter = useTaskFilter("downloads", list, list.downloads, task => [task.name, task.path, task.error]);
  const failed = list.downloads.filter(task => task.status === "failed" && (!task.browser || task.resumable));
  useEffect(() => { if (!filter.loading) onTotal(filter.counts.all); }, [filter.loading, filter.counts.all]);
  const rows = filter.shown.map((task): DeferredTaskRow => ({
    key: task.id, name: task.name,
    sort: { status: `${GROUP_ORDER[groupOf(task)]}${downloadStatus(task)}`, size: task.size, time: task.created_at },
    render: () => downloadRow(task, () => setCancel(task), onOpenFolder),
  }));
  return <>
    <section className="dk-transfer-section" aria-label="下载">
      {filter.notice}
      {(filter.counts.all > 0 || filter.filtered) && <TaskFilterBar label="下载状态" value={filter.group} options={filter.options} onChange={filter.setGroup}
        types={filter.types} query={filter.query} onQuery={filter.setQuery} placeholder="搜索下载" actions={!filter.filtered && <>
          {(filter.retryable ?? failed.length) > 0 && <button type="button" className="dk-button is-ghost" onClick={() => transfers?.retryFailed ? run(transfers.retryFailed("downloads")) : failed.forEach(task => run(transfers!.resume(task.id)))}><Icon name="refresh" size={14} />全部重试</button>}
          {filter.counts.done > 0 && <button type="button" className="dk-button is-ghost" onClick={() => run(transfers!.clear())}><Icon name="trash" size={14} />清除已完成</button>}
        </>} />}
      <TaskTable label="下载任务" batch={transferBatch(filter.shown, false)} scope={filter.scope} sortKey="downloads" sorting={filter.sorting} rows={rows} empty={filter.loading ? filter.notice ? null : <div className="dk-transfer-loading">正在读取传输记录…</div> : !filter.counts.all
        ? <EmptyState icon="download" title="还没有下载" description="右键选择「下载」保存到本机，文件夹结构会保留。" />
        : <p className="dk-task-none">没有符合条件的下载。</p>} />
      {filter.pager}
    </section>
    {!appSettings && <DownloadSettings list={list} setList={setList} />}
    {cancel && <ConfirmDialog title={`取消下载「${cancel.name}」？`} description={cancel.kind === "folder" ? "已经下载完的文件会保留，没下载完的部分会被删除。" : "没下载完的部分会被删除。"}
      confirmLabel="取消下载" cancelLabel="继续下载" onClose={() => setCancel(null)} onConfirm={async () => { const task = cancel; setCancel(null); run(transfers!.cancel(task.id)); }} />}
  </>;
}

const STATUS: Record<DownloadTask["status"], string> = { listing: "正在列出文件", queued: "等待中", running: "正在下载", paused: "已暂停", done: "已完成", failed: "失败" };

function downloadStatus(task: DownloadTask) {
  const files = task.kind === "folder" && task.files ? ` · ${task.doneFiles}/${task.files} 个文件` : "";
  return task.status === "failed" ? `${task.kind === "folder" && task.failedFiles ? `${task.failedFiles} 个文件失败：` : ""}${task.error ?? "下载失败"}`
    : task.status === "done" ? `已完成${task.kind === "folder" ? ` · ${task.files} 个文件` : ""}${task.local ? " · 来自本机副本" : ""}`
    : task.status === "running" ? `${percentText(task.bytes, task.size) || "正在下载"}${task.speed ? ` · ${formatBytes(task.speed)}/s` : ""}${files}`
    : `${STATUS[task.status]}${task.status === "paused" && task.size ? ` · ${percentText(task.bytes, task.size)}` : ""}${files}`;
}

function downloadRow(task: DownloadTask, onCancel: () => void, onOpenFolder: (prefix: string) => void): TaskRow {
  const active = task.status === "running" || task.status === "queued" || task.status === "listing";
  const finished = task.status === "done" || task.status === "failed";
  const status = task.locked ? "解锁私密空间后查看" : downloadStatus(task);
  const open = !task.locked && task.status === "done" && task.kind === "file" ? () => run(transfers!.open(task.id)) : undefined;
  const reveal = !task.locked && (task.status === "done" || task.target) ? () => run(transfers!.reveal(task.id)) : undefined;
  const inApp = task.path && !task.browser ? () => onOpenFolder(task.kind === "folder" ? task.path : parentOf(task.path)) : undefined;
  const pause = active ? () => run(transfers!.pause(task.id)) : undefined;
  const canResume = !task.browser || (task.resumable ?? task.status === "paused");
  const resume = canResume && (task.status === "paused" || task.status === "failed") ? () => run(transfers!.resume(task.id)) : undefined;
  const remove = finished ? () => run(transfers!.remove(task.id)) : undefined;
  return {
    key: task.id, icon: fileIcon(task.name, task.kind === "folder"), name: task.name, title: task.target ?? task.name,
    status, progress: active || task.status === "paused" ? (task.size ? task.bytes / task.size * 100 : task.status === "running" || task.status === "listing" ? null : 0) : undefined,
    tone: task.status === "failed" ? "error" : task.status === "done" ? "muted" : undefined,
    size: task.size ? formatBytes(task.size) : "—", time: formatWhen(task.created_at / 1000),
    pinActions: task.status === "failed" || task.status === "paused",
    onOpen: open ?? reveal,
    actions: <>
      {open && <RowAction icon="external" label="打开" onClick={open} />}
      {reveal && <RowAction icon="folder" label={revealLabel} onClick={reveal} />}
      {pause && <RowAction icon="pause" label="暂停" onClick={pause} />}
      {resume && <RowAction icon={task.status === "failed" ? "refresh" : "play"} label={task.status === "failed" ? "重试" : "继续"} text={task.status === "failed" ? "重试" : undefined} onClick={resume} />}
      {remove ? <RowAction icon="x" label="移除" onClick={remove} /> : <RowAction icon="x" label="取消" onClick={onCancel} />}
    </>,
    menu: () => menuGroups<TaskAction>(
      [open && { id: "open", label: "打开", run: open }, reveal && { id: "reveal", label: revealLabel, run: reveal }, inApp && { id: "app", label: "打开所在文件夹", run: inApp }],
      [task.status === "queued" && !task.browser && priorityAction("download", task.id), pause && { id: "pause", label: "暂停", run: pause }, resume && { id: "resume", label: task.status === "failed" ? "重试" : "继续", run: resume }],
      [remove ? { id: "remove", label: "移除", run: remove } : { id: "cancel", label: "取消下载", run: onCancel }],
    ),
  };
}

const UPLOAD_PHASE: Record<string, string> = { hashing: "正在检查能否秒传", uploading: "正在上传", completing: "正在合并分段" };

function UploadsSection({ list, setList, onOpenFolder, onTotal }: { onTotal: (n: number) => void; list: TransferList; setList: (list: TransferList) => void; onOpenFolder: (prefix: string) => void }) {
  const [cancelId, setCancelId] = useState<string | null>(null);
  const unlocked = usePrivateUnlocked();
  const tasks = (list.uploads ?? []).map(task => !unlocked && task.private
    ? { ...task, name: "私密上传任务", destination: api.PRIVATE_PREFIX, error: null } : task);
  const filter = useTaskFilter("uploads", list, tasks, task => [task.name, task.destination, task.error]);
  const cancel = filter.shown.find(task => task.id === cancelId && task.status !== "done" && task.status !== "failed");
  const failed = tasks.filter(task => task.status === "failed" && !task.waitingAccess && (!task.private || unlocked));
  useEffect(() => { if (!filter.loading) onTotal(filter.counts.all); }, [filter.loading, filter.counts.all]);
  const rows = filter.shown.map((task): DeferredTaskRow => ({
    key: task.id, name: task.name,
    sort: { status: `${GROUP_ORDER[groupOf(task)]}${uploadStatus(task)}`, size: task.size, time: task.created_at },
    render: () => uploadRow(task, () => setCancelId(task.id), onOpenFolder),
  }));
  return <>
    <section className="dk-transfer-section" aria-label="上传">
      {filter.notice}
      {(filter.counts.all > 0 || filter.filtered) && <TaskFilterBar label="上传状态" value={filter.group} options={filter.options} onChange={filter.setGroup}
        types={filter.types} query={filter.query} onQuery={filter.setQuery} placeholder="搜索上传" actions={!filter.filtered && <>
          {(filter.retryable ?? failed.length) > 0 && <button type="button" className="dk-button is-ghost" onClick={() => transfers?.retryFailed ? run(transfers.retryFailed("uploads")) : failed.forEach(task => run(transfers!.resumeUpload?.(task.id)))}><Icon name="refresh" size={14} />全部重试</button>}
          {filter.counts.done > 0 && <button type="button" className="dk-button is-ghost" onClick={() => run(transfers!.clearUploads?.())}><Icon name="trash" size={14} />清除已完成</button>}
        </>} />}
      <TaskTable label="上传任务" batch={transferBatch(filter.shown.filter(task => unlocked || !task.private), true)} scope={filter.scope + unlocked} sortKey="uploads" sorting={filter.sorting} rows={rows} empty={filter.loading ? filter.notice ? null : <div className="dk-transfer-loading">正在读取传输记录…</div> : !filter.counts.all
        ? <EmptyState icon="upload" title="还没有上传" description="拖入文件或文件夹即可上传。重启后自动续传。" />
        : <p className="dk-task-none">没有符合条件的上传。</p>} />
      {filter.pager}
    </section>
    {!appSettings && <UploadSettings list={list} setList={setList} />}
    {cancel && <ConfirmDialog title={`取消上传「${cancel.name}」？`} description="已经上传完的文件会保留，没传完的部分会被放弃。" confirmLabel="取消上传" cancelLabel="继续上传"
      onClose={() => setCancelId(null)} onConfirm={async () => { setCancelId(null); run(transfers!.cancelUpload?.(cancel.id)); }} />}
  </>;
}

function uploadStatus(task: UploadTask) {
  const files = task.files > 1 ? ` · ${task.doneFiles}/${task.files} 个文件` : "";
  return task.status === "done" ? `已完成${task.files > 1 ? ` · ${task.files} 个文件` : ""}${task.instantFiles ? ` · ${task.instantFiles} 个秒传` : ""}`
    : task.status === "failed" ? `${task.failedFiles > 0 && task.files > 1 ? `${task.failedFiles} 个文件失败：` : ""}${task.error ?? "上传失败"}`
    : task.waitingAccess ? `解锁私密空间后继续${files}`
    : task.status === "running" ? `${task.phase && task.phase !== "uploading" ? UPLOAD_PHASE[task.phase] ?? "正在上传" : percentText(task.bytes, task.size) || "正在上传"}${task.speed ? ` · ${formatBytes(task.speed)}/s` : ""}${files}`
    : `${task.status === "paused" ? "已暂停" : "等待中"}${files}`;
}

function uploadRow(task: UploadTask, onCancel: () => void, onOpenFolder: (prefix: string) => void): TaskRow {
  const active = task.status === "running" || task.status === "queued";
  const finished = task.status === "done" || task.status === "failed";
  const status = uploadStatus(task);
  const show = () => onOpenFolder(task.destination);
  const pause = active ? () => run(transfers!.pauseUpload?.(task.id)) : undefined;
  const resume = (task.status === "paused" || task.status === "failed") && !task.waitingAccess ? () => run(transfers!.resumeUpload?.(task.id)) : undefined;
  const remove = finished ? () => run(transfers!.removeUpload?.(task.id)) : undefined;
  return {
    key: task.id, icon: fileIcon(task.name, task.files > 1), name: task.name, sub: api.privatePathLabel(task.destination), title: `${api.privatePathLabel(task.destination)} / ${task.name}`,
    status, progress: active || task.status === "paused" ? (task.size ? task.bytes / task.size * 100 : 0) : undefined,
    tone: task.status === "failed" ? "error" : task.status === "done" ? "muted" : undefined,
    size: formatBytes(task.size), time: formatWhen(task.created_at / 1000),
    pinActions: task.status === "failed" || task.status === "paused" || task.waitingAccess,
    onOpen: show,
    actions: <>
      <RowAction icon="folder" label="打开所在文件夹" onClick={show} />
      {pause && <RowAction icon="pause" label="暂停" onClick={pause} />}
      {resume && <RowAction icon={task.status === "failed" ? "refresh" : "play"} label={task.status === "failed" ? "重试" : "继续"} text={task.status === "failed" ? "重试" : undefined} onClick={resume} />}
      {remove ? <RowAction icon="x" label="移除" onClick={remove} /> : <RowAction icon="x" label="取消" onClick={onCancel} />}
    </>,
    menu: () => menuGroups<TaskAction>(
      [{ id: "show", label: "打开所在文件夹", run: show }],
      [task.status === "queued" && priorityAction("upload", task.id), pause && { id: "pause", label: "暂停", run: pause }, resume && { id: "resume", label: task.status === "failed" ? "重试" : "继续", run: resume }],
      [remove ? { id: "remove", label: "移除", run: remove } : { id: "cancel", label: "取消上传", run: onCancel }],
    ),
  };
}

function PendingSection({ items }: { items: PendingItem[] }) {
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const shown = items.filter(item => (!type || type === item.status) && matchQuery(query, item.label, item.error));
  const batch = batchActions(shown, item => item.id, [
    { label: "复制操作说明", icon: "copy", accepts: () => true, limit: Infinity,
      apply: selected => navigator.clipboard.writeText(selected.map(item => item.label).join("\n")) },
    { label: "重试", icon: "refresh", accepts: item => item.status === "failed", apply: ([item]) => pendingSync!.retry(item.id) },
    { label: "放弃同步", icon: "x", accepts: item => item.status === "failed", confirm: "将放弃所选的失败操作，并继续按顺序提交后续操作。",
      apply: ([item]) => pendingSync!.discard(item.id) },
  ]);
  const rows: TaskRow[] = shown.map(item => {
    const retry = () => run(pendingSync?.retry(item.id)), discard = () => run(pendingSync?.discard(item.id));
    return {
      key: item.id, icon: <Icon name={item.status === "failed" ? "alert" : "clock"} size={16} />, name: item.label,
      status: item.error ?? "等待连接服务器后提交", tone: item.status === "failed" ? "error" : undefined, pinActions: item.status === "failed",
      actions: item.status === "failed" ? <><RowAction icon="refresh" label="重试" text="重试" onClick={retry} /><RowAction icon="x" label="放弃" onClick={discard} /></> : undefined,
      menu: item.status === "failed" ? () => [{ id: "retry", label: "重试", run: retry }, { id: "discard", label: "放弃这项操作", run: discard }] : undefined,
    };
  });
  return <section className="dk-transfer-section" aria-label="待同步">
    {items.length > 0 && <TaskFilterBar label="待同步" value="all" options={[]} onChange={() => undefined} query={query} onQuery={setQuery} placeholder="搜索待同步的操作"
      types={<TaskTypeFilter label="同步状态" options={{ queued: "等待中", failed: "失败" }} value={type} onChange={setType} />} />}
    <TaskTable label="待同步的操作" batch={batch} scope={JSON.stringify([type, query])} sortKey="pending" rows={rows} columns={{ status: "状态", size: "", time: "" }} empty={!items.length
      ? <EmptyState icon="check" title="没有待同步的操作" description="离线操作将在联网后依次同步。" />
      : <p className="dk-task-none">没有符合条件的操作。</p>} />
    <p className="dk-ins-hint">按记录的顺序提交；某一项被服务器拒绝（如目标位置已有同名项目）时，后面的会等你处理完再继续。</p>
  </section>;
}

const OPEN_STATUS: Record<OpenedFile["status"], string> = { opening: "正在准备", open: "已打开，保存修改后会询问是否上传", modified: "有未上传的修改", uploading: "正在上传修改" };

function OpenedSection({ items, onOpenFolder }: { items: OpenedFile[]; onOpenFolder: (prefix: string) => void }) {
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const shown = items.filter(item => (!type || taskType(item.name) === type) && matchQuery(query, item.name, item.path));
  const batch = batchActions(shown, item => item.id, [
    { label: "上传修改", icon: "upload", accepts: item => item.status === "modified", apply: ([item]) => transfers!.uploadChanges(item.id) },
    { label: "关闭临时文件", icon: "x", accepts: item => item.status === "open",
      confirm: "关闭并移除所选临时副本，云端原文件不受影响。", apply: ([item]) => transfers!.discardChanges(item.id) },
  ]);
  const rows: TaskRow[] = shown.map(item => {
    const upload = item.status === "modified" ? () => run(transfers!.uploadChanges(item.id)) : undefined;
    const revealAction = item.encrypted ? `解密并${revealLabel}` : revealLabel;
    const reveal = () => run(transfers!.revealOpened(item.id));
    const show = () => onOpenFolder(parentOf(item.path));
    const close = () => run(transfers!.discardChanges(item.id));
    return {
      key: item.id, icon: fileIcon(item.name), name: item.name, sub: api.privatePathLabel(parentOf(item.path)), title: `${api.privatePathLabel(parentOf(item.path))} / ${item.name}`,
      status: item.error ?? (item.encrypted && item.status === "modified" ? "修改已加密保存，待上传" : OPEN_STATUS[item.status]), tone: item.error ? "error" : item.status === "modified" ? "accent" : "muted",
      progress: item.status === "uploading" || item.status === "opening" ? null : undefined, time: formatWhen(item.openedAt / 1000), sort: { time: item.openedAt },
      pinActions: item.status === "modified", onOpen: reveal,
      actions: <>
        {upload && <RowAction icon="upload" label="上传修改" onClick={upload} />}
        <RowAction icon="folder" label={revealAction} onClick={reveal} />
        <RowAction icon="x" label={item.status === "modified" ? "放弃修改" : "关闭并删除临时文件"} onClick={close} />
      </>,
      menu: () => menuGroups<TaskAction>(
        [{ id: "reveal", label: revealAction, run: reveal }, { id: "show", label: "打开所在文件夹", run: show }],
        [upload && { id: "upload", label: "上传修改", run: upload }],
        [{ id: "close", label: item.status === "modified" ? "放弃修改" : "关闭并删除临时文件", run: close }],
      ),
    };
  });
  return <section className="dk-transfer-section" aria-label="用本机应用打开">
    {items.length > 0 && <TaskFilterBar label="本机打开" value="all" options={[]} onChange={() => undefined} query={query} onQuery={setQuery} placeholder="搜索打开的文件" types={<TaskTypeFilter value={type} onChange={setType} />} />}
    <TaskTable label="用本机应用打开的文件" batch={batch} scope={JSON.stringify([type, query])} sortKey="opened" rows={rows} columns={{ status: "状态", size: "", time: "打开时间" }} empty={!items.length
      ? <EmptyState icon="external" title="没有打开的文件" description="右键选择「用本机应用打开」。保存修改后可上传新版本或另存副本。" />
      : <p className="dk-task-none">没有符合条件的文件。</p>} />
    <p className="dk-ins-hint">外部应用使用明文临时副本。退出登录前请先保存并关闭文件。{items.some(item => item.encrypted !== undefined) && "未上传的修改会加密保留。"}</p>
  </section>;
}

/** 下载设置与上传设置（传输页与设置窗口共用）。 */
export function DownloadSettings({ list, setList }: { list: TransferList; setList: (list: TransferList) => void }) {
  const run = (action: Promise<unknown>) => void action.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
  const settings = list.settings;
  const update = (patch: Parameters<NonNullable<typeof transfers>["settings"]>[0]) => run(transfers!.settings(patch).then(setList));
  return <>
  <section className="dk-transfer-section dk-storage-settings">
    <h2>下载设置</h2>
    <PathSetting label="下载位置" path={settings.downloadDir} onReveal={() => run(transfers!.reveal())}
      onChange={() => run(transfers!.chooseDir().then(setList))} onReset={settings.customDir ? () => update({ resetDir: true }) : undefined} />
    <Switch checked={settings.askEveryTime} onChange={value => update({ askEveryTime: value })} label="每次询问保存位置" description="开启后，每次下载前先选择保存到哪个文件夹。" />
    <label className="dk-setting">
      <span><strong>下载限速</strong><small>对下载到文件夹和本机下载任务（含磁力）生效；不影响预览、播放和保存到本机。</small></span>
      <select value={settings.downloadLimitKiB} onChange={event => update({ downloadLimitKiB: Number(event.target.value) })}>
        {[0, 512, 1024, 2048, 5120, 10240, 20480, 51200].concat(settings.downloadLimitKiB ? [settings.downloadLimitKiB] : []).filter((value, i, all) => all.indexOf(value) === i).sort((a, b) => a - b)
          .map(value => <option key={value} value={value}>{value === 0 ? "不限" : value >= 1024 ? `${value / 1024} MB/s` : `${value} KB/s`}</option>)}
      </select>
    </label>
    <Switch checked={settings.preventSleep} onChange={value => update({ preventSleep: value })} label="有任务时阻止电脑睡眠" description="下载进行中时电脑不会自动睡眠；全部完成后自动解除。" />
  </section>
  </>;
}

export function UploadSettings({ list, setList }: { list: TransferList; setList: (list: TransferList) => void }) {
  const run = (action: Promise<unknown> | undefined) => void action?.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
  const limit = list.settings.uploadLimitKiB ?? 0;
  return <>
  <section className="dk-transfer-section dk-storage-settings">
    <h2>上传设置</h2>
    <label className="dk-setting">
      <span><strong>上传限速</strong><small>对 Tessera 的全部上传生效。</small></span>
      <select value={limit} onChange={event => run(transfers!.settings({ uploadLimitKiB: Number(event.target.value) }).then(setList))}>
        {[0, 256, 512, 1024, 2048, 5120, 10240].concat(limit ? [limit] : []).filter((value, i, all) => all.indexOf(value) === i).sort((a, b) => a - b)
          .map(value => <option key={value} value={value}>{value === 0 ? "不限" : value >= 1024 ? `${value / 1024} MB/s` : `${value} KB/s`}</option>)}
      </select>
    </label>
  </section>
  </>;
}
