// 在专用 Chromium 沙箱中解析，不共享工作区的 Cookie、文件接口或模型会话。
import { REASONS, documentText, pdfText } from "./documents.js";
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
      if (!w || !h || w*h > 40_000_000) return UNSUPPORTED;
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
function openPdf(bytes) {
  return engine().then(pdfjs => pdfjs.getDocument({ data: bytes, isEvalSupported: false, useWasm: false, enableXfa: false,
    disableFontFace: true, useSystemFonts: false, cMapUrl: new URL("./cmaps/", location.href).href,
    cMapPacked: true, standardFontDataUrl: new URL("./standard_fonts/",location.href).href }));
}
let loaded;
function engine() {
  loaded ??= import("./pdf.min.mjs").then(pdfjs => { pdfjs.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs"; return pdfjs; });
  return loaded;
}
// 正文层为空的页只记下页码，是否 OCR 由主进程按设置决定，需要时再单独渲染。
async function pdf(bytes) {
  const task = await openPdf(bytes);
  const pages = [], blank = [];
  let size = 0, partial = false;
  try {
    const doc = await task.promise;
    for (let i=1; i<=Math.min(500,doc.numPages); i++) {
      const page = await doc.getPage(i);
      const items = (await page.getTextContent()).items.filter(item => item.str !== undefined).map(({ str, transform: [a, b, , , x, y], width, height, hasEOL }) => ({ str, x, y, width, size: height || Math.hypot(a, b), eol: hasEOL }));
      if (!items.some(item => item.str.trim())) blank.push(i);
      page.cleanup();
      if ((size += items.reduce((n, item) => n + item.str.length, 0)) > 2_000_000) { partial = true; break; }
      pages.push(items);
      if (i%50 === 0) await new Promise(resolve=>setTimeout(resolve, 0));
    }
    return { pages: pdfText(pages), blank, partial: partial || pages.length < doc.numPages };
  } finally { await task.destroy(); }
}
async function pdfPages({ bytes, pages },cover=false) {
  const task = await openPdf(bytes);
  const out = [];
  let total = 0;
  try {
    const doc = await task.promise;
    for (const number of pages.slice(0, 100)) {
      if (!Number.isInteger(number) || number < 1 || number > doc.numPages) continue;
      const page = await doc.getPage(number);
      try {
        const base = page.getViewport({ scale: 1 }), scale = Math.min(2, (cover?128:1800) / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale });
        const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvasContext: canvas.getContext("2d", { alpha: false }), viewport }).promise;
        if (cover) return await smallCover(canvas,canvas.width,canvas.height);
        const image = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: .85 })).arrayBuffer());
        if ((total += image.length) > 64 * 1024 ** 2) break;
        out.push({ page: number, bytes: image });
      } catch {} finally { page.cleanup(); }
    }
    return out;
  } finally { await task.destroy(); }
}
const UNSUPPORTED = { unsupported: true };
/** 较大的文档给的是只在这个会话里有效的地址，直接读成一份，不经过进程间复制。 */
async function load({url,pages}) {
  const bytes=new Uint8Array(await (await fetch(url)).arrayBuffer());
  return pages ? {bytes,pages} : bytes;
}
window.reader.receive(async ({ kind, bytes }) => {
  if (bytes?.url && !kind.startsWith("video")) {
    try { bytes = await load(bytes); } catch { return window.reader.reply({unread:true}); }
  }
  try {
    if (kind==="pixels") return window.reader.reply(await pixels(bytes));
    if (kind==="image-cover") return window.reader.reply(await image(bytes,true));
    if (kind==="pdf-cover") return window.reader.reply(await pdfPages({bytes,pages:[1]},true));
    if (kind==="video-cover") return window.reader.reply(await sampleVideo(bytes,true));
    window.reader.reply(kind === "video" ? await sampleVideo(bytes) : kind === "pdf" ? await pdf(bytes) : kind === "pdf-pages" ? await pdfPages(bytes)
      : kind === "image" ? await image(bytes) : await documentText(kind,bytes));
  } catch (error) {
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
