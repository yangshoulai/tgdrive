import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { setTimeout as wait } from "node:timers/promises";
import { Catalog, policy, splitText } from "../dist/indexing/catalog.js";
import { Channel } from "../dist/engine/channel.js";
import { blocks, chunks, expand, fuse, inside, mask, read, saveBase } from "../dist/indexing/knowledge.js";

const item = (key,kind="text",size=8)=>({key,kind,etag:"v1-"+key,size,source:key,media:{},assets:[]});
const base = {name:"合同",folders:["docs/合同/"],exclude:[],access:"always",origin:"local"};
// 等全部测试停掉线程、关掉数据库后再删：Windows 不能删除占用中的文件，逐个测试清理会报错，剩下的清理也不再执行。
const dirs=[];
after(()=>{ for (const dir of dirs) try { fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}); } catch { /* 系统会清理临时目录 */ } });
function tmp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"kb-test-"));
  dirs.push(dir); return dir;
}

test("知识库定义：校验名称与文件夹，私密空间和重名被拒绝，移除文件夹后排除项随之去掉", ()=>{
  const first=saveBase([],{...base,folders:["docs/","docs/合同/"],exclude:["docs/旧/"]});
  assert.deepEqual(first.base.folders,["docs/"],"子文件夹并入上级");
  assert(inside(first.base,"docs/a.txt")); assert(!inside(first.base,"docs/旧/a.txt")); assert(!inside(first.base,"other/a.txt"));
  assert.throws(()=>saveBase(first.list,{...base,name:" 合同 "}),/同名/);
  for (const patch of [{folders:[".tgdrive/private/"]},{folders:["docs/../"]},{folders:["docs"]},{folders:[]},{name:""},{access:"yes"},{origin:"x"},{exclude:["docs/"],folders:["docs/合同/"]}])
    assert.throws(()=>saveBase([],{...base,...patch}),JSON.stringify(patch));
  const next=saveBase(first.list,{...first.base,folders:["other/"]});
  assert.equal(next.base.id,first.base.id); assert.deepEqual(next.base.exclude,[]); assert.equal(next.list.length,1);
  assert.throws(()=>saveBase([],{...first.base}),/已被删除/);
});

test("正文还原：切开的长行去掉重叠，分页读取不丢字，指定页从该页开始", ()=>{
  const long=Array.from({length:3000},(_,i)=>String.fromCharCode(0x4e00+i%2000)).join("");
  for (const size of [700,800,1000,1024,1500,3000]) assert.equal(blocks(splitText(long.slice(0,size)+"\n尾行")).map(b=>b.text).join("|"),long.slice(0,size)+"|尾行");
  const list=blocks([...splitText("第一页甲\n第一页乙",undefined,1),...splitText(long,undefined,2),...splitText("第四页",undefined,4)]);
  const got=[]; let offset=0, turns=0;
  for (;;) { const r=read(list,{offset},1500); got.push(...r.segments.map(s=>s.text)); turns++; if (r.next===null) break; assert(r.next>offset); offset=r.next; }
  assert(turns>1); assert.equal(got.join("").replace(/\n/g,""),"第一页甲第一页乙"+long+"第四页");
  assert.equal(read(list,{page:3}).segments[0].page,4,"没有文字的页从其后第一段开始");
  assert.throws(()=>read(list,{page:9}),/没有这个位置/);
  const cues=blocks(splitText("00:00:10,000 --> 00:00:12,000\n甲\n\n00:01:00,000 --> 00:01:05,000\n乙","sub"));
  assert.equal(read(cues,{second:30}).segments[0].text.split("\n")[0],"甲","时间点落在两句之间时取前一句");
  assert(chunks(list).every(c=>c.text.length<=540));
});

test("关键词展开：单词、短词和中文二元组，单字不参与", ()=>{
  const units=new Map(expand(["年假有几天","VPN 配置"]).map(u=>[u.text,u.weight]));
  assert(units.get("年假有几天")>units.get("年假")); assert(units.has("vpn")); assert(units.has("配置"));
  assert.equal(expand(["我"]).length,0);
});

test("片段检索：只在所选知识库内，带页码，换一种说法也能找到，同内容副本只列一次", async t=>{
  const p=policy({roots:["docs/"],exclude:[],kinds:["text","pdf","image"],cap:512,threads:2});
  const db=new Catalog(path.join(tmp(t),"kb.db"),randomBytes(32)); t.after(()=>db.close());
  const text=(key,content)=>db.record(p,item(key),"s",{text:{state:"ready",parts:splitText(content)}});
  for (let i=0;i<30;i++) text(`docs/其他/${i}.txt`,"会议记录 天气 今天的安排 第"+i+"次");
  text("docs/合同/制度.txt","第一章 总则\n年假天数按工龄计算，满一年为 5 天。\n病假另行规定。");
  const pdf={...item("docs/合同/租赁.pdf","pdf")};
  db.record(p,pdf,"s",{text:{state:"ready",parts:[...splitText("封面",undefined,1),...splitText("违约金为月租金的两倍",undefined,12)]}});
  db.record(p,{...pdf,key:"docs/合同/租赁 副本.pdf"},"s");
  text("docs/其他/外部.txt","违约金为月租金的三倍");
  const {base:kb}=saveBase([],base);
  const find=(...terms)=>db.passages(p,[kb],terms,()=>false);
  const fine=await find("违约金");
  assert.equal(fine.length,1); assert.equal(fine[0].page,12); assert.match(fine[0].text,/两倍/);
  assert.match((await find("年假有几天"))[0].text,/年假天数/);
  db.record(p,item("docs/合同/字形.pdf","pdf"),"s",{text:{state:"ready",parts:splitText("⻔禁\n押⾦在退租后七日内退\n还",undefined,2)}});
  assert.match((await find("门禁"))[0].text,/^门禁\n押金/,"部首字形还原成常用字");
  assert.equal((await find("退还"))[0].file.key,"docs/合同/字形.pdf","断在两行的词也能匹配");
  db.record(p,item("docs/合同/字形.pdf","pdf"),"s",{text:{state:"ready",parts:[]}});
  assert.equal((await find("天气")).length,0,"不查其他文件夹");
  const named=await find("租赁"); assert(named.some(x=>x.file.key.includes("租赁") && x.named),"正文没有时按文件名列出");
  assert.deepEqual(db.baseCounts(p,[kb])[kb.id],{ready:4});
  assert.equal(db.baseFiles(p,[kb],"租赁",0,1).total,2);
  assert.equal(db.baseFiles(p,[kb],"",0,9,"ready").total,4); assert.equal(db.baseFiles(p,[kb],"",0,9,"unsupported").total,0,"按状态筛选");
  // 助手查询本机内容用整个范围（文件夹为空）查找：歌词记错一个字也能找到，不在范围里的不出现。
  const heard={...p,assets:true,kinds:[...p.kinds,"audio"]}, all={...kb,id:"",folders:[""]}, song=item("docs/琴师.mp3","audio");
  db.record(heard,song,"s",{assets:{state:"ready",parts:[{text:"再为你取出这把桐木琴",second:31}]}});
  const lyric=await db.passages(heard,[all],["再为你取出那把桐木琴","桐木琴"],()=>false);
  assert.equal(lyric[0].file.key,"docs/琴师.mp3"); assert.equal(lyric[0].second,31);
  assert.equal((await db.passages(heard,[{...all,folders:["其他/"]}],["桐木琴"],()=>false)).length,0);
  // 清除索引保留知识库的定义。
  db.setBases([kb]); db.clear(); assert.equal(db.bases()[0].name,"合同"); assert.deepEqual(db.stats().counts,{});
});

test("工作线程：保存知识库自动加入分析范围，按需下载，改为不下载的不取原件；删除、变更后不可读", async t=>{
  const file=path.join(tmp(t),"worker.db");
  const files=[item("a/云端.txt"),item("a/本机.txt"),{...item("a/大.pdf","pdf"),size:40*1024**2},{...item("a/片.mp4","video"),size:9},item("b/云端.txt"),item("c/云端.txt")];
  const local=new Set(["a/本机.txt"]), asked=[];
  let map=new Map(files.map(f=>[f.key,f])), online=true;
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file}});
  const rpc=new Channel(w,(op,args)=>{
    const [arg]=args;
    if (op==="manifest") {
      if (arg.since!==undefined) return {files:[],next:null,now:1000};
      return {files:[...map.values()].filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)&&Buffer.compare(Buffer.from(f.key),Buffer.from(arg.cursor))>0)
        .sort((x,y)=>Buffer.compare(Buffer.from(x.key),Buffer.from(y.key))),cursor:null};
    }
    if (op==="pressure") return "";
    if (op==="online") return online;
    if (op==="engines") return {};
    if (op==="ready") return false;
    if (op==="probe") return arg.map(f=>local.has(f.key));
    if (op==="input") {
      if (local.has(arg.key)) return Buffer.from("本机内容 押金条款");
      if (args[3]!==true) return null;
      asked.push(arg.key); return Buffer.from("云端内容 押金条款 "+arg.key);
    }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<300;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  const estimate=await rpc.call("knowledgeEstimate",[{folders:["a/"],exclude:[]}]);
  assert.deepEqual(estimate,{total:4,ready:0,local:1,fetch:1,bytes:8,other:2});
  const info=key=>rpc.call("indexInfo",[key]);
  assert.deepEqual(await info("a/本机.txt"),{scope:"out"},"还没有设置分析范围");
  const kb=await rpc.call("knowledgeSave",[{...base,folders:["a/"],origin:"fetch"}]);
  let s=await done();
  const one=await info("a/本机.txt");
  assert.deepEqual([one.scope,one.state,one.etag,one.steps],["in","ready","v1-a/本机.txt",[{analyzer:"text",state:"ready"}]]);
  const total=await info("a/");
  assert.deepEqual([total.scope,total.counts.ready,Object.values(total.counts).reduce((x,n)=>x+n,0)],["in",3,4]);
  assert.deepEqual([(await info("")).scope,(await info("b/")).scope,(await info("b/云端.txt")).state],["partly","out",undefined]);
  for (const bad of [".tgdrive/private/x","../a",3]) await assert.rejects(info(bad),/路径无效/);
  assert.deepEqual(s.policy.roots,["a/"]); assert.deepEqual(asked,["a/云端.txt"],"只下载能分析的文件");
  const other=await rpc.call("knowledgeSave",[{...base,name:"b",folders:["b/"]}]);
  s=await done();
  assert.deepEqual(s.policy.roots,["b/","a/"]); assert.equal(asked.length,1,"仅分析本机内容的知识库不下载");
  const search=(ids,terms=["押金"])=>rpc.call("knowledgeSearch",[{ids,terms}]);
  assert.deepEqual((await search([kb.id])).items.map(x=>x.key).sort(),["a/云端.txt","a/本机.txt"].sort());
  assert.equal((await search([other.id])).items.length,0);
  await assert.rejects(search(["不存在"]),/请先选择知识库/);
  await assert.rejects(search([kb.id],["金"]),/两个字/);
  await rpc.call("knowledgeSave",[{...other,origin:"fetch"}]); await done();
  assert(asked.includes("b/云端.txt"),"改为自动下载后补做");
  const doc=await rpc.call("knowledgeRead",[{ids:[kb.id],key:"a/云端.txt"}]);
  assert.match(doc.segments[0].text,/云端内容/); assert.equal(doc.next,null);
  await assert.rejects(rpc.call("knowledgeRead",[{ids:[kb.id],key:"b/云端.txt"}]),/不在所选/);
  const list=(await rpc.call("knowledge")).bases;
  assert.equal(list[0].counts.ready,2+1); assert.deepEqual(list[0].uncovered,[]);
  // 服务器上换了版本或删除：检索与读取都不返回旧内容。
  map.set("a/云端.txt",{...map.get("a/云端.txt"),etag:"v2"}); map.delete("a/本机.txt");
  assert.equal((await search([kb.id])).items.length,0);
  await assert.rejects(rpc.call("knowledgeRead",[{ids:[kb.id],key:"a/云端.txt"}]),/已变化/);
  // 索引设置移走文件夹后如实标出；排除目录里的文件夹不能加入。
  await rpc.call("start",[{...s.policy,roots:["b/"],exclude:["c/"]},false]); await done();
  assert.deepEqual((await rpc.call("knowledge")).bases[0].uncovered,["a/"]);
  await assert.rejects(rpc.call("knowledgeSave",[{...base,name:"c",folders:["c/"]}]),/排除目录/);
  assert.equal((await info("c/")).scope,"excluded"); await assert.rejects(rpc.call("indexInclude",["c/"]),/排除目录/);
  await assert.rejects(rpc.call("indexInclude",["a/云端.txt"]),/普通文件夹/);
  await rpc.call("indexInclude",["a/"]); s=await done(); assert.deepEqual(s.policy.roots,["a/","b/"],"加入后先分析");
  await rpc.call("start",[{...s.policy,roots:["b/"]},false]); await done();
  online=false; await assert.rejects(search([other.id]),/联网/);
  await rpc.call("knowledgeDelete",[kb.id]);
  assert.deepEqual((await rpc.call("knowledge")).bases.map(b=>b.name),["b"]);
});

test("交给模型的文字遮蔽密码与密钥，全角冒号同样有效", ()=>{
  for (const text of ["门禁密码：839201","密码: 839201","口令是 839201","password = 839201","API_KEY：839201","Bearer 839201"]) assert(!mask(text).includes("839201"),text);
  assert.equal(mask("门禁密码：839201，押金两个月"),"门禁[已遮蔽]，押金两个月");
  assert.equal(mask("请妥善保管密码。违约金两个月"),"请妥善保管密码。违约金两个月");
  const pem="MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
  for (const text of [`-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----`,`开头\n-----BEGIN RSA PRIVATE KEY-----\n${pem}`,`${pem}\n-----END PRIVATE KEY-----`,`${pem}\n${pem}\n${pem}\n${pem}`,
    `{"password": "${pem}"}`,`**密码**：${pem}`,`"client_secret":"${pem}"`]) assert(!mask(text).includes(pem.slice(0,30)),text);
  assert(!mask("用 "+"sk-"+"a1".repeat(16)+" 调用").includes("a1a1"));
  // 说明文字照常提供，否则助手答不出规则类问题。
  for (const text of ["密码是必填项","密码为空时返回 400","密码是8-20位字符","token: string","密码：见附件","password: required","获取客户端私钥的接口是 GET /client/key","secret = getSecret()"]) assert.equal(mask(text),text);
});

// 用固定的「含义」代替模型：同一主题的文字落在同一个方向。
const topics=[["违约","退租","赔"],["年假","休假"],["天气"]];
const embed=text=>{ const v=new Float32Array(512); topics.forEach((words,i)=>{ if(words.some(w=>text.includes(w))) v[i]=1; }); if(!v.some(Boolean)) v[500]=1; const n=Math.hypot(...v); return v.map(x=>x/n); };

test("合并排序：两边都靠前的排第一，每个文件有上限", ()=>{
  const x=(file,index)=>({file,index});
  const out=fuse([[x("a",0),x("b",0),x("a",1)],[x("b",0),x("c",0),x("a",2),x("a",3)]],v=>v.file,2);
  assert.deepEqual([out[0].file,out[0].index],["b",0]);
  assert.equal(out.filter(v=>v.file==="a").length,2); assert(out.some(v=>v.file==="c"));
});

test("按意思查找：只算知识库里的文件，没有模型时照常按关键词，内容变化后重算", async t=>{
  const file=path.join(tmp(t),"meaning.db"), key=randomBytes(32);
  const contents=new Map([["a/合同.txt","违约金为两个月租金"],["a/制度.txt","年假按工龄计算"],["b/外面.txt","违约责任另行约定"]]);
  const files=[...contents.keys()].map(k=>item(k));
  let ready=false, texts=[];
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key,file}});
  const rpc=new Channel(w,(op,args)=>{
    const [arg]=args;
    if (op==="manifest") return arg.since!==undefined ? {files:arg.since<1e10?files.filter(f=>f.changed&&f.key.startsWith(arg.root)):[],next:null,now:1000}
      : {files:files.filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)&&Buffer.compare(Buffer.from(f.key),Buffer.from(arg.cursor))>0)
        .sort((x,y)=>Buffer.compare(Buffer.from(x.key),Buffer.from(y.key))),cursor:null};
    if (op==="pressure") return "";
    if (op==="online") return true;
    if (op==="engines") return {};
    if (op==="ready") return arg==="meaning" && ready;
    if (op==="probe") return arg.map(()=>true);
    if (op==="input") return Buffer.from(contents.get(arg.key));
    if (op==="process") { assert.equal(arg,"meaning"); texts.push(args[1]); return embed(args[1]); }
    throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const done=async()=>{ for(let i=0;i<300;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
  await rpc.call("start",[policy({roots:["a/","b/"],exclude:[],kinds:["text"],cap:512,threads:2}),false]); await done();
  const kb=await rpc.call("knowledgeSave",[{...base,folders:["a/"]}]); await done();
  const find=async (question,terms=[question])=>(await rpc.call("knowledgeSearch",[{ids:[kb.id],terms,question}])).items;
  assert.equal((await find("不住了要赔多少")).length,0); assert.equal(texts.length,0,"没有模型时不调用");
  ready=true; await rpc.call("refresh"); assert.match((await done()).message,/^(已更新|扫描完成|)/);
  assert.deepEqual(texts.sort(),["年假按工龄计算","违约金为两个月租金"],"知识库以外的文件不计算");
  const [hit,...rest]=await find("不住了要赔多少");
  assert.equal(hit.key,"a/合同.txt"); assert.equal(hit.near,true); assert.equal(rest.length,0,"含义不相近的不返回"); assert.equal(hit.index,undefined);
  assert.equal((await find("租金要赔多少",["租金"]))[0].near,undefined,"关键词也命中时不标意思相近");
  assert.equal((await find("天气如何")).length,0);
  texts=[]; await rpc.call("refresh"); await done(); assert.equal(texts.length,0,"算过的不重复计算");
  // 文件更新：旧向量作废，按新内容计算。
  contents.set("a/合同.txt","天气很好"); Object.assign(files[0],{etag:"v2",changed:true});
  await rpc.call("refresh"); await done();
  assert.deepEqual(texts,["天气很好"]); assert.equal((await find("不住了要赔多少")).length,0); assert.equal((await find("天气如何"))[0].key,"a/合同.txt");
  // 不再属于任何知识库的内容，向量随下次更新清掉。
  await rpc.call("knowledgeDelete",[kb.id]);
  const other=await rpc.call("knowledgeSave",[{...base,name:"b",folders:["b/"]}]); await done();
  assert.equal(texts.at(-1),"违约责任另行约定");
  assert.equal((await rpc.call("knowledgeSearch",[{ids:[other.id],terms:["休假"],question:"休假"}])).items.length,0);
});

test("云端文件提前读取，画面与文字识别共用一次下载；全量核对途中新建的知识库先分析并计算含义", async t=>{
  const file=path.join(tmp(t),"ahead.db"), key=randomBytes(32), sizes=250;
  const files=[...Array.from({length:sizes},(_,i)=>item("z/"+String(i).padStart(3,"0")+".txt")),...["一","二","三","四"].map(n=>item("z/资料/"+n+".txt")),item("z/资料/图.png","image")]
    .sort((x,y)=>Buffer.compare(Buffer.from(x.key),Buffer.from(y.key)));
  let hold, stopAt="z/100.txt", active=0, most=0; const order=[], loads=[], open=new Set(), outside=[]; let before;
  const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key,file}});
  const rpc=new Channel(w,async (op,args)=>{
    const [arg]=args;
    if (op==="manifest") { if (arg.since!==undefined) return {files:[],next:null,now:1000};
      const list=files.filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)&&Buffer.compare(Buffer.from(f.key),Buffer.from(arg.cursor))>0);
      return {files:list.slice(0,200),cursor:list.length>200?list[199].key:null}; }
    if (op==="pressure") return ""; if (op==="online") return true; if (op==="engines") return {ocr:"x"}; if (op==="ready") return true;
    if (op==="probe") return arg.map(f=>!f.key.startsWith("z/资料/"));
    if (op==="release") { arg.forEach(h=>open.delete(h)); return; }
    if (op==="input") {
      if (!arg.key.startsWith("z/资料/")) { if (arg.key===stopAt) { stopAt=""; await new Promise(r=>{hold=r;}); } outside.push(arg.key); return Buffer.from("外面 "+arg.key); }
      if (!args[3]) return null;
      loads.push(arg.key); active++; most=Math.max(most,active); await wait(30); active--;
      if (arg.kind==="image") { open.add(arg.key); return {handle:arg.key,size:8,head:new Uint8Array(8)}; }
      return Buffer.from("押金条款 "+arg.key);
    }
    if (op==="process") { if (arg==="meaning") { before??=outside.length; order.push(args[1]); } if (arg==="ocr") return {items:[],engine:"x"}; const v=new Float32Array(512); v[0]=1; return v; }
    if (op!=="log") throw Error(op);
  });
  t.after(async()=>{rpc.close();await w.terminate()});
  const until=async f=>{ for(let i=0;i<1000;i++){ const s=await rpc.call("status"); if(await f(s))return s; await wait(5);} throw Error("超时"); };
  await rpc.call("start",[policy({roots:["z/"],exclude:[],kinds:["text","image"],ocr:true,cap:512,threads:2}),false]);
  await until(()=>hold);
  await rpc.call("knowledgeSave",[{...base,folders:["z/资料/"],origin:"fetch"}]); hold();
  const s=await until(s=>!s.busy);
  assert.equal(s.counts.ready,sizes+5); assert.equal(order.length,4); assert(before<sizes-100,"其他目录还没核对完就已经可以按意思查找："+before); assert.equal(s.message,"扫描完成");
  assert.deepEqual([...loads].sort(),[...new Set(loads)].sort(),"每个云端文件只下载一次"); assert.equal(loads.length,5);
  assert(most>1 && most<=3,"同时读取 "+most); assert.equal(open.size,0,"用完的原件都已释放");
});

test("内容相近的文件：只在所选知识库里按含义比较，差得多的不列；首页带最近更新的文件", async t=>{
  const db=new Catalog(path.join(tmp(t),"related.db"),randomBytes(32)); t.after(()=>db.close());
  const p=policy({roots:["docs/"],exclude:[],kinds:["text"],cap:512,threads:2}), list=[{...base,id:"a"},{...base,id:"b",name:"全部",folders:["docs/"]}];
  const text=(key,content,modified)=>db.record(p,{...item(key),modified},"s",{text:{state:"ready",parts:splitText(content)}});
  text("docs/合同/租房.txt","退租要付违约金",10); text("docs/合同/购房.txt","违约责任",30); text("docs/合同/假期.txt","年假安排",20); text("docs/草稿.txt","赔偿违约金",40);
  const entry=db.lookup("docs/合同/租房.txt"), find=async only=>(await db.related(p,only,entry,()=>false))?.map(x=>x.file.key);
  assert.equal(await find(list),undefined,"还没有计算含义");
  for (const {cid,file} of db.meaningQueue(p,list)) db.saveMeaning(cid,db.meaningTexts(p,file).map(embed));
  assert.deepEqual(await find([list[0]]),["docs/合同/购房.txt"]); assert.deepEqual((await find([list[1]])).sort(),["docs/合同/购房.txt","docs/草稿.txt"].sort());
  assert.equal((await db.related(p,[list[0]],entry,()=>false))[0].text,"违约责任");
  const recent=()=>db.baseSamples(p,list).a.map(f=>f.modified);
  assert.deepEqual(recent(),[30,20,10]); text("docs/合同/新.txt","新",50); assert.deepEqual(recent(),[50,30,20,10]);
  db.forget(["docs/合同/购房.txt"]); assert.deepEqual(await find([list[0]]),[]);
});
