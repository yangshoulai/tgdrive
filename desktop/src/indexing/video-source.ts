import { randomUUID } from "node:crypto";
import type { LocalCopy } from "../transfer/downloads.js";
import { BLOCK_SIZE } from "../engine/crypto.js";

/** 仅在隔离会话中处理精确地址。没有网关、凭据、磁盘路径或回源回调。 */
export class VideoSource {
  readonly url="tessera-index://video/"+randomUUID();
  private closed=false;
  private reads=0;
  constructor(private copy:Pick<LocalCopy,"size">&{read(block:number):Promise<Uint8Array|null|undefined>},private mime:string,private maxReads=256) {}
  close() { this.closed=true; }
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
        const bytes=await this.copy.read(Math.floor(start/BLOCK_SIZE));
        if (cancelled) return;
        if (this.closed || !bytes) throw Error("视频副本已失效");
        const from=start%BLOCK_SIZE;
        const slice=bytes.subarray(from,from+end-start+1);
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
