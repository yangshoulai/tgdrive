/** 智能索引与知识库共用的文件行部件：封面、关键词高亮、右键菜单。 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { parentPath, type FileKind } from "../files";
import { coverFields, needsCover, useThumbnailBackfill, type BackfillFile } from "../user/thumbnail-backfill";
import { TypeIcon, rowCover } from "./file-icon";
import type { Entry } from "./files";
import { localAvailable, localMenuItems, runLocalAction, storageCovers } from "./local";
import { menuGroups, supportsIndexCover, supportsLocalCover, type LocalState } from "./native";
import type { TaskAction } from "./task-table";
import { downloadEntries, openWithApp, transfersAvailable } from "./transfers";

type Covered = {key:string;etag:string;kind:string;ref?:string;revision?:string};
export type IndexCovers = ReturnType<typeof indexCovers>;
export const entryOf = (item:{key:string;etag?:string;size:number}):Entry => ({ kind:"file", key:item.key, file:item as unknown as api.FileItem });

const iconKinds: Record<string,FileKind> = {
  image:"image", text:"text", pdf:"pdf", document:"document", spreadsheet:"spreadsheet",
  presentation:"presentation", epub:"document", snapshot:"archive", archive:"archive", audio:"audio", video:"video",
};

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
  const local = supportsLocalCover && ["image","video","audio","pdf","epub"].includes(kind)
    ? api.thumbnailUrl(path,etag,etag+".thumb")+"&local_cover=1" : undefined;
  const cover = offline ? (saved ? saved+"&local_cover=1" : local) : info ? saved : local;
  useEffect(()=>{
    setPreview(undefined);
    if (!supportsIndexCover || !snapshot || !hit.ref || saved || (!offline && !info) || !["image","pdf","video"].includes(kind)) return;
    let url:string | undefined;
    const cancel = covers.preview(snapshot,{...hit,ref:hit.ref},blob=>{
      url = URL.createObjectURL(blob);
      setPreview(url);
    });
    return ()=>{ cancel(); if (url) URL.revokeObjectURL(url); };
  },[covers,snapshot,hit,offline,info,saved,kind]);
  const temporary = !saved && preview;
  return <TypeIcon kind={iconKinds[kind] ?? "other"} size={size} reuse={!large && !temporary} cover={temporary || cover}/>;
}

/** 文字里实际出现的查询词。整句没有逐字出现时，取其中出现过的最长几段（至少两个字）。 */
export function matched(text:string, query:string) {
  const plain = text.toLowerCase(), found = new Set<string>();
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (plain.includes(word)) { found.add(word); continue; }
    for (let at = 0; at+2 <= word.length;) {
      let size = 0;
      while (at+Math.max(2,size+1) <= word.length && plain.includes(word.slice(at,at+Math.max(2,size+1)))) size = Math.max(2,size+1);
      if (size) found.add(word.slice(at,at+size));
      at += size || 1;
    }
  }
  return [...found].sort((a,b)=>b.length-a.length);
}
/** 单行摘要：命中的词靠后时省去前面的文字，截断后仍看得到。 */
export function lead(text:string, query:string, before=6) {
  const plain = text.toLowerCase(), at = Math.min(...matched(text,query).map(word=>plain.indexOf(word)));
  return Number.isFinite(at) && at>before+2 ? "…"+text.slice(at-before) : text;
}
/** 标出文字里出现的查询词。 */
export function Highlight({text,query}:{text:string;query:string}) {
  const words = matched(text,query);
  if (!words.length) return <>{text}</>;
  const pattern = new RegExp(`(${words.map(word=>word.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("|")})`,"gi");
  return <>{text.split(pattern).map((part,i)=>i%2 ? <mark key={i}>{part}</mark> : part)}</>;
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
