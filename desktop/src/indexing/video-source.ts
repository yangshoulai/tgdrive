import { randomUUID } from "node:crypto";
import type { LocalCopy } from "../transfer/downloads.js";
import { BLOCK_SIZE } from "../engine/crypto.js";

/** 立即归还一块的内存。每秒读几百 MB 时等垃圾回收会来不及，主进程会涨到 1 GB 以上。 */
function free(bytes:Uint8Array|null|undefined) {
  if (bytes && bytes.buffer instanceof ArrayBuffer && bytes.byteLength===bytes.buffer.byteLength) (bytes.buffer as ArrayBuffer & { transfer(size:number):ArrayBuffer }).transfer(0);
}
/** 仅在隔离会话中处理精确地址。没有网关、凭据、磁盘路径或回源回调。 */
export class VideoSource {
  readonly url="tessera-index://video/"+randomUUID();
  private closed=false;
  private reads=0;
  /** 最近用过的两块。文档按几十 KB 一段读取，相邻的几段多半在同一块里，不必每次都重新解密。 */
  private recent:{index:number;bytes:Promise<Uint8Array|null|undefined>}[]=[];
  private block(index:number) {
    const kept=this.recent.find(x=>x.index===index);
    if (kept) return kept.bytes;
    const bytes=this.copy.read(index);
    bytes.catch(()=>undefined);
    const last=this.recent[1];
    this.recent=[{index,bytes},...this.recent].slice(0,2);
    // 本机副本的每一块都是单独分配给这里的（有 released 的来源），换下时没有别处在用；等着它的读取排在前面，已经取走了自己的一段。
    if (last && this.released) void last.bytes.then(free,()=>undefined);
    return bytes;
  }
  /** released：不再读取时调用一次。文档分批读取，来源要一直保留到最后一批。 */
  constructor(private copy:Pick<LocalCopy,"size">&{read(block:number):Promise<Uint8Array|null|undefined>},private mime:string,private maxReads=256,private released?:()=>void) {}
  get size() { return this.copy.size; }
  /** 整份读进内存，只用于要把文件交给系统识别程序时。读不全时返回 null。 */
  async bytes() {
    const out=new Uint8Array(this.size);
    for (let at=0;at<out.length;at+=BLOCK_SIZE) {
      const block=this.closed ? null : await this.copy.read(at/BLOCK_SIZE);
      if (!block || block.length<Math.min(BLOCK_SIZE,out.length-at)) return null;
      out.set(block,at);
    }
    return out;
  }
  close() { this.closed=true; this.recent=[]; this.released?.(); this.released=undefined; }
  response(req:Request) {
    const {size}=this.copy;
    if (this.closed || req.url!==this.url || !["GET","HEAD"].includes(req.method)) return new Response(null,{status:403,headers:{"access-control-allow-origin":"*"}});
    const range=req.headers.get("range");
    const match=range && /^bytes=(\d+)-(\d*)$/.exec(range);
    let start=match?Number(match[1]):0;
    const end=match && match[2]?Math.min(Number(match[2]),size-1):size-1;
    if (range && !match || !Number.isSafeInteger(start) || start>end) return new Response(null,{status:416});
    // 解析页是 file:// 来源，取帧要以 CORS 方式加载；地址随机且只在隔离会话里可达。
    const headers={"access-control-allow-origin":"*","accept-ranges":"bytes","content-type":this.mime,"cache-control":"no-store","content-length":String(end-start+1),
      ...(match?{"content-range":"bytes "+start+"-"+end+"/"+size}:{})};
    let cancelled=false;
    const body=new ReadableStream<Uint8Array>({
      pull:async controller=>{
        if (this.closed || ++this.reads>this.maxReads) throw Error("视频采样读取已停止");
        const bytes=await this.block(Math.floor(start/BLOCK_SIZE));
        if (cancelled) return;
        if (this.closed || !bytes) throw Error("视频副本已失效");
        const from=start%BLOCK_SIZE;
        // 复制出要交付的一段：整块可能马上被换下并释放。
        const slice=new Uint8Array(bytes.subarray(from,from+end-start+1));
        if (!slice.length) throw Error("视频副本不完整");
        controller.enqueue(slice);
        start+=slice.length;
        if (start>end) controller.close();
      },
      cancel(){cancelled=true;},
    },{highWaterMark:0});
    return new Response(req.method==="HEAD"?null:body,{status:match?206:200,headers});
  }
}
