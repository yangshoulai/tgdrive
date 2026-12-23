/** 索引状态的名称与说明，以及文件信息弹框里的「智能索引」一行。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { Icon, toast } from "../ui";
import { appSettings, supportsQuickSearch } from "./native";

export const states:Record<string,string> = {ready:"已完成",partial:"部分完成",waiting:"等待本机内容",model:"待安装模型",failed:"分析失败",large:"文件过大",
  // 旧外壳不区分格式不支持与文件过大。
  unsupported:supportsQuickSearch ? "无法读取" : "不支持或过大"};
export const explain = (reason:unknown)=>api.errorMessage(reason,"本机智能索引暂不可用").replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/,"");
export const IndexStateText = ({state}:{state:string})=><span className="ix-index-state" data-state={state} title={stateHints[state]}>{states[state]}</span>;

export const stateHints:Record<string,string> = {
  partial:"已分析的部分可以搜索", waiting:"文件保存到本机后继续分析", model:"在设置里安装需要的本机模型后继续分析",
  failed:"可在列表上方重试失败项", large:"存在本机的 PDF、Office、电子书和压缩包最大 200 MB，图片 32 MB，文本 8 MB。仍可按文件名搜索",
  unsupported:"格式不支持、已加密、已损坏，或没有可读取的文字。仍可按文件名搜索",
};

export type IndexInvoke = (op:string,value?:unknown)=>Promise<unknown>;
type Info = {scope:"in"|"out"|"partly"|"excluded"; busy?:boolean; paused?:boolean; /** 全部目录至少核对过一次。 */ checked?:boolean;
  etag?:string; state?:string; steps?:{analyzer:string;state:string}[]; counts?:Record<string,number>};
const analyzers:Record<string,string> = {text:"正文",ocr:"图片文字",clip:"画面",frames:"视频画面",speech:"语音",assets:"歌词与字幕",tracks:"内置字幕"};

/** 没做完的各项及原因；只有一项时状态本身已经说明。 */
function unfinished(steps:Info["steps"] = []) {
  return steps.length>1 ? steps.filter(x=>x.state!=="ready").map(x=>`${analyzers[x.analyzer] ?? x.analyzer}：${states[x.state] ?? x.state}`).join("，") : "";
}
function describe(info:Info, file?:{etag:string}) {
  if (info.scope==="excluded") return {text:"在智能索引的排除目录里，不会分析。"};
  if (info.scope==="out") return {text:file ? "所在文件夹不在分析范围内，搜不到里面的内容。" : "不在分析范围内，搜不到里面的内容。"};
  if (file) {
    if (info.state && info.etag===file.etag) {
      // 行尾换成操作按钮的状态，名称写在说明里。
      const name = ["failed","unsupported","model"].includes(info.state) ? states[info.state]+"。" : "";
      return {state:info.state,text:name+(info.state==="failed" ? "稍后会自动重试" : unfinished(info.steps) || (stateHints[info.state] ?? "内容可以搜索"))};
    }
    if (info.state) return {text:info.paused ? "内容有变化，继续分析后更新。" : "内容有变化，等待更新。"};
    return {text:info.busy ? "正在核对，稍后显示结果。" : info.paused || !info.checked ? "还没有分析，继续分析后处理。" : "没有收录：格式不支持，或在设置里关闭了这类文件的分析。"};
  }
  const counts = info.counts ?? {}, total = Object.values(counts).reduce((a,n)=>a+n,0), done = (counts.ready ?? 0)+(counts.partial ?? 0);
  const rest = Object.keys(states).filter(key=>key!=="ready" && key!=="partial" && counts[key]).map(key=>`${counts[key].toLocaleString()} 个${states[key]}`);
  return {text:[!total ? info.busy ? "正在核对文件" : "没有可以分析的文件" : done===total ? `${total.toLocaleString()} 个文件都可以搜索` : `${done.toLocaleString()} / ${total.toLocaleString()} 个文件可以搜索`,
    ...rest, info.scope==="partly" ? "只有部分子文件夹在分析范围内" : ""].filter(Boolean).join("，")+"。",counts:total ? counts : undefined};
}

/** folder 为 true 时 path 以斜杠结尾，空字符串表示全部文件。 */
export function IndexCard({path,file,invoke}:{path:string;file?:{etag:string};invoke:IndexInvoke}) {
  const [info,setInfo] = useState<Info>(), [working,setWorking] = useState(false), [failure,setFailure] = useState("");
  const load = useCallback(async ()=>{ const value = await invoke("indexInfo",path) as Info; setFailure(""); return value; },[invoke,path]);
  const busy = !!info?.busy;
  useEffect(()=>{
    let alive = true;
    const read = ()=>void load().then(value=>{ if (alive) setInfo(value); },reason=>{ if (alive) setFailure(explain(reason)); });
    read();
    // 分析过程中跟着更新，空闲时放慢。
    const timer = window.setInterval(()=>{ if (!document.hidden) read(); },busy ? 2000 : 10_000);
    return ()=>{ alive = false; window.clearInterval(timer); };
  },[load,busy]);
  const act = async (op:string, done:(value:unknown)=>void)=>{
    setWorking(true);
    try { done(await invoke(op,path)); setInfo(await load()); } catch (reason) { toast.error(explain(reason)); } finally { setWorking(false); }
  };
  if (!info && !failure) return <div className="dk-ins-row"><Icon name="searchLocal" size={16}/><div><strong>智能索引</strong><p>正在读取…</p></div></div>;
  const {text,state,counts} = info ? describe(info,file) : {text:failure,state:undefined,counts:undefined};
  return <div className="dk-ins-row">
    <Icon name="searchLocal" size={16}/>
    <div><strong>智能索引</strong><p>{text}</p>
      {counts && Object.keys(counts).some(key=>key!=="ready") && <div className="ix-meter" aria-hidden="true">{Object.keys(states).filter(key=>counts[key]).map(key=><span key={key} data-state={key} style={{flexGrow:counts[key]}}/>)}</div>}</div>
    <div className="dk-ins-row-end">
      {state && ["failed","unsupported"].includes(state) ? <button type="button" className="dk-button is-sm" title={states[state]} disabled={working} onClick={()=>void act("redo",value=>{
          const {again,paused} = value as {again:number;paused?:boolean};
          if (again) toast.success(paused ? "已加入队列，继续分析后处理" : "正在重新分析"); else toast.info("这个文件没有需要重做的分析");
        })}>重新分析</button>
        : state==="model" ? <button type="button" className="dk-button is-sm" onClick={()=>void appSettings?.open("index")}>安装模型</button>
        : state ? <IndexStateText state={state}/>
        : !file && (info?.scope==="out" || info?.scope==="partly") ? <button type="button" className="dk-button is-sm" disabled={working} onClick={()=>void act("indexInclude",()=>toast.success("已加入分析范围"))}>加入分析范围</button>
        : info?.scope==="excluded" ? <button type="button" className="dk-button is-sm" onClick={()=>void appSettings?.open("index")}>索引设置</button> : null}
    </div>
  </div>;
}
