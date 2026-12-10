/**
 * 桌面端传输页与下载入口（docs/desktop-client-design.md §4.3、§4.4、§7.4）。
 * 下载、上传、用本机应用打开由主进程执行（native.ts 的 transfers）；没有本机路径的项目（如粘贴的图片）仍用网页端的上传队列。
 * 没有外壳（在浏览器里打开 /desktop/）时，下载退回浏览器下载。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { bookCoverSource, createBookThumbnails, createThumbnails, generateLoadedThumbnails, readImageSize, saveSvgThumbnail, thumbnailSource } from "../thumbnails";
import type { UploadFile } from "../user/upload-selection";
import { ConfirmDialog, EmptyState, Icon, Progress, Segmented, Switch, downloadFile, formatBytes, toast } from "../ui";
import type { UploadQueue } from "../user/uploads";
import { UploadsPage } from "../user/uploads";
import { appSettings, isMac, pendingSync, transfers, usePending, type DownloadTask, type OpenedFile, type PendingItem, type TransferList, type UploadTask } from "./native";
import type { Entry } from "./files";

export const transfersAvailable = Boolean(transfers);

/** 下载文件或文件夹：交给主进程的下载队列，保存到下载位置；没有外壳时用浏览器逐个下载文件。 */
export async function downloadEntries(entries: Entry[], ask = false) {
  if (!entries.length) return;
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
  useEffect(() => transfers?.onUploaded?.(value => {
    notify.current();
    const file = value as api.FileItem;
    if (file && typeof file.key === "string" && typeof file.etag === "string") afterUploadQueue = afterUploadQueue.then(() => afterUpload(file)).catch(() => undefined);
  }), []);
}

let afterUploadQueue: Promise<void> = Promise.resolve();

/** 逐个处理：封面从内容地址读取（刚上传的文件已保存在本机，不走网络）；失败不影响上传结果。 */
async function afterUpload(file: api.FileItem) {
  const name = file.key.split("/").pop() ?? "";
  const url = api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size);
  const source = thumbnailSource(name, file.content_type, file.size);
  const book = bookCoverSource(file.key, file.content_type);
  if ((source === "image" || source === "video") && !file.dimensions) {
    const size = source === "image" ? await fetch(url).then(response => response.blob()).then(readImageSize).catch(() => null) : await videoSize(url);
    if (size) await api.setMediaSize(file, size).catch(() => undefined);
  }
  if (!file.thumbnails?.length && !source && /\.svg$/i.test(name) && file.size <= 8 * 1024 * 1024) {
    await fetch(url).then(response => response.blob()).then(blob => saveSvgThumbnail(file, blob)).catch(() => undefined);
    return;
  }
  if (!file.thumbnails?.length && file.thumbnail_status !== "unavailable" && (source || book))
    await generateLoadedThumbnails(file, signal => source ? createThumbnails({ url, size: file.size, signal }, source) : createBookThumbnails(file, signal)).catch(() => undefined);
}

/** 视频的显示尺寸：只读取元数据（按区间读取，不需要整个文件）。 */
function videoSize(url: string): Promise<api.MediaSize | null> {
  return new Promise(resolve => {
    const video = document.createElement("video");
    const done = (value: api.MediaSize | null) => { window.clearTimeout(timer); video.removeAttribute("src"); video.load(); resolve(value); };
    const timer = window.setTimeout(() => done(null), 15000);
    video.muted = true; video.preload = "metadata";
    video.onloadedmetadata = () => done(video.videoWidth && video.videoHeight ? { width: video.videoWidth, height: video.videoHeight } : null);
    video.onerror = () => done(null);
    video.src = url;
  });
}

export function useTransferList() {
  const [list, setList] = useState<TransferList | null>(null);
  const refresh = useCallback(() => { void transfers?.list().then(setList).catch(() => undefined); }, []);
  useEffect(() => {
    refresh();
    const stop = transfers?.onChanged(refresh);
    // 速度与进度在下载时持续变化：主进程最多每 300 ms 通知一次，这里再按秒刷新一次显示速度。
    const timer = window.setInterval(refresh, 1000);
    return () => { stop?.(); window.clearInterval(timer); };
  }, [refresh]);
  return { list, setList, refresh };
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

export function TransfersPage({ uploads, onOpenFolder, tab, onTab }: { uploads: UploadQueue; onOpenFolder: (prefix: string) => void; tab: string; onTab: (tab: Tab) => void }) {
  const { list, setList } = useTransferList();
  const pending = usePending();
  const transferBridge = transfers;
  if (!transferBridge) return <UploadsPage queue={uploads} onOpenFolder={onOpenFolder} />;
  const current: Tab = tab === "uploads" || tab === "opened" || tab === "pending" ? tab : "downloads";
  const showDownloadLocation = current === "downloads" && list !== null;
  const pendingChanges = list?.opens.filter(item => item.status === "modified").length ?? 0;
  const uploading = uploads.jobs.filter(job => job.status === "queued" || job.status === "uploading").length + activeUploads(list);
  const tabs: { value: Tab; label: string; count?: number }[] = [
    { value: "downloads", label: "下载", count: activeDownloads(list) || undefined },
    { value: "uploads", label: "上传", count: uploading || undefined },
    { value: "opened", label: "本机打开", count: pendingChanges || undefined },
    // 断网时排队的操作（§4.9 [2]）：有操作或正在查看时才显示这个标签。
    ...(pending.length || current === "pending" ? [{ value: "pending" as Tab, label: "待同步", count: pending.length || undefined }] : []),
  ];
  // 「清除已完成」与切换控件同排，列表本身只放任务。
  const clear = !list ? null
    : current === "downloads" && list.downloads.some(task => task.status === "done") ? () => transferBridge.clear()
    : current === "uploads" && nativeUploads && (list.uploads ?? []).some(task => task.status === "done") ? () => transferBridge.clearUploads?.()
    : null;
  return <div className="dk-transfers">
    <div className="dk-transfer-navigation">
      <Segmented label="传输类别" showLabels options={tabs} value={current} onChange={onTab} />
      {(showDownloadLocation || appSettings || clear) && <div className="dk-transfer-actions">
        {clear && <button type="button" className="dk-button is-ghost" onClick={() => void Promise.resolve(clear()).catch(reason => toast.error(api.errorMessage(reason, "操作失败")))}>
          <Icon name="trash" size={14} />清除已完成
        </button>}
        {showDownloadLocation && <button type="button" className="dk-button is-ghost" title={isMac ? "在访达中显示下载位置" : undefined}
          onClick={() => void transferBridge.reveal().catch(reason => toast.error(api.errorMessage(reason, "无法打开下载位置")))}>
          <Icon name="folder" size={14} />打开下载位置
        </button>}
        {appSettings && <button type="button" className="dk-button is-ghost" onClick={() => void appSettings?.open("transfers")}>
          <Icon name="settings" size={15} />传输设置…
        </button>}
      </div>}
    </div>
    {current === "pending" ? <PendingSection items={pending} />
      : current === "uploads" ? <>
        {list && nativeUploads && <UploadsSection list={list} setList={setList} onOpenFolder={onOpenFolder} />}
        {(!nativeUploads || uploads.jobs.length > 0) && <UploadsPage queue={uploads} onOpenFolder={onOpenFolder} />}
      </>
      : !list ? <div className="dk-transfer-loading" role="status"><span className="spinner" aria-hidden="true" />正在读取传输记录</div>
      : current === "downloads" ? <DownloadsSection list={list} setList={setList} onOpenFolder={onOpenFolder} />
      : <OpenedSection items={list.opens} onOpenFolder={onOpenFolder} />}
  </div>;
}

function TransferGroups<T extends DownloadTask | UploadTask>({ tasks, render }: { tasks: T[]; render: (task: T) => ReactNode }) {
  const groups: { label: string; tasks: T[] }[] = [
    { label: "进行中", tasks: [] },
    { label: "需处理", tasks: [] },
    { label: "已完成", tasks: [] },
  ];
  for (const task of tasks) {
    const index = task.status === "done" ? 2 : task.status === "failed" || task.status === "paused" || ("waitingAccess" in task && task.waitingAccess) ? 1 : 0;
    groups[index].tasks.push(task);
  }
  return <div className="dk-transfer-groups">
    {groups.filter(group => group.tasks.length).map(group => <section key={group.label}>
      <h3>{group.label} <span>{group.tasks.length}</span></h3>
      <div className="dk-task-list" role="list" aria-label={group.label}>{group.tasks.map(render)}</div>
    </section>)}
  </div>;
}

function DownloadsSection({ list, setList, onOpenFolder }: { list: TransferList; setList: (list: TransferList) => void; onOpenFolder: (prefix: string) => void }) {
  const [cancel, setCancel] = useState<DownloadTask | null>(null);
  const run = (action: Promise<unknown>) => void action.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
  return <>
    <section className="dk-transfer-section" aria-label="下载">
      {!list.downloads.length
        ? <EmptyState icon="download" title="还没有下载" description="在文件或文件夹上右键选择「下载」，文件夹会下载为真实的目录结构，断网或退出后可以继续。" />
        : <TransferGroups tasks={list.downloads} render={task => <DownloadRow key={task.id} task={task} onCancel={() => setCancel(task)} onOpenFolder={onOpenFolder} run={run} />} />}
    </section>
    {!appSettings && <DownloadSettings list={list} setList={setList} />}
    {cancel && <ConfirmDialog title={`取消下载「${cancel.name}」？`} description={cancel.kind === "folder" ? "已经下载完的文件会保留，没下载完的部分会被删除。" : "没下载完的部分会被删除。"}
      confirmLabel="取消下载" cancelLabel="继续下载" onClose={() => setCancel(null)} onConfirm={async () => { const task = cancel; setCancel(null); run(transfers!.cancel(task.id)); }} />}
  </>;
}

const UPLOAD_PHASE: Record<string, string> = { hashing: "正在检查能否秒传", uploading: "正在上传", completing: "正在合并分段" };

function UploadsSection({ list, setList, onOpenFolder }: { list: TransferList; setList: (list: TransferList) => void; onOpenFolder: (prefix: string) => void }) {
  const [cancel, setCancel] = useState<UploadTask | null>(null);
  const run = (action: Promise<unknown> | undefined) => void action?.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
  const tasks = list.uploads ?? [];
  return <>
    <section className="dk-transfer-section" aria-label="上传">
      {!tasks.length
        ? <EmptyState icon="upload" title="还没有上传" description="把文件或文件夹拖到窗口即可上传。退出 Tessera 后，没传完的文件会在下次打开时继续。" />
        : <TransferGroups tasks={tasks} render={task => <UploadRow key={task.id} task={task} onCancel={() => setCancel(task)} onOpenFolder={onOpenFolder} run={run} />} />}
    </section>
    {!appSettings && <UploadSettings list={list} setList={setList} />}
    {cancel && <ConfirmDialog title={`取消上传「${cancel.name}」？`} description="已经上传完的文件会保留，没传完的部分会被放弃。" confirmLabel="取消上传" cancelLabel="继续上传"
      onClose={() => setCancel(null)} onConfirm={async () => { const task = cancel; setCancel(null); run(transfers!.cancelUpload?.(task.id)); }} />}
  </>;
}

function UploadRow({ task, onCancel, onOpenFolder, run }: { task: UploadTask; onCancel: () => void; onOpenFolder: (prefix: string) => void; run: (action: Promise<unknown> | undefined) => void }) {
  const active = task.status === "running" || task.status === "queued";
  const where = api.privatePathLabel(task.destination);
  const detail: ReactNode = task.status === "done"
    ? <>{task.files > 1 ? `${task.files} 个文件 · ` : ""}{formatBytes(task.size)} · 已上传到{where}{task.instantFiles ? `（${task.instantFiles} 个秒传）` : ""}{task.error ? <span className="dk-task-error"> · {task.error}</span> : null}</>
    : task.status === "failed" ? <span className="dk-task-error">{task.failedFiles > 0 && task.files > 1 ? `${task.failedFiles} 个文件失败：` : ""}{task.error ?? "上传失败"}</span>
    : task.waitingAccess ? <>解锁私密空间后继续 · {task.doneFiles}/{task.files} 个文件</>
    : <>{task.status === "paused" ? "已暂停" : task.status === "queued" ? "等待中" : UPLOAD_PHASE[task.phase ?? "uploading"] ?? "正在上传"}{task.files > 1 ? ` · ${task.doneFiles}/${task.files} 个文件` : ""} · {formatBytes(task.bytes)} / {formatBytes(task.size)}{task.speed ? ` · ${formatBytes(task.speed)}/s` : ""}</>;
  return <div className={`dk-task is-${task.status}`} role="listitem">
    <span className="dk-task-icon"><Icon name={task.files > 1 ? "folder" : "upload"} size={18} /></span>
    <span className="dk-task-main">
      <span className="dk-task-name" title={`${where} / ${task.name}`}>{task.name}</span>
      <span className="dk-task-detail">{detail}</span>
      {active && <Progress value={task.size ? task.bytes / task.size * 100 : 0} label="上传进度" />}
    </span>
    <span className="dk-task-buttons">
      <button type="button" className="dk-icon-button" title="在 Tessera 中显示" aria-label="在 Tessera 中显示" onClick={() => onOpenFolder(task.destination)}><Icon name="folder" size={14} /></button>
      {active && <button type="button" className="dk-icon-button" title="暂停" aria-label="暂停" onClick={() => run(transfers!.pauseUpload?.(task.id))}><Icon name="pause" size={14} /></button>}
      {(task.status === "paused" || task.status === "failed") && !task.waitingAccess && <button type="button" className="dk-button is-sm" onClick={() => run(transfers!.resumeUpload?.(task.id))}>
        <Icon name={task.status === "failed" ? "refresh" : "play"} size={14} />{task.status === "failed" ? "重试" : "继续"}
      </button>}
      {task.status === "done" || task.status === "failed"
        ? <button type="button" className="dk-icon-button" title="从列表中移除" aria-label="从列表中移除" onClick={() => run(transfers!.removeUpload?.(task.id))}><Icon name="x" size={14} /></button>
        : <button type="button" className="dk-icon-button" title="取消上传" aria-label="取消上传" onClick={onCancel}><Icon name="x" size={14} /></button>}
    </span>
  </div>;
}

const STATUS: Record<DownloadTask["status"], string> = { listing: "正在列出文件", queued: "等待中", running: "正在下载", paused: "已暂停", done: "已完成", failed: "失败" };

function DownloadRow({ task, onCancel, onOpenFolder, run }: { task: DownloadTask; onCancel: () => void; onOpenFolder: (prefix: string) => void; run: (action: Promise<unknown>) => void }) {
  const active = task.status === "running" || task.status === "queued" || task.status === "listing";
  const percent = task.size ? task.bytes / task.size * 100 : task.status === "done" ? 100 : 0;
  const detail: ReactNode = task.status === "done"
    ? <>{task.kind === "folder" ? `${task.files} 个文件 · ` : ""}{formatBytes(task.size)}{task.local ? " · 从本机副本写出" : ""}</>
    : task.status === "failed" ? <span className="dk-task-error">{task.kind === "folder" && task.failedFiles ? `${task.failedFiles} 个文件失败：` : ""}{task.error ?? "下载失败"}</span>
    : <>{STATUS[task.status]}{task.kind === "folder" && task.files ? ` · ${task.doneFiles}/${task.files} 个文件` : ""}{task.size ? ` · ${formatBytes(task.bytes)} / ${formatBytes(task.size)}` : ""}{task.speed ? ` · ${formatBytes(task.speed)}/s` : ""}</>;
  return <div className={`dk-task is-${task.status}`} role="listitem">
    <span className="dk-task-icon"><Icon name={task.kind === "folder" ? "folder" : "file"} size={18} /></span>
    <span className="dk-task-main">
      <span className="dk-task-name" title={task.target ?? task.name}>{task.name}</span>
      <span className="dk-task-detail">{detail}</span>
      {active && <Progress value={percent} label="下载进度" />}
    </span>
    <span className="dk-task-buttons">
      {task.status === "done" && task.kind === "file" && <button type="button" className="dk-icon-button" title="打开" aria-label="打开" onClick={() => run(transfers!.open(task.id))}><Icon name="external" size={14} /></button>}
      {(task.status === "done" || task.target) && <button type="button" className="dk-icon-button" title={isMac ? "在访达中显示" : "在文件夹中显示"} aria-label="在文件夹中显示" onClick={() => run(transfers!.reveal(task.id))}><Icon name="folder" size={14} /></button>}
      {task.path && !task.browser && <button type="button" className="dk-icon-button" title="在 Tessera 中显示" aria-label="在 Tessera 中显示" onClick={() => onOpenFolder(task.kind === "folder" ? task.path : task.path.slice(0, task.path.lastIndexOf("/") + 1))}><Icon name="search" size={14} /></button>}
      {active && <button type="button" className="dk-icon-button" title="暂停" aria-label="暂停" onClick={() => run(transfers!.pause(task.id))}><Icon name="pause" size={14} /></button>}
      {(task.status === "paused" || task.status === "failed") && <button type="button" className="dk-button is-sm" onClick={() => run(transfers!.resume(task.id))}>
        <Icon name={task.status === "failed" ? "refresh" : "play"} size={14} />{task.status === "failed" ? "重试" : "继续"}
      </button>}
      {task.status === "done" || task.status === "failed"
        ? <button type="button" className="dk-icon-button" title="从列表中移除" aria-label="从列表中移除" onClick={() => run(transfers!.remove(task.id))}><Icon name="x" size={14} /></button>
        : <button type="button" className="dk-icon-button" title="取消下载" aria-label="取消下载" onClick={onCancel}><Icon name="x" size={14} /></button>}
    </span>
  </div>;
}

function PendingSection({ items }: { items: PendingItem[] }) {
  const run = (action: Promise<unknown> | undefined) => void action?.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
  return <section className="dk-transfer-section">
    <header className="dk-transfer-head"><h2>待同步</h2></header>
    {!items.length
      ? <EmptyState icon="check" title="没有待同步的操作" description="离线时的重命名、移动、移到回收站和新建文件夹会先记在这里，连上服务器后按顺序提交。" />
      : <div className="dk-task-list" role="list">{items.map(item => <div key={item.id} className={`dk-task is-${item.status}`} role="listitem">
        <span className="dk-task-icon"><Icon name={item.status === "failed" ? "alert" : "clock"} size={18} /></span>
        <span className="dk-task-main">
          <span className="dk-task-name">{item.label}</span>
          <span className="dk-task-detail">{item.error ? <span className="dk-task-error">{item.error}</span> : "等待连接服务器后提交"}</span>
        </span>
        {item.status === "failed" && <span className="dk-task-buttons">
          <button type="button" className="dk-button" onClick={() => run(pendingSync?.retry(item.id))}>重试</button>
          <button type="button" className="dk-button" onClick={() => run(pendingSync?.discard(item.id))}>放弃</button>
        </span>}
      </div>)}</div>}
    <p className="dk-ins-hint">按记录的顺序提交；某一项被服务器拒绝（如目标位置已有同名项目）时，后面的会等你处理完再继续。</p>
  </section>;
}

const OPEN_STATUS: Record<OpenedFile["status"], string> = { opening: "正在准备", open: "已打开，保存修改后会询问是否上传", modified: "有未上传的修改", uploading: "正在上传修改" };

function OpenedSection({ items, onOpenFolder }: { items: OpenedFile[]; onOpenFolder: (prefix: string) => void }) {
  const run = (action: Promise<unknown>) => void action.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));
  return <section className="dk-transfer-section">
    <header className="dk-transfer-head"><h2>用本机应用打开</h2></header>
    {!items.length
      ? <EmptyState icon="external" title="没有打开的文件" description="在文件上右键选择「用本机应用打开」，在本机修改并保存后，可以上传为新版本或另存为副本。" />
      : <div className="dk-task-list" role="list">{items.map(item => <div key={item.id} className={`dk-task is-${item.status}`} role="listitem">
        <span className="dk-task-icon"><Icon name="file" size={18} /></span>
        <span className="dk-task-main">
          <span className="dk-task-name" title={`/${item.path}`}>{item.name}</span>
          <span className="dk-task-detail">{item.error ? <span className="dk-task-error">{item.error}</span> : OPEN_STATUS[item.status]}</span>
        </span>
        <span className="dk-task-buttons">
          {item.status === "modified" && <button type="button" className="dk-button" onClick={() => run(transfers!.uploadChanges(item.id))}>上传修改…</button>}
          <button type="button" className="dk-icon-button" title={isMac ? "在访达中显示" : "在文件夹中显示"} aria-label="在文件夹中显示" onClick={() => run(transfers!.revealOpened(item.id))}><Icon name="folder" size={14} /></button>
          <button type="button" className="dk-icon-button" title="在 Tessera 中显示" aria-label="在 Tessera 中显示" onClick={() => onOpenFolder(item.path.slice(0, item.path.lastIndexOf("/") + 1))}><Icon name="search" size={14} /></button>
          <button type="button" className="dk-icon-button" title={item.status === "modified" ? "放弃修改" : "关闭并删除临时文件"} aria-label="关闭" onClick={() => run(transfers!.discardChanges(item.id))}><Icon name="x" size={14} /></button>
        </span>
      </div>)}</div>}
    <p className="dk-ins-hint">打开的文件是临时副本；没有修改的副本在退出 Tessera 时删除。</p>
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
    <div className="dk-setting">
      <span><strong>下载位置</strong><small className="dk-storage-path" title={settings.downloadDir}>{settings.downloadDir}</small></span>
      <span className="dk-setting-actions">
        {settings.customDir && <button type="button" className="dk-button" onClick={() => update({ resetDir: true })}>恢复默认</button>}
        <button type="button" className="dk-button" onClick={() => run(transfers!.chooseDir().then(setList))}>更改…</button>
      </span>
    </div>
    <Switch checked={settings.askEveryTime} onChange={value => update({ askEveryTime: value })} label="每次询问保存位置" description="开启后，每次下载前先选择保存到哪个文件夹。" />
    <label className="dk-setting">
      <span><strong>下载限速</strong><small>对下载到文件夹生效；不影响预览、播放和保存到本机。</small></span>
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
