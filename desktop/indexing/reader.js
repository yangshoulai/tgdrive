// 在专用 Chromium 沙箱中解析，不共享工作区的 Cookie、文件接口或模型会话。
import { REASONS, documentBatches, inBytes, pdfStyle, pdfText } from "./documents.js";
// 浏览器解不了的格式（HEIC 等）回报不支持：有网格图时图像特征改用网格图，OCR 仍由系统识别原图。
async function smallCover(source,w,h) {
  const scale=Math.min(1,128/Math.max(w,h));
  const canvas=new OffscreenCanvas(Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale)));
  const ctx=canvas.getContext("2d");
  ctx.imageSmoothingQuality="high";
  ctx.drawImage(source,0,0,canvas.width,canvas.height);
  return new Uint8Array(await (await canvas.convertToBlob({type:"image/webp",quality:.82})).arrayBuffer());
}

async function image(bytes,cover=false) {
  const type = mime(bytes);
  if (!type || !(await ImageDecoder.isTypeSupported(type))) return UNSUPPORTED;
  const decoder = new ImageDecoder({ data: bytes, type, preferAnimation: false });
  try {
    const { image: frame } = await decoder.decode({ frameIndex: 0 });
    try {
      const w = frame.displayWidth, h = frame.displayHeight;
      if (!w || !h || w*h > 200_000_000) return UNSUPPORTED;
      if (cover) return await smallCover(frame,w,h);
      const side = Math.min(w, h);
      const canvas = new OffscreenCanvas(224, 224), ctx = canvas.getContext("2d", { alpha: false });
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(frame, (w-side)/2, (h-side)/2, side, side, 0, 0, 224, 224);
      return new Uint8Array(ctx.getImageData(0, 0, 224, 224).data.buffer);
    } finally { frame.close(); }
  } finally { decoder.close(); }
}
/** 透明图片里的内容是不是浅色：浅色的垫黑底，其余垫白底，文字才看得见。不透明的图片不受底色影响。 */
function lightInk(bitmap) {
  const canvas = new OffscreenCanvas(128,128), ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap,0,0,128,128);
  const {data} = ctx.getImageData(0,0,128,128);
  let light = 0, solid = 0;
  for (let i=0; i<data.length; i+=4) { solid += data[i+3]; light += data[i+3]*(data[i]*.3+data[i+1]*.59+data[i+2]*.11); }
  return solid > 0 && light/solid > 160;
}
/** 供文字识别的完整像素。相机照片按拍摄方向摆正；特别大的图缩到 1600 万像素以内，文字仍然清楚。 */
async function pixels(bytes) {
  const type = mime(bytes);
  if (!type || !(await ImageDecoder.isTypeSupported(type))) return UNSUPPORTED;
  const bitmap = await createImageBitmap(new Blob([bytes],{type}));
  try {
    if (bitmap.width*bitmap.height > 200_000_000) return UNSUPPORTED;
    const scale = Math.min(1, Math.sqrt(16_000_000/(bitmap.width*bitmap.height)));
    const width = Math.max(1,Math.round(bitmap.width*scale)), height = Math.max(1,Math.round(bitmap.height*scale));
    const canvas = new OffscreenCanvas(width,height), ctx = canvas.getContext("2d",{alpha:false,willReadFrequently:true});
    ctx.fillStyle=lightInk(bitmap) ? "#000" : "#fff"; ctx.fillRect(0,0,width,height);
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(bitmap,0,0,width,height);
    return { data:new Uint8Array(ctx.getImageData(0,0,width,height).data.buffer), width, height };
  } finally { bitmap.close(); }
}
function mime(b) {
  if (b[0] === 255 && b[1] === 216) return "image/jpeg";
  if (b[0] === 137 && b[1] === 80) return "image/png";
  if (b[0] === 71 && b[1] === 73) return "image/gif";
  if (b[0] === 66 && b[1] === 77) return "image/bmp";
  const tag = String.fromCharCode(...b.subarray(4, 12));
  if (String.fromCharCode(...b.subarray(8,12)) === "WEBP") return "image/webp";
  if (tag === "ftypavif" || tag === "ftypavis") return "image/avif";
  return null;
}
/** 按范围读取一份较大的文件，地址只在这个会话里有效。读不到时记下来：是副本变了，不是文件有问题。 */
function inUrl(url,size) {
  let fail;
  const gone=new Promise((_,reject)=>{ fail=reject; });
  gone.catch(()=>undefined);
  const file={ size, gone, lost:false, used:0, async read(from,to) {
    if (from>=to) return new Uint8Array(0);
    try {
      const res=await fetch(url,{headers:{range:`bytes=${from}-${to-1}`}}), bytes=new Uint8Array(await res.arrayBuffer());
      if (res.status!==206 || bytes.length!==to-from) throw Error();
      file.used+=bytes.length;
      return bytes;
    } catch (error) { file.lost=true; fail(error); throw error; }
  } };
  return file;
}
/** 解析器只取需要的部分：几百 MB 的 PDF 里大多是图片，读文字用不到。 */
async function openPdf(file) {
  const pdfjs=await engine(), options={ isEvalSupported: false, useWasm: false, enableXfa: false,
    disableFontFace: true, useSystemFonts: false, cMapUrl: new URL("./cmaps/", location.href).href,
    cMapPacked: true, standardFontDataUrl: new URL("./standard_fonts/",location.href).href };
  // 字节会转交给解析线程，留一份给超时后重新打开。
  if (file.lost===undefined) return pdfjs.getDocument({ ...options, data: (await file.read(0,file.size)).slice() });
  file.used=0;
  const range=new pdfjs.PDFDataRangeTransport(file.size,null);
  const task=pdfjs.getDocument({ ...options, range, disableAutoFetch: true, disableStream: true, rangeChunkSize: 64*1024 });
  range.requestDataRange=(from,to)=>void file.read(from,to).then(part=>range.onDataRange(from,part),()=>undefined);
  return task;
}
/** 读不到内容时解析器会一直等，这里一并结束。 */
const whole=(file,work)=>file.gone ? Promise.race([work,file.gone]) : work;
let loaded;
function engine() {
  loaded ??= import("./pdf.min.mjs").then(pdfjs => { pdfjs.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs"; return pdfjs; });
  return loaded;
}
/** 超过这么多页的分批读取。一批最多这么多页、这么多字、这么多毫秒，单独一页最多等这么久。 */
const LONG=500, STEP={pages:200,chars:600_000,ms:10_000}, PAGE_TIME=20_000, REOPEN=500*1024**2;
const within=(work,ms)=>{ let timer; return Promise.race([work,new Promise((_,fail)=>{ timer=setTimeout(()=>fail(new Error("timeout")),ms); })]).finally(()=>clearTimeout(timer)); };
async function pageItems(doc,number) {
  const page=await doc.getPage(number);
  try {
    return (await page.getTextContent()).items.filter(item => item.str !== undefined).map(({ str, transform: [a, b, , , x, y], width, height, hasEOL }) => ({ str, x, y, width, size: height || Math.hypot(a, b), eol: hasEOL, turned: Math.abs(b) > Math.abs(a) * 0.1 }));
  } finally { page.cleanup(); }
}
/**
 * 逐批读出 PDF 的文字层，没有总页数和总字数的上限。from 是起始页，style 是上次判断出的标题字号，续读时原样传回。
 * 正文层为空的页只记下页码，是否 OCR 由主进程按设置决定，需要时再单独渲染。读不出来的页记在 bad 里，不影响其他页。
 */
async function* pdf(file,{from=1,style}={}) {
  let task=await openPdf(file);
  try {
    let doc=await whole(file,task.promise), opened=from;
    const total=doc.numPages, long=total>LONG;
    const read=async number=>{
      try { return await within(whole(file,pageItems(doc,number)),PAGE_TIME); }
      catch (error) {
        if (file.lost) throw error;
        // 解析线程可能还卡在这一页上，换一个新的。
        if (error?.message==="timeout") { await task.destroy(); task=await openPdf(file); doc=await whole(file,task.promise); opened=number; }
        return null;
      }
    };
    const sample=async()=>{
      const pages=[];
      for (let i=0;i<40;i++) { const items=await read(1+Math.floor((i+.5)*total/40)); if (items) pages.push(items); }
      return pdfStyle(pages);
    };
    if (long) style??=await sample();
    let raw=[], at=[], blank=[], bad=[], chars=0, since=performance.now(), some=from>1;
    const take=()=>{ const out={pages:pdfText(raw,style),at,blank,bad,total,style}; raw=[]; at=[]; blank=[]; bad=[]; chars=0; since=performance.now(); return out; };
    for (let i=from;i<=total;i++) {
      // 取过的内容会一直留在解析线程里，攒多了重新打开。重新打开要再走一遍全部页面的目录，不能太频繁。
      if (file.used>REOPEN && i-opened>=300) { await task.destroy(); task=await openPdf(file); doc=await whole(file,task.promise); opened=i; }
      const items=await read(i);
      if (!items) bad.push(i);
      else { some=true; if (!items.some(item => item.str.trim())) blank.push(i); }
      raw.push(items??[]); at.push(i-1);
      chars+=(items??[]).reduce((n, item) => n + item.str.length, 0);
      const spent=performance.now()-since;
      if (i<total && (style ? raw.length>=STEP.pages || chars>=STEP.chars || spent>=STEP.ms : chars>2_000_000 || spent>=2*STEP.ms)) {
        style??=await sample();
        yield take();
      }
    }
    if (!some) throw Error();
    return take();
  } finally { await task.destroy(); }
}
async function pdfPages(file,pages,cover=false) {
  const task = await openPdf(file);
  const out = [];
  let total = 0;
  try {
    const doc = await whole(file,task.promise);
    for (const number of pages.slice(0, 100)) {
      if (!Number.isInteger(number) || number < 1 || number > doc.numPages) continue;
      const page = await doc.getPage(number);
      try {
        const base = page.getViewport({ scale: 1 }), scale = Math.min(2, (cover?128:1800) / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale });
        const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await whole(file,page.render({ canvasContext: canvas.getContext("2d", { alpha: false }), viewport }).promise);
        if (cover) return await smallCover(canvas,canvas.width,canvas.height);
        const image = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: .85 })).arrayBuffer());
        if ((total += image.length) > 64 * 1024 ** 2) break;
        out.push({ page: number, bytes: image });
      } catch {} finally { page.cleanup(); }
    }
    if (file.lost) throw Error();
    return out;
  } finally { await task.destroy(); }
}
const UNSUPPORTED = { unsupported: true };
/** 正在分批读取的一份文档。索引线程一次只处理一份，打开下一份时放弃上一份。 */
let session, sessions=0;
async function step(open) {
  const {value,done}=await open.steps.next();
  if (open.file.lost) throw Error();
  if (done && session===open) session=undefined;
  return done ? value : {...value,next:open.id};
}
window.reader.receive(async ({ kind, bytes }) => {
  let file, reading=false;
  try {
    if (kind==="close") { void session?.steps.return(); session=undefined; return; }
    if (kind==="next") {
      if (session?.id!==bytes) return window.reader.reply({unread:true});
      file=session.file; reading=true;
      return window.reader.reply(await step(session));
    }
    if (kind.startsWith("video")) return window.reader.reply(await sampleVideo(bytes,kind==="video-cover"));
    file=bytes.url ? inUrl(bytes.url,bytes.size) : inBytes(bytes.bytes??bytes);
    if (kind==="pdf-cover") return window.reader.reply(await pdfPages(file,[1],true));
    if (kind==="pdf-pages") return window.reader.reply(await pdfPages(file,bytes.pages));
    if (["pixels","image","image-cover"].includes(kind)) {
      // 解不了的格式只看文件头，不把整份读进来。
      if (!mime(await file.read(0,Math.min(16,file.size)))) return window.reader.reply(UNSUPPORTED);
      const data=await file.read(0,file.size);
      return window.reader.reply(kind==="pixels" ? await pixels(data) : await image(data,kind==="image-cover"));
    }
    void session?.steps.return();
    reading=true;
    session={id:++sessions,file,steps:kind==="pdf" ? pdf(file,bytes.resume) : documentBatches(kind,file)};
    window.reader.reply(await step(session));
  } catch (error) {
    if (reading) session=undefined;
    if (file?.lost) return window.reader.reply({unread:true});
    // 解析器对同一份内容的结论是确定的（损坏、加密、结构不支持），标为不支持，不反复重试。
    window.reader.reply(REASONS.includes(error?.message) ? {...UNSUPPORTED,reason:error.message} : UNSUPPORTED);
  }
});

// 仅接受主进程在当前沙箱会话中注册的本机副本流。每批最多 8 个时间格。
async function sampleVideo({url,done},cover=false) {
  const video=document.createElement("video");
  video.muted=true;
  // 跨来源的视频要以 CORS 方式加载，画布才能导出画面。
  video.crossOrigin="anonymous";
  video.preload="metadata";
  function waitFor(event) {
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{clearTimeout(timer);video.removeEventListener(event,ok);video.removeEventListener("error",fail);};
      function ok(){cleanup();resolve();}
      function fail(){cleanup();reject(Error());}
      const timer=setTimeout(fail,8000);
      video.addEventListener(event,ok);
      video.addEventListener("error",fail);
    });
  }
  try {
    const ready=waitFor("loadedmetadata");
    video.src=url;
    try { await ready; } catch { return UNSUPPORTED; }
    if (!Number.isFinite(video.duration)||video.duration<=0||!video.videoWidth||video.videoWidth*video.videoHeight>40_000_000) return UNSUPPORTED;
    const slots=Math.ceil(video.duration/30), frames=[];
    const canvas=new OffscreenCanvas(224,224), ctx=canvas.getContext("2d",{alpha:false});
    const known=new Set(done);
    for(let i=0;i<slots && i<480 && frames.length<8;i++) {
      if (known.has(i)) continue;
      const seek=waitFor("seeked");
      video.currentTime=i*30+Math.min(10,(video.duration-i*30)/2);
      await seek;
      if (cover) return await smallCover(video,video.videoWidth,video.videoHeight);
      const w=video.videoWidth,h=video.videoHeight,s=Math.min(w,h);
      ctx.drawImage(video,(w-s)/2,(h-s)/2,s,s,0,0,224,224);
      const image=await canvas.convertToBlob({type:"image/jpeg",quality:.9});
      frames.push({slot:i,second:video.currentTime,bytes:new Uint8Array(await image.arrayBuffer())});
    }
    return {slots,frames};
  } finally { video.removeAttribute("src"); video.load(); }
}
