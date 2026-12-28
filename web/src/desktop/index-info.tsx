/** 索引状态的名称与说明，以及文件信息弹框里的「智能索引」一行。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { Icon, toast } from "../ui";
import { appSettings, indexesSynced, useOnline } from "./native";

export const states:Record<string,string> = {ready:"已完成",partial:"部分完成",waiting:"等待本机内容",model:"待安装模型",failed:"分析失败",large:"文件过大",
  unsupported:"无法读取"};
export const explain = (reason:unknown)=>api.errorMessage(reason,"本机智能索引暂不可用").replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/,"");
export const IndexStateText = ({state}:{state:string})=><span className="ix-index-state" data-state={state} title={stateHints[state]}>{states[state]}</span>;

export const stateHints:Record<string,string> = {
  partial:"已分析的部分可以搜索", waiting:indexesSynced ? "文件保存到本机或同步到这台电脑后继续分析" : "文件保存到本机后继续分析", model:"在设置里安装需要的本机模型后继续分析",
  failed:"请查看分析诊断，确认原因后重试", large:"这一版桌面端对文件大小有限制，更新桌面版后会重新分析。仍可按文件名搜索",
  unsupported:"格式不支持、已加密、已损坏，或没有可读取的文字。仍可按文件名搜索",
};

export type IndexInvoke = (op:string,value?:unknown)=>Promise<unknown>;
export type Info = {scope:"in"|"out"|"partly"|"excluded"; busy?:boolean; paused?:boolean; /** 全部目录至少核对过一次。 */ checked?:boolean;
  canCheck?:boolean; kind?:string; readable?:boolean; libraries?:string[]; ocr?:boolean; speech?:boolean; assets?:boolean; message?:string;
  etag?:string; state?:string; steps?:{analyzer:string;state:string;reason?:string;attempts?:number;retryAt?:number|null;completed?:number;total?:number;
  /** 长文档已读和全部的页数，读不出来的页（最多列 20 个）与总数。 */ read?:number;pages?:number;bad?:number[];badCount?:number}[]; counts?:Record<string,number>};
const analyzers:Record<string,string> = {text:"正文",ocr:"图片文字",clip:"画面",frames:"视频画面",speech:"语音",assets:"歌词与字幕",tracks:"内置字幕"};

const reasons:Record<string,string> = {
  network:"原件或附件下载失败", access:"没有原件读取权限", changed:"文件版本已变化",
  recognition:"部分页面识别失败", limit:"已达到读取上限", analysis:"本机分析失败",
};
type Step = NonNullable<Info["steps"]>[number];
function stepAdvice(step:Step, paused?:boolean) {
  const {state,reason,attempts,retryAt,completed,total,read,pages,bad,badCount=0} = step;
  const help = reason==="network" ? "联网后可重新分析" : reason==="access" ? "请先确认原件读取权限"
    : reason==="changed" ? "核对最新版本后再查找" : reason==="limit" ? "可拆分原件后再分析"
    : state==="model" ? "在索引设置中安装对应模型"
    : state==="waiting" ? "保留到本机后等待分析" : state==="unsupported" ? "检查格式、加密状态和原件内容"
    : state==="large" ? "更新桌面版后会重新分析" : state==="failed" ? "检查原件后可重新分析" : "";
  const retry = retryAt===null ? "已停止自动重试" : retryAt ? (retryAt<=Date.now() ? "已到重试时间" : new Date(retryAt).toLocaleString()+" 后重试") : "";
  return [reason && reasons[reason], total ? `已识别 ${completed} / ${total} 个扫描页` : "",
    pages ? `已读 ${(read ?? 0).toLocaleString()} / ${pages.toLocaleString()} 页，其余继续读取` : "",
    bad?.length ? `第 ${bad.join("、")}${badCount>bad.length ? ` 等 ${badCount.toLocaleString()}` : ""} 页${step.analyzer==="ocr" ? "识别" : "读"}不出来` : "",
    attempts ? `已失败 ${attempts} 次` : "",retry,paused && retryAt ? "需先继续分析" : "",help].filter(Boolean).join("，");
}

export function unfinished(steps:Info["steps"]=[],paused=false) {
  return steps.filter(step=>step.state!=="ready").map(step=>
    [analyzers[step.analyzer] ?? step.analyzer,stepAdvice(step,paused) || states[step.state]].join(" · ")).join("。");
}

function Diagnosis({info,expanded,check}:{info:Info;expanded:boolean;check:()=>Promise<string>}) {
  const online = useOnline();
  const [checking,setChecking] = useState(false), [result,setResult] = useState("");
  const verify = async ()=>{
    setChecking(true); setResult("");
    try { setResult(await check()); } catch (reason) { setResult(explain(reason)); }
    finally { setChecking(false); }
  };
  const {kind,readable,libraries,steps,paused} = info;
  const media = kind==="video" || kind==="audio";
  return <details className="ix-diagnosis" open={expanded}>
    <summary>分析诊断</summary>
    <p>{info.scope==="in" ? "在分析范围内" : info.scope==="excluded" ? "已被目录规则排除" : "在分析范围外"}
      {readable!==undefined && (readable ? " · 可搜索正文" : " · 没有可搜索的正文")}</p>
    {!!libraries?.length && <p>关联知识库 · {libraries.join("、")}</p>}
    {paused ? <p>索引已暂停，继续分析后才会处理待办项。</p> : info.message && !info.busy && !/^(扫描完成|已更新)/.test(info.message) && <p>{info.message}</p>}
    {steps?.map(step=><div key={step.analyzer}>
      <strong>{analyzers[step.analyzer] ?? step.analyzer}</strong> · <IndexStateText state={step.state}/>
      {step.state!=="ready" && <p>{stepAdvice(step,paused)}</p>}
    </div>)}
    {(kind==="pdf" || kind==="image") && info.ocr===false && <p>图片文字识别已关闭。扫描件需要开启这项分析。</p>}
    {media && info.assets===false && <p>歌词和字幕分析已关闭。</p>}
    {media && info.speech===false && <p>语音转文字已关闭。没有字幕时可开启转写。</p>}
    {readable===false && info.state==="ready" && <p>可尝试按文件名查找，已完成分析的文件也可能没有文字。</p>}
    {info.canCheck && <button type="button" className="kb-link" disabled={!online || checking} onClick={()=>void verify()}>
      {!online ? "联网后可核对版本" : checking ? "正在核对…" : "核对云端版本"}</button>}
    {appSettings && <button type="button" className="kb-link" onClick={()=>void appSettings?.open("index")}>索引设置</button>}
    {result && <p role="status">{result}</p>}
  </details>;
}
function describe(info:Info, file?:{etag:string}) {
  if (info.scope==="excluded") return {text:"在智能索引的排除目录里，不会分析。"};
  if (info.scope==="out") return {text:file ? "所在文件夹不在分析范围内，搜不到里面的内容。" : "不在分析范围内，搜不到里面的内容。"};
  if (file) {
    if (info.state && info.etag===file.etag) {
      // 行尾换成操作按钮的状态，名称写在说明里。
      const name = ["failed","unsupported","model"].includes(info.state) ? states[info.state]+"。" : "";
      if (info.state!=="failed" && info.steps?.some(step=>step.state==="failed"))
        return {state:info.state,text:"有分析步骤失败，展开诊断查看原因和重试时间。"};
      return {state:info.state,text:name+(info.state==="ready" && info.readable===false ? "没有可查找的正文" : stateHints[info.state] ?? "内容可以搜索")};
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
export function IndexCard({path,file,invoke,expanded=false}:{expanded?:boolean;path:string;file?:{etag:string};invoke:IndexInvoke}) {
  const [info,setInfo] = useState<Info>(), [working,setWorking] = useState(false), [failure,setFailure] = useState("");
  const load = useCallback(async ()=>await invoke("indexInfo",path) as Info,[invoke,path]);
  const busy = !!info?.busy;
  useEffect(()=>{
    let alive = true;
    const read = ()=>void load().then(value=>{ if (alive) { setFailure(""); setInfo(value); } },reason=>{ if (alive) { setInfo(undefined); setFailure(explain(reason)); } });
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
    <div><strong>智能索引</strong><p title={state && unfinished(info?.steps,info?.paused) || undefined}>{text}</p>
      {counts && Object.keys(counts).some(key=>key!=="ready") && <div className="ix-meter" aria-hidden="true">{Object.keys(states).filter(key=>counts[key]).map(key=><span key={key} data-state={key} style={{flexGrow:counts[key]}}/>)}</div>}</div>
    <div className="dk-ins-row-end">
      {state && (["failed","unsupported"].includes(state) || info?.steps?.some(step=>step.attempts)) ? <button type="button" className="dk-button is-sm" title={states[state]} disabled={working} onClick={()=>void act("redo",value=>{
          const {again,paused} = value as {again:number;paused?:boolean};
          if (again) toast.success(paused ? "已加入队列，继续分析后处理" : "正在重新分析"); else toast.info("这个文件没有需要重做的分析");
        })}>重新分析</button>
        : state==="model" ? <button type="button" className="dk-button is-sm" onClick={()=>void appSettings?.open("index")}>安装模型</button>
        : state ? <IndexStateText state={state}/>
        : !file && (info?.scope==="out" || info?.scope==="partly") ? <button type="button" className="dk-button is-sm" disabled={working} onClick={()=>void act("indexInclude",()=>toast.success("已加入分析范围"))}>加入分析范围</button>
        : info?.scope==="excluded" ? <button type="button" className="dk-button is-sm" onClick={()=>void appSettings?.open("index")}>索引设置</button> : null}
    </div>
    {file && info && <Diagnosis key={JSON.stringify([path,file.etag,info.etag,info.scope,info.state])} expanded={expanded}
      info={info.etag && info.etag!==file.etag ? {scope:info.scope,canCheck:info.canCheck} : info}
      check={async()=>await invoke("indexInfo",{key:path,etag:file.etag}) as string}/>}
  </div>;
}
