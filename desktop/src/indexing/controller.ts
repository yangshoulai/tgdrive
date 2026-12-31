import { powerMonitor } from "electron";
import type { Question } from "../windows/confirm.js";
import { Worker } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Upstream } from "../engine/keys.js";
import type { LocalStore } from "../store.js";
import { BLOCK_SIZE } from "../engine/crypto.js";
import { Channel, Owned } from "../engine/channel.js";
import { checkFile } from "../local-paths.js";
import { normalPath } from "../assistant-access.js";
import { FETCH_LIMITS, FETCH_MAX, Originals, READ_LIMIT, WHOLE_LIMIT, downloadOriginal, type Original } from "./originals.js";
import type { Located, Wanted } from "../sync/host.js";
import { VideoSource } from "./video-source.js";
import { DOCUMENTS, ENGINES, Runtime, type Models } from "./runtime.js";
import { extractSubtitles, inMemory, readAudio } from "./media.js";
import { Timings, cause, clean, known, type Detail, type IndexLog } from "./log.js";
import { mask, type Base } from "./knowledge.js";
import type { IndexChange } from "./changes.js";
import { officeKind, policy, type Policy, type Source, type Hit, type Query } from "./catalog.js";

type Options = {
  current: () => boolean; folder:string; store: LocalStore; upstream: Upstream; csrf:string; bucket:number; namespace:string;
  /** 同步文件夹里与云端版本一致的文件；没有开启同步时返回空列表。 */ synced:(files:Wanted[])=>Promise<(Located|null)[]>;
  online:()=>boolean; playing:()=>boolean; confirm:(question:Question,signal:AbortSignal)=>Promise<boolean>; ffmpeg:()=>string|null; models:Required<Models>; reset:()=>void; updated:()=>void; log:IndexLog;
};
type Result = { hits:Hit[]; total:number; covered:number; offline:boolean; next:number|null; snapshot:string };
/** confirmed：设置窗口已经显示过确认框，由主进程核对来源后写入，不接受其他窗口传来的值。 */
type Request = { op:string; value?:unknown; confirmed?:boolean };
type Place = { page?:number; chapter?:number; line?:number; second?:number };
/** 知识库操作只处理「选中的知识库」里的普通文件；读取结果交给页面或助手前核对版本。 */
const KNOWLEDGE = ["knowledge","knowledgeSave","knowledgeDelete","knowledgeEstimate","knowledgeSearch","knowledgeFiles","related"];
/** 等一批操作结束再核对；助手执行的操作在确认之后还要一点时间。 */
const CHANGE_DELAY = 3000;
/** 记进诊断日志的操作。设置只记开关和数量，不记目录。 */
const LOGGED: Record<string,string> = {start:"保存设置并分析",trial:"试跑",pause:"暂停",resume:"继续",clear:"清除索引",retryFailed:"重试失败的文件",redo:"重新分析一个文件",
  knowledgeSave:"保存知识库",knowledgeDelete:"删除知识库"};
const outline = (p:Partial<Policy>):Detail => ({roots:p.roots?.length,exclude:p.exclude?.length,kinds:p.kinds?.length,threads:p.threads,cap:p.cap,ocr:p.ocr,speech:p.speech,assets:p.assets,
  playback:p.playback,localVideo:p.localVideo,battery:p.battery,offline:p.offline});
/** 其他 AI 应用没有对话，「每个对话询问一次」按一直开着的同一个对话处理：锁屏、改动知识库或重启后重新询问。 */
const EXTERNAL = "external-apps";
type Grant = { expires:number; conversation:string; root:string; hits:Hit[] };

function diagnostics() {
  return {manifest:new Timings(),assistant:new Timings(),answers:{verified:0,insufficient:0},
    transfer:{requests:0,bytes:0,failures:0,delayed:0,localHits:0,localMisses:0}};
}

export class IndexController {
  private metrics=diagnostics();
  private networkFailures=0;
  private worker?: Worker;
  private rpc?: Channel;
  private starting?: Promise<Channel>;
  private epoch = 0;
  /** 所有记录都经过这里：再检查一遍字段，路径和长文字不会写进日志。 */
  private log:IndexLog = (level,event,detail)=>this.opt.log(level,event,clean(detail));
  private runtime:Runtime;
  private timer?: NodeJS.Timeout;
  private journalTimer?: NodeJS.Timeout;
  private checkingJournal = false;
  private localTimer?: NodeJS.Timeout;
  private pressureTimer?: NodeJS.Timeout;
  private lastLocal = 0;
  private stopped = false;
  private fingerprint = "";
  private accessRevision = 0;
  /** 其他 AI 应用的授权版本：关闭读取或更换密钥时加一，同时撤下还没有回答的询问。 */
  private externalRevision = 0;
  private externalAbort = new AbortController();
  private revision(conversation:unknown) { return this.accessRevision+"/"+(conversation===EXTERNAL ? this.externalRevision : 0); }
  private revoke() { this.accessRevision++; this.grants.clear(); this.approved.clear(); }
  /** 「每个对话确认一次」的知识库：对话编号＋知识库编号。撤销授权、修改知识库和锁定时清空。 */
  private approved = new Set<string>();
  private grants = new Map<string,Grant>();
  /**
   * 正在分析的原件留在主进程，工作线程只拿句柄：解析器和识别程序直接读这里的字节，
   * 原件不再在主线程和索引线程之间来回复制。工作线程分析完一个文件就释放。
   */
  private inputs = new Map<string,{bytes:Uint8Array;at:number}>();
  private hold(bytes:Uint8Array) {
    const now = Date.now();
    for (const [k,v] of this.inputs) if (now-v.at>120_000) this.inputs.delete(k);
    while (this.inputs.size >= 6) this.inputs.delete(this.inputs.keys().next().value!);
    const handle = randomUUID();
    this.inputs.set(handle,{bytes,at:now});
    return handle;
  }
  private held(value:unknown) {
    const entry = typeof value==="string" ? this.inputs.get(value) : undefined;
    if (!entry) throw new Error("索引输入已失效");
    entry.at = Date.now();
    return entry.bytes;
  }
  private abort = new AbortController();
  private readonly file:string;
  private readonly originals:Originals;
  constructor(private opt:Options) {
    this.runtime = new Runtime(opt.models,this.log);
    this.originals = new Originals(opt.store,opt.namespace,files=>opt.synced(files));
    this.file = path.join(opt.folder,"smart-index.sqlite");
    if (fs.existsSync(this.file)) this.schedule(8000);
  }
  private assert(epoch = this.epoch) {
    if (this.stopped || epoch !== this.epoch || !this.opt.current()) throw new Error("索引会话已失效");
  }
  /** 锁屏、睡眠和会话失效时停止分析。模型属于这台电脑而不是账号，下载不受影响。 */
  suspend() { this.resting = true; this.halt(); }
  /** 解锁并且唤醒后继续。期间的改动这时一并核对。 */
  wake() { this.resting = false; this.schedule(); }
  private resting = false;
  private halt() {
    this.epoch++; this.declined.clear(); this.metrics=diagnostics(); this.networkFailures=0;
    this.abort.abort(); this.abort = new AbortController();
    clearTimeout(this.timer); this.timer = undefined;
    clearInterval(this.journalTimer); this.journalTimer = undefined;
    clearTimeout(this.localTimer); this.localTimer = undefined;
    clearTimeout(this.pressureTimer); this.pressureTimer = undefined;
    this.revoke(); this.runtime.close(); this.inputs.clear();
    this.rpc?.close(); this.rpc = undefined;
    if (this.worker) void this.worker.terminate();
    this.worker = undefined; this.starting = undefined;
    this.opt.reset();
  }
  close() { this.stopped = true; for (const model of Object.values(this.opt.models)) model.stop(); clearTimeout(this.changeTimer); this.halt(); }
  /** 服务器暂时拒绝或工作线程意外退出：停下后自己恢复，间隔逐次加倍，避免反复重启。 */
  private recover(why:string, detail?:Detail) {
    this.halt();
    this.setbacks++;
    this.log("warn",why,{...detail,setbacks:this.setbacks});
    this.schedule(Math.min(10*60_000,60_000*2**(this.setbacks-1)));
  }
  private setbacks = 0;
  private changes?: { paths:Set<string>; all:boolean; edited:Set<string>; trash?:boolean };
  private changeTimer?: NodeJS.Timeout;
  private keep(paths:string[], all:boolean, edited:string[] = [], trash = false) {
    const pending = this.changes ??= {paths:new Set(),all:false,edited:new Set()};
    for (const key of edited) pending.edited.add(key);
    for (const key of paths) pending.paths.add(key);
    pending.all ||= all; pending.trash ||= trash;
  }
  /** 应用发出的写请求成功后调用。连续的操作合并成一次，只重新核对涉及的文件和文件夹。 */
  changed(change:IndexChange) {
    if (this.stopped || !fs.existsSync(this.file)) return;
    this.keep(change.paths,change.all===true,change.edited,change.trash);
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(()=>void this.report(),CHANGE_DELAY);
    this.changeTimer.unref();
  }
  /** 交给索引线程。锁屏、断网或索引线程不可用时留着，下次定期检查再交。 */
  private async report() {
    const value = this.changes;
    if (!value || this.stopped || this.resting || !this.opt.current() || !this.opt.online()) return;
    this.changes = undefined;
    try { await this.request({op:"changed",value:{paths:[...value.paths],all:value.all,edited:[...value.edited],trash:value.trash}}); }
    catch { this.keep([...value.paths],value.all,[...value.edited],value.trash); }
  }
  /** 「释放空闲内存」：分析或检索进行中不动。 */
  releaseMemory() {
    void this.rpc?.call("releaseIdle").catch(()=>undefined);
    return this.runtime.release();
  }
  /** 定期检查：工作线程决定继续未完成的全量核对、做全量核对（间隔按文件数从 30 分钟到 6 小时）还是只做增量处理。 */
  schedule(delay = 15_000) {
    if (this.stopped || this.resting || !fs.existsSync(this.file)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped || !this.opt.current()) return;
      if (this.opt.online()) void this.report().then(()=>this.request({op:"refresh"})).catch(()=>undefined);
      this.schedule(10 * 60_000);
    },delay);
    this.timer.unref();
  }
  /**
   * 本机副本有变化（保存、补齐、清理）。浏览和播放时这类通知很频繁：
   * 等安静 20 秒后再处理，两次之间至少隔 2 分钟，且只处理等待本机内容的文件和服务器上的新文件。
   */
  localChanged() {
    if (this.stopped || !fs.existsSync(this.file)) return;
    clearTimeout(this.localTimer);
    const wait = Math.max(20_000, this.lastLocal + 120_000 - Date.now());
    this.localTimer = setTimeout(() => {
      this.localTimer = undefined;
      if (this.stopped || this.resting || !this.opt.current() || !this.opt.online()) return;
      this.lastLocal = Date.now();
      void this.request({op:"local"}).catch(()=>undefined);
    }, wait);
    this.localTimer.unref();
  }
  private manifest(request:unknown,signal?:AbortSignal) {
    return this.metrics.manifest.measure(()=>this.readManifest(request,signal));
  }
  private async readManifest(request: unknown, signal?: AbortSignal) {
    this.assert();
    if (!this.opt.online()) throw new Error("等待联网");
    const res = await this.opt.upstream("/api/user/v1/cache/index-files",{method:"POST",
      headers:{"content-type":"application/json","x-csrf-token":this.opt.csrf},
      body:JSON.stringify(request),signal:AbortSignal.any([signal ?? this.abort.signal,this.abort.signal,AbortSignal.timeout(30_000)])});
    if (!res.ok) {
      await res.body?.cancel();
      if ([401,403,503].includes(res.status)) this.recover("服务器拒绝文件清单请求",{status:res.status});
      else this.log("warn","无法取得文件清单",{status:res.status});
      throw new Error(res.status === 404 ? "请先更新服务器以支持智能索引" : "无法核对索引范围");
    }
    const data = await res.json() as {bucket:number;files:Source[];cursor:string|null};
    if (data.bucket!==this.opt.bucket || !Array.isArray(data.files) || data.files.some(f=>!normalPath(f.key) || !f.key || f.key.endsWith("/")))
      throw new Error("文件清单不正确");
    this.setbacks = 0;
    // 新服务器只探测变更游标，空闲时不遍历本机等待队列。旧服务器保留原来的定期更新。
    if ("journal" in data && !this.journalTimer && !this.stopped && !this.resting) {
      this.journalTimer = setInterval(() => {
        if (!this.rpc || this.checkingJournal || !this.opt.current() || !this.opt.online()) return;
        this.checkingJournal = true;
        void this.rpc.call("watch").catch(()=>undefined).finally(()=>{ this.checkingJournal = false; });
      }, 45_000);
      this.journalTimer.unref();
    }
    // 歌曲自带的歌词和同名的歌词、字幕文件与已登记的资源同样处理，只是读取的地址不同（asset()）。
    for (const f of data.files as (Source & {lyrics?:boolean;sidecars?:{key:string;size:number;etag:string}[]})[]) {
      f.kind = officeKind(f.key,f.kind);
      if (f.lyrics===true) f.assets.push({id:"embedded",kind:"lyrics",size:0,etag:f.etag});
      for (const s of Array.isArray(f.sidecars) ? f.sidecars : []) f.assets.push({id:"file:"+s.key,kind:f.kind==="audio"?"lyrics":"subtitle",size:s.size,etag:s.etag});
      delete f.lyrics; delete f.sidecars;
      if (f.modified !== undefined && !(typeof f.modified==="number" && Number.isFinite(f.modified))) delete f.modified;
      if (f.tracks && (!Array.isArray(f.tracks) || !f.tracks.length || f.tracks.length>32 || !f.tracks.every(n=>Number.isInteger(n) && n>=0 && n<64))) delete f.tracks;
    }
    return data;
  }
  private async asset(key:string, asset:Source["assets"][number], signal?:AbortSignal) {
    if (!normalPath(key)) throw new Error("资源无效");
    if (asset.id.startsWith("file:")) {
      const side = asset.id.slice(5);
      if (!normalPath(side) || side.slice(0,side.lastIndexOf("/")+1)!==key.slice(0,key.lastIndexOf("/")+1) || !/\.(?:lrc|srt|vtt|ass|ssa)$/i.test(side) || !(asset.size>0 && asset.size<=2*1024**2)) throw new Error("资源无效");
      const bytes = await this.download({key:side,etag:asset.etag,size:asset.size},signal);
      if (!bytes) throw new Error("无法读取歌词或字幕文件");
      return bytes;
    }
    if (asset.id==="embedded") {
      // 服务器只读歌曲文件的标签部分。
      const res = await this.opt.upstream("/api/user/v1/media/lyrics?"+new URLSearchParams({path:key,etag:asset.etag,background:"1"}),
        {headers:{"x-tessera-background":"cache"},signal:AbortSignal.any([this.abort.signal,signal ?? this.abort.signal,AbortSignal.timeout(60_000)])});
      // 清单说有歌词、重新读取标签时却没有：当作没有歌词，重试也不会变。
      if (res.status===404) { await res.body?.cancel(); return new Uint8Array(0); }
      if (!res.ok) { await res.body?.cancel(); this.log("warn","无法读取歌曲自带的歌词",{status:res.status}); throw new Error("无法读取歌曲自带的歌词"); }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length>2*1024**2) throw new Error("资源无效");
      return bytes;
    }
    if (!Number.isSafeInteger(asset.size) || asset.size<0 || !/^[a-f0-9]{32}$/.test(asset.id) || asset.size>2*1024**2) throw new Error("资源无效");
    const res = await this.opt.upstream("/api/user/v1/media/asset?"+new URLSearchParams({path:key,id:asset.id}),
      {headers:{"x-tessera-background":"cache"},signal:AbortSignal.any([this.abort.signal,signal ?? this.abort.signal,AbortSignal.timeout(30_000)])});
    if (!res.ok || !res.body) { await res.body?.cancel(); this.log("warn","无法读取已登记资源",{status:res.status}); throw new Error("无法读取已登记资源"); }
    const out = Buffer.alloc(asset.size);
    let offset = 0;
    for await (const part of res.body) { out.set(part,offset); offset+=part.length; }
    if (offset!==out.length) throw new Error("资源已变化");
    return out;
  }
  /** 未发起下载时返回 null；已经请求的按原因退避。是否允许下载、多大的文件可以下载由索引线程按设置判断。 */
  private async download(file:Pick<Source,"key"|"etag"|"size">, signal?:AbortSignal) {
    if (!this.opt.online() || !file.size || file.size>FETCH_MAX*1024**2) return null;
    const transfer=this.metrics.transfer;
    // 连续失败时只放慢后续云端读取，本机读取和前台预览不受限。等待期间暂停不增加文件失败次数。
    const active=AbortSignal.any([this.abort.signal,...(signal ? [signal] : [])]);
    if (this.networkFailures>=3) {
      transfer.delayed++;
      await sleep(Math.min(30_000,1000*2**(this.networkFailures-3)),undefined,{signal:active});
    }
    active.throwIfAborted();
    try {
      const out = await downloadOriginal(file,active,transfer,(headers,signal)=>this.opt.upstream("/api/user/v1/content?"+new URLSearchParams({path:file.key}),
        {headers:{...headers,"x-tessera-background":"cache"},signal}));
      this.networkFailures=0;
      return out;
    } catch (error) {
      if (!active.aborted && error instanceof Error && error.message==="下载失败") this.networkFailures=Math.min(8,this.networkFailures+1);
      throw error;
    }
  }
  private pressure(battery:boolean,playback=false) {
    const reason = this.blocked(battery,playback);
    if (reason) this.watchPressure(battery);
    return reason;
  }
  private blocked(battery:boolean,playback=false) {
    if (powerMonitor.isOnBatteryPower() && !battery) return "使用电池，等待接通电源";
    if (["serious","critical"].includes(powerMonitor.getCurrentThermalState())) return "设备温度过高";
    // macOS 把空闲内存用作文件缓存，os.freemem() 常年很小，不能据此判断；其他平台保留下限。
    if (process.platform !== "darwin" && os.freemem()<256*1024**2) return "可用内存不足";
    if (!playback && this.opt.playing()) return "正在播放需要联网的视频，关闭或存到本机后自动继续";
    return "";
  }
  /** 因播放、电池、温度或内存停下的分析：每 15 秒在主进程里检查一次（不唤醒工作线程），条件解除后立即继续，不等 10 分钟的定期检查。 */
  private watchPressure(battery:boolean) {
    if (this.pressureTimer || this.stopped) return;
    const epoch = this.epoch;
    const check = () => {
      this.pressureTimer = undefined;
      if (this.stopped || epoch !== this.epoch || !this.opt.current()) return;
      if (this.blocked(battery)) { this.pressureTimer = setTimeout(check,15_000); this.pressureTimer.unref(); return; }
      if (this.opt.online()) void this.request({op:"refresh"}).catch(()=>undefined);
    };
    this.pressureTimer = setTimeout(check,15_000);
    this.pressureTimer.unref();
  }
  private async connect(epoch:number) {
    const identity = await this.opt.store.indexIdentity();
    this.assert(epoch);
    if (!identity || identity.namespace!==this.opt.namespace || identity.bucket!==this.opt.bucket) throw new Error("本机账号尚未确认");
    for (const suffix of ["","-wal","-shm"]) if (fs.lstatSync(this.file+suffix,{throwIfNoEntry:false})) checkFile(this.file+suffix);
    this.fingerprint = createHash("sha256").update(identity.key).digest("hex");
    const worker = this.worker = new Worker(new URL("./worker.js",import.meta.url),{name:"tessera-index",
      workerData:{file:this.file,key:identity.key},resourceLimits:{maxOldGenerationSizeMb:384}});
    identity.key.fill(0);
    worker.on("error",error=>{ if (worker === this.worker) this.recover("索引线程出错",{reason:cause(error)}); });
    worker.on("exit",code=>{ if (worker === this.worker) this.recover("索引线程意外退出",{code}); });
    const rpc = this.rpc = new Channel(worker,async (method,args,signal)=>{
      this.assert(epoch); signal?.throwIfAborted();
      const [a,b,c] = args;
      switch(method) {
        case "log": if ((a==="info" || a==="warn") && typeof b==="string") this.log(a,b,c as Detail); return;
        case "online": return this.opt.online();
        case "manifest": return this.manifest(a,signal);
        case "updated": this.opt.updated(); return;
        case "scopeChanged": this.revoke(); this.opt.reset(); return;
        case "pressure": return this.pressure(a===true,b===true);
        case "sample": return this.videoFrames(a as Source,(b as number[]).filter(Number.isInteger),epoch,false);
        case "tracks": return this.subtitles(a as Source,epoch,signal);
        case "ready": return this.opt.models[a==="meaning" || a==="rerank" ? a : "clip"].available();
        case "engines": {
          const [ocr,speech] = await Promise.all([this.opt.models.ocr.available(),this.opt.models.speech.available()]);
          return {...(ocr ? {ocr:ENGINES.ocr} : {}),...(speech ? {speech:ENGINES.speech} : {})};
        }
        case "speech": return this.speech(a as Source,b===true,c as number,args[3]===true,epoch,signal);
        case "input": {
          const f = a as Source;
          if (!normalPath(f.key) || !f.key) throw new Error("索引来源无效");
          let bytes = b===true ? (await this.originals.probe([{...f,original:c===true}]))[0] || null : await this.originals.bytes(f,c===true);
          this.assert(epoch);
          if (b!==true) {
            if (bytes===null) this.metrics.transfer.localMisses++;
            else if (bytes instanceof Uint8Array) this.metrics.transfer.localHits++;
          }
          // 知识库选择了自动下载（args[3]）：本机没有副本时取到内存里分析，用完即释放，不写入磁盘。
          if (bytes===null && b!==true && args[3]===true) bytes = await this.download(f,signal);
          if (!(bytes instanceof Uint8Array)) return bytes;
          this.assert(epoch);
          // 纯文本要在工作线程里切分：交出所有权。其他格式只给文件头和句柄。
          if (f.kind==="text") return new Owned(bytes);
          return {handle:this.hold(bytes),size:bytes.byteLength,head:bytes.slice(0,1024)};
        }
        case "release": {
          for (const handle of Array.isArray(a) ? a : []) this.inputs.delete(String(handle));
          return;
        }
        case "ocrPages": {
          // 扫描版 PDF：渲染出的页面图片留在主进程直接交给 OCR，只把文字和位置交回工作线程。
          const pages = (Array.isArray(b) ? b : []).filter(Number.isInteger).slice(0,16) as number[];
          const rendered = typeof a==="string" ? await this.parse("pdf-pages",this.held(a),c as number,{pages})
            : await this.streamed(a as Source,"pdf-pages",epoch,{pages});
          if (rendered===null) return null;
          if (!Array.isArray(rendered)) return {unsupported:true};
          const out: {page:number;items?:unknown[];error?:string;engine?:string}[] = [];
          for (const page of rendered as {page:number;bytes:Uint8Array}[]) {
            signal?.throwIfAborted();
            this.assert(epoch);
            try {
              const result = await this.runtime.run("ocr",page.bytes,c as number) as {items?:unknown[];unsupported?:boolean;error?:string;engine?:string};
              if (result.unsupported) return result;
              out.push({page:page.page,items:result.items,error:result.error,engine:result.engine});
            } catch { out.push({page:page.page,error:"ocr"}); }
          }
          return out;
        }
        case "document": return this.streamed(a as Source,(a as Source).kind,epoch,{resume:b});
        // 很长的文档分批交回文字：存好一批再要下一批。
        case "more": return this.runtime.more(a as number);
        case "leave": this.runtime.leave(a as number); return;
        case "slice": {
          // 较大的纯文本按块读取，每次最多 4 MiB，不在内存里拼成一份。
          const f = a as Source, first = b as number;
          if (f?.kind!=="text" || !normalPath(f.key) || !f.key || !Number.isSafeInteger(first) || first<0) throw new Error("索引来源无效");
          const copy = await this.originals.copy(f,true);
          if (!copy) return null;
          try {
            this.assert(epoch);
            if (copy.size!==f.size) return null;
            const from = first*BLOCK_SIZE, out = Buffer.allocUnsafeSlow(Math.max(0,Math.min(4*BLOCK_SIZE,copy.size-from)));
            for (let at=0;at<out.length;at+=BLOCK_SIZE) {
              const block = await copy.read(first+at/BLOCK_SIZE);
              if (!block) return null;
              out.set(block,at);
            }
            return new Owned(out);
          } finally { copy.release(); }
        }
        case "probe": {
          const files = a as Original[];
          if (!Array.isArray(files) || files.some(f => !f || !normalPath(f.key) || !f.key)) throw new Error("索引来源无效");
          return this.originals.probe(files);
        }
        case "asset": return this.asset(a as string,b as Source["assets"][number],signal);
        // 很大的图片：解析窗口直接按块读取本机的一份，不经过主进程内存。
        case "picture": return a==="image" || a==="ocr" ? this.streamed(b as Source,a,epoch,{},c as number) : null;
        case "process": {
          const kinds = ["text","meaning","rerank","image","ocr","pdf","epub","snapshot","archive","document","spreadsheet","presentation"];
          if (!kinds.includes(a as string)) throw new Error("不支持的索引请求");
          // 原件按句柄取主进程里的那份；视频采样的小图和查询文字直接随请求传来。
          const input = typeof b==="object" && b!==null && "handle" in b ? this.held((b as {handle:string}).handle) : b as Uint8Array | string;
          // 很大的图片与文档一样按块交给解析窗口。
          if ((a==="image" || a==="ocr") && input instanceof Uint8Array && input.byteLength>READ_LIMIT)
            return this.runtime.run(a,{source:new VideoSource(inMemory(input),"application/octet-stream",Infinity)},c as number);
          return DOCUMENTS.has(a as string) && input instanceof Uint8Array ? this.parse(a as string,input,c as number,{resume:args[3]}) : this.runtime.run(a as string,input,c as number);
        }
        default: throw new Error("不支持的索引请求");
      }
    });
    this.checkModels();
    return rpc;
  }
  private checkModels() { for (const model of Object.values(this.opt.models)) model.check(); }
  private modelStates() {
    const {clip,meaning,ocr,speech,rerank} = this.opt.models;
    // 没装文字识别模型时能不能用系统自带的识别。
    return {models:clip.status(),meaning:meaning.status(),ocr:ocr.status(),speech:speech.status(),rerank:rerank.status(),builtin:process.platform==="darwin"};
  }
  /** 已经取到内存的文档。较大的同样按块交给解析窗口，不整份复制，解析时限也更长。 */
  private parse(kind:string, bytes:Uint8Array, threads:number, opt:{pages?:number[];resume?:unknown}={}) {
    if (bytes.byteLength<=WHOLE_LIMIT) return this.runtime.run(kind,{bytes,...opt},threads);
    return this.runtime.run(kind,{source:new VideoSource(inMemory(bytes),"application/octet-stream",Infinity),...opt},threads);
  }
  /**
   * 较大的文档和图片：解析窗口通过隔离协议按范围读取完整的本机副本或同步文件夹里的文件，原件不进主进程内存，也不限大小。没有副本时返回 null。
   * 文档分批读取时，副本要等最后一批读完才释放。
   */
  private async streamed(file:Source, kind:string, epoch:number, opt:{pages?:number[];resume?:unknown}={}, threads=2) {
    if (!DOCUMENTS.has(file?.kind) && file?.kind!=="image" || !normalPath(file.key)) return null;
    const copy = await this.originals.copy(file,true);
    if (!copy) return null;
    const source = new VideoSource(copy,"application/octet-stream",Infinity,()=>copy.release());
    try {
      this.assert(epoch);
      if (copy.size!==file.size) { source.close(); return null; }
    } catch (error) { source.close(); throw error; }
    return this.runtime.run(kind,{source,...opt},threads);
  }
  private async videoFrames(file:Source, done:number[], epoch:number, cover:boolean) {
    if (file.kind!=="video" || !normalPath(file.key) || this.opt.playing()) return null;
    const copy=await this.originals.copy(file,true);
    if (!copy) return null;
    try {
      this.assert(epoch);
      if (copy.size!==file.size || this.opt.playing()) return null;
      const mime=/\.webm$/i.test(file.key)?"video/webm":/\.mkv$/i.test(file.key)?"video/x-matroska":"video/mp4";
      return await this.runtime.run(cover?"video-cover":"video",{source:new VideoSource(copy,mime,cover ? 16 : 256),done},2);
    } finally { copy.release(); }
  }

  /** 影片内置的文字字幕，只读完整的本机副本或同步文件夹里的文件。都没有、正在播放或中途让路时返回 null，留到下次。 */
  private async subtitles(file:Source, epoch:number, signal?:AbortSignal) {
    const ffmpeg = this.opt.ffmpeg();
    if (!ffmpeg) return {unsupported:true};
    if (file.kind!=="video" || !normalPath(file.key) || !file.tracks?.length || this.opt.playing()) return null;
    const copy = await this.originals.copy(file,false);
    if (!copy) return null;
    try {
      this.assert(epoch);
      if (copy.size!==file.size) return null;
      return await extractSubtitles({ffmpeg,copy,tracks:file.tracks,signal:AbortSignal.any([this.abort.signal,signal ?? this.abort.signal]),busy:()=>this.opt.playing()});
    } finally { copy.release(); }
  }

  /**
   * 音频和视频里的说话声：按块读取本机副本，边解码边识别，不限大小；没有副本而知识库允许下载时取到内存里。
   * 返回 null 表示留到下次。没有自带的语音识别可用：macOS 的只支持中文、要另外授权，几分钟的录音要转很久。
   */
  private async speech(file:Source, download:boolean, threads:number, battery:boolean, epoch:number, signal?:AbortSignal) {
    const ffmpeg = this.opt.ffmpeg(), engine = ENGINES.speech;
    if (!ffmpeg) return {unsupported:true,engine};
    if (!await this.opt.models.speech.available()) return {unsupported:true};
    if (!["audio","video"].includes(file.kind) || !normalPath(file.key) || this.opt.playing()) return null;
    const copy = await this.originals.copy(file,false);
    try {
      this.assert(epoch);
      const bytes = !copy && download && file.kind==="audio" ? await this.download(file,signal) : null;
      const source = copy ?? (bytes && inMemory(bytes));
      if (!source || source.size!==file.size) return null;
      const stop = AbortSignal.any([this.abort.signal,signal ?? this.abort.signal]);
      const result = await this.runtime.listen(threads,async listen=>await readAudio({ffmpeg,copy:source,signal:stop,busy:()=>!!this.blocked(battery)},listen) || null);
      if (!result) return null;
      const seconds = Math.round(result.fed.heard/16_000);
      if (!result.fed.complete) this.log("info","声音没有完整解码",{kind:file.kind,code:result.fed.code,seconds});
      // 没有音轨、解不出声音的文件不再重试。
      return result.fed.heard ? {items:result.items,partial:!result.fed.complete,engine,seconds} : {unsupported:true,engine};
    } finally { copy?.release(); }
  }

  // 只在本机副本与同步文件夹中取材，解析器只返回一张小图，不写文件、封面或索引。
  private async localCover(rpc:Channel, value:unknown, epoch:number) {
    if (!value || typeof value!=="object") return null;
    const {snapshot,ref}=value as {snapshot:string;ref:string};
    if (typeof snapshot!=="string" || typeof ref!=="string") return null;
    const lookup=()=>rpc.call<Source|null>("coverSource",[snapshot,ref,!this.opt.online()]);
    const file=await lookup();
    this.assert(epoch);
    if (!file || !normalPath(file.key)) return null;
    let data:unknown;
    if (file.kind==="video") data=await this.videoFrames(file,[],epoch,true);
    else {
      const kind=file.kind==="pdf" ? "pdf-cover" : "image-cover";
      if (file.size>WHOLE_LIMIT && !(file.kind==="image" && file.grid)) data=await this.streamed(file,kind,epoch);
      else {
        const bytes=await this.originals.bytes(file,false);
        this.assert(epoch);
        if (!(bytes instanceof Uint8Array)) return null;
        data=await this.runtime.run(kind,bytes,2);
      }
    }
    if (!(data instanceof Uint8Array) || !data.length || data.length>128*1024 || !await lookup()) return null;
    return data;
  }

  // 用户拒绝后模型常会换个说法立刻重试：同一对话 60 秒内不再弹窗，直接告诉模型停止。
  private declined = new Map<string,number>();
/** 同一时间只显示一个确认框。排队期间同一对话已被拒绝的直接回错误，已经同意过的（settled）不再问。 */
  private confirm(question:Question,conversation?:string,settled?:()=>boolean) {
    const epoch = this.epoch, external = conversation===EXTERNAL, revision = this.revision(conversation);
    const signal = external ? AbortSignal.any([this.abort.signal,this.externalAbort.signal]) : this.abort.signal;
    const revoked = ()=>{ if (external && revision!==this.revision(conversation)) throw new Error("知识库授权已撤销"); };
    const task = this.asking.then(async()=>{
      this.assert(epoch);
      const refused = "用户拒绝了这次本机内容查询。不要再调用本机索引或知识库工具，直接回复用户；用户之后可以再次要求查询。";
      for (const [k,t] of this.declined) if (t<Date.now()) this.declined.delete(k);
      if (conversation && this.declined.has(conversation)) throw new Error(refused);
      revoked();
      if (settled?.()) return;
      const allowed = await this.opt.confirm(question,signal);
      this.assert(epoch);
      revoked();
      if (allowed) return;
      if (!conversation) throw new Error("用户已取消");
      this.declined.set(conversation,Date.now()+60_000);
      throw new Error(refused);
    });
    this.asking = task.catch(()=>undefined);
    return task;
  }
  private asking:Promise<unknown> = Promise.resolve();
  private async fresh(hit:Hit) {
    const item = (await this.manifest({root:"",paths:[hit.key]})).files[0];
    if (!item || item.etag!==hit.etag || item.size!==hit.size) throw new Error("文件已变化或无法访问");
    return item;
  }
  /** 助手查询知识库：范围由页面上用户选中的知识库决定，工具参数改变不了；每个知识库按自己的授权方式处理。 */
  private async knowledge(rpc:Channel, value:unknown) {
    const input = value as Record<string,unknown>, conversation = input.conversation, revision = this.revision(conversation);
    if (!this.opt.online() || typeof conversation!=="string" || !conversation) throw new Error("助手当前不可用");
    const {bases} = await rpc.call<{bases:Base[]}>("knowledge");
    const chosen = bases.filter(b=>Array.isArray(input.ids) && input.ids.includes(b.id) && b.access!=="off");
    // 保存与页面轮询之间也可能发生调用。新界面把本次消息的范围一并带来，仅在本机比较。
    const { ids: requested, scopes } = input;
    if (scopes !== undefined && (!Array.isArray(requested) || !Array.isArray(scopes) ||
        chosen.some(b => scopes[requested.indexOf(b.id)] !== JSON.stringify([b.folders,b.exclude,b.access]))))
      throw new Error("知识库范围已变化，请重新选用并发送消息");
    if (!chosen.length) throw new Error("所选知识库不允许助手使用，请用户在知识库里更改授权");
    const asking = chosen.filter(b=>b.access==="ask" && !this.approved.has(conversation+"\n"+b.id));
    if (asking.length) {
      await this.confirm(typeof input.external==="string" ? {title:"允许其他 AI 应用读取知识库？",
        items:[{label:"应用自称",text:input.external},{label:"知识库",text:asking.map(b=>b.name).join("、")}],
        detail:"找到的原文会交给这个应用，并可能发送给它使用的模型服务。锁屏、重启应用或关闭「允许其他 AI 应用读取」后需要重新允许。"} :
        {title:"允许助手在这个对话里使用知识库？",items:[{label:"知识库",text:asking.map(b=>b.name).join("、")}],
        detail:"助手找到的原文会发送给当前所选的模型服务，并保存在对话记录里。这个对话之后不再询问，取消选择知识库即可撤销。"},conversation,()=>asking.every(b=>this.approved.has(conversation+"\n"+b.id)));
      if (revision!==this.revision(conversation)) throw new Error("知识库授权已撤销");
      for (const b of asking) this.approved.add(conversation+"\n"+b.id);
    }
    const ids = chosen.map(b=>b.id), place = (v:Place) => ({page:v.page,chapter:v.chapter,line:v.line,second:v.second});
    const focus=Array.isArray(input.focus) && input.focus.length ? input.focus as {key:string;etag:string}[] : undefined;
    if (focus && input.name!=="knowledge_search") throw new Error("用户已指定片段，请用 knowledge_search 读取这些原文");
    let result:unknown;
    if (input.name==="knowledge_search") {
      const started = performance.now();
      const data = await rpc.call<{items:(Place & {key:string;etag:string;kind:string;state:string;text:string;near?:boolean;selected?:boolean;bases:string[];rect?:Hit["rect"];index?:number;segment?:number})[];bases:unknown;fallback?:boolean}>("knowledgeSearch",[{ids,terms:input.terms,question:input.question,limit:input.limit,focus,key:input.key},"assistant"]);
      this.queried("助手",data.items.length,Math.round(performance.now()-started),ids.length);
      result = {bases:data.bases,fallback:data.fallback,items:data.items.map(h=>({
        path:"/"+h.key,etag:h.etag,kind:h.kind,partial:h.state!=="ready",text:mask(h.text),...place(h),
        selected:h.selected,near:h.near,rect:h.rect,index:h.index ?? h.segment,libraries:chosen.filter(b=>h.bases.includes(b.id)).map(b=>b.name),
      }))};
    } else if (input.name==="knowledge_files") {
      const data = await rpc.call<{items:{key:string;etag:string;kind:string;size:number;state:string}[]}>("knowledgeFiles",[{ids,query:input.query,offset:input.offset},"assistant"]);
      result = {...data,items:data.items.map(({key,...f})=>({path:"/"+key,...f}))};
    } else if (input.name==="knowledge_read") {
      const key = input.key;
      if (!normalPath(key) || !key || key.endsWith("/")) throw new Error("文件路径不正确");
      const data = await rpc.call<{key:string;etag:string;segments:(Place & {text:string})[]}>("knowledgeRead",[{ids,key,offset:input.offset,overview:input.overview===true,size:input.size,...place(input as Place)}]);
      const {key:path,...rest} = data;
      result = {...rest,path:"/"+path,segments:data.segments.map(v=>({text:mask(v.text),...place(v)}))};
    } else throw new Error("工具不可用");
    if (revision!==this.revision(conversation)) throw new Error("知识库授权已撤销");
    return result;
  }
  /** 允许其他 AI 应用使用的知识库数量（docs/mcp-design.md §5）；没有索引时不为了查询而创建数据库。 */
  async externalBases() {
    if (!this.rpc && !this.starting && !fs.existsSync(this.file)) return 0;
    return (await this.request({op:"knowledge"}) as {bases:Base[]}).bases.filter(b=>b.access!=="off").length;
  }
  /** 关闭「允许其他 AI 应用读取」或更换密钥时收回已经同意的授权，正在进行的查询也不再返回内容。 */
  revokeExternal() { this.externalRevision++; this.externalAbort.abort(); this.externalAbort = new AbortController(); for (const key of this.approved) if (key.startsWith(EXTERNAL+"\n")) this.approved.delete(key); this.declined.delete(EXTERNAL); }
  /** 其他 AI 应用经本机 MCP 服务查询知识库：范围是用户没有设为「不允许」的全部知识库，授权方式与助手相同；结果再核对一次当前版本。 */
  private async external(rpc:Channel, value:Record<string,unknown>) {
    const {bases} = await rpc.call<{bases:Base[]}>("knowledge");
    const allowed = bases.filter(b=>b.access!=="off");
    if (!allowed.length) throw new Error("没有允许其他 AI 应用使用的知识库");
    const result = await this.knowledge(rpc,{...value,ids:allowed.map(b=>b.id),conversation:EXTERNAL}) as {path?:string;etag?:string;state?:string;fallback?:boolean;
      bases?:{name:string;total:number;covered:number}[];items?:({path:string;etag:string;partial?:boolean;state?:string} & Record<string,unknown>)[]} & Record<string,unknown>;
    const named = result.bases?.map(b=>({name:b.name,files:b.total,analyzed:b.covered}));
    if (value.name==="knowledge_files") return {knowledge_bases:named,total:result.total,files:result.items!.map(({path,kind,size,state})=>({path,type:kind,size,status:state==="ready" ? "已分析" : "没有分析完"})),next:result.next ?? undefined};
    const rows = result.items ?? [{path:result.path!,etag:result.etag!}], paths = [...new Set(rows.map(r=>r.path.slice(1)))];
    const versions = new Map(paths.length ? (await this.manifest({root:"",paths})).files.map(f=>[f.key,f.etag]) : []), fresh = (r:{path:string;etag:string})=>versions.get(r.path.slice(1))===r.etag;
    if (value.name==="knowledge_read") {
      if (!fresh(rows[0])) throw new Error("文件刚刚有更新，索引还没有跟上，请稍后再读取");
      const {path,segments,next,pages,chapters,lines,contents,state} = result;
      return {path,segments,next:next ?? undefined,last_page:pages,last_chapter:chapters,last_line:lines,contents,note:state==="partial" ? "这个文件只分析了一部分，可能不完整" : undefined};
    }
    const passages = result.items!.filter(fresh).map(({path,partial,text,page,chapter,line,second,near})=>({path,page,chapter,line,second,text,match:near ? "意思相近" : undefined,partial:partial || undefined}));
    return {knowledge_bases:named,passages,note:!passages.length ? "没有找到。换一组关键词再试一次；仍没有时说明知识库里没有找到" : result.fallback ? "本次仅按关键词查找" : undefined};
  }
  /**
   * 助手查询本机内容：直接返回文件路径、位置和片段。完全访问的对话不询问；其余每个对话询问一次，换文件夹也不再问。
   * 页面上关闭「查询本机内容」、改变分析范围、锁屏和重启都会清空已经同意的对话（revoke）。
   */
  private async local(rpc:Channel, value:unknown) {
    const revision = this.accessRevision, input = value as Record<string,unknown>, {root,conversation,reference} = input as Record<string,string>;
    const check = ()=>{ if (revision!==this.accessRevision) throw new Error("本机内容的查询授权已撤销"); };
    if (!this.opt.online() || !normalPath(root) || root && !root.endsWith("/") || typeof conversation!=="string" || !conversation) throw new Error("助手当前不可用");
    const limit = Math.min(15,Math.max(1,Math.floor(Number(input.limit) || 8))), similar = input.name==="local_similar" ? reference : undefined;
    if (input.name==="local_similar" && (!normalPath(similar,root) || !similar!.startsWith(root))) throw new Error("参考文件无效");
    const picture = typeof input.picture==="string" ? input.picture.slice(0,120) : "", terms = Array.isArray(input.terms) ? input.terms.filter(t=>typeof t==="string") as string[] : [];
    const key = conversation+"\n*";
    if (input.full!==true && !this.approved.has(key)) {
      await this.confirm({title:"允许助手在这个对话里查询本机内容？",
        items:[{label:"范围",text:"智能索引里已分析的普通文件"},similar ? {label:"相似于",text:"/"+similar} : {label:"查询",text:picture || terms.join("、")}],
        detail:"匹配的文件名和片段会发送给当前所选的模型服务，并保存在对话记录里，不发送原件。这个对话之后不再询问，关闭「查询本机内容」即可撤销。"},conversation,()=>this.approved.has(key));
      check();
      this.approved.add(key);
    }
    const started = performance.now();
    let items:(Place & {key:string;etag:string;kind:string;state:string;text:string;maybe?:boolean})[];
    if (similar || picture) {
      if (similar) {
        const file = (await this.manifest({root,paths:[similar]})).files[0];
        if (!file || !await rpc.call("validSource",[file])) throw new Error("参考图片还没有分析，或者已经变化");
      }
      const data = await rpc.call<Result>("search",[{q:picture,root,semantic:true,similar,split:true,maybe:true},"assistant"]);
      if (data.offline) throw new Error("助手需要联网核验");
      items = data.hits.slice(0,limit).map(h=>({...h,text:""}));
    } else items = (await rpc.call<{items:typeof items}>("contentSearch",[{root,terms,limit}])).items;
    const {covered,total} = await rpc.call<{total:number;covered:number}>("coverage",[root]);
    check();
    if (!this.opt.online()) throw new Error("助手需要联网核验");
    this.queried("助手",items.length,Math.round(performance.now()-started),0);
    return {covered,total,items:items.map(h=>({path:"/"+h.key,etag:h.etag,kind:h.kind,partial:h.state!=="ready",text:mask(h.text),page:h.page,chapter:h.chapter,line:h.line,second:h.second,...(h.maybe ? {maybe:true} : {})}))};
  }
  private async assistant(rpc:Channel, value:unknown) {
    if (String((value as {name?:unknown})?.name).startsWith("knowledge_")) return this.knowledge(rpc,value);
    if (["local_search","local_similar"].includes((value as {name:string}).name)) return this.local(rpc,value);
    // 以下是 2.20.3 及更早的服务器使用的协议：每次确认，先给编号，再逐个片段确认。
    const revision = this.accessRevision;
    const {name,root,conversation,q,reference,ref,semantic} = value as Record<string,string>;
    if (!this.opt.online() || !normalPath(root) || root && !root.endsWith("/") || !conversation) throw new Error("助手当前不可用");
    for (const [k,g] of this.grants) if (g.expires<Date.now()) this.grants.delete(k);
    if (name==="read_evidence") {
      const grant = this.grants.get(ref);
      const hit = grant?.hits.find(item=>item.ref===reference);
      if (!hit || !grant || grant.conversation!==conversation || grant.root!==root || !hit.key.startsWith(root))
        throw new Error("片段已过期，请重新搜索");
      if (grant.expires<=Date.now()) throw new Error("片段已失效");
      grant.hits = grant.hits.filter(h=>h!==hit);
      if (!await rpc.call("valid",[hit,await this.fresh(hit)]) || !this.grants.has(ref)) throw new Error("片段已失效");
      const snippet = mask(hit.text.slice(0,320));
      await this.confirm({title:"将此片段提供给助手和所选模型？",items:[{label:"文件",text:"/"+hit.key},{label:"片段",text:snippet}],
        detail:"片段会保留在对话中，不发送原件。"},conversation);
      const file = await this.fresh(hit);
      if (!await rpc.call("valid",[hit,file]) || grant.expires<Date.now() || !this.grants.has(ref)) throw new Error("片段已失效");
      return {path:"/"+hit.key, text:snippet, page:hit.page, line:hit.line, second:hit.second};
    }
    if (!["search_content","find_similar","index_status"].includes(name)) throw new Error("工具不可用");
    const similar = name==="find_similar" ? reference : undefined;
    if (similar && (!normalPath(similar,root) || !similar.startsWith(root))) throw new Error("参考文件无效");
    await this.confirm({title:"允许助手查询本机索引？",items:[{label:"范围",text:root ? "/"+root : "全部已分析的文件"},similar ? {label:"相似于",text:"/"+similar} : {label:"查询",text:q || "覆盖情况"}],
      detail:"只向服务器和所选模型提供数量与临时编号，不发送原件、路径和正文。"},conversation);
    if (revision!==this.accessRevision) throw new Error("索引授权已撤销");
    if (similar) {
      const file = (await this.manifest({root,paths:[similar]})).files[0];
      if (!file || !await rpc.call("validSource",[file])) throw new Error("参考图片已变化");
    }
    if (name==="index_status") {
      const data = await rpc.call<{total:number;covered:number}>("coverage",[root]);
      if (revision!==this.accessRevision) throw new Error("索引授权已撤销");
      return {covered:data.covered,total:data.total,ref:randomUUID(),items:[],more:false};
    }
    const data = await rpc.call<Result>("search",[{q:q||"",root,semantic:!!semantic,similar,split:true},"assistant"]);
    if (revision!==this.accessRevision || data.offline || !this.opt.online()) throw new Error("助手需要联网核验");
    const refId = randomUUID();
    const hits = name==="index_status" ? [] : data.hits.slice(0,5);
    if (this.grants.size>=32) this.grants.delete(this.grants.keys().next().value!);
    if (hits.length) this.grants.set(refId,{conversation,root,hits,expires:Date.now()+900000});
    return {covered:data.covered,total:data.total,ref:refId,items:hits.map(h=>h.ref),more:data.next!==null || data.hits.length>5};
  }
  /** 导出诊断信息时附上的当前状态。没有建立过索引时不创建数据库。 */
  async snapshot():Promise<Detail> {
    const {policy:p,...s} = await this.request({op:"status"}) as {policy?:Policy;counts:Record<string,number>;bytes:number;pending?:number;busy?:boolean;mode?:string;message?:string;
      progress?:{last:number;scanned:number;processed:number;trial:boolean};delta?:{last:number}};
    // 不为导出诊断解密全库的文件头。
    const metrics=await this.request({op:"metrics"}) as Detail & {queue?:{bases:number;sinceFullMs?:number}};
    const day = (at?:number) => at ? new Date(at).toISOString() : "没有";
    return clean({...(p ? {settings:outline(p)} : {}),files:s.counts,waiting:s.pending,bytes:s.bytes,busy:s.busy,mode:s.mode,message:s.message,bases:metrics.queue?.bases ?? 0,...metrics,
      lastFull:day(metrics.queue?.sinceFullMs===undefined ? undefined : Date.now()-metrics.queue.sinceFullMs),lastUpdate:day(s.delta?.last),scanned:s.progress?.scanned,trial:s.progress?.trial});
  }
  async request(input:Request) {
    const {op} = input, started = performance.now();
    try {
      const result = await this.handle(input), ms = Math.round(performance.now()-started);
      if (LOGGED[op]) this.log("info",LOGGED[op],op==="start" || op==="trial" ? outline(input.value as Policy)
        : op==="knowledgeSave" ? {folders:(input.value as {folders?:unknown[]})?.folders?.length,download:(result as Base).origin==="fetch",limit:(result as Base).limit,assistant:(result as Base).access} : {ms});
      else if (op==="knowledgeSearch") this.queried("界面",(result as {items:unknown[]}).items.length,ms,(input.value as {ids?:unknown[]})?.ids?.length);
      else if (op==="search" && ms>=1000) this.log("info","搜索较慢",{ms,total:(result as Result).total,images:!!(input.value as {semantic?:boolean})?.semantic});
      return result;
    } catch (error) {
      // 取消、换账号和「请输入两个字」这类提示不是故障。
      const text = error instanceof Error ? error.message : "";
      if (!["索引会话已失效","已停止","等待联网"].includes(text) && (known(error) || !/^[\u4e00-\u9fff]/.test(text))) this.log("warn","操作失败",{op,reason:cause(error)});
      throw error;
    }
  }
  private queried(from:string, results:number, ms:number, bases?:number) {
    this.log("info",bases===0 ? "查询本机内容" : "查找知识库",{from,results,ms,bases,byMeaning:this.opt.models.meaning.status().ready,reranked:this.opt.models.rerank.status().ready});
  }
  private async handle({op,value,confirmed}:Request) {
    const epoch = this.epoch;
    this.assert(epoch);
    const model = this.opt.models.clip;
    if (op==="install" || op==="removeModel") {
      if (!confirmed) await this.confirm(op==="install"?{title:"下载中文搜图模型？",accept:"下载",detail:
        "从 Hugging Face 下载约 721 MB 的 Chinese-CLIP 模型和词表。图片不会上传。"}:{title:"移除本机模型？",accept:"移除",detail:"这台电脑上的其他账号也将无法使用模型。已生成的索引仍然保留。"});
      this.runtime.close();
      if (op==="install") void model.prepare(true).then(()=>this.schedule(1));
      else await model.remove();
      return;
    }
    // 其他几套模型：说明与确认由页面显示。
    const extra = /^(install|remove|stop)(Meaning|Ocr|Speech|Rerank)$/.exec(op);
    if (extra) {
      const chosen = this.opt.models[extra[2].toLowerCase() as "meaning"|"ocr"|"speech"|"rerank"];
      if (extra[1]==="stop") chosen.stop();
      else if (extra[1]==="install") void chosen.prepare(true).then(()=>{ if (chosen.status().ready) this.schedule(1); });
      else { this.runtime.close(); await chosen.remove(); }
      return;
    }
    // 文件助手直接执行的写入：页面只能说明「有变化」，不能指定路径。
    if (op==="filesChanged") { this.changed({paths:[],all:true}); return; }
    if (op==="revokeAssistant") { this.revoke(); return; }
    if (op==="knowledgeOutcome") {
      if (value===true) this.metrics.answers.verified++;
      else if (value===false) this.metrics.answers.insufficient++;
      return;
    }
    if (op==="metrics") {
      const data=this.rpc ? await this.rpc.call<Detail>("metrics") : {};
      this.assert(epoch);
      const {manifest,assistant,answers,transfer}=this.metrics;
      return clean({...data,manifest:manifest.summary(),assistant:assistant.summary(),answers,transfer});
    }
    if (op==="status") this.checkModels();
    if (op==="knowledge") { this.opt.models.meaning.check(); this.opt.models.rerank.check(); }
    // 还没有索引时不为了列出知识库而创建数据库。
    if (op==="knowledge" && !this.rpc && !this.starting && !fs.existsSync(this.file)) return {fetchLimits:FETCH_LIMITS,bases:[],busy:false,message:"",meaning:this.opt.models.meaning.status(),rerank:this.opt.models.rerank.status()};
    if (op==="stopDownload") { model.stop(); return; }
    if (op==="status" && !this.rpc && !fs.existsSync(this.file)) return {...this.modelStates(),counts:{},bytes:0};
    if (!this.rpc && !this.starting) this.starting = this.connect(epoch).finally(()=>{ if (epoch===this.epoch) this.starting=undefined; });
    const rpc = this.rpc ?? await this.starting!;
    this.assert(epoch);
    if (op==="capture") {
      // 播放窗口回传的画面：核对版本后编码，由工作线程按设置和范围决定是否收录。
      if (!await model.available()) return false;
      const input=value as {file:string;etag:string;second:number;bytes:Uint8Array};
      if (!input || typeof input.file!=="string" || !normalPath(input.file) || !(input.bytes instanceof Uint8Array) || input.bytes.byteLength>256*1024 ||
          typeof input.second!=="number" || !Number.isFinite(input.second)) throw Error("视频采样请求无效");
      const file=(await this.manifest({root:"",paths:[input.file]})).files[0];
      if (!file || file.etag!==input.etag || file.kind!=="video") throw Error("视频已变化");
      const vector=await this.runtime.run("image",input.bytes,0);
      if (!(vector instanceof Float32Array)) return false;
      this.assert(epoch);
      return await rpc.call("capture",[file,input.second,vector]);
    }
    let result: unknown;
    if (op==="status") result = {...await rpc.call<object>(op,[value==="dependencies"]),...this.modelStates()};
    else if (op==="start" || op==="trial") {
      const p = policy(value as Policy);
      if (!confirmed) await this.confirm({title:"分析这些文件夹？",accept:"开始分析",items:[{label:"文件夹",text:p.roots.map(x=>x ? "/"+x : "全部文件").join("\n")}],detail:"索引在本机加密保存。移出范围的文件及其标签会清除。"+
        (p.assets?"将联网读取已登记的字幕和歌词。":"只处理本机已保存的内容和服务器目录元信息。")+
        (p.playback?"将采集播放中的画面。":"")+(p.localVideo?"将抽样分析完整本机视频。":"")+
        (p.offline?"断网仍可查询本机副本。":"")});
      this.revoke(); this.runtime.close();
      await rpc.call("start",[p,op==="trial"]); this.schedule(); this.opt.reset();
    } else if (op==="localCover") {
      result=await this.localCover(rpc,value,epoch);
    } else if (KNOWLEDGE.includes(op)) {
      // 收紧授权或改范围后，之前的确认不再有效。
      if (op==="knowledgeSave" || op==="knowledgeDelete") this.revoke();
      result = await rpc.call(op,op==="knowledgeSearch" ? [value,"ui"] : [value]);
      if (op==="knowledge") result = {...result as object,fetchLimits:FETCH_LIMITS,meaning:this.opt.models.meaning.status(),rerank:this.opt.models.rerank.status()};
      if (op==="knowledgeSave") this.schedule();
    } else if (op==="saveSearch" || op==="deleteSearch") {
      result=await rpc.call(op,[value]);
    } else if (op==="indexInclude") {
      // 改了分析范围，助手之前得到的同意不再有效。
      this.revoke();
      result=await rpc.call(op,[value]); this.schedule();
    } else if (op==="places" || op==="redo" || op==="indexInfo" || op==="indexContext") {
      result=await rpc.call(op,[value]);
    } else if (op==="tag") {
      const {hit,labels}=value as {hit:Hit;labels:string[]};
      result=await rpc.call(op,[hit,labels]);
    } else if (op==="external") result = await this.external(rpc,value as Record<string,unknown>);
    else if (op==="assistant") {
      const name=(value as {name?:string})?.name;
      result = name && ["knowledge_search","knowledge_read","knowledge_files"].includes(name)
        ? await this.metrics.assistant.measure(()=>this.assistant(rpc,value)) : await this.assistant(rpc,value);
    }
    else if (op==="search") {
      const query = value as Query;
      if (query.similar) {
        if (!normalPath(query.similar)) throw new Error("图片路径无效");
        if (this.opt.online()) {
          const file = (await this.manifest({root:"",paths:[query.similar]})).files[0];
          if (!file || !await rpc.call("validSource",[file])) throw new Error("参考图片已变化");
        }
      }
      result = await rpc.call<Result>(op,[value,"ui"]);
    } else if (op==="quickSearch") {
      // 顶部搜索框：单独的通道，不打断检索页正在进行的查询。
      result = await rpc.call<Result>("search",[{q:(value as {q?:unknown})?.q,source:"content",split:true},"palette"]);
    } else if (op==="verify") {
      const hit = value as Hit;
      result = await rpc.call("valid",[hit,await this.fresh(hit)]);
    } else if (op==="cancelSearch") {
      result = await rpc.call(op,["ui"]);
    } else if (["pause","resume","preview","refresh","local","changed","retryFailed","clear"].includes(op)) {
      if (op==="clear") {
        if (!confirmed) await this.confirm({title:"关闭并清除本机智能索引？",accept:"清除",detail:"删除本账号的索引和分析进度，保留模型、本机副本及云端文件。"});
        this.revoke(); this.runtime.close();
      }
      if (op==="pause") this.runtime.close();
      result = await rpc.call(op,[value]);
      if (op==="clear") { this.metrics=diagnostics(); this.networkFailures=0; clearTimeout(this.timer); clearInterval(this.journalTimer); this.journalTimer = undefined; this.opt.reset(); }
      if (op==="resume") this.schedule();
    } else throw new Error("不支持的索引操作");
    this.assert(epoch);
    const tier = await this.opt.store.indexIdentity();
    const fingerprint = tier && createHash("sha256").update(tier.key).digest("hex");
    tier?.key.fill(0);
    if (!tier || tier.bucket!==this.opt.bucket || tier.namespace!==this.opt.namespace || fingerprint!==this.fingerprint) {
      this.halt(); throw new Error("索引账号已变化");
    }
    this.assert(epoch);
    return result;
  }
}
