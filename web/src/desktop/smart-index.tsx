import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { Button, formatBytes, toast, type IconName } from "../ui";
import { appSettings, onIndexReset, onIndexUpdated, smartIndex } from "./native";
import { explain, states } from "./index-info";
import { setPlaybackSampler } from "./video";



export type Policy = {roots:string[]; exclude:string[]; kinds:string[]; threads:number; cap:number; assets:boolean; battery:boolean; localVideo:boolean; playback:boolean; ocr:boolean; speech:boolean; offline:boolean};
export type ModelState = {ready:boolean;busy:boolean;bytes:number;total:number;error:string};
export type Dependency = {name:string; folders:string[]; exclude?:string[]; origin?:string};
export type Status = { dependencies?:Dependency[]; remainingSeconds?:number; revision?:string; policy?:Policy; progress?:{ scanned:number; processed:number; reused:number; last:number; trial:boolean };
  mode?:""|"full"|"delta"|"meaning"; pending?:number; delta?:{last:number}; fullPending?:boolean; paused?:boolean;
  counts:Record<string,number>; bytes:number; saved?:{id:string;name:string;query:Record<string,unknown>}[]; message:string; busy:boolean;
  models:ModelState; meaning?:ModelState;
  /** 文字与语音识别模型。builtin 表示没装文字识别模型时可以用系统自带的（macOS）。 */
  ocr?:ModelState; speech?:ModelState; /** 知识库查找的精排，beta.79 起。 */ rerank?:ModelState; builtin?:boolean };
export const kinds:Record<string,string> = {image:"图片",text:"文本与代码",pdf:"PDF",document:"Office 文档",spreadsheet:"表格",presentation:"演示文稿",epub:"EPUB",snapshot:"网页快照",archive:"归档目录",audio:"音频",video:"视频"};
export { explain, states };
export function useIndex(session:api.Session, settings=false) {
  const [status,setStatus] = useState<Status>();
  const [error,setError] = useState("");
  const epoch = useRef(0);
  const invoke = useCallback(async (op:string,value?:unknown,confirmed?:boolean) => {
    const before = epoch.current;
    if (!smartIndex || !session.bucket_id || !session.unlocked) throw new Error("请先登录");
    const result = await smartIndex({op,value,confirmed,csrf:session.csrf_token,bucket:session.bucket_id});
    if (before !== epoch.current && !["start","trial","clear"].includes(op)) throw new Error("本机索引已关闭");
    return result;
  },[session.csrf_token,session.bucket_id,session.unlocked]);
  const refresh = useCallback(async () => {
    if (document.hidden) return;
    try { setStatus(await invoke("status",settings ? "dependencies" : undefined) as Status); setError(""); }
    catch (e) { setError(explain(e)); }
  },[invoke,settings]);
  // 分析或下载模型时每 1.5 秒刷新进度，空闲时放慢到 10 秒。
  // 换账号、锁定或离开页面后，还没返回的请求一律作废。空闲与更新之间切换只改轮询间隔，不影响它们。
  useEffect(()=>()=>{ epoch.current++; },[invoke]);
  const busy = !!(status?.busy || status?.models.busy || status?.meaning?.busy || status?.ocr?.busy || status?.speech?.busy || status?.rerank?.busy);
  useEffect(()=>{
    const off = onIndexReset?.(()=>{ epoch.current++; setStatus(undefined); });
    const updated = onIndexUpdated?.(refresh);
    void refresh();
    const timer = window.setInterval(refresh,busy ? 1500 : 10_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{ off?.(); updated?.(); window.clearInterval(timer); document.removeEventListener("visibilitychange",refresh); };
  },[refresh,busy]);
  const run = async (op:string,value?:unknown,confirmed?:boolean) => {
    try { await invoke(op,value,confirmed); await refresh(); return true; }
    catch (e) { toast.error(explain(e)); return false; }
  };
  return {status,error,run,invoke,refresh};
}

/** 文件助手直接执行的写入不经过网关里可识别的接口：由页面通知本机索引，按时间合并后核对。索引没有开启时忽略。 */
export function reportIndexChange(session:api.Session) {
  if (!smartIndex || !session.bucket_id || !session.unlocked) return;
  void smartIndex({op:"filesChanged",csrf:session.csrf_token,bucket:session.bucket_id}).catch(()=>undefined);
}

/** 索引状态的标题与数量，设置页的状态条和检索页的小按钮共用。attention 表示停在需要用户处理的原因上。 */
export function indexSummary(s:Status) {
  const {counts:c, progress:p} = s;
  const parts = Object.entries(states).filter(([k])=>c[k]);
  const count = parts.reduce((v,[k])=>v+c[k],0);
  // 正常完成不占标题，需要处理的原因才显示。
  const attention = !s.busy && !!s.message && !/^(扫描完成|已更新)/.test(s.message);
  const title = s.busy ? (p?.trial?"试跑中":s.mode==="meaning"?"正在分析知识库的含义":s.mode==="delta"?"正在更新":"正在核对全部目录") : attention ? s.message : "本机索引";
  const covered = count ? `已完成 ${(c.ready ?? 0).toLocaleString()} / ${count.toLocaleString()} 项` : s.busy ? "正在核对目录" : "还没有分析结果";
  return {parts,title,attention,covered};
}

/** 索引状态：标题、可搜索数量和各状态占比。 */
export function Summary({status:s,run,filter,onFilter}:Pick<ReturnType<typeof useIndex>,"status"|"run"> & {filter?:string;onFilter?:(value:string)=>void}) {
  if (!s?.policy) return null;
  const {counts:c, progress:p} = s;
  const {parts,title,covered,attention} = indexSummary(s);
  // 全量核对要走完全部目录，说明走到了哪里。
  const walked = s.busy && s.mode==="full" && p?.scanned ? `已核对 ${p.scanned.toLocaleString()} 项${p.processed ? "，新分析 "+p.processed.toLocaleString()+" 项" : ""}` : "";
  const time = (at:number) => new Date(at).toLocaleString([],{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
  const facts = [walked, estimateTime(s), formatBytes(s.bytes), s.fullPending ? "待完整核对" : "",
    p?.last && !p.trial ? "完整核对 "+time(p.last) : "",
    s.delta?.last && s.delta.last > (p?.last ?? 0) ? "增量更新 "+time(s.delta.last) : ""].filter(Boolean);
  return <div className="ix-summary" data-attention={attention || undefined}>
    <div className="ix-summary-row">
      <div className="ix-summary-title">{s.busy ? <span className="spinner" aria-hidden="true"/> : <i aria-hidden="true"/>}
        <div><strong>{title}</strong>{!onFilter && <span>{covered}</span>}</div></div>
      <div className="ix-actions">
        {!s.busy && c.failed ? <Button size="sm" variant="ghost" onClick={()=>void run("retryFailed")}>重试失败项</Button> : null}
        <Button size="sm" icon={s.busy?"pause":"refresh"} onClick={()=>void run(s.busy?"pause":"resume")}>{s.busy?"暂停":p?.last && !p.trial && !s.paused ? (s.fullPending===undefined ? "更新索引":"完整核对"):"继续分析"}</Button>
      </div>
    </div>
    {parts.length>0 && <div className="ix-meter" aria-hidden="true">{parts.map(([k])=><span key={k} data-state={k} style={{flexGrow:c[k]}}/>)}</div>}
    <div className="ix-legend">{parts.map(([k,label])=>onFilter
      ? <button type="button" key={k} aria-pressed={filter===k} onClick={()=>onFilter(filter===k?"":k)}><i data-state={k}/>{label} {c[k].toLocaleString()}</button>
      : <span key={k}><i data-state={k}/>{label} {c[k].toLocaleString()}</span>)}
      <small title={p?.last ? "全部目录核对于 "+new Date(p.last).toLocaleString() : undefined}>{facts.join(" · ")}</small></div>
  </div>;
}

/**
 * 智能索引总开关（按设备，默认关闭）。null 表示还在读取设置。
 */
export function useSmartIndexEnabled(): boolean | null {
  const [value,setValue] = useState<boolean | null>(null);
  useEffect(()=>{
    if (!smartIndex || !appSettings) { setValue(false); return; }
    let alive = true;
    void appSettings.get().then(v => { if (alive) setValue(v.smartIndex === true); }).catch(() => { if (alive) setValue(false); });
    const off = appSettings.subscribe(v => setValue(v.smartIndex === true));
    return ()=>{ alive = false; off(); };
  },[]);
  return value;
}

function estimateTime(s:Status) {
  if (!s.busy || !s.remainingSeconds) return "";
  const seconds = s.remainingSeconds;
  const eta = seconds<60 ? "不足 1 分钟" : seconds<3600 ? Math.ceil(seconds/60)+" 分钟" : (seconds/3600).toFixed(1)+" 小时";
  return (s.mode==="meaning" ? "含义分析" : "目录核对")+"预计还需"+eta;
}

export const kindIcons:Record<string,IconName> = {image:"image",text:"code",pdf:"file",document:"fileText",spreadsheet:"gridView",presentation:"monitor",epub:"book",snapshot:"globe",archive:"archive",audio:"audio",video:"video"};

/** 从文件页或命令面板带来的查询：在某个文件夹里搜索、找与某张图片相似的，或接着搜索输入的词。nonce 变化时应用一次。 */
export type IndexRequest = {nonce:number;root?:string;similar?:string;q?:string};

/**
 * 「播放时采集视频画面」：开启时登记采样回调，播放窗口和工作区内的播放都把当前画面交给本机索引。
 * 返回值供外壳在工作区预览请求上挂回调。
 */
export function usePlaybackCapture(session:api.Session, on:boolean) {
  const [enabled,setEnabled] = useState(false);
  useEffect(()=>{
    const bucket = session.bucket_id;
    if (!on || !smartIndex || !bucket || !session.unlocked) { setEnabled(false); return; }
    let alive = true;
    let timer = 0, failures = 0;
    // 断网或服务器锁定时查询必然失败：间隔逐次加倍到 32 分钟，窗口回到前台或恢复联网时立即重试。
    const check = () => {
      window.clearTimeout(timer);
      if (!alive) return;
      void smartIndex!({op:"status",csrf:session.csrf_token,bucket}).then(value => {
        failures = 0;
        if (alive) setEnabled((value as Status).policy?.playback === true);
      }, () => { failures = Math.min(4, failures + 1); if (alive) setEnabled(false); }).finally(() => {
        if (alive) { window.clearTimeout(timer); timer = window.setTimeout(check, 120_000 * 2 ** failures); }
      });
    };
    check();
    const wake = () => { if (failures && !document.hidden) check(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    const off = onIndexReset?.(() => { setEnabled(false); window.clearTimeout(timer); timer = window.setTimeout(check, 1000); });
    return ()=>{ alive = false; window.clearTimeout(timer); document.removeEventListener("visibilitychange", wake); window.removeEventListener("online", wake); off?.(); };
  },[on,session.csrf_token,session.bucket_id,session.unlocked]);
  useEffect(()=>{
    const bucket = session.bucket_id;
    if (!enabled || !smartIndex || !bucket) { setPlaybackSampler(null); return; }
    setPlaybackSampler(sample => void smartIndex!({op:"capture",csrf:session.csrf_token,bucket,
      value:{file:sample.key,etag:sample.etag,second:sample.second,bytes:sample.bytes}}).catch(()=>undefined));
    return ()=>setPlaybackSampler(null);
  },[enabled,session.csrf_token,session.bucket_id]);
  return enabled;
}
