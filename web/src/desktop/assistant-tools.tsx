/**
 * 文件助手的桌面端执行（docs/desktop-client-design.md §7.8）：上报客户端类型与能力，执行服务端发来的客户端工具，渲染桌面端的卡片。
 * 经 AssistantDrawer 的 client 属性注入，网页组件里不判断是否桌面端。
 * 服务端已校验路径在作用域内；这里只做本机操作，本机路径、下载位置等仍由主进程核对，回给服务器的只有相对下载位置的路径。
 * 不导入助手组件（它们按需加载），卡片沿用助手的 ai-card 样式。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import type { BrowserEvent } from "../assistant-api";
import type { AssistantClient } from "../user/assistant-client";
import { Button, Icon, formatBytes, toast, type IconName } from "../ui";
import type { PlaybackMode } from "../preview-playlist";
import { localFetch, localStore, musicWindow, transfers, writeClipboard, type LocalState, type TransferList } from "./native";

type Item = { path: string; etag?: string | null; size?: number; folder?: boolean };
type Navigate = (section: "storage" | "uploads" | "downloads", prefix?: string) => void;
/** 上传本机文件：交给外壳的上传流程（同名时询问），target 是云端目录。 */
type Upload = (files: FileList, target: string) => void;

/** 上报给服务端的能力：服务端按它提供桌面工具（§19.7），工具名与能力的对应见 client_tools.py。 */
export const CAPABILITIES = [
  ...(localStore ? ["local_store"] : []),
  ...(transfers ? ["transfers"] : []),
  ...(transfers?.openFile ? ["local_open"] : []),
  ...(musicWindow ? ["music"] : []),
  ...(transfers?.upload ? ["upload"] : []),
  ...(localFetch ? ["fetch"] : []),
];

const baseName = (path: string) => path.replace(/\/$/, "").split("/").pop() || path;
const display = (path: string) => "/" + path.replace(/^\//, "");
const items = (args: Record<string, unknown>) => (Array.isArray(args.items) ? args.items : []) as Item[];

/** 下载任务的保存位置：只给出相对下载位置的路径，不暴露用户名与完整目录结构（§7.8）。 */
function relative(target: string | null, root: string) {
  if (!target) return null;
  const normalized = target.replace(/\\/g, "/"), base = root.replace(/\\/g, "/").replace(/\/$/, "");
  return normalized.startsWith(base + "/") ? normalized.slice(base.length + 1) : normalized.split("/").pop() ?? null;
}

async function cacheStatus(args: Record<string, unknown>) {
  if (!localStore) return { available: false, reason: "这台电脑的本机存储不可用" };
  const files = items(args);
  const [usage, states] = await Promise.all([localStore.usage(), files.length ? localStore.states(files.map(item => ({ path: item.path, etag: item.etag ?? null }))) : Promise.resolve({} as Record<string, LocalState>)]);
  if (usage.signedOut) return { available: false, reason: "没有登录，本机存储暂不可用" };
  return { available: true, client: "desktop",
    device: { normal_bytes: usage.bytes ?? 0, normal_limit_bytes: usage.capBytes ?? null, pinned_bytes: usage.pinnedBytes ?? 0,
      private_bytes: usage.privateBytes ?? null, private_enabled: usage.settings.privateCopies, free_bytes: usage.freeBytes ?? null },
    items: files.map(item => {
      const state = states[item.path] ?? { state: "cloud" };
      return { path: item.path, state: state.state, ...(state.progress !== undefined ? { percent: Math.round(state.progress * 100) } : {}) };
    }) };
}

async function keepOrRemove(name: string, args: Record<string, unknown>) {
  if (!localStore) throw new Error("这台电脑的本机存储不可用");
  if (args.private) throw new Error("私密文件的本机副本请在私密空间页面管理");
  const files = items(args).filter(item => !api.isPrivatePath(item.path));
  if (name === "ui_cache_files") await localStore.keep(files.map(item => ({ path: item.path, etag: item.etag ?? undefined, size: item.size })));
  else await localStore.remove(files.map(item => ({ path: item.path, etag: item.etag ?? null })));
  return { ok: files.length, skipped: items(args).length - files.length,
    note: name === "ui_cache_files" ? "已设为始终保留，正在后台保存到本机" : "已删除本机副本，改回仅云端；云端文件不受影响" };
}

async function download(args: Record<string, unknown>) {
  if (!transfers) throw new Error("这台电脑不能使用传输队列");
  if (args.private) throw new Error("私密文件请点击卡片下载");
  const list = items(args).map(item => item.folder ? { path: item.path } : { path: item.path, etag: item.etag ?? null, size: item.size ?? 0 });
  const subfolder = typeof args.subfolder === "string" && args.subfolder ? args.subfolder : undefined;
  const { ids } = await transfers.download(list, false, subfolder);
  return { ok: ids.length, skipped: list.length - ids.length, note: `已加入传输队列，保存到下载位置${subfolder ? `的「${subfolder}」` : ""}` };
}

function statusOf(list: TransferList, args: Record<string, unknown>) {
  const root = list.settings.downloadDir;
  const kind = String(args.kind ?? "all");
  return {
    ...(kind === "all" || kind === "download" ? { downloads: list.downloads.filter(task => !task.browser).map(task => ({
      id: task.id, path: task.path, status: task.status, bytes: task.bytes, size: task.size, files: task.files, doneFiles: task.doneFiles,
      failedFiles: task.failedFiles, speed: Math.round(task.speed), error: task.error, saved_as: task.status === "done" ? relative(task.target, root) : null })) } : {}),
    ...(kind === "all" || kind === "upload" ? { uploads: (list.uploads ?? []).map(task => ({
      id: task.id, path: task.destination, status: task.status, bytes: task.bytes, size: task.size, files: task.files, doneFiles: task.doneFiles,
      failedFiles: task.failedFiles, speed: Math.round(task.speed), error: task.waitingAccess ? "等待解锁私密空间" : task.error })) } : {}),
    ...(kind === "all" || kind === "open" ? { opens: list.opens.map(item => ({ id: item.id, path: item.path, status: item.status, error: item.error })) } : {}),
  };
}

async function transferStatus(args: Record<string, unknown>) {
  if (!transfers) throw new Error("这台电脑不能使用传输队列");
  const [list, usage] = await Promise.all([transfers.list(), localStore?.usage().catch(() => null) ?? Promise.resolve(null)]);
  return { ...statusOf(list, args),
    ...(usage && !usage.signedOut ? { store: { downloading: usage.downloading ?? 0, queued: usage.queued ?? 0, pending_bytes: usage.pendingBytes ?? 0 } } : {}) };
}

async function transferControl(args: Record<string, unknown>) {
  if (!transfers) throw new Error("这台电脑不能使用传输队列");
  const list = await transfers.list();
  const action = String(args.action);
  let ok = 0, missing = 0;
  for (const id of (Array.isArray(args.ids) ? args.ids : []) as string[]) {
    const download = list.downloads.find(task => task.id === id && !task.browser);
    const upload = (list.uploads ?? []).find(task => task.id === id);
    if (download) {
      if (action === "pause") await transfers.pause(id);
      else if (action === "cancel") await transfers.cancel(id);
      else await transfers.resume(id);
      ok++;
    } else if (upload && transfers.pauseUpload && transfers.resumeUpload && transfers.cancelUpload) {
      if (action === "pause") await transfers.pauseUpload(id);
      else if (action === "cancel") await transfers.cancelUpload(id);
      else await transfers.resumeUpload(id);
      ok++;
    } else missing++;
  }
  return { ok, missing };
}

async function reveal(args: Record<string, unknown>) {
  if (!transfers) throw new Error("这台电脑不能使用传输队列");
  const id = typeof args.task_id === "string" ? args.task_id : "";
  if (!id) { await transfers.reveal(); return { shown: "folder" }; }
  const task = (await transfers.list()).downloads.find(item => item.id === id);
  if (!task) throw new Error("找不到这个下载任务");
  await transfers.reveal(id);
  return { shown: task.status === "done" && task.target ? "file" : "folder" };
}

/** 播放音乐：服务端给出已校验的歌曲路径，这里按所在目录读取完整的文件记录（封面、歌名需要），交给音乐播放器。 */
async function musicPlay(args: Record<string, unknown>) {
  if (!musicWindow) throw new Error("这台电脑不能使用音乐播放器");
  const wanted = items(args).filter(item => !api.isPrivatePath(item.path));
  const folders = new Map<string, Set<string>>();
  for (const item of wanted) {
    const folder = item.path.slice(0, item.path.lastIndexOf("/") + 1);
    folders.set(folder, (folders.get(folder) ?? new Set()).add(item.path));
  }
  const found = new Map<string, api.FileItem>();
  for (const [folder, keys] of folders) {
    let cursor: string | null = null, left = keys.size;
    do {
      const page: api.ListPage = await api.listFiles(folder, cursor, false, 500, "audio");
      for (const file of page.objects) if (keys.has(file.key) && !found.has(file.key)) { found.set(file.key, file); left--; }
      cursor = page.next_cursor;
    } while (cursor && left > 0);
  }
  const playlist = wanted.flatMap(item => found.get(item.path) ?? []);
  if (!playlist.length) throw new Error("找不到这些歌曲，可能已被移动或删除");
  const start = wanted[typeof args.start === "number" ? args.start : 0]?.path;
  const file = playlist.find(item => item.key === start) ?? playlist[0];
  await musicWindow.open({ file, playlist, playlistLabel: typeof args.label === "string" ? args.label : undefined });
  // 等播放器回报这首歌再返回，紧接着的 music_control 才能读到播放状态（最多 4 秒）。
  for (let waited = 0; waited < 4000; waited += 200) {
    if ((await musicWindow.state())?.playback?.file.key === file.key) break;
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return { ok: playlist.length, skipped: wanted.length - playlist.length };
}

/** 控制音乐播放器：暂停与继续按当前状态切换，操作后稍等播放器回报新状态再返回。 */
async function musicControl(args: Record<string, unknown>) {
  if (!musicWindow) throw new Error("这台电脑不能使用音乐播放器");
  const playback = (await musicWindow.state())?.playback;
  if (!playback) return { track: null };
  const action = String(args.action);
  if ((action === "pause" && playback.playing) || (action === "resume" && !playback.playing)) musicWindow.control({ action: "toggle" });
  else if (action === "next" || action === "previous") musicWindow.control({ action });
  else if (action === "mode" && typeof args.mode === "string") musicWindow.control({ action: "mode", mode: args.mode as PlaybackMode });
  if (action !== "status") await new Promise(resolve => window.setTimeout(resolve, 500));
  const now = (await musicWindow.state())?.playback ?? playback;
  return { playing: now.playing, mode: now.mode ?? null, position: now.currentTime, duration: now.duration,
    track: { path: now.file.key, title: now.file.media?.title || baseName(now.file.key), artist: now.file.media?.artist ?? null } };
}

/** 助手的本机下载（§7.8、§7.9）：解析在主进程完成，回给服务器的只有候选的名称、大小、清晰度与票据。 */
async function fetchParse(args: Record<string, unknown>) {
  const text = typeof args.text === "string" ? args.text : "";
  const type = (["auto", "http", "hls", "x", "youtube"] as const).find(value => value === args.type) ?? "auto";
  const result = await localFetch!.parse(text, type, "");
  if (result.server) return { server: result.server };
  return { candidates: result.candidates.map(item => ({ ticket: item.ticket, name: item.name, size: item.size, variant: item.variant, group: item.group,
    kind: item.kind, platform: (item as { platform?: string }).platform, source_host: item.source_host, warnings: item.warnings })) };
}

async function fetchAdd(args: Record<string, unknown>) {
  const list = (Array.isArray(args.items) ? args.items : []) as { ticket?: unknown }[];
  const items = list.flatMap(item => typeof item?.ticket === "string" ? [{ ticket: item.ticket }] : []);
  const target = typeof args.target === "string" ? args.target : "";
  const privateTarget = api.isPrivatePath(target);
  const access = privateTarget ? api.getPrivateAccess() : null;
  if (privateTarget && !access) throw new Error("私密空间已锁定，请先解锁");
  const { ids } = await localFetch!.add(items, target, access);
  return { ok: ids.length, skipped: items.length - ids.length, note: "已加入这台电脑的下载任务，完成后上传并尝试生成封面" };
}

async function fetchStatus(args: Record<string, unknown>) {
  const privateArea = args.private === true;
  const access = privateArea ? api.getPrivateAccess() : null;
  if (privateArea && !access) throw new Error("私密空间已锁定，请先解锁");
  const root = typeof args.root === "string" ? args.root : "";
  const limit = typeof args.limit === "number" ? Math.min(40, args.limit) : 40;
  const { fetches = [] } = await transfers!.list();
  if (privateArea && api.getPrivateAccess() !== access) throw new Error("私密空间授权已更新，请重试");
  const tasks = fetches.filter(task => task.private === privateArea && task.destination.startsWith(root)
    && (args.status === "all" || task.status === args.status || args.status === "active" && task.status !== "done" && task.status !== "failed"));
  return { tasks: tasks.slice(0, limit).map(({ name, destination, status, phase, percent, waitingAccess }) => ({
    name, destination, status, phase, percent, waiting_access: waitingAccess,
  })) };
}

/** 桌面界面的助手客户端。section、navigate 与 upload 通过 ref 读取最新值，客户端对象本身保持不变。 */
export function useDesktopAssistant(section: string, navigate: Navigate, upload: Upload): AssistantClient {
  const current = useRef({ section, navigate, upload });
  current.current = { section, navigate, upload };
  return useMemo<AssistantClient>(() => ({
    environment: { client: "desktop", capabilities: CAPABILITIES },
    execute(name, args) {
      const { section: now, navigate: go } = current.current;
      switch (name) {
        case "ui_get_view":
          // 桌面独有的页面：网页实现只认识文件页，这里报告页面名称（服务端按名称显示）。
          if (now === "storage") return Promise.resolve({ view: "storage" });
          if (now === "uploads") return Promise.resolve({ view: "transfers" });
          return undefined;
        case "ui_navigate":
          if (args.view === "storage" || args.view === "transfers") { go(args.view === "storage" ? "storage" : "uploads"); return Promise.resolve({ ok: true }); }
          return undefined;
        case "ui_cache_status": return localStore ? cacheStatus(args) : undefined;
        case "ui_cache_files": case "ui_clear_cache": return localStore ? keepOrRemove(name, args) : undefined;
        case "ui_download": return download(args);
        case "ui_copy": {
          const text = typeof args.text === "string" ? args.text : "";
          return writeClipboard(text).then(() => ({ ok: 1, note: "已复制到剪贴板" }));
        }
        case "transfer_status": return transferStatus(args);
        case "transfer_control": return transferControl(args);
        case "local_reveal": return reveal(args);
        case "music_play": return musicPlay(args);
        case "music_control": return musicControl(args);
        case "local_fetch_parse": return localFetch ? fetchParse(args) : undefined;
        case "local_fetch_add": return localFetch ? fetchAdd(args) : undefined;
        case "local_fetch_status": return localFetch && transfers ? fetchStatus(args) : undefined;
        default: return undefined;
      }
    },
    card(event: BrowserEvent): ReactNode | undefined {
      const go = (prefix?: string) => current.current.navigate("uploads", prefix);
      if (event.action === "download" && transfers && !event.private) return <DownloadCard event={event} onOpen={() => go()} />;
      if ((event.action === "cache" || event.action === "uncache") && localStore && !event.private) return <LocalCard event={event} onOpen={() => current.current.navigate("storage")} />;
      if (event.action === "local_open" && transfers) return <OpenCard event={event} onOpen={() => go("opened")} />;
      if (event.action === "copy") return <CopyCard event={event} />;
      if (event.action === "local_fetch" && localFetch) return <FetchCard event={event} onOpen={() => current.current.navigate("downloads")} />;
      if (event.action === "upload" && transfers?.upload) return <UploadCard event={event} onUpload={(files, target) => current.current.upload(files, target)} onOpen={() => go()} />;
      return undefined;
    },
  }), []);
}

/* ---------- 卡片：点击即确认，执行后显示结果 ---------- */

type Phase = "idle" | "busy" | "done" | "error";

function usePhase() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const run = async (task: () => Promise<unknown>) => {
    if (phase === "busy") return;
    setPhase("busy"); setError("");
    try { await task(); if (alive.current) setPhase("done"); }
    catch (reason) { if (alive.current) { setError(api.errorMessage(reason, "操作失败")); setPhase("error"); } }
  };
  return { phase, error, run };
}

function Card({ icon, title, subtitle, list, children, error, foot, className = "" }: {
  icon: IconName; title: string; subtitle?: string; list?: Item[]; children?: ReactNode; error?: string; foot: ReactNode; className?: string;
}) {
  return <section className={`ai-card ai-browser ${className}`}>
    <header className="ai-card-head">
      <span className="ai-card-icon tone-accent"><Icon name={icon} size={16} /></span>
      <span className="ai-card-title"><strong>{title}</strong>{subtitle && <small>{subtitle}</small>}</span>
    </header>
    {list && list.length > 1 && <ul className="ai-list">{list.slice(0, 5).map(item => <li key={item.path}><Icon name={item.folder || item.path.endsWith("/") ? "folder" : "file"} size={13} />
      <span className="cell-truncate">{display(item.path)}</span></li>)}
      {list.length > 5 && <li className="ai-list-more">等 {list.length} 项</li>}</ul>}
    {children}
    {error && <p className="ai-card-note tone-danger" role="alert">{error}</p>}
    <footer className="ai-card-foot">{foot}</footer>
  </section>;
}

function DownloadCard({ event, onOpen }: { event: Extract<BrowserEvent, { action: "download" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const single = event.items.length === 1 ? event.items[0] : null;
  const title = single ? `下载${single.folder ? "文件夹" : ""} ${baseName(single.path)}` : `下载 ${event.items.length} 项`;
  return <Card icon="download" title={title} subtitle={`${formatBytes(event.size)} · 保存到下载位置${event.subfolder ? `的「${event.subfolder}」` : ""}`} list={event.items} error={error}
    foot={<><span>{phase === "done" ? "已加入传输队列" : "文件夹保持目录结构"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>查看传输</Button>
        : <Button size="sm" variant="primary" icon="download" loading={phase === "busy"} onClick={() => void run(() => download(event as unknown as Record<string, unknown>))}>下载</Button>}</>} />;
}

function LocalCard({ event, onOpen }: { event: Extract<BrowserEvent, { action: "cache" | "uncache" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const keep = event.action === "cache";
  const total = event.items.length;
  return <Card icon={keep ? "hardDrive" : "cloud"} title={keep ? `始终保留 ${total} 个文件在本机` : `删除 ${total} 个文件的本机副本`}
    subtitle={`${formatBytes(event.size)} · 只影响这台电脑`} list={event.items} error={error}
    foot={<><span>{phase === "done" ? keep ? "正在后台保存到本机" : "已改回仅云端" : keep ? "不会被自动移除，云端更新后自动同步" : "云端文件不受影响"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>本机存储</Button>
        : <Button size="sm" variant={keep ? "primary" : "danger"} icon={keep ? "hardDrive" : "trash"} loading={phase === "busy"}
          onClick={() => void run(() => keepOrRemove(keep ? "ui_cache_files" : "ui_clear_cache", event as unknown as Record<string, unknown>))}>{keep ? "始终保留" : "删除本机副本"}</Button>}</>} />;
}

function OpenCard({ event, onOpen }: { event: Extract<BrowserEvent, { action: "local_open" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const open = () => run(async () => {
    await transfers!.openFile({ path: event.path, etag: event.etag, size: event.size, contentType: event.content_type ?? undefined });
    toast.info(`正在打开「${baseName(event.path)}」，在本机修改并保存后可以上传为新版本`);
  });
  return <Card icon="external" title={`用本机应用打开 ${baseName(event.path)}`} subtitle={`${formatBytes(event.size)} · 用这台电脑上的默认应用`} error={error}
    foot={<><span>{phase === "done" ? "保存修改后会询问是否上传" : "下载到临时位置后打开"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>本机打开的文件</Button>
        : <Button size="sm" variant="primary" icon="external" loading={phase === "busy"} onClick={() => void open()}>打开</Button>}</>} />;
}

function CopyCard({ event }: { event: Extract<BrowserEvent, { action: "copy" }> }) {
  const { phase, error, run } = usePhase();
  return <Card icon="copy" title={event.title || "可复制的文本"} error={error}
    foot={<><span>{phase === "done" ? "已复制到剪贴板" : `${event.text.length.toLocaleString("zh-CN")} 个字符`}</span>
      <Button size="sm" variant="primary" icon={phase === "done" ? "check" : "copy"} loading={phase === "busy"} onClick={() => void run(() => writeClipboard(event.text))}>复制</Button></>}>
    <pre className="ai-copy-text">{event.text}</pre>
    {event.private && <p className="ai-card-note"><Icon name="lock" size={13} />复制后内容会离开私密空间：剪贴板可以被其他应用读取，锁定后也不会清除。</p>}
  </Card>;
}

function UploadCard({ event, onUpload, onOpen }: { event: Extract<BrowserEvent, { action: "upload" }>; onUpload: Upload; onOpen: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [count, setCount] = useState(0);
  const folder = event.kind === "folder";
  useEffect(() => { if (input.current) input.current.webkitdirectory = folder; }, [folder]);
  const chosen = (files: FileList | null) => {
    if (!files?.length) return;
    onUpload(files, event.target);
    setCount(files.length);
  };
  return <Card icon="upload" title={event.title || `上传到 ${display(event.target || "/")}`} subtitle={folder ? "选择一个文件夹，保持目录结构" : "选择这台电脑上的文件"}
    foot={<><span>{count ? `已选择 ${count} 个文件，正在上传` : "同名文件会先询问"}</span>
      <input ref={input} type="file" multiple hidden aria-label={folder ? "选择上传文件夹" : "选择上传文件"}
        onChange={change => { chosen(change.target.files); change.target.value = ""; }} />
      {count ? <Button size="sm" icon="arrowRight" onClick={onOpen}>查看传输</Button>
        : <Button size="sm" variant="primary" icon="upload" onClick={() => input.current?.click()}>{folder ? "选择文件夹" : "选择文件"}</Button>}</>} />;
}

function FetchCard({ event, onOpen }: { event: Extract<BrowserEvent, { action: "local_fetch" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const single = event.items.length === 1 ? event.items[0] : null;
  const target = api.isPrivatePath(event.target) ? `私密:/${event.target.slice(api.PRIVATE_PREFIX.length)}` : display(event.target);
  const details = [single?.variant, event.size ? formatBytes(event.size) : null, `保存到 ${target}`].filter(Boolean).join(" · ");
  return <Card icon="download" title={single ? `本机下载 ${single.name}` : `本机下载 ${event.items.length} 个文件`}
    subtitle={details} error={error}
    foot={<><span>{phase === "done" ? "已加入下载任务" : "在这台电脑上下载后上传，支持的格式会补封面"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>查看下载任务</Button>
        : <Button size="sm" variant="primary" icon="download" loading={phase === "busy"} onClick={() => void run(() => fetchAdd(event as unknown as Record<string, unknown>))}>开始下载</Button>}</>}>
    {event.items.length > 1 && <ul className="ai-list">{event.items.slice(0, 5).map(item => <li key={item.ticket}><Icon name="file" size={13} />
      <span className="cell-truncate">{item.name}{item.variant ? ` · ${item.variant}` : ""}</span></li>)}
      {event.items.length > 5 && <li className="ai-list-more">等 {event.items.length} 项</li>}</ul>}
  </Card>;
}
