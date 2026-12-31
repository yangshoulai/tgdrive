import { useEffect, useRef, useState, type RefObject } from "react";
import { baseName } from "../files";
import { Button, Modal, Notice } from "../ui";
import { usePreview } from "../user/preview-host";
import { openSource, placeLabel, type Place } from "../user/source-link";
import { Highlight } from "./index-files";
import { explain, type IndexInvoke } from "./index-info";
import { onIndexReset } from "./native";

export type ContextTarget = Place & { key:string; etag:string; ids?:string[]; match?:string; query?:string };
type Context = {at:number;start:number;total:number;partial:boolean;items:(Place & {text:string})[];
  /** 很长的文档分成几部分保存，start 和 at 是跨部分的序号，不能当作第几个片段显示。 */ volume?:number;volumes?:number};

/** 读取匹配处前后的段落；换目标或翻段时保留上一次的内容，不闪空白。 */
export function useIndexContext(target:ContextTarget | undefined, invoke:IndexInvoke, offset?:number) {
  const [state,setState]=useState<{target?:ContextTarget;data?:Context;error:string;busy:boolean}>({error:"",busy:false});
  useEffect(()=>{
    if (!target) { setState({error:"",busy:false}); return; }
    let live=true;
    setState(old=>({...old,error:"",busy:true}));
    void invoke("indexContext",{...target,index:target.segment ?? target.index,offset}).then(value=>{
      if (live) setState({target,data:value as Context,error:"",busy:false});
    },reason=>{ if (live) setState({target,error:explain(reason),busy:false}); });
    return ()=>{live=false;};
  },[target,invoke,offset]);
  return state;
}

export function ContextBlocks({target,data,anchor,moved}:{target:ContextTarget;data:Context;anchor:RefObject<HTMLDivElement>;moved?:boolean}) {
  return <>{data.items.map((item,i)=>{
    const chosen=i+data.start===data.at;
    return <div key={i+data.start} className="ix-context-block" data-current={chosen || undefined} ref={chosen || (!i && moved)?anchor:undefined}>
      <small>{placeLabel(target.key,item) || (data.volumes ? "片段" : "片段 "+(i+data.start+1))}{chosen && " · 当前匹配"}</small>
      <p><Highlight text={item.text} query={target.query ?? ""}/></p>
    </div>;
  })}</>;
}

/** 预览程序不支持直接跳转的文件，用已核验的提取文本展示原文附近的段落。 */
export function IndexContext({target,invoke,close,quote}:{quote?:{selected:boolean;toggle:()=>void};target:ContextTarget;invoke:IndexInvoke;close:()=>void}) {
  const preview=usePreview(), [failure,setFailure]=useState("");
  const [offset,setOffset]=useState<number>(), active=useRef<HTMLDivElement>(null);
  const {data,error:unread,busy}=useIndexContext(target,invoke,offset), error=failure || unread;
  const {key,etag}=target;
  useEffect(()=>onIndexReset?.(close),[close]);
  useEffect(()=>{active.current?.scrollIntoView({block:"center"});},[data]);
  const original=async()=>{
    try { await openSource(preview,{path:key,etag},true); close(); }
    catch(reason) { setFailure(explain(reason)); }
  };
  return <Modal title="原文上下文" className="ix-context" onClose={close} footer={<>
    {data && <><Button size="sm" disabled={busy || !data.start} onClick={()=>setOffset(Math.max(0,data.start-6))}>上文</Button>
      <Button size="sm" disabled={busy || data.start+data.items.length>=data.total} onClick={()=>setOffset(data.start+data.items.length)}>下文</Button></>}
    {data && !error && quote && <Button disabled={busy} aria-pressed={quote.selected} onClick={quote.toggle}>{quote.selected?"取消选取匹配段":"选取原匹配段"}</Button>}
    <Button onClick={close}>关闭</Button><Button variant="primary" onClick={()=>void original()}>打开原件</Button>
  </>}>
    <strong title={key}>{baseName(key)}</strong>
    <p className="kb-muted">从本机索引提取的文字{data?.partial && " · 仅部分内容可读"}{data && (data.volumes ? ` · 第 ${data.volume} / ${data.volumes} 部分` : ` · 显示 ${data.start+1}–${data.start+data.items.length} / ${data.total} 个片段`)}</p>
    {error && <Notice tone="warning">{error}</Notice>}
    {busy && <p role="status">正在核对文件版本…</p>}
    {data && <ContextBlocks target={target} data={data} anchor={active} moved={offset!==undefined}/>}
  </Modal>;
}
