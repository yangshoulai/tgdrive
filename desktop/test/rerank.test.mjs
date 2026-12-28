// 重排（docs/smart-index-design.md §39）：分词、合并规则，以及模型没装、出错、太慢时都按原来的顺序返回。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Catalog, policy, splitText } from "../dist/indexing/catalog.js";
import { refine, saveBase } from "../dist/indexing/knowledge.js";
import { Unigram } from "../dist/indexing/unigram.js";

const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rerank-test-"));
after(()=>{ try { fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}); } catch { /* 系统会清理临时目录 */ } });
const vocab=[["<s>",0],["<pad>",0],["</s>",0],["<unk>",0],["▁",-2],["租",-6],["金",-6],["租金",-5],["▁租金",-4],["押",-6],["▁a",-3],["ab",-4],["b",-5],["～",-5],["~",-5]];
const tokens=new Unigram(JSON.stringify({model:{type:"Unigram",unk_id:3,vocab}}));

test("分词取总分最高的切法，不认识的字合并成一个未知标记，控制符号的写法不当控制符号", ()=>{
  assert.deepEqual(tokens.pieces("租金"),[8]); assert.deepEqual(tokens.pieces("押租金"),[4,9,7]);
  assert.deepEqual(tokens.pieces("ab 租金\n\t押"),[4,11,8,4,9]);
  assert.deepEqual(tokens.pieces("甲乙丙租金"),[4,3,7]); assert.deepEqual(tokens.pieces("　\u200b "),[]);
  assert.deepEqual(tokens.pieces("～"),[4,13],"全角波浪号保持原样"); assert(!tokens.pieces("<s></s>").some(id=>id<3));
  assert.throws(()=>new Unigram('{"model":{"type":"WordPiece"}}'),/格式不正确/);
});
test("问题与片段成对输入，超长时只截片段", ()=>{
  assert.deepEqual(tokens.pair("租金","押",99),[0,8,2,2,4,9,2]);
  const long=tokens.pair("租金","租金 ".repeat(500),64); assert.equal(long.length,64); assert.deepEqual([long[1],long.at(-1)],[8,2]);
});
test("合并：明显无关的去掉，词几乎都对上的保留，没进结果的候选分数够高才补进来", ()=>{
  const item=(name,cover=0)=>({name,cover}), names=list=>list.map(x=>x.name);
  assert.deepEqual(names(refine([{item:item("a"),score:0.1},{item:item("b"),score:0.9},{item:item("c"),score:0.001},{item:item("d",0.8),score:0.001}],[{item:item("e"),score:0.95},{item:item("f"),score:0.05}])),["b","e","a","d"]);
  assert.deepEqual(names(refine([{item:item("只有文件名")},{item:item("x"),score:0}],[])),["只有文件名"]);
});
test("知识库检索：按重排调整顺序；判断不了时与没装模型一样；只把靠前的候选交给模型", async t=>{
  const db=new Catalog(path.join(dir,"r.db"),randomBytes(32)), p=policy({roots:["docs/"],exclude:[],kinds:["text"],cap:512,threads:2}); t.after(()=>db.close());
  const {list}=saveBase([],{name:"合同",folders:["docs/"],exclude:[],access:"always",origin:"local"});
  for (let i=0;i<30;i++) db.record(p,{key:`docs/合同${i}.txt`,kind:"text",etag:"e"+i,size:9,source:"s"+i,media:{},assets:[]},"s",{text:{state:"ready",parts:splitText(`第 ${i} 份合同的押金为${i}个月租金。`)}});
  const find=judge=>db.passages(p,list,["押金","租金"],()=>false,undefined,false,judge), keys=rows=>rows.map(x=>x.file.key), plain=keys(await find());
  assert(plain.length>12); let asked;
  const best=plain[5], sorted=keys(await find(async texts=>{ asked=texts; return texts.map(t=>best.includes(t.split("\n")[0]+".txt") ? 0.99 : 0.02); }));
  assert.equal(sorted[0],best); assert.equal(asked.length,12); assert.match(asked[0],/^合同\d+\n第/); assert.deepEqual([...sorted].sort(),[...plain].sort(),"有把握的词命中一条不丢");
  assert.deepEqual(keys(await find(async()=>undefined)),plain); assert.deepEqual(keys(await find(async()=>[0.5])),plain,"分数个数不对时不采用");
});
