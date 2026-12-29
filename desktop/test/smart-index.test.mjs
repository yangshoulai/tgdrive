import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { setTimeout as wait } from "node:timers/promises";
import { Catalog, allowed, plainCues, policy, splitText } from "../dist/indexing/catalog.js";
import { FileEngine } from "../dist/engine/engine.js";
import { Channel } from "../dist/engine/channel.js";
import { tokenize } from "../dist/indexing/inference.js";

const p = policy({roots:["docs/"],exclude:["docs/no/"],kinds:["text","image","video","audio","pdf"],cap:512,threads:2});
const item = (key,kind="text")=>({key,kind,etag:"file-v1",size:8,source:key,media:{},assets:[]});
// 等全部测试停掉线程、关掉数据库后再删：Windows 不能删除占用中的文件，逐个测试清理会报错，剩下的清理也不再执行。
const dirs=[];
after(()=>{ for (const dir of dirs) try { fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}); } catch { /* 系统会清理临时目录 */ } });
function tmp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"index-test-"));
  dirs.push(dir);return dir;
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

test("解析器能读的文件变多后，只重试以前读不了和没读完的", t=>{
  const file=path.join(tmp(t),"parser.db"), key=randomBytes(32), src=n=>({...item("docs/"+n+".docx","document"),etag:n}), q={...p,exclude:[],kinds:["document"]};
  let db=new Catalog(file,key);
  db.record(q,src("旧"),"s",{text:{state:"unsupported"},ocr:{state:"unsupported"}}); db.record(q,src("好"),"s",{text:{state:"ready",parts:splitText("内容")}});
  for (const n of ["书","画册"]) db.record(q,src(n),"s",{text:{state:"partial",parts:splitText("第一章")}});
  assert.deepEqual(db.plan(q,src("书"),false),[],"没读完的平时不重读");
  db.set("versions","以前"); db.close();
  db=new Catalog(file,key); assert.deepEqual(db.plan(q,src("旧"),false),[],"同一版本不重试"); db.set("parser",1); db.close();
  db=new Catalog(file,key); t.after(()=>db.close());
  assert.deepEqual([db.plan(q,src("旧"),false),db.plan(q,src("好"),false),db.get("versions")],[["text"],[],""]);
  assert.deepEqual(db.plan(q,src("书"),false),["text"]);
  db.record(q,src("书"),"s",{text:{state:"waiting"}});
  assert.equal(db.stored(src("书"),"text").parts.length,1,"没有本机副本时留着已有文字");
  assert.deepEqual(db.plan(q,src("书"),false),["text"],"有副本后再读");
  assert.equal(db.record(q,src("书"),"s",{text:{state:"ready",parts:splitText("第一章\n第二章")}}),"ready");
  assert.equal(db.record(q,src("画册"),"s",{text:{state:"unsupported"}}),"unsupported");
  assert.deepEqual([db.plan(q,src("书"),false),db.plan(q,src("画册"),false)],[[],[]]);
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

// 与方向一致的程度为 at 的单位图片向量；其余部分放在与查询、背景都正交的方向上。
function picture(aim, at, n) {
  const {vector,offset}=aim, len=Math.hypot(...vector), side=Float32Array.from({length:512},(_,i)=>Math.sin((i+1)*(n+1)));
  const along=(at+offset)/len, dot=side.reduce((s,v,i)=>s+v*vector[i]/len,0);
  for (let i=0;i<512;i++) side[i]-=dot*vector[i]/len;
  const rest=Math.sqrt(1-along*along)/Math.hypot(...side);
  return Float32Array.from(vector,(v,i)=>v/len*along+side[i]*rest);
}
test("中文搜图：不相关的不返回，把握不大的分开翻页，旧界面按顺序全部返回", async t=>{
  const {direction,CLEAR,MAYBE}=await import("../dist/indexing/picture-match.js");
  const query=new Float32Array(512); query[3]=1;
  const aim=direction(query), key=randomBytes(32), file=path.join(tmp(t),"pictures.sqlite"), all=new Map();
  const db=new Catalog(file,key);
  const add=(name,at,n)=>{ const f=item("docs/"+name+".png","image"); all.set(f.key,f); db.record(p,f,"s",{clip:{state:"ready",vec:picture(aim,at,n)}}); };
  for (let i=0;i<32;i++) add("像"+String(i).padStart(2,"0"),CLEAR+.02+i/1000,20+i);
  add("也许",(CLEAR+MAYBE)/2,60); add("无关",MAYBE-.01,61); add("相反",-.1,62);
  db.finish("s");
  const found=(await db.search(p,{q:"狗"},query,()=>false)).results;
  assert.equal(found.length,33); assert.deepEqual(found.filter(x=>x.maybe).map(x=>x.key),["docs/也许.png"]); assert.equal(found.at(-1).key,"docs/也许.png");
  db.set("policy",p); db.close();
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key,file}});
  const rpc=new Channel(w,(op,[arg])=>{
    if (op==="manifest") return arg.paths ? {files:arg.paths.map(k=>all.get(k)).sort((a,b)=>Buffer.compare(Buffer.from(a.key),Buffer.from(b.key))),cursor:null} : {files:[],cursor:null};
    if (op==="online") return true;
    if (op==="process") return query;
    if (op==="engines") return {};
    if (op==="ready") return true;
    if (op==="pressure") return "正在播放";
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const search=async extra=>rpc.call("search",[{q:"狗",semantic:true,...extra}]);
  let r=await search({split:true}); assert.deepEqual([r.hits.length,r.next,r.clear,r.maybe],[30,30,32,1]);
  r=await search({split:true,snapshot:r.snapshot,offset:r.next}); assert.deepEqual([r.hits.length,r.next],[2,null],"没有展开时不翻到可能相关");
  r=await search({split:true,maybe:true,snapshot:r.snapshot,offset:r.clear}); assert.deepEqual([r.hits.map(h=>h.key),r.next],[["docs/也许.png"],null]);
  r=await search({}); r=await search({snapshot:r.snapshot,offset:r.next}); assert.equal(r.hits.length,3,"旧界面照常翻到最后");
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

test("播放采样按设置收录", async t=>{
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
    if (op==="engines") return {};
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
  for (const q of ["","索引"]) {
    const page = await rpc.call("search",[{q,limit:100,offset:0}]);
    assert.equal(page.clear,20001);
    const last=await rpc.call("search",[{q,limit:100,offset:20000,snapshot:page.snapshot}]);
    assert.equal(last.next,null);
    assert.deepEqual(last.hits.map(h=>h.key),["docs/20000.txt"]);
    if (q) assert.equal(last.hits[0].line,2);
  }
  assert.equal(reads,20001,"翻页只读已保存的分析结果");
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
    if (op==="engines") return {};
    if (op==="ready") return false;
    if (op==="probe") return arg.map(f=>local.has(f.key));
    if (op==="input") return local.has(arg.key) ? Buffer.from("内容 "+arg.key) : null;
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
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
      if (op==="engines") return {};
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
  for(let i=0;i<3000 && !reads.has(files[32].key);i++)await wait(10);
  assert.equal((await first.rpc.call("status")).counts.ready,32);
  await first.close();
  const {rpc}=open();
  await rpc.call("resume");
  for(let i=0;i<3000 && (await rpc.call("status")).busy;i++)await wait(10);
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
    if (op==="engines") return {};
    if (op==="ready") return false;
    if (op==="input") { held.add("h1"); return {handle:"h1",size:4096,head:Buffer.from("%PDF-1.7")}; }
    if (op==="process") { seen.push(args[1]); return {pages:["连接超时的处理办法"],blank:[],partial:false}; }
    if (op==="release") { released.push(...arg); return; }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  await rpc.call("start",[{...p,kinds:["pdf"]},false]);
  for(let i=0;i<3000 && (await rpc.call("status")).busy;i++) await wait(10);
  for(let i=0;i<3000 && !released.length;i++) await wait(10);
  assert.deepEqual(seen,[{handle:"h1"}],"解析请求只带句柄，不带原件字节");
  assert.deepEqual(released,["h1"]);
  assert.equal((await rpc.call("search",[{q:"连接超时"}])).hits[0].page,1);
});

test("模型缺失时不会偷偷联网，损坏的下载不会写成正式模型",async t=>{
  const {ModelFiles}=await import("../dist/indexing/models.js");
  let calls=0;
  const models=new ModelFiles(tmp(t),async()=>{calls++;return new Response("invalid",{headers:{"content-length":"7"}})});
  await models.prepare(false);
  assert.equal(calls,0);
  await models.prepare(true);
  assert.equal(calls,1);
  assert.equal(models.status().ready,false);
  assert.match(models.status().error,/大小不符/);
  assert.deepEqual(fs.readdirSync(models.dir),[]);
});

test("移除模型时清掉中断下载的临时文件和空目录，其他文件不碰",async t=>{
  const {ModelFiles}=await import("../dist/indexing/models.js");
  const models=new ModelFiles(tmp(t),async()=>new Response("invalid",{headers:{"content-length":"7"}}));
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

test("模型下载断线后续传；长时间没有数据算断开；停止立即生效",async t=>{
  const {ModelFiles}=await import("../dist/indexing/models.js");
  const {createHash}=await import("node:crypto");
  const body=randomBytes(300_000), url="https://example.com/model";
  const files={"m.bin":{url,size:body.length,digest:createHash("sha256").update(body).digest("hex")}};
  const ranges=[];
  const stream=(from,to,end)=>new ReadableStream({start(c){ if (to>from) c.enqueue(new Uint8Array(body.subarray(from,to))); if (end==="close") c.close(); if (end==="error") c.error(new Error("断开")); }});
  // 依次：中途断开、连上后没有数据、续传完成。
  const steps=[()=>new Response(stream(0,100_000,"close")),
    from=>new Response(stream(from,from,"hang"),{status:206,headers:{"content-range":`bytes ${from}-299999/300000`}}),
    from=>new Response(stream(from,300_000,"close"),{status:206,headers:{"content-range":`bytes ${from}-299999/300000`}})];
  const set={folder:"test",files};
  const models=new ModelFiles(tmp(t),(_,signal,headers)=>{
    const from=Number(/\d+/.exec(headers?.range ?? "")?.[0] ?? 0); ranges.push(from);
    const res=steps.shift()(from);
    return new Promise((ok,no)=>{ signal.addEventListener("abort",()=>no(new Error("超时"))); if (steps.length!==1) ok(res); });
  },set);
  models.idleMs=60; models.retryMs=1;
  await models.prepare(true);
  assert.deepEqual(ranges,[0,100_000,100_000]);
  assert.equal(models.status().ready,true,models.status().error);
  assert.deepEqual(fs.readFileSync(path.join(models.dir,"m.bin")),body);
  // 服务器忽略 Range 时不会把开头的内容接在后面。
  let n=0;
  const bad=new ModelFiles(tmp(t),async()=>new Response(stream(0,n++?300_000:100_000,"close")),set);
  bad.retryMs=1; await bad.prepare(true);
  assert.equal(bad.status().ready,false); assert.equal(n,2);
  // 停止后不再重试，也不留下临时文件。
  const hung=new ModelFiles(tmp(t),(_,signal)=>new Promise((_,no)=>signal.addEventListener("abort",()=>no(new Error("停止")))),set);
  const job=hung.prepare(true); await wait(30); hung.stop(); await job;
  assert.equal(hung.status().busy,false); assert.deepEqual(fs.readdirSync(hung.dir),[]);
});

test("应用内的移动、删除、改名立即反映到索引，结果和标签跟着走", async t=>{
  const map=new Map(["docs/a.txt","docs/b.txt","docs/dir/c.txt","docs/dir/d.txt"].map(k=>[k,{...item(k),source:"源"+k,etag:"v-"+k}]));
  const listed=arg=>[...map.values()].filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)&&Buffer.compare(Buffer.from(f.key),Buffer.from(arg.cursor))>0)
    .sort((x,y)=>Buffer.compare(Buffer.from(x.key),Buffer.from(y.key)));
  const pages=[], read=[], downloads=[]; let pressure="", local=true;
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"changed.sqlite")}});
  const rpc=new Channel(w,(op,[arg,,,download])=>{
    if (op==="manifest") { if (arg.trashed) return {files:[],cursor:null,trashed:[]}; if (arg.since!==undefined) return {files:[],next:null,now:2000}; if (!arg.paths) pages.push(arg.root); return {files:listed(arg),cursor:null}; }
    if (op==="pressure") return pressure;
    if (op==="online") return true;
    if (op==="engines") return {};
    if (op==="ready") return false;
    if (op==="probe") return arg.map(()=>true);
    if (op==="input") { read.push(arg.key); if (!local) { if (!download) return null; downloads.push(arg.key); } return Buffer.from("内容 "+arg.source); }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  const names=async q=>(await rpc.call("search",[{q}])).hits.map(h=>h.key).sort();
  await rpc.call("start",[p,false]); await done();
  const [hit]=(await rpc.call("search",[{q:"内容 源docs/a"}])).hits;
  await rpc.call("tag",[hit,["重要"]]);
  read.length=0; pages.length=0;
  const move=(from,to)=>{ map.set(to,{...map.get(from),key:to}); map.delete(from); };
  // 使用电池时改名和删除也立即生效：不需要重新分析。
  pressure="使用电池，等待接通电源";
  move("docs/a.txt","docs/甲.txt"); map.delete("docs/b.txt");
  await rpc.call("changed",[{paths:["docs/a.txt","docs/甲.txt","docs/b.txt"]}]); await done();
  assert.deepEqual(await names("内容 源"),["docs/dir/c.txt","docs/dir/d.txt","docs/甲.txt"]);
  assert.deepEqual((await rpc.call("search",[{q:"",tag:"重要"}])).hits.map(h=>h.key),["docs/甲.txt"]);
  assert.deepEqual([read,pages],[[],[]],"内容没有变，不重新读取，也不核对其他目录");
  // 移动文件夹：只列出涉及的两个文件夹。
  move("docs/dir/c.txt","docs/新/c.txt"); move("docs/dir/d.txt","docs/新/d.txt");
  await rpc.call("changed",[{paths:["docs/dir/","docs/新/"]}]); await done();
  assert.deepEqual(await names("内容 源"),["docs/新/c.txt","docs/新/d.txt","docs/甲.txt"]);
  assert.deepEqual([...pages].sort(),["docs/dir/","docs/新/"]); assert.deepEqual(read,[]);
  // 移出分析范围和移进排除目录都会撤下。
  move("docs/新/c.txt","外面/c.txt"); move("docs/新/d.txt","docs/no/d.txt");
  await rpc.call("changed",[{paths:["docs/新/c.txt","外面/c.txt","docs/新/d.txt","docs/no/d.txt"]}]); await done();
  assert.deepEqual(await names("内容 源"),["docs/甲.txt"]);
  // 在应用里编辑：本机还没有新版本时取回内存分析；没有编辑过的文件不下载。
  local=false; pressure="";
  map.set("docs/甲.txt",{...map.get("docs/甲.txt"),source:"改过",etag:"v9"});
  await rpc.call("changed",[{paths:["docs/甲.txt"],edited:["docs/甲.txt"]}]); await done();
  assert.deepEqual(await names("内容 改过"),["docs/甲.txt"]); assert.deepEqual(downloads,["docs/甲.txt"]);
  map.set("docs/云端.txt",{...item("docs/云端.txt"),etag:"vx"});
  await rpc.call("changed",[{paths:["docs/云端.txt"]}]); await done();
  assert.equal(downloads.length,1); map.delete("docs/云端.txt");
  await rpc.call("changed",[{paths:["docs/云端.txt"]}]); await done();
  // 其他设备删除的文件：检索时发现后自行撤下。
  map.delete("docs/甲.txt");
  assert.deepEqual(await names("内容 改过"),[]);
  await wait(1100); await done();
  assert.deepEqual((await rpc.call("status")).counts,{});
});

test("移到回收站后搜不到但留着结果：还原直接续用，永久删除、移出范围和旧服务器都清掉", async t=>{
  const map=new Map(["甲","乙","丙","丁"].map(n=>["docs/"+n+".txt",{...item("docs/"+n+".txt"),source:"源"+n,etag:"v-"+n}])), bin=new Map(), read=[]; let old=false, broken=false;
  const file=path.join(tmp(t),"trash.sqlite"), key=randomBytes(32);
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key,file}});
  const rpc=new Channel(w,(op,[arg])=>{
    if (op==="manifest") {
      if (arg.trashed) { if (broken) throw Error("断网"); return old ? {files:[],cursor:null} : {files:[],cursor:null,trashed:[...bin.values()].filter(f=>arg.trashed.includes(f.etag)).map(({etag,size,source})=>({etag,size,source}))}; }
      if (arg.since!==undefined) return {files:[],next:null,now:2000};
      return {files:[...map.values()].filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)&&Buffer.compare(Buffer.from(f.key),Buffer.from(arg.cursor))>0).sort((x,y)=>Buffer.compare(Buffer.from(x.key),Buffer.from(y.key))),cursor:null};
    }
    if (op==="pressure") return ""; if (op==="online") return true; if (op==="engines") return {}; if (op==="ready") return false;
    if (op==="probe") return arg.map(()=>true);
    if (op==="input") { read.push(arg.key); return Buffer.from("内容 "+arg.source); }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  const names=async q=>(await rpc.call("search",[{q}])).hits.map(h=>h.key).sort();
  const parked=()=>{ const db=new DatabaseSync(file,{readOnly:true}); try { return [db.prepare("SELECT count(*) n FROM parked").get().n,db.prepare("SELECT count(*) n FROM contents").get().n]; } finally { db.close(); } };
  const change=async value=>{ await rpc.call("changed",[value]); await done(); };
  const trash=async(...list)=>{ for (const k of list) { bin.set(k,map.get(k)); map.delete(k); } await change({paths:list}); };
  await rpc.call("start",[p,false]); await done();
  const [hit]=(await rpc.call("search",[{q:"内容 源甲"}])).hits; await rpc.call("tag",[hit,["重要"]]); read.length=0;

  await trash("docs/甲.txt","docs/乙.txt");
  assert.deepEqual(await names("内容 源"),["docs/丁.txt","docs/丙.txt"]); assert.deepEqual((await rpc.call("search",[{q:"",tag:"重要"}])).hits,[]); assert.deepEqual(parked(),[2,4]);
  // 还原时改了名也能续用，不重新读取，标签还在。
  map.set("docs/甲 (1).txt",{...bin.get("docs/甲.txt"),key:"docs/甲 (1).txt"}); bin.delete("docs/甲.txt"); await change({paths:["docs/甲 (1).txt"]});
  assert.deepEqual(await names("内容 源甲"),["docs/甲 (1).txt"]); assert.deepEqual((await rpc.call("search",[{q:"",tag:"重要"}])).hits.map(h=>h.key),["docs/甲 (1).txt"]);
  assert.deepEqual(read,[]); assert.deepEqual(parked(),[1,4]);
  // 全量核对不会清掉；永久删除后清掉。
  await rpc.call("resume"); await done(); assert.deepEqual(parked(),[1,4]);
  bin.clear(); await change({paths:[],trash:true}); assert.deepEqual(parked(),[0,3]);
  // 断网时先留着，连上后再决定。移出范围的不在回收站，不留。
  broken=true; map.delete("docs/丙.txt"); await change({paths:["docs/丙.txt"]}); assert.deepEqual(parked(),[1,3]); assert.deepEqual(await names("内容 源丙"),[]);
  broken=false; await change({paths:[]}); assert.deepEqual(parked(),[0,2]);
  old=true; await trash("docs/丁.txt"); assert.deepEqual(parked(),[0,1]);
});

test("回收站里文件的结果不占用额度，范围和类型改变时一并清掉", t=>{
  const db=new Catalog(path.join(tmp(t),"parked.db"),randomBytes(32)); t.after(()=>db.close());
  const src=n=>({...item("docs/"+n+".txt"),source:n,etag:n}), add=n=>db.record(p,src(n),"s",{text:{state:"ready",parts:splitText(n.repeat(5000))}});
  const kept=()=>db.parkedDue(Infinity).map(f=>f.etag);
  for (const n of ["甲","乙","丙"]) add(n);
  db.record(p,{...src("乙"),key:"docs/乙副本.txt"},"s"); db.record(p,{...src("空"),key:"docs/空.txt"},"s",{text:{state:"waiting"}});
  db.forget(["docs/甲.txt","docs/乙.txt","docs/空.txt"]); assert.deepEqual(kept(),["甲"],"有副本的、没有结果的不用留");
  assert.equal(db.over(1e12),false); assert.deepEqual(kept(),["甲"]);
  assert.equal(db.over(1),true); assert.deepEqual(kept(),[]); assert.equal(db.stored(src("丙"),"text").parts.length>0,true,"现有文件不受影响");
  db.forget(["docs/丙.txt"]); assert.deepEqual(kept(),["丙"]); db.prune({...p,roots:["别处/"]}); assert.deepEqual(kept(),[]);
});

test("应用发出的写请求对应的索引变化", async ()=>{
  const {indexChange}=await import("../dist/indexing/changes.js"), root="/api/user/v1";
  const at=(route,body,method="POST")=>indexChange(method,root+route,body&&JSON.stringify(body));
  assert.deepEqual(at("/trash",{paths:["/a.txt","b/"]}),{paths:["a.txt","b/"]});
  assert.deepEqual(at("/move",{items:[{from:"a",to:"b"}]}),{paths:["a","b"],all:false});
  assert.equal(at("/move",{items:[{from:"a",to:"b"}],conflict:"rename"}).all,true);
  assert.deepEqual(at("/media/save",{path:"/音乐/a.mp3",token:"t"}),{paths:["音乐/a.mp3"]});
  assert.equal(at("/trash/restore",{ids:[1]}).all,true);
  assert.deepEqual(at("/trash/purge",{ids:[1]}),{paths:[],trash:true});
  assert.deepEqual(at("/uploads/ab-1/complete"),{paths:[]});
  assert.deepEqual(indexChange("PUT",root+"/files","",new URLSearchParams({path:"/记.md"})),{paths:["记.md"],edited:["记.md"]});
  assert.equal(at("/files",undefined,"GET"),undefined);
  assert.equal(at("/stars",{path:"a"}),undefined);
  assert.equal(indexChange("POST","/api/private/v1/trash","{}"),undefined);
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
  // 满是表格的文档解开后有十几 MB；页眉损坏不影响正文，只标为部分完成。
  const {zipSync,strToU8}=await import("node:zlib").then(z=>({strToU8:x=>Buffer.from(x),zipSync:(name,data)=>{ const packed=z.deflateRawSync(data), n=Buffer.from(name), l=Buffer.alloc(30), c=Buffer.alloc(46), e=Buffer.alloc(22);
    l.writeUInt32LE(0x04034b50,0);l.writeUInt16LE(8,8);l.writeUInt32LE(packed.length,18);l.writeUInt32LE(data.length,22);l.writeUInt16LE(n.length,26);
    c.writeUInt32LE(0x02014b50,0);c.writeUInt16LE(8,10);c.writeUInt32LE(packed.length,20);c.writeUInt32LE(data.length,24);c.writeUInt16LE(n.length,28);
    e.writeUInt32LE(0x06054b50,0);e.writeUInt16LE(1,8);e.writeUInt16LE(1,10);e.writeUInt32LE(46+n.length,12);e.writeUInt32LE(30+n.length+packed.length,16);
    return new Uint8Array(Buffer.concat([l,n,packed,c,n,e])); }}));
  const many=n=>strToU8("<document>"+Array.from({length:n},(_,i)=>`<p rsid="${(i*2654435761>>>0).toString(16)}"><t>第${i}行</t></p>`).join("")+"</document>");
  const big=many(130_000); assert(big.length>5*1024**2);
  assert.match((await documentText("document",zipSync("word/document.xml",big))).pages[0],/第129999行$/);
  await assert.rejects(documentText("document",zipSync("word/document.xml",Buffer.alloc(65*1024**2,97))),/内容解开后过大/);
  const damaged=await documentText("document",makeZip({"word/document.xml":"<document><t>正文还在</t></document>","word/header1.xml":'<!DOCTYPE x [<!ENTITY a "b">]><x/>'}));
  assert.deepEqual([damaged.pages,damaged.partial],[["正文还在"],true]);
  await assert.rejects(documentText("document",makeZip({"word/document.xml":"<document/>"})),/没有可读取的文字/);
  // 真实 Office 文件的文本节点带命名空间前缀。
  assert.match((await documentText("document",makeZip({"word/document.xml":'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>付款期限三十日</w:t></w:r></w:p></w:body></w:document>'}))).pages.join(""),/付款期限/);
  assert.match((await documentText("presentation",makeZip({"ppt/slides/slide1.xml":'<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:t>迁移到新集群</a:t></p:sld>'}))).pages.join(""),/新集群/);
  const text=async (kind,entries)=>(await documentText(kind,makeZip(entries))).pages;
  // 一个词被拆在几个排版片段里仍然连续；段落换行，表格同一行的单元格留在一行；旧版兼容内容不重复。
  assert.deepEqual(await text("document",{"word/document.xml":'<w:document xmlns:w="w" xmlns:mc="mc"><w:p><w:r><w:t>违</w:t></w:r><w:r><w:t>约金</w:t></w:r></w:p><w:p/>'+
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>租金</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>8000</w:t></w:r></w:p></w:tc></w:tr></w:tbl><mc:Choice><w:p><w:r><w:t>图注</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>图注</w:t></w:r></w:p></mc:Fallback></w:document>'}),
    ["违约金\n\n租金\t8000\n图注"]);
  // 标题写成 #，自动编号按编号定义算出来；没有文字的段落不占编号。规则与服务端 doctext_worker.py 一致。
  const w='xmlns:w="w"', para=(t,style,more="")=>`<w:p><w:pPr>${style?`<w:pStyle w:val="${style}"/>`:""}${more}</w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const numPr=(n,l=0)=>`<w:numPr><w:ilvl w:val="${l}"/><w:numId w:val="${n}"/></w:numPr>`, level=(i,fmt,pattern,more="")=>`<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${pattern}"/>${more}</w:lvl>`;
  const numbered={"word/styles.xml":`<w:styles ${w}><w:style w:styleId="1"><w:name w:val="heading 1"/><w:pPr>${numPr(5)}</w:pPr></w:style><w:style w:styleId="1a"><w:name w:val="我的标题"/><w:basedOn w:val="1"/></w:style><w:style w:styleId="2"><w:name w:val="Heading 2"/><w:pPr>${numPr(5,1)}</w:pPr></w:style><w:style w:styleId="t"><w:name w:val="Title"/></w:style></w:styles>`,
    "word/numbering.xml":`<w:numbering ${w}><w:abstractNum w:abstractNumId="1">${level(0,"chineseCountingThousand","第%1章")}${level(1,"decimal","%1.%2","<w:isLgl/>")}</w:abstractNum><w:abstractNum w:abstractNumId="2">${level(0,"lowerLetter","%1)")}</w:abstractNum><w:abstractNum w:abstractNumId="3">${level(0,"bullet","")}</w:abstractNum>`+
      `<w:num w:numId="5"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="6"><w:abstractNumId w:val="2"/></w:num><w:num w:numId="7"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="3"/></w:lvlOverride></w:num><w:num w:numId="8"><w:abstractNumId w:val="3"/></w:num></w:numbering>`};
  const body=[para("服务合同","t"),para("范围","1"),para("清扫","2"),para("","2"),para("绿化","2"),para("收费","1a"),para("标准","2"),para("催告","",numPr(6)),para("公示","",numPr(6)),para("另起","",numPr(7)),para("要点","",numPr(8)),para("附则","",'<w:outlineLvl w:val="2"/>'),para("不编号","1",numPr(0))];
  assert.deepEqual((await text("document",{...numbered,"word/document.xml":`<w:document ${w}><w:body>${body.join("")}</w:body></w:document>`}))[0].split("\n"),
    ["# 服务合同","# 第一章 范围","## 1.1 清扫","","## 1.2 绿化","# 第二章 收费","## 2.1 标准","a) 催告","b) 公示","c) 另起","- 要点","### 附则","# 不编号"]);
  assert.deepEqual(await text("document",{"word/styles.xml":"<坏","word/document.xml":`<w:document ${w}><w:body>${para("正文","1")}</w:body></w:document>`}),["正文"],"样式读不出来时当作普通段落");
  const rel=(...targets)=>'<Relationships>'+targets.map((t,i)=>`<Relationship Id="r${i+1}" Target="${t}"/>`).join("")+'</Relationships>';
  const slide=t=>`<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  // 页码按放映顺序，没有文字的页也占一页。
  assert.deepEqual(await text("presentation",{"ppt/presentation.xml":'<p:presentation xmlns:p="p" xmlns:r="r"><p:sldId id="1" r:id="r2"/><p:sldId id="2" r:id="r3"/><p:sldId id="3" r:id="r1"/></p:presentation>',
    "ppt/_rels/presentation.xml.rels":rel("slides/slide1.xml","/ppt/slides/slide2.xml","slides/slide3.xml"),"ppt/slides/slide1.xml":slide("结尾"),"ppt/slides/slide2.xml":slide("封面"),"ppt/slides/slide3.xml":'<p:sld xmlns:p="p"/>'}),["封面","","结尾"]);
  assert.deepEqual(await text("presentation",{"ppt/slides/slide1.xml":'<p:sld xmlns:p="p" xmlns:a="a"><p:sp><p:nvPr><p:ph type="title"/></p:nvPr><p:txBody><a:p><a:r><a:t>季度</a:t></a:r></a:p><a:p><a:r><a:t>回顾</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvPr><p:ph idx="1"/></p:nvPr><p:txBody><a:p><a:r><a:t>营收增长</a:t></a:r></a:p></p:txBody></p:sp></p:sld>'}),["# 季度 回顾\n营收增长"]);
  assert.deepEqual(await text("presentation",{"ppt/slides/slide10.xml":slide("十"),"ppt/slides/slide2.xml":slide("二")}),["二","十"]);
  // 表格按工作表分页，共享文字还原到所在单元格。
  assert.deepEqual(await text("spreadsheet",{"xl/workbook.xml":'<workbook xmlns:r="r"><sheet name="汇总" r:id="r1"/><sheet name="明细" r:id="r2"/></workbook>',"xl/_rels/workbook.xml.rels":rel("worksheets/sheet2.xml","worksheets/sheet1.xml"),
    "xl/sharedStrings.xml":"<sst><si><r><t>收入</t></r><r><t>总额</t></r></si></sst>","xl/worksheets/sheet1.xml":'<worksheet><row><c t="inlineStr"><is><t>备注</t></is></c></row></worksheet>',
    "xl/worksheets/sheet2.xml":'<worksheet><row><c t="s"><v>0</v></c><c><v>2026</v></c></row></worksheet>'}),["工作表：汇总\n1\t收入总额\t2026","工作表：明细\n1\t备注"]);
  // 日期存成天数、按样式显示；省略的空单元格补上位置；合成标题、公式、百分比与 1904 起点。规则与服务端 doctext_worker.py 一致。
  const styles='<styleSheet><numFmts><numFmt numFmtId="170" formatCode="yyyy&quot;年&quot;m&quot;月&quot;"/><numFmt numFmtId="171" formatCode="0&quot;days&quot;"/></numFmts><cellStyleXfs><xf numFmtId="9"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/><xf numFmtId="171"/><xf numFmtId="10"/><xf numFmtId="22"/><xf numFmtId="20"/></cellXfs></styleSheet>';
  const cells='<worksheet><sheetData><row r="3"><c r="B3" s="1"><v>45292</v></c><c r="D3" s="2"><v>45323</v></c><c r="E3" s="3"><v>30</v></c></row>'+
    '<row r="5"><c r="A5" s="4"><v>0.125</v></c><c r="B5" s="5"><v>45292.5</v></c><c r="C5" s="6"><v>0.75</v></c><c r="D5"><v>0.30000000000000004</v></c><c r="E5" t="b"><v>0</v></c><c r="F5"><f>SUM(A1:A2)</f></c><c r="AA5" t="str"><v>尾</v></c></row></sheetData></worksheet>';
  const [sheet]=await text("spreadsheet",{"xl/styles.xml":styles,"xl/worksheets/sheet1.xml":cells});
  assert.deepEqual(sheet.split("\n"),["3\t\t2024-01-01\t\t2024-02-01\t30","5\t12.50%\t2024-01-01 12:00:00\t18:00:00\t0.3\tFALSE\t=SUM(A1:A2)"+"\t".repeat(21)+"尾"]);
  assert.match((await text("spreadsheet",{"xl/workbook.xml":'<workbook><workbookPr date1904="1"/></workbook>',"xl/styles.xml":styles,"xl/worksheets/sheet1.xml":cells}))[0],/2028-01-02/);
});

test("PDF 按版面还原：表格分列、大字短行是标题、续行与上标留在原行，内容一字不丢", async ()=>{
  const {pdfText}=await import("../dist/indexing/documents.js");
  const run=(str,x,y,size=12,width=str.length*size)=>({str,x,y,width,size,eol:false}), end={str:"",x:0,y:0,width:0,size:0,eol:true};
  const page=[run("服务合同",200,780,24),end,run("第一章 范围",40,740,16),end,run("乙方每天清扫楼道两次，并做好记录",40,700),end,run("备查。",40,684),run("[1]",78,689,7),end,
    run("项目",40,650),run("单价",200,650),end,run("周期",320,650),end,run("物业费",40,630),run("2.8 元",200,630),end,run("每季度",320,630),end,run("合",200,600,16),run("同",260,600,16),end,
    run("Hello",40,570,12,30),{...run(" ",70,570,12,3)},run("world",73,570,12,30),end,run("特别提示：这一行虽然字号更大，但它是一句完整的话。",40,540,16),end];
  const [text]=pdfText([page]);
  assert.deepEqual(text.split("\n"),["# 服务合同","## 第一章 范围","乙方每天清扫楼道两次，并做好记录","备查。[1]","项目\t单价\t周期","物业费\t2.8 元\t每季度","## 合同","Hello world","特别提示：这一行虽然字号更大，但它是一句完整的话。"]);
  // 两栏按文件里的顺序各自成段，不会左右串行。
  assert.equal(pdfText([[run("左一",40,700),end,run("左二",40,680),end,run("右一",300,700),end,run("右二",300,680),end]])[0],"左一\n左二\n右一\n右二");
  assert.deepEqual(pdfText([[],[run("只有一页有字",0,0)]]),["","只有一页有字"]);
});

test("PDF 同一行的文字按字体分开写时按位置重排，分栏不串行，网址不当标题", async ()=>{
  const {pdfText}=await import("../dist/indexing/documents.js");
  const run=(str,x,y,size=10,width=[...str].reduce((n,c)=>n+(c>"\u2e80"?1:.5),0)*size)=>({str,x,y,width,size,eol:false}), end={str:"",x:0,y:0,width:0,size:0,eol:true};
  // 先写英文和数字，再补中文；「/」单独写时，解析器把两边连成一块、中间补一个空格。
  const page=[run("5、",40,600),end,run("16",150,700),run("log",200,700),run("号机器，留下",160,700,10,40),run("2、安装包复制到第",40,700,10,109),run("，改名",216,700),end,
    run("http://10.1.1.1/a.git",90,740,16),run("1、git：",40,740,16,50),end,run("/",70,660,10,3),run("商品类 套餐列表",40,660,10,73),end,run("检查结果",52,600),end,run("部署说明",40,780,24),end];
  assert.deepEqual(pdfText([page])[0].split("\n"),["# 部署说明","1、git：http://10.1.1.1/a.git","2、安装包复制到第16号机器，留下log，改名","商品类/套餐列表","5、检查结果"]);
  // 按文件顺序就能读通的页面不动：公式里零星的倒序、从右往左的文字、旋转的水印。
  const lines=Array.from({length:12},(_,i)=>[run("第"+i+"行正文",40,700-i*20),end]).flat();
  assert.equal(pdfText([[...lines,run("b",60,300),run("a",55,300),end]])[0].split("\n").at(-1),"ba");
  assert.equal(pdfText([[run("שלום",80,300,10,20),run("עולם",55,300,10,20),end]])[0],"שלוםעולם");
  assert.equal(pdfText([[{...run("乙",60,300),turned:true},{...run("甲",50,300),turned:true}]])[0],"乙甲");
  // 分栏的页面打散后仍先读完左栏；同样打散的表格按行读。
  const rows=Array.from({length:6},(_,i)=>i), split=(text,x,y)=>[run(text.slice(6),x+55,y),run(text.slice(0,6),x,y)];
  const columns=pdfText([rows.flatMap(i=>[...split("左栏第"+i+"行写满整栏的正文内容",40,700-i*20),...split("右栏第"+i+"行写满整栏的正文内容",260,700-i*20)])])[0].split("\n");
  assert.deepEqual(columns,[...rows.map(i=>"左栏第"+i+"行写满整栏的正文内容"),...rows.map(i=>"右栏第"+i+"行写满整栏的正文内容")]);
  const table=pdfText([rows.flatMap(i=>[run("元",60,700-i*20),run(i+"0",50,700-i*20),run("已付",260,700-i*20)])])[0].split("\n");
  assert.deepEqual(table,rows.map(i=>i+"0元\t已付"));
});

test("转写途中暂停、开始播放不丢已完成的结果；装上模型后补做；试跑后不自动扫描", async t=>{
  const files=["a","b","c","d"].map(n=>({...item("docs/"+n+".mp3","audio"),etag:"e"+n}));
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"speech.sqlite")}});
  let pressure="", engines={}, heard=[], slow=0, pages=0;
  const rpc=new Channel(w,async(op,[arg])=>{
    if (op==="manifest") { if (arg.since!==undefined) return {files:[],next:null,now:2000}; if (!arg.paths) pages++; return {files:files.filter(f=>arg.paths?arg.paths.includes(f.key):f.key>arg.cursor),cursor:null}; }
    if (op==="pressure") return pressure;
    if (op==="online") return true;
    if (op==="engines") return engines;
    if (op==="ready") return false;
    if (op==="probe") return arg.map(()=>true);
    if (op==="speech") {
      if (!engines.speech) return {unsupported:true};
      heard.push(arg.key); await wait(slow);
      if (heard.length===2 && slow) pressure="正在播放，稍后继续";
      return {engine:engines.speech,items:[{text:"说话内容 "+arg.key,second:3}]};
    }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  const voice={...p,kinds:["audio"],speech:true};
  await rpc.call("start",[voice,true]); assert.deepEqual((await done()).counts,{model:4});
  pages=0; await rpc.call("local"); await wait(50); await done(); assert.equal(pages,0,"试跑后由用户决定是否继续");
  await rpc.call("start",[voice,false]); await done();
  // 装上模型：定期检查时自动补做。第二个文件做完时开始播放（间隔半秒才检查一次）。
  engines={speech:"m"}; slow=600;
  await rpc.call("refresh"); let s=await done();
  assert.equal(s.message,"正在播放，稍后继续"); assert.deepEqual(s.counts,{model:2,ready:2},"已转写的已经保存");
  assert.equal((await rpc.call("search",[{q:"说话内容"}])).hits.length,2);
  pressure=""; slow=0; await rpc.call("refresh"); s=await done();
  assert.deepEqual(s.counts,{ready:4}); assert.deepEqual(heard,files.map(f=>f.key),"每个文件只转写一次");
});

test("服务器缺少清单接口时说明要先更新服务器，不笼统报中断", async t=>{
  const worker=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"old-server.sqlite")}});
  const rpc=new Channel(worker,op=>{
    if (op==="manifest") throw Error("请先更新服务器以支持智能索引");
    if (op==="engines") return {};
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

test("歌词与字幕格式：重复时间、逐字时间和 ASS 样式不进正文", ()=>{
  assert.deepEqual(splitText("[ti:晴天]\n[00:12.50][01:20.00]故事的小黄花\n[00:15.00]<00:15.10>从出<00:15.80>生那年","a").slice(1).map(x=>[x.second,x.text]),[[12.5,"故事的小黄花"],[15,"从出生那年"]]);
  const ass="[Script Info]\nTitle: x\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:01:02.50,0:01:04.00,Default,,0,0,0,,{\\an8}你好，\\N世界\nComment: 0,0:02:00.00,0:02:01.00,Default,,0,0,0,,备注";
  assert.deepEqual(splitText(plainCues(ass),"a").map(x=>[x.second,x.text]),[[62.5,"你好， 世界"]]);
  assert.equal(plainCues("普通文字"),"普通文字");
});

test("歌曲和影片按歌词、字幕可搜；读取失败会重试，歌词文件变化后更新", async t=>{
  const song={...item("docs/晴天.mp3","audio"),assets:[{id:"embedded",kind:"lyrics",size:0,etag:"file-v1"}]};
  const film={...item("docs/片.mkv","video"),tracks:[0,2]};
  const map=new Map([[song.key,song],[film.key,film]]);
  let copy=false, broken=true, since=[], asked=0;
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"lyrics.sqlite")}});
  const lines=[];
  const rpc=new Channel(w,(op,[arg,extra,detail])=>{
    if (op==="log") { lines.push(detail); return; }
    if (op==="manifest") { if (arg.since!==undefined) { const files=arg.since<1e10?since:[]; return {files,next:null,now:2000}; }
      return {files:[...map.values()].filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)&&Buffer.compare(Buffer.from(f.key),Buffer.from(arg.cursor))>0).sort((a,b)=>Buffer.compare(Buffer.from(a.key),Buffer.from(b.key))),cursor:null}; }
    if (op==="pressure") return "";
    if (op==="online") return true;
    if (op==="engines") return {};
    if (op==="ready") return false;
    if (op==="probe") return arg.map(()=>copy);
    if (op==="input") return null;
    if (op==="asset") { asked++; if (broken) throw Error("网络错误"); return Buffer.from(extra.id==="embedded"?"[00:12.00]故事的小黄花\0[00:15.00]随风飘荡\0":"[00:20.00]从出生那年就飘着"); }
    if (op==="tracks") return copy ? [{track:0,text:"1\n00:01:05,000 --> 00:01:07,000\n<i>愿原力与你同在</i>\n"},{track:2,text:""}] : null;
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  const find=async q=>(await rpc.call("search",[{q}])).hits.map(h=>[h.key,h.via,h.second]);
  await rpc.call("start",[policy({...p,exclude:[],assets:true}),false]);
  assert.deepEqual((await done()).counts,{failed:1,waiting:1},"读不到歌词算失败，影片等待本机副本");
  await wait(30); assert.match(Object.keys(lines.find(x=>x?.failures).failures)[0],/^assets audio ≤1MB Error/,"写明原因，不只记没有结果");
  broken=false; await rpc.call("retryFailed"); await done();
  assert.deepEqual(await find("小黄花"),[["docs/晴天.mp3","assets",12]]);
  assert.deepEqual(await find("随风飘荡"),[["docs/晴天.mp3","assets",15]],"歌词里的空字符当作换行");
  copy=true; await rpc.call("local"); await done();
  assert.deepEqual(await find("原力与你"),[["docs/片.mkv","tracks",65]]);
  // 上传同名歌词文件：增量清单里只有它，歌曲也要跟着更新。
  const lrc={...item("docs/晴天.lrc"),etag:"l1"};
  map.set(lrc.key,lrc); map.set(song.key,{...song,assets:[...song.assets,{id:"file:docs/晴天.lrc",kind:"lyrics",size:8,etag:"l1"}]}); since=[lrc];
  await rpc.call("changed",[{paths:[]}]); await done();
  assert.deepEqual(await find("就飘着"),[["docs/晴天.mp3","assets",20]]);
  since=[]; const before=asked;
  map.delete(lrc.key); map.set(song.key,song);
  await rpc.call("changed",[{paths:[lrc.key]}]); await done();
  assert.deepEqual(await find("就飘着"),[]); assert.equal(asked,before+1);
});

test("用随附的 FFmpeg 从完整副本读出内置字幕，开始播放时让路", async t=>{
  const exe=path.join(import.meta.dirname,"../vendor/ffmpeg",`${process.platform==="win32"?"win":"mac"}-${process.arch}`,process.platform==="win32"?"ffmpeg.exe":"ffmpeg");
  if (!fs.existsSync(exe)) { t.skip("没有 FFmpeg"); return; }
  const {execFileSync}=await import("node:child_process"), {extractSubtitles}=await import("../dist/indexing/media.js"), {BLOCK_SIZE}=await import("../dist/engine/crypto.js");
  const dir=tmp(t);
  fs.writeFileSync(path.join(dir,"a.srt"),"1\n00:00:01,000 --> 00:00:03,000\n第一条字幕\n\n2\n00:00:20,500 --> 00:00:22,000\n最后一条\n");
  fs.writeFileSync(path.join(dir,"b.srt"),"1\n00:00:02,000 --> 00:00:03,000\nEnglish line\n");
  for (const [name,codec] of [["a.mkv","ass"],["a.mp4","mov_text"]]) {
    const file=path.join(dir,name);
    execFileSync(exe,["-hide_banner","-loglevel","error","-y","-f","lavfi","-i","testsrc=size=640x360:rate=25:duration=24","-i",path.join(dir,"a.srt"),"-i",path.join(dir,"b.srt"),"-map","0:v","-map","1","-map","2","-c:v","libx264","-preset","ultrafast","-crf","1","-c:s",codec,file]);
    const bytes=fs.readFileSync(file); let reads=0;
    assert(bytes.length>BLOCK_SIZE,"跨越多个数据块");
    const copy={size:bytes.length,blocks:Math.ceil(bytes.length/BLOCK_SIZE),read:async i=>{reads++;return bytes.subarray(i*BLOCK_SIZE,(i+1)*BLOCK_SIZE);},release(){}};
    process.env.http_proxy="http://127.0.0.1:9";
    const run=extra=>extractSubtitles({ffmpeg:exe,copy,tracks:[0,1],signal:AbortSignal.timeout(30_000),...extra});
    try {
      const out=await run();
      assert.deepEqual(splitText(plainCues(out[0].text).replace(/<\/?[a-z][^>]*>/gi,""),"t").map(x=>[Math.floor(x.second),x.text]),[[1,"第一条字幕"],[20,"最后一条"]],name);
      assert.match(out[1].text,/English line/); assert(reads>0);
      assert.equal(await run({busy:()=>true}),null);
      await assert.rejects(run({signal:AbortSignal.abort()}));
      await assert.rejects(run({tracks:[7]}),/内置字幕/);
      // 机器很忙时 FFmpeg 会在结果收完之前退出，不能因此少一条字幕。
      for (let n=0;n<16;n+=4) {
        const slow={...copy,read:async i=>{ setTimeout(()=>{const end=Date.now()+200;while(Date.now()<end);},n); return bytes.subarray(i*BLOCK_SIZE,(i+1)*BLOCK_SIZE); }};
        assert.deepEqual((await run({copy:slow})).map(x=>x.track),[0,1]);
      }
    } finally { delete process.env.http_proxy; }
  }
});

test("空格隔开的几个词分别匹配：可以在文件名和正文的不同位置，能列出一个文件里的全部匹配", async t=>{
  const db=new Catalog(path.join(tmp(t),"words.db"),randomBytes(32)); t.after(()=>db.close());
  const text=(key,content)=>db.record(p,item(key),"s",{text:{state:"ready",parts:splitText(content)}});
  text("docs/租房合同.txt","第一条 押金\n违约金为两个月租金\n第三条 违约责任");
  text("docs/购房合同.txt","定金与付款方式"); text("docs/笔记.txt","违约金和合同都在同一行：违约金 合同");
  const find=async q=>(await db.search(p,{q},undefined,()=>false)).results;
  assert.deepEqual((await find("合同 违约金")).map(h=>h.key),["docs/笔记.txt","docs/租房合同.txt"],"同一处包含全部词的排在前面");
  const [,far]=await find("合同  违约金"); assert.equal(far.line,2); assert.equal(far.via,"text");
  assert.equal((await find("合同 天气")).length,0,"缺一个词就不算"); assert.equal((await find("合同 房 押")).length,1,"单字在其他词的候选里核对");
  assert.equal((await find("押 租")).length,1,"全是单字时逐项核对");
  db.tag(far,["重要"]); assert.equal((await find("重要"))[0].via,"label"); assert.equal((await find("重要 押金"))[0].key,"docs/租房合同.txt");
  const all=db.places(p,db.lookup("docs/租房合同.txt"),"违约");
  assert.deepEqual([all.total,all.items.map(x=>x.line)],[2,[2,3]]); assert.equal(db.places(p,db.lookup("docs/租房合同.txt"),"违约",1).items.length,1);
});

test("找相似图片：扣掉普通照片的共同部分再比较，不像的不返回", async t=>{
  const {TYPICAL,ALIKE,LIKELY}=await import("../dist/indexing/picture-match.js");
  const db=new Catalog(path.join(tmp(t),"alike.db"),randomBytes(32)); t.after(()=>db.close());
  // 与「普通照片」的偏离方向：参考图沿 a，其余按给定的相似程度混入与它正交的方向，再加回共同部分并归一。
  const unit=v=>{const n=Math.hypot(...v);return v.map(x=>x/n);}, base=Array.from(TYPICAL);
  const across=(v,...others)=>unit(others.reduce((r,o)=>{const d=r.reduce((n,x,i)=>n+x*o[i],0);return r.map((x,i)=>x-d*o[i]);},v));
  const seed=n=>Array.from({length:512},(_,i)=>Math.sin((i+1)*(n+1))), axis=unit(base), a=across(seed(1),axis), b=across(seed(2),axis,a);
  const vec=at=>{const side=a.map((x,i)=>x*at+b[i]*Math.sqrt(1-at*at)), size=Math.sqrt(1-Math.hypot(...base)**2); return Float32Array.from(side,(x,i)=>x*size+base[i]);};
  for (const [name,at] of [["参考",1],["同一处",.95],["同类",ALIKE+.05],["也许",(ALIKE+LIKELY)/2],["发票",LIKELY-.1],["无关",.1]])
    db.record(p,item(`docs/${name}.png`,"image"),"s",{clip:{state:"ready",vec:vec(at)}});
  const found=(await db.search(p,{similar:"docs/参考.png"},undefined,()=>false)).results;
  assert.deepEqual(found.map(x=>[x.key.slice(5,-4),!!x.maybe]),[["同一处",false],["同类",false],["也许",true]]);
});

test("删除文件不丢掉内存里的其他向量，重新分析只清失败和读不了的结果", async t=>{
  const db=new Catalog(path.join(tmp(t),"bury.db"),randomBytes(32)); t.after(()=>db.close());
  const vec=i=>{const v=new Float32Array(512),n=Math.hypot(1,.1*i);v[0]=1/n;v[i+1]=.1*i/n;return v;};
  for (let i=0;i<4;i++) db.record(p,item(`docs/${i}.png`,"image"),"s",{clip:{state:"ready",vec:vec(i)}});
  const near=async()=>(await db.search(p,{similar:"docs/0.png"},undefined,()=>false)).results.map(h=>h.key);
  assert.deepEqual(await near(),["docs/1.png","docs/2.png","docs/3.png"]);
  const kept=db.matrix; db.record(p,{...item("docs/1.png","image"),key:"docs/改名.png"},"s"); db.forget(["docs/1.png","docs/2.png"]);
  assert.equal(db.matrix,kept,"不重新解密全部向量"); assert.deepEqual(await near(),["docs/改名.png","docs/3.png"]);
  db.record(p,item("docs/新.png","image"),"s",{clip:{state:"ready",vec:vec(2)}}); assert.equal((await near()).length,3);
  const bad=item("docs/坏.txt"); db.record(p,bad,"s",{text:{state:"unsupported"}}); assert.deepEqual(db.plan(p,bad,false),[]);
  assert.equal(db.redo(bad.key),1); assert.deepEqual(db.plan(p,bad,false),["text"]); assert.equal(db.redo("docs/3.png"),0,"已有的结果不动");
});

test("按时间、名称、大小排序和按时间筛选；修改时间变化只补记录，不重新分析", async t=>{
  const db=new Catalog(path.join(tmp(t),"time.db"),randomBytes(32)); t.after(()=>db.close());
  const put=(name,modified,size)=>db.record(p,{...item("docs/"+name),modified,size},"s",{text:{state:"ready",parts:splitText("违约金")}});
  put("文件10.txt",100,3); put("文件2.txt",300,1); put("旧.txt",200,2);
  const find=async query=>(await db.search(p,query,undefined,()=>false)).results.map(h=>h.key.slice(5));
  assert.deepEqual(await find({q:""}),["文件2.txt","旧.txt","文件10.txt"],"默认最近修改的在前");
  assert.deepEqual(await find({q:"违约"}),["文件2.txt","旧.txt","文件10.txt"],"相关程度相同时按时间");
  assert.deepEqual(await find({q:"违约",sort:"size",desc:true}),["文件10.txt","旧.txt","文件2.txt"]);
  assert.deepEqual((await find({q:"",sort:"name"})).filter(n=>n[0]==="文"),["文件2.txt","文件10.txt"],"数字按大小");
  assert.deepEqual(await find({q:"违约",since:200}),["文件2.txt","旧.txt"]); assert.equal((await db.search(p,{q:"",since:200},undefined,()=>false)).total,2);
  const known={...item("docs/旧.txt"),modified:400,size:2}; assert.deepEqual(db.plan(p,known,false),[]); db.record(p,known,"s2");
  assert.equal((await find({q:""}))[0],"旧.txt"); assert.equal((await find({q:"违约"})).length,3);
});

test("命中超过上限时，文件名命中的不会被较新的正文命中挤掉", async t=>{
  const db=new Catalog(path.join(tmp(t),"many.db"),randomBytes(32)); t.after(()=>db.close());
  const parts=splitText("合同正文");
  db.batch(()=>{ for (let i=0;i<2100;i++) db.record(p,{...item(`docs/${i}.txt`),source:"b"+i%3,modified:1000+i},"s",{text:{state:"ready",parts}});
    db.record(p,{...item("docs/合同.md"),modified:1},"s",{text:{state:"ready",parts:splitText("无关")}}); });
  const {results}=await db.search(p,{q:"合同"},undefined,()=>false);
  assert.equal(results.length,2000); assert.ok(results.some(h=>h.key==="docs/合同.md")); assert.equal(results[0].key,"docs/2099.txt");
  assert.equal((await db.search(p,{q:"合同",sort:"time"},undefined,()=>false)).results[0].key,"docs/合同.md");
});

test("较大的文档：存在本机时按块读取，只在云端时等待，本机的文件不限大小", async t=>{
  const M=1024**2, pdf=(name,size)=>({...item("docs/"+name,"pdf"),etag:name,source:name,size});
  const files=[pdf("云端.pdf",60*M),pdf("本机.pdf",60*M),pdf("超大.pdf",201*M),{...item("docs/长.txt"),etag:"长",source:"长",size:9*M}].sort((a,b)=>Buffer.compare(Buffer.from(a.key),Buffer.from(b.key)));
  const calls=[], local=new Set(["docs/本机.pdf","docs/超大.pdf","docs/长.txt"]), text=Buffer.concat([Buffer.alloc(8*M,"abcdefg\n"),Buffer.from("尾行：长文本的结尾\n")]);
  files.find(f=>f.kind==="text").size=text.length;
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"large.db")}});
  const rpc=new Channel(w,(op,args)=>{
    const [arg]=args;
    if (op==="manifest") return arg.since!==undefined ? {files:[],next:null,now:1000} : {files:arg.paths?files.filter(f=>arg.paths.includes(f.key)):arg.cursor?[]:files,cursor:null};
    if (op==="pressure") return ""; if (op==="online") return true; if (op==="engines") return {ocr:"m"}; if (op==="ready") return false;
    if (op==="probe") return arg.map(f=>local.has(f.key)); if (op==="release" || op==="log") return;
    calls.push(op+" "+(arg.key ?? args[0]));
    if (op==="slice") return Uint8Array.from(text.subarray(args[1]*M,(args[1]+4)*M));
    if (op==="document") return local.has(arg.key) ? {pages:["违约条款",""],blank:[2],partial:false} : null;
    if (op==="ocrPages") return [{page:2,items:[{text:"扫描文字",x:0,y:0,w:1,h:1}],engine:"m"}];
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const idle=async()=>{ for(let i=0;i<3000 && (await rpc.call("status")).busy;i++) await wait(10); }, state=async()=>Object.fromEntries((await rpc.call("search",[{q:""}])).hits.map(h=>[h.key.slice(5),h.state]));
  await rpc.call("start",[{...p,kinds:["pdf","text"],ocr:true},false]); await idle();
  assert.deepEqual(await state(),{"云端.pdf":"waiting","本机.pdf":"ready","超大.pdf":"ready","长.txt":"ready"});
  assert.ok(!calls.some(c=>c.startsWith("input")),"原件不经过主进程和索引线程");
  assert.equal((await rpc.call("search",[{q:"扫描"}])).hits[0].page,2); assert.deepEqual((({text,line})=>({text,line}))((await rpc.call("search",[{q:"长文本的结尾"}])).hits[0]),{text:"尾行：长文本的结尾",line:M+1});
  local.add("docs/云端.pdf"); await rpc.call("local"); await idle(); assert.equal((await state())["云端.pdf"],"ready","存到本机后自动补上");
});

test("按页取结果：只核对这一页，失效的不用后面的补，沿用快照时顺序不变", async t=>{
  let files=Array.from({length:130},(_,i)=>({...item(`docs/${String(i).padStart(3,"0")}.txt`),modified:1000-i})); const asked=[];
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"pages.db")}});
  const rpc=new Channel(w,(op,[arg])=>{
    if (op==="manifest") { if (arg.since!==undefined) return {files:[],next:null,now:1000}; if (arg.paths) { asked.push(arg.paths.length); return {files:files.filter(f=>arg.paths.includes(f.key)),cursor:null}; } return {files:arg.cursor?[]:files,cursor:null}; }
    if (op==="pressure") return ""; if (op==="online") return true; if (op==="engines") return {}; if (op==="ready") return false; if (op==="input") return Buffer.from("违约金"); if (op==="probe") return arg.map(()=>true);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  await rpc.call("start",[{...p,exclude:[],kinds:["text"]},false]); for(let i=0;i<3000 && (await rpc.call("status")).busy;i++) await wait(10);
  asked.length=0;
  const find=value=>rpc.call("search",[{q:"违约",split:true,limit:50,...value}]), first=await find({});
  assert.deepEqual([first.hits.length,first.clear,first.next,first.hits[0].key],[50,130,50,"docs/000.txt"]); assert.deepEqual(asked,[50],"只核对这一页");
  files=files.filter(f=>f.key!=="docs/060.txt");
  const second=await find({snapshot:first.snapshot,offset:50}); assert.deepEqual([second.hits.length,second.next,second.hits.at(-1).key],[49,100,"docs/099.txt"],"少一项，不从下一页补");
  const last=await find({snapshot:first.snapshot,offset:100}); assert.deepEqual([last.hits.length,last.next,last.hits[0].key],[30,null,"docs/100.txt"]);
  files=files.filter(f=>f.key!=="docs/000.txt");
  const repeat=await find({});
  assert.equal(repeat.hits.length,49,"复用排序仍需重新核验版本");
  assert.notEqual(repeat.snapshot,first.snapshot);
  const metrics=await rpc.call("metrics");
  assert.equal(metrics.queue.reuse,1);
  assert.equal(metrics.queue.stale,2);
  assert.equal((await find({q:"不存在"})).hits.length,0,"换词不复用旧排序");
  await assert.rejects(find({snapshot:repeat.snapshot}),/已过期/);
  const restored=await find({});
  assert.equal(restored.hits.length,49);
  assert.equal((await rpc.call("metrics")).queue.reuse,2);
  await rpc.call("tag",[restored.hits[0],["新标签"]]);
  await find({});
  assert.equal((await rpc.call("metrics")).queue.reuse,2,"写入后不复用旧排序");
  assert.equal((await rpc.call("search",[{q:"违约",split:true}])).hits.length,30,"旧界面不带 limit 时仍是 30 项"); await assert.rejects(find({limit:201}));
});

test("旧版外挂路径升级可重入，保留知识库、标签和画面；副本换字幕、删最后一份时各自失效", async t => {
  const file=path.join(tmp(t),"assets.sqlite"), key=randomBytes(32), setting={...p,assets:true,localVideo:true};
  const movie=(name,text)=>({...item("docs/"+name+".mp4","video"),source:"shared",
    assets:text?[{id:"file:docs/"+name+".zh.srt",kind:"subtitle",size:20,etag:text}]:[]});
  const a=movie("主片","a"), b=movie("副本","b"), vec=new Float32Array(512); vec[0]=1;
  const subtitle=text=>({state:"ready",parts:[{text,second:15}]});
  const base={id:"base",name:"影片",folders:["docs/"],exclude:[],origin:"local",access:"ask",created:1};
  let db=new Catalog(file,key);
  db.setBases([base]); db.set("paused",true);
  db.record(setting,a,"s",{assets:subtitle("甲方台词"),frames:{state:"ready",frames:{slots:1,items:[{slot:0,second:5,vec}]}}});
  db.tag({key:a.key,revision:db.lookup(a.key).revision},["重点"]);
  // 按 v2 旧表的原始格式写入，不改变其他密文。
  db.db.prepare("UPDATE results SET input=? WHERE analyzer='assets'").run(JSON.stringify(a.assets));
  db.close();
  assert(fs.readFileSync(file).includes(a.assets[0].id));
  const find=async q=>(await db.search(setting,{q},undefined,()=>false)).results.map(h=>h.key);
  for(let pass=0;pass<2;pass++){
    db=new Catalog(file,key);
    assert.deepEqual(db.bases(),[base]); assert.equal(db.get("paused"),true);
    assert.deepEqual(db.lookup(a.key).labels,["重点"]); assert.deepEqual(db.plan(setting,a,true),[]);
    assert.deepEqual(await find("甲方台词"),[a.key]);
    for(const suffix of ["","-wal"])if(fs.existsSync(file+suffix))assert(!fs.readFileSync(file+suffix).includes(a.assets[0].id));
    db.close();
  }
  db=new Catalog(file,key); t.after(()=>db.close());
  assert.deepEqual(db.plan(setting,b,true),["assets"]);
  db.record(setting,b,"s",{assets:subtitle("乙方台词")});
  assert.deepEqual(db.framesDone(b),[0]); assert.notEqual(db.lookup(a.key).cid,db.lookup(b.key).cid);
  assert.deepEqual(await find("甲方台词"),[a.key]); assert.deepEqual(await find("乙方台词"),[b.key]);
  const hit=(await db.search(setting,{q:"甲方"},undefined,()=>false)).results[0];
  const noSub=movie("主片",null);
  db.saveMeaning(db.lookup(a.key).cid,[vec]);
  db.record(setting,noSub,"s");
  assert(!db.valid(hit,noSub));
  assert.deepEqual(await find("甲方"),[]); assert.deepEqual(db.places(setting,db.lookup(a.key),"甲方").items,[]);
  assert.deepEqual(db.document(setting,noSub),[]); assert.deepEqual(db.framesDone(noSub),[0]);
  assert(db.meaningQueue(setting,[base]).some(row=>row.file.key===a.key));
  assert.deepEqual(db.document(setting,b).map(x=>x.text),["乙方台词"]);
  assert.deepEqual(await find("乙方台词"),[b.key]);
  const previous=db.lookup(b.key).cid,changed=movie("副本","c");
  db.saveMeaning(previous,[vec]);
  db.record(setting,changed,"s",{assets:subtitle("更新对白")});
  assert.deepEqual(db.framesDone(changed),[0]);
  assert.deepEqual(await find("乙方台词"),[]); assert.deepEqual(await find("更新对白"),[b.key]);
  assert.equal(db.db.prepare("SELECT count(*) n FROM meanings WHERE cid=?").get(previous).n,0);
  assert.deepEqual(db.lookup(b.key).labels,["重点"]);
});

test("扫描 PDF 分批识别，重启只补未完成页，临时识别失败保留其他页面",async t=>{
  const file=path.join(tmp(t),"ocr-resume.db"),key=randomBytes(32);
  const pdf=item("docs/长扫描.pdf","pdf"),blank=Array.from({length:121},(_,i)=>i+1),seen=[];
  let hold=true, fail=true;
  const open=()=>{
    const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{file,key}});
    const rpc=new Channel(w,(op,[arg,pages])=>{
      if(op==="manifest")return arg.since!==undefined?{files:[],next:null,now:1000}:{files:[pdf],cursor:null};
      if(op==="pressure")return hold && seen.length>=16?"使用电池":"";
      if(op==="engines")return {ocr:"test"};if(op==="ready")return false;if(op==="online")return true;
      if(op==="probe")return arg.map(()=>true);
      if(op==="input")return {handle:"pdf",size:8,head:Buffer.from("%PDF")};
      if(op==="process")return {blank,pages:blank.map(()=>""),partial:false};
      if(op==="ocrPages"){
        assert(pages.length<=16);seen.push(...pages);
        return pages.map(page=>page===41 && fail?{page,error:"ocr"}:{page,engine:"test",items:[{text:"页码"+page,x:0,y:0,w:1,h:1}]});
      }
      if(!["log","release"].includes(op))throw Error(op);
    });
    const done=async()=>{for(let i=0;i<3000;i++){const s=await rpc.call("status");if(!s.busy)return s;await wait(10);}throw Error("超时");};
    const close=async()=>{rpc.close();await w.terminate();};
    return {rpc,done,close};
  };
  const first=open();await first.rpc.call("start",[{...p,ocr:true},false]);await first.done();
  const info=rpc=>rpc.call("indexInfo",[pdf.key]).then(x=>x.steps.find(s=>s.analyzer==="ocr"));
  assert.equal((await info(first.rpc)).completed,16);await first.close();hold=false;
  const second=open();t.after(second.close);
  await second.rpc.call("resume");await second.done();
  const partial=await info(second.rpc);assert.equal(partial.completed,120);assert.equal(partial.reason,"recognition");assert(partial.retryAt>Date.now());
  assert.deepEqual(seen,blank);
  assert.equal((await second.rpc.call("search",[{q:"页码121"}])).hits[0].page,121);
  fail=false;await second.rpc.call("redo",[pdf.key]);await second.done();
  assert.deepEqual(seen.slice(121),[41]);assert.equal((await info(second.rpc)).state,"ready");
  assert.equal((await second.rpc.call("search",[{q:"页码41"}])).hits[0].page,41);
});

test("网络故障到期进入增量重试，权限失败停止自动重试，手动重试只处理失败项",t=>{
  const db=new Catalog(path.join(tmp(t),"retry-types.db"),randomBytes(32));t.after(()=>db.close());
  const f=item("docs/云端.txt"),now=Date.now();
  db.record(p,f,"s",{text:{state:"failed",reason:"network"}},now);
  assert.deepEqual(db.due(now+59_999),[]);assert.deepEqual(db.due(now+60_000),[f.key]);
  db.record(p,f,"s",{text:{state:"failed",reason:"access"}},now);
  const step=db.steps(p,f,db.lookup(f.key).cid)[0];assert.equal(step.retryAt,null);assert.equal(step.reason,"access");
  assert.deepEqual(db.due(now+1e9),[]);assert.equal(db.redo(f.key),1);assert.deepEqual(db.plan(p,f,false),["text"]);
});

test("旧索引按页浏览与正文查询超过 2000 项，精确短语、排除条件、跨行和来源一致",async t=>{
  const file=path.join(tmp(t),"paging.db"), key=randomBytes(32);
  const policy={...p,kinds:["text","pdf","image"],ocr:true};
  let db=new Catalog(file,key);
  const doc=item("docs/付款合同.pdf","pdf");
  db.batch(()=>{
    for(let i=0;i<2101;i++)db.record(policy,{...item("docs/"+i+".txt"),modified:i},"s",
      {text:{state:"ready",parts:splitText("共同正文 采购 合同 "+(i%2?"草稿":"定稿"))}});
    db.record(policy,doc,"s",{text:{state:"ready",parts:[...splitText("应支付违约\n金，编号ＡＢＣ１２。",undefined,2),...splitText("不同",undefined,3),...splitText("页码",undefined,4)]}});
    db.record(policy,item("docs/图片.png","image"),"s",{ocr:{state:"ready",parts:[{text:"违约金",rect:{x:.1,y:.1,w:.2,h:.04}}]}});
  });
  db.close();db=new Catalog(file,key);t.after(()=>db.close());
  const find=async(q,source)=>{
    const refs=[];
    await db.search(policy,{q,source},undefined,()=>false,refs);
    return {refs,page:(start=0)=>db.resolvePage(refs.slice(start,start+100),q)};
  };
  assert.equal((await find("")).refs.length,2103);
  const all=await find("共同正文");
  assert.equal(all.refs.length,2101); assert.equal(all.page(2100)[0].key,"docs/0.txt");
  assert.equal(all.page(2000).length,100);
  assert.equal((await find('"采购 合同" -草稿')).refs.length,1051);
  assert.equal((await find('"采购 定稿"')).refs.length,0);
  assert.equal((await find("共同正文 -草稿","text")).refs.length,1051);
  assert.equal((await find("合同","path")).refs.length,1);
  const across=await find("违约金","text");
  assert.equal(across.refs.length,1);assert.equal(across.page()[0].page,2);assert.match(across.page()[0].text,/违约金/);
  assert.equal(db.places(policy,db.lookup(doc.key),"违约金").total,1);
  assert.equal((await find("不同页码")).refs.length,0);
  assert.equal((await find("abc12")).refs.length,1);
  assert.equal((await find("违约金","ocr")).page()[0].rect.x,.1);
  await assert.rejects(find("a b c d e f g h i"),/最多/);
  db.forget(["docs/0.txt"]);assert.deepEqual(all.page(2100),[]);
});
