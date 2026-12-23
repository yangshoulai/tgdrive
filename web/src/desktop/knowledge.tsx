/**
 * 个人知识库（docs/smart-index-design.md §18）：选几个普通文件夹组成一个知识库，自己查找，或在文件助手里选用。
 * 定义与索引都在这台电脑上（主进程的 smart-index:request，knowledge* 操作），这里只有界面与「本次选用了哪些知识库」。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { Button, Checkbox, ConfirmDialog, EmptyState, Field, Icon, IconButton, Menu, Modal, Notice, SearchInput, formatBytes, formatFileDate, toast } from "../ui";
import type { KnowledgePicker } from "../user/assistant-knowledge";
import { FolderPicker } from "../user/folders";
import { usePreview } from "../user/preview-host";
import { openSource, placeLabel, type Place } from "../user/source-link";
import { useFileMenu } from "./file-menu";
import type { Entry } from "./files";
import { Highlight, IndexIcon, entryOf, fileActions, indexCovers, matched, useIndexBackfill, type IndexCovers } from "./index-files";
import { LocalBadge, localAvailable, useLocalStates } from "./local";
import { appSettings, localStore, onIndexReset, smartIndex, supportsKnowledge, supportsQuickSearch, useOnline } from "./native";
import { explain, states, type ModelState } from "./smart-index";
import { TaskPagination } from "./task-table";
import { usePageSize } from "../pagination";

type Access = "always" | "ask" | "off";
type Origin = "local" | "fetch" | "keep";
type Draft = { id?: string; name: string; folders: string[]; exclude: string[]; access: Access; origin: Origin };
export type Base = Draft & { id: string; created: number; counts: Record<string, number>; /** 最近更新的几个文件，旧外壳没有。 */ recent?: { key: string; etag: string; kind: string; modified?: number }[]; uncovered: string[] };
type List = { bases: Base[]; kinds?: string[]; busy: boolean; message: string; meaning?: ModelState; /** 还有多少份内容没有计算含义。 */ meaningLeft?: number };
type Passage = Place & { key: string; etag: string; kind: string; size: number; state: string; text: string; named?: boolean; /** 没有出现查询的词，只按意思匹配。 */ near?: boolean };
/** 文件在知识库里的状态：名称与悬停说明。 */
const FILE_STATES: Record<string, [string, string?]> = {
  ready: ["可查找"],
  partial: ["部分可查找", "已经读出的文字可以查找。其余内容（如语音、视频画面）还在等本机副本，或者没有全部读出"],
  model: ["待安装模型", "识别图片和录音需要先安装本机模型"],
  waiting: ["等待本机内容", "保存到本机后自动分析。可以把文件夹设为「始终保留」，或在知识库设置里允许自动下载（超过 32 MB 的只能先保存到本机）"],
  failed: ["分析失败", "稍后会自动重试，也可以在「智能索引」里重试失败项"],
  large: ["文件过大", "存在本机的 PDF、Office、电子书和压缩包最大 200 MB，图片 32 MB，文本 8 MB"],
  unsupported: ["读不出文字", "格式不支持、文件已加密或损坏，或者里面没有文字"],
};
type FileRow = { key: string; size: number; state: string; kind: string; /** 旧外壳没有，此时不显示本机状态和封面。 */ etag?: string };
/** 文件行的操作：打开原文、所在文件夹、问助手、找相似图片。 */
type RowTools = { open: (source: Place & { path: string; etag?: string }) => void; onOpenFolder: (path: string) => void; onAskFiles?: (entries: Entry[]) => void; onSimilar?: (key: string) => void; /** 找内容相近的文件，要装好含义模型。 */ onRelated?: (key: string) => void };
type Estimate = { total: number; ready: number; local: number; fetch: number; bytes: number; other: number };

const access: Record<Access, { label: string; short: string; hint: string }> = {
  always: { label: "选用后直接查找", short: "直接查找", hint: "在助手里选用这个知识库就算同意，不再逐次询问。" },
  ask: { label: "每个对话确认一次", short: "每个对话确认", hint: "每个对话第一次查找时询问，同意后该对话不再询问。" },
  off: { label: "不允许助手使用", short: "不允许", hint: "只能在这里自己查找。" },
};
const ASSISTANT: Record<Access, string> = { always: "助手可直接查找", ask: "助手每个对话确认一次", off: "不允许助手使用" };
const count = (base: Base) => Object.values(base.counts).reduce((a, n) => a + n, 0);
const covered = (base: Base) => (base.counts.ready ?? 0) + (base.counts.partial ?? 0);
const folderLabel = (path: string) => ["全部文件", ...path.split("/").filter(Boolean)].join(" / ");

/** 外壳里只有一份：知识库列表、助手选用了哪些、主进程调用。enabled 为智能索引总开关。 */
export function useKnowledge(session: api.Session, enabled: boolean, active: boolean) {
  const on = enabled && supportsKnowledge && !!session.unlocked;
  const { csrf_token: csrf, bucket_id: bucket } = session;
  const [list, setList] = useState<List>();
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const invoke = useCallback(async (op: string, value?: unknown) => {
    if (!smartIndex || !bucket) throw new Error("请先登录");
    return smartIndex({ op, value, csrf, bucket });
  }, [csrf, bucket]);
  const alive = useRef(0);
  const refresh = useCallback(async () => {
    if (!on || document.hidden) return;
    const id = alive.current;
    try { const value = await invoke("knowledge") as List; if (id === alive.current) { setList(value); setError(""); } }
    catch (reason) { if (id === alive.current) setError(explain(reason)); }
  }, [on, invoke]);
  // 换账号、锁定、清除索引：列表与选用状态都不保留。
  useEffect(() => {
    const reset = () => { alive.current++; setList(undefined); setPicked([]); };
    reset();
    const off = onIndexReset?.(() => { alive.current++; setPicked([]); window.setTimeout(() => void refresh(), 300); });
    return () => { off?.(); reset(); };
  }, [refresh]);
  const busy = !!list?.busy || !!list?.meaning?.busy;
  useEffect(() => {
    if (!on) return;
    void refresh();
    if (!active) return;
    const timer = window.setInterval(() => void refresh(), busy ? 2000 : 15_000);
    return () => window.clearInterval(timer);
  }, [on, active, busy, refresh]);
  // 只保留仍然存在且允许助手使用的。
  const selected = useMemo(() => picked.filter(id => list?.bases.some(base => base.id === id && base.access !== "off")), [picked, list]);
  const select = useCallback((ids: string[]) => {
    // 取消任何一个都立即撤销主进程里的授权，正在进行的查找也不再返回。
    if (selected.some(id => !ids.includes(id))) void invoke("revokeAssistant").catch(() => undefined);
    setPicked(ids);
  }, [selected, invoke]);
  return { on, list, error, invoke, refresh, selected, select };
}
export type Knowledge = ReturnType<typeof useKnowledge>;

/** 交给文件助手的选择器数据。 */
export function knowledgePicker(knowledge: Knowledge, onManage: () => void): KnowledgePicker | undefined {
  if (!knowledge.on || !knowledge.list) return undefined;
  return { selected: knowledge.selected, onChange: knowledge.select, onManage, items: knowledge.list.bases.map(base => ({
    id: base.id, name: base.name, detail: `${covered(base).toLocaleString()} / ${count(base).toLocaleString()} 个文件可用${base.access === "ask" ? " · 每个对话确认一次" : ""}`,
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
  const [estimate, setEstimate] = useState<Estimate>(), [failure, setFailure] = useState(""), [saving, setSaving] = useState(false);
  const { invoke } = knowledge, meaning = knowledge.list?.meaning;
  const [understand, setUnderstand] = useState(true);
  const offer = !!meaning && !meaning.ready && !meaning.busy;
  const scope = JSON.stringify([draft.folders, draft.exclude]);
  useEffect(() => {
    setEstimate(undefined); setFailure("");
    if (!draft.folders.length) return;
    let live = true;
    const timer = window.setTimeout(() => void invoke("knowledgeEstimate", { folders: draft.folders, exclude: draft.exclude })
      .then(value => { if (live) setEstimate(value as Estimate); }, reason => { if (live) setFailure(explain(reason)); }), 200);
    return () => { live = false; window.clearTimeout(timer); };
  }, [scope, invoke]);
  const change = (patch: Partial<Draft>) => setDraft(value => ({ ...value, ...patch }));
  const add = () => {
    const key = pick!;
    // 名称留空时用第一个文件夹的名字。
    change({ [key]: [...draft[key], folder], ...(key === "folders" && !draft.name.trim() && folder ? { name: folder.replace(/\/$/, "").split("/").pop()!.slice(0, 48) } : {}) });
    setPick(undefined);
  };
  const save = async () => {
    setSaving(true);
    try {
      const base = await invoke("knowledgeSave", draft) as Base;
      if (draft.origin === "keep") await localStore?.keep(base.folders.map(path => ({ path }))).catch(() => toast.error("知识库已保存，但没能把文件夹设为始终保留，请在文件页重试"));
      if (offer && understand) await invoke("installMeaning").catch(reason => toast.error(explain(reason)));
      await knowledge.refresh();
      onSaved(base.id);
    } catch (reason) { toast.error(explain(reason)); setSaving(false); }
  };
  const downloads = draft.origin === "fetch" && estimate?.fetch ? formatBytes(estimate.bytes) : "";
  const ready = !!draft.name.trim() && draft.folders.length > 0;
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
      {failure ? <Notice tone="warning">{failure}</Notice> : draft.folders.length > 0 && <p className="kb-muted" role="status">{!estimate ? "正在统计文件…"
        : estimate.total ? <>共 {estimate.total.toLocaleString()} 个文件：{[estimate.ready && `${estimate.ready.toLocaleString()} 个已分析`, estimate.local && `${estimate.local.toLocaleString()} 个在本机、待分析`,
          estimate.fetch && `${estimate.fetch.toLocaleString()} 个只在云端（${formatBytes(estimate.bytes)}）`, estimate.other && `${estimate.other.toLocaleString()} 个没有可分析的文字或过大`].filter(Boolean).join("，")}。</> : "文件夹里还没有文件，以后加入的文件会自动分析。"}</p>}
    </section>
    <section className="kb-form-section"><strong>只在云端的文件</strong>
      <Choice name="只在云端的文件" value={draft.origin} onChange={origin => change({ origin })} options={[
        { value: "fetch", label: "自动下载", hint: "逐个下载，提取文字后立即丢弃原件，不占用磁盘。以后新增的文件也会处理。" },
        { value: "keep", label: "下载并保留", hint: "文件夹设为「始终保留」，包括视频等所有文件，断网也能打开原件。", disabled: !localStore || draft.folders.includes("") },
        { value: "local", label: "不下载", hint: "只分析已经保存在这台电脑上的文件。" },
      ]} />{initial?.origin === "keep" && draft.origin !== "keep" && <p className="kb-muted">文件夹仍会「始终保留」，需要释放空间时请在文件页取消。</p>}</section>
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

function Meter({ base }: { base: Base }) {
  return <div className="ix-meter" aria-hidden="true">{Object.keys(states).filter(key => base.counts[key]).map(key => <span key={key} data-state={key} style={{ flexGrow: base.counts[key] }} />)}</div>;
}
function Progress({ base, busy }: { base: Base; busy: boolean }) {
  const total = count(base), done = covered(base);
  return <span className="kb-progress"><span className="kb-count">{total ? done === total ? `${total.toLocaleString()} 个文件` : `${done.toLocaleString()} / ${total.toLocaleString()} 个文件可用` : busy ? "正在核对文件" : "还没有文件"}</span>
    {total > 0 && done < total && <Meter base={base} />}</span>;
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
function Results({ items, query, busy, covers, online, tools }: { items: Passage[]; query: string; busy: boolean; covers: IndexCovers; online: boolean; tools: RowTools }) {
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
        {(place || item.near) && <span className="kb-passage-place">{item.near && <em className="kb-near" title="没有出现查找的词，按意思匹配">意思相近</em>}{place}</span>}</button></li>; })}</ul>}
    </li>; })}</ul>{menu.popup}</>;
}

/** 知识库里的文件，分页显示；只标出不能完整查找的，并可按这些状态筛选。分析有进展时重新读取当前页。 */
function Files({ base, invoke, covers, online, tools }: { base: Base; invoke: Knowledge["invoke"]; covers: IndexCovers; online: boolean; tools: RowTools }) {
  const [data, setData] = useState<{ items: FileRow[]; filter: string; number: number }>(), [failure, setFailure] = useState(""), [wanted, setNumber] = useState(1);
  const { pageSize, changePageSize, sizes } = usePageSize("tessera:task-page:knowledge");
  const [choice, setChoice] = useState("");
  const surface = useRef<HTMLElement>(null), menu = useFileMenu(surface, "knowledge");
  const entries = useMemo(() => (data?.items ?? []).filter(item => item.etag).map(entryOf), [data]), local = useLocalStates(entries);
  const total = count(base), issues = Object.keys(FILE_STATES).filter(key => key !== "ready" && base.counts[key]);
  const filter = issues.includes(choice) ? choice : "", matched = filter ? base.counts[filter] : total;
  const number = Math.min(wanted, Math.max(1, Math.ceil(matched / pageSize)));
  const version = JSON.stringify([base.counts, base.folders, base.exclude]);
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
  }, [invoke, base.id, version, number, pageSize, filter]);
  // 换页后从第一行开始看。
  useEffect(() => { surface.current?.closest(".dk-content")?.scrollTo({ top: 0 }); }, [data?.number]);
  if (failure) return <Notice tone="warning">{failure}</Notice>;
  if (!data) return <p className="kb-muted" role="status">正在读取文件…</p>;
  if (!total) return <EmptyState compact icon="folder" title="还没有文件" description="放进这些文件夹的文件会自动分析。" />;
  const rows = data.items.map(item => ({ item, place: placeIn(base, item.key) })), placed = rows.some(row => row.place);
  const hasLocal = localAvailable && entries.length > 0;
  const redo = (item: FileRow) => void invoke("redo", item.key).then(value => {
    const { again, paused } = value as { again: number; paused?: boolean };
    if (again) toast.success(paused ? "已加入队列，继续分析后处理" : "正在重新分析"); else toast.info("这个文件没有需要重做的分析");
  }, reason => toast.error(explain(reason)));
  const showMenu = (event: MouseEvent<HTMLElement>, item: FileRow) => showActions(menu, event, item.key,
    fileActions(item, { online, local, onOpen: () => tools.open({ path: item.key }), onFolder: tools.onOpenFolder, onAsk: tools.onAskFiles, onSimilar: tools.onSimilar, onRelated: tools.onRelated && ["ready", "partial"].includes(item.state) ? () => tools.onRelated!(item.key) : undefined,
      onRedo: ["failed", "unsupported", "partial"].includes(item.state) ? () => redo(item) : undefined }));
  const pick = (key: string) => { setChoice(key); setNumber(1); };
  return <section ref={surface} tabIndex={-1} className="kb-files" aria-label="知识库里的文件" aria-busy={data.filter !== filter || data.number !== number}>
    {issues.length > 0 && <div className="kb-filters" role="group" aria-label="按状态筛选">{["", ...issues].map(key => <button key={key} type="button" aria-pressed={filter === key} title={FILE_STATES[key]?.[1]} onClick={() => pick(key)}>
      {key && <i data-state={key} aria-hidden="true" />}{key ? FILE_STATES[key][0] : "全部"}<span>{(key ? base.counts[key] : total).toLocaleString()}</span></button>)}</div>}
    <div className="kb-table" data-placed={placed || undefined} data-local={hasLocal || undefined}>
      <div className="kb-file kb-files-head" aria-hidden="true"><span>名称</span>{placed && <span className="kb-file-place">子文件夹</span>}<span className="kb-file-size">大小</span>{hasLocal && <span className="dk-col-local" title="本机状态"><Icon name="hardDrive" size={13} /></span>}</div>
      <ul>{rows.map(({ item, place }) => <li key={item.key} data-target={menu.target === item.key || undefined} onContextMenu={event => showMenu(event, item)}><button type="button" className="kb-file" disabled={!online} onClick={() => tools.open({ path: item.key })}>
        <span className="kb-file-name"><IndexIcon hit={{ ...item, etag: item.etag ?? "" }} covers={covers} offline={!online} size="row" /><strong title={item.key}>{baseName(item.key)}</strong>
          {!filter && item.state !== "ready" && FILE_STATES[item.state] && <em title={FILE_STATES[item.state][1]}><i data-state={item.state} aria-hidden="true" />{FILE_STATES[item.state][0]}</em>}</span>
        {placed && <span className="kb-file-place" title={place || undefined}>{place}</span>}
        <span className="kb-file-size">{formatBytes(item.size)}</span>{hasLocal && <span className="dk-col-local"><LocalBadge state={local[item.key]} /></span>}</button></li>)}</ul>
    </div>
    {menu.popup}
    <TaskPagination number={number} hasPrevious={number > 1} hasNext={number * pageSize < matched} previous={() => setNumber(number - 1)} next={() => setNumber(number + 1)} goto={setNumber}
      loading={data.number !== number} total={matched} pageSize={pageSize} changePageSize={size => { setNumber(1); changePageSize(size); }} sizes={sizes} />
  </section>;
}

function Detail({ base, list, knowledge, toolsHost, onAsk, onEdit, onRemove, onOpenFolder, onAskFiles, onSimilar }: Omit<RowTools, "open"> & { base: Base; list: List; knowledge: Knowledge; toolsHost: HTMLElement | null;
  onAsk: () => void; onEdit: () => void; onRemove: () => void }) {
  const { invoke } = knowledge, online = useOnline(), preview = usePreview();
  const meaning = list.meaning;
  const [query, setQuery] = useState(""), [items, setItems] = useState<Passage[]>(), [failure, setFailure] = useState(""), [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const generation = useRef(0), text = query.trim();
  // 与某个文件内容相近的文件；重新输入查找词时退出。
  const [related, setRelated] = useState<{ key: string; items?: Passage[]; failure?: string }>();
  const findRelated = useCallback((key: string) => {
    setQuery(""); setRelated({ key });
    invoke("related", { ids: [base.id], key }).then(value => setRelated(now => now?.key === key ? { key, items: (value as { items: Passage[] }).items.map(item => ({ ...item, near: undefined })) } : now),
      reason => setRelated(now => now?.key === key ? { key, failure: explain(reason) } : now));
  }, [invoke, base.id]);
  const search = useCallback(async () => {
    const id = ++generation.current;
    if (text.length < 2) { setItems(undefined); setFailure(""); setLoading(false); return; }
    setLoading(true); setFailure("");
    try { const data = await invoke("knowledgeSearch", { ids: [base.id], terms: [text], limit: 30 }) as { items: Passage[] }; if (id === generation.current) setItems(data.items); }
    catch (reason) { if (id === generation.current) { setItems(undefined); setFailure(explain(reason)); } }
    finally { if (id === generation.current) setLoading(false); }
  }, [invoke, base.id, text]);
  useEffect(() => { const timer = window.setTimeout(() => void search(), 300); return () => { generation.current++; window.clearTimeout(timer); }; }, [search]);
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
  const open = (source: Place & { path: string; etag?: string }) => void openSource(preview, source).catch(reason => toast.error(api.errorMessage(reason, "无法打开原文")));
  const covers = useMemo(() => indexCovers(), [online]);
  useIndexBackfill(covers, online);
  useEffect(() => () => covers.close(), [covers]);
  const tools: RowTools = { open, onOpenFolder, onAskFiles, onSimilar, onRelated: supportsQuickSearch && meaning?.ready ? findRelated : undefined };
  // 正常完成不提示，停在需要处理的原因上才显示。
  const stopped = !list.busy && !!list.message && !/^(扫描完成|已更新)/.test(list.message);
  return <div className="kb-detail">
    {toolsHost && createPortal(<>
      <button type="button" className="dk-button is-primary" disabled={base.access === "off"} title={base.access === "off" ? "已设为不允许助手使用" : undefined} onClick={onAsk}><Icon name="sparkle" size={15} />问助手</button>
      <Menu label="更多操作" items={[{ label: "编辑", icon: "edit", onSelect: onEdit, restoreFocusOnSelect: true }, { label: "删除知识库", icon: "trash", danger: true, divider: true, onSelect: onRemove, restoreFocusOnSelect: true }]} />
    </>, toolsHost)}
    {base.uncovered.length > 0 && <Notice tone="warning"><p>{base.uncovered.map(folderLabel).join("、")} 已移出智能索引的分析目录，里面的文件现在查不到。</p>
      <Button size="sm" loading={working} onClick={() => void act("knowledgeSave", { id, name, folders, exclude, access: base.access, origin })}>重新加入</Button></Notice>}
    {stopped && <Notice tone="warning"><p>{list.message}</p>{list.message !== "等待联网" && <Button size="sm" loading={working} onClick={() => void act("resume")}>继续分析</Button>}</Notice>}
    <div className="kb-summary">
      <p>{folders.map(path => <button key={path} type="button" className="kb-link" title={`在文件页中打开 ${folderLabel(path)}`} onClick={() => onOpenFolder(path)}><Icon name="folder" size={14} /><span>{path ? path.split("/").filter(Boolean).join(" / ") : "全部文件"}</span></button>)}
        {exclude.length > 0 && <span title={exclude.map(folderLabel).join("\n")}>排除 {exclude.length} 个子文件夹</span>}
        <span>{total ? done === total ? `${total.toLocaleString()} 个文件全部可查找` : `${done.toLocaleString()} / ${total.toLocaleString()} 个文件可查找` : list.busy ? "正在核对文件" : "还没有文件"}</span>
        <span>{meaning?.ready ? "按关键词和意思查找" : "按关键词查找"}</span>
        <span title={access[base.access].hint}>{ASSISTANT[base.access]}</span>
        {list.busy && <span className="kb-busy"><i className="spinner" aria-hidden="true" />正在分析</span>}</p>
      {notes.length > 0 && <p>{notes}</p>}
    </div>
    <SearchInput value={query} label={`在「${name}」里查找`} placeholder="查找内容或文件名，只在本机进行" onChange={value => { setRelated(undefined); setQuery(value); }} onClear={() => setQuery("")} onSubmit={() => void search()} />
    <span className="sr-only" role="status">{loading ? "查找中" : items ? `找到 ${items.length} 处` : ""}</span>
    {failure && <Notice tone="warning">{failure}</Notice>}
    {related && <div className="ix-similar"><Icon name="copy" size={15} /><span>与「{baseName(related.key)}」内容相近的文件</span><Button icon="x" size="sm" variant="ghost" onClick={() => setRelated(undefined)}>退出</Button></div>}
    {related ? related.failure ? <Notice tone="warning">{related.failure}</Notice> : !related.items ? <p className="kb-muted" role="status">正在比较…</p>
      : related.items.length ? <Results items={related.items} query="" busy={false} covers={covers} online={online} tools={tools} />
      : <EmptyState icon="search" title="没有内容相近的文件" description="只比较这个知识库里已经计算含义的文件。" />
      : items ? items.length ? <Results items={items} query={text} busy={loading} covers={covers} online={online} tools={tools} />
      : <EmptyState icon="search" title="没有找到" description="换一种说法再试。只查找已经分析的文件。" />
      : <Files base={base} invoke={invoke} covers={covers} online={online} tools={tools} />}
  </div>;
}

/** current 为打开的知识库编号，保存在外壳的浏览历史里，前进后退可用；操作按钮放进页头（toolsHost）。 */
export function KnowledgePage({ newFolder, onNewFolderUsed, onAskFiles, onSimilar, knowledge, current, onOpen, toolsHost, onStats, onAsk, onOpenFolder }: { /** 从文件页「用作知识库」带来的文件夹：打开新建弹框并填好。 */ newFolder?: string; onNewFolderUsed: () => void; onAskFiles?: (entries: Entry[]) => void; onSimilar?: (key: string) => void; knowledge: Knowledge; current: string; onOpen: (id: string) => void; toolsHost: HTMLElement | null; onStats: (text: string) => void; onAsk: (id: string) => void; onOpenFolder: (path: string) => void }) {
  const { list, error } = knowledge;
  const [editing, setEditing] = useState<Base | "new">(), [removing, setRemoving] = useState<Base>();
  const [preset, setPreset] = useState<string>();
  useEffect(() => { if (newFolder === undefined) return; setPreset(newFolder); setEditing("new"); onNewFolderUsed(); }, [newFolder, onNewFolderUsed]);
  const create = () => { setPreset(undefined); setEditing("new"); };
  const surface = useRef<HTMLUListElement>(null), menu = useFileMenu(surface, "knowledge");
  const online = useOnline(), covers = useMemo(() => indexCovers(), [online]);
  useIndexBackfill(covers, online);
  useEffect(() => () => covers.close(), [covers]);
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
  if (base) return <><Detail key={base.id} base={base} list={list} knowledge={knowledge} toolsHost={toolsHost} onAsk={() => onAsk(base.id)} onEdit={() => setEditing(base)}
    onRemove={() => setRemoving(base)} onOpenFolder={onOpenFolder} onAskFiles={onAskFiles} onSimilar={onSimilar} />{dialogs}</>;
  if (!list.bases.length) return <><EmptyState icon="graduation" title="用自己的文件回答问题"
    description="选几个文件夹组成知识库，在这里直接查找，或在文件助手里选用。助手只根据这些文件回答，并标出来自哪个文件的第几页。"
    action={<Button variant="primary" icon="plus" onClick={create}>新建知识库</Button>} />{dialogs}</>;
  return <div className="kb-page">
    {toolsHost && createPortal(<button type="button" className="dk-button is-primary" onClick={create}><Icon name="plus" size={15} />新建知识库</button>, toolsHost)}
    <ul ref={surface} tabIndex={-1} className="kb-list">{list.bases.map(item => <li key={item.id} data-target={menu.target === item.id || undefined} onContextMenu={event => {
      event.preventDefault();
      menu.show([{ id: "open", label: "打开" }, { id: "ask", label: "问助手", enabled: item.access !== "off" }, { separator: true }, { id: "edit", label: "编辑" }, { separator: true }, { id: "delete", label: "删除知识库" }], id => {
        if (id === "open") onOpen(item.id); else if (id === "ask") onAsk(item.id); else if (id === "edit") setEditing(item); else setRemoving(item);
      }, { target: item.id, trigger: event.currentTarget.querySelector("button") ?? undefined, point: { x: event.clientX, y: event.clientY } });
    }}>
      <button type="button" className="kb-item" onClick={() => onOpen(item.id)}>
        <span className="kb-item-name"><strong>{item.name}</strong><small title={item.folders.map(folderLabel).join("\n")}>{item.folders.map(folderLabel).join("、")}</small></span>
        <span className="kb-item-covers" aria-hidden="true">{item.recent?.length ? item.recent.map(file => <IndexIcon key={file.key + file.etag} hit={file} covers={covers} offline={!online} />) : <Icon name="graduation" size={24} />}
          {!!item.recent?.[0]?.modified && <small>{formatFileDate(item.recent[0].modified)} 更新</small>}</span>
        <Progress base={item} busy={list.busy} />
      </button>
      <div className="kb-item-foot">{item.uncovered.length > 0 ? <span className="kb-warning"><Icon name="alert" size={13} />有文件夹不在分析目录里</span> : <small title={access[item.access].hint}>{ASSISTANT[item.access]}</small>}
      <Button size="sm" variant="ghost" icon="sparkle" disabled={item.access === "off"} onClick={() => onAsk(item.id)}>问助手</Button>
      <Menu label={`「${item.name}」的更多操作`} items={[{ label: "编辑", icon: "edit", onSelect: () => setEditing(item), restoreFocusOnSelect: true },
        { label: "删除知识库", icon: "trash", danger: true, divider: true, onSelect: () => setRemoving(item), restoreFocusOnSelect: true }]} /></div>
    </li>)}</ul>
    {menu.popup}
    {dialogs}
  </div>;
}
