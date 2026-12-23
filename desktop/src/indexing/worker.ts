// 智能索引的工作线程：持有加密目录，负责全量核对、增量处理和检索（docs/smart-index-design.md §13.5）。
// 原件、模型和解析器都在主进程一侧，这里只经 RPC 取已授权的本机内容和推理结果。
import { parentPort, workerData } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { normalPath } from "../assistant-access.js";
import { Channel } from "../engine/channel.js";
import { Catalog, allowed, decode, policy, revision, splitText, plainCues, FRAME_SLOTS, VERSIONS,
  scanAnalyzers, kinds, type Analyzer, type Hit, type Outcome, type Part, type Policy, type Query, type Source } from "./catalog.js";
import { Round, cause, type Detail } from "./log.js";
import { folders, inside, read, saveBase, type Base, type Place } from "./knowledge.js";

type Progress = { seen:string; folder:number; cursor:string; scanned:number; processed:number; reused:number; trial:boolean; last:number; started?:number };
type Delta = { since:number; last:number };
type Ocr = { engine?:string; megapixels?:number; items?:{text:string;x:number;y:number;w:number;h:number;confidence?:number}[]; unsupported?:boolean; error?:string };
/**
 * 全量核对的间隔。应用内的移动、删除由 changed 立即核对，其他设备上的改动和字幕登记靠它发现。
 * 已完成的文件只核对清单，每 200 个一次请求，所以文件少时可以核对得勤一些：5000 个以内半小时，6 万个以上 6 小时。
 */
const fullInterval = () => Math.min(6 * 3600_000, Math.max(1800_000, progress.scanned / 10_000 * 3600_000));
const initial = (trial=false):Progress => ({ seen:randomUUID(), folder:0, cursor:"", scanned:0, processed:0, reused:0, trial, last:0 });
const db = new Catalog(workerData.file,workerData.key);
let settings = db.get<Policy>("policy"), progress = db.get<Progress>("progress") ?? initial();
/** 每次停止时加一。估算与预览只在停止或被新的一次取代时放弃，不受后台例行更新影响。 */
let resets = 0, estimates = 0, previews = 0;
/** 等待重新核对的文件与文件夹；all 表示说不清范围。保存在库里，退出后下次继续。 */
const dirty = new Set<string>(db.get<string[]>("dirty") ?? []);
let dirtyAll = db.get<boolean>("dirty-all") === true;
/** 因暂停条件或出错停下：这时不自动接着跑，等条件解除或下次定期检查。 */
let halted = false;
let generation = 0, busy = false, again = false, message = "", reason = "", mode: "" | "full" | "delta" | "meaning" = "";
let job: AbortController | undefined;
let bases = db.bases();
// 每个调用方（界面、设置窗口、助手）各有自己的检索序号，互不取消；快照按编号保存最近几份。
const searches = new Map<string, number>();
const snapshots = new Map<string, { channel:string; shown:Map<string,Hit>; at:number; rows:Hit[]; total:number; covered:number }>();
const current = (epoch:number) => generation === epoch && !job?.signal.aborted;
const rpc = new Channel(parentPort!, async (op,args) => {
  if (op === "valid" || op === "validSource") {
    const f = (op === "valid" ? args[1] : args[0]) as Source;
    const ref = db.lookup(f.key);
    return !!settings && !!ref && allowed(settings,f) && revision(ref.file) === revision(f)
      && (op !== "valid" || db.valid(args[0] as Hit,f));
  }
  if (op === "coverSource") {
    // 界面只能用本次检索的临时编号取小图，不能传任意路径或借助手的候选读取。
    const snap = snapshots.get(args[0] as string);
    if (!settings || !snap || snap.channel !== "ui" || Date.now()-snap.at > 900_000) return null;
    if (args[2] && !settings.offline) return null;
    const hit = snap.shown.get(args[1] as string);
    if (!hit || !["image","video","pdf"].includes(hit.kind)) return null;
    const entry = db.lookup(hit.key);
    return entry && entry.revision === hit.revision && allowed(settings,entry.file) ? entry.file : null;
  }
  if (op === "places") {
    const { hit, q } = args[0] as { hit?: Hit; q?: unknown }, entry = typeof hit?.key === "string" ? db.lookup(hit.key) : undefined;
    if (!settings || typeof q !== "string" || q.length > 256 || !entry || entry.revision !== hit!.revision || !allowed(settings,entry.file)) throw new Error("结果已变化，请重新查询");
    return db.places(settings,entry,q);
  }
  if (op === "redo") {
    const key = args[0];
    if (!settings || !normalPath(key) || !db.lookup(key as string)) throw new Error("这个文件还没有分析");
    const n = db.redo(key as string);
    if (!n) return { again:0 };
    mark([key as string]);
    const paused = db.get("paused") === true;
    if (busy) again = true; else if (!paused) run(nextMode());
    return { again:n, paused };
  }
  if (op === "tag") return db.tag(args[0] as Hit,args[1]);
  if (op === "saveSearch") return db.saveSearch(args[0]);
  if (op === "deleteSearch") return db.deleteSearch(args[0]);
  if (op === "status") return { policy:settings, ...db.stats(), progress, busy, mode, delta:db.get<Delta>("delta"),
    message:message || (db.get("paused") ? "已暂停" : ""), reason };
  if (op === "search") return search(args[0] as Query & {snapshot?:string; semantic?:boolean}, String(args[1] ?? "ui"));
  if (op === "cancelSearch") { const channel = String(args[0] ?? "ui"); searches.set(channel,(searches.get(channel) ?? 0)+1); return; }
  if (op === "preview") return preview(policy(args[0] as Policy));
  if (op === "capture") {
    if (!settings) throw new Error("请先开启智能索引");
    const [file, second, vec] = args as [Source, number, Float32Array];
    return db.addFrame(settings, file, progress.seen, second, vec);
  }
  if (op === "coverage") {
    if (!settings) throw new Error("请先开启智能索引");
    const root = String(args[0] ?? "");
    if (!normalPath(root) || root && !root.endsWith("/")) throw new Error("目录无效");
    return db.count(settings, root);
  }
  if (op === "indexInfo") return indexInfo(args[0]);
  if (op === "indexInclude") return include(args[0]);
  if (op === "knowledge") return knowledge();
  if (op === "knowledgeSave") return knowledgeSave(args[0]);
  if (op === "knowledgeDelete") {
    const list = db.bases().filter(b => b.id !== args[0]);
    db.setBases(list); bases = list;
    return;
  }
  if (op === "knowledgeEstimate") return estimate(args[0]);
  if (op === "knowledgeSearch") return passages(args[0], String(args[1] ?? "ui"));
  if (op === "related") return related(args[0]);
  if (op === "contentSearch") return passages(args[0], "content");
  if (op === "knowledgeFiles") return baseFiles(args[0]);
  if (op === "knowledgeRead") return readFile(args[0]);
  if (op === "retryFailed") {
    const n = db.retryFailed();
    // 失败项不在增量处理的范围里，重新走一遍全量核对（已完成的项只确认路径，不重新分析）。
    if (n && progress.last) progress = initial();
    if (n) run("full");
    return n;
  }
  if (op === "clear") {
    stop(); dirty.clear(); taken = []; dirtyAll = false; db.clear(); bases = db.bases(); settings = undefined; progress = initial(); message = ""; snapshots.clear(); return;
  }
  if (op === "pause") { stop(); message = "已暂停"; db.set("paused",true); return; }
  if (op === "start") {
    const next = policy(args[0] as Policy);
    stop();
    if (JSON.stringify(settings) !== JSON.stringify(next)) {
      // 不清空索引：范围外的文件与关闭的分析立即撤下，其余结果继续复用。
      db.prune(next); snapshots.clear();
      settings = next; db.set("policy",next);
    }
    progress = initial(args[1] === true);
    db.set("progress",progress);
    db.set("paused",false);
    return run("full");
  }
  if (op === "resume") { db.set("paused",false); return run(nextMode()); }
  if (op === "refresh") {
    if (db.get("paused") || progress.trial && progress.last) return;
    await syncEngines();
    if (busy) { again ||= upgraded(); return; }
    if (later.size) { const keys = [...later]; later.clear(); mark(keys); }
    // 未完成的全量核对继续做；超过间隔或分析器升级后再做一次全量，其余时间只做增量。
    return run(!progress.last || Date.now() - progress.last >= fullInterval() || dirtyAll || upgraded() ? "full" : "delta");
  }
  if (op === "local") {
    // 试跑完成后要由用户决定是否扫描整个范围。
    if (db.get("paused") || !settings || progress.trial && progress.last) return;
    if (busy) { again = true; return; }
    return run(nextMode());
  }
  if (op === "changed") {
    if (!settings) return;
    // 歌词、字幕文件变化时，同名的歌曲和影片也要核对。
    const { paths, all, edited } = args[0] as { paths: string[]; all?: boolean; edited?: string[] };
    for (const key of edited ?? []) if (written.size < 500) written.add(key);
    const known = paths.filter(k => normalPath(k));
    mark([...known, ...known.flatMap(companions)], all);
    if (db.get("paused") || progress.trial) return;
    if (busy) { again = true; return; }
    // 说不清范围时要核对全部目录：文件很多时不为每次操作都做一遍，留给下一次定期检查。
    return run(!progress.last || dirtyAll && Date.now() - progress.last >= fullInterval() / 15 ? "full" : "delta");
  }
  throw new Error("索引操作无效");
});

const log = (level:"info"|"warn", event:string, detail?:Detail) => rpc.notify("log",level,event,detail);
/** 当前这一轮的统计，结束时写进诊断日志。 */
let round: Round | undefined;
/** 服务器还没读完标签的音视频：下次定期检查时再核对一次。 */
const later = new Set<string>();
const MEDIA = ["mp3","flac","m4a","aac","ogg","opus","wav","ape","wma","mp4","mkv","mov","webm","m4v","avi","ts"];
/** 歌词、字幕文件变化时要重新核对的同名媒体。「歌.lrc」对应「歌.mp3」，「电影.zh.srt」对应「电影.mkv」。 */
function companions(key:string) {
  const match = settings?.assets && /^(.+?)\.(?:lrc|srt|vtt|ass|ssa)$/i.exec(key);
  if (!match) return [];
  const stems = [match[1], match[1].replace(/\.[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/,"")];
  return [...new Set(stems)].flatMap(stem => MEDIA.map(ext => stem+"."+ext));
}

function mark(paths:Iterable<string>, all = false) {
  for (const key of paths) dirty.add(key);
  // 一次改动太多时逐个核对不划算。
  if (dirty.size > 5000) { dirty.clear(); all = true; }
  if (all) dirtyAll = true;
  saveDirty();
}
function saveDirty() { db.set("dirty",[...new Set([...dirty,...taken])]); db.set("dirty-all",dirtyAll); }
/** 检索时发现结果已经过期（其他设备改过、删过）：把这些文件交给下一次更新，不等定期核对。 */
function stale(keys:string[]) {
  const fresh = keys.filter(k => !dirty.has(k));
  if (!fresh.length || db.get("paused") || progress.trial || !progress.last) return;
  mark(fresh);
  if (busy) again = true; else setTimeout(() => { if (!busy && !db.get("paused")) run("delta"); },1000);
}

/** 已安装的识别模型（文字、语音）。装上以后，系统识别过的文件要按新模型补做。 */
let engines: Partial<Record<Analyzer,string>> = {};
async function syncEngines() { engines = await rpc.call<typeof engines>("engines"); }
/** 能不能识别。没装文字识别模型时，macOS 还能用系统自带的。 */
const able = (a:"ocr"|"speech") => !!engines[a] || a === "ocr" && process.platform === "darwin";
/** 应用更新带来新的分析器版本，或装上了新的识别模型：已完成的项要在全量核对里补做。 */
function upgraded() {
  const known = db.get<typeof engines>("engines") ?? {};
  return db.get<string>("versions") !== JSON.stringify(VERSIONS) || (Object.keys(engines) as Analyzer[]).some(a => known[a] !== engines[a]);
}
/** 接着上一轮该做哪一种。 */
const nextMode = () => progress.last && !progress.trial && !upgraded() ? "delta" : "full";

function run(kind: "full" | "delta") {
  if (busy || !settings) return;
  if (kind === "full" && (progress.last || progress.trial && progress.processed >= 100)) progress = initial();
  db.set("progress",progress);
  const epoch = ++generation, p = settings;
  busy = true; halted = false; message = ""; reason = ""; mode = kind; again = false; job = new AbortController();
  const { signal } = job;
  const tally = round = new Round(kind,log);
  if (kind === "full") log("info","开始全量核对",{ trial:progress.trial, resumed:!!progress.started, roots:p.roots.length });
  let failure: unknown;
  const task = syncEngines().then(() => {
    if (!current(epoch)) return;
    db.engines = engines;
    return kind === "full" ? scan(p, epoch, signal) : delta(p, epoch, signal);
  });
  void task.then(done => done ? meaning(p, epoch) : undefined).catch(error => {
    if (generation !== epoch) return;
    halted = true; failure = error;
    if (error?.message === "额度不足") {
      db.set("paused",true); message = "空间不足，已暂停";
    // 用户能处理的原因直接显示，其余只说明中断。
    } else if (["请先更新服务器以支持智能索引","等待联网"].includes(error?.message)) message = error.message;
    else if (mode === "meaning") message = "含义分析中断，稍后重试";
    else message = kind === "full" ? "扫描中断，可继续上次进度" : "更新中断，稍后重试";
  }).finally(() => {
    if (generation !== epoch) return;
    busy = false; reason = ""; mode = ""; dropAhead(); db.set("progress",progress);
    tally.end(failure ? "中断" : halted ? "暂停" : "完成", failure ? cause(failure) : halted ? message : "", kind === "full" ? db.stats().counts : undefined);
    round = undefined;
    if (again && !halted && !(progress.trial && progress.last)) { again = false; setTimeout(() => { if (!busy) run(nextMode()); }, 1000); }
  });
}

function stop() {
  if (busy) round?.end("取消");
  round = undefined;
  generation++; resets++;
  for (const [k,v] of searches) searches.set(k,v+1);
  snapshots.clear();
  job?.abort(); busy = false; reason = ""; mode = ""; dropAhead();
}
async function page(root:string, cursor:string, paths?:string[], signal?:AbortSignal) {
  const value = await rpc.call<{files:Source[];cursor:string|null}>("manifest",[{root,cursor,paths}],signal);
  if (!Array.isArray(value.files) || value.files.length>200 || !value.files.every((f,i)=>f.key.startsWith(root) &&
      (paths ? paths.includes(f.key) : Buffer.compare(Buffer.from(f.key),Buffer.from(i ? value.files[i-1].key : cursor))>0)) ||
      value.cursor !== null && value.cursor !== value.files.at(-1)?.key ||
      value.cursor !== null && (typeof value.cursor !== "string" || !value.cursor.startsWith(root) ||
        Buffer.compare(Buffer.from(value.cursor),Buffer.from(cursor)) <= 0)) throw new Error("清单无效");
  return value;
}
async function changes(root:string, since:number, after:[number,string]|null, signal?:AbortSignal) {
  const value = await rpc.call<{files:Source[];next:[number,string]|null;now:number}>("manifest",[{root,since,after}],signal);
  if (!Array.isArray(value.files) || value.files.length>200 || !value.files.every(f=>f.key.startsWith(root)) ||
      typeof value.now !== "number" || value.next !== null && (!Array.isArray(value.next) || typeof value.next[1] !== "string" ||
        !value.next[1].startsWith(root) || typeof value.next[0] !== "number" || value.next[0] < since))
    throw new Error("清单无效");
  return value;
}

async function preview(p:Policy) {
  await syncEngines();
  const epoch = resets, id = ++previews;
  let available = 0, scanned = 0, extraBytes = 0, eligible = 0, model = 0, unsupported = 0;
  const ready = await rpc.call<boolean>("ready");
  for (const root of p.roots) {
    let cursor = "";
    do {
      const batch = await page(root,cursor);
      if (resets !== epoch || previews !== id) throw new Error("已取消");
      scanned += batch.files.length;
      const local: Source[] = [];
      for (const file of batch.files) {
        if (!allowed(p,file)) continue;
        eligible++;
        if (file.kind === "audio" || file.kind === "video") {
          if (p.assets) {
            let attempted = 0;
            for (const asset of file.assets) {
              attempted += asset.size;
              if (attempted<=4*1024**2 && asset.size<=2*1024**2) extraBytes += asset.size;
            }
          }
          available++;
        } else if (oversized(file)) unsupported++;
        else local.push(file);
      }
      const found = local.length ? await rpc.call<boolean[]>("probe",[local]) : [];
      local.forEach((file,i) => { if (!found[i]) return; if (file.kind==="image" && !ready && !(p.ocr && able("ocr"))) model++; else available++; });
      cursor = batch.cursor ?? "";
    } while (cursor);
  }
  return {available, scanned, eligible, extraBytes, model, unsupported};
}

/** 超过 32 MiB 的文档只读本机副本，由解析窗口按块读取，不经过主进程和索引线程。纯文本在索引线程里切分，上限不变。 */
const STREAMED = new Set<Source["kind"]>(["pdf","document","spreadsheet","presentation","epub","snapshot","archive"]);
const streamed = (f:Source) => STREAMED.has(f.kind) && f.size > DOWNLOAD_LIMIT;
function oversized(f:Source) {
  return f.size > (f.kind === "text" ? 8*1024**2 : STREAMED.has(f.kind) ? LOCAL_LIMIT : DOWNLOAD_LIMIT) && !(f.kind === "image" && f.grid);
}
const magic = (b:Uint8Array, text:string, at=0) => Buffer.from(b.buffer,b.byteOffset,b.byteLength).subarray(at,at+text.length).toString("latin1") === text;
/** 解析器支持的格式；其他格式（旧版 Office、RAR 等）标记为不支持，不再重试。 */
function parsable(kind:Source["kind"], b:Uint8Array) {
  if (kind === "pdf") return magic(b,"%PDF");
  if (kind === "archive") return magic(b,"PK") || magic(b,"ustar",257);
  return magic(b,"PK\x03\x04");
}
const ocrParts = (result:Ocr, page?:number): Part[] => (result.items ?? []).flatMap(item =>
  splitText(item.text).map(part=>({...part,line:undefined,page,rect:{x:item.x,y:item.y,w:item.w,h:item.h,confidence:item.confidence}})));

/** 主进程保管的原件：这里只有句柄、大小和文件头（纯文本例外，整份转交过来切分）。 */
type Held = { handle:string; size:number; head:Uint8Array };
type Input = Uint8Array | Held;
const ref = (input:Input) => input instanceof Uint8Array ? input : { handle:input.handle };
const head = (input:Input) => input instanceof Uint8Array ? input : input.head;

/** 识别不了的图片：Windows 没有自带的文字识别，要先装模型。 */
const unreadable = (engine?:string): Outcome => ({ state: engine || process.platform === "darwin" ? "unsupported" : "model", engine });

/**
 * 提前读取的云端文件。知识库的文件多半只在云端，等一个分析完再下载下一个，时间几乎都花在等网络上。
 * 最多提前两个、每个不超过 8 MiB；主进程里的原件 120 秒不用就会清掉，所以放了一分钟以上的不再使用。
 */
const ahead = new Map<string,{at:number;value:Promise<Input | null>}>();
const aheadKey = (f:Source) => f.key + "\n" + revision(f);
const discard = (value:Promise<Input | null>) => void value.then(v => { if (v && !(v instanceof Uint8Array)) rpc.notify("release",[v.handle]); },() => undefined);
function dropAhead(before = Infinity) {
  for (const [key,item] of ahead) if (item.at < before) { ahead.delete(key); discard(item.value); }
}
function takeAhead(f:Source) {
  dropAhead(Date.now() - 60_000);
  const key = aheadKey(f), item = ahead.get(key);
  ahead.delete(key);
  return item?.value;
}
function readAhead(p:Policy, files:Source[], model:boolean, signal:AbortSignal) {
  dropAhead(Date.now() - 60_000);
  for (const f of files) {
    if (ahead.size >= 2) return;
    if (f.kind === "audio" || f.kind === "video" || f.size > 8*1024**2 || ahead.has(aheadKey(f)) || !allowed(p,f) || !fetches(p,f,model) || !db.plan(p,f,model).length) continue;
    const value = rpc.call<Input | null>("input",[f,false,true,true],signal);
    value.catch(() => undefined);
    ahead.set(aheadKey(f),{ at:Date.now(), value });
  }
}

/** 逐项分析。每个分析器独立成败，原件只读取一次，分析完立即在主进程释放。 */
async function analyze(f:Source, p:Policy, needed:Analyzer[], model:boolean, signal:AbortSignal) {
  const out: Partial<Record<Analyzer, Outcome>> = {};
  const inputs = new Map<string, Promise<Input | null>>(), download = fetches(p, f, model);
  let trouble = "";
  let measured: { seconds?:number; megapixels?:number } = {};
  const input = (original:boolean) => {
    const key = String(original);
    // 画面特征先用本机的小图，没有时与文字识别共用同一份原件，云端文件只下载一次。
    if (!inputs.has(key)) inputs.set(key, original ? takeAhead(f) ?? rpc.call<Input | null>("input",[f,false,true,download],signal)
      : rpc.call<Input | null>("input",[f,false,false,false],signal).then(small => small ?? (download ? input(true) : null)));
    return inputs.get(key)!;
  };
  try {
    for (const a of needed) {
      signal.throwIfAborted();
      const at = performance.now();
      try { out[a] = await analyzer(a); if (out[a]!.state === "failed") round?.failed(a,f,trouble || "没有结果"); }
      catch (error) {
        if (signal.aborted) throw error;
        const why = error instanceof Error ? error.message : "";
        round?.failed(a,f,cause(error));
        // 识别程序被关闭（安装、卸载模型或改设置）不是文件的问题，不计入失败次数。
        out[a] = { state: why === "文件超过本机分析上限" ? "large" : why === "请下载并校验模型" ? "model" : why === "已停止" ? "waiting" : "failed" };
      }
      // 只在等本机内容或模型的不算用时。
      if (!["waiting","model"].includes(out[a]!.state)) round?.took(a,performance.now()-at,f,measured);
      measured = {}; trouble = "";
    }
    return out;
  } finally {
    const handles: string[] = [];
    for (const pending of inputs.values()) {
      const value = await pending.catch(() => null);
      if (value && !(value instanceof Uint8Array)) handles.push(value.handle);
    }
    if (handles.length) rpc.notify("release", handles);
  }

  async function analyzer(a:Analyzer): Promise<Outcome> {
    if (a === "assets") {
      const parts:Part[] = [];
      let partial = false, missed = false, bytes = 0;
      for (const asset of f.assets) {
        if ((bytes += asset.size) > 4*1024**2) { partial = true; continue; }
        try {
          const cues = splitText(plainCues(decode(await rpc.call<Uint8Array>("asset",[f.key,asset],signal)).replaceAll("\0","\n")).replace(/<\/?[a-z][^>]*>/gi,""),asset.id);
          if (parts.length + cues.length > 50_000) { partial = true; break; }
          parts.push(...cues);
        } catch (error) { if (signal.aborted) throw new Error("已停止"); missed = true; trouble = cause(error); }
      }
      // 一份都没读到多半是网络问题，按失败退避重试；读到一部分时先用着。
      return missed && !parts.length ? { state:"failed" } : { state: partial || missed ? "partial" : "ready", parts };
    }
    if (a === "tracks") {
      const found = await rpc.call<{track:number;text:string}[] | {unsupported:true} | null>("tracks",[f],signal);
      if (!found) return { state:"waiting" };
      if (!Array.isArray(found)) return { state:"unsupported" };
      const parts:Part[] = [];
      for (const {track,text} of found) {
        const cues = splitText(text.replace(/<\/?[a-z][^>]*>/gi,""),"内置字幕 "+(track+1));
        if (parts.length + cues.length > 50_000) return { state:"partial", parts };
        parts.push(...cues);
      }
      return { state:"ready", parts };
    }
    if (a === "speech") {
      const result = await rpc.call<{items?:{text:string;second:number}[];partial?:boolean;unsupported?:boolean;engine?:string;seconds?:number} | null>("speech",[f,download,p.threads,p.battery],signal);
      if (!result) return { state:"waiting" };
      const { engine, items } = result;
      measured = { seconds:result.seconds };
      if (!items) return { state: engine ? "unsupported" : "model", engine };
      return { state: result.partial ? "partial" : "ready", engine, parts: items.map(({text,second}) => ({text,second})) };
    }
    if (a === "frames") {
      if (!model) return { state:"model" };
      const done = new Set(db.framesDone(f)), items: {slot:number;second:number;vec:Float32Array}[] = [];
      let slots = 0, failed = false;
      for (let round = 0; round < 8; round++) {
        const sampled = await rpc.call<{slots:number;frames:{slot:number;second:number;bytes:Uint8Array}[]}|{unsupported:true}|null>("sample",[f,[...done]],signal);
        if (!sampled) return items.length ? { state:"partial", frames:{slots,items} } : { state:"waiting" };
        if ("unsupported" in sampled) return items.length ? { state:"partial", frames:{slots,items} } : { state:"unsupported" };
        slots = sampled.slots;
        if (!sampled.frames.length) { failed = done.size < Math.min(slots, FRAME_SLOTS); break; }
        for (const frame of sampled.frames) {
          done.add(frame.slot);
          try { items.push({ slot:frame.slot, second:frame.second, vec:await rpc.call<Float32Array>("process",["image",frame.bytes,p.threads],signal) }); }
          catch { if (signal.aborted) throw new Error("已停止"); }
        }
        if (done.size >= Math.min(slots, FRAME_SLOTS) || await rpc.call<string>("pressure",[p.battery])) break;
      }
      return { state: items.length ? "partial" : failed || !slots ? "failed" : "ready", frames:{slots,items} };
    }
    if (a === "clip") {
      if (!model) return { state:"model" };
      const bytes = await input(false);
      if (!bytes) return { state:"waiting" };
      const vec = await rpc.call<Float32Array | {unsupported:true}>("process",["image",ref(bytes),p.threads],signal);
      return vec instanceof Float32Array ? { state:"ready", vec } : { state:"unsupported" };
    }
    if (a === "ocr" && f.kind === "image") {
      if (f.size > DOWNLOAD_LIMIT) return { state:"large" };
      const bytes = await input(true);
      if (!bytes) return { state:"waiting" };
      const result = await rpc.call<Ocr>("process",["ocr",ref(bytes),p.threads],signal);
      const { engine } = result;
      measured = { megapixels:result.megapixels };
      if (result.unsupported) return unreadable(engine);
      return Array.isArray(result.items) ? { state:"ready", parts:ocrParts(result), engine } : { state:"failed", engine };
    }
    if (a === "ocr") {
      // 扫描版 PDF：只对正文为空的页渲染并识别，每次最多 100 页。
      const blank = out.text?.blank ?? db.stored(f,"text")?.blank;
      if (!blank) return { state: out.text?.state === "unsupported" || out.text?.state === "large" ? out.text.state : "waiting" };
      if (!blank.length) return { state:"ready", parts:[] };
      const bytes = streamed(f) ? undefined : await input(true);
      if (bytes === null || bytes instanceof Uint8Array) return { state:"waiting" };
      // 渲染和识别都在主进程里完成，页面图片不经过这里。
      const pages = await rpc.call<(Ocr & {page:number})[] | {unsupported:true} | null>("ocrPages",[bytes?.handle ?? f,blank.slice(0,100),p.threads],signal);
      if (!pages) return { state:"waiting" };
      if (!Array.isArray(pages)) return unreadable((pages as Ocr).engine);
      const parts: Part[] = [];
      let partial = blank.length > 100 || pages.length < Math.min(100, blank.length);
      for (const page of pages) {
        if (!Array.isArray(page.items)) { partial = true; continue; }
        parts.push(...ocrParts(page, page.page));
      }
      return { state: partial ? "partial" : "ready", parts, engine:pages[0]?.engine };
    }
    // 正文
    if (oversized(f)) return { state:"large" };
    const large = streamed(f), bytes = large ? undefined : await input(true);
    if (bytes === null) return { state:"waiting" };
    if (f.kind === "text") {
      if (!(bytes instanceof Uint8Array)) return { state:"failed" };
      try { return { state:"ready", parts:splitText(decode(bytes)) }; }
      catch { return { state:"unsupported" }; }
    }
    if (bytes && !parsable(f.kind, head(bytes))) { round?.done(a,"unsupported "+f.kind+" 格式不支持或已加密"); return { state:"unsupported" }; }
    const doc = await rpc.call<{pages:string[];blank?:number[];partial:boolean} | {unsupported:true;reason?:string} | null>(...(bytes ? ["process",[f.kind,ref(bytes),p.threads]] : ["document",[f]]) as [string,unknown[]],signal);
    if (!doc) return { state:"waiting" };
    if ("unsupported" in doc) { round?.done(a,"unsupported "+f.kind+" "+(doc.reason ?? "无法解析")); return { state:"unsupported" }; }
    const parts: Part[] = [];
    let partial = doc.partial;
    for (const [i,text] of doc.pages.entries()) {
      // 幻灯片、工作表按页记位置；Word 没有固定页码，按段落序号；网页快照和归档目录没有可用的位置。
      const page = f.kind==="document" ? splitText(text).map(x=>i ? {...x,line:undefined} : x)
        : f.kind==="snapshot" || f.kind==="archive" ? splitText(text).map(x=>({...x,line:undefined}))
        : splitText(text,undefined,i+1).map(x=>f.kind==="epub"?{...x,page:undefined,chapter:i+1}:x);
      if (parts.length + page.length > 50_000) { partial = true; break; }
      parts.push(...page);
    }
    return { state: partial ? "partial" : "ready", parts, blank: doc.blank ?? [] };
  }
}

/** 一批文件：先分析，再统一核对清单版本并在同一事务里提交。核验与提交之间不跨异步边界。 */
async function processBatch(p:Policy, files:Source[], seen:string, epoch:number, signal:AbortSignal, counts:{skipped:number;reused:number;processed:number}) {
  const space = statfsSync(workerData.file);
  if (space.bavail * space.bsize < 2*1024**3 || db.bytes() >= p.cap*1024**2) throw new Error("额度不足");
  const model = await rpc.call<boolean>("ready");
  const changed: string[] = [];
  const pending: {file:Source; outcomes:Partial<Record<Analyzer,Outcome>>}[] = [];
  const kept: Source[] = [];
  const started = performance.now();
  let bytes = 0, lastPressure = -Infinity;
  for (const [i,file] of files.entries()) {
    if (!current(epoch)) return false;
    if (!allowed(p,file)) { counts.skipped++; if (round) round.skipped++; continue; }
    const needed = db.plan(p,file,model);
    if (!needed.length) { kept.push(file); continue; }
    // 一段录音可能要转写几分钟，先保存前面已经完成的。
    if (pending.length && needed.includes("speech")) break;
    if (performance.now()-lastPressure >= 500) {
      const pressure = await rpc.call<string>("pressure",[p.battery]);
      if (!current(epoch)) return false;
      lastPressure = performance.now();
      // 已经分析完的先保存，下一批再停下。
      if (pressure && pending.length) break;
      if (pressure) { message = pressure; halted = true; return false; }
    }
    const analyzing = analyze(file,p,needed,model,signal);
    readAhead(p,files.slice(i+1,i+9),model,signal);
    const outcomes = await analyzing;
    for (const o of Object.values(outcomes)) for (const part of o?.parts ?? []) bytes += part.text.length*2 + 128;
    pending.push({file,outcomes});
    // 转写和识别可能很慢，每隔几秒就保存一次，暂停、锁屏或退出时最多重做当前这个文件。
    if (bytes >= 4*1024**2 || performance.now()-started >= 5000) break;
  }
  if (!current(epoch)) return false;
  const handled = kept.length + pending.length;
  const verify = pending.length ? await page("","",pending.map(item=>item.file.key),signal) : undefined;
  if (!current(epoch)) return false;
  db.batch(()=>{
    for (const file of kept) db.record(p,file,seen);
    if (p.assets && !progress.trial) for (const file of files) if (file.parsing && later.size < 5000) later.add(file.key);
    for (const {file,outcomes} of pending) {
      const fresh = verify?.files.find(x=>x.key===file.key);
      if (fresh && revision(fresh)===revision(file)) { db.record(p,file,seen,outcomes); if (outcomes.text?.state === "ready") written.delete(file.key); }
      else if (fresh) changed.push(file.key);  // 分析期间又被修改：下一次更新再处理。
      else db.forget([file.key]);
    }
    if (db.bytes() > p.cap*1024**2) throw new Error("额度不足");
  });
  if (changed.length) mark(changed);
  counts.reused += kept.length; counts.processed += pending.length;
  if (round) {
    round.reused += kept.length; round.processed += pending.length;
    for (const {outcomes} of pending) for (const [a,o] of Object.entries(outcomes)) round.done(a,o!.state);
    round.tick();
  }
  return handled;
}

/** 为知识库的内容计算含义向量。模型没有安装时跳过，按关键词查找不受影响。 */
async function meaning(p:Policy, epoch:number) {
  const finished = message;
  if (!bases.length || !await rpc.call<boolean>("ready",["meaning"]) || !current(epoch)) return;
  const queue = db.meaningQueue(p,bases);
  if (!queue.length) return;
  mode = "meaning"; message = ""; meaningLeft = queue.length;
  const started = performance.now(); let failed = 0;
  let checked = -Infinity, failures = 0;
  next: for (const {cid,file} of queue) {
    const vecs:Float32Array[] = [];
    // 上限约合 190 万字，超过部分仍可按关键词找到。
    for (const text of db.meaningTexts(p,file).slice(0,4000)) {
      if (performance.now()-checked >= 500) {
        checked = performance.now();
        const pressure = await rpc.call<string>("pressure",[p.battery]);
        if (!current(epoch)) return;
        if (pressure) { message = pressure; halted = true; return; }
        if (db.bytes() >= p.cap*1024**2) throw new Error("额度不足");
      }
      try { vecs.push(await rpc.call<Float32Array>("process",["meaning",text,p.threads])); failures = 0; }
      catch (error) {
        if (!current(epoch)) return;
        // 个别文件算不出来时跳过它，下次再试；接连失败说明模型不可用，整个停下。
        if (++failures >= 3) throw error;
        meaningLeft--; failed++;
        continue next;
      }
      if (!current(epoch)) return;
    }
    db.saveMeaning(cid,vecs);
    meaningLeft--;
  }
  message = finished;
  log(failed ? "warn" : "info","含义分析完成",{ files:queue.length, failed, ms:Math.round(performance.now()-started) });
}
let meaningLeft = 0;

/** 返回 true 表示正常完成，可以接着计算含义向量；暂停或条件不满足时不返回值。 */
async function scan(p:Policy, epoch:number, signal:AbortSignal) {
  const state = progress;
  if (!state.started) {
    // 用服务器时间记下本轮起点，完成后增量处理从这里接上。
    state.started = (await changes(p.roots[0], 1e10, null, signal)).now;
    db.set("progress",state);
    // 从这里开始的核对覆盖之前说不清范围的改动；核对期间新来的留给下一次。
    if (!state.trial) { dirtyAll = false; saveDirty(); }
  }
  // 已知的移动和删除、刚建立的知识库先处理，不用等走到那个文件夹。
  const first = !state.trial && dirty.size > 0;
  if (!state.trial && !await reconcile(p,epoch,signal,{skipped:0,reused:0,processed:0})) return;
  // 知识库的文件分析完就计算含义，不等其他目录。算不出来时照常核对，结束后再试一次。
  let early = !state.trial;
  const understand = async () => {
    const kept = mode;
    try { if (early) await meaning(p,epoch); }
    catch (error) {
      if ((error as Error)?.message === "额度不足") throw error;
      early = false; message = ""; if (current(epoch)) log("warn","含义分析中断",{ reason:cause(error) });
    }
    if (!current(epoch) || halted) return false;
    mode = kept;
    return true;
  };
  if (first && !await understand()) return;
  while (state.folder < p.roots.length) {
    const root = p.roots[state.folder];
    const batch = await page(root,state.cursor,undefined,signal);
    if (!current(epoch)) return;
    for (let i=0; i<batch.files.length;) {
      let end = Math.min(i+32,batch.files.length);
      if (state.trial) end = Math.min(end, i + Math.max(1, 100 - state.processed));
      const counts = {skipped:0,reused:0,processed:0};
      const handled = await processBatch(p,batch.files.slice(i,end),state.seen,epoch,signal,counts);
      if (handled === false) return;
      // 前面若因内存预算提前提交，未处理的文件留到下一轮。
      const consumed = Math.max(1, handled + counts.skipped);
      i += consumed;
      state.scanned += consumed; state.reused += counts.reused; state.processed += counts.processed;
      state.cursor = batch.files[i-1].key;
      db.set("progress",state);
      if (state.trial && state.processed >= 100) {
        state.last = Date.now(); db.set("progress",state); message = "试跑完成，继续可扫描整个范围"; return;
      }
      await yieldTurn();
      if (!current(epoch)) return;
    }
    if (!batch.cursor) { state.cursor = ""; state.folder++; }
    else state.cursor = batch.cursor;
    db.set("progress",state);
    if (!batch.cursor && state.folder < p.roots.length && !await understand()) return;
  }
  if (!state.trial) {
    db.finish(state.seen);
    // 核对期间的移动、删除可能落在已经走过的部分，接着处理。
    if (dirty.size) again = true;
    db.set("versions", JSON.stringify(VERSIONS)); db.set("engines", db.engines);
    db.set("delta",{ since:Math.max(0,(state.started ?? 0) - 5), last:Date.now() } satisfies Delta);
  }
  state.last = Date.now();
  message = state.trial ? "试跑完成" : "扫描完成";
  return !state.trial;
}

/**
 * 重新核对指定的文件和文件夹。先补上新位置（内容相同的直接续用结果和标签），再删除已经不在的。
 * 需要真正分析的文件受电池、播放等条件限制，改名和删除不受影响。返回 false 表示中途停下，没处理完的留到下次。
 */
async function reconcile(p:Policy, epoch:number, signal:AbortSignal, counts:{skipped:number;reused:number;processed:number}) {
  if (!dirty.size) return true;
  // 先取走：处理期间再次变化的同一个文件会重新登记，不会被这一轮的完成一起清掉。没处理完就放回去。
  const list = [...dirty];
  dirty.clear(); taken = list;
  let done = false;
  try { return done = await reconcileList(list,p,epoch,signal,counts); }
  finally {
    if (taken === list) {
      taken = [];
      if (!done) for (const key of list) dirty.add(key);
      saveDirty();
    }
  }
}
let taken: string[] = [];
async function reconcileList(list:string[], p:Policy, epoch:number, signal:AbortSignal, counts:{skipped:number;reused:number;processed:number}) {
  const work: Source[] = [], gone = new Set<string>(), model = await rpc.call<boolean>("ready");
  const take = (files:Source[]) => db.batch(() => {
    for (const file of files) {
      if (!allowed(p,file)) gone.add(file.key);
      else if (db.plan(p,file,model).length) work.push(file);
      else { db.record(p,file,progress.seen); counts.reused++; }
    }
  });
  const files = list.filter(k => !k.endsWith("/"));
  for (let i=0; i<files.length; i+=200) {
    const keys = files.slice(i,i+200), found = (await page("","",keys,signal)).files;
    if (!current(epoch)) return false;
    take(found);
    const present = new Set(found.map(f => f.key));
    for (const key of keys) if (!present.has(key)) gone.add(key);
  }
  // 文件夹：只看与分析范围重叠的部分，列出现有文件，索引里多出来的就是已经移走或删除的。
  const scopes = [...new Set(list.filter(k => k.endsWith("/") || !k).flatMap(f => p.roots.flatMap(r => f.startsWith(r) ? [f] : r.startsWith(f) ? [r] : [])))];
  for (const root of scopes.filter(f => !scopes.some(o => o !== f && f.startsWith(o)))) {
    const present = new Set<string>();
    let cursor = "";
    do {
      const batch = await page(root,cursor,undefined,signal);
      if (!current(epoch)) return false;
      take(batch.files);
      for (const f of batch.files) present.add(f.key);
      cursor = batch.cursor ?? "";
      await yieldTurn();
      if (!current(epoch)) return false;
    } while (cursor);
    for (const key of db.under(root)) if (!present.has(key)) gone.add(key);
  }
  db.forget([...gone]);
  for (let i=0; i<work.length;) {
    const handled = await processBatch(p,work.slice(i,i+32),progress.seen,epoch,signal,counts);
    if (handled === false) return false;
    i += Math.max(1, handled + counts.skipped); counts.skipped = 0;
  }
  return true;
}

/** 增量处理：服务器上新建或覆盖的文件，以及等待本机内容、等待模型的文件。 */
async function delta(p:Policy, epoch:number, signal:AbortSignal) {
  const previous = db.get<Delta>("delta") ?? { since:0, last:0 };
  const counts = {skipped:0,reused:0,processed:0};
  let now = 0;
  const beside = new Set<string>();
  if (!await reconcile(p,epoch,signal,counts)) return;
  for (const root of p.roots) {
    let after: [number,string] | null = null;
    do {
      const batch = await changes(root, previous.since, after, signal);
      if (!current(epoch)) return;
      now ||= batch.now;
      for (const f of batch.files) for (const key of companions(f.key)) if (beside.size < 5000) beside.add(key);
      for (let i=0; i<batch.files.length;) {
        const handled = await processBatch(p,batch.files.slice(i,i+32),progress.seen,epoch,signal,counts);
        if (handled === false) return;
        i += Math.max(1, handled + counts.skipped); counts.skipped = 0;
      }
      after = batch.next;
    } while (after);
  }
  if (beside.size) { for (const key of beside) dirty.add(key); if (!await reconcile(p,epoch,signal,counts)) return; }
  // 等待中的文件：先批量确认本机已有内容（或模型已就绪），再交给分析。
  const model = await rpc.call<boolean>("ready");
  let cursor = 0;
  for (;;) {
    const rows = db.pendingFiles(cursor);
    if (!rows.length) break;
    cursor = rows.at(-1)!.id;
    const listed = rows.filter(r => allowed(p,r.file));
    const probe = await rpc.call<boolean[]>("probe",[listed.map(r => ({...r.file, original: r.file.kind !== "image"}))]);
    if (!current(epoch)) return;
    const ready = listed.filter((r,i) => probe[i] || model && r.model || fetches(p,r.file,model)).map(r => r.file);
    for (let i=0; i<ready.length;) {
      const handled = await processBatch(p,ready.slice(i,i+32),progress.seen,epoch,signal,counts);
      if (handled === false) return;
      i += Math.max(1, handled + counts.skipped); counts.skipped = 0;
    }
    await yieldTurn();
    if (!current(epoch)) return;
  }
  db.set("delta",{ since:Math.max(previous.since, now - 5), last:Date.now() } satisfies Delta);
  if (counts.processed) message = `已更新 ${counts.processed} 项`;
  return true;
}

// ---------- 知识库（knowledge.ts，docs/smart-index-design.md §18） ----------

/** 只在云端的文件取到内存里分析的上限，与完整存在本机的文档的上限。 */
const DOWNLOAD_LIMIT = 32 * 1024**2, LOCAL_LIMIT = 200 * 1024**2;
/** 下载后能得到文字或画面特征的文件。视频和超过上限的文件不下载。 */
function downloadable(p:Policy, f:Source, model:boolean) {
  if (!f.size || f.size > DOWNLOAD_LIMIT || f.kind === "video") return false;
  if (f.kind === "image") return p.ocr === true && able("ocr") || model;
  if (f.kind === "audio") return p.speech === true && able("speech");
  return !oversized(f);
}
/** 刚在这台电脑上保存的小文本：内容本来就出自本机，取回内存分析，编辑后不会从搜索结果里消失。 */
const written = new Set<string>();
const fetches = (p:Policy, f:Source, model:boolean) => f.kind === "text" && f.size > 0 && f.size <= 1024**2 && written.has(f.key) || downloadable(p,f,model) && bases.some(b => b.origin === "fetch" && inside(b,f.key));
const covered = (p:Policy|undefined, folder:string) => !!p && p.roots.some(r => folder.startsWith(r)) && !p.exclude.some(x => folder.startsWith(x));

function knowledge() {
  const counts = settings ? db.baseCounts(settings,bases) : {}, samples = settings ? db.baseSamples(settings,bases) : {};
  return { bases:bases.map(b => ({ ...b, counts:counts[b.id] ?? {}, recent:(samples[b.id] ?? []).map(f => ({ key:f.key, etag:f.etag, kind:f.kind, modified:f.modified })), uncovered:b.folders.filter(f => !covered(settings,f)) })),
    kinds:settings?.kinds, ocr:settings?.ocr, busy, meaningLeft:mode === "meaning" ? meaningLeft : 0, message:message || (db.get("paused") ? "已暂停" : "") };
}
/** 把文件夹加入分析范围后的设置；已经都在范围内时原样返回。放在最前面，先分析。 */
function widened(folders:string[]) {
  const missing = folders.filter(f => !covered(settings,f));
  if (!missing.length) return settings;
  if (settings?.exclude.some(x => missing.some(f => f.startsWith(x)))) throw new Error("所选文件夹在智能索引的排除目录里，请先在索引设置中移除");
  return policy(settings ? { ...settings, roots:[...missing,...settings.roots] }
    : { roots:missing, exclude:[], kinds:[...kinds], threads:4, cap:2048, assets:false, playback:false, localVideo:false,
        ocr:able("ocr"), speech:false, offline:false, battery:false });
}
function widen(next:Policy) {
  stop();
  settings = next; db.set("policy",next); progress = initial(); db.set("progress",progress); db.set("paused",false);
  run("full");
}
/** 文件页「显示信息」：文件或文件夹在不在分析范围内、分析到了哪一步。文件夹以斜杠结尾，空字符串是全部文件。 */
function indexInfo(value:unknown) {
  if (typeof value !== "string" || !normalPath(value)) throw new Error("路径无效");
  if (!settings) return { scope:"out" };
  const p = settings, folder = !value || value.endsWith("/");
  const scope = p.exclude.some(x => value.startsWith(x)) ? "excluded" : p.roots.some(r => value.startsWith(r)) ? "in"
    : folder && p.roots.some(r => r.startsWith(value)) ? "partly" : "out";
  const out = { scope, busy, paused:db.get("paused") === true, checked:!!progress.last && !progress.trial };
  if (folder) return { ...out, counts:scope === "in" || scope === "partly" ? db.folderCounts(p,value) : {} };
  const entry = scope === "in" ? db.lookup(value) : undefined;
  return entry && allowed(p,entry.file) ? { ...out, etag:entry.file.etag, state:entry.state, steps:db.steps(p,entry.file,entry.cid) } : out;
}
function include(value:unknown) {
  if (typeof value !== "string" || !normalPath(value) || value && !value.endsWith("/")) throw new Error("请选择普通文件夹");
  const next = widened([value]);
  if (next && next !== settings) widen(next);
}
/** 保存知识库。文件夹不在分析范围内时加入范围（放在最前面，先分析），已有的索引结果都保留。 */
function knowledgeSave(value:unknown) {
  const { list, base } = saveBase(bases,value);
  const next = widened(base.folders);
  const previous = bases.find(b => b.id === base.id);
  db.setBases(list); bases = list;
  if (next !== settings) {
    widen(next!);
  } else if (!previous || JSON.stringify([previous.origin,previous.folders,previous.exclude]) !== JSON.stringify([base.origin,base.folders,base.exclude])) {
    // 改为自动下载时，等待本机内容的文件现在可以分析了；新加入的文件还要计算含义向量。
    if (base.origin === "fetch") db.set("paused",false);
    const paused = db.get("paused") === true, before = previous?.folders ?? [];
    const fresh = base.folders.filter(f => !before.some(b => f.startsWith(b)));
    if (fresh.length && !progress.last && !progress.trial) {
      // 全量核对还没做完：先处理新选的文件夹，再接着原来的进度。上一轮没处理完的改动一起带上。
      if (busy) stop();
      mark([...taken,...fresh]); taken = [];
    }
    if (busy) again = true; else if (!paused) run(nextMode());
  }
  return base;
}
/** 保存前估算：已经可搜索、本机已有、需要下载和不支持的文件数。范围外的文件夹也能估算。 */
async function estimate(value:unknown) {
  const input = value as {folders?:unknown;exclude?:unknown};
  const scope = folders(input?.folders, input?.exclude ?? []), epoch = resets, id = ++estimates;
  const p = policy({ roots:scope.folders, exclude:scope.exclude, kinds:settings?.kinds ?? [...kinds], threads:4, cap:2048, assets:settings?.assets === true,
    playback:false, localVideo:false, ocr:settings ? settings.ocr : able("ocr"), speech:settings?.speech, offline:false, battery:false });
  const model = await rpc.call<boolean>("ready");
  const out = { total:0, ready:0, local:0, fetch:0, bytes:0, other:0 };
  for (const root of p.roots) {
    let cursor = "";
    do {
      const batch = await page(root,cursor);
      if (resets !== epoch || estimates !== id) throw new Error("已取消");
      const need:Source[] = [];
      for (const f of batch.files) {
        if (!normalPath(f.key) || p.exclude.some(x => f.key.startsWith(x))) continue;
        out.total++;
        if (!allowed(p,f) || !scanAnalyzers(p,f).length) { out.other++; continue; }
        const entry = db.lookup(f.key);
        if (entry && (entry.state === "ready" || entry.state === "partial") && revision(entry.file) === revision(f)) out.ready++;
        else need.push(f);
      }
      const local = need.length ? await rpc.call<boolean[]>("probe",[need.map(f => ({...f,original:f.kind !== "image"}))]) : [];
      need.forEach((f,i) => {
        if (local[i] && !oversized(f)) out.local++;
        else if (downloadable(p,f,model)) { out.fetch++; out.bytes += f.size; }
        else out.other++;
      });
      cursor = batch.cursor ?? "";
    } while (cursor);
  }
  return out;
}
/** 本次选中的知识库。编号不存在或已删除时不回退到其他范围。 */
function selected(ids:unknown): { p:Policy; list:Base[] } {
  const list = Array.isArray(ids) ? bases.filter(b => ids.includes(b.id)) : [];
  if (!settings || !list.length) throw new Error("请先选择知识库");
  return { p:settings, list };
}
async function passages(value:unknown, channel:string) {
  // root：在智能索引的一个范围里查找（助手查询本机内容），不属于任何知识库，也不按意思查找。
  const input = value as {ids?:unknown;root?:unknown;terms?:unknown;question?:unknown;limit?:number}, scoped = typeof input?.root === "string";
  const { p, list } = scoped ? within(input.root as string) : selected(input?.ids);
  if (!Array.isArray(input.terms) || !input.terms.length || input.terms.length > 8 || !input.terms.every(t => typeof t === "string" && t.length <= 256))
    throw new Error("请输入要查找的内容");
  if (!input.terms.some(t => Array.from((t as string).trim()).length > 1)) throw new Error("请至少输入两个字");
  const name = "kb-" + channel, id = (searches.get(name) ?? 0) + 1, live = () => channel !== "ui" || searches.get(name) === id;
  // 界面输入新的查询时放弃上一次；助手的几个对话互不影响。
  searches.set(name,id);
  // 含义查找用完整的问题；没有给出时用关键词。模型不可用时只按关键词查找，不算失败。
  const question = (typeof input.question === "string" && input.question.trim() ? input.question : (input.terms as string[]).join(" ")).slice(0,300);
  const vector = !scoped && await rpc.call<boolean>("ready",["meaning"]) ? await rpc.call<Float32Array>("process",["meaning",question,p.threads]).catch(() => undefined) : undefined;
  if (!live()) throw new Error("已取消");
  const rows = await db.passages(p,list,input.terms as string[],() => !live(),vector);
  if (!await rpc.call("online")) throw new Error("需要联网核对文件后才能查找");
  const limit = Math.min(30,Math.max(1,Math.floor(input.limit ?? 10))), keys = [...new Set(rows.map(r => r.file.key))];
  // 返回前核对文件仍在、版本未变。
  const fresh = new Map((keys.length ? (await page("","",keys)).files : []).map(f => [f.key,f]));
  if (!live()) throw new Error("已取消");
  const unchanged = (r:typeof rows[number]) => { const f = fresh.get(r.file.key); return !!f && revision(f) === revision(r.file); };
  stale([...new Set(rows.filter(r => !unchanged(r)).map(r => r.file.key))]);
  const items = rows.filter(unchanged).slice(0,limit)
    .map(({file,index:_index,...r}) => ({ ...r, key:file.key, etag:file.etag, size:file.size, kind:file.kind, bases:list.filter(b => inside(b,file.key)).map(b => b.id) }));
  return { items, bases:scoped ? [] : summary(p,list) };
}
/** 知识库里与某个文件内容相近的文件。只比较已经算好的向量，不运行模型。 */
async function related(value:unknown) {
  const input = value as {ids?:unknown;key?:unknown}, { p, list } = selected(input?.ids);
  const entry = typeof input.key === "string" && list.some(b => inside(b,input.key as string)) ? db.lookup(input.key) : undefined;
  if (!entry) throw new Error("文件不在所选的知识库里");
  const id = (searches.get("related") ?? 0) + 1, live = () => searches.get("related") === id;
  searches.set("related",id);
  const rows = await db.related(p,list,entry,() => !live());
  if (!rows) throw new Error("这个文件还没有计算含义，请稍后再试");
  if (!await rpc.call("online")) throw new Error("需要联网核对文件后才能查找");
  const fresh = new Map((rows.length ? (await page("","",[...new Set(rows.map(r => r.file.key))])).files : []).map(f => [f.key,revision(f)]));
  if (!live()) throw new Error("已取消");
  const unchanged = (r:typeof rows[number]) => fresh.get(r.file.key) === revision(r.file);
  stale(rows.filter(r => !unchanged(r)).map(r => r.file.key));
  return { items:rows.filter(unchanged).map(({file,index:_index,score:_score,...r}) => ({ ...r, key:file.key, etag:file.etag, size:file.size, kind:file.kind })) };
}
function within(root:string): { p:Policy; list:Base[] } {
  if (!settings) throw new Error("还没有开始分析，请先在「设置 → 智能索引」选择文件夹");
  return { p:settings, list:[{ id:"", name:"", folders:[root], exclude:[], access:"always", origin:"local", created:0 }] };
}
function summary(p:Policy, list:Base[]) {
  const counts = db.baseCounts(p,bases);
  return list.map(b => {
    const c = counts[b.id] ?? {};
    return { id:b.id, name:b.name, total:Object.values(c).reduce((a,n) => a+n,0), covered:(c.ready ?? 0)+(c.partial ?? 0) };
  });
}
function baseFiles(value:unknown) {
  const input = value as {ids?:unknown;query?:unknown;offset?:unknown;state?:unknown}, { p, list } = selected(input?.ids);
  const offset = Number.isSafeInteger(input.offset) && (input.offset as number) > 0 ? input.offset as number : 0;
  const data = db.baseFiles(p,list,typeof input.query === "string" ? input.query.slice(0,256) : "",offset,100,typeof input.state === "string" ? input.state : undefined);
  return { total:data.total, next:offset + data.items.length < data.total ? offset + data.items.length : null,
    items:data.items.map(({file,state}) => ({ key:file.key, etag:file.etag, kind:file.kind, size:file.size, modified:file.modified, state })), bases:summary(p,list) };
}
async function readFile(value:unknown) {
  const input = value as Place & {ids?:unknown;key?:unknown;offset?:number}, { p, list } = selected(input?.ids);
  if (typeof input.key !== "string" || !list.some(b => inside(b,input.key as string))) throw new Error("文件不在所选的知识库里");
  const entry = db.lookup(input.key);
  if (!entry || !allowed(p,entry.file)) throw new Error("这个文件还没有分析");
  const [fresh] = (await page("","",[input.key])).files;
  if (!fresh || revision(fresh) !== revision(entry.file)) throw new Error("文件已变化或被删除，请等索引更新后再读取");
  for (const k of ["page","chapter","line","second","offset"] as const)
    if (input[k] !== undefined && (typeof input[k] !== "number" || !Number.isFinite(input[k]) || input[k]! < 0)) throw new Error("读取位置不正确");
  const doc = db.document(p,entry.file);
  if (!doc.length) throw new Error(entry.state === "waiting" ? "这个文件还没有保存到本机，暂时不能读取" : "这个文件里没有可读取的文字");
  return { key:entry.file.key, etag:entry.file.etag, kind:entry.file.kind, state:entry.state, ...read(doc,input) };
}

/** limit：界面按页取，只核对这一页，已失效的不用后面的补上，页码才不会错位。不带 limit 时凑满 30 项。
 *  split：界面把「可能相关」分开显示，先只返回明确符合的；maybe 时才继续翻到后面。旧界面不带 split，按顺序全部返回。 */
async function search(input:Query & {snapshot?:string; semantic?:boolean; split?:boolean; maybe?:boolean; limit?:number}, channel:string) {
  const id = (searches.get(channel) ?? 0) + 1, p = settings;
  searches.set(channel, id);
  const live = () => searches.get(channel) === id;
  if (!p || !input || typeof input.q !== "string" || input.q.length>256 ||
      input.root && (!normalPath(input.root) || !input.root.endsWith("/")) ||
      input.sort && !["time","size","name"].includes(input.sort) || input.since != null && !Number.isFinite(input.since) ||
      input.limit != null && !(Number.isSafeInteger(input.limit) && input.limit>0 && input.limit<=200) ||
      input.offset != null && (!Number.isSafeInteger(input.offset) || input.offset<0)) throw new Error("请选择索引范围并输入有效的查询");
  const offline = !await rpc.call("online");
  if (!live()) throw new Error("已取消");
  if (offline && !p.offline) throw new Error("未开启离线检索");
  if (offline && input.similar) {
    const ref = db.lookup(input.similar);
    if (!ref || !allowed(p,ref.file) || !await rpc.call("input",[{...ref.file,grid:null},true]))
      throw new Error("离线时需要参考图片的完整副本");
  }
  let snapId = input.snapshot;
  if (snapId) {
    const snap = snapshots.get(snapId);
    if (!snap || snap.channel !== channel || Date.now()-snap.at>900000) throw new Error("搜索已过期，请重新查询");
  } else {
    // 查询编码走推理的交互通道，不排在后台分析之后。
    const vec = input.semantic && input.q.trim() ? await rpc.call<Float32Array>("process",["text",input.q,p.threads]) : undefined;
    if (!live()) throw new Error("已取消");
    const data = await db.search(p,input,vec,()=>!live());
    if (!live()) throw new Error("已取消");
    snapId = randomUUID();
    snapshots.set(snapId,{channel,shown:new Map(),at:Date.now(),rows:data.results,total:data.total,covered:data.covered});
    while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
  }
  const snap = snapshots.get(snapId)!;
  let offset = Math.max(0,Math.floor(input.offset ?? 0));
  const hits:Hit[] = [], first = snap.rows.findIndex(h=>h.maybe), clear = first<0 ? snap.rows.length : first;
  const end = input.split && !input.maybe ? clear : snap.rows.length, stop = input.limit ? Math.min(end,offset+input.limit) : end;
  while (offset<stop && (input.limit || hits.length<30)) {
    const selected = snap.rows.slice(offset,Math.min(stop,input.limit ? stop : offset+30-hits.length));
    offset += selected.length;
    if (offline) {
      for (const h of selected) {
        const ref = db.lookup(h.key);
        if (ref && h.revision === ref.revision && await rpc.call("input",[{...ref.file,grid:null},true])) hits.push(h);
      }
    } else {
      const verified = await page("","",selected.map(h=>h.key));
      const now = new Map(verified.files.map(f => [f.key,f])), old:string[] = [];
      for (const h of selected) { const f = now.get(h.key); if (f && db.valid(h,f)) hits.push(h); else old.push(h.key); }
      stale(old);
    }
    if (!live()) throw new Error("已取消");
  }
  if (channel==="ui") for (const hit of hits) snap.shown.set(hit.ref,hit);
  return {hits,offline,total:snap.total,covered:snap.covered,snapshot:snapId,next:offset<end?offset:null,clear,maybe:snap.rows.length-clear};
}
