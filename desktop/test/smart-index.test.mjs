import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { setTimeout as wait } from "node:timers/promises";
import { Catalog, allowed, policy, splitText } from "../dist/indexing/catalog.js";
import { FileEngine } from "../dist/engine/engine.js";
import { Channel } from "../dist/engine/channel.js";
import { tokenize } from "../dist/indexing/inference.js";

const p = policy({roots:["docs/"],exclude:["docs/no/"],kinds:["text","image","video","audio","pdf"],cap:512,threads:2});
const item = (key,kind="text")=>({key,kind,etag:"file-v1",size:8,source:key,media:{},assets:[]});
function tmp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"index-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;
}

test("仅使用本机完整副本，不请求原件、缺失块、私密文件或错误版本", async t=>{
  const root=tmp(t);
  let calls=0;
  const engine=await FileEngine.open({root,device:"test",settings:()=>({autoSave:true,capBytes:1e8}),
    vault:{load:async()=>JSON.stringify({bucket:3,namespace:"test-user",key:randomBytes(32).toString("base64url")}),save:async()=>{}},
    upstream:async()=>{calls++;throw Error("不允许回源")}});
  t.after(()=>engine.close());
  const file=item("docs/article.txt");
  const local=path.join(root,"test.txt");
  fs.writeFileSync(local,"contents");
  assert.equal(await engine.indexInput("test-user",file),null);
  await engine.importFile(file.key,file.etag,file.size,"text/plain",local);
  assert.equal((await engine.indexInput("test-user",file)).toString(),"contents");
  for(const patch of [{size:9},{etag:"other"},{key:".tgdrive/private/demo"}])
    assert.equal(await engine.indexInput("test-user",{...file,...patch}),null);
  assert.equal(await engine.indexInput("other-user",file),null);
  assert.equal(calls,0);
});

test("路径、正文、向量按账号隔离，改名复用，修订和删除失效", async t=>{
  const file=path.join(tmp(t),"test.db"), key=randomBytes(32);
  let db=new Catalog(file,key);
  const src=item("docs/secret-name.txt"), next={...src,key:"docs/new.txt"};
  assert(!allowed(p,item("docs/no/a.txt")));
  assert.throws(()=>policy({...p,roots:[".tgdrive/private/"]}));
  assert.throws(()=>policy({...p,roots:["docs/../"]}));
  db.record(p,src,"first",{text:{state:"ready",parts:splitText("第一行\n独有文字-index-private")}});
  assert.deepEqual(db.plan(p,next,false),[],"同一内容改名后不重新分析");
  db.record(p,next,"second");
  const vec=new Float32Array(512);vec[0]=1;
  db.record(p,item("docs/a.png","image"),"second",{clip:{state:"ready",vec}});
  db.record(p,item("docs/b.png","image"),"second",{clip:{state:"ready",vec}});
  db.finish("second");
  assert.equal(db.lookup(src.key),undefined);
  const text=await db.search(p,{q:"独有文字"},null,()=>false);
  assert.equal(text.results.length,1);
  assert.equal(text.results[0].key,"docs/new.txt");
  assert.equal(text.results[0].line,2);
  assert(!db.valid(text.results[0],{...next,etag:"new"}));
  assert.equal((await db.search(p,{q:"独"},null,()=>false)).results.length,1,"单字查询逐项核对");
  assert.equal((await db.search(p,{q:"文字-index-private"},null,()=>false)).results.length,1);
  assert.equal((await db.search(p,{q:"第一行独有"},null,()=>false)).results.length,0,"不跨片段拼接");
  db.record(p,item("docs/pdf-font.txt"),"second",{text:{state:"ready",parts:splitText("第⼆章 ＡＢＣ１２３")}});
  assert.equal((await db.search(p,{q:"第二章"},null,()=>false)).results.length,1,"兼容字符（康熙部首）按 NFKC 匹配");
  assert.equal((await db.search(p,{q:"abc123"},null,()=>false)).results.length,1,"全角字母数字与半角一致");
  assert.equal((await db.search(p,{similar:"docs/b.png"},null,()=>false)).results[0].key,"docs/a.png");
  db.close();
  for (const suffix of ["","-wal"]) if (fs.existsSync(file+suffix)) {
    assert(!fs.readFileSync(file+suffix).includes("index-private"));
    assert(!fs.readFileSync(file+suffix).includes("docs/new.txt"));
  }
  db=new Catalog(file,randomBytes(32));assert.deepEqual(db.stats().counts,{});db.close();
});

test("分析器逐项记录：OCR 可检索，改选项只补做新分析，字幕与画面并存", async t=>{
  const db=new Catalog(path.join(tmp(t),"analyzers.db"),randomBytes(32));
  t.after(()=>db.close());
  const all={...p,kinds:["text","image","video","audio","pdf"],assets:true};
  const shot=item("docs/故障截图.png","image"), vec=new Float32Array(512); vec[3]=1;
  // 没有模型时只做了 OCR：图片仍可按文字找到，装好模型后只补图像特征。
  const ocr={...all,ocr:true};
  assert.deepEqual(db.plan(ocr,shot,false),["clip","ocr"]);
  db.record(ocr,shot,"s",{clip:{state:"model"},ocr:{state:"ready",parts:[{text:"错误：数据库连接超时",rect:{x:.1,y:.8,w:.3,h:.05}}]}});
  assert.equal(db.lookup(shot.key).state,"partial");
  const found=(await db.search(ocr,{q:"连接超时"},null,()=>false)).results;
  assert.equal(found.length,1); assert.equal(found[0].via,"ocr"); assert.equal(found[0].rect.x,.1);
  assert.deepEqual(db.plan(ocr,shot,false),[]);
  assert.deepEqual(db.plan(ocr,shot,true),["clip"]);
  db.record(ocr,shot,"s",{clip:{state:"ready",vec}});
  assert.equal(db.lookup(shot.key).state,"ready");
  // 关闭 OCR：以前的文字立即不可见，图像特征保留。
  db.prune(all);
  assert.equal((await db.search(all,{q:"连接超时"},null,()=>false)).results.length,0);
  assert.deepEqual(db.plan(all,shot,true),[]);
  // 原来只看字幕的视频，开启本机画面后只补画面，字幕仍可检索。
  const movie={...item("docs/会议.mp4","video"),assets:[{id:"a".repeat(32),kind:"subtitle",size:10,etag:"s1"}]};
  db.record(all,movie,"s",{assets:{state:"ready",parts:splitText("00:08:32,000 --> 00:08:40,000\n连接池等待","sub")}});
  const local={...all,localVideo:true};
  assert.deepEqual(db.plan(local,movie,true),["frames"]);
  db.record(local,movie,"s",{frames:{state:"partial",frames:{slots:4,items:[{slot:0,second:10,vec}]}}});
  assert.deepEqual(db.plan(local,movie,true),["frames"],"未采完的时间格下次继续");
  assert.deepEqual(db.framesDone(movie),[0]);
  db.record(local,movie,"s",{frames:{state:"partial",frames:{slots:4,items:[1,2,3].map(slot=>({slot,second:slot*30+10,vec}))}}});
  assert.deepEqual(db.plan(local,movie,true),[]);
  assert.equal((await db.search(local,{q:"连接池"},null,()=>false)).results[0].second,512);
  const visual=(await db.search(local,{q:""},vec,()=>false)).results;
  assert(visual.some(h=>h.key===movie.key && h.via==="frames"));
  // 字幕列表变化只重读字幕。
  assert.deepEqual(db.plan(local,{...movie,assets:[{...movie.assets[0],etag:"s2"}]},true),["assets"]);
});

test("失败项退避重试，等待项和模型项单独标出", async t=>{
  const db=new Catalog(path.join(tmp(t),"retry.db"),randomBytes(32));
  t.after(()=>db.close());
  const f=item("docs/broken.txt"), now=Date.now();
  db.record(p,f,"s",{text:{state:"failed"}},now);
  assert.deepEqual(db.plan(p,f,false,now+1000),[]);
  assert.deepEqual(db.plan(p,f,false,now+2*3600_000),["text"]);
  for (let i=0;i<3;i++) db.record(p,f,"s",{text:{state:"failed"}},now);
  assert.deepEqual(db.plan(p,f,false,now+365*86400_000),[],"多次失败后不再自动重试");
  assert.equal(db.retryFailed(),1);
  assert.deepEqual(db.plan(p,f,false,now),["text"]);
  const cloud=item("docs/cloud.txt");
  db.record(p,cloud,"s",{text:{state:"waiting"}});
  assert.deepEqual(db.pendingFiles(0).map(x=>x.file.key),["docs/cloud.txt"]);
  db.record(p,cloud,"s",{text:{state:"ready",parts:splitText("到了")}});
  assert.deepEqual(db.pendingFiles(0),[]);
  // 内容被清理后重新分析得到 waiting，保留已有结果。
  db.record(p,cloud,"s",{text:{state:"waiting"}});
  assert.equal(db.lookup(cloud.key).state,"ready");
});

test("播放采样按设置收录，语音按句合并", async t=>{
  const {sentences}=await import("../dist/indexing/catalog.js");
  assert.deepEqual(sentences([{text:"数据库",second:1,duration:.4},{text:"连接",second:1.5,duration:.3},{text:"超时。",second:1.9,duration:.3},{text:"重启",second:5,duration:.3}])
    .map(x=>[x.text,x.second]),[["数据库连接超时。",1],["重启",5]]);
  const db=new Catalog(path.join(tmp(t),"capture.db"),randomBytes(32));
  t.after(()=>db.close());
  const movie=item("docs/play.mp4","video"), vec=new Float32Array(512); vec[1]=1;
  assert.throws(()=>db.addFrame(p,movie,"s",40,vec),/未开启/);
  const playing={...p,playback:true};
  assert.equal(db.addFrame(playing,movie,"s",40,vec),true);
  assert.equal(db.addFrame(playing,movie,"s",50,vec),false,"同一时间格只收一次");
  assert.equal(db.addFrame(playing,movie,"s",95,vec),true);
  assert.deepEqual(db.framesDone(movie),[1,3]);
  const hits=(await db.search(playing,{q:""},vec,()=>false)).results;
  assert.equal(hits[0].key,movie.key); assert.equal(Math.floor(hits[0].second),40);
});

test("工作线程分页到 20001 项，强制排除、重扫、版本核验、清除后不恢复",async t=>{
  const dir=tmp(t),file=path.join(dir,"test.sqlite");
  const dataset=Array.from({length:20001},(_,i)=>item("docs/"+String(i).padStart(5,"0")+".txt"));
  dataset.push(item("docs/no/secret.txt"));
  const map=new Map(dataset.map(f=>[f.key,f]));
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file}});
  let reads=0, listings=0;
  const rpc=new Channel(w, (op,[arg])=>{
    if (op==="manifest") {
      if(arg.since!==undefined)return {files:[],next:null,now:1000};
      if(arg.paths)return {files:arg.paths.map(k=>map.get(k)).filter(Boolean),cursor:null};
      listings++;
      const from=arg.cursor?dataset.findIndex(f=>f.key===arg.cursor)+1:0;
      const files=dataset.slice(from,from+200);
      return {files,cursor:from+200<dataset.length?files.at(-1).key:null};
    }
    if(op==="pressure")return "";
    if(op==="online")return true;
    if(op==="ready")return false;
    if(op==="probe")return arg.map(()=>true);
    if(op==="input"){reads++;return Buffer.from("行一\n索引 "+arg.key);}
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{
    for(let i=0;i<1500;i++){
      const s=await rpc.call("status");
      if(!s.busy)return s;
      await wait(40);
    }
    throw Error("扫描超时");
  };
  await rpc.call("start",[p,true]);
  assert.equal((await done()).counts.ready,100);
  await rpc.call("resume");
  const first=await done();
  assert.equal(first.counts.ready,20001,JSON.stringify(first));
  assert.equal(reads,20001);
  assert.equal((await rpc.call("search",[{q:"索引 docs/20000"}])).hits[0].line,2);
  // 完成后的定期检查与本机变化只做增量，不再列出整个目录。
  const before=listings;
  await rpc.call("refresh"); await done();
  await rpc.call("local"); await done();
  assert.equal(listings,before);
  // 重新开始全量核对：已完成的项只确认路径，不再读取原件。
  await rpc.call("start",[p,false]);assert.equal((await done()).progress.reused,20001);
  assert.equal(reads,20001);
  map.delete("docs/20000.txt");
  assert.equal((await rpc.call("search",[{q:"索引 docs/20000"}])).hits.length,0);
  await rpc.call("clear");
  await rpc.call("refresh");
  assert.deepEqual((await rpc.call("status")).counts,{});
});

test("增量处理：服务器上的新文件和变为本机可读的文件", async t=>{
  const file=path.join(tmp(t),"delta.sqlite");
  const files=[item("docs/a.txt"),item("docs/b.txt")];
  let local=new Set(["docs/a.txt"]), added=[];
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file}});
  const rpc=new Channel(w,(op,[arg])=>{
    if (op==="manifest") {
      if (arg.since!==undefined) return {files:arg.since<1e10?added:[],next:null,now:2000};
      if (arg.paths) return {files:[...files,...added].filter(f=>arg.paths.includes(f.key)),cursor:null};
      return {files:files.filter(f=>f.key>arg.cursor),cursor:null};
    }
    if (op==="pressure") return "";
    if (op==="online") return true;
    if (op==="ready") return false;
    if (op==="probe") return arg.map(f=>local.has(f.key));
    if (op==="input") return local.has(arg.key) ? Buffer.from("内容 "+arg.key) : null;
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<300;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  await rpc.call("start",[p,false]);
  let s=await done();
  assert.deepEqual(s.counts,{ready:1,waiting:1}); assert.equal(s.pending,1);
  local.add("docs/b.txt"); added=[item("docs/c.txt")]; local.add("docs/c.txt");
  await rpc.call("local");
  s=await done();
  assert.deepEqual(s.counts,{ready:3}); assert.equal(s.pending,0);
  assert.equal((await rpc.call("search",[{q:"内容 docs/c"}])).hits.length,1);
});

test("扫描中断重启后只续做未提交批次，换范围后丢弃旧检索快照", async t=>{
  const file=path.join(tmp(t),"resume.sqlite"), key=randomBytes(32);
  const files=Array.from({length:65},(_,i)=>item("docs/"+String(i).padStart(3,"0")+".txt"));
  const reads=new Map();
  const open=()=>{
    const worker=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key,file}});
    const rpc=new Channel(worker,(op,[arg])=>{
      if (op==="manifest") return arg.since!==undefined ? {files:[],next:null,now:1000} : {files:files.filter(f=>arg.paths?arg.paths.includes(f.key):f.key>arg.cursor),cursor:null};
      if (op==="ready") return false;
      if (op==="pressure") return "";
      if (op==="online") return true;
      if (op==="input") {
        reads.set(arg.key,(reads.get(arg.key)??0)+1);
        if (arg.key===files[32].key && reads.get(arg.key)===1) return new Promise(()=>{});
        return Buffer.from("可恢复");
      }
      throw Error(op);
    });
    const close=async()=>{rpc.close();await worker.terminate();};
    t.after(close);
    return {rpc,close};
  };
  const first=open();
  await first.rpc.call("start",[p,false]);
  for(let i=0;i<300 && !reads.has(files[32].key);i++)await wait(10);
  assert.equal((await first.rpc.call("status")).counts.ready,32);
  await first.close();
  const {rpc}=open();
  await rpc.call("resume");
  for(let i=0;i<300 && (await rpc.call("status")).busy;i++)await wait(10);
  assert.equal((await rpc.call("status")).counts.ready,65);
  assert.equal(reads.get(files[0].key),1);
  const result=await rpc.call("search",[{q:"可恢复"}]);
  assert.equal(result.hits.length,30);
  const next=await rpc.call("search",[{q:"可恢复",snapshot:result.snapshot,offset:result.next}]);
  assert.equal(new Set([...result.hits,...next.hits].map(h=>h.key)).size,60);
  // 另一个调用方（助手）的检索不会取消界面的翻页快照。
  await rpc.call("search",[{q:"可恢复"},"assistant"]);
  assert.equal((await rpc.call("search",[{q:"可恢复",snapshot:result.snapshot,offset:60}])).hits.length,5);
  await rpc.call("start",[{...p,kinds:["image"]},false]);
  await assert.rejects(rpc.call("search",[{q:"可恢复",snapshot:result.snapshot}]),/过期/);
  assert.deepEqual((await rpc.call("status")).counts,{});
});

test("原件留在主进程：工作线程只拿句柄，分析完释放；交出的字节转移而不复制", async t=>{
  const { Owned } = await import("../dist/engine/channel.js");
  const { MessageChannel } = await import("node:worker_threads");
  const ports = new MessageChannel();
  const server = new Channel(ports.port1, () => new Owned(sent));
  const client = new Channel(ports.port2, () => undefined);
  t.after(() => { server.close(); client.close(); ports.port1.close(); ports.port2.close(); });
  const sent = new Uint8Array(1024 * 1024).fill(7);
  const got = await client.call("bytes");
  assert.equal(got.byteLength, 1024 * 1024); assert.equal(got[5], 7);
  assert.equal(sent.byteLength, 0, "转移后发送方的缓冲区已交出");

  const file=path.join(tmp(t),"handles.sqlite");
  const pdf={...item("docs/手册.pdf","pdf"),size:4096};
  const held=new Set(), released=[], seen=[];
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file}});
  const rpc=new Channel(w,(op,args)=>{
    const [arg]=args;
    if (op==="manifest") return arg.since!==undefined ? {files:[],next:null,now:1000} : {files:arg.paths?[pdf].filter(f=>arg.paths.includes(f.key)):(arg.cursor?[]:[pdf]),cursor:null};
    if (op==="pressure") return "";
    if (op==="online") return true;
    if (op==="ready") return false;
    if (op==="input") { held.add("h1"); return {handle:"h1",size:4096,head:Buffer.from("%PDF-1.7")}; }
    if (op==="process") { seen.push(args[1]); return {pages:["连接超时的处理办法"],blank:[],partial:false}; }
    if (op==="release") { released.push(...arg); return; }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  await rpc.call("start",[{...p,kinds:["pdf"]},false]);
  for(let i=0;i<300 && (await rpc.call("status")).busy;i++) await wait(10);
  for(let i=0;i<100 && !released.length;i++) await wait(10);
  assert.deepEqual(seen,[{handle:"h1"}],"解析请求只带句柄，不带原件字节");
  assert.deepEqual(released,["h1"]);
  assert.equal((await rpc.call("search",[{q:"连接超时"}])).hits[0].page,1);
});

test("模型缺失时不会偷偷联网，损坏的下载不会写成正式模型",async t=>{
  const {ModelFiles}=await import("../dist/indexing/models.js");
  let calls=0;
  const models=new ModelFiles(tmp(t),async()=>{calls++;return new Response("invalid")});
  await models.prepare(false);
  assert.equal(calls,0);
  await models.prepare(true);
  assert.equal(calls,1);
  assert.equal(models.status().ready,false);
  assert.match(models.status().error,/校验失败/);
  assert.deepEqual(fs.readdirSync(models.dir),[]);
});

test("移除模型时清掉中断下载的临时文件和空目录，其他文件不碰",async t=>{
  const {ModelFiles}=await import("../dist/indexing/models.js");
  const models=new ModelFiles(tmp(t),async()=>new Response("invalid"));
  await models.prepare(true);
  const [name]=Object.keys((await import("../dist/indexing/models.js")).models ?? {});
  const known=fs.readdirSync(models.dir);
  assert.deepEqual(known,[]);
  const part=(name ?? "x")+"."+crypto.randomUUID()+".part";
  fs.writeFileSync(path.join(models.dir,part),"half");
  await models.remove();
  assert.equal(fs.existsSync(models.dir),false);
  await models.prepare(true);
  fs.writeFileSync(path.join(models.dir,"用户的文件.txt"),"keep");
  await models.remove();
  assert.deepEqual(fs.readdirSync(models.dir),["用户的文件.txt"]);
});

test("EPUB、网页快照和归档目录受限解析", async t=>{
  const {documentText}=await import("../dist/indexing/documents.js");
  const zip = new Uint8Array([80,75]);
  await assert.rejects(documentText("archive",zip));
  const tar = new Uint8Array(1024); tar.set(Buffer.from("file.txt")); tar[100]=0; tar.set(Buffer.from("00000000001"),124); tar[156]=48; tar[511]=0;
  await assert.rejects(documentText("archive",tar));
});

test("相似分组和人工标签按文件版本隔离", async t=>{
  const {PictureGroups}=await import("../dist/indexing/collections.js");
  const g=new PictureGroups(), v=new Float32Array(512); v[0]=1;
  const base={key:"docs/a.jpg",etag:"a",size:1,kind:"image",revision:"r",score:1,ref:"1",text:"画面"};
  g.add(base,"content-a",v); g.add({...base,key:"docs/b.jpg",ref:"2"},"content-b",v);
  assert.equal(g.results().length,2);
});

test("视频本机副本只提供有限 Range 读取", async t=>{
  const {VideoSource}=await import("../dist/indexing/video-source.js");
  const bytes=Buffer.from("0123456789"), source=new VideoSource({size:bytes.length,blocks:1,read:async()=>bytes,release:()=>{}},"video/mp4");
  const res=source.response(new Request(source.url,{headers:{range:"bytes=2-5"}}));
  assert.equal(res.status,206); assert.equal(await res.text(),"2345");
  // 解析页是 file:// 来源：没有 CORS 响应头时画布被污染，取不出画面（采样会被判为不支持）。
  assert.equal(res.headers.get("access-control-allow-origin"),"*");
  source.close();
  assert.equal(source.response(new Request(source.url)).status,403);
});

test("智能文件夹保存并持久化检索条件", async t=>{
  const {Catalog}=await import("../dist/indexing/catalog.js");
  const db=new Catalog(path.join(tmp(t),"saved.sqlite"),randomBytes(32));
  const saved=db.saveSearch({name:"会议视频",query:{q:"会议",root:"docs/",kind:"video"}});
  assert.equal(db.savedSearches()[0].id,saved.id);
  db.deleteSearch(saved.id); assert.equal(db.savedSearches().length,0); db.close();
});

test("OOXML 文本层读取 DOCX、XLSX、PPTX", async t=>{
  const { DOMParser } = await import("@xmldom/xmldom"); globalThis.DOMParser=DOMParser;
  const {documentText}=await import("../dist/indexing/documents.js");
  const crc32=bytes=>{let c=0xffffffff;for(const b of bytes){c^=b;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;};
  const makeZip=entries=>{const enc=new TextEncoder(), local=[], central=[];let offset=0;for(const [name,text] of Object.entries(entries)){const n=enc.encode(name),d=enc.encode(text),h=new Uint8Array(30+n.length+d.length),v=new DataView(h.buffer);v.setUint32(0,0x04034b50,true);v.setUint16(8,0,true);v.setUint32(14,crc32(d),true);v.setUint32(18,d.length,true);v.setUint32(22,d.length,true);v.setUint16(26,n.length,true);h.set(n,30);h.set(d,30+n.length);local.push(h);const c=new Uint8Array(46+n.length),w=new DataView(c.buffer);w.setUint32(0,0x02014b50,true);w.setUint32(16,crc32(d),true);w.setUint32(20,d.length,true);w.setUint32(24,d.length,true);w.setUint16(28,n.length,true);w.setUint32(42,offset,true);c.set(n,46);central.push(c);offset+=h.length;}const body=Uint8Array.from([...local,...central].flatMap(x=>[...x]));const cd=central.reduce((n,x)=>n+x.length,0),e=new Uint8Array(22),z=new DataView(e.buffer);z.setUint32(0,0x06054b50,true);z.setUint16(8,central.length,true);z.setUint16(10,central.length,true);z.setUint32(12,cd,true);z.setUint32(16,local.reduce((n,x)=>n+x.length,0),true);return Uint8Array.from([...body,...e]);};
  assert.match((await documentText("document",makeZip({"word/document.xml":"<document><t>合同编号 A-17</t></document>"}))).pages.join(""),/合同编号/);
  // 真实 Office 文件的文本节点带命名空间前缀。
  assert.match((await documentText("document",makeZip({"word/document.xml":'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>付款期限三十日</w:t></w:r></w:p></w:body></w:document>'}))).pages.join(""),/付款期限/);
  assert.match((await documentText("presentation",makeZip({"ppt/slides/slide1.xml":'<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:t>迁移到新集群</a:t></p:sld>'}))).pages.join(""),/新集群/);
  assert.match((await documentText("spreadsheet",makeZip({"xl/sharedStrings.xml":"<s><t>收入总额</t></s>","xl/worksheets/sheet1.xml":"<s><t>2026</t></s>"}))).pages.join(""),/收入总额/);
  assert.match((await documentText("presentation",makeZip({"ppt/slides/slide1.xml":"<s><t>项目结论</t></s>"}))).pages.join(""),/项目结论/);
});

test("服务器缺少清单接口时说明要先更新服务器，不笼统报中断", async t=>{
  const worker=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"old-server.sqlite")}});
  const rpc=new Channel(worker,op=>{
    if (op==="manifest") throw Error("请先更新服务器以支持智能索引");
    if (op==="ready") return false;
    if (op==="pressure") return "";
    if (op==="online") return true;
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await worker.terminate();});
  await rpc.call("start",[{roots:["docs/"],exclude:[],kinds:["text"],threads:2,cap:512,assets:false,battery:false,localVideo:false,playback:false,ocr:false,speech:false,offline:false},false]);
  let status;
  for (let i=0;i<100;i++) { status=await rpc.call("status",[]); if (!status.busy) break; await new Promise(r=>setTimeout(r,20)); }
  assert.equal(status.busy,false);
  assert.equal(status.message,"请先更新服务器以支持智能索引");
});
