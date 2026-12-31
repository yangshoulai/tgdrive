import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { Channel } from "../dist/engine/channel.js";
import { Catalog, policy, splitText } from "../dist/indexing/catalog.js";
import { blend, blocks, chunks, expand, fuse, inside, mask, overview, rank, read, saveBase, withColumns, withHeaders, withSections } from "../dist/indexing/knowledge.js";
registerHooks({ resolve: (name, context, next) => name === "electron" ? { url: "data:text/javascript," + ["powerMonitor", "BrowserWindow", "app", "ipcMain", "session", "net", "protocol", "screen", "nativeTheme", "dialog", "shell", "utilityProcess", "powerSaveBlocker"].map(item => `export const ${item}={};`).join(""), shortCircuit: true } : next(name, context) });
const { IndexController } = await import("../dist/indexing/controller.js");

describe("知识库", () => {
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
    assert.throws(()=>read(list,{second:30}),/没有这个位置/,"没有时间的文件按时间定位时报错，不落到最后一段");
    assert(chunks(list).every(c=>c.text.length<=540));
  });

  test("表格：表头之后的片段和续读都带上工作表名与列名，只命中表头的片段不算；认不出表头时不补", ()=>{
    const sheet=(rows,page=1,title="员工")=>splitText(["工作表："+title,...rows].join("\n"),undefined,page);
    const people=["1\t2026 年员工名单","2\t制表人\t张三","3\t姓名\t部门\t年假天数\t入职日期",...Array.from({length:60},(_,i)=>`${i+4}\t员工${i}\t技术部\t${5+i%10}\t2020-01-05`)];
    const list=withHeaders(blocks([...sheet(people),...sheet(Array.from({length:40},(_,i)=>`${i+1}\t${i}\t${i*3}\t2024-01-01`),2,"数据")])), parts=chunks(list);
    const own=parts.filter(c=>c.page===1);
    assert(own.length>2); assert(own.every(c=>c.text.startsWith("工作表：员工\n") && c.text.includes("年假天数") && c.text.length<=720));
    assert.equal(own[0].lead,undefined,"第一段本来就有表头"); assert.equal(own[1].text.slice(0,own[1].lead),"工作表：员工\n"+people[2]+"\n");
    assert(chunks(withHeaders(blocks(sheet(people.map(l=>l.replace(/^\d+\t/,"")))))).every(c=>!c.lead),"升级前读出的文字列是错位的，不补列名");
    assert(parts.filter(c=>c.page===2).every(c=>!c.lead),"全是数字的行不当作表头"); assert(parts.every(c=>!("head" in c)));
    const find=(...texts)=>rank(list,texts.map(text=>({text,weight:1,idf:1})),9);
    assert.deepEqual(find("年假天数").map(x=>x.index),[0],"只有补上的表头命中时不重复列出");
    assert.match(find("员工50","年假天数")[0].text,/员工50\t技术部/);
    const later=read(list,{offset:40},300);
    assert.match(later.segments[0].text,/^工作表：员工\n3\t姓名/); assert.equal(read(list,{offset:0},300).segments[0].text.split("年假天数").length,2);
    assert.match(withHeaders(blocks(sheet(["1\t"+Array.from({length:90},(_,i)=>"列名"+i).join("\t"),"2\t1\t2"]))).at(-1).head,/\t列名\d+$/,"列很多时按整列截断");
  });

  test("升级后只重读表格：读完之前照常能查，含义重新计算", async t=>{
    const file=path.join(tmp(t),"sheets.db"), key=randomBytes(32), p=policy({roots:["docs/"],exclude:[],kinds:["text","spreadsheet"],cap:512,threads:2});
    let db=new Catalog(file,key);
    const xls=item("docs/合同/表.xlsx","spreadsheet"), txt=item("docs/合同/a.txt"), {list}=saveBase([],base);
    for (const f of [xls,txt]) db.record(p,f,"s",{text:{state:"ready",parts:splitText("年假天数 45292",undefined,1)}});
    for (const {cid} of db.meaningQueue(p,list)) db.saveMeaning(cid,[new Float32Array(512).fill(0.04)]);
    assert.equal(db.meaningQueue(p,list).length,0); db.set("versions","x"); db.set("sheets",0); db.close();
    db=new Catalog(file,key); t.after(()=>db.close());
    assert.deepEqual([db.plan(p,xls,false),db.plan(p,txt,false)],[["text"],[]]); assert.equal(db.get("versions"),"");
    assert.equal((await db.passages(p,list,["年假天数"],()=>false)).length,2);
    assert.deepEqual(db.meaningQueue(p,list).map(x=>x.file.key),[xls.key]);
    db.record(p,xls,"s",{text:{state:"ready",parts:splitText("年假天数 2024-01-01",undefined,1)}});
    assert.deepEqual(db.plan(p,xls,false),[]);
  });

  test("章节：片段带上所在章节与正文表格的表头，标题处另起一段；代码块与目录不算标题", ()=>{
    const long=n=>Array.from({length:6},(_,i)=>`这一段说明第 ${n} 款产品的第 ${i} 项使用要求，摆放、通风、接地和冷却都要按照说明进行，不要自行拆机。`);
    const doc=blocks(splitText(["# 甲产品","## 使用",...long(1),"## 保修","保修十八个月。","# 乙产品","## 保修",...long(2),"保修三十个月。","型号\t价格\t库存",...Array.from({length:40},(_,i)=>`B-${i}\t${i*7} 元\t${i}`)].join("\n")));
    const list=withSections(doc,true,true), parts=chunks(list);
    assert(list.every(b=>!b.text.startsWith("#")),"解析时写的 # 只用来分段"); assert(parts.every(c=>!("head" in c) && !("level" in c)));
    const at=parts.find(c=>c.text.includes("保修三十个月")); assert.match(at.text,/乙产品/); assert.doesNotMatch(at.text,/甲产品/);
    const tail=parts.at(-1); assert.equal(tail.text.slice(0,tail.lead),"【乙产品 › 保修】\n型号\t价格\t库存\n");
    assert.equal(list.find(b=>b.text==="保修十八个月。").head,"【甲产品 › 保修】");
    assert.match(read(list,{offset:4},300).segments[0].text,/^【甲产品 › 使用】\n/,"从中间续读也带章节");
    // Markdown 保留原文的 #，代码块里的注释不是标题。
    const md=withSections(blocks(splitText("# 部署\n```\n# 先停服务\nstop\n```\n之后启动")),true,false);
    assert.equal(md[0].text,"# 部署"); assert.deepEqual(md.slice(1).map(b=>b.head),Array(5).fill("【部署】"));
    // 没有样式的纯文字按「第几章」认；连着的几行是目录；# 开头的行不当标题。
    const txt=withSections(blocks(splitText("第一章 收费\n第二章 车辆\n第三章 装修\n第一章 收费\n# 注释\n物业费每季度交一次")),false,false);
    assert.deepEqual(txt.map(b=>b.level ?? 0),[0,0,0,0,0,0],"目录后紧跟的第一章也并在目录里");
    assert.equal(withSections(blocks(splitText("说明\n第一章 收费\n# 注释\n物业费每季度交一次")),false,false).at(-1).head,"【第一章 收费】");
    assert.equal(withColumns(blocks(splitText("姓名,部门,工位\n张三,技术部,A1\n李四,市场部,B2"))).at(-1).head,"姓名,部门,工位");
    assert.equal(withColumns(blocks(splitText("1,2,3\n4,5,6"))).at(-1).head,undefined);
  });

  test("升级后只重读有结构的文档，表格与文本不动；搜索结果不显示标题记号", async t=>{
    const file=path.join(tmp(t),"layout.db"), key=randomBytes(32), p=policy({roots:["docs/"],exclude:[],kinds:["text","document","pdf"],cap:512,threads:2});
    let db=new Catalog(file,key);
    const list=[item("docs/a.docx","document"),item("docs/b.pdf","pdf"),item("docs/c.txt")];
    for (const f of list) db.record(p,f,"s",{text:{state:"ready",parts:splitText("旧的文字",undefined,f.kind==="pdf"?1:undefined)}});
    db.set("versions","x"); db.set("layout",0); db.close();
    db=new Catalog(file,key); t.after(()=>db.close());
    assert.deepEqual(list.map(f=>db.plan(p,f,false)),[["text"],["text"],[]]);
    db.record(p,list[0],"s",{text:{state:"ready",parts:splitText("## 第二条 付款期限\n三十日内付清")}});
    assert.deepEqual(db.plan(p,list[0],false),[]);
    const hits=JSON.stringify(await db.search(p,{q:"付款期限"},null,()=>false)); assert.match(hits,/第二条 付款期限/); assert.doesNotMatch(hits,/## /);
  });

  test("长篇概览：目录可直接续读，抽样覆盖开头到结局，长度随上限收紧，目录页不当作章节", ()=>{
    const body=(n,extra="")=>Array.from({length:60},(_,i)=>`第${n}部分的第${i}行正文，说明这里发生的事情。`).join("\n")+extra;
    const chapters=Array.from({length:100},(_,i)=>`第${i+1}回 标题${i+1}\n`+body(i+1,i===99?"\n主角在这里死去。":""));
    const epub=blocks([...splitText(chapters.map(c=>c.split("\n")[0]).join("\n"),undefined,1),...chapters.flatMap((c,i)=>splitText(c,undefined,i+2))].map(x=>({...x,page:undefined,chapter:x.page})));
    const size=o=>o.segments.reduce((n,s)=>n+s.text.length,0);
    const whole=overview(epub);
    assert.equal(whole.sections,101); assert.equal(whole.contents.length,101); assert.equal(whole.next,null);
    assert(size(whole)<=10_000 && size(whole)>4000);
    assert.match(whole.segments.at(-1).text,/主角在这里死去。$/,"结尾必定在内"); assert.equal(whole.segments.at(-1).chapter,101);
    for (const at of [1,50,100]) assert.equal(read(epub,{offset:whole.contents[at].offset}).segments[0].text.split("\n")[0],`第${at}回 标题${at}`);
    const small=overview(epub,2500);
    assert(size(small)+small.contents.reduce((n,c)=>n+c.title.length,0)<=2500); assert(small.contents.length<101); assert.equal(small.contents.at(-1).chapter,101);
    assert.match(small.segments.at(-1).text,/死去。$/);
    // 没有章节信息的文本按标题分段；连排的目录行不算。没有标题的按篇幅平分。
    const text=blocks(splitText(chapters.map(c=>c.split("\n")[0]).join("\n")+"\n作者的话\n"+chapters.join("\n")));
    const plain=overview(text);
    assert.equal(plain.sections,101,"目录一段，加上一百回"); assert.match(plain.contents[1].title,/^第1回/);
    const flat=overview(blocks(splitText(Array.from({length:3000},(_,i)=>"没有标题的一行正文"+i).join("\n"))));
    assert.equal(flat.contents.length,0); assert.match(flat.segments[0].text,/正文0/); assert.match(flat.segments.at(-1).text,/正文2999$/);
    const short=overview(blocks(splitText("第一行\n第二行"))); assert.equal(short.whole,true); assert.equal(short.segments[0].text,"第一行\n第二行");
    assert(!JSON.stringify(overview(blocks(splitText("密码：Abc12345\n"+body(1).repeat(20))))).includes("Abc12345"));
  });

  test("只查一个文件：不限三段，书里到处出现的人名不压过具体的事", async t=>{
    const p=policy({roots:["docs/"],exclude:[],kinds:["text"],cap:512,threads:2});
    const db=new Catalog(path.join(tmp(t),"one.db"),randomBytes(32)); t.after(()=>db.close());
    const filler=i=>`张三走在路上，张三又说了一些闲话，张三继续赶路。${"路上的风景平平常常。".repeat(45)}${i}`;
    const lines=Array.from({length:80},(_,i)=>i%10===5?`张三第${i}次病重，请医生来看。${"房里很安静。".repeat(70)}`:filler(i));
    db.record(p,item("docs/书.txt"),"s",{text:{state:"ready",parts:splitText(lines.join("\n"))}});
    db.record(p,item("docs/别的.txt"),"s",{text:{state:"ready",parts:splitText("张三病重")}});
    const {base:kb}=saveBase([],{...base,folders:["docs/"]});
    assert((await db.passages(p,[kb],["张三","病重"],()=>false)).filter(x=>x.file.key==="docs/书.txt").length<=3);
    const found=await db.passagesIn(p,item("docs/书.txt"),["张三","病重"],()=>false,undefined,15);
    assert(found.every(x=>x.file.key==="docs/书.txt")); assert.equal(found.length,15);
    assert.equal(found.slice(0,8).filter(x=>x.text.includes("病重")).length,8);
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
    const files=[item("a/云端.txt"),item("a/本机.txt"),{...item("a/大.pdf","pdf"),size:70*1024**2},{...item("a/片.mp4","video"),size:9},item("b/云端.txt"),item("c/云端.txt")];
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
    const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
    const {steps,...estimate}=await rpc.call("knowledgeEstimate",[{folders:["a/"],exclude:[]}]);
    assert.equal(steps.length,7);
    assert.deepEqual(estimate,{total:4,ready:0,local:1,fetch:1,bytes:8,over:1,other:1});
    const info=key=>rpc.call("indexInfo",[key]);
    assert.deepEqual(await info("a/本机.txt"),{scope:"out"},"还没有设置分析范围");
    const kb=await rpc.call("knowledgeSave",[{...base,folders:["a/"],origin:"fetch"}]);
    let s=await done();
    const one=await info("a/本机.txt");
    assert.deepEqual([one.scope,one.state,one.etag,one.steps],["in","ready","v1-a/本机.txt",[{analyzer:"text",state:"ready"}]]);
    assert.equal(one.readable,true);
    assert.deepEqual(one.libraries,[kb.name]);
    assert.deepEqual((await rpc.call("status",[true])).dependencies,[{name:kb.name,folders:["a/"],exclude:[],origin:"fetch"}]);
    assert.equal(s.dependencies,undefined,"普通进度查询不传知识库定义");
    assert.match(await info({key:"a/本机.txt",etag:one.etag}),/版本一致/);
    assert.match(await info({key:"a/本机.txt",etag:"旧版本"}),/已更新/);
    await assert.rejects(info({key:"b/云端.txt",etag:"v"}),/不在分析范围/);
    await assert.rejects(info({key:".tgdrive/private/x",etag:"v"}),/路径无效/);
    const retry = {key:"a/本机.txt",etag:one.etag,base:kb.id};
    assert.deepEqual(await rpc.call("redo",[[retry,{...retry,etag:"旧版本"},{...retry,base:"已移除"}]]),{again:0});
    await assert.rejects(rpc.call("redo",[Array(101).fill(retry)]),/100/);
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
    assert.deepEqual(doc.libraries,[kb.name]);
    assert.match(doc.segments[0].text,/云端内容/); assert.equal(doc.next,null);
    await assert.rejects(rpc.call("knowledgeRead",[{ids:[kb.id],key:"b/云端.txt"}]),/不在所选/);
    assert.equal((await rpc.call("knowledgeRead",[{ids:[kb.id],key:"a/云端.txt",overview:true}])).whole,true);
    assert.deepEqual((await rpc.call("knowledgeSearch",[{ids:[kb.id],terms:["押金"],key:"a/本机.txt"},"assistant"])).items.map(x=>x.key),["a/本机.txt"]);
    await assert.rejects(rpc.call("knowledgeSearch",[{ids:[kb.id],terms:["押金"],key:"b/云端.txt"},"assistant"]),/不在所选/);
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
    assert.equal(mask("门禁密码：839201，押金两个月"),"门禁密码：[已遮蔽]，押金两个月");
    // 保留参数名；占位符不是密钥，数字开头的仍按口令遮蔽。
    assert.equal(mask('{"loginToken": "a8Kd92mQ"}'),'{"loginToken": "[已遮蔽]"}');
    for (const text of ['"loginToken": "<LOGIN_TOKEN>"',"Authorization: Bearer <LOGIN_TOKEN>","password: <你的 密码>",'"privateKey": "<PRIVATE_KEY>"',"Bearer ${jwt}","token={{user.token}}"]) assert.equal(mask(text),text);
    for (const text of ["密码：<839201>","password: <a>839201","token=${839201}"]) assert(!mask(text).includes("839201"),text);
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

  test("合并关键词与含义：词对得上时关键词在前、只补非常接近的；只沾到零星几个字时以含义为准", ()=>{
    const hit=(file,score,cover=0,extra={})=>({file,index:0,score,cover,...extra}), names=(a,b)=>blend(a,b,x=>x.file).map(x=>x.file);
    const near=[hit("甲",0.62),hit("乙",0.6),hit("丙",0.56)];
    assert.deepEqual(names([hit("答案",10,0.9),hit("次要",3,0.3)],near),["答案","甲","乙","次要"],"相似度差得多的丙不列");
    assert.deepEqual(names([hit("零星",1,0.06),hit("更少",0.9,0.02)],near),["甲","乙","零星","丙"],"几乎没对上的词不列");
    assert.deepEqual(names([hit("答案",10,0.9),hit("乙",9.5,0.9)],near)[0],"乙","两边都有的更靠前");
    assert.deepEqual(names([],near),["甲","乙","丙"]); assert.deepEqual(names([hit("答案",1,1)],[]),["答案"]); assert.deepEqual(names([],[]),[]);
    assert.equal(blend([0,1,2,3].map(i=>({...hit("长文",9-i,1),index:i})),[],x=>x.file).length,3,"每份最多三段");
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
    const done=async()=>{ for(let i=0;i<3000;i++){ const s=await rpc.call("status"); if(!s.busy)return s; await wait(10);} throw Error("超时"); };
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
    let hold, stopAt="z/100.txt", active=0, most=0; let started=0, sensed; const order=[], loads=[], open=new Set(), outside=[]; let before;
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
      if (op==="process") { if (arg==="meaning") { before??=outside.length; order.push(args[1]); sensed??=rpc.call("status"); } if (arg==="ocr") return {items:[],engine:"x"}; const v=new Float32Array(512); v[0]=1; return v; }
      if (op==="updated") { started++; return; } if (op!=="log") throw Error(op);
    });
    t.after(async()=>{rpc.close();await w.terminate()});
    const until=async f=>{ for(let i=0;i<1000;i++){ const s=await rpc.call("status"); if(await f(s))return s; await wait(5);} throw Error("超时"); };
    await rpc.call("start",[policy({roots:["z/"],exclude:[],kinds:["text","image"],ocr:true,cap:512,threads:2}),false]);
    const early=await until(()=>hold);
    assert.equal(started,1,"开始时就通知界面，不等这一轮结束"); assert.equal(early.built,false); assert.equal(early.work,undefined,"第一次核对还不知道总量");
    await rpc.call("knowledgeSave",[{...base,folders:["z/资料/"],origin:"fetch"}]); hold();
    const s=await until(s=>!s.busy);
    assert.equal(s.counts.ready,sizes+5); assert.equal(order.length,4); assert(before<sizes-100,"其他目录还没核对完就已经可以按意思查找："+before); assert.equal(s.message,"扫描完成");
    assert.deepEqual([...loads].sort(),[...new Set(loads)].sort(),"每个云端文件只下载一次"); assert.equal(loads.length,5);
    assert(most>1 && most<=3,"同时读取 "+most); assert.equal(open.size,0,"用完的原件都已释放");
    const during=await sensed; assert.equal(during.mode,"meaning"); assert.equal(during.work.total,5); assert(during.work.done<5);
    assert.equal(s.built,true); assert.equal(s.work,undefined);
    // 再次完整核对时以上一次的数量为总量。
    void rpc.call("resume"); const again=await until(x=>x.busy && x.mode==="full"); assert.equal(again.work.total,sizes+5); await until(x=>!x.busy);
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

  test("目录核对中途断线，重开后接回队列，未读完目标目录前保留旧标签",async t=>{
    const pathName=path.join(tmp(t),"interrupt.db"),key=randomBytes(32);
    const old=item("资料/旧/合同.txt"), moved={...old,key:"资料/新/合同.txt"};
    let files=[old], interrupt=false,reads=0;
    const open=()=>{
      const worker=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{file:pathName,key}});
      const rpc=new Channel(worker,(op,[q])=>{
        if(op==="manifest"){
          if(q.since!==undefined)return {files:[],next:null,now:1000};
          if(interrupt && q.cursor)throw Error("模拟中断");
          const rows=files.filter(f=>q.paths ? q.paths.includes(f.key) : f.key.startsWith(q.root) && f.key>q.cursor);
          return {files:rows,cursor:interrupt && rows.length && !q.paths ? rows.at(-1).key : null};
        }
        if(op==="probe")return q.map(()=>true);
        if(op==="pressure")return "";
        if(op==="online")return true;
        if(op==="ready")return false;
        if(op==="engines")return {};
        if(op==="input"){reads++;return Buffer.from("约定");}
      });
      const idle=async()=>{for(let i=0;i<3000;i++){const s=await rpc.call("status");if(!s.busy)return s;await wait(10);}throw Error("超时");};
      return {call:(op,...args)=>rpc.call(op,args),idle,close:async()=>{rpc.close();await worker.terminate();}};
    };
    let client=open();
    t.after(()=>client.close());
    const kb=await client.call("knowledgeSave",{...base,folders:["资料/"]});await client.idle();
    const hit=(await client.call("search",{q:"约定",limit:20})).hits[0];
    await client.call("tag",hit,["已签"]);
    files=[moved];interrupt=true;
    await client.call("changed",{paths:["资料/旧/","资料/新/"]});
    assert.match((await client.idle()).message,/中断/);
    assert.equal((await client.call("indexInfo",old.key)).state,"ready");
    await client.close();interrupt=false;client=open();
    assert.equal((await client.call("metrics")).queue.paths,2);
    await client.call("refresh");await client.idle();
    assert.equal((await client.call("metrics")).queue.paths,0);
    assert.equal((await client.call("indexInfo",old.key)).state,undefined);
    assert.equal((await client.call("knowledge")).bases[0].id,kb.id);
    assert.deepEqual((await client.call("search",{q:"已签",limit:20})).hits.map(h=>h.key),[moved.key]);
    assert.equal(reads,1,"移动后复用正文");
  });

  test("暂停时保存或扩大知识库不启动分析；完整核对删除、覆盖和保留范围，助手列举按原游标翻页",async t=>{
    const files=Array.from({length:101},(_,i)=>item("a/"+String(i).padStart(3,"0")+".txt"));
    const excluded=item("a/排除/片.mp4","video",1000), extra=item("b/新文件.txt");
    const map=new Map([...files,excluded,extra].map(f=>[f.key,f]));
    let listings=0, downloads=0;
    const worker=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{key:randomBytes(32),file:path.join(tmp(t),"manual.db")}});
    const rpc=new Channel(worker,(op,[arg])=>{
      if(op==="manifest"){
        if(arg.since!==undefined)return {files:[],next:null,now:1000};
        if(!arg.paths)listings++;
        return {files:[...map.values()].filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)),cursor:null};
      }
      if(op==="probe")return arg.map(()=>false);
      if(op==="input"){downloads++;return Buffer.from("样本文字");}
      if(op==="engines")return {};
      if(op==="ready")return false;
      if(op==="pressure")return "";
      if(op==="online")return true;
      if(op!=="log")throw Error(op);
    });
    t.after(async()=>{rpc.close();await worker.terminate()});
    const done=async()=>{for(let i=0;i<3000;i++){const s=await rpc.call("status");if(!s.busy)return s;await wait(10);}throw Error("超时");};
    const scope={...base,folders:["a/"],exclude:["a/排除/"]};
    const estimate=await rpc.call("knowledgeEstimate",[{...scope,includeKeep:true}]);
    assert.deepEqual([estimate.total,estimate.bytes,estimate.keepBytes],[101,808,1808]);
    await assert.rejects(rpc.call("knowledgeSave",[{...scope,origin:"keep"}]),/确认/);
    const kb=await rpc.call("knowledgeSave",[{...scope,origin:"keep",confirmKeepAll:true}]); await done();
    await rpc.call("pause"); const before=[listings,downloads];
    await rpc.call("knowledgeSave",[{...kb,origin:"fetch"}]);
    await rpc.call("knowledgeSave",[{...base,name:"扩展",folders:["b/"],origin:"fetch"}]);
    await rpc.call("refresh"); assert.equal((await rpc.call("knowledge")).paused,true);
    assert.deepEqual([listings,downloads],before);
    await rpc.call("resume"); await done();
    assert.equal((await rpc.call("knowledge")).paused,false);
    map.delete(files[0].key);map.set(files[1].key,{...files[1],etag:"new"});
    const page=await rpc.call("knowledgeFiles",[{ids:[kb.id]},"assistant"]);
    assert.deepEqual([page.items.length,page.next],[98,100]);
    assert.equal((await rpc.call("knowledgeFiles",[{ids:[kb.id],offset:page.next},"assistant"])).items[0].key,files[100].key);
    map.delete(files[2].key);
    await rpc.call("pause");await rpc.call("changed",[{paths:[],all:true}]);
    const prior=listings;
    await rpc.call("resume");await done();
    assert(listings>prior,"即使距离上次核对不足 30 分钟，也处理待完整核对标记");
    const after=await rpc.call("knowledgeFiles",[{ids:[kb.id]}]);
    assert.equal(after.total,99);assert.equal(after.items[0].etag,"new");
    map.delete(files[3].key);await rpc.call("resume");await done();
    assert.equal((await rpc.call("knowledgeFiles",[{ids:[kb.id]}])).total,98,"主动更新发现另一端的删除");
  });

  test("删除知识库不依赖模型，重叠资料最后一个引用移除后才清理；翻页只读取当页文件头",async t=>{
    const db=new Catalog(path.join(tmp(t),"cleanup.db"),randomBytes(32)); t.after(()=>db.close());
    const p=policy({roots:["a/"],exclude:[],kinds:["text"],cap:512,threads:2});
    const a={...base,id:"a",folders:["a/"]},b={...base,id:"b",folders:["a/b/"]};
    const files=Array.from({length:250},(_,i)=>item("a/b/"+String(i).padStart(3,"0")+".txt"));
    db.batch(()=>files.forEach(file=>db.record(p,file,"s",{text:{state:"ready",parts:[{text:"共享资料"}]}})));
    db.setBases([a,b]);db.set("paused",true);
    const v=new Float32Array(512);v[0]=1;
    db.saveMeaning(db.lookup(files[0].key).cid,[v]);
    const n=()=>db.db.prepare("SELECT count(*) n FROM meanings").get().n;
    db.setBases([b]);assert.equal(n(),1);
    const header=db.header.bind(db);let visits=0;
    db.header=row=>{visits++;return header(row);};
    assert.equal(db.baseFiles(p,[b],"",0,100).total,250);
    visits=0;assert.equal(db.baseFiles(p,[b],"",100,100).items[0].file.key,files[100].key);
    assert.equal(visits,100);
    const before=db.revision;
    db.record(p,{...files[0],key:"a/b/zzz.txt"},"s"); db.forget([files[0].key]);
    assert.notEqual(db.revision,before);
    assert.equal(db.baseFiles(p,[b],"",0,100).items[0].file.key,files[1].key);
    db.setBases([]);assert.equal(n(),0);assert.equal(db.stats().counts.ready,250);
  });

  test("变更游标跨页跟随目录和排除项，改名复用结果，删除及时撤下，游标失效完整核对",async t=>{
    const file=path.join(tmp(t),"journal.db"),key=randomBytes(32);
    let files=[item("a/原件.txt")], events=[], reads=0, resets=0, scans=0;
    const marker=i=>i?i+".1111111111111111":"0";
    const w=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{file,key}});
    let expired=false;
    const rpc=new Channel(w,(op,[arg])=>{
      if(op==="manifest") {
        if(arg.journal!==undefined){
          const from=Number(arg.journal.split(".")[0]);
          if(expired){expired=false;return {files:[],changes:[],reset:true,journal:marker(events.length)};}
          const stop=Math.min(from+1,events.length);
          return {files:[],changes:events.slice(from,stop),more:stop<events.length,journal:marker(stop)};
        }
        if(arg.since!==undefined)return {files:[],next:null,now:1000,journal:marker(events.length)};
        if(arg.trashed)return {files:[],cursor:null,trashed:[]};
        if(!arg.paths)scans++;
        return {files:files.filter(f=>arg.paths?arg.paths.includes(f.key):f.key.startsWith(arg.root)),cursor:null};
      }
      if(op==="scopeChanged"){resets++;return;}
      if(op==="input"){reads++;return Buffer.from("本机正文");}
      if(op==="pressure")return ""; if(op==="engines")return {}; if(op==="ready")return false;
      if(op==="online")return true;if(op==="probe")return arg.map(()=>true); if(op!=="log")throw Error(op);
    });
    t.after(async()=>{rpc.close();await w.terminate();});
    const done=async()=>{for(let i=0;i<3000;i++){const s=await rpc.call("status");if(!s.busy)return s;await wait(10);}throw Error("超时");};
    const kb=await rpc.call("knowledgeSave",[{...base,folders:["a/"],exclude:["a/旧/"]}]);await done();
    const first=(await rpc.call("knowledge")).bases[0];
    const hit=(await rpc.call("search",[{q:"本机正文"}])).hits[0];
    await rpc.call("tag",[hit,["保留标签"]]);
    files=[{...files[0],key:"b/原件.txt"}];events.push({key:"a/原件.txt"},{key:"b/原件.txt"},{key:"a/",to:"b/"});
    await rpc.call("watch");let status=await done();
    const after=(await rpc.call("knowledge")).bases[0];
    assert.equal(after.id,kb.id);assert.notEqual(first.revision,after.revision);
    assert.deepEqual([after.folders,after.exclude,status.policy.roots,reads,resets],[["b/"],["b/旧/"],["b/"],1,1]);
    assert.deepEqual((await rpc.call("search",[{q:"保留标签"}])).hits.map(h=>h.key),["b/原件.txt"]);
    const count=scans;
    files=[];events.push({key:"b/原件.txt"});
    await rpc.call("watch");status=await done();assert.deepEqual(status.counts,{});assert.equal(scans,count);
    expired=true;files=[item("b/第二份.txt")];await rpc.call("refresh");status=await done();
    assert.equal(status.counts.ready,1);assert(scans>count);
    // 已有变更尚未同步时，用户刚选择的新同名目录不应套用以前的移动记录。
    events.push({key:"b/",to:"c/",seq:events.length+1});
    const newBase=await rpc.call("knowledgeSave",[{...base,name:"同名新目录",folders:["b/"]}]); await done();
    const updated=(await rpc.call("knowledge")).bases;
    assert.deepEqual(updated.find(b=>b.id===newBase.id).folders,["b/"]);
    assert.deepEqual(updated.find(b=>b.id===kb.id).folders,["c/"]);
  });

  test("按正文和含义分别统计，副本不占粗排名额，逐字查找不把相关短词当成原句",async t=>{
    const db=new Catalog(path.join(tmp(t),"scope.db"),randomBytes(32));t.after(()=>db.close());
    const p=policy({roots:["docs/"],kinds:["text","audio","image"],exclude:[],cap:512,threads:2,ocr:true});
    const kb={...base,id:"a",folders:["docs/"]},a=item("docs/协议.txt"),v=new Float32Array(512);v[0]=1;
    db.record(p,a,"s",{text:{state:"ready",parts:splitText("合同\n支付违约金")}});
    db.record(p,item("docs/只有名称.mp3","audio"),"s");
    db.record(p,item("docs/图片.png","image"),"s",{clip:{state:"model"},ocr:{state:"ready",parts:[{text:"合同",rect:{x:0,y:0,w:1,h:1}}]}});
    db.saveMeaning(db.lookup(a.key).cid,[v]);
    assert.deepEqual(db.baseCoverage(p,[kb]).a,{readable:1,partial:1,nameOnly:1,semantic:1});
    assert.equal((await db.passages(p,[kb],["违约金"],()=>false))[0].line,2);
    assert.equal((await db.passages(p,[kb],["有没有违约金"],()=>false,undefined,true)).length,0);
    db.batch(()=>{for(let i=0;i<130;i++)db.record(p,{...a,key:"docs/合同副本"+i+".txt",modified:i+1},"s")});
    db.record(p,item("docs/补充.txt"),"s",{text:{state:"ready",parts:[{text:"合同"}]}});
    const rows=await db.passages(p,[kb],["合同"],()=>false);
    assert.ok(rows.some(r=>r.file.key==="docs/补充.txt")); assert.equal(rows.filter(r=>r.file.source===a.source).length,1);
  });

  test("Office 上下文与多文件选段只读取当前所选库，版本或原文变化时拒绝",async t=>{
    const file=path.join(tmp(t),"focus.db"),key=randomBytes(32);
    const files=[item("docs/a.docx","document"),item("docs/b.xlsx","spreadsheet")];
    const worker=new Worker(new URL("../dist/indexing/worker.js",import.meta.url),{workerData:{file,key}});
    const rpc=new Channel(worker,(op,[arg])=>{
      if(op==="manifest")return arg.since!==undefined?{files:[],next:null,now:1000}:{files:files.filter(f=>!arg.paths||arg.paths.includes(f.key)),cursor:null};
      if(op==="input")return {handle:arg.key,head:Buffer.from([80,75,3,4]),size:8};
      if(op==="process")return {pages:arg==="document"?["协议\n违约金三万"]:["目录","工作表：支出\n违约金四万"],partial:false};
      if(op==="engines")return {};if(op==="pressure")return "";if(op==="ready")return false;if(op==="online")return true;
      if(op==="probe")return arg.map(()=>true);
    });
    t.after(async()=>{rpc.close();await worker.terminate()});
    const kb=await rpc.call("knowledgeSave",[{...base,folders:["docs/"]}]);
    for(let i=0;i<3000 && (await rpc.call("status")).busy;i++)await wait(10);
    const ids=[kb.id],terms=["违约金"];
    const result=await rpc.call("knowledgeSearch",[{ids,terms},"ui"]);
    assert.equal(result.items.length,2);
    const focus=result.items.map(x=>({...x,index:x.segment}));
    const read=()=>rpc.call("knowledgeSearch",[{ids,terms,focus},"assistant"]);
    assert.equal((await read()).items.filter(x=>x.selected).length,2);
    const x=files[1],ctx=await rpc.call("indexContext",[{ids,key:x.key,etag:x.etag,page:2}]);
    assert.equal(ctx.items[ctx.at-ctx.start].page,2);
    const word=await rpc.call("indexContext",[{ids,key:files[0].key,etag:files[0].etag,index:0,line:2}]);
    assert.equal(word.items[word.at-word.start].line,2);
    await assert.rejects(rpc.call("indexContext",[{ids:["none"],key:x.key,etag:x.etag}]),/知识库/);
    const old=focus[0].text;focus[0].text="替换内容";await assert.rejects(read(),/变化/);focus[0].text=old;
    files[0].etag="changed";await assert.rejects(read(),/变化/);
  });

  test("语义候选不会被同一文档的重复段落占满，含义模型失效时仍有关键词结果",async t=>{
    const db=new Catalog(path.join(tmp(t),"near-duplicates.db"),randomBytes(32));t.after(()=>db.close());
    const p=policy({roots:["docs/"],kinds:["text"],exclude:[],cap:512,threads:2});
    const kb={...base,id:"a",folders:["docs/"]},first=item("docs/大文件.txt"),second=item("docs/短文件.txt");
    const exact=new Float32Array(512);exact[0]=1;
    const close=new Float32Array(512);close[0]=.96;close[1]=.28;
    db.record(p,first,"s",{text:{state:"ready",parts:splitText(("甲".repeat(480)+"\n").repeat(60))}});
    db.record(p,second,"s",{text:{state:"ready",parts:[{text:"第二份资料"}]}});
    db.saveMeaning(db.lookup(first.key).cid,Array(60).fill(exact));
    db.saveMeaning(db.lookup(second.key).cid,[close]);
    const rows=await db.passages(p,[kb],["同义词"],()=>false,exact);
    assert.equal(rows.filter(x=>x.file.key===first.key).length,3);
    assert.ok(rows.some(x=>x.file.key===second.key && x.near));
    assert.equal((await db.passages(p,[kb],["第二份"],()=>false))[0].file.key,second.key);
  });
});

describe("其他 AI 应用查询知识库", () => {
  // 其他 AI 应用查询知识库时的授权（desktop/src/indexing/controller.ts 的 external）：撤销对正在询问和正在进行的查询同样有效。
  function setup(access) {
    const asked = [], controller = Object.create(IndexController.prototype);
    const state = { answer: null, read: null };
    const rpc = { call: async name => {
      if (name === "knowledge") return { bases: [{ id: "b1", name: "手册", access, folders: [], exclude: [] }] };
      if (state.read) await state.read;
      return { bases: [], items: [{ key: "手册.txt", etag: "e1", kind: "text", state: "ready", text: "年假五天", bases: ["b1"] }] };
    } };
    Object.assign(controller, {
      epoch: 0, accessRevision: 0, externalRevision: 0, externalAbort: new AbortController(), abort: new AbortController(), approved: new Set(), declined: new Map(),
      asking: Promise.resolve(), assert() {}, queried() {}, manifest: async () => ({ files: [{ key: "手册.txt", etag: "e1" }] }),
      // 与确认窗口相同：信号取消时按「没有允许」关闭。
      opt: { online: () => true, confirm: (question, signal) => new Promise(resolve => { asked.push(question); state.answer = resolve; signal.addEventListener("abort", () => resolve(false)); }) },
    });
    return { controller, asked, state, search: () => controller.external(rpc, { name: "knowledge_search", terms: ["年假"], external: "Claude" }) };
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));

  test("询问时关闭读取：询问撤下，之后点允许也不留下授权，重新打开后可以再问", async () => {
    const { controller, asked, state, search } = setup("ask"), pending = search();
    pending.catch(() => undefined);
    await settle();
    assert.equal(asked.length, 1);
    controller.revokeExternal();
    state.answer(true);
    await assert.rejects(pending, /授权已撤销/);
    assert.deepEqual([controller.approved.size, controller.declined.size], [0, 0]);
    const again = search(); await settle();
    assert.equal(asked.length, 2, "没有被当成用户拒绝");
    state.answer(true);
    assert.equal((await again).passages[0].text, "年假五天");
    assert.equal(controller.approved.size, 1);
  });

  test("查询途中关闭读取：不返回原文；助手自己的查询不受影响", async () => {
    const { controller, state, search } = setup("allow");
    let release;
    state.read = new Promise(resolve => { release = resolve; });
    const pending = search(); pending.catch(() => undefined);
    await settle();
    const revision = controller.revision("对话 1");
    controller.revokeExternal();
    release();
    await assert.rejects(pending, /授权已撤销/);
    assert.equal(controller.revision("对话 1"), revision);
  });
});
