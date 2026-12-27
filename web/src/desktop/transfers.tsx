/**
 * 桌面端传输页与下载入口（docs/desktop-client-design.md §4.3、§4.4、§7.4）。
 * 下载、上传、用本机应用打开由主进程执行（native.ts 的 transfers）；没有本机路径的项目（如粘贴的图片）仍用网页端的上传队列。
 * 没有外壳（在浏览器里打开 /desktop/）时，下载退回浏览器下载。
 */
import { createContext, useContext, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { bookCoverSource, createBookThumbnails, createThumbnails, generateLoadedThumbnails, readImageSize, svgThumbnails, thumbnailSource } from "../thumbnails";
import type { UploadFile } from "../user/upload-selection";
import { Notice, Switch, downloadFile, toast } from "../ui";
import { PathSetting } from "./path-setting";
import { type TaskAction } from "./task-table";
import { openOnServer, transfers, type TransferActivity, type TransferList } from "./native";
import type { Entry } from "./file-entries";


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
  if (!transfers) { fallback(list); return; }
  try {
    const result = await transfers.upload(items, destination, { share: [...shares], access: privateSpace ? api.getPrivateAccess() : undefined });
    if (result.rest.length) fallback(result.rest.map(index => list[index]));
    if (result.id) toast.success(list.length === 1 ? `开始上传「${list[0].file.name}」` : `开始上传 ${list.length} 个文件`);
  } catch (reason) { toast.error(reason instanceof Error ? reason.message : "无法上传"); }
}

/** 主进程上传的配合：同步私密空间的访问凭据；上传完成的文件在页面里生成封面、记录显示尺寸（与网页端上传相同）。 */
export function useNativeUploadSync(onUploaded: () => void) {
  useEffect(() => {
    const bridge = transfers;
    if (!bridge) return;
    const sync = () => void bridge.setPrivateAccess(api.getPrivateAccess()).catch(() => undefined);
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
    const stop = transfers?.onUploaded(value => {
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
    const summaryOnly = view === "activity";
    const refresh = async () => {
      if (!active) return;
      window.clearTimeout(timer);
      if (document.hidden) return;
      if (reading) { dirty = true; return; }
      reading = true;
      lastRead = Date.now();
      try {
        let hasTransfers = false;
        if (view !== "all") {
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
        const next = await bridge.list(!live || view === "transfers" ? "overview" : undefined);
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

/** 服务器正在等待管理员解锁（重启后）：这时主进程没有绑定账号，传输与同步都不可用。值是当前账号的角色。 */
export const ServerLocked = createContext<api.Role | null>(null);
export const SERVER_LOCKED = { title: "服务器正在等待管理员解锁", description: "解锁后会自动恢复，不需要重启应用。" };
/** 管理员可以直接打开系统管理去解锁。 */
export function UnlockServerButton() {
  return useContext(ServerLocked) === "admin" ? <button className="link-button" type="button" onClick={() => openOnServer("/admin/")}>去解锁</button> : null;
}

export function TransferReadError({ retry }: { retry: () => void }) {
  if (useContext(ServerLocked)) return <Notice tone="warning" role="status">{SERVER_LOCKED.title}，{SERVER_LOCKED.description} <UnlockServerButton /></Notice>;
  return <Notice tone="warning" role="alert">暂时无法读取传输记录，将自动重试。若持续失败，请在「{"性能与诊断"}」中导出诊断信息。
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

export const run = (action: Promise<unknown> | undefined) => void action?.catch(reason => toast.error(reason instanceof Error ? reason.message : "操作失败"));

export function priorityAction(kind: "upload" | "download" | "fetch", id: string): TaskAction | false {
  const prioritize = transfers?.prioritize;
  return !!prioritize && { id: "now", label: "优先执行", run: () => run(prioritize(kind, id).then(() => {
    toast.success("已优先排队，当前任务完成后执行");
  })) };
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
