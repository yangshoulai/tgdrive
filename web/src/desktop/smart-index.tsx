import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { Button, Checkbox, ConfirmDialog, EmptyState, Icon, IconButton, Menu, Modal, Notice, SearchInput, Segmented, Switch, formatBytes, formatFileDate, toast, type IconName, type MenuItem } from "../ui";
import { usePageSize } from "../pagination";
import { usePreview } from "../user/preview-host";
import { FolderPicker } from "../user/folders";
import { openSource, placeLabel } from "../user/source-link";
import { appSettings, isMac, localStore, onIndexReset, smartIndex, smartIndexEnable, supportsIndexConfirm, supportsKnowledge, supportsQuickSearch, transfers, useOnline, type LocalState } from "./native";
import type { Entry } from "./files";
import { Highlight, IndexIcon, entryOf, fileActions, indexCovers, lead, useIndexBackfill } from "./index-files";
import { LocalBadge, LocalCard, localAvailable, useLocalStates } from "./local";
import { batchActions } from "./task-batch";
import { TaskPagination, TaskTable, type SortColumn, type SortState, type TaskRow, RowAction } from "./task-table";
import { InsTool } from "./inspector";
import { setPlaybackSampler } from "./video";

type Policy = {roots:string[]; exclude:string[]; kinds:string[]; threads:number; cap:number; assets:boolean; battery:boolean; localVideo:boolean; playback:boolean; ocr:boolean; speech:boolean; offline:boolean};
export type ModelState = {ready:boolean;busy:boolean;bytes:number;total:number;error:string};
type Status = { policy?:Policy; progress?:{ scanned:number; processed:number; reused:number; last:number; trial:boolean };
  mode?:""|"full"|"delta"|"meaning"; pending?:number; delta?:{last:number};
  counts:Record<string,number>; bytes:number; saved?:{id:string;name:string;query:Record<string,unknown>}[]; message:string; busy:boolean;
  models:ModelState; meaning?:ModelState;
  /** 文字与语音识别模型；旧版外壳没有。builtin 表示没装文字识别模型时可以用系统自带的（macOS）。 */
  ocr?:ModelState; speech?:ModelState; builtin?:boolean };
type Hit = {/** 修改时间（秒）；旧外壳、旧服务器没有。 */ modified?:number;maybe?:boolean;revision:string;state?:string;labels?:string[];group?:number;key:string;etag:string;size:number;kind:string;ref:string;text:string;via?:string;page?:number;line?:number;second?:number;chapter?:number;track?:string;rect?:{x:number;y:number;w:number;h:number;confidence?:number}};
type Results = { hits:Hit[]; /** 当前页码 */ number:number; next:number|null; total:number; covered:number; snapshot:string; offline:boolean;
  /** 中文搜图：明确符合的数量、可能相关的数量，以及是否已展开后者。旧版外壳没有。 */
  clear?:number; maybe?:number; expanded?:boolean };
/** 可以翻看的总数；旧外壳不返回时未知，只能逐页往后。 */
const countOf = (r:Pick<Results,"clear"|"maybe"|"expanded">)=>r.clear===undefined ? undefined : r.clear+(r.expanded ? r.maybe ?? 0 : 0);
type Estimate = {available:number;scanned:number;eligible:number;extraBytes:number;model:number;unsupported:number};
const kinds:Record<string,string> = {image:"图片",text:"文本与代码",pdf:"PDF",document:"Office 文档",spreadsheet:"表格",presentation:"演示文稿",epub:"EPUB",snapshot:"网页快照",archive:"归档目录",audio:"音频",video:"视频"};
export const states:Record<string,string> = {ready:"已完成",partial:"部分完成",waiting:"等待本机内容",model:"待安装模型",failed:"分析失败",large:"文件过大",
  // 旧外壳不区分格式不支持与文件过大。
  unsupported:supportsQuickSearch ? "无法读取" : "不支持或过大"};
const blank:Policy = {roots:[],exclude:[],kinds:Object.keys(kinds),threads:4,cap:2048,assets:false,battery:false,localVideo:false,playback:false,ocr:false,speech:false,offline:false};
export const explain = (reason:unknown)=>api.errorMessage(reason,"本机智能索引暂不可用").replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/,"");
function useIndex(session:api.Session) {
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
    try { setStatus(await invoke("status") as Status); setError(""); }
    catch (e) { setError(explain(e)); }
  },[invoke]);
  // 分析或下载模型时每 1.5 秒刷新进度，空闲时放慢到 10 秒。
  const busy = !!(status?.busy || status?.models.busy || status?.meaning?.busy || status?.ocr?.busy || status?.speech?.busy);
  useEffect(()=>{
    const off = onIndexReset?.(()=>{ epoch.current++; setStatus(undefined); });
    void refresh();
    const timer = window.setInterval(refresh,busy ? 1500 : 10_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{ epoch.current++; off?.(); window.clearInterval(timer); document.removeEventListener("visibilitychange",refresh); };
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
function indexSummary(s:Status) {
  const {counts:c, progress:p} = s;
  const parts = Object.entries(states).filter(([k])=>c[k]);
  const count = parts.reduce((v,[k])=>v+c[k],0);
  // 正常完成不占标题，需要处理的原因才显示。
  const attention = !s.busy && !!s.message && !/^(扫描完成|已更新)/.test(s.message);
  const title = s.busy ? (p?.trial?"试跑中":s.mode==="meaning"?"正在分析知识库的含义":s.mode==="delta"?"正在更新":"正在核对全部目录") : attention ? s.message : "本机索引";
  const covered = count ? `${((c.ready ?? 0)+(c.partial ?? 0)).toLocaleString()} / ${count.toLocaleString()} 项可搜索` : s.busy ? "正在核对目录" : "还没有分析结果";
  return {parts,title,attention,covered};
}

/** 索引状态：标题、可搜索数量和各状态占比。 */
function Summary({status:s,run}:Pick<ReturnType<typeof useIndex>,"status"|"run">) {
  if (!s?.policy) return null;
  const {counts:c, progress:p} = s;
  const {parts,title,covered,attention} = indexSummary(s);
  // 全量核对要走完全部目录，说明走到了哪里。
  const walked = s.busy && s.mode==="full" && p?.scanned ? `已核对 ${p.scanned.toLocaleString()} 项${p.processed ? "，新分析 "+p.processed.toLocaleString()+" 项" : ""}` : "";
  const facts = [walked, formatBytes(s.bytes),
    s.delta?.last ? "更新于 "+new Date(s.delta.last).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}) : ""].filter(Boolean);
  return <div className="ix-summary" data-attention={attention || undefined}>
    <div className="ix-summary-row">
      <div className="ix-summary-title">{s.busy ? <span className="spinner" aria-hidden="true"/> : <i aria-hidden="true"/>}
        <div><strong>{title}</strong><span>{covered}</span></div></div>
      <div className="ix-actions">
        {!s.busy && c.failed ? <Button size="sm" variant="ghost" onClick={()=>void run("retryFailed")}>重试失败项</Button> : null}
        <Button size="sm" icon={s.busy?"pause":"refresh"} onClick={()=>void run(s.busy?"pause":"resume")}>{s.busy?"暂停":p?.last && !p.trial?"更新索引":"继续分析"}</Button>
      </div>
    </div>
    {parts.length>0 && <div className="ix-meter" aria-hidden="true">{parts.map(([k])=><span key={k} data-state={k} style={{flexGrow:c[k]}}/>)}</div>}
    <div className="ix-legend">{parts.map(([k,label])=><span key={k}><i data-state={k}/>{label} {c[k].toLocaleString()}</span>)}
      <small title={p?.last ? "全部目录核对于 "+new Date(p.last).toLocaleString() : undefined}>{facts.join(" · ")}</small></div>
  </div>;
}

/**
 * 智能索引总开关（按设备，默认关闭）。旧外壳没有开关接口时沿用原来的行为（始终可用）。
 * null 表示还在读取设置。
 */
export function useSmartIndexEnabled(): boolean | null {
  const [value,setValue] = useState<boolean | null>(smartIndex && !smartIndexEnable ? true : null);
  useEffect(()=>{
    if (!smartIndex || !appSettings) { setValue(false); return; }
    if (!smartIndexEnable) { setValue(true); return; }
    let alive = true;
    void appSettings.get().then(v => { if (alive) setValue(v.smartIndex === true); }).catch(() => { if (alive) setValue(false); });
    const off = appSettings.subscribe(v => setValue(v.smartIndex === true));
    return ()=>{ alive = false; off(); };
  },[]);
  return value;
}

const costs:[IconName,string,string][] = [
  ["gauge","占用 CPU 和内存","分析图片和语音时约用 0.5–1.2 GB 内存，会更耗电、更热。使用电池、播放音视频或设备过热时默认暂停。"],
  ["hardDrive","占用磁盘","索引加密保存在这台电脑上，上限可设为 512 MiB 到 4 GiB。"],
  ["download","部分功能需另外下载模型","中文搜图约 721 MiB，图片文字约 30 MiB，语音识别约 230 MiB，来自 Hugging Face，下载前会再次确认。不下载也能搜索文档正文。"],
];

/** 开启前说明开销，关闭时选择是否删除数据。确认后才通知主进程。 */
function IndexSwitchDialog({on,onConfirm,onClose}:{on:boolean;onConfirm:(wipe:boolean)=>Promise<void>;onClose:()=>void}) {
  const [wipe,setWipe] = useState(false);
  if (on) return <Modal className="ix-switch-dialog" size="sm" initialFocus="dialog" title="开启智能索引？" onClose={onClose}
    description="按正文、图片文字、字幕和画面搜索选定的目录，也可以把文件夹组成知识库供文件助手查阅。不含私密空间。"
    footer={<><Button data-cancel="" onClick={onClose}>取消</Button><Button variant="primary" onClick={()=>void onConfirm(false)}>开启</Button></>}>
    <ul className="ix-costs">{costs.map(([icon,title,text])=><li key={title}><Icon name={icon} size={18}/><div><strong>{title}</strong><p>{text}</p></div></li>)}</ul>
    <p className="ix-switch-note">首次使用需要先选择分析目录才会开始，可以随时关闭。</p>
  </Modal>;
  return <ConfirmDialog className="ix-switch-dialog" title="关闭智能索引？" danger={wipe} confirmLabel={wipe?"关闭并删除":"关闭"} onClose={onClose} onConfirm={()=>onConfirm(wipe)}
    description="立即停止全部分析并隐藏入口。已生成的索引和模型默认保留，再次开启后可以直接使用。">
    <label className="ix-wipe"><Checkbox checked={wipe} onChange={setWipe} label="同时删除智能索引数据"/>
      <span>同时删除智能索引数据<small>包括这台电脑上所有账号的索引、知识库和已下载的模型。原件不受影响。</small></span></label>
  </ConfirmDialog>;
}

export function IndexSettings({session}:{session:api.Session}) {
  const enabled = useSmartIndexEnabled();
  const [asking,setAsking] = useState(false);
  const [confirming,setConfirming] = useState<boolean>();
  // 旧外壳没有页面确认的接口，由主进程弹系统对话框。
  const toggle = async (on:boolean,confirmed?:{wipe:boolean}) => {
    if (!smartIndexEnable) return;
    setAsking(true);
    try { await smartIndexEnable(on,confirmed); }
    catch (e) { toast.error(explain(e)); }
    finally { setAsking(false); setConfirming(undefined); }
  };
  if (enabled === null) return <p role="status">正在读取设置…</p>;
  const master = smartIndexEnable ? <div className="dk-settings-group ix-options">
    <Switch checked={enabled} disabled={asking} onChange={on=>supportsIndexConfirm ? setConfirming(on) : void toggle(on)} label="启用智能索引"
      description={enabled ? "关闭后停止全部分析并隐藏入口，已生成的数据默认保留。"
        : "按正文、图片文字、字幕和画面搜索你选定的普通目录。开启后会占用 CPU、内存和磁盘，识别图片和语音还需另外下载模型；开启前会说明详细影响。"} />
    {confirming!==undefined && <IndexSwitchDialog on={confirming} onClose={()=>setConfirming(undefined)} onConfirm={wipe=>toggle(confirming,{wipe})}/>}
  </div> : null;
  if (!enabled) return <div className="ix-settings">{master}</div>;
  return <div className="ix-settings">{master}<IndexSettingsBody session={session} /></div>;
}

type ModelName = "Meaning"|"Ocr"|"Speech";
type Ask = "start"|"trial"|"install"|"removeModel"|"clear"|`install${ModelName}`|`remove${ModelName}`;
const samePolicy = (a:Policy,b:Policy)=>(Object.keys(blank) as (keyof Policy)[]).every(k=>JSON.stringify(a[k])===JSON.stringify(b[k]));
/** 关闭后会删除已有识别结果的方式（worker 的 prune 按 visibleAnalyzers 撤下，两种视频采样共用同一份画面）。 */
const dropped = (from:Policy,to:Policy)=>[
  from.ocr && !to.ocr && "图片文字", from.speech && !to.speech && "语音文字", from.assets && !to.assets && "歌词和字幕",
  (from.playback || from.localVideo) && !to.playback && !to.localVideo && "视频画面",
].filter(Boolean) as string[];
const within = (path:string,roots:string[])=>roots.some(r=>path===r || path.startsWith(r));

/** 开始分析前核对范围。已有索引时，只在范围变化或会删除识别结果时出现，并说明会清除什么。 */
function ScopeDialog({policy:p,previous,bases,trial,onConfirm,onClose}:{policy:Policy;bases:{name:string;folders:string[];origin?:string}[];previous?:Policy;trial:boolean;onConfirm:()=>Promise<void>;onClose:()=>void}) {
  const [busy,setBusy] = useState(false);
  const shrinks = !!previous && (previous.roots.some(r=>!within(r,p.roots)) || p.exclude.some(r=>!within(r,previous.exclude)) || previous.kinds.some(k=>!p.kinds.includes(k)));
  const lost = previous ? dropped(previous,p) : [];
  const affected = bases.filter(b=>b.folders.some(f=>!within(f,p.roots) || within(f,p.exclude)));
  const fetching = bases.filter(b=>b.origin==="fetch" && b.folders.some(f=>within(f,p.roots)));
  const notes:[IconName,string][] = [
    ["lock","索引加密保存在这台电脑上"],
    ...(fetching.length ? [["download",`${fetching.map(b=>"「"+b.name+"」").join("、")}设为自动下载，缺少的文件会下载到内存里分析，不保留原件`] as [IconName,string]] : []),
    p.assets ? ["download","联网读取歌词和字幕的文字，不下载音视频原件"] : ["hardDrive",(fetching.length?"其余文件夹":"")+"只处理本机已有的内容，不下载云端原件"],
    ...(p.playback ? [["play","采集正在播放的视频画面"] as [IconName,string]] : []),
    ...(p.localVideo ? [["video","抽样分析本机已有的完整视频"] as [IconName,string]] : []),
    ...(p.offline ? [["cloudOff","断网时也可以搜索本机副本"] as [IconName,string]] : []),
  ];
  return <Modal className="ix-switch-dialog" size="sm" initialFocus="dialog" dismissible={!busy} title={trial?"试跑 100 项？":previous?"按新设置分析？":"开始分析这些目录？"} onClose={onClose}
    footer={<><Button data-cancel="" disabled={busy} onClick={onClose}>取消</Button>
      <Button variant="primary" loading={busy} onClick={()=>{setBusy(true);void onConfirm().finally(()=>setBusy(false));}}>{trial?"开始试跑":"开始分析"}</Button></>}>
    <ul className="ix-paths">{p.roots.map(r=><li key={r}><Icon name="folder" size={15}/><span title={api.privatePathLabel(r)}>{api.privatePathLabel(r)}</span></li>)}</ul>
    <ul className="ix-notes">{notes.map(([icon,text])=><li key={text}><Icon name={icon} size={15}/>{text}</li>)}</ul>
    {shrinks && <Notice tone="warning">不再属于分析范围的文件，索引和人工标签会被清除。原件不受影响。</Notice>}
    {affected.length>0 && <Notice tone="warning">这些知识库的文件夹不在新的范围里，之后查不到其中的文件：{affected.map(b=>b.name).join("、")}。</Notice>}
    {lost.length>0 && <Notice tone="warning">已关闭的识别方式，结果会被清除：{lost.join("、")}。重新开启后需要再次分析。</Notice>}
  </Modal>;
}

const drafts = new Map<number,Policy>();
/** 本机模型的一行：名称、用途、状态与下载进度。 */
function ModelRow({icon,title,name,text,state:m,onAsk,onStop}:{icon:IconName;title:string;name:string;text:string;state:ModelState;onAsk:(remove:boolean)=>void;onStop:()=>void}) {
  const percent = m.total ? Math.floor(m.bytes/m.total*100) : 0;
  return <div className="ix-model">
    <span className="ix-model-icon" data-ready={m.ready || undefined}><Icon name={icon} size={17}/></span>
    <div className="ix-model-text"><strong>{title}</strong><p>{text}</p>
      {m.busy ? <><progress className="ix-progress" aria-label={title+"下载进度"} value={m.bytes} max={m.total}/>
          <small>{percent}% · {formatBytes(m.bytes)} / {formatBytes(m.total)}，断线后自动接着下载</small></>
        : m.error && !m.ready ? <small className="ix-model-error"><Icon name="alert" size={13}/>{m.error}</small>
        : <small>{name} · {formatBytes(m.total)}{m.ready ? " · 已安装" : ""}</small>}
    </div>
    <Button size="sm" variant={m.ready?"ghost":"secondary"} icon={m.ready?undefined:m.busy?"x":"download"} onClick={()=>m.busy ? onStop() : onAsk(m.ready)}>{m.busy?"停止":m.ready?"卸载":m.error?"重新下载":"下载"}</Button>
  </div>;
}

function IndexSettingsBody({session}:{session:api.Session}) {
  const {status:s,error,run,invoke} = useIndex(session);
  // 切换设置分区会卸下这一页：未保存的更改留到回来时继续。
  const [draft,keepDraft]=useState<Policy|undefined>(()=>drafts.get(session.bucket_id ?? 0));
  const setDraft=(next?:Policy)=>{ if (next) drafts.set(session.bucket_id ?? 0,next); else drafts.delete(session.bucket_id ?? 0); keepDraft(next); };
  const [pick,setPick]=useState<"roots"|"exclude">();
  const [folder,setFolder]=useState("");
  const [estimate,setEstimate]=useState<Estimate>();
  const [checking,setChecking]=useState(false);
  const [asking,setAsking]=useState<Ask>();
  const [applying,setApplying] = useState("");
  const [bases,setBases] = useState<{name:string;folders:string[];origin?:string}[]>([]);
  useEffect(()=>{ if (supportsKnowledge && (asking==="start" || asking==="trial")) void invoke("knowledge").then(v=>setBases((v as {bases:typeof bases}).bases),()=>undefined); },[asking,invoke]);
  const saved = s?.policy;
  const p=draft ?? saved ?? blank;
  const update=(change:Partial<Policy>)=>{setDraft({...p,...change});setEstimate(undefined);};
  const setKinds=(next:string[])=>update({kinds:Object.keys(kinds).filter(k=>next.includes(k))});
  const inspect=async()=>{setChecking(true);try{setEstimate(await invoke("preview",p) as Estimate)}catch(e){toast.error(explain(e))}finally{setChecking(false)}};
  const model = s?.models, meaning = supportsKnowledge ? s?.meaning : undefined;
  const ocr = s?.ocr, speech = s?.speech;
  // 旧版外壳只有 macOS 能识别。Windows 要先下载模型，打开开关时顺便询问。
  const readable = (m?:ModelState)=>isMac || !!m;
  const recognize = (change:Partial<Policy>, m:ModelState|undefined, install:Ask)=>{
    update(change);
    if (Object.values(change)[0] && m && !m.ready && !m.busy && !(s?.builtin && install==="installOcr")) setAsking(install);
  };
  const missing = (m?:ModelState)=>m && !m.ready && !(s?.builtin && m===ocr) ? "需要先在下方下载模型。" : "";
  const valid = !!p.roots.length && !!p.kinds.length;
  const allKinds = Object.keys(kinds);
  const dirty = !!draft && !!saved && !samePolicy(draft,saved);
  const reset = ()=>{ setDraft(undefined); setEstimate(undefined); };
  const apply = async (op:"trial"|"start")=>{
    setApplying(op);
    try { if (await run(op,p,true)) reset(); }
    finally { setApplying(""); setAsking(undefined); }
  };
  // 不影响已有结果的改动直接保存，范围变化或会清除识别结果时才需要核对。
  const scoped = !saved || dropped(saved,p).length>0 || (["roots","exclude","kinds"] as const).some(k=>JSON.stringify(p[k])!==JSON.stringify(saved[k]));
  // 旧外壳由主进程弹系统对话框，页面不重复确认。
  const ask = (op:Ask)=>{
    if (op==="start" || op==="trial") { if (supportsIndexConfirm && scoped) setAsking(op); else void apply(op); }
    else if (supportsIndexConfirm) setAsking(op);
    else void run(op).then(ok=>{ if (ok && op==="clear") reset(); });
  };
  const confirm = async (op:Ask)=>{ const ok = await run(op,undefined,true); setAsking(undefined); if (ok && op==="clear") reset(); };
  const locked = checking || !!applying;
  useEffect(()=>onIndexReset?.(()=>{setDraft(undefined);setPick(undefined);setEstimate(undefined);setFolder("");setAsking(undefined);}),[]);
  if (!s) return error ? <Notice tone="warning">{error}</Notice> : <p role="status">正在读取索引配置…</p>;
  return <>
    {error && <Notice tone="warning">{error}</Notice>}
    <Summary status={s} run={run} />
    <section className="ix-section">
      <h2 className="dk-settings-subhead">分析范围</h2>
      <fieldset disabled={locked} className="dk-settings-group ix-options">
        {(["roots","exclude"] as const).map(key => <div className="ix-scope" key={key}>
          <div className="ix-between"><div><strong>{key==="roots"?"分析目录":"排除目录"}</strong>
            <small>{key==="roots"?"包含所选文件夹和全部子目录。":"跳过这些文件夹及其子目录。"}</small></div>
            <Button size="sm" icon="folderPlus" onClick={()=>{setFolder("");setPick(key);}}>{key==="roots"?"添加目录":"添加排除项"}</Button>
          </div>
          {p[key].length>0 && <ul className="ix-paths">{p[key].map(r=><li key={r}>
            <Icon name="folder" size={15}/><span title={api.privatePathLabel(r)}>{api.privatePathLabel(r)}</span>
            <IconButton icon="x" size="sm" label={"移除 "+api.privatePathLabel(r)} onClick={()=>update({[key]:p[key].filter(x=>x!==r)})}/>
          </li>)}</ul>}
        </div>)}
        <div className="ix-scope">
          <div className="ix-between"><strong>文件类型 <span className="ix-count">{p.kinds.length} / {allKinds.length}</span></strong>
            <Button size="sm" variant="ghost" onClick={()=>setKinds(p.kinds.length===allKinds.length?[]:allKinds)}>
              {p.kinds.length===allKinds.length?"取消全选":"全选"}
            </Button>
          </div>
          <div className="ix-types">{Object.entries(kinds).map(([id,name])=>{ const on = p.kinds.includes(id);
            return <button type="button" key={id} aria-pressed={on} onClick={()=>setKinds(on?p.kinds.filter(k=>k!==id):[...p.kinds,id])}><Icon name={kindIcons[id]} size={14}/>{name}</button>; })}</div>
        </div>
        <div className="ix-scope">
          <div className="ix-between"><div><strong>估算数量</strong><small>按当前范围统计可以处理的文件，不会开始分析。</small></div>
            <Button size="sm" disabled={!valid||locked} loading={checking} onClick={()=>void inspect()}>估算</Button></div>
          {estimate && <dl className="ix-estimate">
            {([["可以处理",estimate.available],["等待本机内容",Math.max(0,estimate.eligible-estimate.available-estimate.model-estimate.unsupported)],["待安装模型",estimate.model],["文件过大",estimate.unsupported]] as const)
              .map(([label,n])=><div key={label}><dt>{label}</dt><dd>{n.toLocaleString()}</dd></div>)}
            <p>共 {estimate.scanned.toLocaleString()} 项，符合类型 {estimate.eligible.toLocaleString()} 项。{estimate.extraBytes>0 && "预计读取歌词和字幕 "+formatBytes(estimate.extraBytes)+"。"}</p>
          </dl>}
        </div>
      </fieldset>
    </section>
    <section className="ix-section">
      <h2 className="dk-settings-subhead">内容识别</h2>
      <fieldset disabled={locked} className="dk-settings-group ix-options">
        <Switch label="识别图片文字" checked={readable(ocr) && p.ocr} disabled={!readable(ocr)} onChange={on=>recognize({ocr:on},ocr,"installOcr")}
          description={readable(ocr)?"识别图片和扫描版 PDF 中的文字，在本机完成。"+missing(ocr):"请先更新桌面应用。"} />
        <Switch label="语音转文字" checked={readable(speech) && p.speech} disabled={!readable(speech)} onChange={on=>recognize({speech:on},speech,"installSpeech")}
          description={!readable(speech)?"请先更新桌面应用。":(speech?"转写本机音频和影片里的对白，已有歌词或字幕的跳过，不会上传。":"使用 macOS 本机语音模型，不会上传音频。")+missing(speech)} />
        <Switch label="播放时采集视频画面" checked={p.playback} onChange={playback=>update({playback})} description="只采集正在播放的画面，不额外下载视频。" />
        <Switch label="分析完整本机视频" checked={p.localVideo} onChange={localVideo=>update({localVideo})} description="仅分析本机已有完整副本的视频，每 30 秒最多取一帧。" />
        <Switch label="歌词和字幕" checked={p.assets} onChange={assets=>update({assets})} description="包括歌曲自带的歌词、保存过的歌词字幕，以及同名的 LRC、SRT、VTT、ASS 文件，只联网读取文字。影片内置的字幕要等完整影片保存到本机后才能读取。" />
      </fieldset>
    </section>
    <section className="ix-section">
      <h2 className="dk-settings-subhead">本机模型</h2>
      <div className="dk-settings-group ix-models">
        {model && <ModelRow icon="image" title="中文搜图模型" name="Chinese-CLIP" text="用文字描述查找图片和视频画面。" state={model}
          onAsk={remove=>ask(remove?"removeModel":"install")} onStop={()=>void run("stopDownload")}/>}
        {ocr && <ModelRow icon="fileText" title="图片文字模型" name="PP-OCRv6" state={ocr} onAsk={remove=>setAsking(remove?"removeOcr":"installOcr")} onStop={()=>void run("stopOcr")}
          text={s.builtin?"比 macOS 自带的识别更准，尤其是小字、模糊的照片和表格。":"识别图片和扫描版 PDF 中的文字。"}/>}
        {speech && <ModelRow icon="headphones" title="语音识别模型" name="SenseVoice Small · FunASR" state={speech} onAsk={remove=>setAsking(remove?"removeSpeech":"installSpeech")} onStop={()=>void run("stopSpeech")}
          text={"识别普通话、粤语、英语、日语和韩语，自动判断语种。"}/>}
        {meaning && <ModelRow icon="book" title="文字含义模型" name="bge-small-zh" text="知识库按意思查找，换一种说法也能找到。" state={meaning}
          onAsk={remove=>setAsking(remove?"removeMeaning":"installMeaning")} onStop={()=>void run("stopMeaning")}/>}
        <p className="ix-model-note">从 Hugging Face 下载，在这台电脑上运行，文件内容不会上传。</p>
      </div>
    </section>
    <section className="ix-section">
      <h2 className="dk-settings-subhead">资源限制</h2>
      <fieldset disabled={locked} className="dk-settings-group ix-options">
        <div className="dk-setting"><span><strong>处理模式</strong><small>使用 {p.threads} 个推理线程，越多越快，也越耗电。</small></span>
          <Segmented label="处理模式" value={String(p.threads)} onChange={v=>update({threads:Number(v)})}
            options={[{value:"2",label:"节能"},{value:"4",label:"均衡"},{value:"6",label:"高性能"}]}/></div>
        <div className="dk-setting"><span><strong>索引空间上限</strong><small>不含模型和文件副本。</small></span>
          <select aria-label="索引空间上限" value={p.cap} onChange={e=>update({cap:Number(e.target.value)})}>
            <option value={512}>512 MiB</option><option value={2048}>2 GiB</option><option value={4096}>4 GiB</option>
          </select></div>
        <Switch label="使用电池时也分析" checked={p.battery} onChange={battery=>update({battery})} description="关闭时只在接通电源后分析。"/>
        <Switch label="允许离线检索" checked={p.offline} onChange={offline=>update({offline})} description="仅搜索本机完整副本，断网时无法核对其他设备上的删除和权限变化。" />
      </fieldset>
    </section>
    {saved && <section className="ix-section">
      <h2 className="dk-settings-subhead">索引数据</h2>
      <div className="dk-settings-group"><div className="dk-setting"><span><strong>清除本机索引</strong>
        <small>清除当前账号的分析记录和人工标签，保留原件、本机副本和模型。</small></span>
        <Button size="sm" className="ix-danger" onClick={()=>ask("clear")}>清除索引</Button>
      </div></div>
    </section>}
    {(dirty || !saved) && <div className="ix-apply">
      <span role="status">{!p.roots.length?"先添加要分析的目录":!p.kinds.length?"至少选择一种文件类型":dirty?"有未保存的更改":"可以先试跑 100 项看看效果"}</span>
      {dirty && <Button variant="ghost" disabled={locked} onClick={reset}>放弃更改</Button>}
      <Button disabled={locked||!valid} loading={applying==="trial"} onClick={()=>ask("trial")}>试跑 100 项</Button>
      <Button variant="primary" disabled={locked||!valid} loading={applying==="start"} onClick={()=>ask("start")}>{saved?"保存并分析":"开始分析"}</Button>
    </div>}
    {pick && <Modal title={pick==="roots"?"选择分析目录":"选择排除目录"} onClose={()=>setPick(undefined)}
      footer={<><Button onClick={()=>setPick(undefined)}>取消</Button><Button variant="primary" disabled={(!folder&&pick==="exclude")||p[pick].includes(folder)} onClick={()=>{
        update({[pick]:[...p[pick],folder]});setPick(undefined);
      }}>添加</Button></>}>
      <FolderPicker value={folder} onChange={setFolder} creatable={false}/>
    </Modal>}
    {(asking==="start" || asking==="trial") && <ScopeDialog policy={p} bases={bases} previous={saved} trial={asking==="trial"} onClose={()=>setAsking(undefined)} onConfirm={()=>apply(asking)}/>}
    {asking==="install" && <ConfirmDialog danger={false} title="下载中文搜图模型？" confirmLabel="下载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("install")}
      description="从 Hugging Face 下载约 721 MiB 的 Chinese-CLIP 模型和词表。识别在本机进行，图片不会上传。"/>}
    {asking==="installMeaning" && <ConfirmDialog danger={false} title="下载文字含义模型？" confirmLabel="下载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("installMeaning")}
      description="从 Hugging Face 下载约 23 MiB 的 bge-small-zh 模型和词表，用于知识库按意思查找。计算在本机进行，文字不会上传。"/>}
    {asking==="removeMeaning" && <ConfirmDialog title="卸载文字含义模型？" confirmLabel="卸载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("removeMeaning")}
      description="知识库恢复为只按关键词查找。这台电脑上的其他账号也将无法使用它，已计算的数据保留。"/>}
    {asking==="installOcr" && ocr && <ConfirmDialog danger={false} title="下载图片文字模型？" confirmLabel="下载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("installOcr")}
      description={`从 Hugging Face 下载约 ${formatBytes(ocr.total)} 的 PP-OCRv6 模型和字表。识别在本机进行，图片不会上传。${s.builtin?"安装后会用它重新识别本机已有的图片，完成前原来的结果照常可以搜索。":""}`}/>}
    {asking==="installSpeech" && speech && <ConfirmDialog danger={false} title="下载语音识别模型？" confirmLabel="下载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("installSpeech")}
      description={`从 Hugging Face 下载约 ${formatBytes(speech.total)} 的 SenseVoice Small 模型。识别在本机进行，录音不会上传。转写时占用较多处理器，播放和使用电池时会暂停。`}/>}
    {asking==="removeOcr" && <ConfirmDialog title="卸载图片文字模型？" confirmLabel="卸载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("removeOcr")}
      description={(s.builtin?"之后改用 macOS 自带的识别。":"之后不再识别新图片里的文字。")+"这台电脑上的其他账号也将无法使用它，已识别的结果保留。"}/>}
    {asking==="removeSpeech" && <ConfirmDialog title="卸载语音识别模型？" confirmLabel="卸载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("removeSpeech")}
      description={"之后不再转写新的录音和影片。这台电脑上的其他账号也将无法使用它，已转写的结果保留。"}/>}
    {asking==="removeModel" && <ConfirmDialog title="卸载中文搜图模型？" confirmLabel="卸载" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("removeModel")}
      description="这台电脑上的其他账号也将无法使用它。已生成的索引会保留，再次使用需要重新下载。"/>}
    {asking==="clear" && <ConfirmDialog title="清除本机索引？" confirmLabel="清除" onClose={()=>setAsking(undefined)} onConfirm={()=>confirm("clear")}
      description="删除当前账号的索引、人工标签和分析进度，知识库需要重新分析后才能使用。模型、本机副本和云端文件不受影响。"/>}
  </>;
}

function position(hit:Hit) {
  return placeLabel(hit.key,hit) || (hit.track ? "媒体文字" : kinds[hit.kind]);
}

// 浏览和仅按条件筛选时，text 是状态码。只有 via 指明命中来源时才把 text 当作匹配内容。
function indexState(hit:Hit) {
  const state = hit.state ?? (!hit.via ? hit.text : "");
  return Object.hasOwn(states,state) ? states[state] : undefined;
}

const stateOf = (hit:Hit)=>hit.state ?? (!hit.via ? hit.text : "");
function resultSummary(hit:Hit) {
  // 正常完成和整页相同的「画面匹配」不逐行重复。
  if (hit.via) return hit.via==="clip" && !hit.group ? "" : hit.text;
  return (hit.state ?? hit.text)==="ready" ? "" : indexState(hit) ?? "";
}

function evidenceLabel(hit:Hit) {
  switch (hit.via) {
    case "text": return "正文匹配";
    case "path": return "文件名或路径";
    case "tag": return "媒体信息";
    case "label": return "人工标签";
    case "ocr": return "文字识别";
    case "speech": return "本机转写";
    case "tracks": return "内置字幕";
    case "assets": return hit.kind==="audio" ? "歌词" : "字幕";
    case "clip": return hit.group ? "相似图片分组" : "画面匹配";
    case "frames": return "视频画面";
    default: return "";
  }
}

const IndexStateText = ({state}:{state:string})=><span className="ix-index-state" data-state={state} title={stateHints[state]}>{states[state]}</span>;

const stateHints:Record<string,string> = {
  partial:"已分析的部分可以搜索", waiting:"文件保存到本机后继续分析", model:"在设置里安装需要的本机模型后继续分析",
  failed:"可在列表上方重试失败项", large:"存在本机的 PDF、Office、电子书和压缩包最大 200 MB，图片 32 MB，文本 8 MB。仍可按文件名搜索",
  unsupported:"格式不支持、已加密、已损坏，或没有可读取的文字。仍可按文件名搜索",
};

/** 标签逐个添加和移除，改动立即保存。 */
function LabelEditor({labels,onSave}:{labels:string[];onSave:(next:string[])=>Promise<boolean>}) {
  const [adding,setAdding] = useState(false), [draft,setDraft] = useState(""), [saving,setSaving] = useState(false);
  const save = async (next:string[])=>{
    if (saving) return;
    setSaving(true);
    const ok = await onSave(next);
    setSaving(false);
    if (ok) { setDraft(""); setAdding(false); }
  };
  // 一次可以输入多个，用逗号或顿号分隔。
  const add = ()=>{
    const next = [...new Set([...labels,...draft.split(/[,，、]/).map(x=>x.trim()).filter(Boolean)])];
    if (next.length===labels.length) { setDraft(""); setAdding(false); return; }
    void save(next);
  };
  return <div className="ix-labels" aria-busy={saving}>
    {labels.map(label=><span className="ix-label" key={label}><span>{label}</span>
      <button type="button" aria-label={"移除标签 "+label} title="移除标签" disabled={saving} onClick={()=>void save(labels.filter(x=>x!==label))}><Icon name="x" size={12}/></button></span>)}
    {adding ? <input autoFocus className="ix-label-input" aria-label="新标签" placeholder="输入标签，按回车添加" value={draft} readOnly={saving} maxLength={200}
        onChange={e=>setDraft(e.target.value)} onBlur={add}
        onKeyDown={e=>{
          if (e.nativeEvent.isComposing) return;
          if (e.key==="Enter") { e.preventDefault(); add(); }
          // 先收起输入框，不关闭弹框。
          else if (e.key==="Escape") { e.preventDefault(); e.stopPropagation(); setDraft(""); setAdding(false); }
        }}/>
      : <button type="button" className="ix-label-add" onClick={()=>setAdding(true)}><Icon name="plus" size={12}/>添加标签</button>}
  </div>;
}

type Match = {text:string;via:string;page?:number;line?:number;second?:number;chapter?:number};
/** 单个结果的详情，与文件页「文件信息」弹框同一套版式。 */
function IndexDetails({hit,query,icon,local,invoke,onOpen,onFolder,onSimilar,onAsk,onLabels,onClose}:{hit:Hit;query:string;icon:ReactNode;local?:LocalState;invoke:ReturnType<typeof useIndex>["invoke"];
  onOpen?:(place?:Match)=>void;onFolder:()=>void;onSimilar?:()=>void;onAsk?:()=>void;onLabels:(next:string[])=>Promise<boolean>;onClose:()=>void}) {
  // 同一个文件里的其他匹配位置。旧版外壳没有这个查询，只显示命中的一处。
  const [places,setPlaces] = useState<{total:number;items:Match[]}>();
  const searchable = !!query.trim() && !!hit.via && !["clip","frames"].includes(hit.via);
  useEffect(()=>{
    if (!searchable) return;
    let alive = true;
    void invoke("places",{hit,q:query.trim()}).then(value=>{ if (alive) setPlaces(value as {total:number;items:Match[]}); },()=>undefined);
    return ()=>{ alive = false; };
  },[invoke,searchable,hit.ref,query]);
  const listed = (places?.items.length ?? 0) > (hit.via==="path" || hit.via==="tag" || hit.via==="label" ? 0 : 1);
  const state = indexState(hit);
  const source = evidenceLabel(hit);
  const evidence = hit.via==="path" ? "/"+hit.key : hit.text;
  const location = position(hit);
  const origin = source+(location && location!==kinds[hit.kind] && location!=="媒体文字" ? " · "+location : "");
  // 画面匹配没有可引用的文字，只在详细信息里写明匹配方式。
  const quoted = !listed && !!source && !!evidence.trim() && hit.via!=="clip" && hit.via!=="frames";
  const about = [kinds[hit.kind],formatBytes(hit.size),hit.modified ? formatFileDate(hit.modified) : "",source && !quoted && !listed ? origin : ""].filter(Boolean);
  return <Modal className="dk-info-dialog ix-info-dialog" size="sm" initialFocus="dialog" title={source?"匹配详情":"文件详情"} onClose={onClose}>
    <div className="dk-ins-summary">
      <div className="dk-ins-cover">{icon}</div>
      <div><h3 className="dk-ins-name">{baseName(hit.key)}</h3>
        <p className="dk-ins-kind">{about.join(" · ")}</p>
        <p className="dk-ins-kind dk-ins-path">/{parentPath(hit.key)}</p></div>
    </div>
    <div className="dk-ins-tools">
      {onOpen && <InsTool icon="eye" label="打开原件" onClick={()=>onOpen()}/>}
      <InsTool icon="folder" label="所在文件夹" onClick={onFolder}/>
      {onSimilar && <InsTool icon="image" label="找相似图片" onClick={onSimilar}/>}
      {onAsk && <InsTool icon="sparkle" label="问助手" onClick={onAsk}/>}
    </div>
    {quoted && <section className="dk-ins-section">
      <h3>匹配内容<span>{origin}</span></h3>
      <p className="ix-quote"><Highlight text={evidence} query={query}/></p>
    </section>}
    {listed && <section className="dk-ins-section">
      <h3>文件里的匹配<span>{places!.total.toLocaleString()} 处</span></h3>
      <ul className="ix-places">{places!.items.map((item,i)=><li key={i}><button type="button" disabled={!onOpen} title="打开到这里" onClick={()=>onOpen?.(item)}>
        <span>{placeLabel(hit.key,item) || evidenceLabel({...hit,via:item.via})}</span><p><Highlight text={item.text} query={query}/></p></button></li>)}</ul>
      {places!.total>places!.items.length && <p className="ix-places-more">只列出前 {places!.items.length} 处，打开文件后可以继续查找。</p>}
    </section>}
    <div className="dk-ins-card">
      {local && <LocalCard entry={entryOf(hit)} state={local}/>}
      {state && <div className="dk-ins-row">
        <Icon name="searchLocal" size={16}/>
        <div><strong>智能索引</strong><p>{stateHints[stateOf(hit)] ?? "内容可以搜索"}</p></div>
        <div className="dk-ins-row-end"><IndexStateText state={stateOf(hit)}/></div>
      </div>}
      <div className="dk-ins-row">
        <Icon name="tag" size={16}/>
        <div><strong>标签</strong><LabelEditor key={hit.ref} labels={hit.labels ?? []} onSave={onLabels}/></div>
      </div>
    </div>
  </Modal>;
}

const kindIcons:Record<string,IconName> = {image:"image",text:"code",pdf:"file",document:"fileText",spreadsheet:"gridView",presentation:"monitor",epub:"book",snapshot:"globe",archive:"archive",audio:"audio",video:"video"};
const stateIcons:Record<string,IconName> = {ready:"checkCircle",partial:"adjustments",waiting:"clock",model:"download",failed:"alert",large:"archive",unsupported:"file"};

/** 一行筛选里的下拉：未选时显示名称，选中后显示取值并换成强调色。 */
function FilterMenu({label,all,value,options,onChange}:{label:string;all:string;value:string;options:{value:string;label:string;icon:IconName}[];onChange:(value:string)=>void}) {
  const chosen = options.find(o=>o.value===value);
  return <Menu label={label} align="start" className={`ix-filter${chosen?" is-on":""}`} items={[
    {label:all,icon:"list",checked:!chosen,onSelect:()=>onChange("")},
    ...options.map((o,i)=>({label:o.label,icon:o.icon,checked:o.value===value,divider:i===0,onSelect:()=>onChange(o.value)})),
  ]}><span>{chosen?.label ?? label}</span><Icon name="chevronDown" size={13}/></Menu>;
}

function SaveFolderDialog({onSave,onClose}:{onSave:(name:string)=>Promise<void>;onClose:()=>void}) {
  const [name,setName] = useState("");
  return <ConfirmDialog danger={false} title="保存为智能文件夹" confirmLabel="保存" onClose={onClose}
    description="保存当前的搜索词和筛选条件，以后可以直接打开。只保存在这台电脑上。"
    onConfirm={async ()=>{
      if (!name.trim()) { toast.error("请输入名称"); return; }
      try { await onSave(name.trim()); onClose(); } catch (e) { toast.error(explain(e)); }
    }}>
    <input className="input" aria-label="智能文件夹名称" placeholder="名称，如：待付款合同" maxLength={48} value={name} onChange={e=>setName(e.target.value)}/>
  </ConfirmDialog>;
}

/** 从文件页或命令面板带来的查询：在某个文件夹里搜索、找与某张图片相似的，或接着搜索输入的词。nonce 变化时应用一次。 */
export type IndexRequest = {nonce:number;root?:string;similar?:string;q?:string};
/** 时间筛选记的是天数，保存成智能文件夹后每次打开都按当时计算。 */
const periods:Record<string,string> = {"7":"最近 7 天","30":"最近 30 天","90":"最近 3 个月","365":"最近一年"};
const sorts:Record<string,{label:string;value:NonNullable<SortState>}> = {
  "time-desc":{label:"最近修改",value:{key:"time",desc:true}}, "time-asc":{label:"最早修改",value:{key:"time",desc:false}},
  "name-asc":{label:"名称",value:{key:"name",desc:false}}, "size-desc":{label:"从大到小",value:{key:"size",desc:true}}, "size-asc":{label:"从小到大",value:{key:"size",desc:false}},
};
export function IndexPage({session,request,toolsHost,onStats,onOpenFolder,onAsk}:{session:api.Session;request?:IndexRequest;toolsHost:HTMLElement|null;onStats:(text:string)=>void;onOpenFolder:(key:string)=>void;onAsk?:(entries:Entry[])=>void}) {
  const {status,error,run,invoke,refresh} = useIndex(session);
  const preview = usePreview(), online = useOnline();
  const [root,setRoot] = useState(request?.root ?? "");
  const [query,setQuery] = useState(request?.q ?? ""), [kind,setKind] = useState(""), [filter,setFilter] = useState("");
  const [similar,setSimilar] = useState(request?.similar ?? ""); const [groups,setGroups] = useState(false); const [tag,setTag] = useState(""), [mode,setMode] = useState("text");
  const [days,setDays] = useState(""), [sort,setSort] = useState<SortState>(null);
  const sortable = supportsQuickSearch && mode!=="image" && !similar && !groups;
  const [result,setResult] = useState<Results>(), [failure,setFailure] = useState(""), [loading,setLoading] = useState(false);
  const [chosen,setChosen] = useState<Hit>();
  const applied = useRef(request?.nonce);
  useEffect(()=>{
    if (!request || applied.current===request.nonce) return;
    applied.current = request.nonce;
    setQuery(request.q ?? "");setKind("");setFilter("");setTag("");setDays("");setGroups(false);setMode("text");
    setRoot(request.root ?? "");setSimilar(request.similar ?? "");
  },[request]);
  const imageReady = mode!=="image" || !!similar || status?.models.ready!==false;
  const [showStatus,setShowStatus] = useState(false), [savingFolder,setSavingFolder] = useState(false);
  const page = useRef<HTMLDivElement>(null);
  const debounce = useRef<number>();
  const generation = useRef(0);
  const covers = useMemo(()=>indexCovers(invoke),[invoke,online]);
  useIndexBackfill(covers,online && !!status?.policy);
  useEffect(()=>{
    const off = onIndexReset?.(()=>covers.close());
    return ()=>{ off?.(); covers.close(); };
  },[covers]);
  const configure = ()=>void appSettings?.open("index");
  const enabled = !!status?.policy;
  const filtered = !!(root || kind || tag || filter || groups || days);
  const {pageSize,changePageSize,sizes} = usePageSize("tessera:task-page:index");
  /** 读取一页。prev 为正在翻看的结果：沿用它的快照，翻页期间顺序不变；快照过期时按同样条件重新查询这一页。 */
  const search = useCallback(async (number=1, prev?:Results, expanded=prev?.expanded)=>{
    window.clearTimeout(debounce.current);
    const id = ++generation.current;
    setLoading(true);setFailure("");
    const read = async (number:number, snapshot?:string):Promise<Results>=>{
      const start = (number-1)*pageSize, end = start+pageSize, hits:Hit[] = [];
      let data:Results | undefined, offset = start;
      // 旧外壳不认识 limit，每次最多给 30 项。
      do {
        data = await invoke("search",{q:query.trim(),root,semantic:mode==="image",kind:mode==="image"?"image":kind,filter,similar,snapshot:data?.snapshot ?? snapshot,offset,limit:end-offset,groups,tag,
          since:days ? Math.floor(Date.now()/1000)-Number(days)*86400 : undefined,sort:sortable ? sort?.key : undefined,desc:sort?.desc,split:true,maybe:expanded}) as Results;
        hits.push(...data.hits);
        if (data.next != null && data.next<=offset) throw new Error("搜索已过期，请重新查询");
        offset = data.next ?? end;
      } while (offset<end && id===generation.current);
      const total = countOf({...data,expanded});
      // 结果变少，原来的页码已经不存在。
      if (!hits.length && number>1 && total!==undefined && total<=start) return read(Math.max(1,Math.ceil(total/pageSize)),data.snapshot);
      return {...data,hits,number,expanded};
    };
    try {
      const data = await read(number,prev?.snapshot).catch(e=>{ if (prev && id===generation.current && explain(e).includes("已过期")) return read(number); throw e; });
      if (id===generation.current) setResult(data);
    } catch(e){if(id===generation.current){setFailure(explain(e));if(!prev)setResult(undefined);}}
    finally {if(id===generation.current)setLoading(false);}
  },[invoke,query,mode,kind,filter,similar,root,groups,tag,days,sort,sortable,pageSize]);
  useEffect(()=>{
    // 上一次的结果先留着并变淡，新结果到了再换，避免每输入一个字就闪一下空白。
    setChosen(undefined);setFailure("");
    if(!enabled || !imageReady){setResult(undefined);setLoading(false);return;}
    setLoading(true);
    debounce.current = window.setTimeout(()=>void search(),250);
    return ()=>{generation.current++;window.clearTimeout(debounce.current);void invoke("cancelSearch").catch(()=>undefined);};
  },[search,enabled,online,invoke,imageReady]);
  // 索引在后台更新后悄悄换上新结果；往下滚动过或打开了详情时不打断。
  const stamp = `${status?.progress?.last ?? 0}|${status?.delta?.last ?? 0}`, shown = useRef(stamp);
  useEffect(()=>{
    if (shown.current===stamp || !result || loading || chosen || !imageReady) return;
    shown.current = stamp;
    if ((page.current?.closest<HTMLElement>(".dk-content")?.scrollTop ?? 0) < 40) void search(result.number);
  },[stamp,result,loading,chosen,imageReady,search]);
  // 换了搜索方式，旧结果没有参考价值。
  useEffect(()=>setResult(undefined),[mode,similar,groups]);
  const files = useMemo(()=>(result?.hits ?? []).map(entryOf),[result?.hits]), local = useLocalStates(files);
  useEffect(()=>onIndexReset?.(()=>{generation.current++;setResult(undefined);setChosen(undefined);setQuery("");setSimilar("");setRoot("");}),[]);
  useEffect(()=>{onStats(!enabled?"智能索引未开启":result && (query.trim() || similar || filtered) ? `${(result.clear ?? result.hits.length).toLocaleString()} 项结果` : `本机索引 · ${formatBytes(status!.bytes)}`);},[onStats,enabled,status?.bytes,result?.clear,result?.hits.length,query,similar,filtered]);
  const open = async (hit:Hit, place?:Match)=>{
    try {
      if (!online || result?.offline) { setChosen(hit); return; }
      if (!await invoke("verify",hit)) throw new Error("版本已变更，请更新索引");
      const {page,line,second,chapter} = place ?? hit;
      await openSource(preview,{path:hit.key,etag:hit.etag,page,line,second,chapter});
    }catch(e){toast.error(explain(e));}
  };
  const saveLabels = async (hit:Hit,labels:string[])=>{
    try {
      const saved = await invoke("tag",{hit,labels}) as string[];
      const apply = (h:Hit)=>h.key===hit.key ? {...h,labels:saved} : h;
      setChosen(v=>v && apply(v));
      setResult(v=>v && {...v,hits:v.hits.map(apply)});
      return true;
    } catch(e) { toast.error(explain(e)); return false; }
  };
  if(error&&!status)return <EmptyState icon="alert" title="索引暂不可用" description={error}/>;
  if(!status)return <p role="status">正在读取本机索引…</p>;
  if(!enabled)return <EmptyState icon="search" title="在这台电脑上搜索文件内容"
    description="选择普通目录，按正文、字幕和画面查找文件。索引加密保存在本机，默认不下载云端原件。"
    action={<Button variant="primary" icon="settings" onClick={configure}>设置智能索引</Button>}/>;
  const clearFilters = ()=>{ setRoot("");setKind("");setTag("");setFilter("");setDays("");setGroups(false); };
  const openFolder = (item:NonNullable<Status["saved"]>[number])=>{
    const q = item.query, text = (key:string)=>String(q[key] ?? "");
    setSimilar("");setMode(q.semantic===true?"image":"text");setQuery(text("q"));setTag(text("tag"));setRoot(text("root"));setKind(text("kind"));setFilter(text("filter"));setDays(text("days"));setGroups(q.groups===true);
  };
  const folders:MenuItem[] = [
    ...(status.saved ?? []).map(item=>({label:item.name,icon:"folder" as const,onSelect:()=>openFolder(item)})),
    {label:"保存当前条件…",icon:"plus",divider:!!status.saved?.length,disabled:!filtered && !query.trim(),restoreFocusOnSelect:true,onSelect:()=>setSavingFolder(true)},
    ...(status.saved?.length ? [{label:"删除智能文件夹",icon:"trash" as const,onSelect:()=>undefined,children:status.saved.map(item=>({label:item.name,icon:"folder" as const,danger:true,
      onSelect:()=>void run("deleteSearch",item.id)}))}] : []),
  ];
  const {title:statusTitle,attention,covered} = indexSummary(status);
  const findSimilar = (key:string)=>{ setQuery("");setKind("");setFilter("");setTag("");setDays("");setGroups(false);setSimilar(key);setChosen(undefined); };
  const redo = async (hit:Hit)=>{
    try {
      const {again,paused} = await invoke("redo",hit.key) as {again:number;paused?:boolean};
      if (again) toast.success(paused ? "已加入队列，继续分析后处理" : "正在重新分析"); else toast.info("这个文件没有需要重做的分析");
      await refresh();
    } catch(e) { toast.error(explain(e)); }
  };
  const offline = !online || !!result?.offline;
  const ask = onAsk && ((entries:Entry[])=>onAsk(entries));
  const menu = (h:Hit)=>fileActions(h,{online:!offline,local,onOpen:()=>void open(h),onFolder:onOpenFolder,onAsk:ask,onSimilar:findSimilar,
    onRedo:["failed","unsupported","partial"].includes(h.state ?? "") ? ()=>void redo(h) : undefined,
    detail:{label:evidenceLabel(h)?"查看匹配依据":"查看文件详情",run:()=>setChosen(h)}});
  const icon = (h:Hit,size:"row"|"large")=><IndexIcon hit={h} size={size} snapshot={result!.snapshot} covers={covers} offline={offline}/>;
  const row = (h:Hit):TaskRow=>{
    const summary = resultSummary(h), quoted = !!h.via && !["clip","path"].includes(h.via) && !!summary;
    return {
      key:h.ref,name:baseName(h.key),label:<Highlight text={baseName(h.key)} query={h.via==="path"?query:""}/>,icon:icon(h,"row"),
      sub:quoted ? <Highlight text={lead(summary,query)} query={query}/> : undefined,runner:states[stateOf(h)] ? <IndexStateText state={stateOf(h)}/> : undefined,
      title:["/"+h.key,summary].filter(Boolean).join("\n"),status:position(h),size:formatBytes(h.size),place:"/"+parentPath(h.key),time:h.modified ? formatFileDate(h.modified) : "",
      badge:localAvailable ? <LocalBadge state={local[h.key]}/> : undefined,
      pinActions:true,more:true,menu:()=>menu(h),onOpen:()=>void open(h),actions:<RowAction icon="info" label={evidenceLabel(h)?"查看匹配依据":"查看文件详情"} onClick={()=>setChosen(h)}/>
    };
  };
  const hits = result?.hits ?? [], sure = hits.filter(h=>!h.maybe), unsure = hits.filter(h=>h.maybe), maybe = result?.maybe ?? 0;
  // 等待本机内容的文件保存到本机后会自动分析，批量保留就是让它们进入索引的办法。
  const target = (h:Hit)=>({path:h.key,etag:h.etag,size:h.size}), cloud = (h:Hit)=>(local[h.key]?.state ?? "cloud")==="cloud";
  const batch = localStore ? batchActions(hits,h=>h.ref,[
    {label:"下载",icon:"download",limit:200,accepts:()=>!!transfers && !offline,apply:async items=>{ await transfers!.download(items.map(target)); }},
    {label:"保留在本机",icon:"hardDrive",limit:200,accepts:h=>local[h.key]?.state!=="pinned",apply:async items=>{ await localStore!.keep(items.map(target)); }},
    {label:"移除本机副本",icon:"cloud",limit:200,accepts:h=>!cloud(h),apply:async items=>{ await localStore!.remove(items.map(target)); }},
  ]) : [];
  const columns = {status:hits.some(h=>h.via) ? "匹配位置" : "类型",size:"大小",runner:"索引状态",place:"所在目录",time:hits.some(h=>h.modified) ? "修改时间" : ""},
    sorting = {value:sortable ? sort : null,columns:(sortable ? ["name","size","time"] : []) as SortColumn[],onChange:setSort};
  const results = (hits:Hit[],label:string,scope:string)=>
    <TaskTable sorting={sorting} batch={batch} scope={[result?.snapshot,result?.number,scope].join()} label={label} rows={hits.map(row)} columns={columns}/>;
  // 从文件页带来的文件夹不一定在分析范围里。
  const roots = status.policy!.roots, places = root && !roots.includes(root) ? [root,...roots] : roots;
  const outside = !!root && !roots.some(r=>root.startsWith(r) || r.startsWith(root)) || !!root && status.policy!.exclude.some(x=>root.startsWith(x));
  const pending = loading && !!result, visualQuery = mode==="image" && !!query.trim();
  return <div className="ix-page" ref={page}>
    {toolsHost && createPortal(<>
      <button type="button" className="dk-tool" aria-label="索引设置" title="索引设置" onClick={configure}><Icon name="settings" size={16}/></button>
    </>,toolsHost)}
    <div className="ix-search-hero"><div className="ix-mode"><Segmented label="搜索模式" value={mode} onChange={v=>{setSimilar("");setMode(v);setKind("");}} options={[{value:"text",label:"全文"},{value:"image",label:"中文搜图"}]}/></div><SearchInput value={query} label="搜索索引内容" placeholder={mode==="image"?"描述画面，如海边日落":"搜索正文、字幕或文件名，多个词用空格隔开"} onChange={v=>{setSimilar("");setQuery(v);}} onClear={()=>setQuery("")} onSubmit={()=>void search()}/></div>
    <div className="ix-filters" role="group" aria-label="筛选">
      {mode!=="image" && !similar && <FilterMenu label="文件类型" all="全部类型" value={kind} onChange={setKind} options={Object.entries(kinds).map(([value,label])=>({value,label,icon:kindIcons[value]}))}/>}
      {(places.length>1 || !!root) && <FilterMenu label="目录" all="全部目录" value={root} onChange={v=>{setRoot(v);setSimilar("");}} options={places.map(r=>({value:r,label:"/"+r,icon:"folder"}))}/>}
      {supportsQuickSearch && <FilterMenu label="修改时间" all="任何时间" value={days} onChange={setDays} options={Object.entries(periods).map(([value,label])=>({value,label,icon:"clock"}))}/>}
      <FilterMenu label="分析状态" all="全部状态" value={filter} onChange={setFilter} options={Object.entries(states).map(([value,label])=>({value,label,icon:stateIcons[value]}))}/>
      <label className={`ix-filter-tag${tag?" is-on":""}`}><Icon name="tag" size={13}/><input aria-label="人工标签" placeholder="标签" value={tag} onChange={e=>setTag(e.target.value)}/></label>
      {(!kind || kind==="image") && !similar && <button type="button" className={`ix-filter${groups?" is-on":""}`} aria-pressed={groups} title="把相似的图片归为一组" onClick={()=>setGroups(v=>!v)}><span>相似分组</span></button>}
      {filtered && <button type="button" className="ix-filter ix-filter-clear" onClick={clearFilters}><Icon name="x" size={13}/><span>清除</span></button>}
      <div className="ix-filters-end">
        {/* 平时点表头排序；窄窗口收起了大小与时间列，改用这个菜单。 */}
        {sortable && <span className="ix-sort"><FilterMenu label="排序" all={query.trim() ? "相关程度" : "默认排序"} value={sort ? `${sort.key}-${sort.desc?"desc":"asc"}` : ""} onChange={value=>setSort(sorts[value]?.value ?? null)}
          options={Object.entries(sorts).map(([value,{label}])=>({value,label,icon:"list"}))}/></span>}
        <Menu label="智能文件夹" className="ix-filter" items={folders}><Icon name="bookmark" size={13}/><span>智能文件夹</span><Icon name="chevronDown" size={13}/></Menu>
        <button type="button" className="ix-filter ix-status" aria-expanded={showStatus || attention} title="查看索引状态" onClick={()=>setShowStatus(v=>!v)}>
          {status.busy ? <span className="spinner" aria-hidden="true"/> : <i data-attention={attention || !!status.counts.failed || undefined}/>}<span>{status.busy?statusTitle:covered}</span></button>
      </div>
    </div>
    {(showStatus || attention) && <Summary status={status} run={run}/>}
    {similar && <div className="ix-similar"><Icon name="image" size={15}/><span>与「{baseName(similar)}」相似的图片</span>
      <Button icon="x" size="sm" variant="ghost" onClick={()=>setSimilar("")}>退出</Button></div>}
    {result?.offline && <Notice>仅显示副本仍完整的普通文件，离线期间无法核对云端变化。</Notice>}
    <span className="sr-only" role="status">{loading?"查询中…":result?`已显示 ${result.hits.length} 项结果`:""}</span>
    {!imageReady && <EmptyState icon="image" title="用一句话找图片" description={status.models.busy ? "正在下载中文搜图模型，完成后就能使用。" : "描述画面内容就能找到图片，需要先下载约 721 MiB 的本机模型。图片不会上传。"}
      action={<Button variant="primary" icon={status.models.busy?"settings":"download"} onClick={configure}>{status.models.busy?"查看进度":"前往下载"}</Button>}/>}
    {failure && <Notice tone="warning"><p>{failure}</p>{result && <Button size="sm" onClick={()=>void search(result.number,result)}>重试</Button>}</Notice>}
    {outside && <Notice tone="warning"><p>「{baseName(root.replace(/\/$/,""))}」不在智能索引的分析目录里，还不能搜索其中的内容。</p><Button size="sm" onClick={configure}>前往设置</Button></Notice>}
    {imageReady && !result && loading && <div className="ix-loading" role="status"><span className="spinner" aria-hidden="true"/>{visualQuery?"正在比对画面…":"正在查询…"}</div>}
    {imageReady && result && <div className="ix-results" data-quoted={hits.some(h=>h.via && !["clip","path"].includes(h.via)) || undefined} aria-busy={pending || undefined}>
      {(sure.length>0 || !maybe) && <div className="dk-transfer-section">{sure.length ? results(sure,"内容搜索结果","")
        : !failure && !outside && <EmptyState icon="search" title={visualQuery ? "没有找到符合描述的图片" : "已分析范围内没有匹配结果"}
          description={status.busy ? "仍在分析，完成的文件会陆续出现。" : visualQuery ? "可以换一种说法，或把画面描述得具体一些。" : filtered ? "可以清除筛选再试，尚未分析的文件不会出现。" : "可以减少关键词再试。尚未分析的文件只能按文件名搜索。"}
          action={filtered ? <Button size="sm" onClick={clearFilters}>清除筛选</Button> : undefined}/>}</div>}
      {maybe>0 && result.next==null && !result.expanded && <div className="ix-maybe">
        <span>{sure.length ? `另有 ${maybe} 项可能相关，把握不大` : `没有找到明确符合的图片，有 ${maybe} 项可能相关`}</span>
        <Button size="sm" icon="chevronDown" disabled={loading} onClick={()=>void search(Math.floor((result.clear ?? 0)/pageSize)+1,result,true)}>显示</Button></div>}
      {unsure.length>0 && <div className="dk-transfer-section"><h3 className="ix-maybe-title">可能相关<small>画面与描述不完全相符，按接近程度排列</small></h3>{results(unsure,"可能相关的图片","maybe")}</div>}
    </div>}
    {imageReady && result && (()=>{
      const total = countOf(result), turn = (number:number)=>void search(number,result);
      return <TaskPagination number={result.number} hasPrevious={result.number>1} hasNext={total===undefined ? result.next!=null : result.number*pageSize<total}
        previous={()=>turn(result.number-1)} next={()=>turn(result.number+1)} goto={total===undefined ? undefined : turn} loading={loading}
        total={total} pageSize={pageSize} changePageSize={changePageSize} sizes={sizes}/>;
    })()}
    {savingFolder && <SaveFolderDialog onClose={()=>setSavingFolder(false)} onSave={async name=>{
      await invoke("saveSearch",{name,query:{q:query.trim(),root,kind,filter,tag,days,groups,semantic:mode==="image"}}); await refresh();
    }}/>}
    {chosen && result && <IndexDetails key={chosen.ref} hit={chosen} query={query} invoke={invoke} onClose={()=>setChosen(undefined)}
      icon={icon(chosen,"large")} local={localAvailable ? local[chosen.key] ?? {state:"cloud"} : undefined}
      onAsk={ask && !offline ? ()=>{setChosen(undefined);ask([entryOf(chosen)]);} : undefined}
      onOpen={!offline ? place=>{void open(chosen,place);setChosen(undefined);} : undefined}
      onFolder={()=>onOpenFolder(parentPath(chosen.key))}
      onSimilar={chosen.kind==="image" ? ()=>findSimilar(chosen.key) : undefined}
      onLabels={next=>saveLabels(chosen,next)}/>}
  </div>;
}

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
    const check = () => void smartIndex!({op:"status",csrf:session.csrf_token,bucket})
      .then(value => { if (alive) setEnabled((value as Status).policy?.playback === true); }, () => { if (alive) setEnabled(false); });
    check();
    const timer = window.setInterval(check, 120_000);
    const off = onIndexReset?.(() => { setEnabled(false); window.setTimeout(check, 1000); });
    return ()=>{ alive = false; window.clearInterval(timer); off?.(); };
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
