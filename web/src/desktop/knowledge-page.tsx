/** 知识库页面 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { LoadingState, Button, Checkbox, ConfirmDialog, EmptyState, Field, Icon, IconButton, Menu, Modal, Notice, SearchInput, Segmented, formatBytes, formatFileDate, toast } from "../ui";
import { IndexContext, type ContextTarget } from "./index-context";
import { FolderPicker } from "../user/folders";
import { usePreview } from "../user/preview-host";
import { openSource, placeLabel, type Place } from "../user/source-link";
import { useFileMenu } from "./file-menu";
import type { Entry } from "./file-entries";
import { Highlight, IndexIcon, entryOf, fileActions, indexCovers, indexKind, matched, useIndexBackfill, type IndexCovers } from "./index-files";
import { typeGlyph } from "./file-icon";
import { LocalBadge, localAvailable, useLocalStates } from "./local";
import { appSettings, folderSync, indexesSynced, localStore, transfers, useOnline } from "./native";
import { explain } from "./smart-index";
import { IndexCard } from "./index-info";
import { batchActions, useTaskBatch } from "./task-batch";
import { TaskPagination } from "./task-table";
import { usePageSize } from "../pagination";
import { access, count, covered, type Access, type Draft, type Base, type List, type Passage, type Knowledge } from "./knowledge";

/** 文件在知识库里的状态：名称与悬停说明。 */
const FILE_STATES: Record<string, [string, string?]> = {
  ready: ["可查找"],
  partial: ["部分可查找", "已经读出的文字可以查找。其余内容（如语音、视频画面）还在等本机副本，或者没有全部读出"],
  model: ["待安装模型", "识别图片和录音需要先安装本机模型"],
  waiting: ["等待本机内容"],
  failed: ["分析失败", "在文件信息中查看原因和重试时间，或右键重新分析"],
  large: ["文件过大", "这一版桌面端对文件大小有限制，更新桌面版后会重新分析"],
  unsupported: ["读不出文字", "格式不支持、文件已加密或损坏，或者里面没有文字"],
};
const sizeText = (megabytes: number) => megabytes >= 1024 ? `${megabytes / 1024} GB` : `${megabytes} MB`;
/** 自动下载的单个文件上限。旧外壳全部知识库共用一个固定的上限。 */
const limitText = (base: Pick<Base, "limit">, list?: List) => sizeText(list?.fetchLimits ? base.limit ?? DEFAULT_LIMIT : Math.round((list?.downloadLimit ?? 32 * 1024 ** 2) / 1024 ** 2));
const DEFAULT_LIMIT = 64;
/** 状态的说明。等待本机内容的原因取决于这个知识库怎样处理只在云端的文件。 */
function stateHint(state: string, base: Base, list?: List) {
  if (state !== "waiting") return FILE_STATES[state]?.[1];
  const saved = indexesSynced ? "保存到本机或同步到这台电脑" : "保存到本机";
  return base.origin === "local" ? `这个知识库设为「不下载」，只在云端的文件${saved}后才会分析。`
    : base.origin === "keep" ? "文件夹设为「始终保留」，下载到本机后自动分析。"
    : `不超过 ${limitText(base, list)} 的文件会在联网后自动下载分析。更大的文件和视频要先${saved}。`;
}
type FileRow = { key: string; size: number; state: string; kind: string; /** 没有时不显示本机状态和封面。 */ etag?: string };
/** 文件行的操作：打开原文、所在文件夹、问助手、找相似图片。 */
type RowTools = { open: (source: Place & { path: string; etag?: string }) => void; onOpenFolder: (path: string) => void; onAskFiles?: (entries: Entry[]) => void; onSimilar?: (key: string) => void; /** 找内容相近的文件，要装好含义模型。 */ onRelated?: (key: string) => void };
type Cloud = { fetch: number; bytes: number; /** 超过自动下载上限，beta.81 起。 */ over?: number };
type Estimate = Cloud & { total: number; ready: number; local: number; /** 每一档上限各自的结果，beta.81 起。 */ steps?: (Cloud & { limit: number })[]; other: number; keepBytes?: number };
const ASSISTANT: Record<Access, string> = { always: "助手可直接查找", ask: "助手每个对话确认一次", off: "不允许助手使用" };
const folderLabel = (path: string) => ["全部文件", ...path.split("/").filter(Boolean)].join(" / ");

/** 分段单选：只显示当前选项的说明，弹框不用滚动。 */
function Choice<T extends string>({ name, value, options, onChange }: { name: string; value: T; options: { value: T; label: string; hint: string; disabled?: boolean }[]; onChange: (value: T) => void }) {
  return <div className="kb-choice"><div className="kb-segments" role="radiogroup" aria-label={name}>{options.map(option => <label key={option.value} title={option.disabled ? "整个空间不能设为始终保留，请选择具体文件夹" : undefined}>
    <input type="radio" name={name} checked={value === option.value} disabled={option.disabled} onChange={() => onChange(option.value)} /><span>{option.label}</span></label>)}</div>
    <p className="kb-muted" aria-live="polite">{options.find(option => option.value === value)?.hint}</p></div>;
}

/** 新建与编辑。文件夹变化后自动估算，选择自动下载时先看到数量和大小再保存。 */
function KnowledgeDialog({ initial, download, folder: preset, knowledge, onClose, onSaved }: { initial?: Base; /** 打开时直接选中「自动下载」，仍要用户保存。 */ download?: boolean; /** 从文件页带来的文件夹。 */ folder?: string; knowledge: Knowledge; onClose: () => void; onSaved: (id: string) => void }) {
  const [draft, setDraft] = useState<Draft>(() => initial ? { id: initial.id, name: initial.name, folders: initial.folders, exclude: initial.exclude, access: initial.access, origin: download ? "fetch" : initial.origin, limit: initial.limit ?? DEFAULT_LIMIT }
    : preset ? { name: baseName(preset.replace(/\/$/, "")).slice(0, 48), folders: [preset], exclude: [], access: "always", origin: "fetch", limit: DEFAULT_LIMIT }
    : { name: "", folders: [], exclude: [], access: "always", origin: "fetch", limit: DEFAULT_LIMIT });
  const [pick, setPick] = useState<"folders" | "exclude">(), [folder, setFolder] = useState("");
  const [estimated, setEstimate] = useState<{scope:string; value:Estimate}>(), [failure, setFailure] = useState(""), [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0), [confirmed, setConfirmed] = useState(false);
  const { invoke } = knowledge, meaning = knowledge.list?.meaning;
  const paused = knowledge.list?.paused || knowledge.list?.message === "已暂停";
  const [understand, setUnderstand] = useState(!initial && !paused);
  const offer = !!meaning && !meaning.ready && !meaning.busy;
  const scope = JSON.stringify([draft.folders, draft.exclude]);
  const estimate = estimated?.scope === scope ? estimated.value : undefined;
  const cloud: Cloud | undefined = estimate?.steps?.find(step => step.limit === draft.limit) ?? estimate, limits = knowledge.list?.fetchLimits;
  const changed = initial?.origin !== draft.origin || draft.origin === "fetch" && !!limits && draft.limit !== (initial?.limit ?? DEFAULT_LIMIT) || scope !== JSON.stringify([initial?.folders, initial?.exclude]);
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
  // 已经同步到这台电脑的文件夹不用再下载或另存一份。
  const [syncedRoots, setSyncedRoots] = useState<string[]>([]);
  useEffect(() => { if (indexesSynced) void folderSync?.list().then(pairs => setSyncedRoots(pairs?.map(pair => pair.remote) ?? [])).catch(() => undefined); }, []);
  const synced = draft.folders.filter(folder => syncedRoots.some(root => folder.startsWith(root)));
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
  const downloads = changed && !paused && draft.origin === "fetch" && cloud?.fetch ? formatBytes(cloud.bytes) : "";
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
          cloud!.fetch && `${cloud!.fetch.toLocaleString()} 个只在云端（${formatBytes(cloud!.bytes)}）`, cloud!.over && `${cloud!.over.toLocaleString()} 个只在云端、超过 ${limitText(draft, knowledge.list)}`, estimate.other && `${estimate.other.toLocaleString()} 个没有可分析的文字`].filter(Boolean).join("，")}。</> : "文件夹里还没有文件，以后加入的文件会自动分析。"}</p>}
    </section>
    <section className="kb-form-section"><strong>只在云端的文件</strong>
      <Choice name="只在云端的文件" value={draft.origin} onChange={origin => { setConfirmed(false); change({ origin }); }} options={[
        { value: "fetch", label: "自动下载", hint: `逐个下载，提取文字后立即丢弃原件，不占用磁盘。以后新增的文件也会处理，视频不下载。${limits ? "" : `单个文件最大 ${limitText(draft, knowledge.list)}。`}` },
        { value: "keep", label: "下载并保留", hint: "文件夹设为「始终保留」，包括视频等所有文件，断网也能打开原件。", disabled: !localStore || draft.folders.includes("") },
        { value: "local", label: "不下载", hint: "只分析已经保存在这台电脑上的文件。" },
      ]} />
      {draft.origin === "fetch" && limits && <label className="kb-limit"><span>单个文件上限<small>更大的文件不下载，保存到本机后才分析。下载时整份放在内存里，内存小的电脑不要设得太大。</small></span>
        <select className="input" value={draft.limit} onChange={event => change({ limit: Number(event.target.value) })}>
          {[...new Set([...limits, draft.limit!])].sort((a, b) => a - b).map(size => <option key={size} value={size}>{sizeText(size)}</option>)}
        </select></label>}
      {synced.length > 0 && <p className="kb-muted">{synced.length === draft.folders.length ? "所选文件夹" : synced.map(folder => `「${baseName(folder.replace(/\/$/, ""))}」`).join("、")}已同步到这台电脑，分析时直接读取同步文件夹里的文件，不用下载。{draft.origin === "keep" && "选择「下载并保留」会再存一份加密副本，多占一份空间。"}</p>}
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
/** 只显示命中处前后的文字；开头的【章节】始终保留，否则看不出说的是哪一部分。 */
function excerpt(source: string, query: string) {
  const section = /^【[^】\n]*】\n/.exec(source)?.[0] ?? "", text = source.slice(section.length);
  const at = Math.min(...matched(text, query).map(word => text.toLowerCase().indexOf(word)));
  const from = Number.isFinite(at) ? Math.max(0, at - 60) : 0;
  return section + (from ? "…" : "") + text.slice(from, from + 260) + (text.length > from + 260 ? "…" : "");
}

const issueOrder = ["failed","model","waiting","partial","large","unsupported"];
const problems = (base:Base)=>issueOrder.filter(state=>base.counts[state]);
/** 有多少份能查到正文。全部可查时只写一句，不画进度条；其余原因由状态按钮说明，这里不重复。 */
function Coverage({ base, busy }: { base: Base; busy: boolean }) {
  const total = count(base), done = covered(base), partial = base.coverage?.partial ?? base.counts.partial ?? 0;
  if (!total) return <span className="kb-coverage">{busy ? "正在核对文件" : "还没有文件"}</span>;
  const label = base.coverage ? "可查找正文" : "已分析或部分完成";
  if (done === total && !partial) return <span className="kb-coverage"><Icon name="checkCircle" size={14} />{total.toLocaleString()} 份全部{base.coverage ? "可查找" : "已分析"}</span>;
  return <span className="kb-coverage" title={base.coverage?.nameOnly ? `${base.coverage.nameOnly.toLocaleString()} 份没有可读的正文，仍可按名称查找` : undefined}>
    <span><strong>{done.toLocaleString()}</strong> / {total.toLocaleString()} 份{label}</span>
    <span className="ix-meter" aria-hidden="true">{[["ready", done - partial], ["partial", partial]].map(([state, n]) => !!n && <span key={state} data-state={state} style={{ width: Number(n) / total * 100 + "%" }} />)}</span>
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
function Files({ base, invoke, covers, online, tools, choice, setChoice, versionedRedo, paused, hint }: {
  hint:(state:string)=>string|undefined; choice:string; setChoice:(value:string)=>void; versionedRedo?:boolean; paused?:boolean; base: Base; invoke: Knowledge["invoke"]; covers: IndexCovers; online: boolean; tools: RowTools }) {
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
  if (!data) return <LoadingState label="正在读取文件…" />;
  if (!total) return <EmptyState compact icon="folder" title="还没有文件" description="放进这些文件夹的文件会自动分析。" />;
  const rows = data.items.map(item => ({ item, place: placeIn(base, item.key) })), placed = rows.some(row => row.place);
  const hasLocal = localAvailable && entries.length > 0;
  const redo = (item: FileRow) => void invoke("redo", versionedRedo && item.etag ? [{key:item.key,etag:item.etag,base:base.id}] : item.key).then(value => {
    const { again, paused } = value as { again: number; paused?: boolean };
    if (again) toast.success(paused ? "已加入队列，继续分析后处理" : "正在重新分析"); else toast.info("这个文件没有需要重做的分析");
  }, reason => toast.error(explain(reason)));
  const showMenu = (event: MouseEvent<HTMLElement>, item: FileRow) => showActions(menu, event, item.key,
    fileActions(item, { online, local,
      detail:item.etag ? {label:"分析诊断",run:()=>setDiagnosis(item)} : undefined, onOpen: () => tools.open({ path: item.key, etag:item.etag }), onFolder: tools.onOpenFolder, onAsk: tools.onAskFiles, onSimilar: tools.onSimilar, onRelated: tools.onRelated && ["ready", "partial"].includes(item.state) ? () => tools.onRelated!(item.key) : undefined,
      onRedo: ["failed", "unsupported", "partial"].includes(item.state) ? () => redo(item) : undefined }));
  const pick = (key: string) => { setChoice(key); setNumber(1); };
  return <section ref={surface} tabIndex={-1} className="kb-files" aria-label="知识库里的文件" aria-busy={stale}>
    {warning}
    {issues.length > 0 && <div className="kb-filters" role="group" aria-label="按状态筛选">{["", ...issues].map(key => <button key={key} type="button" aria-pressed={filter === key} title={hint(key)} onClick={() => pick(key)}>
      {key && <i data-state={key} aria-hidden="true" />}{key ? FILE_STATES[key][0] : "全部"}<span>{(key ? base.counts[key] : total).toLocaleString()}</span></button>)}</div>}
    {filter && <p className="kb-muted kb-advice">{hint(filter)}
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
      <ul>{rows.map(({ item, place }) => <li key={rowId(item)} className="kb-file-row" data-selected={batch.selected.has(rowId(item)) || undefined} data-issue={item.state !== "ready" || undefined} data-target={menu.target === item.key || undefined} onContextMenu={event => showMenu(event, item)}>
        {batch.any && <Checkbox label={"选择 "+item.key} disabled={batch.busy || !batch.selectable(rowId(item))} checked={batch.selected.has(rowId(item))} onChange={checked=>batch.toggle(rowId(item),checked)}/>}
        <button type="button" className="kb-file" disabled={!online} onClick={() => tools.open({ path: item.key, etag:item.etag })}>
        <span className="kb-file-name"><IndexIcon hit={{ ...item, etag: item.etag ?? "" }} covers={covers} offline={!online} size="row" /><strong title={item.key}>{baseName(item.key)}</strong>
          {!filter && item.state !== "ready" && FILE_STATES[item.state] && <em title={hint(item.state)}><i data-state={item.state} aria-hidden="true" />{FILE_STATES[item.state][0]}</em>}</span>
        {placed && <span className="kb-file-place" title={place || undefined}>{place}</span>}
        <span className="kb-file-size">{formatBytes(item.size)}</span>{hasLocal && <span className="dk-col-local"><LocalBadge state={local[item.key]} /></span>}</button>
        {item.etag && <IconButton icon="info" size="sm" label={baseName(item.key)+" 的分析诊断"} onClick={()=>setDiagnosis(item)}/>}
      </li>)}</ul>
    </div>
    {menu.popup}
    <TaskPagination number={number} hasPrevious={number > 1} hasNext={number * pageSize < matched} previous={() => setNumber(number - 1)} next={() => setNumber(number + 1)} goto={setNumber}
      loading={!failure && data.number !== number} total={matched} pageSize={pageSize} changePageSize={size => { setNumber(1); changePageSize(size); }} sizes={sizes} />
  </section>;
}

function Detail({ initialFilter, base, list, knowledge, toolsHost, onAsk, onEdit, onRemove, onOpenFolder, onAskFiles, onSimilar }: Omit<RowTools, "open"> & { initialFilter?:string; base: Base; list: List; knowledge: Knowledge; toolsHost: HTMLElement | null;
  onAsk: (question?:string,items?:Passage[]) => void; onEdit: (download?: boolean) => void; onRemove: () => void }) {
  const { invoke } = knowledge, online = useOnline(), preview = usePreview();
  const meaning = list.meaning, rerank = list.rerank;
  const [choice,setChoice] = useState(initialFilter ?? "");
  const [query, setQuery] = useState(""), [items, setItems] = useState<Passage[]>(), [failure, setFailure] = useState(""), [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  // 「问助手」模式：输入的是问题，回车交给文件助手，不触发查找。
  const [asking, setAsking] = useState(false), [question, setQuestion] = useState("");
  const askable = online && base.access !== "off" && covered(base) > 0 && !!question.trim();
  const generation = useRef(0), text = asking ? "" : query.trim();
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
  const done = covered(base);
  // 有事可做或正在进行时才出现的第二行。
  const notes: ReactNode[] = [
    !!list.meaningLeft && <span key="left">正在计算含义，还剩 {list.meaningLeft.toLocaleString()} 份</span>,
    meaning && !meaning.ready && meaning.busy && <span key="model">正在下载含义模型 {formatBytes(meaning.bytes)} / {formatBytes(meaning.total)}</span>,
    meaning && !meaning.ready && !meaning.busy && meaning.error && <span key="error">{meaning.error}</span>,
    meaning && !meaning.ready && !meaning.busy && <button key="install" type="button" className="kb-link" disabled={working} onClick={() => void act("installMeaning")}>下载 {formatBytes(meaning.total)} 模型，按意思查找</button>,
    meaning?.ready && rerank && !rerank.ready && rerank.busy && <span key="rerank">正在下载精排模型 {formatBytes(rerank.bytes)} / {formatBytes(rerank.total)}</span>,
    meaning?.ready && rerank && !rerank.ready && !rerank.busy && rerank.error && <span key="rerank-error">{rerank.error}</span>,
    meaning?.ready && rerank && !rerank.ready && !rerank.busy && <button key="rerank-install" type="button" className="kb-link" title="查找时逐段判断是否真的相关。在本机运行，多用约 500 MB 内存" disabled={working} onClick={() => void act("installRerank")}>下载 {formatBytes(rerank.total)} 精排模型，让最相关的排在前面</button>,
    origin === "local" && !!base.counts.waiting && <span key="fetch">{base.counts.waiting.toLocaleString()} 份文件等待本机内容，这个知识库设为「不下载」 <button type="button" className="kb-link" onClick={() => onEdit(true)}>改为自动下载</button></span>,
    !!base.over && <span key="over">{base.over.toLocaleString()} 份文件超过 {limitText(base, list)}，没有自动下载 {base.limit !== list.fetchLimits?.at(-1) && <button type="button" className="kb-link" onClick={() => onEdit()}>调整上限</button>}</span>,
    !!base.counts.model && <button key="engines" type="button" className="kb-link" onClick={() => void appSettings?.open("index")}>安装本机模型，识别图片和录音</button>,
  ].filter(Boolean);
  const open = (source: Place & { path: string; etag?: string }) => void openSource(preview, source, true).catch(reason => toast.error(api.errorMessage(reason, "无法打开原文")));
  const covers = useMemo(() => indexCovers(), [online]);
  useIndexBackfill(covers, online);
  useEffect(() => () => covers.close(), [covers]);
  const tools: RowTools = { open, onOpenFolder, onAskFiles, onSimilar, onRelated: meaning?.ready ? findRelated : undefined };
  // 正常完成不提示，停在需要处理的原因上才显示。
  const stopped = !list.busy && !!list.message && !/^(扫描完成|已更新)/.test(list.message);
  // 这些原因解除后自动继续，现在点「继续分析」只会马上再停下。
  const waits = /^(等待联网|正在播放|使用电池|设备温度|可用内存)/.test(list.message ?? "");
  return <div className="kb-detail">
    {toolsHost && createPortal(<>
      <button type="button" className="dk-button is-primary" disabled={base.access === "off"} title={base.access === "off" ? "已设为不允许助手使用" : undefined} onClick={()=>onAsk(text ? `请在所选知识库查找「${text}」，根据原文回答并标明出处。` : undefined)}><Icon name="sparkle" size={15} />问助手</button>
      <Menu label="更多操作" items={[{ label: "编辑", icon: "edit", onSelect: () => onEdit(), restoreFocusOnSelect: true }, { label: "删除知识库", icon: "trash", danger: true, divider: true, onSelect: onRemove, restoreFocusOnSelect: true }]} />
    </>, toolsHost)}
    {base.uncovered.length > 0 && <Notice tone="warning"><p>{base.uncovered.map(folderLabel).join("、")} 已移出智能索引的分析目录，里面的文件现在查不到。</p>
      <Button size="sm" loading={working} onClick={() => void act("knowledgeSave", { id, name, folders, exclude, access: base.access, origin })}>重新加入</Button></Notice>}
    {stopped && <Notice tone="warning"><p>{list.message}</p>{!waits && <Button size="sm" loading={working} onClick={() => void act("resume")}>继续分析</Button>}</Notice>}
    <div className="kb-summary">
      <p>{folders.map(path => <button key={path} type="button" className="kb-link" title={`在文件页中打开 ${folderLabel(path)}`} onClick={() => onOpenFolder(path)}><Icon name="folder" size={14} /><span>{path ? path.split("/").filter(Boolean).join(" / ") : "全部文件"}</span></button>)}
        {exclude.length > 0 && <span title={exclude.map(folderLabel).join("\n")}>排除 {exclude.length} 个子文件夹</span>}
        <span title={rerank?.ready && meaning?.ready && !exact ? "结果按相关程度重新排过序" : undefined}>{exact ? "精确匹配" : meaning?.ready ? "按关键词和意思查找" : "按关键词查找"}</span>
        <span title={access[base.access].hint}>{ASSISTANT[base.access]}</span></p>
      <div className="kb-summary-state"><Coverage base={base} busy={list.busy} />
        {base.coverage && meaning?.ready && base.coverage.semantic < done && <span title="还没有计算含义的文件只按关键词查找">已计算含义 {base.coverage.semantic.toLocaleString()} / {done.toLocaleString()}</span>}
        {list.busy && <span className="kb-busy"><i className="spinner" aria-hidden="true" />正在分析</span>}</div>
      {notes.length > 0 && <p>{notes}</p>}
    </div>
    <div className="kb-find">
      {/* 查原文在本机完成；提问会把相关片段交给模型，先写明范围再输入。 */}
      <Segmented label="查找方式" value={asking ? "ask" : "find"} onChange={value=>{ setAsking(value==="ask"); if (value==="ask") setRelated(undefined); }} showLabels options={[{value:"find",label:"查原文"},{value:"ask",label:"问助手"}]}/>
      {asking ? <SearchInput value={question} label={`就「${name}」提问`} placeholder={base.access==="off" ? "这个知识库不允许助手使用" : "输入问题，助手根据库内原文回答"} onChange={setQuestion} onClear={()=>setQuestion("")}
          onSubmit={()=>{ if (askable) { onAsk(question.trim()); setQuestion(""); } }}/>
        : <SearchInput value={query} label={`在「${name}」里查找`} placeholder={meaning?.ready ? "输入关键词或一句话，查找正文和文件名" : "输入关键词，查找正文和文件名"} onChange={value => { setRelated(undefined); setQuery(value); }} onClear={() => setQuery("")} onSubmit={() => void search()} />}
      {asking && <Button variant="primary" disabled={!askable} onClick={()=>{ onAsk(question.trim()); setQuestion(""); }}>填入助手</Button>}
    </div>
    {asking && <p className="kb-scope">{base.access==="off" ? <>这个知识库设为不允许助手使用。<button type="button" className="kb-link" onClick={()=>onEdit()}>更改授权</button></>
      : !done ? "还没有可查找的正文，分析完成后才能根据原文回答。"
      : <>问题会填入文件助手，由你确认后发送。助手只查找这个知识库里 {done.toLocaleString()} 份有正文的资料{count(base)>done ? `，另外 ${(count(base)-done).toLocaleString()} 份读不到内容` : ""}。查到的片段会发送给所选的模型服务，回答里的引用可以点开原文。{base.access==="ask" ? "每个对话先确认一次。" : ""}</>}</p>}
    {Array.from(text).length===1 && <p className="kb-muted" role="status">再输入一个字即可查找。下方仍是文件列表。</p>}
    {(Array.from(text).length>=2) && <div className="kb-query-actions">
      {items && <span role="status">{loading ? "正在查找…" : more ? "前 30 处匹配" : `${items.length} 处匹配`}</span>}
      <button className="kb-toggle" type="button" aria-pressed={exact} title="只找和输入完全一样的文字" onClick={()=>setExact(!exact)}>{exact && <Icon name="check" size={13} />}精确匹配</button>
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
    {related ? related.failure ? <Notice tone="warning">{related.failure}</Notice> : !related.items ? <LoadingState label="正在比较…" />
      : related.items.length ? <Results items={related.items} query="" busy={false} covers={covers} online={online} tools={tools} />
      : <EmptyState icon="search" title="没有内容相近的文件" description="只比较这个知识库里已经计算含义的文件。" />
      : items ? items.length ? <Results selection={selection} items={items} query={text} busy={loading} covers={covers} online={online} tools={tools} />
      : <EmptyState icon="search" title="没有找到" description="换一种说法再试。只查找已经分析的文件。" />
      : <Files hint={state=>stateHint(state,base,list)} choice={choice} setChoice={setChoice} versionedRedo={list.versionedRedo} paused={list.paused} base={base} invoke={invoke} covers={covers} online={online} tools={tools} />}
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
  const [download, setDownload] = useState(false), [preset, setPreset] = useState<string>();
  useEffect(() => { if (newFolder === undefined) return; setPreset(newFolder); setEditing("new"); onNewFolderUsed(); }, [newFolder, onNewFolderUsed]);
  const create = () => { setPreset(undefined); setEditing("new"); };
  const surface = useRef<HTMLUListElement>(null), menu = useFileMenu(surface, "knowledge");
  const base = list?.bases.find(item => item.id === current);
  const status = !list ? "" : (base ? `${count(base).toLocaleString()} 个文件` : `${list.bases.length} 个知识库`) + (list.busy ? " · 正在分析" : "");
  useEffect(() => { onStats(status); }, [onStats, status]);
  const dialogs: ReactNode = <>
    {editing && <KnowledgeDialog knowledge={knowledge} download={download} folder={editing === "new" ? preset : undefined} initial={editing === "new" ? undefined : editing} onClose={() => { setEditing(undefined); setDownload(false); }} onSaved={id => { setEditing(undefined); setDownload(false); onOpen(id); }} />}
    {removing && <ConfirmDialog title={`删除知识库「${removing.name}」？`} confirmLabel="删除" onClose={() => setRemoving(undefined)}
      description="文件、已有的索引和其他知识库都不受影响。文件夹仍在智能索引的分析目录里，需要时可在索引设置中移除。"
      onConfirm={async () => { try { await knowledge.invoke("knowledgeDelete", removing.id); await knowledge.refresh(); setRemoving(undefined); onOpen(""); } catch (reason) { toast.error(explain(reason)); } }} />}
  </>;
  if (!list) return error ? <EmptyState icon="alert" title="知识库暂不可用" description={error} /> : <LoadingState label="正在读取知识库…" />;
  if (base) return <><Detail initialFilter={jump?.id===base.id ? jump.state : undefined} key={JSON.stringify([base.id,base.folders,base.exclude,base.uncovered,base.access])} base={base} list={list} knowledge={knowledge} toolsHost={toolsHost} onAsk={(question,items) => onAsk(base.id,question,items)} onEdit={value => { setDownload(value === true); setEditing(base); }}
    onRemove={() => setRemoving(base)} onOpenFolder={onOpenFolder} onAskFiles={onAskFiles} onSimilar={onSimilar} />{dialogs}</>;
  if (!list.bases.length) return <><EmptyState icon="graduation" title="用自己的文件回答问题"
    description="选几个文件夹组成知识库，在这里直接查找，或在文件助手里选用。打开「仅依据知识库」后，助手需要引用库内原文才能回答。"
    action={<Button variant="primary" icon="plus" onClick={create}>新建知识库</Button>} />{dialogs}</>;
  const troubled = list.bases.filter(needsHelp).length;
  return <div className="kb-page">
    {toolsHost && createPortal(<button type="button" className="dk-button is-primary" onClick={create}><Icon name="plus" size={15} />新建知识库</button>, toolsHost)}
    {(list.bases.length>1 || search || attention) && <div className="kb-browse">
      <SearchInput label="筛选知识库" placeholder="查找知识库或文件夹" value={search} onChange={setSearch}/>
      {(attention || troubled>0) && <div className="kb-filters" role="group" aria-label="筛选知识库">
        <button type="button" aria-pressed={!attention} onClick={()=>setAttention(false)}>全部<span>{list.bases.length}</span></button>
        <button type="button" aria-pressed={attention} onClick={()=>setAttention(true)}>需要处理<span>{troubled}</span></button></div>}
    </div>}
    {!visible.length && <EmptyState compact icon="search" title="没有符合条件的知识库" action={<Button size="sm" onClick={()=>{setSearch("");setAttention(false);}}>清除筛选</Button>}/>}
    <ul ref={surface} tabIndex={-1} className="kb-list">{visible.map(item => <li key={item.id} data-target={menu.target === item.id || undefined} onContextMenu={event => {
      event.preventDefault();
      menu.show([{ id: "open", label: "打开" }, { id: "ask", label: "问助手", enabled: item.access !== "off" }, { separator: true }, { id: "edit", label: "编辑" }, { separator: true }, { id: "delete", label: "删除知识库" }], id => {
        if (id === "open") onOpen(item.id); else if (id === "ask") onAsk(item.id); else if (id === "edit") setEditing(item); else setRemoving(item);
      }, { target: item.id, trigger: event.currentTarget.querySelector("button") ?? undefined, point: { x: event.clientX, y: event.clientY } });
    }}>
      {/* 整张卡片都可点开（按钮铺满卡片），状态、问助手与菜单浮在上面，各自可点。 */}
      <button type="button" className="kb-item" onClick={() => onOpen(item.id)}>
        <span className="kb-item-name"><strong title={item.name}>{item.name}</strong>
          <small title={item.folders.map(folderLabel).join("\n")}>{item.folders.map(path => path.split("/").filter(Boolean).join(" / ") || "全部文件").join("、")}</small></span>
      </button>
      <Menu label={`「${item.name}」的更多操作`} items={[{ label: "编辑", icon: "edit", onSelect: () => setEditing(item), restoreFocusOnSelect: true },
        { label: "删除知识库", icon: "trash", danger: true, divider: true, onSelect: () => setRemoving(item), restoreFocusOnSelect: true }]} />
      <ul className="kb-recent" aria-label="最近的资料">{item.recent?.slice(0, 3).map(file => <li key={file.key}>{typeGlyph(indexKind(file.kind, file.key), 18)}<span title={file.key}>{baseName(file.key)}</span>
        {!!file.modified && <time>{formatFileDate(file.modified)}</time>}</li>)}</ul>
      {needsHelp(item) && <div className="kb-issues">
          {!!item.uncovered.length && <button type="button" onClick={()=>onOpen(item.id)}><i data-state="partial" aria-hidden="true"/>{item.uncovered.length} 个文件夹未分析</button>}
          {problems(item).map(state=><button type="button" key={state} title={stateHint(state,item,list)}
            onClick={()=>{setJump({id:item.id,state});onOpen(item.id);}}><i data-state={state} aria-hidden="true"/>{FILE_STATES[state][0]}<span>{item.counts[state].toLocaleString()}</span></button>)}
        </div>}
      <div className="kb-item-foot"><Coverage base={item} busy={list.busy} />
        {/* 只写出和默认不同的授权，每张卡片都一样的话不重复。 */}
        {item.access !== "always" && <small title={access[item.access].hint}>{item.access === "off" ? "助手不可用" : "使用前确认"}</small>}
        <Button size="sm" variant="ghost" icon="sparkle" disabled={item.access === "off"} onClick={() => onAsk(item.id)}>问助手</Button></div>
    </li>)}</ul>
    {menu.popup}
    {dialogs}
  </div>;
}
