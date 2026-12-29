// 智能索引的工作线程：持有加密目录，负责全量核对、增量处理和检索（docs/smart-index-design.md §13.5）。
// 原件、模型和解析器都在主进程一侧，这里只经 RPC 取已授权的本机内容和推理结果。
import { parentPort, workerData } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { setImmediate as yieldTurn, setTimeout as sleep } from "node:timers/promises";
import { normalPath } from "../assistant-access.js";
import { Channel } from "../engine/channel.js";
import { FETCH_DEFAULT, FETCH_LIMITS, READ_LIMIT, WHOLE_LIMIT } from "./originals.js";
import { Catalog, allowed, decode, policy, revision, splitText, plainCues, FRAME_SLOTS, Splitter, VERSIONS, WHOLE, type PageRef, type Volume,
  scanAnalyzers, visibleAnalyzers, kinds, type Analyzer, type Hit, type Outcome, type Part, type Policy, type Query, type Source } from "./catalog.js";
import { Round, Timings, cause, type Detail } from "./log.js";
import { SPAN, chunks, fetchLimit, folders, inside, overview, position, read, saveBase, type Base, type Block, type Place, type Volumes } from "./knowledge.js";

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
let dirtySince = db.get<number>("dirty-since") ?? 0;
let lastFull = db.get<number>("last-full") ?? (progress.trial ? 0 : progress.last);
/** 因暂停条件或出错停下：这时不自动接着跑，等条件解除或下次定期检查。 */
let halted = false;
let generation = 0, busy = false, again = false, message = "", reason = "", mode: "" | "full" | "delta" | "meaning" = "";
let job: AbortController | undefined;
let bases = db.bases();
// 上一轮完整核对和手动估算都按清单行数计数。暂停后的速度重新采样，避免把离开时间算进去。
let expected = settings && progress.last && !progress.trial ? { roots:JSON.stringify(settings.roots), total:progress.scanned } : undefined;
let sample = { start:0, scanned:0 }, meaningSample = { start:0, total:0 };
function remaining() {
  if (!busy || !settings) return;
  const semantic = mode==="meaning";
  if (!semantic && (mode!=="full" || progress.trial || expected?.roots!==JSON.stringify(settings.roots))) return;
  const done = semantic ? meaningSample.total-meaningLeft : progress.scanned-sample.scanned;
  const left = semantic ? meaningLeft : (expected?.total ?? 0)-progress.scanned;
  const ms = performance.now()-(semantic ? meaningSample : sample).start;
  if (left>0 && done>=(semantic ? 2 : 8) && ms>=2000) return Math.ceil(ms/1000*left/done);
}
/** 当前阶段做了多少，状态栏据此显示百分比。增量更新和试跑事先不知道总量。 */
function work() {
  if (!busy || !settings) return;
  if (mode==="meaning") return { done:meaningSample.total-meaningLeft, total:meaningSample.total };
  if (mode==="full" && !progress.trial && expected?.roots===JSON.stringify(settings.roots)) return { done:progress.scanned, total:expected.total };
}
if (!bases.length) db.batch(()=>db.pruneMeanings(bases));
// 每个调用方（界面、设置窗口、助手）各有自己的检索序号，互不取消；快照按编号保存最近几份。
const searches = new Map<string, number>();
const snapshots = new Map<string, { reuse?:string; channel:string; shown:Map<string,Hit>; at:number; rows:Hit[]; refs?:PageRef[]; q:string; total:number; covered:number }>();
// 返回上一组条件时只需这些排序引用。原快照编号、显示过的文件和封面权限均不保留。
type LastOrder = {reuse:string;refs:PageRef[];total:number;covered:number;at:number};
let lastOrder:LastOrder|undefined, expiry:NodeJS.Timeout|undefined;
function rememberOrder(value?:LastOrder) {
  clearTimeout(expiry);
  lastOrder=value;
  if (value) expiry=setTimeout(()=>{lastOrder=undefined;},Math.max(0,60_000-(Date.now()-value.at))).unref();
}
const current = (epoch:number) => generation === epoch && !job?.signal.aborted;
const meters = ()=>({search:new Timings(),knowledge:new Timings(),reuse:0,stale:0,interrupted:0,reset:0,
  meaningTotal:0,meaningDone:0,meaningFailed:0,processed:0,reused:0,
  reasons:{network:0,changed:0,access:0,limit:0,recognition:0,analysis:0}});
let metrics=meters();
// 查询和后台核对共用线程。连续键入时在批次间让出时间，持续查询最多推迟下一批一秒。
let foreground=0, idleAt=0;
async function interactive<T>(work:()=>Promise<T>) {
  foreground++;
  try { return await work(); }
  finally { foreground--; idleAt=performance.now()+80; }
}
async function yieldToSearch(signal:AbortSignal) {
  const until=performance.now()+1000;
  while (!signal.aborted && (foreground || performance.now()<idleAt) && performance.now()<until)
    await sleep(40,undefined,{signal});
}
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
    return db.places(settings,entry,q,50,(args[0] as Query).source);
  }
  if (op === "redo") {
    const value = args[0], p = settings;
    if (!p) throw new Error("请先开启智能索引");
    let n = 0;
    if (Array.isArray(value)) {
      if (!value.length || value.length>100) throw new Error("每批最多处理 100 份文件");
      // 只重做仍在同一知识库中的同版文件。共用一次事务、一次队列通知。
      db.batch(()=>{
        const keys:string[] = [];
        for (const item of value) {
          if (!normalPath(item?.key) || typeof item.etag!=="string") throw new Error("文件信息不正确");
          const entry = db.lookup(item.key);
          if (!entry || entry.file.etag!==item.etag || !allowed(p,entry.file) ||
              !bases.some(b=>b.id===item.base && inside(b,item.key))) continue;
          if (db.redo(item.key)) keys.push(item.key);
        }
        n = keys.length;
        if (n) mark(keys);
      });
    } else {
      if (!normalPath(value) || !db.lookup(value as string)) throw new Error("这个文件还没有分析");
      n = db.redo(value as string);
      if (n) mark([value as string]);
    }
    if (!n) return { again:0 };
    const paused = db.get("paused") === true;
    if (busy) again = true; else if (!paused) run(nextMode());
    return { again:n, paused };
  }
  if (op === "tag") return db.tag(args[0] as Hit,args[1]);
  if (op === "saveSearch") return db.saveSearch(args[0]);
  if (op === "deleteSearch") return db.deleteSearch(args[0]);
  if (op === "releaseIdle") { rememberOrder(); if (!busy && !foreground) db.releaseVectors(); return; }
  if (op === "metrics") {
    const now=Date.now();
    return {search:metrics.search.summary(),knowledge:metrics.knowledge.summary(),retry:db.retryStats(now),
      vectors:db.vectorStats,reasons:metrics.reasons,queue:{bases:bases.length,paths:dirty.size+taken.length,fullPending:dirtyAll,
        oldestMs:dirtySince ? Math.max(0,now-dirtySince) : undefined,
        sinceFullMs:lastFull ? Math.max(0,now-lastFull) : undefined,
        stale:metrics.stale,reuse:metrics.reuse,interrupted:metrics.interrupted,resets:metrics.reset,
        processed:metrics.processed,reused:metrics.reused},
      meaning:{total:metrics.meaningTotal,done:metrics.meaningDone,failed:metrics.meaningFailed}};
  }
  if (op === "status") return { policy:settings, remainingSeconds:remaining(), work:work(), reading, built:lastFull>0,
    dependencies:args[0]===true ? bases.map(({name,folders,exclude,origin})=>({name,folders,exclude,origin})) : undefined, ...db.stats(), revision:db.revision, progress, busy, mode, delta:db.get<Delta>("delta"), fullPending:dirtyAll, paused:db.get("paused") === true,
    message:message || (db.get("paused") ? "已暂停" : ""), reason };
  if (op === "search") {
    const query=args[0] as Query & {snapshot?:string;semantic?:boolean}, channel=String(args[1] ?? "ui");
    const lookup=()=>search(query,channel);
    return channel==="ui" ? interactive(()=>!query?.snapshot && !query?.offset ? metrics.search.measure(lookup) : lookup()) : lookup();
  }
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
  if (op === "indexInfo") return args[0] && typeof args[0]==="object" && !Array.isArray(args[0])
    ? checkVersion(args[0]) : indexInfo(args[0]);
  if (op === "indexInclude") return include(args[0]);
  if (op === "knowledge") return knowledge();
  if (op === "knowledgeSave") return knowledgeSave(args[0]);
  if (op === "knowledgeDelete") {
    const list = db.bases().filter(b => b.id !== args[0]);
    db.setBases(list); bases = list;
    invalidateKnowledge();
    return;
  }
  if (op === "knowledgeEstimate") return estimate(args[0]);
  if (op === "knowledgeSearch") {
    const channel=String(args[1] ?? "ui"), lookup=()=>passages(args[0],channel);
    return channel==="ui" ? interactive(()=>metrics.knowledge.measure(lookup)) : lookup();
  }
  if (op === "related") return related(args[0]);
  if (op === "contentSearch") return passages(args[0], "content");
  if (op === "knowledgeFiles") return baseFiles(args[0], args[1] === "assistant");
  if (op === "knowledgeRead") return readFile(args[0]);
  if (op === "indexContext") return contextFor(args[0]);
  if (op === "retryFailed") {
    const n = db.retryFailed();
    // 失败项不在增量处理的范围里，重新走一遍全量核对（已完成的项只确认路径，不重新分析）。
    if (n && progress.last) progress = initial();
    if (n) run("full");
    return n;
  }
  if (op === "clear") {
    stop(); metrics=meters(); expected = undefined; dirtySince=lastFull=0; dirty.clear(); taken = []; dirtyAll = false; db.clear(); bases = db.bases(); settings = undefined; progress = initial(); message = ""; snapshots.clear(); return;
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
  if (op === "watch") {
    const cursor = db.get<string>("journal"), epoch = generation;
    if (!cursor || !settings || busy || progress.trial || db.get("paused")) return;
    const change = await changes("",1e10,null);
    if (generation===epoch && !busy && (change.journal!==cursor || dirty.size || dirtyAll || db.due().length))
      run(nextMode());
    return;
  }
  if (op === "resume" || op === "refresh") {
    const manual = op === "resume";
    if (manual) { db.set("paused",false); db.recheckParked(); }
    else if (db.get("paused") || progress.trial && progress.last) return;
    const epoch = generation;
    await syncEngines();
    if (generation !== epoch || db.get("paused")) return;
    if (busy) { if (manual) mark([], true); again ||= manual || upgraded(); return; }
    if (later.size) { const keys = [...later]; later.clear(); mark(keys); }
    // 主动更新核对完整目录，发现跨端移动和删除。未完成的扫描仍从断点继续。
    return run(manual || Date.now() - progress.last >= fullInterval() || dirtyAll ? "full" : nextMode());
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
    const { paths, all, edited, trash } = args[0] as { paths: string[]; all?: boolean; edited?: string[]; trash?: boolean };
    if (all || trash) db.recheckParked();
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
function saveDirty() {
  const queued = [...new Set([...dirty,...taken])];
  const since = queued.length || dirtyAll ? dirtySince || Date.now() : 0;
  db.batch(()=>{
    db.set("dirty",queued);
    db.set("dirty-all",dirtyAll);
    db.set("dirty-since",since);
  });
  dirtySince = since;
}
/** 检索时发现结果已经过期（其他设备改过、删过）：把这些文件交给下一次更新，不等定期核对。 */
function stale(keys:string[]) {
  metrics.stale+=keys.length;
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
  if (busy || !settings || db.get("paused")) return;
  if (kind === "full" && (progress.last || progress.trial && progress.processed >= 100)) progress = initial();
  db.set("progress",progress);
  const epoch = ++generation;
  let p = settings;
  busy = true; halted = false; message = ""; reason = ""; mode = kind; again = false; job = new AbortController();
  // 试跑只看前 100 项，不推迟，否则大文件看不到结果。
  postponed = progress.trial ? undefined : new Set(); reading = undefined;
  // 开始时也通知一次：界面空闲时每 10 秒才读一次状态，短的更新会看不到。
  rpc.notify("updated");
  const { signal } = job;
  const before = db.revision;
  const tally = round = new Round(kind,log);
  if (kind === "full") log("info","开始全量核对",{ trial:progress.trial, resumed:!!progress.started, roots:p.roots.length });
  let failure: unknown;
  const task = syncEngines().then(async () => {
    if (!current(epoch)) return;
    db.engines = engines;
    if (!progress.trial && await syncJournal(epoch,signal)) {
      if (!current(epoch) || !settings) return;
      p = settings;
      kind = "full"; mode = kind;
      // 新范围会完整遍历。先单独核对旧路径可能提前删除唯一内容引用，丢掉可复用的标签和分析结果。
      progress = initial();
      db.batch(()=>{ dirty.clear(); saveDirty(); db.set("progress",progress); });
    }
    if (!current(epoch)) return;
    const done = await (kind === "full" ? scan(p, epoch, signal) : delta(p, epoch, signal));
    await verifyParked(epoch, signal);
    return done;
  });
  void task.then(async done => {
    if (!done) return;
    await meaning(p, epoch);
    if (!current(epoch) || halted || !postponed?.size) return;
    if (await catchUp(p, epoch, signal) && !halted) await meaning(p, epoch);
  }).catch(error => {
    if (generation !== epoch) return;
    halted = true; failure = error; metrics.interrupted++;
    if (error?.message === "额度不足") {
      db.set("paused",true); message = "空间不足，已暂停";
    // 用户能处理的原因直接显示，其余只说明中断。
    } else if (["请先更新服务器以支持智能索引","等待联网"].includes(error?.message)) message = error.message;
    else if (mode === "meaning") message = "含义分析中断，稍后重试";
    else message = kind === "full" ? "扫描中断，可继续上次进度" : "更新中断，稍后重试";
  }).finally(() => {
    if (generation !== epoch) return;
    busy = false; reason = ""; mode = ""; reading = undefined; dropAhead(); db.set("progress",progress);
    tally.end(failure ? "中断" : halted ? "暂停" : "完成", failure ? cause(failure) : halted ? message : "", kind === "full" ? db.stats().counts : undefined);
    round = undefined;
    if (db.revision !== before) rpc.notify("updated");
    if (again && !halted && !(progress.trial && progress.last)) { again = false; setTimeout(() => { if (generation === epoch && !busy) run(dirtyAll ? "full" : nextMode()); }, 1000); }
  });
}

function stop() {
  if (busy) round?.end("取消");
  round = undefined;
  generation++; resets++;
  // 中断时先把正在核对的路径交还队列。旧异步任务的 finally 可能晚于下一轮任务。
  if (taken.length) {
    for (const key of taken) dirty.add(key);
    taken = [];
  }
  for (const [k,v] of searches) searches.set(k,v+1);
  snapshots.clear(); rememberOrder();
  job?.abort(); busy = false; reason = ""; mode = ""; reading = undefined; dropAhead();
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
  const value = await rpc.call<{files:Source[];next:[number,string]|null;now:number;journal?:string}>("manifest",[{root,since,after}],signal);
  if (!Array.isArray(value.files) || value.files.length>200 || !value.files.every(f=>f.key.startsWith(root)) ||
      typeof value.now !== "number" || value.next !== null && (!Array.isArray(value.next) || typeof value.next[1] !== "string" ||
        !value.next[1].startsWith(root) || typeof value.next[0] !== "number" || value.next[0] < since))
    throw new Error("清单无效");
  return value;
}

type Change = { key:string; to?:string; seq?:number };
const cursorValid = (s:unknown):s is string => typeof s === "string" && /^(?:0|[1-9]\d{0,15}\.[a-f0-9]{16})$/.test(s);
/** 只跟随服务端确认的整目录移动。保留排除项；目标被全局排除时不扩大分析范围。 */
function followFolder(from:string, to:string, seq?:number) {
  const p = settings!;
  const move = (path:string) => path.startsWith(from) ? to + path.slice(from.length) : path;
  const alreadyBound = (b:Base) => seq!==undefined && b.boundAfter!==undefined && seq<=b.boundAfter;
  const roots = p.roots.map(path=>bases.some(b=>alreadyBound(b) && b.folders.includes(path)) ? path : move(path));
  const exclude = [...new Set(p.exclude.map(move))];
  const next = bases.map(b => {
    if (alreadyBound(b)) return b;
    const moved = b.folders.map(move);
    const omitted = b.exclude.map(move).filter(x => moved.some(r => x.startsWith(r)));
    // 移到该库已有的排除项下时不能取消用户的排除，也不能卡住后面的变更。
    if (moved.some(r=>omitted.some(x=>r.startsWith(x)))) return b;
    for (let i=0;i<moved.length;i++) {
      if (moved[i] !== b.folders[i] && covered(p,b.folders[i]) && !exclude.some(x => moved[i].startsWith(x))
          && !roots.some(r => moved[i].startsWith(r)) && roots.length<32) roots.push(moved[i]);
    }
    return { ...b, ...folders(moved,omitted) };
  });
  const allowedRoots = roots.filter(r=>!exclude.some(x=>r.startsWith(x)));
  const nextPolicy = allowedRoots.length ? policy({...p,roots:allowedRoots,exclude}) : p;
  if (JSON.stringify(bases) === JSON.stringify(next) && JSON.stringify(nextPolicy) === JSON.stringify(p)) return false;
  bases = next; settings = nextPolicy;
  return true;
}

/** 先在同一事务保存游标、目录定义和待核对路径，再做耗时的分析。中断时仍能从 dirty 继续。 */
async function syncJournal(epoch:number, signal:AbortSignal) {
  let cursor = db.get<string>("journal"), restart = false;
  while (cursor && current(epoch)) {
    const page = await rpc.call<{journal?:string;changes?:Change[];more?:boolean;reset?:boolean}>(
      "manifest",[{root:"",since:1e10,journal:cursor}],signal);
    if (!current(epoch)) return false;
    if (page.journal === undefined) { db.set("journal",null); return true; } // 旧服务器
    if (!cursorValid(page.journal) || !Array.isArray(page.changes) || page.changes.length>200 ||
        page.more && (!page.changes.length || page.journal===cursor)) throw new Error("变更清单无效");
    const previousPolicy = settings!, previousBases = bases, paths = new Set<string>();
    let moved = false;
    try {
      for (const {key,to,seq} of page.changes) {
        if (!key || !normalPath(key)) continue;
        if (to !== undefined) {
          if (!key.endsWith("/") || !normalPath(to) || !to.endsWith("/") || to.startsWith(key)) throw new Error("变更清单无效");
          moved = followFolder(key,to,seq) || moved;
        } else if (covered(settings,key)) {
          paths.add(key);
          for (const other of companions(key)) paths.add(other);
        }
      }
      db.batch(()=>{
        if (page.reset) {
          metrics.reset++;
          bases = bases.map(({boundAfter:_,...base})=>base);
          db.setBases(bases,true);
        }
        if (moved) { db.setBases(bases,true); db.set("policy",settings); }
        mark(paths, !!page.reset || moved);
        db.set("journal",page.journal);
      });
    } catch (error) { settings = previousPolicy; bases = previousBases; throw error; }
    if (moved) {
      snapshots.clear(); rememberOrder(); resets++;
      for (const [key,id] of searches) searches.set(key,id+1);
      rpc.notify("scopeChanged");
    }
    restart ||= moved || !!page.reset || dirtyAll;
    if (!page.more) break;
    cursor = page.journal;
  }
  return restart;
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
        } else local.push(file);
      }
      const found = local.length ? await rpc.call<boolean[]>("probe",[local]) : [];
      local.forEach((file,i) => { if (!found[i]) return; if (file.kind==="image" && !ready && !(p.ocr && able("ocr"))) model++; else available++; });
      cursor = batch.cursor ?? "";
    } while (cursor);
  }
  if (resets===epoch && previews===id) expected = {roots:JSON.stringify(p.roots),total:scanned};
  return {available, scanned, eligible, extraBytes, model, unsupported};
}

/** 超过 32 MiB 的文档由解析窗口按范围读取：先用本机副本，没有时才按知识库的设置下载到主进程内存。本机的文件不限大小。 */
const STREAMED = new Set<Source["kind"]>(["pdf","document","spreadsheet","presentation","epub","snapshot","archive"]);
const streamed = (f:Source) => STREAMED.has(f.kind) && f.size > WHOLE_LIMIT;
/** 超过这个大小的纯文本按块读取。 */
const TEXT_WHOLE = 8 * 1024**2, SLICE = 4;
/** 读得慢的文件排在其他文件后面，不让它们挡住整个目录。 */
const slow = (f:Source) => streamed(f) || f.kind === "text" && f.size > TEXT_WHOLE;
/** 等待识别的扫描页超过这么多时，同样排到后面。 */
const SLOW_PAGES = 100;
/** 这一轮推迟的文件；undefined 表示现在就处理，不再推迟。 */
let postponed: Set<string> | undefined;
/** 正在读的长文档读到了哪里，供状态显示。 */
let reading: { done:number; total:number } | undefined;
const magic = (b:Uint8Array, text:string, at=0) => Buffer.from(b.buffer,b.byteOffset,b.byteLength).subarray(at,at+text.length).toString("latin1") === text;
/** 解析器支持的格式；其他格式（RAR、苹果 iWork 等）标记为不支持，不再重试。Office 三类按内容判断，扩展名写错的也能读。 */
function parsable(kind:Source["kind"], b:Uint8Array) {
  if (kind === "pdf") return magic(b,"%PDF");
  if (kind === "archive") return magic(b,"PK") || magic(b,"ustar",257);
  if (magic(b,"PK\x03\x04")) return true;
  // 旧版 Office 与 WPS 是复合文档；还有 RTF，以及内容其实是网页或 XML 的 .doc、.xls。
  return (kind === "document" || kind === "spreadsheet" || kind === "presentation") && (magic(b,"\xd0\xcf\x11\xe0") || /^(?:\xef\xbb\xbf|\xff\xfe)?[\s\0]*(?:\{\0?\\|<)/.test(Buffer.from(b.buffer,b.byteOffset,Math.min(b.byteLength,512)).toString("latin1")));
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
  /** 文档和文本的原件。返回 undefined 时改为按块读取本机副本；较大的只有本机没有、又允许下载时才取到内存，正文与页面识别共用一份。 */
  const original = async () => slow(f) && (!download || (await rpc.call<boolean[]>("probe",[[{...f,original:true}]],signal))[0]) ? undefined : input(true);
  try {
    for (const a of needed) {
      signal.throwIfAborted();
      const at = performance.now();
      try { out[a] = await analyzer(a); if (out[a]!.state === "failed") round?.failed(a,f,trouble || "没有结果"); }
      catch (error) {
        if (signal.aborted) throw error;
        const why = error instanceof Error ? error.message : "";
        if (why==="额度不足") throw error;
        round?.failed(a,f,cause(error));
        // 识别程序被关闭（安装、卸载模型或改设置）不是文件的问题，不计入失败次数。
        const state = why === "文件超过本机分析上限" ? "large" : why === "请下载并校验模型" ? "model" : why === "已停止" ? "waiting" : "failed";
        out[a] = { state, reason:state!=="failed" ? undefined : why==="下载失败" ? "network" :
          why==="原件版本已变化" ? "changed" : why==="原件读取未授权" ? "access" : "analysis" };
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
      return missed && !parts.length ? { state:"failed",reason:"network" }
        : { state: partial || missed ? "partial" : "ready", parts, more:missed, reason:missed ? "network" : partial ? "limit" : undefined };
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
      const small = f.size > READ_LIMIT ? f.grid ? await input(false).catch(() => null) : null : await input(false);
      type Vec = Float32Array | {unsupported:true};
      let vec = small ? await rpc.call<Vec>("process",["image",ref(small),p.threads],signal)
        : f.size > READ_LIMIT ? await rpc.call<Vec | null>("picture",["image",f,p.threads],signal) : null;
      const fetched = !vec && !small && download ? await input(true) : null;
      if (fetched) vec = await rpc.call<Vec>("process",["image",ref(fetched),p.threads],signal);
      if (!vec) return { state:"waiting" };
      return vec instanceof Float32Array ? { state:"ready", vec } : { state:"unsupported" };
    }
    if (a === "ocr" && f.kind === "image") {
      // 很大的图片先按块读取本机的一份，没有又允许下载时才取到内存。
      let result = f.size > READ_LIMIT ? await rpc.call<Ocr | null>("picture",["ocr",f,p.threads],signal) : null;
      const bytes = result || f.size > READ_LIMIT && !download ? null : await input(true);
      if (bytes) result = await rpc.call<Ocr>("process",["ocr",ref(bytes),p.threads],signal);
      if (!result) return { state:"waiting" };
      const { engine } = result;
      measured = { megapixels:result.megapixels };
      if (result.unsupported) return unreadable(engine);
      return Array.isArray(result.items) ? { state:"ready", parts:ocrParts(result), engine } : { state:"failed", engine };
    }
    if (a === "ocr") {
      // 每批渲染少量页面，按实际完成的页码续做。非连续的失败页不会被游标跳过。
      const text = db.stored(f,"text"), blank = out.text?.blank ?? text?.blank;
      // 正文还没读完，扫描页也还不全。
      if (out.text?.more || !out.text && text?.long?.open) return { state:"waiting" };
      if (!blank) return { state: out.text?.state === "unsupported" || out.text?.state === "large" ? out.text.state : "waiting" };
      if (!blank.length) return { state:"ready", parts:[] };
      const wanted = new Set(blank), long = !!(out.text ? out.text.long : text?.long), before = db.stored(f,"ocr");
      // 正文改成整份保存后，以前分卷存的识别结果接不上，重新识别。
      const saved = before?.long && !long ? undefined : before;
      let parts = (saved?.parts ?? []).filter(x=>x.page && wanted.has(x.page));
      const done = new Set((saved?.done ?? parts.map(x=>x.page!)).filter(n=>wanted.has(n)));
      const remaining = blank.filter(n=>!done.has(n));
      if (postponed && remaining.length > SLOW_PAGES) { postponed.add(f.key); return { state:"waiting" }; }
      const bytes = await original();
      if (bytes === null || bytes instanceof Uint8Array) return { state:"waiting" };
      let engine:string|undefined, from = long ? saved?.long?.dir.length ?? 0 : 0;
      const result = (more:boolean, reason?:Outcome["reason"]):Outcome => {
        const base = { state:(more || reason ? "partial" : "ready") as Outcome["state"], more, reason, engine, done:[...done] };
        parts.sort((x,y)=>x.page!-y.page!);
        if (!long) return { ...base, parts };
        // 很长的文档每次只追加新识别的几页，不重写前面的。
        const items = parts.length ? [{ parts, range:{ page:[parts[0].page!,parts.at(-1)!.page!] as [number,number], chars:parts.reduce((n,x)=>n+x.text.length,0) } }] : [];
        const value:Outcome = { ...base, long:{ from, items, open:more } };
        from += items.length; parts = [];
        return value;
      };
      const batchSize = 16;
      for (let i=0;i<remaining.length;i+=batchSize) {
        signal.throwIfAborted();
        const batch = remaining.slice(i,i+batchSize);
        const pages = await rpc.call<(Ocr & {page:number})[] | {unsupported:true} | null>("ocrPages",[bytes?.handle ?? f,batch,p.threads],signal);
        if (!pages) return { state:"waiting" };
        if (!Array.isArray(pages)) return unreadable((pages as Ocr).engine);
        for (const page of pages) {
          if (!batch.includes(page.page) || done.has(page.page) || !Array.isArray(page.items)) continue;
          engine ??= page.engine;
          for (const part of ocrParts(page,page.page)) parts.push(part);
          done.add(page.page);
        }
        reading = { done:done.size, total:wanted.size };
        if (i+batch.length >= remaining.length) break;
        await checkpoint({...out,ocr:result(true)});
        // 正文与空白页清单已在首次检查点提交，后续批次只替换 OCR 结果。
        delete out.text;
        const pressure = await rpc.call<string>("pressure",[p.battery]);
        if (pressure) { message=pressure; halted=true; return result(true); }
      }
      if (!done.size) return {state:"failed",reason:"recognition",engine};
      return done.size===wanted.size ? result(false) : result(true,"recognition");
    }
    // 正文
    const bytes = await original();
    if (bytes === null) return { state:"waiting" };
    if (bytes && f.kind !== "text" && !parsable(f.kind, head(bytes))) { round?.done(a,"unsupported "+f.kind+" 格式不支持或已加密"); return { state:"unsupported" }; }
    return f.kind === "text" ? plainText(bytes) : extracted(bytes);
  }

  /** 核对文件没有变化后保存到目前为止的结果。中途退出时从这里继续。 */
  async function checkpoint(outcomes:Partial<Record<Analyzer,Outcome>>) {
    const fresh = (await page("","",[f.key],signal)).files[0];
    signal.throwIfAborted();
    if (!fresh || revision(fresh)!==revision(f)) throw new Error("原件版本已变化");
    db.batch(()=>{
      db.record(p,f,progress.seen,outcomes);
      if (db.over(p.cap*1024**2)) throw new Error("额度不足");
    });
  }

  /**
   * 把依次读出的文字变成结果。不长的整份返回；超过 WHOLE 的分卷，每隔几秒把完整的几卷存下来，暂停、退出后不用重读。
   * skip 是上次已经存好的卷数：不能从中间开始的格式重新读一遍，跳过这几卷。seek 表示已经从断开处开始，不需要跳过。
   */
  function collector(unit:"page"|"chapter"|undefined, resumed:{volumes:number;seek:boolean;read?:number}|undefined, details:()=>Pick<Outcome,"blank"|"bad"> & {read?:number;total?:number;style?:unknown}) {
    const splitter = new Splitter(unit,f.kind==="pdf");
    let whole:{parts:Part[];place?:number}[] | undefined = resumed ? undefined : [], pieces = 0, chars = 0;
    // 存下的几卷覆盖到哪一页，续读从它的下一页开始。
    let covered = resumed?.read ?? 0;
    let from = resumed?.volumes ?? 0, skip = resumed && !resumed.seek ? resumed.volumes : 0, at = performance.now();
    const fresh = () => { const n = Math.min(skip,splitter.ready.length); splitter.ready.splice(0,n); skip -= n; return splitter.ready; };
    const outcome = (items:Volume[], open:boolean, more = open):Outcome => {
      const { blank, bad, total, style } = details();
      covered = items.at(-1)?.range.page?.[1] ?? covered;
      const value:Outcome = { state:open || bad?.length ? "partial" : "ready", more, blank, bad, long:{ from, items, open, ...(total ? { read:covered, total, style } : {}) } };
      from += items.length;
      return value;
    };
    return {
      add(parts:Part[], place?:number) {
        if (!whole) { splitter.add(parts,place); return; }
        whole.push({parts,place}); pieces += parts.length;
        for (const part of parts) chars += part.text.length;
        if (pieces > WHOLE.parts || chars > WHOLE.chars) this.split();
      },
      /** 开始分卷。 */
      split() { const list = whole; whole = undefined; for (const item of list ?? []) splitter.add(item.parts,item.place); },
      /** 每批之后调用：保存完整的几卷，并在暂停条件出现时停下。返回结果表示停在这里。 */
      async pause():Promise<Outcome | undefined> {
        if (foreground || performance.now()<idleAt) await yieldToSearch(signal);
        if (whole) return;
        const items = fresh(), { read, total } = details();
        if (total) reading = { done:read ?? 0, total };
        if (items.length && (items.length >= 8 || performance.now()-at >= 3000)) {
          await checkpoint({ text:outcome(items.splice(0),true) });
          at = performance.now();
        }
        const pressure = await rpc.call<string>("pressure",[p.battery]);
        if (!pressure) return;
        message = pressure; halted = true;
        // 不完整的一卷丢掉，下次从它的开头读。一卷都没有存下时按没有读过处理。
        return from || items.length ? outcome(items.splice(0),true) : { state:"waiting" };
      },
      end():Outcome {
        const { blank, bad } = details();
        if (whole) return { state:bad?.length ? "partial" : "ready", parts:whole.flatMap(item=>item.parts), blank, bad };
        splitter.end();
        const items = fresh();
        // 上次存下的比这次读到的还多，说明前后不一致，从头再来。
        if (skip) { from = 0; throw new Error("解析中断"); }
        return outcome(items.splice(0),false);
      },
    };
  }

  /** 纯文本。较大的按块解码，先通读一遍确定编码，再切分。 */
  async function plainText(bytes?:Input):Promise<Outcome> {
    if (bytes && !(bytes instanceof Uint8Array)) return { state:"failed" };
    if (bytes && bytes.length <= TEXT_WHOLE) {
      try {
        const parts = splitText(decode(bytes));
        if (parts.length <= WHOLE.parts && parts.reduce((n,x)=>n+x.text.length,0) <= WHOLE.chars) return { state:"ready", parts };
      } catch { return { state:"unsupported" }; }
    }
    let missing = false;
    const slices = async function* () {
      for (let at = 0; at*1024**2 < f.size; at += SLICE) {
        signal.throwIfAborted();
        const part = bytes ? bytes.subarray(at*1024**2,(at+SLICE)*1024**2) : await rpc.call<Uint8Array | null>("slice",[f,at],signal);
        if (!part) { missing = true; return; }
        yield part;
        await yieldTurn();
      }
    };
    const encoding = async () => {
      let names:string[] | undefined;
      const decoders = new Map<string,TextDecoder>();
      for await (const part of slices()) {
        names ??= part[0] === 0xff && part[1] === 0xfe ? ["utf-16le"] : part[0] === 0xfe && part[1] === 0xff ? ["utf-16be"] : ["utf-8","gb18030"];
        for (const name of [...names]) {
          if (!decoders.has(name)) decoders.set(name,new TextDecoder(name,{fatal:true}));
          try { if (decoders.get(name)!.decode(part,{stream:true}).includes("\0")) return undefined; }
          catch { names = names.filter(x=>x!==name); }
        }
        if (!names.length) return undefined;
        if (foreground || performance.now()<idleAt) await yieldToSearch(signal);
      }
      return names?.find(name=>{ try { decoders.get(name)!.decode(); return true; } catch { return false; } });
    };
    const name = await encoding();
    if (missing) return { state:"waiting" };
    if (!name) return { state:"unsupported" };
    const resumed = db.resume(f), parts = collector(undefined,resumed && { volumes:resumed.volumes, seek:false },() => ({}));
    const decoder = new TextDecoder(name);
    let rest = "", line = 0;
    const take = (text:string) => {
      parts.add(splitText(text,undefined,undefined,line));
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n",i+1)) line++;
    };
    for await (const part of slices()) {
      rest += decoder.decode(part,{stream:true});
      // 只处理完整的行；一直没有换行时（压缩过的 JSON）按长度断开。
      const cut = rest.lastIndexOf("\n")+1 || (rest.length > 8*1024**2 ? rest.length : 0);
      if (cut) { take(rest.slice(0,cut)); rest = rest.slice(cut); }
      const stopped = await parts.pause();
      if (stopped) return stopped;
    }
    if (missing) return { state:"waiting" };
    take(rest+decoder.decode());
    return parts.end();
  }

  /** 文档的文字由解析窗口分批交回，读一批存一批。 */
  async function extracted(bytes?:Input):Promise<Outcome> {
    type Batches = { pages:string[]; at?:number[]; blank?:number[]; bad?:number[]; partial?:boolean; total?:number; style?:unknown; next?:number };
    const resumed = db.resume(f), seek = f.kind === "pdf" && !!resumed, resume = seek ? { from:resumed!.read+1, style:resumed!.style } : undefined;
    const unit = f.kind === "document" || f.kind === "snapshot" || f.kind === "archive" ? undefined : f.kind === "epub" ? "chapter" as const : "page" as const;
    const blank = seek ? resumed!.blank.filter(n=>n<=resumed!.read) : [], bad = seek ? resumed!.bad.filter(n=>n<=resumed!.read) : [];
    let total:number|undefined, style:unknown, read = seek ? resumed!.read : 0, partial = false, next:number|undefined;
    const parts = collector(unit,resumed && { volumes:resumed.volumes, seek, read },() => ({ blank:[...blank], bad:[...bad], ...(f.kind==="pdf" ? { read, total, style } : {}) }));
    const lines = new Map<number,number>();
    try {
      let doc = await rpc.call<Batches | {unsupported:true;reason?:string} | null>(...(bytes ? ["process",[f.kind,ref(bytes),p.threads,resume]] : ["document",[f,resume]]) as [string,unknown[]],signal);
      for (;;) {
        if (!doc) return { state:"waiting" };
        if ("unsupported" in doc) { round?.done("text","unsupported "+f.kind+" "+(doc.reason ?? "无法解析")); return { state:"unsupported" }; }
        next = doc.next; total ??= doc.total; style ??= doc.style; partial ||= !!doc.partial;
        blank.push(...doc.blank ?? []); bad.push(...doc.bad ?? []);
        if ((total ?? 0) > WHOLE.pages) parts.split();
        for (const [i,text] of doc.pages.entries()) {
          const at = doc.at?.[i] ?? i, from = lines.get(at) ?? 0;
          lines.set(at,from+(text.match(/\n/g)?.length ?? 0));
          // 幻灯片、工作表按页记位置；Word 没有固定页码，按段落序号；网页快照和归档目录没有可用的位置。
          const found = splitText(text,undefined,unit ? at+1 : undefined,from);
          if (unit === "chapter") for (const x of found) { x.chapter = x.page; x.page = undefined; }
          else if (!unit && (f.kind !== "document" || at)) for (const x of found) x.line = undefined;
          parts.add(found,unit ? at+1 : undefined);
          read = at+1;
        }
        if (!next) break;
        const stopped = await parts.pause();
        if (stopped) return stopped;
        doc = await rpc.call<Batches>("more",[next],signal);
      }
      const value = parts.end();
      return partial && value.state === "ready" ? { ...value, state:"partial" } : value;
    } finally { if (next) rpc.notify("leave",next); reading = undefined; }
  }
}

/** 一批文件：先分析，再统一核对清单版本并在同一事务里提交。核验与提交之间不跨异步边界。 */
async function processBatch(p:Policy, files:Source[], seen:string, epoch:number, signal:AbortSignal, counts:{skipped:number;reused:number;processed:number}) {
  if (foreground || performance.now()<idleAt) await yieldToSearch(signal);
  if (!current(epoch)) return false;
  const space = statfsSync(workerData.file);
  if (space.bavail * space.bsize < 2*1024**3 || db.over(p.cap*1024**2)) throw new Error("额度不足");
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
    if (postponed && slow(file)) { postponed.add(file.key); kept.push(file); continue; }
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
    if (halted || bytes >= 4*1024**2 || performance.now()-started >= 5000) break;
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
    if (db.over(p.cap*1024**2)) throw new Error("额度不足");
  });
  if (changed.length) mark(changed);
  counts.reused += kept.length; counts.processed += pending.length;
  metrics.reused+=kept.length; metrics.processed+=pending.length;
  if (round) {
    round.reused += kept.length; round.processed += pending.length;
    for (const {outcomes} of pending) for (const [a,o] of Object.entries(outcomes)) {
      round.done(a,o!.state);
      if (o?.reason && Object.hasOwn(metrics.reasons,o.reason)) metrics.reasons[o.reason]++;
    }
    round.tick();
  }
  return halted ? false : handled;
}

/** 其他文件都处理完以后，再读很大的文件和页数很多的扫描件。中途停下时它们仍标为待处理，下次更新接着读。 */
async function catchUp(p:Policy, epoch:number, signal:AbortSignal) {
  const keys = [...postponed ?? []], finished = message;
  postponed = undefined;
  if (!keys.length) return true;
  mode = "delta";
  const counts = {skipped:0,reused:0,processed:0};
  for (const key of keys) {
    const { files } = await page("","",[key],signal);
    if (!current(epoch) || files.length && await processBatch(p,files,progress.seen,epoch,signal,counts) === false) return false;
    reading = undefined;
    await yieldTurn();
  }
  message = finished;
  return current(epoch);
}

/** 为知识库的内容计算含义向量。模型没有安装时跳过，按关键词查找不受影响。 */
async function meaning(p:Policy, epoch:number) {
  const finished = message, selection = bases;
  if (!bases.length || !await rpc.call<boolean>("ready",["meaning"]) || !current(epoch)) return;
  if (selection !== bases) return;
  const queue = db.meaningQueue(p,bases);
  if (!queue.length) return;
  mode = "meaning"; message = ""; meaningLeft = queue.length;
  metrics.meaningTotal=queue.length; metrics.meaningDone=metrics.meaningFailed=0;
  const started = performance.now(); let failed = 0;
  meaningSample = { start:started, total:meaningLeft };
  let checked = -Infinity, failures = 0;
  next: for (const {cid,file} of queue) {
    const volumes = db.meaningVolumes(p,file,cid);
    // 全部卷都算过，只差登记。
    if (!volumes.length) db.finishMeaning(cid);
    for (const [n,volume] of volumes.entries()) {
      const vecs:Float32Array[] = [];
      for (const text of db.meaningTexts(p,file,volume)) {
        if (foreground || performance.now()<idleAt) await yieldToSearch(job!.signal);
        if (!current(epoch) || selection!==bases) return;
        if (performance.now()-checked >= 500) {
          checked = performance.now();
          const pressure = await rpc.call<string>("pressure",[p.battery]);
          if (!current(epoch)) return;
          if (pressure) { message = pressure; halted = true; return; }
          if (db.over(p.cap*1024**2)) throw new Error("额度不足");
        }
        try { vecs.push(await rpc.call<Float32Array>("process",["meaning",text,p.threads])); failures = 0; }
        catch (error) {
          if (!current(epoch)) return;
          // 个别文件算不出来时跳过它，下次再试；接连失败说明模型不可用，整个停下。
          metrics.meaningFailed++;
          if (++failures >= 3) throw error;
          meaningLeft--; failed++;
          continue next;
        }
        if (!current(epoch) || selection !== bases) return;
      }
      if (selection !== bases || !current(epoch)) return;
      // 很长的文档算完一卷保存一卷，中断后不用重算。
      db.saveMeaning(cid,vecs,volume,n===volumes.length-1);
    }
    meaningLeft--; metrics.meaningDone++;
  }
  message = finished;
  log(failed ? "warn" : "info","含义分析完成",{ files:queue.length, failed, ms:Math.round(performance.now()-started) });
}
let meaningLeft = 0;

/** 每天核对一次回收站里文件的结果，发现其他设备上的永久删除和到期清理。 */
const PARKED_CHECK = 24 * 3600_000;
/** 从索引里消失的文件：还在回收站就留住结果，等待还原，否则清掉。连不上时留到下次，这期间不会被搜到。 */
async function verifyParked(epoch:number, signal:AbortSignal) {
  const before = Date.now() - PARKED_CHECK, id = (f:{source:string;etag:string;size:number}) => JSON.stringify([f.source,f.etag,f.size]);
  try {
    while (current(epoch)) {
      const rows = db.parkedDue(before);
      if (!rows.length) return;
      const { trashed } = await rpc.call<{trashed?:{source:string;etag:string;size:number}[]}>("manifest",[{root:"",trashed:[...new Set(rows.map(r=>r.etag))]}],signal);
      if (!current(epoch)) return;
      // 旧服务器不支持查询，无法知道什么时候永久删除，所以不保留。
      const found = new Set((Array.isArray(trashed) ? trashed : []).map(id)), kept = rows.filter(r=>found.has(id(r))), gone = rows.filter(r=>!found.has(id(r)));
      db.settleParked(kept.map(r=>r.id),gone.map(r=>r.id));
      await yieldTurn();
    }
  } catch (error) { if (current(epoch)) log("warn","没能核对回收站，稍后再试",{ reason:cause(error) }); }
}

/** 返回 true 表示正常完成，可以接着计算含义向量；暂停或条件不满足时不返回值。 */
async function scan(p:Policy, epoch:number, signal:AbortSignal) {
  const state = progress;
  sample = { start:performance.now(), scanned:state.scanned };
  if (!state.started) {
    // 用服务器时间记下本轮起点，完成后增量处理从这里接上。
    const start = await changes(p.roots[0], 1e10, null, signal);
    if (!current(epoch)) return;
    state.started = start.now;
    if (!state.trial && cursorValid(start.journal) && !db.get("journal")) db.set("journal", start.journal);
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
    expected = {roots:JSON.stringify(p.roots),total:state.scanned};
    db.batch(()=>db.pruneMeanings(bases));
    // 核对期间的移动、删除可能落在已经走过的部分，接着处理。
    if (dirty.size || dirtyAll) again = true;
    db.set("versions", JSON.stringify(VERSIONS)); db.set("engines", db.engines);
    db.set("delta",{ since:Math.max(0,(state.started ?? 0) - 5), last:Date.now() } satisfies Delta);
  }
  state.last = Date.now();
  if (!state.trial) { lastFull=state.last; db.set("last-full",lastFull); }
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
  const gone = new Set<string>(), absent:number[] = [];
  const model = await rpc.call<boolean>("ready");
  // 每页最多 200 条。先写新引用，再撤下所有范围中消失的旧路径，跨目录移动仍可继承标签。
  const take = async (files:Source[])=>{
    const work:Source[] = [];
    db.batch(()=>{
      for (const file of files) {
        if (!allowed(p,file)) continue;
        if (db.plan(p,file,model).length) work.push(file);
        else { db.record(p,file,progress.seen); counts.reused++; metrics.reused++; }
      }
    });
    for (let i=0; i<work.length;) {
      const handled = await processBatch(p,work.slice(i,i+32),progress.seen,epoch,signal,counts);
      if (handled===false || !current(epoch)) return false;
      i+=Math.max(1,handled+counts.skipped);
      counts.skipped=0;
    }
    return true;
  };
  const files = list.filter(k=>k && !k.endsWith("/"));
  for (let i=0;i<files.length;i+=200) {
    const keys=files.slice(i,i+200),found=(await page("","",keys,signal)).files;
    if (!current(epoch) || !await take(found)) return false;
    const present=new Set(found.filter(f=>allowed(p,f)).map(f=>f.key));
    for (const key of keys) if (!present.has(key)) gone.add(key);
  }
  const scopes = [...new Set(list.filter(k => k.endsWith("/") || !k).flatMap(f => p.roots.flatMap(r => f.startsWith(r) ? [f] : r.startsWith(f) ? [r] : [])))];
  for (const root of scopes.filter(f => !scopes.some(o => o !== f && f.startsWith(o)))) {
    const present=new Set<number>();
    let cursor="";
    do {
      const batch=await page(root,cursor,undefined,signal);
      if (!current(epoch) || !await take(batch.files)) return false;
      const included=batch.files.filter(f=>allowed(p,f));
      db.rememberPresent(included,present);
      for (const file of included) gone.delete(file.key);
      cursor=batch.cursor ?? "";
      await yieldTurn();
      if (!current(epoch)) return false;
    } while (cursor);
    const missing=await db.absentUnder(root,present,()=>!current(epoch));
    for (const id of missing) absent.push(id);
  }
  // 只在完整读完全部范围后删除。中途退出时原 dirty 已在磁盘，下一轮会从头核对。
  if (!current(epoch)) return false;
  db.forget([...gone]);
  for (let i=0;i<absent.length;i+=256) {
    if (!current(epoch)) return false;
    db.forgetRows(absent.slice(i,i+256));
    await yieldTurn();
  }
  return current(epoch);
}

/** 增量处理：服务器上新建或覆盖的文件，以及等待本机内容、等待模型的文件。 */
async function delta(p:Policy, epoch:number, signal:AbortSignal) {
  const previous = db.get<Delta>("delta") ?? { since:0, last:0 };
  const counts = {skipped:0,reused:0,processed:0};
  let now = 0;
  const beside = new Set<string>();
  const due = db.due();
  if (due.length) mark(due);
  if (!await reconcile(p,epoch,signal,counts)) return;
  for (const root of db.get("journal") ? [] : p.roots) {
    let after: [number,string] | null = null;
    do {
      const batch = await changes(root, previous.since, after, signal);
      if (!current(epoch)) return;
      if (cursorValid(batch.journal)) {
        // 已有索引首次遇到支持变更序号的服务端。先做一次完整核对，保留旧分析。
        db.batch(()=>{ db.set("journal",batch.journal); mark([],true); });
        again = true;
        return;
      }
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

/** 下载后能得到文字或画面特征的文件，不看大小。视频不下载，存在本机时才分析。 */
function useful(p:Policy, f:Source, model:boolean) {
  if (!f.size || f.kind === "video") return false;
  if (f.kind === "image") return p.ocr === true && able("ocr") || model;
  if (f.kind === "audio") return p.speech === true && able("speech");
  return true;
}
/** 刚在这台电脑上保存的小文本：内容本来就出自本机，取回内存分析，编辑后不会从搜索结果里消失。 */
const written = new Set<string>();
/** 能不能自动下载。上限由各个知识库决定，文件属于几个知识库时按最大的算；读取当前的 bases，调整后正在进行的一轮也马上按新的判断。 */
const fetches = (p:Policy, f:Source, model:boolean) => f.kind === "text" && f.size > 0 && f.size <= 1024**2 && written.has(f.key) || useful(p,f,model) && bases.some(b => b.origin === "fetch" && f.size <= fetchLimit(b) && inside(b,f.key));
const covered = (p:Policy|undefined, folder:string) => !!p && p.roots.some(r => folder.startsWith(r)) && !p.exclude.some(x => folder.startsWith(x));

function knowledge() {
  const counts = settings ? db.baseCounts(settings,bases) : {}, samples = settings ? db.baseSamples(settings,bases) : {};
  const coverage = settings ? db.baseCoverage(settings,bases) : {}, over = settings ? db.baseOver(settings,bases) : {};
  // downloadLimit 只给旧界面显示，新界面用每个知识库的 limit。
  return { versionedRedo:true, downloadLimit:FETCH_DEFAULT*1024**2, bases:bases.map(b => ({ ...b, limit:fetchLimit(b)/1024**2, over:b.origin === "fetch" ? over[b.id] : 0, revision:db.revision, coverage:coverage[b.id], counts:counts[b.id] ?? {}, recent:(samples[b.id] ?? []).map(f => ({ key:f.key, etag:f.etag, kind:f.kind, modified:f.modified })), uncovered:b.folders.filter(f => !covered(settings,f)) })),
    kinds:settings?.kinds, ocr:settings?.ocr, busy, paused:db.get("paused") === true, meaningLeft:mode === "meaning" ? meaningLeft : 0, message:message || (db.get("paused") ? "已暂停" : "") };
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
  settings = next; db.set("policy",next); progress = initial(); db.set("progress",progress);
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
  const libraries = bases.filter(b=>inside(b,value)).map(b=>b.name);
  const canCheck = scope==="in";
  if (!entry || !allowed(p,entry.file)) return { ...out, libraries, canCheck };
  const {file,cid,state} = entry;
  return { ...out, libraries, canCheck, kind:file.kind, etag:file.etag, state, steps:db.steps(p,file,cid),
    readable:db.hasText(visibleAnalyzers(p),cid,file), ocr:p.ocr, speech:p.speech, assets:p.assets, message };
}
/** 仅用户主动检查时取一次普通空间清单，不下载原件，也不在状态轮询时联网。 */
async function checkVersion(value:unknown) {
  const {key,etag} = (value ?? {}) as {key:string;etag:string};
  const p = settings, epoch = resets;
  if (!key || !normalPath(key) || key.endsWith("/") || typeof etag!=="string") throw new Error("路径无效");
  if (!p || !p.roots.some(r=>key.startsWith(r)) || p.exclude.some(r=>key.startsWith(r))) throw new Error("文件不在分析范围内");
  const [file] = (await page("","",[key])).files;
  if (epoch!==resets || settings!==p) throw new Error("分析范围已变化，请重新检查");
  if (!file) return "云端未找到此文件，请确认是否已移动、删除或失去访问权限。";
  if (!kinds.includes(file.kind)) return "此文件格式暂不支持内容分析，可在全部文件中按名称查找。";
  if (!p.kinds.includes(file.kind)) return "索引设置已排除此文件类型，请在分析范围中重新选中。";
  const entry = db.lookup(key);
  if (file.etag!==etag) return "云端文件已更新，请刷新文件列表后再打开。";
  if (!entry) return "云端文件在分析范围内，尚未收录。可在索引设置中核对目录。";
  if (revision(entry.file)!==revision(file)) return "原件或附件有变化，请在索引设置中核对目录后再查找。";
  return "已核对，云端与本机索引记录的文件版本一致。";
}
function include(value:unknown) {
  if (typeof value !== "string" || !normalPath(value) || value && !value.endsWith("/")) throw new Error("请选择普通文件夹");
  const next = widened([value]);
  if (next && next !== settings) widen(next);
}
function invalidateKnowledge() {
  for (const [key,id] of searches) if (key.startsWith("kb-") || key==="related") searches.set(key,id+1);
}
/** 保存知识库。新绑定的文件夹只跟随此后发生的移动，不追溯旧目录的历史。 */
async function knowledgeSave(value:unknown) {
  const { list, base } = saveBase(bases,value);
  const next = widened(base.folders);
  const previous = bases.find(b => b.id === base.id);
  if (previous && JSON.stringify([previous.folders,previous.exclude]) === JSON.stringify([base.folders,base.exclude])) {
    if (previous.boundAfter !== undefined) base.boundAfter=previous.boundAfter;
  } else if (db.get("journal")) {
    const before = bases, oldPolicy=settings;
    const head = await changes("",1e10,null);
    if (before!==bases || oldPolicy!==settings) throw new Error("分析范围已变化，请重新选择文件夹");
    if (cursorValid(head.journal)) base.boundAfter=Number(head.journal.split(".")[0]);
  }
  if (base.origin === "keep" && (previous?.origin !== "keep" || JSON.stringify(previous.folders) !== JSON.stringify(base.folders))) {
    if (base.folders.includes("")) throw new Error("整个空间不能设为始终保留，请选择具体文件夹");
    if (base.exclude.length && (value as {confirmKeepAll?:boolean}).confirmKeepAll !== true)
      throw new Error("始终保留会下载排除的子文件夹，请确认后再保存");
  }
  db.setBases(list); bases = list;
  invalidateKnowledge();
  if (next !== settings) {
    widen(next!);
  } else if (!previous || JSON.stringify([previous.origin,previous.folders,previous.exclude]) !== JSON.stringify([base.origin,base.folders,base.exclude])
      || base.origin === "fetch" && fetchLimit(base) > fetchLimit(previous)) {
    // 改为自动下载或调高上限时，等待本机内容的文件现在可以分析了；新加入的文件还要计算含义向量。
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
  const input = value as {folders?:unknown;exclude?:unknown;includeKeep?:boolean};
  const scope = folders(input?.folders, input?.exclude ?? []), epoch = resets, id = ++estimates;
  const p = policy({ roots:scope.folders, exclude:scope.exclude, kinds:settings?.kinds ?? [...kinds], threads:4, cap:2048, assets:settings?.assets === true,
    playback:false, localVideo:false, ocr:settings ? settings.ocr : able("ocr"), speech:settings?.speech, offline:false, battery:false });
  const model = await rpc.call<boolean>("ready");
  const out = { total:0, ready:0, local:0, other:0 };
  // 只在云端的文件按每一档上限各算一次，页面切换上限时不用重新统计。
  const steps = FETCH_LIMITS.map(limit => ({ limit, fetch:0, bytes:0, over:0 }));
  let keepBytes = 0;
  for (const root of p.roots) {
    let cursor = "";
    do {
      const batch = await page(root,cursor);
      if (resets !== epoch || estimates !== id) throw new Error("已取消");
      const need:Source[] = [];
      for (const f of batch.files) {
        if (!normalPath(f.key)) continue;
        // 本机保留规则覆盖整个目录，不能用知识库过滤后的可分析文件大小替代。
        keepBytes += f.size;
        if (p.exclude.some(x => f.key.startsWith(x))) continue;
        out.total++;
        if (!allowed(p,f) || !scanAnalyzers(p,f).length) { out.other++; continue; }
        const entry = db.lookup(f.key);
        if (entry && (entry.state === "ready" || entry.state === "partial") && revision(entry.file) === revision(f)) out.ready++;
        else need.push(f);
      }
      const local = need.length ? await rpc.call<boolean[]>("probe",[need.map(f => ({...f,original:f.kind !== "image"}))]) : [];
      need.forEach((f,i) => {
        if (local[i]) out.local++;
        else if (useful(p,f,model)) for (const step of steps) if (f.size <= fetchLimit(step)) { step.fetch++; step.bytes += f.size; } else step.over++;
        else out.other++;
      });
      cursor = batch.cursor ?? "";
    } while (cursor);
  }
  // 旧界面没有上限可选，按默认的一档显示。
  const { fetch, bytes, over } = steps.find(step => step.limit === FETCH_DEFAULT)!;
  return { ...out, fetch, bytes, over, steps, ...(input.includeKeep ? {keepBytes} : {}) };
}
/** 本次选中的知识库。编号不存在或已删除时不回退到其他范围。 */
function selected(ids:unknown): { p:Policy; list:Base[] } {
  const list = Array.isArray(ids) ? bases.filter(b => ids.includes(b.id)) : [];
  if (!settings || !list.length) throw new Error("请先选择知识库");
  return { p:settings, list };
}
/** 等重排的最长时间。第一次要先载入模型。 */
const RERANK_WAIT = 4000;
async function passages(value:unknown, channel:string) {
  // root：在智能索引的一个范围里查找（助手查询本机内容），不属于任何知识库，也不按意思查找。
  const input = value as {ids?:unknown;root?:unknown;terms?:unknown;question?:unknown;limit?:number;focus?:unknown;exact?:boolean;key?:unknown}, scoped = typeof input?.root === "string";
  const { p, list } = scoped ? within(input.root as string) : selected(input?.ids);
  if (channel==="assistant" && !scoped && Array.isArray(input.focus) && input.focus.length)
    return focused(p,list,input.focus);
  if (!Array.isArray(input.terms) || !input.terms.length || input.terms.length > 8 || !input.terms.every(t => typeof t === "string" && t.length <= 256))
    throw new Error("请输入要查找的内容");
  if (!input.terms.some(t => Array.from((t as string).trim()).length > 1)) throw new Error("请至少输入两个字");
  // key：只在这一个文件里查找，用于整本书的问题。
  const one = scoped || input.key === undefined ? undefined : opened(p,list,input.key).file;
  const name = "kb-" + channel, id = (searches.get(name) ?? 0) + 1, live = () => channel !== "ui" || searches.get(name) === id;
  // 界面输入新的查询时放弃上一次；助手的几个对话互不影响。
  searches.set(name,id);
  // 含义查找用完整的问题；没有给出时用关键词。模型不可用时只按关键词查找，不算失败。
  const question = (typeof input.question === "string" && input.question.trim() ? input.question : (input.terms as string[]).join(" ")).slice(0,300);
  const semantic = !scoped && !input.exact && await rpc.call<boolean>("ready",["meaning"]);
  const vector = semantic ? await rpc.call<Float32Array>("process",["meaning",question,p.threads]).catch(() => undefined) : undefined;
  // 重排只用于整个知识库的查找。较慢的电脑上超过时限就用原来的顺序，不让人一直等。
  const judge = !scoped && !input.exact && !one && await rpc.call<boolean>("ready",["rerank"])
    ? async (texts:string[]) => {
      const scores = await Promise.race([rpc.call<number[]>("process",["rerank",{query:question,texts:texts.map(t=>t.slice(0,1200))},p.threads]).catch(()=>undefined),sleep(RERANK_WAIT,undefined,{ref:false})]);
      return Array.isArray(scores) && scores.every(Number.isFinite) ? scores : undefined;
    } : undefined;
  if (!live()) throw new Error("已取消");
  const rows = one ? await db.passagesIn(p,one,input.terms as string[],() => !live(),vector)
    : await db.passages(p,list,input.terms as string[],() => !live(),vector,input.exact,judge);
  if (!await rpc.call("online")) throw new Error("需要联网核对文件后才能查找");
  const limit = Math.min(30,Math.max(1,Math.floor(input.limit ?? 10))), keys = [...new Set(rows.map(r => r.file.key))];
  // 返回前核对文件仍在、版本未变。
  const fresh = new Map((keys.length ? (await page("","",keys)).files : []).map(f => [f.key,f]));
  if (!live()) throw new Error("已取消");
  const unchanged = (r:typeof rows[number]) => { const f = fresh.get(r.file.key); return !!f && revision(f) === revision(r.file); };
  stale([...new Set(rows.filter(r => !unchanged(r)).map(r => r.file.key))]);
  const verified = rows.filter(unchanged);
  const items = verified.slice(0,limit)
    .map(({file,index,...r}) => ({ ...r, segment:index, key:file.key, etag:file.etag, size:file.size, kind:file.kind, bases:list.filter(b => inside(b,file.key)).map(b => b.id) }));
  return { items, bases:scoped ? [] : summary(p,list), more:verified.length>limit, fallback:semantic && !vector };
}

/** 所选片段只能从当前库的已验证结果重新取出，不信任页面传入的正文。 */
async function focused(p:Policy, list:Base[], focus:unknown[]) {
  if (focus.length>12) throw new Error("一次最多引用 12 段");
  const entries = focus.map(item=>{
    const {key,etag,index,revision:rev,text}=item as {key:string;etag:string;index:number;revision:string;text:string};
    const entry = normalPath(key) && list.some(b=>inside(b,key)) && db.lookup(key);
    if (!entry || !allowed(p,entry.file) || entry.file.etag!==etag || entry.revision!==rev || !Number.isSafeInteger(index) || index<0)
      throw new Error("引用已变化，请重新选择片段");
    return {entry,index,text};
  });
  const fresh = await page("","",[...new Set(entries.map(e=>e.entry.file.key))]);
  if (settings!==p || list.some(b=>!bases.includes(b))) throw new Error("知识库已变化，请重新选择片段");
  const sources = new Map<string,Volumes>();
  const items=entries.map(({entry,index,text})=>{
    const f=entry.file, now=fresh.files.find(x=>x.key===f.key);
    if (!now || revision(now)!==revision(f)) { stale([f.key]); throw new Error("引用文件已变化，请重新选择片段"); }
    if (!sources.has(f.key)) sources.set(f.key,db.volumes(p,f));
    const part=db.chunkAt(sources.get(f.key)!,index);
    if (!part || part.text!==text) throw new Error("引用内容已变化，请重新选择片段");
    return {...part,index,key:f.key,etag:f.etag,kind:f.kind,state:entry.state,selected:true,bases:list.filter(b=>inside(b,f.key)).map(b=>b.id)};
  });
  return {items,bases:summary(p,list)};
}

/** 仅工作区可用。Office 使用提取的段落、幻灯片或工作表定位，不能经该入口回传助手。 */
async function contextFor(value:unknown) {
  const input=value as Place & {key:string;etag:string;index?:number;offset?:number;ids?:string[];match?:string};
  const p=settings, version=resets, entry=normalPath(input?.key) && db.lookup(input.key);
  if (!p || !entry || !allowed(p,entry.file) || entry.file.etag!==input.etag) throw new Error("文件已更新，请重新查找");
  const check = () => {
    if (version!==resets || settings!==p || (input.ids && !selected(input.ids).list.some(b=>inside(b,input.key))))
      throw new Error("分析范围已变化，请重新查找");
  };
  check();
  const [fresh]=(await page("","",[input.key])).files;
  check();
  if (!fresh || revision(fresh)!==revision(entry.file)) { stale([input.key]); throw new Error("文件已变化或被删除"); }
  // Word 的段落号和文本行号属于原文，不能用合并后的向量片段首行代替。
  const doc=db.volumes(p,entry.file), lines=input.line!==undefined || input.second!==undefined;
  const split=(list:Block[])=>lines ? list.flatMap(block=>{
    if (block.text.length<=1200) return [block];
    return Array.from({length:Math.ceil(block.text.length/1200)},(_,i)=>({...block,text:block.text.slice(i*1200,(i+1)*1200)}));
  }) : chunks(list);
  const seek=(["page","chapter","line","second"] as const).find(k=>input[k]!==undefined);
  const index=lines ? undefined : input.index, known=Number.isSafeInteger(index) && index!>=0;
  // 很长的文档只打开需要的一卷，序号带着卷号（knowledge.ts 的 SPAN），翻到头时换相邻的一卷。
  let [volume,at]=known ? position(doc,index!) : [0,-1];
  if (!known && seek && seek!=="second") volume=Math.max(0,doc.ranges?.findIndex(r=>(r[seek]?.[1] ?? -1)>=input[seek]!) ?? 0);
  if (volume>=doc.count) throw new Error("找不到原来的位置，请重新查找");
  const parts=split(doc.load(volume));
  if (!known) {
    const match=typeof input.match==="string" ? input.match.trim().slice(0,120) : "";
    at=parts.findIndex(x=>(!seek || x[seek]===input[seek]) && (!match || x.text.includes(match)));
    if (at<0 && seek) at=parts.findLastIndex(x=>x[seek]!==undefined && x[seek]!<=input[seek]!);
  }
  if (!parts.length && doc.count===1) throw new Error("此文件没有可查看的文字");
  if (at<0 && seek || at>=parts.length && known) throw new Error("找不到原来的位置，请重新查找");
  at=Math.max(0,at);
  const partial=entry.state!=="ready", here=volume*SPAN+at;
  if (doc.count===1) {
    const start=Number.isSafeInteger(input.offset) ? Math.max(0,Math.min(parts.length-1,input.offset!)) : Math.max(0,at-2);
    return {at,start,total:parts.length,items:parts.slice(start,start+6),partial};
  }
  let [shown,start]=Number.isSafeInteger(input.offset) ? position(doc,Math.max(0,input.offset!)) : [volume,Math.max(0,at-2)];
  shown=Math.min(shown,doc.count-1);
  let list=shown===volume ? parts : split(doc.load(shown));
  // 页面按「当前位置加减条数」翻页：超过末尾时到下一卷开头，落在上一卷时显示它的结尾。
  while (start===list.length && shown<doc.count-1) { list=split(doc.load(++shown)); start=0; }
  if (start>=list.length) start=Math.max(0,list.length-6);
  const items=list.slice(start,start+6), from=shown*SPAN+start, ended=shown===doc.count-1 && start+items.length>=list.length;
  return {at:here,start:from,total:ended ? from+items.length : doc.count*SPAN,items,partial,volume:shown+1,volumes:doc.count};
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
  const keys = [...new Set([entry.file.key,...rows.map(r=>r.file.key)])];
  const fresh = new Map((await page("","",keys)).files.map(f => [f.key,revision(f)]));
  if (!live()) throw new Error("已取消");
  if (fresh.get(entry.file.key)!==revision(entry.file)) {
    stale([entry.file.key]);
    throw new Error("参考文件已变化或被删除，请重新选择");
  }
  const unchanged = (r:typeof rows[number]) => fresh.get(r.file.key) === revision(r.file);
  stale(rows.filter(r => !unchanged(r)).map(r => r.file.key));
  return { items:rows.filter(unchanged).map(({file,index:_index,score:_score,...r}) => ({ ...r, key:file.key, etag:file.etag, size:file.size, kind:file.kind })) };
}
function within(root:string): { p:Policy; list:Base[] } {
  if (!settings) throw new Error("还没有开始分析，请先在「设置 → 智能索引」选择文件夹");
  return { p:settings, list:[{ id:"", name:"", folders:[root], exclude:[], access:"always", origin:"local", created:0 }] };
}
function summary(p:Policy, list:Base[]) {
  const counts = db.baseCounts(p,bases), coverage=db.baseCoverage(p,bases);
  return list.map(b => {
    const c = counts[b.id] ?? {};
    const stats=coverage[b.id];
    return { id:b.id, name:b.name, total:Object.values(c).reduce((a,n) => a+n,0), covered:stats ? stats.readable+stats.partial : 0, ...stats };
  });
}
async function baseFiles(value:unknown, assistant:boolean) {
  const input = value as {ids?:unknown;query?:unknown;offset?:unknown;state?:unknown}, { p, list } = selected(input?.ids);
  const offset = Number.isSafeInteger(input.offset) && (input.offset as number) > 0 ? input.offset as number : 0;
  const data = db.baseFiles(p,list,typeof input.query === "string" ? input.query.slice(0,256) : "",offset,100,typeof input.state === "string" ? input.state : undefined);
  let items = data.items;
  if (assistant && items.length) {
    // 只把当前仍在普通空间且版本一致的路径交给助手。游标始终按过滤前的候选数推进。
    const current = await page("","",items.map(item => item.file.key));
    const revisions = new Map(current.files.map(f => [f.key, revision(f)]));
    const old: string[] = [];
    items = items.filter(({file}) => {
      if (revisions.get(file.key) === revision(file)) return true;
      old.push(file.key);
      return false;
    });
    stale(old);
  }
  return { total:data.total, next:offset + data.items.length < data.total ? offset + data.items.length : null,
    items:items.map(({file,state}) => ({ key:file.key, etag:file.etag, kind:file.kind, size:file.size, modified:file.modified, state })), bases:summary(p,list) };
}
/** 所选知识库里一个已分析的文件。 */
function opened(p:Policy, list:Base[], key:unknown) {
  if (typeof key !== "string" || !list.some(b => inside(b,key))) throw new Error("文件不在所选的知识库里");
  const entry = db.lookup(key);
  if (!entry || !allowed(p,entry.file)) throw new Error("这个文件还没有分析");
  return entry;
}
async function readFile(value:unknown) {
  const input = value as Place & {ids?:unknown;key?:unknown;offset?:number;overview?:unknown;size?:unknown}, { p, list } = selected(input?.ids);
  const entry = opened(p,list,input.key);
  const [fresh] = (await page("","",[entry.file.key])).files;
  if (!fresh || revision(fresh) !== revision(entry.file)) {
    stale([entry.file.key]);
    throw new Error("文件已变化或被删除，请等索引更新后再读取");
  }
  for (const k of ["page","chapter","line","second","offset"] as const)
    if (input[k] !== undefined && (typeof input[k] !== "number" || !Number.isFinite(input[k]) || input[k]! < 0)) throw new Error("读取位置不正确");
  // 模型窗口小时服务器要求少返回一些，否则整章会因为超过工具结果上限而读不到。
  const size = Math.min(10_000,Math.max(800,Math.floor(Number(input.size) || 10_000)));
  const doc = db.volumes(p,entry.file);
  if (doc.count===1 && !doc.load(0).length) throw new Error(entry.state === "waiting" ? "这个文件还没有保存到本机，暂时不能读取" : "这个文件里没有可读取的文字");
  return { key:entry.file.key, etag:entry.file.etag, kind:entry.file.kind, state:entry.state,
    libraries:list.filter(b=>inside(b,entry.file.key)).map(b=>b.name), ...(input.overview === true ? overview(doc,size) : read(doc,input,size)) };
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
    const refs:PageRef[]|undefined = channel==="ui" && input.limit ? [] : undefined;
    // 仅复用同修订的分页排序。每次仍按页重新读取记录并复核在线版本或本机副本。
    const revision = db.revision;
    const reuse = refs && !vec && !input.similar && !input.groups ? JSON.stringify([revision,input.q,input.root,input.kind,
      input.filter,input.source,input.tag,input.since,input.sort,input.desc]) : undefined;
    const active = refs && [...snapshots.values()].find(s=>s.channel===channel && s.refs);
    const cached = reuse && (active?.reuse===reuse ? active : lastOrder?.reuse===reuse ? lastOrder : undefined);
    const previous = cached && Date.now()-cached.at<60_000 ? cached : undefined;
    const data = previous ?? await db.search(p,input,vec,()=>!live(),refs);
    if (!live()) throw new Error("已取消");
    snapId = randomUUID();
    if (active) {
      for (const [key,old] of snapshots) if (old===active) snapshots.delete(key);
      if (previous!==active && active.reuse && active.refs && active.refs.length<=100_000) {
        const {reuse,refs,total,covered,at}=active;
        rememberOrder({reuse,refs,total,covered,at});
      } else if (previous!==active) rememberOrder();
    }
    if (previous) metrics.reuse++;
    const sorted = "results" in data ? refs : data.refs;
    snapshots.set(snapId,{channel,shown:new Map(),at:Date.now(),rows:"results" in data ? data.results : [],
      reuse:revision===db.revision ? reuse : undefined,refs:sorted?.length ? sorted : undefined,
      q:input.q,total:data.total,covered:data.covered});
    while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
  }
  const snap = snapshots.get(snapId)!;
  let offset = Math.max(0,Math.floor(input.offset ?? 0));
  const length = snap.refs?.length ?? snap.rows.length;
  const hits:Hit[] = [], first = snap.rows.findIndex(h=>h.maybe), clear = first<0 ? length : first;
  const end = input.split && !input.maybe ? clear : length, stop = input.limit ? Math.min(end,offset+input.limit) : end;
  while (offset<stop && (input.limit || hits.length<30)) {
    const until = Math.min(stop,input.limit ? stop : offset+30-hits.length);
    const selected = snap.refs ? db.resolvePage(snap.refs.slice(offset,until),snap.q) : snap.rows.slice(offset,until);
    if (snap.refs) metrics.stale+=until-offset-selected.length;
    offset = until;
    if (!selected.length) continue;
    if (offline) {
      for (const h of selected) {
        const ref = db.lookup(h.key);
        if (ref && h.revision === ref.revision && db.valid(h,ref.file) && await rpc.call("input",[{...ref.file,grid:null},true])) hits.push(h);
      }
    } else {
      const verified = await page("","",selected.map(h=>h.key));
      const now = new Map(verified.files.map(f => [f.key,f])), old:string[] = [];
      for (const h of selected) { const f = now.get(h.key); if (f && db.valid(h,f)) hits.push(h); else old.push(h.key); }
      stale(old);
    }
    if (!live()) throw new Error("已取消");
  }
  if (channel==="ui") {
    if (input.limit) snap.shown.clear();
    for (const hit of hits) snap.shown.set(hit.ref,hit);
  }
  return {hits,offline,total:snap.total,covered:snap.covered,snapshot:snapId,next:offset<end?offset:null,clear,maybe:length-clear};
}
