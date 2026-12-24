/**
 * 个人知识库（docs/smart-index-design.md §18）：选几个普通文件夹组成一个知识库，自己查找，或在文件助手里选用。
 * 定义与索引都在这台电脑上（主进程的 smart-index:request，knowledge* 操作），这里只有界面与「本次选用了哪些知识库」。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { Button, Checkbox, ConfirmDialog, EmptyState, Field, Icon, IconButton, Menu, Modal, Notice, SearchInput, formatBytes, formatFileDate, toast } from "../ui";
import type { Focus } from "./knowledge-runs";
import { IndexContext, type ContextTarget } from "./index-context";
import type { KnowledgePicker } from "../user/assistant-knowledge";
import { FolderPicker } from "../user/folders";
import { usePreview } from "../user/preview-host";
import { openSource, placeLabel, type Place } from "../user/source-link";
import { useFileMenu } from "./file-menu";
import type { Entry } from "./files";
import { Highlight, IndexIcon, entryOf, fileActions, indexCovers, matched, useIndexBackfill, type IndexCovers } from "./index-files";
import { LocalBadge, localAvailable, useLocalStates } from "./local";
import { appSettings, localStore, transfers, supportsIndexInfo, onIndexReset, onIndexUpdated, smartIndex, supportsIndexSearch, supportsKnowledge, supportsQuickSearch, useOnline } from "./native";
import { explain, states, type ModelState } from "./smart-index";
import { IndexCard } from "./index-info";
import { batchActions, useTaskBatch } from "./task-batch";
import { TaskPagination } from "./task-table";
import { usePageSize } from "../pagination";

type Access = "always" | "ask" | "off";
type Origin = "local" | "fetch" | "keep";
type Draft = { id?: string; name: string; folders: string[]; exclude: string[]; access: Access; origin: Origin };
export type Base = Draft & { id: string; created: number; revision?:string; coverage?:{readable:number;partial:number;nameOnly:number;semantic:number}; counts: Record<string, number>; /** 最近更新的几个文件，旧外壳没有。 */ recent?: { key: string; etag: string; kind: string; modified?: number }[]; uncovered: string[] };
type List = { versionedRedo?:boolean; bases: Base[]; kinds?: string[]; busy: boolean; paused?: boolean; message: string; meaning?: ModelState; /** 还有多少份内容没有计算含义。 */ meaningLeft?: number };
type Passage = Place & { revision:string; key: string; etag: string; kind: string; size: number; state: string; text: string; named?: boolean; /** 没有出现查询的词，只按意思匹配。 */ near?: boolean };
/** 文件在知识库里的状态：名称与悬停说明。 */
const FILE_STATES: Record<string, [string, string?]> = {
  ready: ["可查找"],
  partial: ["部分可查找", "已经读出的文字可以查找。其余内容（如语音、视频画面）还在等本机副本，或者没有全部读出"],
  model: ["待安装模型", "识别图片和录音需要先安装本机模型"],
  waiting: ["等待本机内容", "保存到本机后自动分析。可以把文件夹设为「始终保留」，或在知识库设置里允许自动下载（超过 32 MB 的只能先保存到本机）"],
  failed: ["分析失败", "在文件信息中查看原因和重试时间，或右键重新分析"],
  large: ["文件过大", "存在本机的 PDF、Office、电子书和压缩包最大 200 MB，图片 32 MB，文本 8 MB"],
  unsupported: ["读不出文字", "格式不支持、文件已加密或损坏，或者里面没有文字"],
};
type FileRow = { key: string; size: number; state: string; kind: string; /** 旧外壳没有，此时不显示本机状态和封面。 */ etag?: string };
/** 文件行的操作：打开原文、所在文件夹、问助手、找相似图片。 */
type RowTools = { open: (source: Place & { path: string; etag?: string }) => void; onOpenFolder: (path: string) => void; onAskFiles?: (entries: Entry[]) => void; onSimilar?: (key: string) => void; /** 找内容相近的文件，要装好含义模型。 */ onRelated?: (key: string) => void };
type Estimate = { total: number; ready: number; local: number; fetch: number; bytes: number; other: number; keepBytes?: number };

const access: Record<Access, { label: string; short: string; hint: string }> = {
  always: { label: "选用后直接查找", short: "直接查找", hint: "在助手里选用这个知识库就算同意，不再逐次询问。" },
  ask: { label: "每个对话确认一次", short: "每个对话确认", hint: "每个对话第一次查找时询问，同意后该对话不再询问。" },
  off: { label: "不允许助手使用", short: "不允许", hint: "只能在这里自己查找。" },
};
const ASSISTANT: Record<Access, string> = { always: "助手可直接查找", ask: "助手每个对话确认一次", off: "不允许助手使用" };
const count = (base: Base) => Object.values(base.counts).reduce((a, n) => a + n, 0);
const covered = (base: Base) => base.coverage ? base.coverage.readable+base.coverage.partial : (base.counts.ready ?? 0) + (base.counts.partial ?? 0);
const folderLabel = (path: string) => ["全部文件", ...path.split("/").filter(Boolean)].join(" / ");

/** 外壳里只有一份：知识库列表、助手选用了哪些、主进程调用。enabled 为智能索引总开关。 */
export function useKnowledge(session: api.Session, enabled: boolean, active: boolean) {
  const on = enabled && supportsKnowledge && !!session.unlocked;
  const { csrf_token: csrf, bucket_id: bucket } = session;
  const [list, setList] = useState<List>();
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [only,setOnly]=useState(false);
  const [question,setQuestion]=useState<{nonce:number;text:string;count:number;focus:Focus[]}>();
  const prepare=(text:string,items:Passage[]=[])=>{
    const focus=items.filter(x=>x.text && x.segment!==undefined && x.segment>=0)
      .map(x=>({key:x.key,etag:x.etag,revision:x.revision,index:x.segment!,text:x.text}));
    setQuestion(text ? {nonce:Date.now(),text,count:focus.length,focus} : undefined);
  };
  const invoke = useCallback(async (op: string, value?: unknown) => {
    if (!smartIndex || !bucket) throw new Error("请先登录");
    return smartIndex({ op, value, csrf, bucket });
  }, [csrf, bucket]);
  const alive = useRef(0);
  const refresh = useCallback(async () => {
    if (!on || document.hidden) return;
    const id = ++alive.current;
    try { const value = await invoke("knowledge") as List; if (id === alive.current) { setList(value); setError(""); } }
    catch (reason) { if (id === alive.current) setError(explain(reason)); }
  }, [on, invoke]);
  // 换账号、锁定、清除索引：列表与选用状态都不保留。
  useEffect(() => {
    const reset = () => { alive.current++; setList(undefined); setPicked([]); setOnly(false); setQuestion(undefined); };
    reset();
    let timer:number|undefined;
    const off = onIndexReset?.(() => {
      reset(); window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 300);
    });
    return () => { off?.(); window.clearTimeout(timer); reset(); };
  }, [refresh]);
  const busy = !!list?.busy || !!list?.meaning?.busy;
  useEffect(() => {
    if (!on) return;
    void refresh();
    if (!active) return;
    const updated = onIndexUpdated?.(refresh);
    const timer = window.setInterval(() => void refresh(), busy ? 2000 : 15_000);
    document.addEventListener("visibilitychange",refresh);
    return () => { updated?.(); window.clearInterval(timer); document.removeEventListener("visibilitychange",refresh); };
  }, [on, active, busy, refresh]);
  // 只保留仍然存在且允许助手使用的。
  const selected = useMemo(() => picked.filter(id => list?.bases.some(base => base.id === id && base.access !== "off")), [picked, list]);
  useEffect(()=>{ if (!selected.length) { setOnly(false); setQuestion(undefined); } },[selected.length]);
  const select = useCallback((ids: string[]) => {
    // 取消任何一个都立即撤销主进程里的授权，正在进行的查找也不再返回。
    if (selected.some(id => !ids.includes(id))) void invoke("revokeAssistant").catch(() => undefined);
    setQuestion(undefined);
    if (!ids.length) setOnly(false);
    setPicked(ids);
  }, [selected, invoke]);
  return { on, list, error, invoke, refresh, selected, select, only:only && !!selected.length, setOnly, question, prepare };
}
export type Knowledge = ReturnType<typeof useKnowledge>;

/** 交给文件助手的选择器数据。 */
export function knowledgePicker(knowledge: Knowledge, onManage: () => void): KnowledgePicker | undefined {
  if (!knowledge.on || !knowledge.list) return undefined;
  return { selected: knowledge.selected, only:knowledge.only,onOnly:knowledge.setOnly,question:knowledge.question,
    onClearQuestion:()=>knowledge.prepare(""),onChange: knowledge.select, onManage, items: knowledge.list.bases.map(base => ({
    id: base.id, name: base.name, readable:base.coverage ? covered(base) : undefined, total:count(base), detail: `${covered(base).toLocaleString()} / ${count(base).toLocaleString()} 个文件${base.coverage ? "有正文" : "已分析或部分完成"}${base.access === "ask" ? " · 每个对话确认一次" : ""}`,
    blocked: base.access === "off" ? "不允许助手使用，可在知识库里更改" : undefined })) };
}

/** 分段单选：只显示当前选项的说明，弹框不用滚动。 */
function Choice<T extends string>({ name, value, options, onChange }: { name: string; value: T; options: { value: T; label: string; hint: string; disabled?: boolean }[]; onChange: (value: T) => void }) {
  return <div className="kb-choice"><div className="kb-segments" role="radiogroup" aria-label={name}>{options.map(option => <label key={option.value} title={option.disabled ? "整个空间不能设为始终保留，请选择具体文件夹" : undefined}>
    <input type="radio" name={name} checked={value === option.value} disabled={option.disabled} onChange={() => onChange(option.value)} /><span>{option.label}</span></label>)}</div>
    <p className="kb-muted" aria-live="polite">{options.find(option => option.value === value)?.hint}</p></div>;
}

/** 新建与编辑。文件夹变化后自动估算，选择自动下载时先看到数量和大小再保存。 */
function KnowledgeDialog({ initial, folder: preset, knowledge, onClose, onSaved }: { initial?: Base; /** 从文件页带来的文件夹。 */ folder?: string; knowledge: Knowledge; onClose: () => void; onSaved: (id: string) => void }) {
  const [draft, setDraft] = useState<Draft>(() => initial ? { id: initial.id, name: initial.name, folders: initial.folders, exclude: initial.exclude, access: initial.access, origin: initial.origin }
    : preset ? { name: baseName(preset.replace(/\/$/, "")).slice(0, 48), folders: [preset], exclude: [], access: "always", origin: "fetch" }
    : { name: "", folders: [], exclude: [], access: "always", origin: "fetch" });
  const [pick, setPick] = useState<"folders" | "exclude">(), [folder, setFolder] = useState("");
  const [estimated, setEstimate] = useState<{scope:string; value:Estimate}>(), [failure, setFailure] = useState(""), [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0), [confirmed, setConfirmed] = useState(false);
  const { invoke } = knowledge, meaning = knowledge.list?.meaning;
  const paused = knowledge.list?.paused || knowledge.list?.message === "已暂停";
  const [understand, setUnderstand] = useState(!initial && !paused);
  const offer = !!meaning && !meaning.ready && !meaning.busy;
  const scope = JSON.stringify([draft.folders, draft.exclude]);
  const estimate = estimated?.scope === scope ? estimated.value : undefined;
  const changed = initial?.origin !== draft.origin || scope !== JSON.stringify([initial?.folders, initial?.exclude]);
  const keep = draft.origin === "keep" && (initial?.origin !== "keep" || JSON.stringify(initial.folders) !== JSON.stringify(draft.folders));
  const needsEstimate = keep || (changed && draft.origin === "fetch");
  const confirmKeep = keep && (draft.exclude.length > 0 || estimate?.keepBytes === undefined);
  const ready = !!draft.name.trim() && draft.folders.length > 0 && (!needsEstimate || !!estimate)
    && (!keep || (!!localStore && !draft.folders.includes(""))) && (!confirmKeep || confirmed);
  useEffect(() => {
    setEstimate(undefined); setFailure(""); setConfirmed(false);
    if (!draft.folders.length) return;
    let live = true;
    const timer = window.setTimeout(() => void invoke("knowledgeEstimate", { folders: draft.folders, exclude: draft.exclude, includeKeep:true })
      .then(value => { if (live) setEstimate({ scope, value: value as Estimate }); }, reason => { if (live) setFailure(explain(reason)); }), 200);
    return () => { live = false; window.clearTimeout(timer); };
  }, [scope, invoke, retry]);
  const change = (patch: Partial<Draft>) => setDraft(value => ({ ...value, ...patch }));
  const add = () => {
    const key = pick!;
    // 名称留空时用第一个文件夹的名字。
    change({ [key]: [...draft[key], folder], ...(key === "folders" && !draft.name.trim() && folder ? { name: folder.replace(/\/$/, "").split("/").pop()!.slice(0, 48) } : {}) });
    setPick(undefined);
  };
  const save = async () => {
    if (!ready || saving) return;
    setSaving(true);
    try {
      const base = await invoke("knowledgeSave", { ...draft, confirmKeepAll: confirmKeep && confirmed }) as Base;
      if (keep) await localStore?.keep(base.folders.map(path => ({ path }))).catch(() => toast.error("知识库已保存，但没能把文件夹设为始终保留，请在文件页重试"));
      if (offer && understand) await invoke("installMeaning").catch(reason => toast.error(explain(reason)));
      await knowledge.refresh();
      onSaved(base.id);
    } catch (reason) { toast.error(explain(reason)); setSaving(false); }
  };
  const downloads = changed && !paused && draft.origin === "fetch" && estimate?.fetch ? formatBytes(estimate.bytes) : "";
  return <Modal className="kb-dialog" title={initial ? "编辑知识库" : "新建知识库"} dismissible={!saving} onClose={onClose}
    footer={<><span className="kb-dialog-hint">{!draft.folders.length ? "先添加文件夹" : !draft.name.trim() ? "还没有填写名称" : ""}</span><Button data-cancel="" disabled={saving} onClick={onClose}>取消</Button>
      <Button variant="primary" disabled={!ready} loading={saving} onClick={() => void save()}>{(initial ? "保存" : "创建") + (downloads ? `并下载 ${downloads}` : "")}</Button></>}>
    <Field label="名称"><input className="input" value={draft.name} maxLength={48} placeholder="如：合同与票据" onChange={event => change({ name: event.target.value })} /></Field>
    <section className="kb-form-section">
      <div className="ix-between"><strong>文件夹</strong><span className="kb-folder-tools">{draft.folders.length > 0 && <Button size="sm" variant="ghost" onClick={() => { setFolder(""); setPick("exclude"); }}>排除子文件夹</Button>}
        <Button size="sm" icon="folderPlus" onClick={() => { setFolder(""); setPick("folders"); }}>添加文件夹</Button></span></div>
      {draft.folders.length > 0 ? <ul className="ix-paths">
        {(["folders", "exclude"] as const).flatMap(key => draft[key].map(path => <li key={key + path} data-exclude={key === "exclude" || undefined}><Icon name="folder" size={15} />
          <span title={folderLabel(path)}>{key === "exclude" && "排除 "}{folderLabel(path)}</span>
          <IconButton icon="x" size="sm" label={`移除 ${folderLabel(path)}`} onClick={() => change({ [key]: draft[key].filter(item => item !== path) })} /></li>))}
      </ul> : <p className="kb-muted">可以添加多个文件夹，包含全部子文件夹。私密空间不能加入。</p>}
      {failure ? <Notice tone="warning">{failure} <Button size="sm" onClick={() => setRetry(n => n + 1)}>重新统计</Button></Notice> : draft.folders.length > 0 && <p className="kb-muted" role="status">{!estimate ? "正在统计文件…"
        : estimate.total ? <>共 {estimate.total.toLocaleString()} 个文件：{[estimate.ready && `${estimate.ready.toLocaleString()} 个已分析`, estimate.local && `${estimate.local.toLocaleString()} 个在本机、待分析`,
          estimate.fetch && `${estimate.fetch.toLocaleString()} 个只在云端（${formatBytes(estimate.bytes)}）`, estimate.other && `${estimate.other.toLocaleString()} 个没有可分析的文字或过大`].filter(Boolean).join("，")}。</> : "文件夹里还没有文件，以后加入的文件会自动分析。"}</p>}
    </section>
    <section className="kb-form-section"><strong>只在云端的文件</strong>
      <Choice name="只在云端的文件" value={draft.origin} onChange={origin => { setConfirmed(false); change({ origin }); }} options={[
        { value: "fetch", label: "自动下载", hint: "逐个下载，提取文字后立即丢弃原件，不占用磁盘。以后新增的文件也会处理。" },
        { value: "keep", label: "下载并保留", hint: "文件夹设为「始终保留」，包括视频等所有文件，断网也能打开原件。", disabled: !localStore || draft.folders.includes("") },
        { value: "local", label: "不下载", hint: "只分析已经保存在这台电脑上的文件。" },
      ]} />
      {paused && <p className="kb-muted">智能索引已暂停，保存后仍保持暂停。手动选择的本机保留和模型下载会单独执行。</p>}
      {keep && estimate && <p className="kb-muted" role="status">{estimate.keepBytes === undefined ? "当前桌面版无法统计完整目录大小。" : `完整目录共 ${formatBytes(estimate.keepBytes)}，含视频、已在本机和不参与分析的文件。`}</p>}
      {confirmKeep && estimate && <label className="ix-wipe"><Checkbox checked={confirmed} onChange={setConfirmed} label="确认保留整个目录" /><span>我确认下载并保留整个目录{draft.exclude.length > 0 && "，包括知识库排除的子文件夹"}</span></label>}
      {draft.origin === "keep" && draft.folders.includes("") && <Notice tone="warning">整个空间不能设为始终保留，请选择具体文件夹。</Notice>}
      {initial?.origin === "keep" && changed && <p className="kb-muted">原有文件夹仍会「始终保留」，包括排除的子文件夹。需要释放空间时请在文件页取消。</p>}</section>
    {offer && <section className="kb-form-section"><strong>查找方式</strong>
      <label className="ix-wipe"><Checkbox checked={understand} onChange={setUnderstand} label="按意思查找" /><span>按意思查找<small>换一种说法也能找到，如「不想住了要赔多少」能找到违约金条款。需要从 Hugging Face 下载 {formatBytes(meaning!.total)} 的模型，计算在本机进行。不下载时只按关键词查找。</small></span></label></section>}
    <section className="kb-form-section"><strong>文件助手</strong>
      <Choice name="文件助手" value={draft.access} onChange={value => change({ access: value })} options={(Object.keys(access) as Access[]).map(value => ({ value, label: access[value].short, hint: access[value].hint + (value === "off" ? "" : "查到的原文会发送给所选的模型服务，并留在对话记录里；原件不会发送。") }))} /></section>
    {pick && <Modal title={pick === "folders" ? "选择文件夹" : "选择要排除的子文件夹"} onClose={() => setPick(undefined)}
      footer={<><Button onClick={() => setPick(undefined)}>取消</Button><Button variant="primary" disabled={draft[pick].includes(folder) || pick === "exclude" && !draft.folders.some(path => folder !== path && folder.startsWith(path))} onClick={add}>{pick === "folders" ? "添加" : "排除"}</Button></>}>
      <FolderPicker value={folder} onChange={setFolder} creatable={false} /></Modal>}
  </Modal>;
}

/** 片段较长时从第一个命中的词附近开始显示。 */
function excerpt(text: string, query: string) {
  const at = Math.min(...matched(text, query).map(word => text.toLowerCase().indexOf(word)));
  const from = Number.isFinite(at) ? Math.max(0, at - 60) : 0;
  return (from ? "…" : "") + text.slice(from, from + 260) + (text.length > from + 260 ? "…" : "");
}

const issueOrder = ["failed","model","waiting","partial","large","unsupported"];
const problems = (base:Base)=>issueOrder.filter(state=>base.counts[state]);
function Progress({ base, busy }: { base: Base; busy: boolean }) {
  const total = count(base), done = covered(base);
  if (!total) return <span className="kb-count">{busy ? "正在核对文件" : "还没有文件"}</span>;
  const rate = done===total ? 100 : Math.floor(done/total*100);
  return <span className="kb-progress">
    <span className="kb-count"><strong>{done.toLocaleString()}</strong> / {total.toLocaleString()} 份{base.coverage ? "有正文" : "已分析或部分完成"}<b>{rate}%</b></span>
    <span className="ix-meter" aria-hidden="true"><span data-state="ready" style={{width:rate+"%"}}/></span>
    <span className="kb-metrics">
      {base.coverage && <small>部分可读 {base.coverage.partial} · 仅文件名 {base.coverage.nameOnly}</small>}
      {!!base.recent?.[0]?.modified && <small title="最近一份资料的修改时间">资料修改于 {formatFileDate(base.recent[0].modified)}</small>}
    </span>
  </span>;
}

/** 相对知识库文件夹的位置，直接放在里面的为空；有多个文件夹时带上文件夹自己的名字。 */
function placeIn(base: Base, key: string) {
  const parent = parentPath(key), root = base.folders.filter(path => key.startsWith(path)).sort((a, b) => b.length - a.length)[0] ?? "";
  const rest = parent.slice(root.length).split("/").filter(Boolean);
  return [...(base.folders.length > 1 ? [root.split("/").filter(Boolean).pop() ?? "全部文件"] : []), ...rest].join(" / ");
}

/** 右键菜单：原生菜单只回传编号，按编号找到操作执行。 */
function showActions(menu: ReturnType<typeof useFileMenu>, event: MouseEvent<HTMLElement>, target: string, actions: ReturnType<typeof fileActions>) {
  event.preventDefault();
  menu.show(actions.map(item => "separator" in item ? item : { id: item.id, label: item.label, enabled: item.enabled }),
    id => actions.forEach(item => { if ("id" in item && item.id === id && item.enabled !== false) item.run(); }),
    { target, trigger: event.currentTarget.querySelector("button") ?? undefined, point: { x: event.clientX, y: event.clientY } });
}

/** 查找结果按文件归在一起：文件一行，下面是找到的各处原文，点哪一处就打开到哪里。 */
type Selection = { selected:Passage[]; toggle:(item:Passage)=>void; context:(item:Passage)=>void; allow:boolean };
function Results({ items, query, busy, covers, online, tools, selection }: { selection?:Selection; items: Passage[]; query: string; busy: boolean; covers: IndexCovers; online: boolean; tools: RowTools }) {
  const surface = useRef<HTMLUListElement>(null), menu = useFileMenu(surface, "knowledge");
  const groups = useMemo(() => {
    const map = new Map<string, Passage[]>();
    for (const item of items) map.set(item.key, [...map.get(item.key) ?? [], item]);
    return [...map.values()];
  }, [items]);
  const entries = useMemo(() => groups.map(([first]) => entryOf(first)), [groups]), local = useLocalStates(entries);
  return <><ul ref={surface} tabIndex={-1} className="kb-results" aria-busy={busy}>{groups.map(group => {
    const [file] = group, passages = group.filter(item => item.text);
    const open = (item: Passage) => tools.open({ ...item, path: item.key });
    return <li key={file.key} data-target={menu.target === file.key || undefined} onContextMenu={event => showActions(menu, event, file.key,
      fileActions(file, { online, local, onOpen: () => open(file), onFolder: tools.onOpenFolder, onAsk: tools.onAskFiles, onSimilar: tools.onSimilar, onRelated: tools.onRelated && (() => tools.onRelated!(file.key)) }))}>
      <button type="button" className="kb-hit" disabled={!online} title={file.key} onClick={() => open(file)}>
        <IndexIcon hit={file} covers={covers} offline={!online} size="row" />
        <span><strong><Highlight text={baseName(file.key)} query={query} /></strong><small>/{parentPath(file.key)}{!passages.length && " · 文件名匹配"}</small></span>
        {passages.length > 1 && <em>{passages.length} 处</em>}
        {localAvailable && <LocalBadge state={local[file.key]} />}</button>
      {passages.length > 0 && <ul>{passages.map((item, i) => { const place = placeLabel(item.key, item); return <li key={i}><button type="button" className="kb-passage" disabled={!online} title="打开到这里" onClick={() => open(item)}>
        <span className="kb-excerpt"><Highlight text={excerpt(item.text, query)} query={query} /></span>
        {(place || item.near) && <span className="kb-passage-place">{item.near && <em className="kb-near" title="没有出现查找的词，按意思匹配">意思相近</em>}{place}</span>}</button>
        {selection && <div className="kb-quote-actions"><button type="button" className="kb-link" disabled={!online} onClick={()=>selection.context(item)}>查看上下文</button>
          {selection.allow && <button type="button" className="kb-link" aria-pressed={selection.selected.includes(item)} disabled={!online || busy}
            onClick={()=>selection.toggle(item)}>{selection.selected.includes(item)?"已选中 · 取消":"选取这段"}</button>}</div>}</li>; })}</ul>}
    </li>; })}</ul>{menu.popup}</>;
}

/** 知识库里的文件，分页显示；只标出不能完整查找的，并可按这些状态筛选。分析有进展时重新读取当前页。 */
function Files({ base, invoke, covers, online, tools, choice, setChoice, versionedRedo, paused }: {
  choice:string; setChoice:(value:string)=>void; versionedRedo?:boolean; paused?:boolean; base: Base; invoke: Knowledge["invoke"]; covers: IndexCovers; online: boolean; tools: RowTools }) {
  const [data, setData] = useState<{ items: FileRow[]; filter: string; number: number }>(), [failure, setFailure] = useState(""), [wanted, setNumber] = useState(1);
  const { pageSize, changePageSize, sizes } = usePageSize("tessera:task-page:knowledge");
  const [diagnosis,setDiagnosis] = useState<FileRow>();
  const surface = useRef<HTMLElement>(null), menu = useFileMenu(surface, "knowledge");
  const entries = useMemo(() => (data?.items ?? []).filter(item => item.etag).map(entryOf), [data]), local = useLocalStates(entries);
  const total = count(base), issues = problems(base);
  const filter = issues.includes(choice) ? choice : "", matched = filter ? base.counts[filter] : total;
  const number = Math.min(wanted, Math.max(1, Math.ceil(matched / pageSize)));
  const version = JSON.stringify([base.revision,base.counts,base.folders,base.exclude]);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    void (async () => {
      const items: FileRow[] = [], end = number * pageSize;
      let next: number | null = end - pageSize;
      // 主进程每次最多返回 100 个。
      while (live && next !== null && next < end) {
        const page = await invoke("knowledgeFiles", { ids: [base.id], offset: next, state: filter || undefined }) as { items: FileRow[]; next: number | null };
        items.push(...page.items); next = page.next;
      }
      if (live) { setData({ items: items.slice(0, pageSize), filter, number }); setFailure(""); }
    })().catch(reason => { if (live) setFailure(explain(reason)); });
    return () => { live = false; };
  }, [invoke, base.id, version, number, pageSize, filter, retry]);
  // 换页后从第一行开始看。
  useEffect(() => { surface.current?.closest(".dk-content")?.scrollTo({ top: 0 }); }, [data?.number]);
  const warning = failure && <Notice tone="warning">{failure} <Button size="sm" onClick={()=>{ setFailure(""); setRetry(v=>v+1); }}>重试</Button></Notice>;
  const stale = !data || data.filter!==filter || data.number!==number || !!failure;
  const rowId = (item:FileRow)=>JSON.stringify([item.key,item.etag]);
  const target = (item:FileRow)=>({path:item.key,etag:item.etag!,size:item.size});
  const available = (item:FileRow)=>!stale && online && !!item.etag;
  const actions = batchActions(data?.items ?? [],rowId,[
    {label:"保留在本机",icon:"hardDrive",limit:200,accepts:item=>available(item) && !!localStore && local[item.key]?.state!=="pinned",
      apply:async rows=>{await localStore!.keep(rows.map(target));}},
    {label:"下载",icon:"download",limit:200,accepts:item=>available(item) && !!transfers,
      apply:async rows=>{await transfers!.download(rows.map(target));}},
    {label:paused ? "排队重新分析" : "重新分析",icon:"refresh",limit:100,
      accepts:item=>available(item) && !!versionedRedo && ["failed","unsupported","partial"].includes(item.state),
      apply:async rows=>{
        const result = await invoke("redo",rows.map(item=>({key:item.key,etag:item.etag,base:base.id}))) as {again:number};
        return {done:result.again,skipped:rows.length-result.again};
      }},
  ]);
  const batch = useTaskBatch((data?.items ?? []).map(item=>({key:rowId(item)})),actions,JSON.stringify([base.id,filter,number,pageSize]));
  if (failure && !data) return warning;
  if (!data) return <p className="kb-muted" role="status">正在读取文件…</p>;
  if (!total) return <EmptyState compact icon="folder" title="还没有文件" description="放进这些文件夹的文件会自动分析。" />;
  const rows = data.items.map(item => ({ item, place: placeIn(base, item.key) })), placed = rows.some(row => row.place);
  const hasLocal = localAvailable && entries.length > 0;
  const redo = (item: FileRow) => void invoke("redo", versionedRedo && item.etag ? [{key:item.key,etag:item.etag,base:base.id}] : item.key).then(value => {
    const { again, paused } = value as { again: number; paused?: boolean };
    if (again) toast.success(paused ? "已加入队列，继续分析后处理" : "正在重新分析"); else toast.info("这个文件没有需要重做的分析");
  }, reason => toast.error(explain(reason)));
  const showMenu = (event: MouseEvent<HTMLElement>, item: FileRow) => showActions(menu, event, item.key,
    fileActions(item, { online, local,
      detail:supportsIndexInfo && item.etag ? {label:"分析诊断",run:()=>setDiagnosis(item)} : undefined, onOpen: () => tools.open({ path: item.key, etag:item.etag }), onFolder: tools.onOpenFolder, onAsk: tools.onAskFiles, onSimilar: tools.onSimilar, onRelated: tools.onRelated && ["ready", "partial"].includes(item.state) ? () => tools.onRelated!(item.key) : undefined,
      onRedo: ["failed", "unsupported", "partial"].includes(item.state) ? () => redo(item) : undefined }));
  const pick = (key: string) => { setChoice(key); setNumber(1); };
  return <section ref={surface} tabIndex={-1} className="kb-files" aria-label="知识库里的文件" aria-busy={stale}>
    {warning}
    {issues.length > 0 && <div className="kb-filters" role="group" aria-label="按状态筛选">{["", ...issues].map(key => <button key={key} type="button" aria-pressed={filter === key} title={FILE_STATES[key]?.[1]} onClick={() => pick(key)}>
      {key && <i data-state={key} aria-hidden="true" />}{key ? FILE_STATES[key][0] : "全部"}<span>{(key ? base.counts[key] : total).toLocaleString()}</span></button>)}</div>}
    {filter && <p className="kb-muted kb-advice">{FILE_STATES[filter]?.[1]}
      {filter==="model" && <button type="button" className="kb-link" onClick={()=>void appSettings?.open("index")}>索引设置</button>}</p>}
    {batch.toolbar}{batch.dialog}
    {diagnosis?.etag && <Modal title="分析诊断" size="sm" onClose={()=>setDiagnosis(undefined)}>
      <p className="kb-diagnostic-path">/{diagnosis.key}</p>
      <div className="dk-ins-card"><IndexCard path={diagnosis.key} file={{etag:diagnosis.etag}} invoke={invoke} expanded/></div>
    </Modal>}
    <div className="kb-table" data-placed={placed || undefined} data-local={hasLocal || undefined}>
      <div className="kb-file-row kb-header">
        {batch.any && <Checkbox label="全选本页可操作文件" disabled={batch.busy} checked={batch.all} indeterminate={!batch.all && batch.some} onChange={batch.selectAll}/>}
        <div className="kb-file kb-files-head" aria-hidden="true"><span>名称</span>{placed && <span className="kb-file-place">子文件夹</span>}<span className="kb-file-size">大小</span>{hasLocal && <span className="dk-col-local" title="本机状态"><Icon name="hardDrive" size={13} /></span>}</div></div>
      <ul>{rows.map(({ item, place }) => <li key={rowId(item)} className="kb-file-row" data-selected={batch.selected.has(rowId(item)) || undefined} data-target={menu.target === item.key || undefined} onContextMenu={event => showMenu(event, item)}>
        {batch.any && <Checkbox label={"选择 "+item.key} disabled={batch.busy || !batch.selectable(rowId(item))} checked={batch.selected.has(rowId(item))} onChange={checked=>batch.toggle(rowId(item),checked)}/>}
        <button type="button" className="kb-file" disabled={!online} onClick={() => tools.open({ path: item.key, etag:item.etag })}>
        <span className="kb-file-name"><IndexIcon hit={{ ...item, etag: item.etag ?? "" }} covers={covers} offline={!online} size="row" /><strong title={item.key}>{baseName(item.key)}</strong>
          {!filter && item.state !== "ready" && FILE_STATES[item.state] && <em title={FILE_STATES[item.state][1]}><i data-state={item.state} aria-hidden="true" />{FILE_STATES[item.state][0]}</em>}</span>
        {placed && <span className="kb-file-place" title={place || undefined}>{place}</span>}
        <span className="kb-file-size">{formatBytes(item.size)}</span>{hasLocal && <span className="dk-col-local"><LocalBadge state={local[item.key]} /></span>}</button>
        {supportsIndexInfo && item.etag && <IconButton icon="info" size="sm" label={baseName(item.key)+" 的分析诊断"} onClick={()=>setDiagnosis(item)}/>}
      </li>)}</ul>
    </div>
    {menu.popup}
    <TaskPagination number={number} hasPrevious={number > 1} hasNext={number * pageSize < matched} previous={() => setNumber(number - 1)} next={() => setNumber(number + 1)} goto={setNumber}
      loading={!failure && data.number !== number} total={matched} pageSize={pageSize} changePageSize={size => { setNumber(1); changePageSize(size); }} sizes={sizes} />
  </section>;
}

function Detail({ initialFilter, base, list, knowledge, toolsHost, onAsk, onEdit, onRemove, onOpenFolder, onAskFiles, onSimilar }: Omit<RowTools, "open"> & { initialFilter?:string; base: Base; list: List; knowledge: Knowledge; toolsHost: HTMLElement | null;
  onAsk: (question?:string,items?:Passage[]) => void; onEdit: () => void; onRemove: () => void }) {
  const { invoke } = knowledge, online = useOnline(), preview = usePreview();
  const meaning = list.meaning;
  const [choice,setChoice] = useState(initialFilter ?? "");
  const [query, setQuery] = useState(""), [items, setItems] = useState<Passage[]>(), [failure, setFailure] = useState(""), [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const generation = useRef(0), text = query.trim();
  const [selected,setSelected]=useState<Passage[]>([]), [context,setContext]=useState<{source:Passage;target:ContextTarget}>();
  const [exact,setExact]=useState(false),[more,setMore]=useState(false),[fallback,setFallback]=useState(false);
  const selection:Selection={
    selected,allow:base.access!=="off",
    context:item=>setContext({source:item,target:{...item,ids:[base.id],query:text}}),
    toggle:item=>{
      if (selected.includes(item)) setSelected(selected.filter(x=>x!==item));
      else if (selected.length>=12) toast.info("一次最多引用 12 段");
      else setSelected([...selected,item]);
    },
  };
  // 与某个文件内容相近的文件；重新输入查找词时退出。
  const [related, setRelated] = useState<{ key: string; items?: Passage[]; failure?: string }>();
  const findRelated = useCallback((key:string) => { setQuery(""); setRelated({key}); }, []);
  const reference = related?.key;
  useEffect(() => {
    if (!reference) return;
    let live=true;
    setRelated({key:reference});
    void invoke("related",{ids:[base.id],key:reference}).then(value=>{
      if (live) setRelated({key:reference,items:(value as {items:Passage[]}).items.map(item=>({...item,near:undefined}))});
    }, reason=>{ if (live) setRelated({key:reference,failure:explain(reason)}); });
    return ()=>{ live=false; };
  },[invoke,base.id,base.revision,reference]);
  const search = useCallback(async () => {
    const id = ++generation.current;
    if (Array.from(text).length < 2) { setItems(undefined); setFailure(""); setLoading(false); return; }
    setLoading(true); setFailure("");
    try {
      const data = await invoke("knowledgeSearch", { ids:[base.id],terms:[text],limit:30,exact }) as {items:Passage[];more?:boolean;fallback?:boolean};
      if (id===generation.current) {
        setItems(data.items); setMore(!!data.more); setFallback(!!data.fallback);
        setSelected(old=>data.items.filter(x=>old.some(o=>o.key===x.key && o.revision===x.revision && o.segment===x.segment && o.text===x.text)));
      }
    }
    catch (reason) { if (id === generation.current) { setItems(undefined); setFailure(explain(reason)); } }
    finally { if (id === generation.current) setLoading(false); }
  }, [invoke, base.id, base.revision, text, exact]);
  useEffect(() => { const timer = window.setTimeout(() => void search(), 300); return () => { generation.current++; window.clearTimeout(timer); }; }, [search]);
  useEffect(()=>{ setSelected([]); setContext(undefined); setItems(undefined); setMore(false); setFallback(false); },[text,exact]);
  const act = async (op: string, value?: unknown) => {
    setWorking(true);
    try { await invoke(op, value); await knowledge.refresh(); } catch (reason) { toast.error(explain(reason)); } finally { setWorking(false); }
  };
  const { id, name, folders, exclude, origin } = base;
  const total = count(base), done = covered(base);
  // 有事可做或正在进行时才出现的第二行。
  const notes: ReactNode[] = [
    !!list.meaningLeft && <span key="left">正在计算含义，还剩 {list.meaningLeft.toLocaleString()} 份</span>,
    meaning && !meaning.ready && meaning.busy && <span key="model">正在下载含义模型 {formatBytes(meaning.bytes)} / {formatBytes(meaning.total)}</span>,
    meaning && !meaning.ready && !meaning.busy && meaning.error && <span key="error">{meaning.error}</span>,
    meaning && !meaning.ready && !meaning.busy && <button key="install" type="button" className="kb-link" disabled={working} onClick={() => void act("installMeaning")}>下载 {formatBytes(meaning.total)} 模型，按意思查找</button>,
    origin === "local" && !!base.counts.waiting && <button key="fetch" type="button" className="kb-link" onClick={onEdit}>自动下载只在云端的文件</button>,
    !!base.counts.model && <button key="engines" type="button" className="kb-link" onClick={() => void appSettings?.open("index")}>安装本机模型，识别图片和录音</button>,
  ].filter(Boolean);
  const open = (source: Place & { path: string; etag?: string }) => void openSource(preview, source, true).catch(reason => toast.error(api.errorMessage(reason, "无法打开原文")));
  const covers = useMemo(() => indexCovers(), [online]);
  useIndexBackfill(covers, online);
  useEffect(() => () => covers.close(), [covers]);
  const tools: RowTools = { open, onOpenFolder, onAskFiles, onSimilar, onRelated: supportsQuickSearch && meaning?.ready ? findRelated : undefined };
  // 正常完成不提示，停在需要处理的原因上才显示。
  const stopped = !list.busy && !!list.message && !/^(扫描完成|已更新)/.test(list.message);
  // 这些原因解除后自动继续，现在点「继续分析」只会马上再停下。
  const waits = /^(等待联网|正在播放|使用电池|设备温度|可用内存)/.test(list.message ?? "");
  return <div className="kb-detail">
    {toolsHost && createPortal(<>
      <button type="button" className="dk-button is-primary" disabled={base.access === "off"} title={base.access === "off" ? "已设为不允许助手使用" : undefined} onClick={()=>onAsk(text ? `请在所选知识库查找「${text}」，根据原文回答并标明出处。` : undefined)}><Icon name="sparkle" size={15} />问助手</button>
      <Menu label="更多操作" items={[{ label: "编辑", icon: "edit", onSelect: onEdit, restoreFocusOnSelect: true }, { label: "删除知识库", icon: "trash", danger: true, divider: true, onSelect: onRemove, restoreFocusOnSelect: true }]} />
    </>, toolsHost)}
    {base.uncovered.length > 0 && <Notice tone="warning"><p>{base.uncovered.map(folderLabel).join("、")} 已移出智能索引的分析目录，里面的文件现在查不到。</p>
      <Button size="sm" loading={working} onClick={() => void act("knowledgeSave", { id, name, folders, exclude, access: base.access, origin })}>重新加入</Button></Notice>}
    {stopped && <Notice tone="warning"><p>{list.message}</p>{!waits && <Button size="sm" loading={working} onClick={() => void act("resume")}>继续分析</Button>}</Notice>}
    <div className="kb-summary">
      <p>{folders.map(path => <button key={path} type="button" className="kb-link" title={`在文件页中打开 ${folderLabel(path)}`} onClick={() => onOpenFolder(path)}><Icon name="folder" size={14} /><span>{path ? path.split("/").filter(Boolean).join(" / ") : "全部文件"}</span></button>)}
        {exclude.length > 0 && <span title={exclude.map(folderLabel).join("\n")}>排除 {exclude.length} 个子文件夹</span>}
        <span>{base.coverage ? `已收录 ${total.toLocaleString()} 份文件` : total ? done === total ? `${total.toLocaleString()} 个文件全部可查找` : `${done.toLocaleString()} / ${total.toLocaleString()} 个文件可查找` : list.busy ? "正在核对文件" : "还没有文件"}</span>
        <span>{exact ? "精确匹配" : meaning?.ready ? "按关键词和意思查找" : "按关键词查找"}</span>
        <span title={access[base.access].hint}>{ASSISTANT[base.access]}</span>
        {list.busy && <span className="kb-busy"><i className="spinner" aria-hidden="true" />正在分析</span>}</p>
      {base.coverage && <p className="kb-coverage" aria-label="知识库覆盖情况">
        <span>正文可读 <b>{base.coverage.readable}</b></span><span>部分可读 <b>{base.coverage.partial}</b></span>
        <span title="没有可读取的正文，仍可按名称查找">仅文件名 <b>{base.coverage.nameOnly}</b></span>
        <span title="已计算含义的文件包含在可读文件中">含义已就绪 <b>{base.coverage.semantic} / {done}</b></span>
      </p>}
      {notes.length > 0 && <p>{notes}</p>}
    </div>
    <SearchInput value={query} label={`在「${name}」里查找`} placeholder="输入至少两个字查找正文或文件名，联网核对版本" onChange={value => { setRelated(undefined); setQuery(value); }} onClear={() => setQuery("")} onSubmit={() => void search()} />
    {Array.from(text).length===1 && <p className="kb-muted" role="status">再输入一个字即可查找。下方仍是文件列表。</p>}
    {supportsIndexSearch && Array.from(text).length>=2 && <div className="kb-query-actions">
      <button className="kb-link" type="button" aria-pressed={exact} onClick={()=>setExact(!exact)}>{exact?"✓ 精确匹配":"精确匹配"}</button>
      {items && <span role="status">{loading ? "正在查找…" : more ? "前 30 处匹配" : `${items.length} 处匹配`}</span>}
      {selection.allow && !!items?.some(x=>x.text) && <Button size="sm" disabled={loading || !online}
        onClick={()=>onAsk(`请按主题汇总「${text}」的选中匹配片段，逐项标明资料来源和位置。`,items.filter(x=>x.text).slice(0,12))}>
        {items.filter(x=>x.text).length>12?"汇总前 12 段":"汇总查找结果"}</Button>}
      {!!selected.length && <><Button size="sm" variant="primary" disabled={loading || !online}
        onClick={()=>onAsk(`请根据选中的 ${selected.length} 段原文解释「${text}」，标明出处。`,selected)}>引用 {selected.length} 段提问</Button>
        {new Set(selected.map(x=>x.key)).size>1 && <Button size="sm" disabled={loading || !online}
          onClick={()=>onAsk(`请逐份对比这些资料中关于「${text}」的约定，用表格列出异同，并逐份标明引用。`,selected)}>对比文件</Button>}</>}
    </div>}
    {fallback && <p className="kb-muted">含义模型暂不可用，本次仅按关键词查找。</p>}
    {context && <IndexContext target={context.target} invoke={invoke} close={()=>setContext(undefined)}
      quote={selection.allow && online && !loading && items?.includes(context.source) ? {
        selected:selected.includes(context.source), toggle:()=>selection.toggle(context.source),
      } : undefined}/>}
    <span className="sr-only" role="status">{loading ? "查找中" : items ? `找到 ${items.length} 处` : ""}</span>
    {failure && <Notice tone="warning">{failure}</Notice>}
    {related && <div className="ix-similar"><Icon name="copy" size={15} /><span>与「{baseName(related.key)}」内容相近的文件</span><Button icon="x" size="sm" variant="ghost" onClick={() => setRelated(undefined)}>退出</Button></div>}
    {related ? related.failure ? <Notice tone="warning">{related.failure}</Notice> : !related.items ? <p className="kb-muted" role="status">正在比较…</p>
      : related.items.length ? <Results items={related.items} query="" busy={false} covers={covers} online={online} tools={tools} />
      : <EmptyState icon="search" title="没有内容相近的文件" description="只比较这个知识库里已经计算含义的文件。" />
      : items ? items.length ? <Results selection={supportsIndexSearch ? selection : undefined} items={items} query={text} busy={loading} covers={covers} online={online} tools={tools} />
      : <EmptyState icon="search" title="没有找到" description="换一种说法再试。只查找已经分析的文件。" />
      : <Files choice={choice} setChoice={setChoice} versionedRedo={list.versionedRedo} paused={list.paused} base={base} invoke={invoke} covers={covers} online={online} tools={tools} />}
  </div>;
}

/** current 为打开的知识库编号，保存在外壳的浏览历史里，前进后退可用；操作按钮放进页头（toolsHost）。 */
export function KnowledgePage({ newFolder, onNewFolderUsed, onAskFiles, onSimilar, knowledge, current, onOpen, toolsHost, onStats, onAsk, onOpenFolder }: { /** 从文件页「用作知识库」带来的文件夹：打开新建弹框并填好。 */ newFolder?: string; onNewFolderUsed: () => void; onAskFiles?: (entries: Entry[]) => void; onSimilar?: (key: string) => void; knowledge: Knowledge; current: string; onOpen: (id: string) => void; toolsHost: HTMLElement | null; onStats: (text: string) => void; onAsk: (id: string, question?:string, items?:Passage[]) => void; onOpenFolder: (path: string) => void }) {
  const { list, error } = knowledge;
  const [search,setSearch] = useState(""), [attention,setAttention] = useState(false);
  const [jump,setJump] = useState<{id:string;state:string}>();
  useEffect(()=>{ if (!current) setJump(undefined); },[current]);
  const needsHelp = (item:Base)=>!!item.uncovered.length || !!problems(item).length;
  const visible = list?.bases.filter(item=>(!attention || needsHelp(item)) &&
    [item.name,...item.folders].some(value=>value.toLowerCase().includes(search.trim().toLowerCase()))) ?? [];
  const [editing, setEditing] = useState<Base | "new">(), [removing, setRemoving] = useState<Base>();
  const [preset, setPreset] = useState<string>();
  useEffect(() => { if (newFolder === undefined) return; setPreset(newFolder); setEditing("new"); onNewFolderUsed(); }, [newFolder, onNewFolderUsed]);
  const create = () => { setPreset(undefined); setEditing("new"); };
  const surface = useRef<HTMLUListElement>(null), menu = useFileMenu(surface, "knowledge");
  const base = list?.bases.find(item => item.id === current);
  const status = !list ? "" : (base ? `${count(base).toLocaleString()} 个文件` : `${list.bases.length} 个知识库`) + (list.busy ? " · 正在分析" : "");
  useEffect(() => { onStats(status); }, [onStats, status]);
  const dialogs: ReactNode = <>
    {editing && <KnowledgeDialog knowledge={knowledge} folder={editing === "new" ? preset : undefined} initial={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)} onSaved={id => { setEditing(undefined); onOpen(id); }} />}
    {removing && <ConfirmDialog title={`删除知识库「${removing.name}」？`} confirmLabel="删除" onClose={() => setRemoving(undefined)}
      description="文件、已有的索引和其他知识库都不受影响。文件夹仍在智能索引的分析目录里，需要时可在索引设置中移除。"
      onConfirm={async () => { try { await knowledge.invoke("knowledgeDelete", removing.id); await knowledge.refresh(); setRemoving(undefined); onOpen(""); } catch (reason) { toast.error(explain(reason)); } }} />}
  </>;
  if (!list) return error ? <EmptyState icon="alert" title="知识库暂不可用" description={error} /> : <p role="status">正在读取知识库…</p>;
  if (base) return <><Detail initialFilter={jump?.id===base.id ? jump.state : undefined} key={JSON.stringify([base.id,base.folders,base.exclude,base.uncovered,base.access])} base={base} list={list} knowledge={knowledge} toolsHost={toolsHost} onAsk={(question,items) => onAsk(base.id,question,items)} onEdit={() => setEditing(base)}
    onRemove={() => setRemoving(base)} onOpenFolder={onOpenFolder} onAskFiles={onAskFiles} onSimilar={onSimilar} />{dialogs}</>;
  if (!list.bases.length) return <><EmptyState icon="graduation" title="用自己的文件回答问题"
    description="选几个文件夹组成知识库，在这里直接查找，或在文件助手里选用。打开「仅依据知识库」后，助手需要引用库内原文才能回答。"
    action={<Button variant="primary" icon="plus" onClick={create}>新建知识库</Button>} />{dialogs}</>;
  return <div className="kb-page">
    {toolsHost && createPortal(<button type="button" className="dk-button is-primary" onClick={create}><Icon name="plus" size={15} />新建知识库</button>, toolsHost)}
    {(list.bases.length>1 || search || attention) && <div className="kb-browse">
      <SearchInput label="筛选知识库" placeholder="查找知识库或文件夹" value={search} onChange={setSearch}/>
      <div className="kb-filters"><button type="button" aria-pressed={attention} onClick={()=>setAttention(!attention)}>需要处理 <span>{list.bases.filter(needsHelp).length}</span></button></div>
    </div>}
    {!visible.length && <EmptyState compact icon="search" title="没有符合条件的知识库" action={<Button size="sm" onClick={()=>{setSearch("");setAttention(false);}}>清除筛选</Button>}/>}
    <ul ref={surface} tabIndex={-1} className="kb-list">{visible.map(item => <li key={item.id} data-target={menu.target === item.id || undefined} onContextMenu={event => {
      event.preventDefault();
      menu.show([{ id: "open", label: "打开" }, { id: "ask", label: "问助手", enabled: item.access !== "off" }, { separator: true }, { id: "edit", label: "编辑" }, { separator: true }, { id: "delete", label: "删除知识库" }], id => {
        if (id === "open") onOpen(item.id); else if (id === "ask") onAsk(item.id); else if (id === "edit") setEditing(item); else setRemoving(item);
      }, { target: item.id, trigger: event.currentTarget.querySelector("button") ?? undefined, point: { x: event.clientX, y: event.clientY } });
    }}>
      <button type="button" className="kb-item" onClick={() => onOpen(item.id)}>
        <span className="kb-item-icon" aria-hidden="true"><Icon name="graduation" size={20} /></span>
        <span className="kb-item-name"><strong title={item.name}>{item.name}</strong>
          <small title={item.folders.map(folderLabel).join("\n")}><span>{item.folders.map(path => path.split("/").filter(Boolean).join(" / ") || "全部文件").join("、")}</span></small></span>
        <span className="kb-item-meta"><Progress base={item} busy={list.busy} /></span>
      </button>
      <div className="kb-issues">
        {!!item.uncovered.length && <button type="button" className="kb-warning" onClick={()=>onOpen(item.id)}>{item.uncovered.length} 个目录未覆盖</button>}
        {problems(item).map(state=><button type="button" key={state} data-state={state} title={FILE_STATES[state][1]}
          onClick={()=>{setJump({id:item.id,state});onOpen(item.id);}}>{FILE_STATES[state][0]} {item.counts[state]}</button>)}
        {!needsHelp(item) && !!count(item) && <span><Icon name="checkCircle" size={13}/>分析完成</span>}
      </div>
      <div className="kb-item-foot"><small title={access[item.access].hint}>{ASSISTANT[item.access]}</small>
      <Button size="sm" variant="ghost" icon="sparkle" disabled={item.access === "off"} onClick={() => onAsk(item.id)}>问助手</Button>
      <Menu label={`「${item.name}」的更多操作`} items={[{ label: "编辑", icon: "edit", onSelect: () => setEditing(item), restoreFocusOnSelect: true },
        { label: "删除知识库", icon: "trash", danger: true, divider: true, onSelect: () => setRemoving(item), restoreFocusOnSelect: true }]} /></div>
    </li>)}</ul>
    {menu.popup}
    {dialogs}
  </div>;
}
