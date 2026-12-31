/** 智能索引页面 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { LoadingState, Button, ConfirmDialog, EmptyState, Icon, Menu, Modal, Notice, SearchInput, Segmented, formatBytes, formatFileDate, toast, type IconName, type MenuItem } from "../ui";
import { usePageSize } from "../pagination";
import { usePreview } from "../user/preview-host";
import { openSource, placeLabel } from "../user/source-link";
import { appSettings, localStore, onIndexReset, transfers, useOnline, type LocalState } from "./native";
import type { Entry } from "./file-entries";
import { Highlight, IndexIcon, entryOf, fileActions, indexCovers, lead, useIndexBackfill } from "./index-files";
import { LocalBadge, LocalCard, localAvailable, useLocalStates } from "./local";
import { batchActions } from "./task-batch";
import { TaskPagination, TaskTable, type SortColumn, type SortState, type TaskRow, RowAction } from "./task-table";
import { ContextBlocks, useIndexContext, IndexContext, type ContextTarget } from "./index-context";
import { InsTool } from "./inspector";
import { IndexCard, IndexStateText, explain, states } from "./index-info";
import { kinds, useIndex, indexSummary, Summary, kindIcons, type Status, type IndexRequest } from "./smart-index";

type Hit = {/** 修改时间（秒）。 */ modified?:number;maybe?:boolean;revision:string;state?:string;labels?:string[];group?:number;key:string;etag:string;size:number;kind:string;ref:string;text:string;via?:string;page?:number;line?:number;second?:number;chapter?:number;track?:string;rect?:{x:number;y:number;w:number;h:number;confidence?:number}};
type Results = { hits:Hit[]; /** 当前页码 */ number:number; next:number|null; total:number; covered:number; snapshot:string; offline:boolean;
  /** 中文搜图：明确符合的数量、可能相关的数量，以及是否已展开后者。 */
  clear?:number; maybe?:number; expanded?:boolean };
/** 可以翻看的总数；没有返回时未知，只能逐页往后。 */
const countOf = (r:Pick<Results,"clear"|"maybe"|"expanded">)=>r.clear===undefined ? undefined : r.clear+(r.expanded ? r.maybe ?? 0 : 0);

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

type Match = {rect?:Hit["rect"];text:string;via:string;page?:number;line?:number;second?:number;chapter?:number};
/** 单个结果的详情，与文件页「文件信息」弹框同一套版式。 */
function IndexDetails({hit,query,matchSource,context,icon,local,invoke,onOpen,onFolder,onSimilar,onAsk,onLabels,onClose}:{hit:Hit;query:string;matchSource:string;context:()=>void;icon:ReactNode;local?:LocalState;invoke:ReturnType<typeof useIndex>["invoke"];
  onOpen?:(place?:Match)=>void;onFolder:()=>void;onSimilar?:()=>void;onAsk?:()=>void;onLabels:(next:string[])=>Promise<boolean>;onClose:()=>void}) {
  // 同一个文件里的其他匹配位置。
  const [places,setPlaces] = useState<{total:number;items:Match[]}>();
  const searchable = !!query.trim() && !!hit.via && !["clip","frames"].includes(hit.via);
  useEffect(()=>{
    if (!searchable) return;
    let alive = true;
    void invoke("places",{hit,q:query.trim(),source:matchSource}).then(value=>{ if (alive) setPlaces(value as {total:number;items:Match[]}); },()=>undefined);
    return ()=>{ alive = false; };
  },[invoke,searchable,hit.ref,query,matchSource]);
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
      {searchable && onOpen && <InsTool icon="fileText" label="查看上下文" onClick={context}/>}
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
      {state && (<IndexCard path={hit.key} file={hit} invoke={invoke} expanded={stateOf(hit)!=="ready"}/>)}
      <div className="dk-ins-row">
        <Icon name="tag" size={16}/>
        <div><strong>标签</strong><LabelEditor key={hit.ref} labels={hit.labels ?? []} onSave={onLabels}/></div>
      </div>
    </div>
  </Modal>;
}
/** 右侧预览：匹配处的原文上下文（标出查询词）。没有可引用的文字时显示封面与类型。窗口较窄时不出现，改用「匹配依据」弹框。 */
function IndexPeek({hit,query,offline,invoke,icon,onOpen,onFolder,onAsk,onDetails,onClose}:{hit:Hit;query:string;offline:boolean;invoke:ReturnType<typeof useIndex>["invoke"];icon:ReactNode;
  onOpen?:(place?:Match)=>void;onFolder:()=>void;onAsk?:()=>void;onDetails:()=>void;onClose:()=>void}) {
  const q = query.trim(), quotable = !!q && !!hit.via && !["clip","frames","path","tag","label"].includes(hit.via);
  // ref 每次查询都是新的，内容相同时也要换成当前的授权编号。
  const target = useMemo(()=>quotable ? {...hit,match:hit.text,query:q} : undefined,[hit.ref,hit.text,q,quotable]);  // eslint-disable-line react-hooks/exhaustive-deps
  const {data,error,busy} = useIndexContext(target,invoke), active = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null);
  useEffect(()=>{ const node=active.current, box=body.current; if (node && box) box.scrollTop=node.offsetTop-box.offsetTop-24; },[data]);
  return <aside className="ix-peek" aria-label={`预览 ${baseName(hit.key)}`}>
    <header><div><strong title={hit.key}>{baseName(hit.key)}</strong><small title={"/"+parentPath(hit.key)}>/{parentPath(hit.key)}</small></div>
      <button type="button" className="dk-icon-button" title="关闭预览" aria-label="关闭预览" onClick={onClose}><Icon name="x" size={14}/></button></header>
    <div className="ix-peek-tools">
      <Button size="sm" variant="primary" disabled={offline || !onOpen} onClick={()=>onOpen?.()}>{position(hit)&&quotable ? "打开到这里" : "打开"}</Button>
      <Button size="sm" icon="folder" onClick={onFolder}>所在文件夹</Button>
      <Menu label="更多操作" items={[...(onAsk ? [{label:"问助手",icon:"sparkle" as const,onSelect:onAsk}] : []),{label:evidenceLabel(hit)?"查看匹配依据":"查看文件详情",icon:"info",onSelect:onDetails}]}/>
    </div>
    <div ref={body} className="ix-peek-body" aria-busy={busy || undefined}>
      {data && target ? <ContextBlocks target={target} data={data} anchor={active}/>
        : <>{(!quotable || error) && <><div className="ix-peek-cover">{icon}</div>
          {quotable && hit.text && <p className="ix-quote"><Highlight text={hit.text} query={query}/></p>}</>}
          {error ? <p className="kb-muted">{error}</p> : busy ? <p className="kb-muted" role="status">正在读取原文…</p> : <p className="kb-muted">{[kinds[hit.kind],formatBytes(hit.size),hit.modified ? formatFileDate(hit.modified) : "",evidenceLabel(hit)].filter(Boolean).join(" · ")}</p>}</>}
    </div>
  </aside>;
}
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
  const sortable = (mode!=="image") && !similar && !groups;
  const [result,setResult] = useState<Results>(), [failure,setFailure] = useState(""), [loading,setLoading] = useState(false);
  const [chosen,setChosen] = useState<Hit>();
  const [context,setContext] = useState<ContextTarget>();
  const [source,setSource] = useState("");
  const applied = useRef(request?.nonce);
  useEffect(()=>{
    if (!request || applied.current===request.nonce) return;
    applied.current = request.nonce;
    setQuery(request.q ?? "");setKind("");setFilter("");setTag("");setDays("");setGroups(false);setSource("");setMode("text");
    setRoot(request.root ?? "");setSimilar(request.similar ?? "");
  },[request]);
  const imageReady = mode!=="image" || !!similar || status?.models.ready!==false;
  const [advanced,setAdvanced] = useState(false);
  // 右侧预览按路径记住当前行，后台换了结果也能接上；内容区不够宽时不显示。
  const [peeked,setPeeked] = useState<string>(), [wide,setWide] = useState(false);
  const [showStatus,setShowStatus] = useState<boolean>(), [savingFolder,setSavingFolder] = useState(false);
  const page = useRef<HTMLDivElement>(null);
  const debounce = useRef<number>();
  const generation = useRef(0);
  // 后台索引更新替换结果时保留表格分页和滚动位置，主动查询才开启新的列表作用域。
  const searchEpoch = useRef(0);
  // 索引的版本，与当前列表查询时的版本。
  const stamp = status?.revision ?? `${status?.progress?.last ?? 0}|${status?.delta?.last ?? 0}`, revision = useRef(stamp), shown = useRef(stamp);
  revision.current = stamp;
  const covers = useMemo(()=>indexCovers(invoke),[invoke,online]);
  useIndexBackfill(covers,online && !!status?.policy);
  useEffect(()=>{
    const off = onIndexReset?.(()=>covers.close());
    return ()=>{ off?.(); covers.close(); };
  },[covers]);
  const configure = ()=>void appSettings?.open("index");
  const enabled = !!status?.policy;
  const filtered = !!(root || kind || tag || filter || groups || days || source);
  const {pageSize,changePageSize,sizes} = usePageSize("tessera:task-page:index");
  /** 读取一页。后台更新时保留现有列表和加载态，避免结果表闪烁。prev 为正在翻看的结果：翻页时沿用它的快照，翻页期间顺序不变；快照过期时按同样条件重新查询这一页。 */
  const search = useCallback(async (number=1, prev?:Results, expanded=prev?.expanded, background=false)=>{
    window.clearTimeout(debounce.current);
    const id = ++generation.current;
    if (!background) searchEpoch.current++;
    // 后台更新要重新查询：沿用旧快照时新文件不会出现，改过的文件还会从列表里消失。
    const snapshot = background ? undefined : prev?.snapshot;
    if (!snapshot) shown.current = revision.current;
    if (!background) setLoading(true);
    setFailure("");
    const read = async (number:number, snapshot?:string):Promise<Results>=>{
      const start = (number-1)*pageSize, end = start+pageSize, hits:Hit[] = [];
      let data:Results | undefined, offset = start;
      do {
        data = await invoke("search",{q:query.trim(),root,source:source || undefined,semantic:mode==="image",kind:mode==="image"?"image":kind,filter,similar,snapshot:data?.snapshot ?? snapshot,offset,limit:end-offset,groups,tag,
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
      const data = await read(number,snapshot).catch(e=>{ if (snapshot && id===generation.current && explain(e).includes("已过期")) return read(number); throw e; });
      if (id===generation.current) setResult(data);
    } catch(e){if(id===generation.current){setFailure(explain(e));if(!prev)setResult(undefined);}}
    finally {if(id===generation.current && !background)setLoading(false);}
  },[invoke,query,mode,kind,filter,similar,root,groups,tag,days,source,sort,sortable,pageSize]);
  useEffect(()=>{
    // 上一次的结果先留着并变淡，新结果到了再换，避免每输入一个字就闪一下空白。
    setChosen(undefined);setFailure("");
    if(!enabled || !imageReady){setResult(undefined);setLoading(false);return;}
    setLoading(true);
    debounce.current = window.setTimeout(()=>void search(),250);
    return ()=>{generation.current++;window.clearTimeout(debounce.current);void invoke("cancelSearch").catch(()=>undefined);};
  },[search,enabled,online,invoke,imageReady]);
  // 索引在后台更新后悄悄换上新结果；往下滚动过、打开了详情、选中了文件或开着右键菜单时不打断，结束后再换。
  const [holds,setHolds] = useState(0), hold = useCallback((held:boolean)=>setHolds(n=>n+(held?1:-1)),[]);
  const [changed,setChanged] = useState(false);
  useEffect(()=>{
    if (shown.current===stamp || !result || loading || chosen || holds || !imageReady) return;
    shown.current = stamp;
    if (result.number===1 && (page.current?.closest<HTMLElement>(".dk-content")?.scrollTop ?? 0) < 40) void search(result.number,result,result.expanded,true);
    else setChanged(true);
  },[stamp,result,loading,chosen,holds,imageReady,search]);
  useEffect(()=>setChanged(false),[result?.snapshot]);
  // 换了搜索方式，旧结果没有参考价值。
  useEffect(()=>setResult(undefined),[mode,similar,groups]);
  useEffect(()=>{
    const node = page.current;
    if (!node) return;
    const observer = new ResizeObserver(()=>setWide(node.clientWidth>=880));
    observer.observe(node);
    return ()=>observer.disconnect();
  },[enabled,!status]);  // eslint-disable-line react-hooks/exhaustive-deps
  const peek = wide ? result?.hits.find(h=>h.key===peeked) : undefined;
  const files = useMemo(()=>(result?.hits ?? []).map(entryOf),[result?.hits]), local = useLocalStates(files);
  useEffect(()=>onIndexReset?.(()=>{generation.current++;setResult(undefined);setChosen(undefined);setQuery("");setSimilar("");setRoot("");setSource("");setContext(undefined);}),[]);
  useEffect(()=>{onStats(!enabled?"智能索引未开启":result && (query.trim() || similar || filtered) ? `${(result.clear ?? result.hits.length).toLocaleString()} 项结果` : `本机索引 · ${formatBytes(status!.bytes)}`);},[onStats,enabled,status?.bytes,result?.clear,result?.hits.length,query,similar,filtered]);
  const open = async (hit:Hit, place?:Match)=>{
    try {
      if (!online || result?.offline) { setChosen(hit); return; }
      if (!await invoke("verify",hit)) throw new Error("版本已变更，请更新索引");
      const {page,line,second,chapter,rect} = place ?? hit;
      await openSource(preview,{path:hit.key,etag:hit.etag,page,line,second,chapter,rect},true);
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
  if(!status)return <LoadingState label="正在读取本机索引…" />;
  if(!enabled)return <EmptyState icon="search" title="在这台电脑上搜索文件内容"
    description="选择普通目录，按正文、字幕和画面查找文件。索引加密保存在本机，默认不下载云端原件。"
    action={<Button variant="primary" icon="settings" onClick={configure}>设置智能索引</Button>}/>;
  const clearFilters = ()=>{ setRoot("");setKind("");setTag("");setFilter("");setDays("");setGroups(false);setSource(""); };
  const openFolder = (item:NonNullable<Status["saved"]>[number])=>{
    const q = item.query, text = (key:string)=>String(q[key] ?? "");
    // 语法 2 之前保存的智能文件夹把整句当作多个词。
    const legacy=q.syntax===undefined && q.semantic!==true;
    const phrase=legacy ? text("q").split(/\s+/).filter(Boolean).slice(0,8).map(w=>w.startsWith("-") ? `"${w}"` : w).join(" ") : text("q");
    setSimilar("");setMode(q.semantic===true?"image":"text");setQuery(phrase);setTag(text("tag"));setRoot(text("root"));setKind(text("kind"));setFilter(text("filter"));setDays(text("days"));setSource(text("source"));setGroups(q.groups===true && !q.q);
  };
  const folders:MenuItem[] = [
    ...(status.saved ?? []).map(item=>({label:item.name,icon:"folder" as const,onSelect:()=>openFolder(item)})),
    {label:"保存当前条件…",icon:"plus",divider:!!status.saved?.length,disabled:!filtered && !query.trim(),restoreFocusOnSelect:true,onSelect:()=>setSavingFolder(true)},
    ...(status.saved?.length ? [{label:"删除智能文件夹",icon:"trash" as const,onSelect:()=>undefined,children:status.saved.map(item=>({label:item.name,icon:"folder" as const,danger:true,
      onSelect:()=>void run("deleteSearch",item.id)}))}] : []),
  ];
  const {title:statusTitle,attention,covered} = indexSummary(status);
  const expanded = showStatus ?? attention;
  const findSimilar = (key:string)=>{ setQuery("");setKind("");setFilter("");setTag("");setDays("");setGroups(false);setSource("");setSimilar(key);setChosen(undefined); };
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
      // 按路径认行：ref 每次查询都是新的，用它会在后台更新时丢掉选中、菜单和焦点。
      key:h.key,name:baseName(h.key),label:<Highlight text={baseName(h.key)} query={h.via==="path"?query:""}/>,icon:icon(h,"row"),
      sub:quoted ? <><span className="ix-via">{evidenceLabel(h)}</span><Highlight text={lead(summary,query,9)} query={query}/></> : undefined,runner:states[stateOf(h)] ? <IndexStateText state={stateOf(h)}/> : undefined,
      title:["/"+h.key,summary].filter(Boolean).join("\n"),status:position(h),size:formatBytes(h.size),place:"/"+parentPath(h.key),time:h.modified ? formatFileDate(h.modified) : "",
      badge:localAvailable ? <LocalBadge state={local[h.key]}/> : undefined,
      pinActions:true,more:true,menu:()=>menu(h),onOpen:()=>void open(h),actions:<RowAction icon="info" label={evidenceLabel(h)?"查看匹配依据":"查看文件详情"} onClick={()=>setChosen(h)}/>
    };
  };
  const hits = result?.hits ?? [], sure = hits.filter(h=>!h.maybe), unsure = hits.filter(h=>h.maybe), maybe = result?.maybe ?? 0;
  // 等待本机内容的文件保存到本机后会自动分析，批量保留就是让它们进入索引的办法。
  const target = (h:Hit)=>({path:h.key,etag:h.etag,size:h.size}), cloud = (h:Hit)=>(local[h.key]?.state ?? "cloud")==="cloud";
  const batch = localStore ? batchActions(hits,h=>h.key,[
    {label:"下载",icon:"download",limit:200,accepts:()=>!!transfers && !offline,apply:async items=>{ await transfers!.download(items.map(target)); }},
    {label:"保留在本机",icon:"hardDrive",limit:200,accepts:h=>local[h.key]?.state!=="pinned",apply:async items=>{ await localStore!.keep(items.map(target)); }},
    {label:"移除本机副本",icon:"cloud",limit:200,accepts:h=>!cloud(h),apply:async items=>{ await localStore!.remove(items.map(target)); }},
  ]) : [];
  const columns = {status:hits.some(h=>h.via) ? "匹配位置" : "类型",size:"大小",runner:"索引状态",place:"所在目录",time:hits.some(h=>h.modified) ? "修改时间" : ""},
    sorting = {value:sortable ? sort : null,columns:(sortable ? ["name","size","time"] : []) as SortColumn[],onChange:setSort};
  const results = (hits:Hit[],label:string,scope:string)=>
    <TaskTable onHold={hold} peek={{current:peek?.key,show:setPeeked}} sorting={sorting} batch={batch} scope={[searchEpoch.current,result?.number,scope].join()} label={label} rows={hits.map(row)} columns={columns}/>;
  // 从文件页带来的文件夹不一定在分析范围里。
  const roots = status.policy!.roots, places = root && !roots.includes(root) ? [root,...roots] : roots;
  const outside = !!root && !roots.some(r=>root.startsWith(r) || r.startsWith(root)) || !!root && status.policy!.exclude.some(x=>root.startsWith(x));
  const pending = loading && !!result, visualQuery = mode==="image" && !!query.trim();
  return <div className="ix-page" ref={page}>
    {toolsHost && createPortal(<>
      <button type="button" className="dk-tool" aria-label="索引设置" title="索引设置" onClick={configure}><Icon name="settings" size={16}/></button>
    </>,toolsHost)}
    <div className="ix-search-hero"><div className="ix-mode"><Segmented label="搜索模式" value={mode} onChange={v=>{setSimilar("");setMode(v);setKind("");setGroups(false);setSource("");}} options={[{value:"text",label:"全文"},{value:"image",label:"中文搜图"}]}/></div><SearchInput value={query} label="搜索索引内容" placeholder={mode==="image"?"描述画面，如海边日落":"空格分词，双引号查短语，减号排除，如 “租赁 合同” -草稿"} onChange={v=>{setSimilar("");setGroups(false);setQuery(v);}} onClear={()=>setQuery("")} onSubmit={()=>void search()}/>
      <button type="button" className="ix-filter ix-status" aria-expanded={expanded} title="查看索引状态" onClick={()=>setShowStatus(!expanded)}>
          {status.busy ? <span className="spinner" aria-hidden="true"/> : <i data-attention={attention || !!status.counts.failed || undefined}/>}<span>{expanded ? "收起状态" : attention || status.busy ? statusTitle : status.counts.failed ? `${status.counts.failed} 项分析失败` : covered}</span><Icon name="chevronDown" size={13}/></button></div>
    {/* 平时只有「筛选」和已选的条件，展开后才列出全部条件。 */}
    <div className="ix-filters" role="group" aria-label="筛选">
      <button type="button" className="ix-filter" aria-expanded={advanced} onClick={()=>setAdvanced(!advanced)}><Icon name="filter" size={13}/><span>{advanced?"收起筛选":"筛选"}</span></button>
      {(advanced || kind) && mode!=="image" && !similar && <FilterMenu label="文件类型" all="全部类型" value={kind} onChange={v=>{setKind(v);if (v && v!=="image") setGroups(false);}} options={Object.entries(kinds).map(([value,label])=>({value,label,icon:kindIcons[value]}))}/>}
      {(advanced && places.length>1 || !!root) && <FilterMenu label="目录" all="全部目录" value={root} onChange={v=>{setRoot(v);setSimilar("");}} options={places.map(r=>({value:r,label:"/"+r,icon:"folder"}))}/>}
      {(advanced || days) && <FilterMenu label="修改时间" all="任何时间" value={days} onChange={setDays} options={Object.entries(periods).map(([value,label])=>({value,label,icon:"clock"}))}/>}
      {(advanced || source) && (mode==="text") && !groups && !similar && <FilterMenu label="匹配来源" all="全部来源" value={source} onChange={setSource} options={[
        {value:"path",label:"名称和路径",icon:"folder"},{value:"text",label:"文档正文",icon:"fileText"},{value:"ocr",label:"图片文字",icon:"image"},
        {value:"speech",label:"语音转写",icon:"audio"},{value:"subtitle",label:"歌词和字幕",icon:"video"},{value:"tag",label:"媒体信息",icon:"tag"},{value:"label",label:"人工标签",icon:"tag"},
      ]}/>}
      {(advanced || filter) && <FilterMenu label="分析状态" all="全部状态" value={filter} onChange={setFilter} options={Object.entries(states).map(([value,label])=>({value,label,icon:stateIcons[value]}))}/>}
      {(advanced || tag) && <label className={`ix-filter-tag${tag?" is-on":""}`}><Icon name="tag" size={13}/><input aria-label="人工标签" placeholder="标签" value={tag} onChange={e=>setTag(e.target.value)}/></label>}
      {(advanced || groups) && (!kind || kind==="image") && !similar && !source && !query.trim() && mode==="text" && <button type="button" className={`ix-filter${groups?" is-on":""}`} aria-pressed={groups} title="把相似的图片归为一组" onClick={()=>setGroups(v=>!v)}><span>相似分组</span></button>}
      {filtered && <button type="button" className="ix-filter ix-filter-clear" onClick={clearFilters}><Icon name="x" size={13}/><span>清除</span></button>}
      <div className="ix-filters-end">
        {/* 平时点表头排序；窄窗口收起了大小与时间列，改用这个菜单。 */}
        {sortable && <span className="ix-sort"><FilterMenu label="排序" all={query.trim() ? "相关程度" : "默认排序"} value={sort ? `${sort.key}-${sort.desc?"desc":"asc"}` : ""} onChange={value=>setSort(sorts[value]?.value ?? null)}
          options={Object.entries(sorts).map(([value,{label}])=>({value,label,icon:"list"}))}/></span>}
        <Menu label="智能文件夹" className="ix-filter" items={folders}><Icon name="bookmark" size={13}/><span>智能文件夹</span><Icon name="chevronDown" size={13}/></Menu>
      </div>
    </div>
    {expanded && <Summary status={status} run={run} filter={filter} onFilter={setFilter}/>}
    {changed && result && <Notice>索引有更新，当前列表保留原来的顺序。 <Button size="sm" onClick={()=>void search(result.number)}>刷新当前页</Button></Notice>}
    {similar && <div className="ix-similar"><Icon name="image" size={15}/><span>与「{baseName(similar)}」相似的图片</span>
      <Button icon="x" size="sm" variant="ghost" onClick={()=>setSimilar("")}>退出</Button></div>}
    {mode==="text" && Array.from(query.trim()).length===1 && <p className="kb-muted" role="status">单字需要逐项核对，增加关键词可以缩小查找范围。</p>}
    {result?.offline && <Notice>仅显示副本仍完整的普通文件，离线期间无法核对云端变化。</Notice>}
    <span className="sr-only" role="status">{loading?"查询中…":result?`已显示 ${result.hits.length} 项结果`:""}</span>
    {!imageReady && <EmptyState icon="image" title="用一句话找图片" description={status.models.busy ? "正在下载中文搜图模型，完成后就能使用。" : "描述画面内容就能找到图片，需要先下载约 721 MB 的本机模型。图片不会上传。"}
      action={<Button variant="primary" icon={status.models.busy?"settings":"download"} onClick={configure}>{status.models.busy?"查看进度":"前往下载"}</Button>}/>}
    {failure && <Notice tone="warning"><p>{failure}</p>{result && <Button size="sm" onClick={()=>void search(result.number,result)}>重试</Button>}</Notice>}
    {outside && <Notice tone="warning"><p>「{baseName(root.replace(/\/$/,""))}」不在智能索引的分析目录里，还不能搜索其中的内容。</p><Button size="sm" onClick={configure}>前往设置</Button></Notice>}
    {imageReady && !result && loading && <LoadingState label={visualQuery ? "正在比对画面…" : "正在查询…"} />}
    {imageReady && result && <div className={`ix-split${peek ? " has-peek" : ""}`}><div className="ix-results" data-quoted={hits.some(h=>h.via && !["clip","path"].includes(h.via)) || undefined} aria-busy={pending || undefined}>
      {(sure.length>0 || !maybe) && <div className="dk-transfer-section">{sure.length ? results(sure,"内容搜索结果","")
        : !failure && !outside && <EmptyState icon="search" title={visualQuery ? "没有找到符合描述的图片" : "已分析范围内没有匹配结果"}
          description={status.busy ? "仍在分析，完成的文件会陆续出现。" : visualQuery ? "可以换一种说法，或把画面描述得具体一些。" : filtered ? "可以清除筛选再试，尚未分析的文件不会出现。" : "可以减少关键词再试。尚未分析的文件只能按文件名搜索。"}
          action={<div className="ix-empty-help">
            {result.total>result.covered && <p>当前范围有 {(result.total-result.covered).toLocaleString()} 项尚未完成任何分析。</p>}
            <p>找不到某个文件时，在「全部文件」中打开它的「显示信息」，查看分析诊断。</p>
            {filtered && <Button size="sm" onClick={clearFilters}>清除筛选</Button>}
            <Button size="sm" onClick={()=>setShowStatus(true)}>查看分析状态</Button>
            <Button size="sm" onClick={configure}>检查分析范围</Button></div>}/>}</div>}
      {maybe>0 && result.next==null && !result.expanded && <div className="ix-maybe">
        <span>{sure.length ? `另有 ${maybe} 项可能相关，把握不大` : `没有找到明确符合的图片，有 ${maybe} 项可能相关`}</span>
        <Button size="sm" icon="chevronDown" disabled={loading} onClick={()=>void search(Math.floor((result.clear ?? 0)/pageSize)+1,result,true)}>显示</Button></div>}
      {unsure.length>0 && <div className="dk-transfer-section"><h3 className="ix-maybe-title">可能相关<small>画面不完全相符，按接近程度排列</small></h3>{results(unsure,"可能相关的图片","maybe")}</div>}
    </div>
    {peek && <IndexPeek hit={peek} query={query} offline={offline} invoke={invoke} icon={icon(peek,"large")} onOpen={()=>void open(peek)} onFolder={()=>onOpenFolder(parentPath(peek.key))}
      onAsk={ask && !offline ? ()=>ask([entryOf(peek)]) : undefined} onDetails={()=>setChosen(peek)} onClose={()=>setPeeked(undefined)}/>}
    </div>}
    {imageReady && result && (()=>{
      const total = countOf(result), turn = (number:number)=>void search(number,result);
      return <TaskPagination number={result.number} hasPrevious={result.number>1} hasNext={total===undefined ? result.next!=null : result.number*pageSize<total}
        previous={()=>turn(result.number-1)} next={()=>turn(result.number+1)} goto={total===undefined ? undefined : turn} loading={loading}
        total={total} pageSize={pageSize} changePageSize={changePageSize} sizes={sizes}/>;
    })()}
    {savingFolder && <SaveFolderDialog onClose={()=>setSavingFolder(false)} onSave={async name=>{
      await invoke("saveSearch",{name,query:{q:query.trim(),root,kind,filter,tag,days,groups,source,syntax:2,semantic:mode==="image"}}); await refresh();
    }}/>}
    {context && <IndexContext target={context} invoke={invoke} close={()=>setContext(undefined)}/>}
    {chosen && result && <IndexDetails matchSource={source} context={()=>{setContext({...chosen,match:chosen.text,query});setChosen(undefined);}} key={chosen.ref} hit={chosen} query={query} invoke={invoke} onClose={()=>setChosen(undefined)}
      icon={icon(chosen,"large")} local={localAvailable ? local[chosen.key] ?? {state:"cloud"} : undefined}
      onAsk={ask && !offline ? ()=>{setChosen(undefined);ask([entryOf(chosen)]);} : undefined}
      onOpen={!offline ? place=>{void open(chosen,place);setChosen(undefined);} : undefined}
      onFolder={()=>onOpenFolder(parentPath(chosen.key))}
      onSimilar={chosen.kind==="image" ? ()=>findSimilar(chosen.key) : undefined}
      onLabels={next=>saveLabels(chosen,next)}/>}
  </div>;
}
