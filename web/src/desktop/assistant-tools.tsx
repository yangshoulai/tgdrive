/**
 * 文件助手的桌面端执行（docs/desktop-client-design.md §7.8）：上报客户端类型与能力，执行服务端发来的客户端工具，渲染桌面端的卡片。
 * 经 AssistantDrawer 的 client 属性注入，网页组件里不判断是否桌面端。
 * 服务端已校验路径在作用域内；这里只做本机操作，本机路径、下载位置等仍由主进程核对，回给服务器的只有相对下载位置的路径。
 * 不导入助手组件（它们按需加载），卡片沿用助手的 ai-card 样式。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { KnowledgeRuns, type Focus } from "./knowledge-runs";
import type { Base } from "./knowledge";
import * as api from "../api";
import { attachmentContentUrl, type BrowserEvent } from "../assistant-api";
import type { AssistantClient } from "../user/assistant-client";
import { Button, Icon, downloadFile, formatBytes, toast, type IconName } from "../ui";
import type { PlaybackMode } from "../preview-playlist";
import { folderSync, assistantFolders, assistantUploads, smartIndex, assistantLocal, type FetchTask, type FetchCandidate, localFetch, localStore, musicWindow, transfers, writeClipboard, type LocalState, type TransferList } from "./native";

type Invoke = <T = Record<string, unknown>>(op: string, args: Record<string, unknown>) => Promise<T>;
type Item = { path: string; etag?: string | null; size?: number; folder?: boolean };
type Navigate = (section: "storage" | "uploads" | "downloads" | "sync", prefix?: string) => void;
/** 上传本机文件：交给外壳的上传流程（同名时询问），target 是云端目录。 */
type Upload = (files: FileList, target: string) => void;

/** 上报给服务端的能力：服务端按它提供桌面工具（§19.7），工具名与能力的对应见 client_tools.py。 */
export const CAPABILITIES = [
  ...(assistantLocal && localStore ? ["local_store"] : []),
  ...(assistantLocal && transfers ? ["transfers"] : []),
  ...(assistantLocal ? ["local_open"] : []),
  ...(musicWindow ? ["music"] : []),
  "upload",
  ...(assistantLocal && localFetch ? ["fetch", "fetch_batch"] : []),
  ...(assistantLocal && assistantFolders ? ["local_folders"] : []),
  ...(assistantLocal && assistantUploads ? ["local_folder_upload"] : []),
];

/** 助手面板收起后仍可执行：只涉及本机存储、传输与播放，不操作页面；查询本机内容的授权随面板收起撤销，不在此列。 */
const BACKGROUND = new Set(["ui_cache_status", "ui_cache_files", "ui_clear_cache", "ui_download", "ui_generate_thumbnails", "transfer_status", "transfer_control",
  "local_fetch_parse", "local_fetch_add", "local_fetch_status", "music_play", "music_control",
  "local_folders", "local_folder_scan", "local_folder_check", "local_folder_upload", "sync_list", "sync_detail", "sync_control"]);

const baseName = (path: string) => path.replace(/\/$/, "").split("/").pop() || path;
const display = (path: string) => "/" + path.replace(/^\//, "");
const items = (args: Record<string, unknown>) => (Array.isArray(args.items) ? args.items : []) as Item[];

/** 下载任务的保存位置：只给出相对下载位置的路径，不暴露用户名与完整目录结构（§7.8）。 */
function relative(target: string | null, root: string) {
  if (!target) return null;
  const normalized = target.replace(/\\/g, "/"), base = root.replace(/\\/g, "/").replace(/\/$/, "");
  return normalized.startsWith(base + "/") ? normalized.slice(base.length + 1) : normalized.split("/").pop() ?? null;
}

async function cacheStatus(invoke: Invoke, args: Record<string, unknown>) {
  const files = items(args);
  const { states, device } = await invoke<{ states: Record<string, LocalState>; device: Record<string, number> }>("states", { items: files });
  return { available: true, client: "desktop", device,
    items: files.map(item => {
      const state = states[item.path] ?? { state: "cloud" };
      return { path: item.path, state: state.state, ...(state.progress !== undefined ? { percent: Math.round(state.progress * 100) } : {}) };
    }) };
}

async function keepOrRemove(invoke: Invoke, name: string, args: Record<string, unknown>) {
  if (args.private) throw new Error("私密文件的本机副本请在私密空间页面管理");
  const files = items(args);
  const removed = await invoke<number | undefined>(name === "ui_cache_files" ? "keep" : "remove", { items: files });
  const ok = removed ?? files.length;
  return { ok, skipped: files.length - ok,
    note: name === "ui_cache_files" ? "已设为始终保留，正在后台保存到本机" : "已删除本机副本，改回仅云端；云端文件不受影响" };
}

async function download(invoke: Invoke, args: Record<string, unknown>) {
  if (!transfers) throw new Error("这台电脑不能使用传输队列");
  if (args.private) throw new Error("私密文件请点击卡片下载");
  if (args.action === "attachment_download") {
    const [item] = (Array.isArray(args.items) ? args.items : []) as { id: string; name: string }[];
    if (!item || !/^[a-f0-9]{32}$/.test(item.id)) throw new Error("附件编号不正确");
    downloadFile(attachmentContentUrl(item.id, true), item.name);
    return { ok: 1, skipped: 0, note: "已请求将附件下载到本机" };
  }
  const list = items(args).map(item => item.folder ? { path: item.path } : { path: item.path, etag: item.etag ?? null, size: item.size ?? 0 });
  const subfolder = typeof args.subfolder === "string" && args.subfolder ? args.subfolder : undefined;
  const { ids } = await invoke<{ ids: string[] }>("download", { items: list, subfolder });
  return { ok: ids.length, skipped: list.length - ids.length, note: `已加入传输队列，保存到下载位置${subfolder ? `的「${subfolder}」` : ""}` };
}

function statusOf(list: TransferList, args: Record<string, unknown>) {
  const root = list.settings.downloadDir;
  const kind = String(args.kind ?? "all");
  return {
    ...(kind === "all" || kind === "download" ? { downloads: list.downloads.filter(task => !task.browser).map(task => ({
      id: task.id, path: task.path, status: task.status, bytes: task.bytes, size: task.size, files: task.files, doneFiles: task.doneFiles,
      failedFiles: task.failedFiles, speed: Math.round(task.speed), error: safeError(task.error), saved_as: task.status === "done" ? relative(task.target, root) : null })) } : {}),
    ...(kind === "all" || kind === "upload" ? { uploads: (list.uploads ?? []).map(task => ({
      id: task.id, path: task.destination, status: task.status, bytes: task.bytes, size: task.size, files: task.files, doneFiles: task.doneFiles,
      failedFiles: task.failedFiles, speed: Math.round(task.speed), error: task.waitingAccess ? "等待解锁私密空间" : safeError(task.error) })) } : {}),
    ...(kind === "all" || kind === "open" ? { opens: list.opens.map(item => ({ id: item.id, path: item.path, status: item.status, error: safeError(item.error) })) } : {}),
  };
}

// 文件系统报错可能带绝对路径，不把设备目录发给模型。
function safeError(message: string | null) {
  return message && /[\\/]/.test(message) ? "本机操作失败，请在传输页查看详情" : message;
}

async function transferStatus(invoke: Invoke, args: Record<string, unknown>) {
  const list = await invoke<TransferList & { store?: Record<string, number> }>("status", args);
  return { ...statusOf(list, args), store: list.store };
}

/** 播放音乐：服务端给出已校验的歌曲路径，这里按所在目录读取完整的文件记录（封面、歌名需要），交给音乐播放器。 */
async function musicPlay(args: Record<string, unknown>, check: () => void) {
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
      check();
      const page: api.ListPage = await api.listFiles(folder, cursor, false, 500, "audio");
      for (const file of page.objects) if (keys.has(file.key) && !found.has(file.key)) { found.set(file.key, file); left--; }
      cursor = page.next_cursor;
    } while (cursor && left > 0);
  }
  const playlist = wanted.flatMap(item => found.get(item.path) ?? []);
  if (!playlist.length) throw new Error("找不到这些歌曲，可能已被移动或删除");
  const start = wanted[typeof args.start === "number" ? args.start : 0]?.path;
  const file = playlist.find(item => item.key === start) ?? playlist[0];
  check();
  await musicWindow.open({ file, playlist, playlistLabel: typeof args.label === "string" ? args.label : undefined });
  // 等播放器回报这首歌再返回，紧接着的 music_control 才能读到播放状态（最多 4 秒）。
  for (let waited = 0; waited < 4000; waited += 200) {
    if ((await musicWindow.state())?.playback?.file.key === file.key) break;
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return { ok: playlist.length, skipped: wanted.length - playlist.length };
}

/** 控制音乐播放器：暂停与继续按当前状态切换，操作后稍等播放器回报新状态再返回。 */
async function musicControl(args: Record<string, unknown>, check: () => void) {
  if (!musicWindow) throw new Error("这台电脑不能使用音乐播放器");
  const playback = (await musicWindow.state())?.playback;
  check();
  if (!playback) return { track: null };
  const action = String(args.action);
  if ((action === "pause" && playback.playing) || (action === "resume" && !playback.playing)) musicWindow.control({ action: "toggle" });
  else if (action === "next" || action === "previous") musicWindow.control({ action });
  else if (action === "mode" && typeof args.mode === "string") musicWindow.control({ action: "mode", mode: args.mode as PlaybackMode });
  if (action !== "status") await new Promise(resolve => window.setTimeout(resolve, 500));
  const now = (await musicWindow.state())?.playback ?? playback;
  check();
  return { playing: now.playing, mode: now.mode ?? null, position: now.currentTime, duration: now.duration,
    track: { path: now.file.key, title: now.file.media?.title || baseName(now.file.key), artist: now.file.media?.artist ?? null } };
}

/** 助手的本机下载（§7.8、§7.9）：解析在主进程完成，回给服务器的只有候选的名称、大小、清晰度与票据。 */
async function fetchParse(invoke: Invoke, args: Record<string, unknown>) {
  const text = typeof args.text === "string" ? args.text : "";
  const type = (["auto", "http", "hls", "x", "youtube"] as const).find(value => value === args.type) ?? "auto";
  const result = await invoke<{ candidates: FetchCandidate[]; server?: string }>("parse", { text, type });
  if (result.server) return { server: result.server };
  return { candidates: result.candidates.map(item => ({ ticket: item.ticket, name: item.name, size: item.size, variant: item.variant, group: item.group,
    kind: item.kind, platform: (item as { platform?: string }).platform, source_host: item.source_host, warnings: item.warnings })) };
}

async function fetchAdd(invoke: Invoke, args: Record<string, unknown>, signal?: AbortSignal) {
  type Entry = Extract<BrowserEvent, { action: "local_fetch" }>["items"][number];
  const list = (Array.isArray(args.items) ? args.items : []) as Entry[];
  if (!list.length || typeof args.target !== "string") throw new Error("下载参数不完整");
  const target = args.target;
  const privateTarget = api.isPrivatePath(target);
  const access = privateTarget ? api.getPrivateAccess() : null;
  if (privateTarget && !access) throw new Error("私密空间已锁定，请先解锁");
  const groups = new Map<string, Entry[]>();
  for (const item of list) {
    if (!item.ticket || !item.name || (item.folder !== undefined && (!item.folder || /[/\\\0]/.test(item.folder)
        || [".", "..", ".tgdrive"].includes(item.folder)))) throw new Error("下载条目或相册名不正确");
    const folder = item.folder ? target + item.folder + "/" : target;
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder)!.push(item);
  }
  const ids: string[] = [];
  try {
    for (const [folder, entries] of groups) {
      for (let offset = 0; offset < entries.length; offset += 32) {
        signal?.throwIfAborted();
        if (privateTarget && api.getPrivateAccess() !== access) throw new Error("私密空间授权已变化");
        const items = entries.slice(offset, offset + 32).map(({ ticket, name }) => ({ ticket, name }));
        const result = await invoke<{ ids: string[] }>("add", { items, target: folder, access });
        ids.push(...result.ids);
        if (result.ids.length !== items.length) throw new Error("部分任务未确认");
      }
    }
  } catch {
    // 一批可能已写入但回执丢失，不能整批重提或切到服务器重下。
    return { ok: ids.length, skipped: 0, note: `已确认入队 ${ids.length} 项，其余请在下载任务页核对，勿重复提交。` };
  }
  return { ok: ids.length, skipped: 0, ...(args.track && ids.length <= 2000 ? { ids } : {}),
    note: "已加入这台电脑的下载任务，完成后上传并尝试生成封面" };
}

async function fetchStatus(invoke: Invoke, args: Record<string, unknown>) {
  const privateArea = args.private === true;
  const access = privateArea ? api.getPrivateAccess() : null;
  if (privateArea && !access) throw new Error("私密空间已锁定，请先解锁");
  const root = typeof args.root === "string" ? args.root : "";
  const limit = typeof args.limit === "number" ? Math.min(40, args.limit) : 40;
  const fetches = await invoke<FetchTask[]>("fetches", { root, private: privateArea });
  if (privateArea && api.getPrivateAccess() !== access) throw new Error("私密空间授权已更新，请重试");
  if (Array.isArray(args.ids) || args.summary_only) {
    const ids = Array.isArray(args.ids) ? new Set(args.ids) : null;
    const counts: Record<string, number> = {};
    for (const task of fetches) {
      if (task.private !== privateArea || !task.destination.startsWith(root) || (ids && !ids.has(task.id))) continue;
      counts[task.status] = (counts[task.status] || 0) + 1;
    }
    return { counts };
  }
  const tasks = fetches.filter(task => task.private === privateArea && task.destination.startsWith(root)
    && (args.status === "all" || task.status === args.status || args.status === "active" && task.status !== "done" && task.status !== "failed"));
  return { tasks: tasks.slice(0, limit).map(({ name, destination, status, phase, percent, waitingAccess }) => ({
    name, destination, status, phase, percent, waiting_access: waitingAccess,
  })) };
}

/** 允许助手查看的本机文件夹（§7.12）：主进程只返回编号、名称与文件夹内的相对路径。 */
async function folderUpload(invoke: Invoke, args: Record<string, unknown>) {
  if (!assistantUploads) throw new Error("请先更新桌面版，再让助手上传本机文件");
  const list = (Array.isArray(args.items) ? args.items : []) as { from: string; path: string; size?: number; modified?: number }[];
  const { ok } = await invoke<{ ok: number }>("folder_upload", { id: args.folder, target: args.target, conflict: args.conflict,
    items: list.map(({ from, path, size, modified }) => ({ from, path, size, modified })) });
  return { ok, skipped: 0, note: "已加入上传队列，在「传输」页可以查看进度" };
}

/** 文件夹同步：只交出名称与云端位置，不带本机完整路径；处理冲突与确认删除只在「同步」页进行。 */
async function syncTool(name: string, args: Record<string, unknown>) {
  if (!folderSync) throw new Error("这台电脑不能使用文件夹同步");
  if (name === "sync_list") {
    const pairs = await folderSync.list();
    return { pairs: pairs?.map(({ local, rules, ...pair }) => ({ ...pair, name: local.replace(/\\/g, "/").replace(/\/$/, "").split("/").pop() || local })) ?? null };
  }
  if (name === "sync_detail") {
    const { issues, conflicts, held, activity } = await folderSync.detail(String(args.id));
    const side = (value: typeof held.local) => value && { count: value.count, paths: value.paths.slice(0, 10) };
    return { issues: issues.slice(0, 50), conflicts: conflicts.slice(0, 30), held: { local: side(held.local), remote: side(held.remote) }, activity: activity.slice(0, 20) };
  }
  const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
  for (const id of ids) await (args.action === "now" ? folderSync.now(id) : folderSync.pause(id, args.action === "pause"));
  return { ok: ids.length };
}

/** 桌面界面的助手客户端。section、navigate 与 upload 通过 ref 读取最新值，客户端对象本身保持不变。 */
export function useDesktopAssistant(session: api.Session, section: string, navigate: Navigate, upload: Upload, indexAccess: boolean | undefined = undefined, knowledge: Base[] = [], only=false, focus?:Focus[], syncOn=false): AssistantClient {
  const current = useRef({ section, navigate, upload, indexAccess });
  current.current = { section, navigate, upload, indexAccess };
  const { csrf_token: csrf, bucket_id: bucket } = session;
  const outcomes=useMemo(()=>new Set<string>(),[csrf,bucket]);
  const runs = useMemo(() => new KnowledgeRuns(), [csrf, bucket]);
  useLayoutEffect(() => { runs.update(knowledge); }, [runs, knowledge]);
  useLayoutEffect(() => () => runs.update([]), [runs]);
  const check = () => {
    if (!csrf || csrf !== api.getCsrf()) throw new Error("账号已切换，请重新发起操作");
  };
  const invoke: Invoke = async <T,>(op: string, args: Record<string, unknown>) => {
    check();
    if (!assistantLocal || !bucket) throw new Error("请更新桌面版后再使用助手的本机操作");
    const result = await assistantLocal({ csrf, bucket, op, args });
    check();
    return result as T;
  };
  const useBases = !!smartIndex && knowledge.length > 0;
  return useMemo<AssistantClient>(() => ({
    environment: { client: "desktop", capabilities: [...CAPABILITIES, ...(syncOn && folderSync ? ["folder_sync"] : []), ...(!smartIndex || indexAccess === undefined ? [] : indexAccess ? ["local_search"] : ["local_search_off"]), ...(useBases ? ["knowledge"] : [])], knowledge_only:useBases && only },
    background: BACKGROUND,
    captureRun: () => runs.capture(focus),
    knowledgeOutcome(run,seq,verified) {
      const key=run+"/"+seq;
      if (!smartIndex || !bucket || csrf!==api.getCsrf() || outcomes.has(key)) return;
      outcomes.add(key);
      if (outcomes.size>128) outcomes.delete(outcomes.values().next().value!);
      void smartIndex({csrf,bucket,op:"knowledgeOutcome",value:verified}).catch(()=>undefined);
    },
    pathActions(path) {
      if (!assistantLocal || !path.startsWith("/")) return [];
      return [{ label: "用本机应用打开", icon: "external" as const, onSelect: () => void (async () => {
        const file = await api.fileInfo(path.slice(1));
        await invoke("open", { path: file.key, etag: file.etag, size: file.size, content_type: file.content_type });
        toast.info(`正在打开「${baseName(file.key)}」，在本机修改并保存后可以上传为新版本`);
      })().catch(reason => toast.error(api.errorMessage(reason, "无法用本机应用打开"))) }];
    },
    execute(name, args, signal, runId) {
      check();
      signal?.throwIfAborted();
      const { section: now, navigate: go } = current.current;
      switch (name) {
        case "local_search": case "local_similar":
          if (!current.current.indexAccess || !indexAccess || !smartIndex || !bucket || now==="private") throw new Error("本次未允许检索本机内容");
          return smartIndex({csrf,bucket,op:"assistant",value:{...args,name}}).then(result=>{
            check(); signal?.throwIfAborted();
            if (!current.current.indexAccess || current.current.section==="private") throw new Error("索引授权已撤销");
            return result as Record<string,unknown>;
          });
        case "knowledge_search": case "knowledge_read": case "knowledge_files": {
          const grant = runs.forRun(runId);
          if (!smartIndex || !bucket || now === "private") throw new Error("用户没有选用知识库，或正在私密空间");
          return smartIndex({ csrf, bucket, op: "assistant", value: { ...args, name, ids: grant.ids, scopes: grant.scopes, focus:grant.focus } }).then(result => {
            check(); signal?.throwIfAborted(); grant.check();
            if (current.current.section === "private") throw new Error("用户已进入私密空间");
            return result as Record<string, unknown>;
          });
        }
        case "ui_get_view":
          // 桌面独有的页面：网页实现只认识文件页，这里报告页面名称（服务端按名称显示）。
          if (now === "storage") return Promise.resolve({ view: "storage" });
          if (now === "uploads") return Promise.resolve({ view: "transfers" });
          if (now === "sync") return Promise.resolve({ view: "sync" });
          return undefined;
        case "ui_navigate":
          if (args.view === "sync") { if (!syncOn) throw new Error("还没有开启文件夹同步，可在「设置 → 文件夹同步」里开启"); go("sync"); return Promise.resolve({ ok: true }); }
          if (args.view === "storage" || args.view === "transfers") { go(args.view === "storage" ? "storage" : "uploads"); return Promise.resolve({ ok: true }); }
          return undefined;
        case "ui_cache_status": return cacheStatus(invoke, args);
        case "ui_cache_files": case "ui_clear_cache": return keepOrRemove(invoke, name, args);
        case "ui_download": return download(invoke, args);
        case "ui_copy": {
          const text = typeof args.text === "string" ? args.text : "";
          return writeClipboard(text).then(() => ({ ok: 1, note: "已复制到剪贴板" }));
        }
        case "transfer_status": return transferStatus(invoke, args);
        case "transfer_control": return invoke("control", args);
        case "local_reveal": return invoke("reveal", args);
        case "music_play": return musicPlay(args, () => { check(); signal?.throwIfAborted(); });
        case "music_control": return musicControl(args, () => { check(); signal?.throwIfAborted(); });
        case "local_folders": return invoke("folders", {}).then(folders => ({ folders }));
        case "local_folder_scan": return invoke("folder_scan", args);
        case "local_folder_check": return invoke("folder_check", args).then(files => ({ files }));
        case "local_folder_upload": return folderUpload(invoke, args);
        case "sync_list": case "sync_detail": case "sync_control": return syncTool(name, args);
        case "local_fetch_parse": return fetchParse(invoke, args);
        case "local_fetch_add": return fetchAdd(invoke, args, signal);
        case "local_fetch_status": return fetchStatus(invoke, args);
        default: return undefined;
      }
    },
    card(event: BrowserEvent, reply): ReactNode | undefined {
      const go = (prefix?: string) => current.current.navigate("uploads", prefix);
      if (event.action === "download" && transfers && !event.private) return <DownloadCard invoke={invoke} event={event} onOpen={() => go()} />;
      if (event.action === "cache" || event.action === "uncache") return <LocalCard invoke={invoke} event={event} onOpen={() => current.current.navigate("storage")} />;
      if (event.action === "local_open" && transfers) return <OpenCard invoke={invoke} event={event} onOpen={() => go("opened")} />;
      if (event.action === "copy") return <CopyCard event={event} />;
      if (event.action === "local_fetch" && localFetch) return <FetchCard invoke={invoke} event={event} onOpen={() => current.current.navigate("downloads")} />;
      if (event.action === "upload") return <UploadCard event={event} onUpload={(files, target) => { check(); current.current.upload(files, target); }} onOpen={() => go()} />;
      if (event.action === "folder_request" && assistantFolders) return <FolderRequestCard invoke={invoke} event={event} reply={reply} />;
      if (event.action === "folder_upload" && assistantFolders) return <FolderUploadCard invoke={invoke} event={event} onOpen={() => go()} />;
      return undefined;
    },
  }), [csrf, bucket, indexAccess, useBases, runs, only, focus, syncOn]);
}

/* ---------- 卡片：点击即确认，执行后显示结果 ---------- */

type Phase = "idle" | "busy" | "done" | "error";
/** 用户在系统窗口里点了取消：回到原样，不当成失败。 */
const CANCELLED = Symbol("cancelled");

function usePhase() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const run = async (task: () => Promise<unknown>) => {
    if (phase === "busy") return;
    setPhase("busy"); setError("");
    try { const kept = await task(); if (alive.current) setPhase(kept === CANCELLED ? "idle" : "done"); }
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

function DownloadCard({ invoke, event, onOpen }: { invoke: Invoke; event: Extract<BrowserEvent, { action: "download" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const single = event.items.length === 1 ? event.items[0] : null;
  const title = single ? `下载${single.folder ? "文件夹" : ""} ${baseName(single.path)}` : `下载 ${event.items.length} 项`;
  return <Card icon="download" title={title} subtitle={`${formatBytes(event.size)} · 保存到下载位置${event.subfolder ? `的「${event.subfolder}」` : ""}`} list={event.items} error={error}
    foot={<><span>{phase === "done" ? "已加入传输队列" : "文件夹保持目录结构"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>查看传输</Button>
        : <Button size="sm" variant="primary" icon="download" loading={phase === "busy"} onClick={() => void run(() => download(invoke, event as unknown as Record<string, unknown>))}>下载</Button>}</>} />;
}

function LocalCard({ invoke, event, onOpen }: { invoke: Invoke; event: Extract<BrowserEvent, { action: "cache" | "uncache" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const keep = event.action === "cache";
  const total = event.items.length;
  return <Card icon={keep ? "hardDrive" : "cloud"} title={keep ? `始终保留 ${total} 个文件在本机` : `删除 ${total} 个文件的本机副本`}
    subtitle={`${formatBytes(event.size)} · 只影响这台电脑`} list={event.items} error={error}
    foot={<><span>{phase === "done" ? keep ? "正在后台保存到本机" : "已改回仅云端" : keep ? "不会被自动移除，云端更新后自动同步" : "云端文件不受影响"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>本机存储</Button>
        : <Button size="sm" variant={keep ? "primary" : "danger"} icon={keep ? "hardDrive" : "trash"} loading={phase === "busy"}
          onClick={() => void run(() => keepOrRemove(invoke, keep ? "ui_cache_files" : "ui_clear_cache", event as unknown as Record<string, unknown>))}>{keep ? "始终保留" : "删除本机副本"}</Button>}</>} />;
}

function OpenCard({ invoke, event, onOpen }: { invoke: Invoke; event: Extract<BrowserEvent, { action: "local_open" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const open = () => run(async () => {
    await invoke("open", { path: event.path, etag: event.etag, size: event.size, content_type: event.content_type });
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

function FolderRequestCard({ invoke, event, reply }: { invoke: Invoke; event: Extract<BrowserEvent, { action: "folder_request" }>; reply: (text: string) => void }) {
  const { phase, error, run } = usePhase();
  const [name, setName] = useState("");
  const choose = () => run(async () => {
    const picked = await invoke<{ id: string; name: string } | null>("folder_choose", {});
    if (!picked) return CANCELLED;
    setName(picked.name);
    reply(`已允许查看本机文件夹「${picked.name}」，请继续。`);
  });
  return <Card icon="folder" title={event.reason || "选择助手可以查看的本机文件夹"} error={error}
    subtitle="助手会看到文件名、大小和修改时间，看不到内容，也不能改动或删除"
    foot={<><span>{phase === "done" ? `已允许查看「${name}」` : "可以随时在「设置 → 文件助手」里移除"}</span>
      {phase !== "done" && <Button size="sm" variant="primary" icon="folder" loading={phase === "busy"} onClick={() => void choose()}>选择文件夹</Button>}</>} />;
}

function FolderUploadCard({ invoke, event, onOpen }: { invoke: Invoke; event: Extract<BrowserEvent, { action: "folder_upload" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const [all, setAll] = useState(false);
  const total = event.items.length, shown = all ? event.items : event.items.slice(0, 5);
  return <Card icon="upload" title={total === 1 ? `上传 ${baseName(event.items[0].from)}` : `上传 ${total} 个文件`} error={error}
    subtitle={`${formatBytes(event.size)} · 从本机「${event.folder_name}」到 ${display(event.target)}`}
    foot={<><span>{phase === "done" ? "已加入上传队列" : assistantUploads ? "不会替换云端已有的文件，电脑上的原文件不变" : "更新桌面版后才能上传"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>查看传输</Button>
        : <Button size="sm" variant="primary" icon="upload" disabled={!assistantUploads} loading={phase === "busy"} onClick={() => void run(() => folderUpload(invoke, event as unknown as Record<string, unknown>))}>上传</Button>}</>}>
    <ul className="ai-list">{shown.map(item => {
      const to = item.path.slice(event.target.length);
      return <li key={item.path}><Icon name="file" size={13} /><span className="cell-truncate" title={`${item.from} → ${display(item.path)}`}>{item.from}{to !== item.from && to !== baseName(item.from) ? ` → ${to}` : ""}</span></li>;
    })}</ul>
    {event.partial && <p className="ai-card-note"><Icon name="alert" size={14} />没有看完整个文件夹，可能还有符合条件的文件没有列出来。</p>}
    {total > 5 && <button type="button" className="ai-link" onClick={() => setAll(value => !value)}>{all ? "收起" : `查看全部 ${total} 个`}</button>}
  </Card>;
}

function FetchCard({ invoke, event, onOpen }: { invoke: Invoke; event: Extract<BrowserEvent, { action: "local_fetch" }>; onOpen: () => void }) {
  const { phase, error, run } = usePhase();
  const [receipt, setReceipt] = useState("");
  const single = event.items.length === 1 ? event.items[0] : null;
  const target = api.isPrivatePath(event.target) ? `私密:/${event.target.slice(api.PRIVATE_PREFIX.length)}` : display(event.target);
  const details = [single?.variant, event.size ? formatBytes(event.size) : null, `保存到 ${target}`].filter(Boolean).join(" · ");
  return <Card icon="download" title={single ? `本机下载 ${single.name}` : `本机下载 ${event.items.length} 个文件`}
    subtitle={details} error={error}
    foot={<><span>{phase === "done" ? receipt : "在这台电脑上下载后上传，支持的格式会补封面"}</span>
      {phase === "done" ? <Button size="sm" icon="arrowRight" onClick={onOpen}>查看下载任务</Button>
        : <Button size="sm" variant="primary" icon="download" loading={phase === "busy"} onClick={() => void run(async () => {
          const result = await fetchAdd(invoke, event);
          setReceipt(result.ok === event.items.length ? `已加入 ${result.ok} 个下载任务` : result.note);
        })}>开始下载</Button>}</>}>
    {event.items.length > 1 && <ul className="ai-list">{event.items.slice(0, 5).map(item => <li key={item.ticket}><Icon name="file" size={13} />
      <span className="cell-truncate">{item.name}{item.variant ? ` · ${item.variant}` : ""}</span></li>)}
      {event.items.length > 5 && <li className="ai-list-more">等 {event.items.length} 项</li>}</ul>}
  </Card>;
}
