/** 设置窗口的智能索引分区 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { LoadingState, Button, Checkbox, ConfirmDialog, Icon, IconButton, Modal, Notice, Segmented, Switch, formatBytes, toast, type IconName } from "../ui";
import { FolderPicker } from "../user/folders";
import { isMac, onIndexReset, smartIndexEnable, supportsIndexConfirm, supportsIndexMetrics, supportsKnowledge } from "./native";
import { explain } from "./index-info";
import { kinds, useIndex, Summary, useSmartIndexEnabled, kindIcons, type Policy, type ModelState, type Dependency, type Status } from "./smart-index";

type Estimate = {available:number;scanned:number;eligible:number;extraBytes:number;model:number;unsupported:number};
const blank:Policy = {roots:[],exclude:[],kinds:Object.keys(kinds),threads:4,cap:2048,assets:false,battery:false,localVideo:false,playback:false,ocr:false,speech:false,offline:false};

const costs:[IconName,string,string][] = [
  ["gauge","占用 CPU 和内存","分析图片和语音时约用 0.5–1.2 GB 内存，会更耗电、更热。使用电池、播放视频或设备过热时默认暂停，听音乐不影响。"],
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
  if (enabled === null) return <LoadingState label="正在读取设置…" />;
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

// 目录均以斜杠结尾。库自身已经排除的子树不受全局排除项影响。
function intersections(base:Dependency,paths:string[],exclude:string[]=[]) {
  return base.folders.flatMap(folder=>paths.flatMap(path=>{
    const common = folder.startsWith(path) ? folder : path.startsWith(folder) ? path : undefined;
    return common!==undefined && !within(common,base.exclude ?? []) && !within(common,exclude) ? [common] : [];
  }));
}
const overlaps = (base:Dependency,path:string)=>intersections(base,[path]).length>0;
const libraryNames = (bases:Dependency[])=>bases.map(b=>"「"+b.name+"」").join("、");
function ScopeImpact({previous,policy:p,bases}:{previous?:Policy;policy:Policy;bases:Dependency[]}) {
  if (!previous) return null;
  const removed = previous.roots.filter(r=>!within(r,p.roots));
  const excluded = p.exclude.filter(r=>!within(r,previous.exclude) && p.roots.some(root=>root.startsWith(r) || r.startsWith(root)));
  const types = previous.kinds.filter(k=>!p.kinds.includes(k)).map(k=>kinds[k] ?? k);
  const lost = dropped(previous,p);
  const related = bases.filter(base=>intersections(base,previous.roots,previous.exclude).some(path=>
    types.length || lost.length || !within(path,p.roots) || excluded.some(r=>overlaps(base,r) && (path.startsWith(r) || r.startsWith(path)))));
  const shrink = removed.length || excluded.length || types.length;
  if (!shrink && !lost.length) return null;
  return <Notice tone="warning"><div className="ix-impact">
    {shrink ? <p>移出范围的文件将清除索引和人工标签。仍在范围内的结果会保留，原件不受影响。</p> : null}
    {types.length>0 && <p>移除类型 · {types.join("、")}</p>}
    {lost.length>0 && <p>关闭后会清除{lost.join("、")}的识别结果，重新开启时需要再次分析。</p>}
    {related.length>0 && <p>可能影响 {libraryNames(related)}</p>}
  </div></Notice>;
}

function ResourceUsage({status:s,policy:p}:{status:Status;policy:Policy}) {
  const cap = p.cap*1024**2;
  const models = [s.models,s.meaning,s.ocr,s.speech].reduce((sum,m)=>sum+(m?.ready ? m.total : m?.bytes ?? 0),0);
  return <div className="ix-scope ix-usage">
    <div className="ix-between"><strong>索引占用 {formatBytes(s.bytes)} / {formatBytes(cap)}</strong>
      <span>模型约 {formatBytes(models)} · {p.threads} 个推理线程</span></div>
    <progress aria-label="索引空间使用量" value={Math.min(s.bytes,cap)} max={cap}/>
    {s.bytes>=cap && <p>已达到所选上限。提高上限或缩小分析范围后再继续。</p>}
    {s.busy && <small role="status">{s.remainingSeconds ? "剩余时间按本轮处理速度估算，仅包含当前阶段。"
      : !s.dependencies ? "当前桌面版本不提供剩余时间。" : s.mode==="delta" || s.progress?.trial ? "总量未知，暂时无法估时。"
      : s.mode==="meaning" ? "正在采样含义分析速度。" : "正在采样。估时需要当前目录的估算或完整核对记录。"}</small>}
  </div>;
}

/** 开始分析前核对范围。已有索引时，只在范围变化或会删除识别结果时出现，并说明会清除什么。 */
function ScopeDialog({policy:p,previous,bases,trial,onConfirm,onClose}:{policy:Policy;bases:Dependency[];previous?:Policy;trial:boolean;onConfirm:()=>Promise<void>;onClose:()=>void}) {
  const [busy,setBusy] = useState(false);
  const fetching = bases.filter(b=>b.origin==="fetch" && intersections(b,p.roots,p.exclude).length>0);
  const notes:[IconName,string][] = [
    ["lock","索引加密保存在这台电脑上"],
    ...(fetching.length ? [["download",`${libraryNames(fetching)}设为自动下载，缺少的文件会下载到内存里分析，不保留原件`] as [IconName,string]] : []),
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
    <ScopeImpact previous={previous} policy={p} bases={bases}/>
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

type Timing = {success:number;failed:number;cancelled:number;samples:number;p95Ms?:number};
type Metrics = {
  queue:{sinceFullMs?:number;oldestMs?:number;paths:number;fullPending:boolean;stale:number;reuse:number;interrupted:number;resets:number;processed:number;reused:number};
  search:Timing;knowledge:Timing;manifest:Timing;assistant:Timing;
  answers:{verified:number;insufficient:number};
  retry:{scheduled:number;due:number;stopped:number;nextMs?:number};
  reasons:Record<string,number>;
  transfer:{requests:number;bytes:number;failures:number;delayed:number;localHits:number;localMisses:number};
  meaning:{total:number;done:number;failed:number};
  vectors:{total:number;compared:number;loadMs:number;streamed:boolean};
};
const elapsed=(ms?:number)=>ms===undefined ? "暂无记录" : ms<60_000 ? "不足 1 分钟" : ms<3600_000
  ? Math.floor(ms/60_000)+" 分钟" : ms<86400_000 ? Math.floor(ms/3600_000)+" 小时" : Math.floor(ms/86400_000)+" 天";
const latency=(t:Timing)=>t.samples ? `${t.p95Ms} ms · ${t.samples} 次` : "尚无样本";
const failures=(bad:number,total:number)=>total ? `${bad} / ${total} · ${(100*bad/total).toFixed(1)}%` : "尚无样本";

function Diagnostics({invoke}:{invoke:ReturnType<typeof useIndex>["invoke"]}) {
  const [data,setData]=useState<Metrics>(),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const refresh=async()=>{
    setBusy(true);setError("");
    try {
      const value=await invoke("metrics") as Metrics;
      if (!value?.queue) throw new Error("当前没有可用的索引记录");
      setData(value);
    } catch(reason) { setData(undefined);setError(explain(reason)); }
    finally { setBusy(false); }
  };
  const rows=()=>{
    if (!data) return null;
    const {queue:q,search,knowledge,manifest,assistant,answers,retry,transfer,meaning,vectors}=data;
    const reasons=Object.entries({network:"网络",changed:"版本变化",access:"权限",limit:"上限",recognition:"识别",analysis:"解析"})
      .filter(([key])=>data.reasons[key]).map(([key,label])=>label+" "+data.reasons[key]);
    const facts:[string,string][]=[
      ["距上次完整核对",elapsed(q.sinceFullMs)],
      ["待核对",q.paths || q.fullPending ? [q.fullPending && "完整目录",q.paths && q.paths+" 条路径",q.oldestMs!==undefined && "已等 "+elapsed(q.oldestMs)].filter(Boolean).join(" · ") : "无"],
      ["分析与复用",`新分析 ${q.processed} · 复用 ${q.reused}`],
      ["自动重试",`计划 ${retry.scheduled} · 已到期 ${retry.due} · 已停止 ${retry.stopped}`],
      ["本次分析异常",reasons.join(" · ") || "无"],
      ["恢复情况",`中断 ${q.interrupted} 次 · 游标重置 ${q.resets} 次`],
      ["索引首屏 P95",latency(search)],["知识库查找 P95",latency(knowledge)],["清单请求 P95",latency(manifest)],
      ["查询核验",`复用排序 ${q.reuse} 次 · 过滤失效项 ${q.stale} 个`],
      ["本机原件读取",`命中 ${transfer.localHits} 次 · 未命中 ${transfer.localMisses} 次`],
      ["按需下载",`${formatBytes(transfer.bytes)} · ${transfer.requests} 次 · 失败 ${transfer.failures} 次 · 降速 ${transfer.delayed} 次`],
      ["最近一批含义分析",meaning.total ? `${meaning.done} / ${meaning.total} 份 · 失败 ${meaning.failed} 份` : "暂无记录"],
      ["最近一次语义检索",vectors.total ? `比较 ${vectors.compared} / ${vectors.total} 段 · 加载 ${vectors.loadMs} ms` : "暂无记录"],
      ["助手知识库工具失败",failures(assistant.failed,assistant.success+assistant.failed)],
      ["严格回答依据不足",failures(answers.insufficient,answers.verified+answers.insufficient)],
    ];
    return <dl>{facts.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
  };
  return <details className="dk-settings-group ix-metrics" onToggle={e=>{if(e.currentTarget.open)void refresh();}}>
    <summary>运行诊断</summary>
    <div className="ix-between"><small>本机统计，打开时读取。P95 表示最近最多 128 次成功请求中，95% 的耗时不超过此值。</small>
      <Button size="sm" loading={busy} onClick={()=>void refresh()}>刷新</Button></div>
    {error && <Notice tone="warning">{error}</Notice>}
    {rows()}
    <small>查询耗时包含清单核验，不含输入等待和页面绘制。运行计数随索引进程重启而重置，严格回答只统计本机收到的核验结果。</small>
  </details>;
}

function IndexSettingsBody({session}:{session:api.Session}) {
  const {status:s,error,run,invoke} = useIndex(session,true);
  // 切换设置分区会卸下这一页：未保存的更改留到回来时继续。
  const [draft,keepDraft]=useState<Policy|undefined>(()=>drafts.get(session.bucket_id ?? 0));
  const setDraft=(next?:Policy)=>{ if (next) drafts.set(session.bucket_id ?? 0,next); else drafts.delete(session.bucket_id ?? 0); keepDraft(next); };
  const [pick,setPick]=useState<"roots"|"exclude">();
  const [folder,setFolder]=useState("");
  const [estimate,setEstimate]=useState<Estimate>();
  const [checking,setChecking]=useState(false);
  const [asking,setAsking]=useState<Ask>();
  const [applying,setApplying] = useState("");
  const [legacyBases,setLegacyBases] = useState<Dependency[]>();
  const needsLegacy = !!s && !s.dependencies && supportsKnowledge;
  useEffect(()=>{
    if (!needsLegacy) return;
    let live = true;
    void invoke("knowledge").then(value=>{ if (live) setLegacyBases((value as {bases:Dependency[]}).bases); },
      ()=>{ if (live) setLegacyBases(undefined); });
    return ()=>{live=false;};
  },[needsLegacy,asking,invoke]);
  const bases = s?.dependencies ?? legacyBases ?? [];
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
  if (!s) return error ? <Notice tone="warning">{error}</Notice> : <LoadingState label="正在读取索引配置…" />;
  return <>
    {error && <Notice tone="warning">{error}</Notice>}
    <Summary status={s} run={run} />
    {dirty && <ScopeImpact policy={p} previous={saved} bases={bases}/>}
    {needsLegacy && !legacyBases && <p className="kb-muted">暂未取得知识库关联信息。</p>}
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
            {bases.some(b=>overlaps(b,r)) && <small className="ix-dependency">{key==="roots" ? "关联" : "排除范围涉及"} {libraryNames(bases.filter(b=>overlaps(b,r)))}</small>}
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
        <ResourceUsage status={s} policy={p}/>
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
      {supportsIndexMetrics && <Diagnostics invoke={invoke}/>}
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
      description={`从 Hugging Face 下载约 ${formatBytes(speech.total)} 的 SenseVoice Small 模型。识别在本机进行，录音不会上传。转写时占用较多处理器，播放视频和使用电池时会暂停。`}/>}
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
