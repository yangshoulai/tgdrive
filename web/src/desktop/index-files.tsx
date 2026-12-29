/** 智能索引与知识库共用的文件行部件：封面、关键词高亮、右键菜单。 */
import { useEffect, useState, type ReactNode } from "react";
import * as api from "../api";
import { getFileKind, parentPath, type FileKind } from "../files";
import { coverFields, needsCover, useThumbnailBackfill, type BackfillFile } from "../user/thumbnail-backfill";
import { TypeIcon, rowCover } from "./file-icon";
import type { Entry } from "./file-entries";
import { localAvailable, localMenuItems, runLocalAction, storageCovers } from "./local";
import { menuGroups, type LocalState } from "./native";
import type { TaskAction } from "./task-table";
import { downloadEntries, openWithApp, transfersAvailable } from "./transfers";

type Covered = {key:string;etag:string;kind:string;ref?:string;revision?:string};
export type IndexCovers = ReturnType<typeof indexCovers>;
export const entryOf = (item:{key:string;etag?:string;size:number}):Entry => ({ kind:"file", key:item.key, file:item as unknown as api.FileItem });

const iconKinds: Record<string,FileKind> = {
  image:"image", text:"text", pdf:"pdf", document:"document", spreadsheet:"spreadsheet",
  presentation:"presentation", epub:"document", snapshot:"archive", archive:"archive", audio:"audio", video:"video",
};

/** 索引只分到「文字」，代码与配置再按扩展名区分，与文件列表用同一种图标。 */
export const indexKind = (kind:string,path:string):FileKind => kind==="text" && getFileKind(null,path)==="code" ? "code" : iconKinds[kind] ?? "other";

// 虚拟行卸载后移除排队任务。原件只在本机提取器中处理，一次只让一项占用解码资源。
export function indexCovers(invoke?:(op:string,value?:unknown)=>Promise<unknown>) {
  const covers = storageCovers();
  const pending = new Set<() => Promise<void>>();
  const previews = new Map<string,Blob>();
  // 屏幕附近缺封面的文件，由 useIndexBackfill 生成。
  const missing = new Map<BackfillFile,(variants:string[])=>void>();
  let changed = ()=>undefined as void;
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      for (const job of pending) {
        pending.delete(job);
        await job();
      }
    } finally { running = false; }
  }
  return {
    ...covers,
    close() { covers.close(); pending.clear(); previews.clear(); missing.clear(); },
    missing,
    onMissing(notify:()=>void) { changed = notify; return ()=>{ changed = ()=>undefined; }; },
    want(file:BackfillFile, saved:(variants:string[])=>void) {
      missing.set(file,saved); changed();
      return ()=>{ missing.delete(file); };
    },
    preview(snapshot:string, hit:Covered & {ref:string}, show:(blob:Blob)=>void) {
      const key = hit.key + "\n" + (hit.revision ?? hit.etag);
      let active = true;
      const job = async ()=>{
        let blob = previews.get(key);
        if (!blob) {
          const bytes = await invoke!("localCover",{snapshot,ref:hit.ref}).catch(()=>null);
          if (!active || !(bytes instanceof Uint8Array) || !bytes.length) return;
          blob = new Blob([Uint8Array.from(bytes)],{type:bytes[0]===0xff?"image/jpeg":"image/webp"});
          if (previews.size >= 256) previews.delete(previews.keys().next().value!);
          previews.set(key,blob);
        }
        if (active) show(blob);
      };
      const timer = window.setTimeout(()=>{ pending.add(job); void drain(); },80);
      return ()=>{ active = false; window.clearTimeout(timer); pending.delete(job); };
    },
  };
}

/** 接口、S3、机器人和离线下载存进来的文件没有封面：浏览到时生成并保存，与文件页共用同一套流程和限制。 */
export function useIndexBackfill(covers:IndexCovers, online:boolean) {
  const [files,setFiles] = useState<BackfillFile[]>([]);
  useEffect(()=>{
    let timer:number | undefined;
    const update = ()=>{ timer ??= window.setTimeout(()=>{ timer = undefined; setFiles([...covers.missing.keys()]); },150); };
    const off = covers.onMissing(update);
    update();
    return ()=>{ off(); window.clearTimeout(timer); };
  },[covers]);
  useThumbnailBackfill(files,online,(file,variants)=>covers.missing.get(file)?.(variants),covers);
}

/** 一个文件的封面：先用已保存的，没有时从本机副本取一张小图。snapshot 与 ref 只有检索页有，知识库不传。 */
export function IndexIcon({hit,snapshot,covers,offline,size="medium"}:{hit:Covered;snapshot?:string;covers:IndexCovers;offline:boolean;size?:"row"|"medium"|"large"}) {
  const large = size==="large";
  const {key:path,etag,kind} = hit;
  const [info,setInfo] = useState(()=>covers.lookup(path,etag));
  const [preview,setPreview] = useState<string>();
  useEffect(()=>{
    if (offline || covers.lookup(path,etag)) return;
    return covers.watch({path,etag,update:setInfo});
  },[covers,path,etag,offline]);
  useEffect(()=>{
    if (offline) return;
    const update = (event:Event)=>{
      const file = (event as CustomEvent<api.FileItem>).detail;
      if (file?.key===path && file.etag===etag) setInfo({file,until:Date.now()+60_000});
    };
    window.addEventListener(api.FILE_UPDATED_EVENT,update);
    return ()=>window.removeEventListener(api.FILE_UPDATED_EVENT,update);
  },[path,etag,offline]);
  const saved = info && ((large && api.fileThumbnail(info.file,"grid")) || rowCover(info.file));
  useEffect(()=>{
    if (offline || saved || !info?.file.size) return;
    const file = {...info.file,size:info.file.size,content_type:info.file.content_type ?? null};
    if (needsCover(file)) return covers.want(file,variants=>setInfo({file:{...file,...coverFields(variants)},until:Date.now()+60_000}));
  },[covers,info,saved,offline]);
  const local = ["image","video","audio","pdf","epub"].includes(kind)
    ? api.thumbnailUrl(path,etag,etag+".thumb")+"&local_cover=1" : undefined;
  const cover = offline ? (saved ? saved+"&local_cover=1" : local) : info ? saved : local;
  useEffect(()=>{
    setPreview(undefined);
    if (!snapshot || !hit.ref || saved || (!offline && !info) || !["image","pdf","video"].includes(kind)) return;
    let url:string | undefined;
    const cancel = covers.preview(snapshot,{...hit,ref:hit.ref},blob=>{
      url = URL.createObjectURL(blob);
      setPreview(url);
    });
    return ()=>{ cancel(); if (url) URL.revokeObjectURL(url); };
  },[covers,snapshot,hit,offline,info,saved,kind]);
  const temporary = !saved && preview;
  return <TypeIcon kind={indexKind(kind,path)} size={size} reuse={!large && !temporary} cover={temporary || cover}/>;
}

/** 按索引的 NFKC 和大小写规则匹配，显示时保留原有字形及换行。 */
function folded(text:string) {
  const positions:number[]=[];
  let plain="",at=0;
  for (const ch of text) {
    const value=ch.normalize("NFKC").toLowerCase();
    for (let i=0;i<value.length;i++) positions.push(at);
    plain+=value; at+=ch.length;
  }
  positions.push(at);
  return {plain,positions};
}
export function ranges(text:string,query:string) {
  if(!query.trim() || !text) return [];
  const {plain,positions}=folded(text), found:{start:number;end:number}[]=[];
  const compact=plain.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu,"");
  const kept:number[]=[];
  if (compact!==plain) {
    for(let i=0,j=0;i<plain.length;i++) if (plain[i]===compact[j]) {kept.push(i); j++;}
    kept.push(plain.length);
  }
  for(const m of query.normalize("NFKC").toLowerCase().matchAll(/(-?)(?:"([^"]+)"|“([^”]+)”|(\S+))/gu)) {
    if(m[1]) continue;
    const word=m[2] ?? m[3] ?? m[4];
    if (kept.length && compact.includes(word)) {
      for(let i=compact.indexOf(word);i>=0;i=compact.indexOf(word,i+word.length))
        found.push({start:positions[kept[i]],end:positions[kept[i+word.length]]});
      continue;
    }
    const chars=Array.from(word);
    const words=plain.includes(word)?[word]:chars.slice(1).map((ch,i)=>chars[i]+ch);
    for(const w of new Set(words)) {
      for(let i=plain.indexOf(w);i>=0;i=plain.indexOf(w,i+w.length)){
        let end=i+w.length;
        while (end<plain.length && positions[end]===positions[end-1]) end++;
        found.push({start:positions[i],end:positions[end]});
      }
    }
  }
  const out:{start:number;end:number}[]=[];
  for (const range of found.sort((a,b)=>a.start-b.start)) {
    const last=out.at(-1);
    if (last && range.start<=last.end) last.end=Math.max(last.end,range.end);
    else out.push(range);
  }
  return out;
}
export function matched(text:string,query:string) {
  return ranges(text,query).map(({start,end})=>text.slice(start,end).toLowerCase());
}
export function lead(text:string,query:string,before=16) {
  const at=ranges(text,query)[0]?.start ?? 0;
  if (text.length<=before*2+4 || at<=before+2) return text;
  let from=at-before;
  const boundary=text.slice(from,at).search(/[。！？；\n]/u);
  if (boundary>=0) from+=boundary+1;
  if (/[\uDC00-\uDFFF]/u.test(text[from])) from--;
  while (from>0 && /[0-9一二三四五六七八九十百千万两.]/u.test(text[from-1])) from--;
  return (from?"…":"")+text.slice(from);
}
export function Highlight({text,query}:{text:string;query:string}) {
  const out:ReactNode[]=[];
  let last=0;
  for (const {start,end} of ranges(text,query)) {
    out.push(text.slice(last,start),<mark key={start}>{text.slice(start,end)}</mark>);
    last=end;
  }
  return <>{out}{text.slice(last)}</>;
}

export type FileActions = {
  online:boolean; local:Record<string,LocalState>;
  onOpen:()=>void; onFolder:(path:string)=>void;
  /** 查看匹配依据或详情，只有检索页有。 */
  detail?:{label:string;run:()=>void};
  onAsk?:(entries:Entry[])=>void; onSimilar?:(key:string)=>void; /** 知识库里内容相近的文件，按含义比较。 */ onRelated?:()=>void; onRedo?:()=>void;
};
/** 右键菜单，顺序与文件页一致：打开 → 下载与本机 → 查找与分析。没有版本号的旧数据不提供本机操作。 */
export function fileActions(item:{key:string;etag?:string;size:number;kind?:string}, {online,local,onOpen,onFolder,detail,onAsk,onSimilar,onRelated,onRedo}:FileActions) {
  const entry = entryOf(item), folder = parentPath(item.key);
  return menuGroups<TaskAction>(
    [{id:"open",label:"打开",enabled:online,run:onOpen},
      transfersAvailable && !!item.etag && {id:"open-app",label:"用本机应用打开",run:()=>void openWithApp(entry.kind==="file" ? entry.file : entry as never)},
      {id:"show-folder",label:"打开所在文件夹",run:()=>onFolder(folder)}],
    item.etag ? [{id:"download",label:"下载",enabled:online,run:()=>void downloadEntries([entry])},
      transfersAvailable && {id:"download-to",label:"下载到",enabled:online,run:()=>void downloadEntries([entry],true)},
      ...(localAvailable ? localMenuItems([entry],local).map(action=>({...action,run:()=>void runLocalAction(action.id,[entry])})) : [])] : [],
    [detail && {id:"info",label:detail.label,run:detail.run},
      onSimilar && item.kind==="image" && {id:"similar",label:"找相似图片",enabled:online,run:()=>onSimilar(item.key)},
      onRelated && {id:"related",label:"找内容相近的文件",enabled:online,run:onRelated},
      onRedo && {id:"redo",label:"重新分析",enabled:online,run:onRedo},
      onAsk && {id:"ask",label:"问助手",enabled:online,run:()=>onAsk([entry])}],
  );
}
