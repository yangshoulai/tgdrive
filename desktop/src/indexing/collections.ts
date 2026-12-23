import { randomUUID } from "node:crypto";
import { normalPath } from "../assistant-access.js";
import type { Hit, Policy, Query } from "./catalog.js";

export type SavedSearch = {id:string; name:string; query:Query & {semantic:boolean}};
const clean = (s:unknown,n:number) => {
  if (typeof s!=="string" || s.length>n || /[\u0000-\u001f]/.test(s)) throw Error("名称或条件无效");
  return s.trim().normalize("NFC");
};
export function labels(value:unknown):string[] {
  if (!Array.isArray(value) || value.length>16) throw Error("每个文件最多 16 个标签");
  return [...new Set(value.map(v=>clean(v,32)).filter(Boolean))];
}

export function saveSearch(list:SavedSearch[], value:SavedSearch,p:Policy) {
  const name=clean(value.name,48), q=value.query;
  if (!name || !q || !normalPath(q.root) || q.root && !p.roots.includes(q.root) ||
      q.kind && !p.kinds.some(k=>k===q.kind) ||
      q.filter && !["ready","partial","model","waiting","unsupported","large","failed"].includes(q.filter)) throw Error("请选择有效的检索条件");
  if (list.length>=64 || list.some(s=>s.name===name)) throw Error("智能文件夹已满或名称重复");
  return [...list,{id:randomUUID(),name,query:{q:clean(q.q,256),root:q.root,kind:q.kind,filter:q.filter,
    semantic:q.semantic===true,tag:clean(q.tag??"",32)}}];
}

export function dot(a:Float32Array,b:Float32Array) {
  let score=0;
  for(let i=0;i<a.length;i++) score+=a[i]*b[i];
  return score;
}

// 用多个分段符号签名找候选，再核验向量与组代表的距离。避免在万张图库中做全量两两比较。
export class PictureGroups {
  private buckets=new Map<number,number[]>();
  private identical=new Map<string,number>();
  private groups:{id:string;vec:Float32Array;hits:Hit[]}[]=[];
  size=0;
  add(hit:Hit,id:string,vec:Float32Array) {
    this.size++;
    const keys:number[]=[];
    const candidates=new Set<number>();
    for(let band=0;band<8;band++){
      let key=band;
      for(let j=0;j<12;j++) key=key*2+Number(vec[band*12+j]>0);
      keys.push(key);
      for(const index of this.buckets.get(key)??[]) candidates.add(index);
    }
    let match=this.identical.get(id), best=0.94;
    if(match===undefined) {
      for(const index of candidates) {
        const score=dot(vec,this.groups[index].vec);
        if(score>=best){match=index;best=score;}
      }
    }
    if(match===undefined){
      match=this.groups.length;
      this.groups.push({id,vec,hits:[]});
      for(const key of keys){
        const bucket=this.buckets.get(key)??[];
        if(bucket.length<12) bucket.push(match);
        this.buckets.set(key,bucket);
      }
    }
    this.identical.set(id,match);
    const group=this.groups[match];
    group.hits.push({...hit,text:group.id===id?"同源图片":"画面相似"});
  }
  results() {
    return this.groups.filter(g=>g.hits.length>1).sort((a,b)=>b.hits.length-a.hits.length)
      .flatMap((g,i)=>g.hits.map((h,n)=>({...h,group:i+1,text:n?h.text:"分组参考图"})));
  }
}
