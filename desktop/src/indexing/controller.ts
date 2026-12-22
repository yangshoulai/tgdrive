import { dialog, powerMonitor, type BrowserWindow } from "electron";
import { Worker } from "node:worker_threads";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Upstream } from "../engine/keys.js";
import type { LocalStore } from "../store.js";
import { Channel, Owned } from "../engine/channel.js";
import { checkFile } from "../local-paths.js";
import { normalPath } from "../assistant-access.js";
import { ModelFiles } from "./models.js";
import { VideoSource } from "./video-source.js";
import { Runtime } from "./runtime.js";
import { policy, type Policy, type Source, type Hit, type Query } from "./catalog.js";

type Options = {
  current: () => boolean; folder:string; store: LocalStore; upstream: Upstream; csrf:string; bucket:number; namespace:string;
  online:()=>boolean; playing:()=>boolean; window:()=>BrowserWindow|null; models:ModelFiles; reset:()=>void;
};
type Result = { hits:Hit[]; total:number; covered:number; offline:boolean; next:number|null; snapshot:string };
/** confirmed：设置窗口已经显示过确认框，由主进程核对来源后写入，不接受其他窗口传来的值。 */
type Request = { op:string; value?:unknown; confirmed?:boolean };
type Grant = { expires:number; conversation:string; root:string; hits:Hit[] };

export class IndexController {
  private worker?: Worker;
  private rpc?: Channel;
  private starting?: Promise<Channel>;
  private epoch = 0;
  private runtime:Runtime;
  private timer?: NodeJS.Timeout;
  private localTimer?: NodeJS.Timeout;
  private pressureTimer?: NodeJS.Timeout;
  private lastLocal = 0;
  private stopped = false;
  private fingerprint = "";
  private accessRevision = 0;
  private revoke() { this.accessRevision++; this.grants.clear(); }
  private grants = new Map<string,Grant>();
  /**
   * 正在分析的原件留在主进程，工作线程只拿句柄：解析器和识别程序直接读这里的字节，
   * 原件不再在主线程和索引线程之间来回复制。工作线程分析完一个文件就释放。
   */
  private inputs = new Map<string,{bytes:Uint8Array;at:number}>();
  private hold(bytes:Uint8Array) {
    const now = Date.now();
    for (const [k,v] of this.inputs) if (now-v.at>120_000) this.inputs.delete(k);
    while (this.inputs.size >= 4) this.inputs.delete(this.inputs.keys().next().value!);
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
  constructor(private opt:Options) {
    this.runtime = new Runtime(opt.models);
    this.file = path.join(opt.folder,"smart-index.sqlite");
    if (fs.existsSync(this.file)) this.schedule(8000);
  }
  private assert(epoch = this.epoch) {
    if (this.stopped || epoch !== this.epoch || !this.opt.current()) throw new Error("索引会话已失效");
  }
  suspend() {
    this.epoch++; this.declined.clear();
    this.opt.models.stop();
    this.abort.abort(); this.abort = new AbortController();
    clearTimeout(this.timer); this.timer = undefined;
    clearTimeout(this.localTimer); this.localTimer = undefined;
    clearTimeout(this.pressureTimer); this.pressureTimer = undefined;
    this.revoke(); this.runtime.close(); this.inputs.clear();
    this.rpc?.close(); this.rpc = undefined;
    if (this.worker) void this.worker.terminate();
    this.worker = undefined; this.starting = undefined;
    this.opt.reset();
  }
  close() { this.stopped = true; this.suspend(); }
  /** 定期检查：工作线程决定继续未完成的全量核对、做全量核对（每 6 小时）还是只做增量处理。 */
  schedule(delay = 15_000) {
    if (this.stopped || !fs.existsSync(this.file)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped || !this.opt.current()) return;
      if (this.opt.online()) void this.request({op:"refresh"}).catch(()=>undefined);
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
      if (this.stopped || !this.opt.current() || !this.opt.online()) return;
      this.lastLocal = Date.now();
      void this.request({op:"local"}).catch(()=>undefined);
    }, wait);
    this.localTimer.unref();
  }
  private async manifest(request: unknown, signal?: AbortSignal) {
    this.assert();
    if (!this.opt.online()) throw new Error("等待联网");
    const res = await this.opt.upstream("/api/user/v1/cache/index-files",{method:"POST",
      headers:{"content-type":"application/json","x-csrf-token":this.opt.csrf},
      body:JSON.stringify(request),signal:AbortSignal.any([signal ?? this.abort.signal,this.abort.signal,AbortSignal.timeout(30_000)])});
    if (!res.ok) {
      await res.body?.cancel();
      if ([401,403,503].includes(res.status)) this.suspend();
      throw new Error(res.status === 404 ? "请先更新服务器以支持智能索引" : "无法核对索引范围");
    }
    const data = await res.json() as {bucket:number;files:Source[];cursor:string|null};
    if (data.bucket!==this.opt.bucket || !Array.isArray(data.files) || data.files.some(f=>!normalPath(f.key) || !f.key || f.key.endsWith("/")))
      throw new Error("文件清单不正确");
    return data;
  }
  private async asset(key:string, asset:Source["assets"][number], signal?:AbortSignal) {
    if (!normalPath(key) || !Number.isSafeInteger(asset.size) || asset.size<0 || !/^[a-f0-9]{32}$/.test(asset.id) || asset.size>2*1024**2) throw new Error("资源无效");
    const res = await this.opt.upstream("/api/user/v1/media/asset?"+new URLSearchParams({path:key,id:asset.id}),
      {headers:{"x-tessera-background":"cache"},signal:AbortSignal.any([this.abort.signal,signal ?? this.abort.signal,AbortSignal.timeout(30_000)])});
    if (!res.ok || !res.body) { await res.body?.cancel(); throw new Error("无法读取已登记资源"); }
    const out = Buffer.alloc(asset.size);
    let offset = 0;
    for await (const part of res.body) { out.set(part,offset); offset+=part.length; }
    if (offset!==out.length) throw new Error("资源已变化");
    return out;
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
    if (!playback && this.opt.playing()) return "正在播放，稍后继续";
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
    const failed = () => { if (worker === this.worker) this.suspend(); };
    worker.on("error",failed); worker.on("exit",failed);
    const rpc = this.rpc = new Channel(worker,async (method,args,signal)=>{
      this.assert(epoch); signal?.throwIfAborted();
      const [a,b,c] = args;
      switch(method) {
        case "online": return this.opt.online();
        case "manifest": return this.manifest(a,signal);
        case "pressure": return this.pressure(a===true,b===true);
        case "sample": return this.videoFrames(a as Source,(b as number[]).filter(Number.isInteger),epoch,false);
        case "ready": return this.opt.models.available();
        case "input": {
          const f = a as Source;
          if (!normalPath(f.key) || !f.key) throw new Error("索引来源无效");
          const bytes = await this.opt.store.indexInput(identity.namespace,f,b===true,c===true);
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
          const pages = (Array.isArray(b) ? b : []).filter(Number.isInteger).slice(0,100) as number[];
          const rendered = await this.runtime.run("pdf-pages",{bytes:this.held(a),pages},c as number);
          if (!Array.isArray(rendered)) return {unsupported:true};
          const out: {page:number;items?:unknown[];error?:string}[] = [];
          for (const page of rendered as {page:number;bytes:Uint8Array}[]) {
            this.assert(epoch);
            try {
              const result = await this.runtime.run("ocr",page.bytes,c as number) as {items?:unknown[];unsupported?:boolean;error?:string};
              if (result.unsupported) return {unsupported:true};
              out.push({page:page.page,items:result.items,error:result.error});
            } catch { out.push({page:page.page,error:"ocr"}); }
          }
          return out;
        }
        case "probe": {
          const files = a as (Source & {original?:boolean})[];
          if (!Array.isArray(files) || files.some(f => !f || !normalPath(f.key) || !f.key)) throw new Error("索引来源无效");
          const out: boolean[] = [];
          for (let i = 0; i < files.length; i += 500) out.push(...await this.opt.store.indexProbe(identity.namespace, files.slice(i, i + 500)));
          return out;
        }
        case "asset": return this.asset(a as string,b as Source["assets"][number],signal);
        case "process": {
          const kinds = ["text","image","ocr","speech","pdf","epub","snapshot","archive","document","spreadsheet","presentation"];
          if (!kinds.includes(a as string)) throw new Error("不支持的索引请求");
          // 原件按句柄取主进程里的那份；视频采样的小图和查询文字直接随请求传来。
          const input = typeof b==="object" && b!==null && "handle" in b ? this.held((b as {handle:string}).handle) : b as Uint8Array | string;
          return this.runtime.run(a as string,input,c as number);
        }
        default: throw new Error("不支持的索引请求");
      }
    });
    this.opt.models.check();
    return rpc;
  }
  private async videoFrames(file:Source, done:number[], epoch:number, cover:boolean) {
    if (file.kind!=="video" || !normalPath(file.key) || this.opt.playing() ||
        !await this.opt.store.indexInput(this.opt.namespace,file,true,true)) return null;
    this.assert(epoch);
    const copy=await this.opt.store.localCopy(file.etag);
    if (!copy) return null;
    try {
      this.assert(epoch);
      if (copy.size!==file.size || this.opt.playing()) return null;
      const mime=/\.webm$/i.test(file.key)?"video/webm":/\.mkv$/i.test(file.key)?"video/x-matroska":"video/mp4";
      return await this.runtime.run(cover?"video-cover":"video",{source:new VideoSource(copy,mime,cover ? 16 : 256),done},2);
    } finally { copy.release(); }
  }

  // 只在本机副本中取材，解析器只返回一张小图，不写文件、封面或索引。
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
      const bytes=await this.opt.store.indexInput(this.opt.namespace,file,false);
      this.assert(epoch);
      if (!(bytes instanceof Uint8Array)) return null;
      data=await this.runtime.run(file.kind==="pdf"?"pdf-cover":"image-cover",bytes,2);
    }
    if (!(data instanceof Uint8Array) || !data.length || data.length>128*1024 || !await lookup()) return null;
    return data;
  }

  // 用户拒绝后模型常会换个说法立刻重试：同一对话 60 秒内不再弹窗，直接告诉模型停止。
  private declined = new Map<string,number>();
  private async confirm(title:string,detail:string,conversation?:string) {
    const epoch = this.epoch;
    const refused = "用户拒绝了本机索引查询。不要再调用本机索引工具，直接回复用户；用户之后可以再次要求查询。";
    for (const [k,t] of this.declined) if (t<Date.now()) this.declined.delete(k);
    if (conversation && this.declined.has(conversation)) throw new Error(refused);
    const win = this.opt.window();
    if (!win || win.isDestroyed()) throw new Error("请打开工作区");
    const {response} = await dialog.showMessageBox(win,{type:"question",message:title,detail,
      buttons:["取消","允许"],defaultId:0,cancelId:0,noLink:true});
    this.assert(epoch);
    if (response===1) return;
    if (!conversation) throw new Error("用户已取消");
    this.declined.set(conversation,Date.now()+60_000);
    throw new Error(refused);
  }
  private async fresh(hit:Hit) {
    const item = (await this.manifest({root:"",paths:[hit.key]})).files[0];
    if (!item || item.etag!==hit.etag || item.size!==hit.size) throw new Error("文件已变化或无法访问");
    return item;
  }
  private async assistant(rpc:Channel, value:unknown) {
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
      const snippet = hit.text.slice(0,320).replace(/(?:bearer\s+|(?:password|token|secret|api[_-]?key|密码)\s*[:=]\s*)\S+/gi,"[已遮蔽]");
      await this.confirm("将此片段提供给助手和所选模型？","会保留在对话中，不发送原件。请先检查以下内容。\n\n/"+hit.key+"\n"+snippet,conversation);
      const file = await this.fresh(hit);
      if (!await rpc.call("valid",[hit,file]) || grant.expires<Date.now() || !this.grants.has(ref)) throw new Error("片段已失效");
      return {path:"/"+hit.key, text:snippet, page:hit.page, line:hit.line, second:hit.second};
    }
    if (!["search_content","find_similar","index_status"].includes(name)) throw new Error("工具不可用");
    const similar = name==="find_similar" ? reference : undefined;
    if (similar && (!normalPath(similar,root) || !similar.startsWith(root))) throw new Error("参考文件无效");
    await this.confirm("允许本次查询本机索引？","范围 /"+root+"\n"+(similar || q || "覆盖情况")+"\n只向服务器和所选模型提供数量与临时编号，不发送原件、路径和正文。",conversation);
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
    const data = await rpc.call<Result>("search",[{q:q||"",root,semantic:!!semantic,similar},"assistant"]);
    if (revision!==this.accessRevision || data.offline || !this.opt.online()) throw new Error("助手需要联网核验");
    const refId = randomUUID();
    const hits = name==="index_status" ? [] : data.hits.slice(0,5);
    if (this.grants.size>=32) this.grants.delete(this.grants.keys().next().value!);
    if (hits.length) this.grants.set(refId,{conversation,root,hits,expires:Date.now()+900000});
    return {covered:data.covered,total:data.total,ref:refId,items:hits.map(h=>h.ref),more:data.next!==null || data.hits.length>5};
  }
  async request({op,value,confirmed}:Request) {
    const epoch = this.epoch;
    this.assert(epoch);
    const model = this.opt.models;
    if (op==="install" || op==="removeModel") {
      if (!confirmed) await this.confirm(op==="install"?"下载中文搜图模型？":"移除本机模型？",op==="install"?
        "从 Hugging Face 下载约 721 MiB 的 Chinese-CLIP 模型和词表。图片不会上传。":"这台电脑上的其他账号也将无法使用模型。已生成的索引仍然保留。");
      this.runtime.close();
      if (op==="install") void model.prepare(true).then(()=>this.schedule(1));
      else await model.remove();
      return;
    }
    if (op==="revokeAssistant") { this.revoke(); return; }
    if (op==="status") model.check();
    if (op==="stopDownload") { model.stop(); return; }
    if (op==="status" && !this.rpc && !fs.existsSync(this.file)) return {models:model.status(),counts:{},bytes:0};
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
      const vector=await this.runtime.run("image",input.bytes,2);
      if (!(vector instanceof Float32Array)) return false;
      this.assert(epoch);
      return await rpc.call("capture",[file,input.second,vector]);
    }
    let result: unknown;
    if (op==="status") result = {...await rpc.call<object>(op),models:model.status()};
    else if (op==="start" || op==="trial") {
      const p = policy(value as Policy);
      if (!confirmed) await this.confirm("允许分析这些普通目录？",p.roots.map(x=>"/"+x).join("\n")+"\n\n在本机加密保存。移出范围的文件及其标签会清除。"+
        (p.assets?"将联网读取已登记的字幕和歌词。":"只处理本机已保存的内容和服务器目录元信息。")+
        (p.playback?"将采集播放中的画面。":"")+(p.localVideo?"将抽样分析完整本机视频。":"")+
        (p.offline?"断网仍可查询本机副本。":""));
      this.revoke(); this.runtime.close();
      await rpc.call("start",[p,op==="trial"]); this.schedule(); this.opt.reset();
    } else if (op==="localCover") {
      result=await this.localCover(rpc,value,epoch);
    } else if (op==="saveSearch" || op==="deleteSearch") {
      result=await rpc.call(op,[value]);
    } else if (op==="tag") {
      const {hit,labels}=value as {hit:Hit;labels:string[]};
      result=await rpc.call(op,[hit,labels]);
    } else if (op==="assistant") result = await this.assistant(rpc,value);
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
    } else if (op==="verify") {
      const hit = value as Hit;
      result = await rpc.call("valid",[hit,await this.fresh(hit)]);
    } else if (op==="cancelSearch") {
      result = await rpc.call(op,["ui"]);
    } else if (["pause","resume","preview","refresh","local","retryFailed","clear"].includes(op)) {
      if (op==="clear") {
        if (!confirmed) await this.confirm("关闭并清除本机智能索引？","删除本账号的索引和分析进度，保留模型、本机副本及云端文件。");
        this.revoke(); this.runtime.close();
      }
      if (op==="pause") this.runtime.close();
      result = await rpc.call(op,[value]);
      if (op==="clear") { clearTimeout(this.timer); this.opt.reset(); }
      if (op==="resume") this.schedule();
    } else throw new Error("不支持的索引操作");
    this.assert(epoch);
    const tier = await this.opt.store.indexIdentity();
    const fingerprint = tier && createHash("sha256").update(tier.key).digest("hex");
    tier?.key.fill(0);
    if (!tier || tier.bucket!==this.opt.bucket || tier.namespace!==this.opt.namespace || fingerprint!==this.fingerprint) {
      this.suspend(); throw new Error("索引账号已变化");
    }
    this.assert(epoch);
    return result;
  }
}
