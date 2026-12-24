/**
 * 文件夹同步（docs/folder-sync-design.md §12，实验功能）：同步在主进程的工作线程里进行，这里只有列表、添加向导、详情与设置。
 * 本机路径只能由系统窗口选择，页面拿到的是一次性凭据。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, getFileKind, parentPath } from "../files";
import { Button, Checkbox, ConfirmDialog, EmptyState, Icon, LoadingState, Menu, Modal, Notice, Progress, Switch, Tabs, formatBytes, toast, type IconName } from "../ui";
import { FolderPicker } from "../user/folders";
import { coverFields, needsCover, useThumbnailBackfill, type BackfillFile } from "../user/thumbnail-backfill";
import { TypeIcon, rowCover } from "./file-icon";
import { appSettings, folderSync, isMac, menuGroups, type SyncActivity, type SyncChosen, type SyncConflict, type SyncDetail, type SyncHeld, type SyncMode, type SyncPair, type SyncPreview } from "./native";
import { diffLines, hunks } from "./line-diff";
import { RowAction, TaskFilterBar, TaskTable, formatWhen, matchQuery, type TaskAction, type TaskRow } from "./task-table";

const MAX = 5;
const BIN = isMac ? "废纸篓" : "回收站";
const explain = (reason: unknown) => api.errorMessage(reason, "操作未完成，请稍后重试");
const pairName = (pair: Pick<SyncPair, "local">) => pair.local.split(/[\\/]/).filter(Boolean).pop() ?? pair.local;
const cloudName = (remote: string) => remote.split("/").filter(Boolean).join(" / ");
/** 需要处理的件数：一批待确认的删除算一件。 */
const todo = (pair: SyncPair) => pair.issues + pair.conflicts + (pair.held.local ? 1 : 0) + (pair.held.remote ? 1 : 0);
const troubled = (pair: SyncPair) => pair.status === "attention" || pair.status === "stopped" && pair.reason !== "offline";

const MODES: Record<SyncMode, { label: string; icon: IconName; hint: string }> = {
  "two-way": { label: "双向同步", icon: "arrowBoth", hint: "任一端新建、修改或删除文件，另一端也会同步更新。" },
  "upload-only": { label: "仅上传", icon: "arrowRight", hint: "将本机的改动上传到云端。云端的改动不影响本机。" },
};

/** 设置里的开关（按设备，默认关闭）。null 表示还在读取。 */
export function useFolderSyncEnabled(): boolean | null {
  const [value, setValue] = useState<boolean | null>(folderSync ? null : false);
  useEffect(() => {
    if (!folderSync || !appSettings) { setValue(false); return; }
    let alive = true;
    void appSettings.get().then(settings => { if (alive) setValue(settings.folderSync === true); }, () => { if (alive) setValue(false); });
    const off = appSettings.subscribe(settings => setValue(settings.folderSync === true));
    return () => { alive = false; off(); };
  }, []);
  return value;
}

/** 当前账号的同步文件夹；同步还没启动（未联网登录）时为 null。 */
export function useSyncPairs(enabled: boolean): SyncPair[] | null {
  const [pairs, setPairs] = useState<SyncPair[] | null>(null);
  useEffect(() => {
    if (!enabled || !folderSync) { setPairs(null); return; }
    let alive = true;
    const off = folderSync.onChanged(value => { if (alive) setPairs(value); });
    void folderSync.list().then(value => { if (alive && value) setPairs(value); }).catch(() => undefined);
    return () => { alive = false; off(); };
  }, [enabled]);
  return pairs;
}

/** 侧栏与状态栏用的概况。 */
export function syncOverview(pairs: SyncPair[] | null) {
  const list = pairs ?? [], attention = list.filter(troubled).length, running = list.filter(pair => pair.status === "syncing").length;
  return { attention, running, label: attention ? `${attention} 个同步文件夹需要处理` : running ? `正在同步 ${running} 个文件夹` : "" };
}

/** 文件列表里给已同步的云端文件夹加标记。 */
export const SyncedFolders = createContext<ReadonlySet<string>>(new Set());
export function SyncFlag({ folder }: { folder: string }) {
  return useContext(SyncedFolders).has(folder) ? <span className="dk-flag is-synced" role="img" aria-label="与这台电脑同步" title="与这台电脑同步"><Icon name="refresh" size={12} /></span> : null;
}

function statusText(pair: SyncPair): string {
  const { progress } = pair;
  switch (pair.status) {
    case "paused": return "已暂停";
    case "checking": return "正在检查文件";
    case "stopped": return pair.reason === "offline" ? "连不上服务器，恢复后自动继续" : pair.message ?? "已停下";
    case "syncing": return !progress || progress.phase === "deleting" ? "正在处理删除" : `正在同步 ${Math.min(progress.done + 1, progress.total).toLocaleString()} / ${progress.total.toLocaleString()} 项`;
    case "attention": return `${todo(pair).toLocaleString()} 项需要处理`;
    case "waiting": return "等待文件停止变化";
    case "synced": return "已同步";
  }
}
const tone = (pair: SyncPair) => troubled(pair) ? "warning" : pair.status === "syncing" || pair.status === "checking" ? "accent" : pair.status === "synced" ? "success" : "neutral";

const stateIcon = (pair: SyncPair): IconName => troubled(pair) ? "alert" : pair.status === "synced" ? "checkCircle" : pair.status === "paused" ? "pause" : pair.reason === "offline" ? "cloudOff" : "clock";
function StateMark({ pair, size }: { pair: SyncPair; size: number }) {
  return pair.status === "syncing" || pair.status === "checking" ? <span className="spinner" aria-hidden="true" /> : <Icon name={stateIcon(pair)} size={size} />;
}
/** 传输中的字节进度；检查、删除和没有大小时为 null。 */
const transferring = (pair: SyncPair) => pair.status === "syncing" && pair.progress && pair.progress.phase !== "deleting" && pair.progress.totalBytes > 0 ? pair.progress : null;
/** 状态后面的补充：传输时为进度与速度，已同步时为时间。 */
function stateDetail(pair: SyncPair): string {
  const moving = transferring(pair);
  if (moving) return `${formatBytes(moving.bytes)} / ${formatBytes(moving.totalBytes)}${pair.speed > 0 ? ` · ${formatBytes(pair.speed)}/s` : ""}`;
  return pair.status === "synced" && pair.syncedAt ? formatWhen(pair.syncedAt / 1000) : "";
}
function TransferBar({ pair }: { pair: SyncPair }) {
  const moving = transferring(pair);
  return moving && <Progress value={moving.bytes / moving.totalBytes * 100} label={`${pairName(pair)}的同步进度`} />;
}
const fileCount = (pair: SyncPair) => `${pair.files.toLocaleString()} 个文件`;

/** 用户目录写成 ~，路径更短；完整路径始终在提示里。 */
const shortPath = (path: string) => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
/** 拆成上级与名称：空间不够时先省略上级，名称总是看得见。 */
function splitPath(path: string): [string, string] {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return at < 0 ? ["", path] : [path.slice(0, at + 1), path.slice(at + 1)];
}
const localParent = (local: string) => splitPath(shortPath(local))[0].replace(/(.)[\\/]$/, "$1");

/** 详情与确认页的方向和两端位置。只有详情里的两端可以直接打开。 */
function SyncRoute({ local, remote, mode, onLocal, onCloud }: Pick<SyncPair, "local" | "remote" | "mode"> & { onLocal?: () => void; onCloud?: () => void }) {
  const end = (icon: IconName, label: string, full: string, [parent, name]: [string, string], open?: () => void) => {
    const content = <><Icon name={icon} size={18} /><span><small>{label}</small><span className="sy-path">{parent && <span>{parent}</span>}<strong>{name}</strong></span></span></>;
    return open ? <button type="button" className="sy-end" title={`打开${label}文件夹 ${full}`} onClick={open}>{content}<Icon name="external" size={13} /></button>
      : <span className="sy-end" title={full}>{content}</span>;
  };
  return <div className="sy-ends">
    {end("monitor", "本机", local, splitPath(shortPath(local)), onLocal)}
    <span className="sy-way"><Icon name={MODES[mode].icon} size={14} />{MODES[mode].label}</span>
    {end("cloud", "云端", cloudName(remote), splitPath(remote.replace(/\/$/, "")).map(part => part.replaceAll("/", " / ")) as [string, string], onCloud)}
  </div>;
}

export function SyncPage({ pairs, current, onOpen, toolsHost, onStats, onOpenFolder, onOpenTrash, onOpenLocalTrash, online }: {
  pairs: SyncPair[] | null; /** 打开的同步文件夹编号；空为列表。 */ current: string; onOpen: (id: string) => void; toolsHost: HTMLElement | null;
  onStats?: (text: string) => void; onOpenFolder: (prefix: string) => void; onOpenTrash: () => void; onOpenLocalTrash: () => void; online: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<SyncPair>();
  const pair = pairs?.find(item => item.id === current);
  useEffect(() => { onStats?.(pairs ? `已使用 ${pairs.length} / ${MAX}` : ""); }, [pairs?.length, onStats]);
  // 打开着的文件夹被移除后回到列表。
  useEffect(() => { if (pairs && current && !pair) onOpen(""); }, [pairs, current, pair, onOpen]);
  const run = (action: Promise<unknown>) => void action.catch(reason => toast.error(explain(reason)));
  if (!folderSync) return null;
  if (!pairs) return online ? <LoadingState label="正在读取同步文件夹" /> : <EmptyState icon="cloudOff" title="联网登录后才能同步" description="连上服务器并登录后，会自动继续同步。" />;
  const full = pairs.length >= MAX, active = pairs.some(item => !item.paused);
  const dialogs = <>
    {adding && <AddDialog pairs={pairs} onClose={() => setAdding(false)} onAdded={() => setAdding(false)} />}
    {removing && <ConfirmDialog title={`不再同步「${pairName(removing)}」？`} confirmLabel="移除" onClose={() => setRemoving(undefined)}
      description="只停止同步，这台电脑和云端的文件都会保留。" onConfirm={async () => {
        try { await folderSync!.remove(removing.id); setRemoving(undefined); toast.success("已移除，两边的文件都已保留"); } catch (reason) { toast.error(explain(reason)); }
      }} />}
  </>;
  const menu = (item: SyncPair) => [
    { label: item.paused ? "继续同步" : "暂停", icon: item.paused ? "play" as const : "pause" as const, onSelect: () => run(folderSync!.pause(item.id, !item.paused)) },
    ...(item.paused ? [] : [{ label: "立即检查", icon: "refresh" as const, onSelect: () => run(folderSync!.now(item.id)) }]),
    { label: "打开本机文件夹", icon: "monitor" as const, onSelect: () => run(folderSync!.reveal(item.id)) },
    { label: "打开云端文件夹", icon: "cloud" as const, onSelect: () => onOpenFolder(item.remote) },
    { label: "移除", icon: "trash" as const, danger: true, divider: true, onSelect: () => setRemoving(item), restoreFocusOnSelect: true },
  ];
  if (pair) return <><Detail key={pair.id} pair={pair} online={online} menu={<Menu label="更多操作" items={menu(pair)} />} toolsHost={toolsHost} onOpenFolder={onOpenFolder} onOpenTrash={onOpenTrash} onOpenLocalTrash={onOpenLocalTrash} run={run} />{dialogs}</>;
  return <div className="sy-page">
    {toolsHost && createPortal(<>
      {pairs.length > 1 && <button type="button" className="dk-button is-ghost" onClick={() => run(folderSync!.pause(null, active))}><Icon name={active ? "pause" : "play"} size={15} />{active ? "暂停全部" : "全部继续"}</button>}
      <button type="button" className="dk-button is-primary" disabled={full} title={full ? `最多同步 ${MAX} 个文件夹` : undefined} onClick={() => setAdding(true)}><Icon name="plus" size={15} />添加文件夹</button>
    </>, toolsHost)}
    {pairs.length ? <>
      <ul className="sy-list">{pairs.map(item => <li key={item.id}>
        <button type="button" className="sy-item" onClick={() => onOpen(item.id)}>
          <span className="sy-glyph" data-tone={tone(item)} aria-hidden="true"><Icon name="folder" size={24} /><i>{troubled(item) ? "!" : item.status === "synced" ? <Icon name="check" size={10} /> : <StateMark pair={item} size={10} />}</i></span>
          <span className="sy-cell"><strong title={item.local}>{pairName(item)}</strong><small title={item.local}>{localParent(item.local)}</small></span>
          <span className="sy-dir" title={MODES[item.mode].label}><Icon name={MODES[item.mode].icon} size={16} /></span>
          <span className="sy-cell is-cloud"><span title={`云端 / ${cloudName(item.remote)}`}><Icon name="cloud" size={14} /><span>{cloudName(item.remote)}</span></span><small>{MODES[item.mode].label} · {fileCount(item)}</small></span>
          <span className="sy-cell is-state" data-tone={tone(item)}><span>{statusText(item)}</span><small>{stateDetail(item)}</small></span>
          <TransferBar pair={item} />
        </button>
        <Menu label={`「${pairName(item)}」的更多操作`} items={menu(item)} />
      </li>)}</ul>
      {full && <p className="sy-note">已达到 {MAX} 个文件夹的上限，移除一个后可以再添加。</p>}
    </> : <EmptyState icon="refresh" title="让文件夹在几台电脑之间保持一致" description="选一个本机文件夹和一个云端文件夹，之后的修改会自动同步。在另一台电脑上选同一个云端文件夹，就能接着用。"
      action={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>添加文件夹</Button>} />}
    {dialogs}
  </div>;
}

function ModeChoice({ value, onChange }: { value: SyncMode; onChange: (mode: SyncMode) => void }) {
  return <div className="sy-modes" role="radiogroup" aria-label="同步方式">{(Object.keys(MODES) as SyncMode[]).map(mode => <label key={mode}>
    <Icon name={MODES[mode].icon} size={18} />
    <span><strong>{MODES[mode].label}</strong><small>{MODES[mode].hint}</small></span>
    <input type="radio" name="sync-mode" checked={value === mode} onChange={() => onChange(mode)} />
  </label>)}</div>;
}

const STEPS = ["本机文件夹", "云端文件夹", "确认"];
function AddDialog({ pairs, onClose, onAdded }: { pairs: SyncPair[]; onClose: () => void; onAdded: () => void }) {
  const [step, setStep] = useState(0);
  const [local, setLocal] = useState<SyncChosen>();
  const [mode, setMode] = useState<SyncMode>("two-way");
  const [takeover, setTakeover] = useState(false);
  const [remote, setRemote] = useState("");
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState<SyncPreview>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [atLogin, setAtLogin] = useState<boolean>();
  useEffect(() => { if (!pairs.length) void appSettings?.get().then(settings => { if (!settings.openAtLogin) setAtLogin(true); }).catch(() => undefined); }, []);
  const choose = async () => { try { const picked = await folderSync!.choose(); if (picked) { setLocal(picked); setTakeover(false); setError(""); } } catch (reason) { setError(explain(reason)); } };
  const overlap = pairs.find(pair => remote && (pair.remote.startsWith(remote) || remote.startsWith(pair.remote)));
  const taken = local?.taken?.[0];
  const draft = local && { folder: local.folder, remote, mode, ...(taken ? { takeover } : {}) };
  useEffect(() => {
    if (step !== 2 || !draft) return;
    let alive = true;
    setPreview(undefined); setError("");
    void folderSync!.preview(draft).then(value => { if (alive) setPreview(value); }, reason => { if (alive) setError(explain(reason)); });
    return () => { alive = false; void folderSync!.cancelPreview().catch(() => undefined); };
  }, [step, attempt]);
  const start = async () => {
    if (!draft) return;
    setBusy(true); setError("");
    try {
      await folderSync!.add(draft);
      if (atLogin) await appSettings?.update({ openAtLogin: true }).catch(() => undefined);
      onAdded();
    } catch (reason) { setError(explain(reason)); setBusy(false); }
  };
  const next = step === 0 ? !local || Boolean(taken) && !takeover : step === 1 ? !remote || !ready || Boolean(overlap) : !preview;
  return <Modal className="sy-dialog" title="添加同步文件夹" description={<span className="sy-steps">{STEPS.map((label, index) =>
    <span key={label} aria-current={step === index ? "step" : undefined} className={step > index ? "is-done" : undefined}>
      <b>{step > index ? <Icon name="check" size={12} /> : index + 1}</b>{label}
    </span>)}</span>} onClose={onClose} dismissible={!busy && step === 0 && !local}
    footer={<>{step > 0 ? <Button disabled={busy} onClick={() => { setError(""); setStep(step - 1); }}>上一步</Button> : <Button onClick={onClose}>取消</Button>}
      {step < 2 ? <Button variant="primary" disabled={next} onClick={() => { setError(""); setStep(step + 1); }}>下一步</Button> : <Button variant="primary" loading={busy} disabled={next} onClick={() => void start()}>开始同步</Button>}</>}>
    {step === 0 && <>
      <div className="sy-pick"><Icon name="folder" size={20} />
        <span>{local ? <><strong>{local.name}</strong><small title={local.path}>{local.path}</small></> : <><strong>还没有选择文件夹</strong><small>也可以新建空文件夹，接收云端文件。</small></>}</span>
        <Button size="sm" onClick={() => void choose()}>{local ? "重新选择" : "选择文件夹"}</Button></div>
      {taken && <Notice tone="warning"><div className="sy-taken">
        <p>{taken.local === local!.path ? "这个文件夹" : `「${taken.local}」与它重叠，`}正由{taken.account ? `账号 ${taken.account} ` : "这台电脑上的另一个账号"}同步。一个本机文件夹只能属于一个账号，否则两个账号的文件会混在一起。</p>
        <label className="sy-check"><Checkbox checked={takeover} onChange={setTakeover} label="改由当前账号同步" /><span>改由当前账号同步<small>原来的账号不再同步它，两边已有的文件都保留。文件夹里现有的内容会上传到当前账号。</small></span></label>
      </div></Notice>}
      <div className="sy-choice"><h3>同步方式</h3><ModeChoice value={mode} onChange={setMode} /></div>
    </>}
    {step === 1 && <>
      <FolderPicker value={remote} onChange={setRemote} onReady={setReady} />
      {overlap ? <Notice tone="warning">与正在同步的「{cloudName(overlap.remote)}」重叠，请选择其他文件夹。</Notice>
        : <p className="sy-note">{remote ? `「${local!.name}」里的内容会直接放在「${cloudName(remote)}」下。` : "请进入一个文件夹，或新建一个。不能同步整个云端空间。"}</p>}
    </>}
    {step === 2 && <>
      <SyncRoute local={local!.path} remote={remote} mode={mode} />
      {error ? null : !preview ? <LoadingState label="正在比较两边的文件，不会改动任何内容" /> : <PreviewResult preview={preview} mode={mode} />}
      {preview && <ul className="sy-notes">
        <li>.git、node_modules、临时文件和 .gitignore 排除的内容默认不同步，开始后可以修改规则。</li>
        {mode === "two-way" && <li>下载到这台电脑的是普通文件，不加密。</li>}
      </ul>}
      {preview && atLogin !== undefined && <label className="sy-check"><Checkbox checked={atLogin} onChange={setAtLogin} label="开机时启动 Tessera" /><span>开机时启动 Tessera<small>没有打开应用时不会同步。</small></span></label>}
    </>}
    {error && <Notice tone="danger">{error}{step === 2 && !busy && <Button size="sm" variant="ghost" onClick={() => setAttempt(value => value + 1)}>重试</Button>}</Notice>}
  </Modal>;
}

function PreviewResult({ preview, mode }: { preview: SyncPreview; mode: SyncMode }) {
  const rows: [IconName, string, string][] = [];
  if (preview.upload) rows.push(["upload", `上传 ${preview.upload.toLocaleString()} 个文件`, formatBytes(preview.uploadBytes)]);
  if (preview.download) rows.push(["download", `下载 ${preview.download.toLocaleString()} 个文件`, formatBytes(preview.downloadBytes)]);
  if (preview.conflicts) rows.push(["copy", `${preview.conflicts.toLocaleString()} 个同名文件内容不同`, mode === "two-way" ? "两份都保留" : "云端原来那份另存"]);
  return <ul className="sy-preview">
    {rows.map(([icon, label, value]) => <li key={label}><Icon name={icon} size={16} /><span>{label}</span><small>{value}</small></li>)}
    {!rows.length && !preview.issues.length && <li><Icon name="checkCircle" size={16} /><span>两边已经一致</span><small>之后的变化会自动同步</small></li>}
    {preview.ignored > 0 && <li><Icon name="filter" size={16} /><details className="sy-preview-detail">
      <summary>按规则忽略 {preview.ignored.toLocaleString()} 项</summary>
      <ul>{(preview.ignoredPaths ?? []).map(path => <li key={path}>{path}</li>)}</ul>
      {preview.ignored > (preview.ignoredPaths?.length ?? 0) && <small>还有 {(preview.ignored - (preview.ignoredPaths?.length ?? 0)).toLocaleString()} 项未展开</small>}
    </details></li>}
    {preview.issues.length > 0 && <li><Icon name="alert" size={16} /><details className="sy-preview-detail">
      <summary>{preview.issues.length.toLocaleString()} 个文件暂时不能同步</summary>
      <ul>{preview.issues.slice(0, 100).map(item => <li key={item.path}>{item.path}<small>{item.message}</small></li>)}</ul>
      {preview.issues.length > 100 && <small>还有 {(preview.issues.length - 100).toLocaleString()} 项未展开</small>}
    </details></li>}
  </ul>;
}

type CloudFile = api.ThumbnailState & { key: string };
type SyncFilesValue = { get: (path: string) => CloudFile | undefined };
const SyncFiles = createContext<SyncFilesValue>({ get: () => undefined });
/** 详情里出现的文件在云端的记录（大小与封面）：按路径批量查询，缺封面的由页面生成，与文件页同一套流程。 */
function useSyncFiles(remote: string, detail: SyncDetail | undefined, online: boolean): SyncFilesValue {
  const [known, setKnown] = useState<ReadonlyMap<string, CloudFile>>(() => new Map());
  const checked = useRef(new Map<string, number>());
  const paths = useMemo(() => {
    if (!detail) return [];
    const found = new Map<string, number>();
    const add = (path: string, at = 0) => found.set(path, Math.max(at, found.get(path) ?? 0));
    for (const item of detail.conflicts) { add(item.path); add(item.copy); }
    for (const path of detail.held.remote?.paths ?? []) add(path);
    for (const path of detail.held.local?.paths ?? []) add(path);
    for (const item of detail.issues) add(item.path);
    // 同一个文件再次变化后要重新查询，用最近一次活动的编号区分。
    for (const item of detail.activity) add(item.path, item.id);
    return [...found];
  }, [detail]);
  useEffect(() => {
    const wanted = online ? paths.filter(([path, at]) => checked.current.get(path) !== at) : [];
    if (!wanted.length) return;
    const controller = new AbortController();
    void (async () => {
      for (let start = 0; start < wanted.length; start += 200) {
        const batch = wanted.slice(start, start + 200);
        const result = await api.thumbnailStatus(batch.map(([path]) => remote + path), controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        if (!result) continue;
        // 冲突另存的那份可能还没传到云端：没查到时不记下，详情更新后再查。
        for (const [path, at] of batch) if (at || result.files[remote + path]) checked.current.set(path, at);
        setKnown(current => {
          const next = new Map(current);
          for (const [path] of batch) { const key = remote + path, file = result.files[key]; if (file) next.set(key, { ...file, key }); else next.delete(key); }
          return next;
        });
      }
    })();
    return () => controller.abort();
  }, [paths, remote, online]);
  useEffect(() => {
    const update = (event: Event) => {
      const file = (event as CustomEvent<api.FileItem>).detail;
      if (file) setKnown(current => current.get(file.key)?.etag === file.etag ? new Map(current).set(file.key, { ...current.get(file.key)!, ...file }) : current);
    };
    window.addEventListener(api.FILE_UPDATED_EVENT, update);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, update);
  }, []);
  const missing = useMemo(() => [...known.values()].map(file => ({ ...file, content_type: file.content_type ?? null })).filter(needsCover) as BackfillFile[], [known]);
  useThumbnailBackfill(missing, online, (file, variants) => setKnown(current => {
    const old = current.get(file.key);
    return old?.etag === file.etag ? new Map(current).set(file.key, { ...old, ...coverFields(variants) }) : current;
  }), remote);
  return useMemo(() => ({ get: path => known.get(remote + path) }), [known, remote]);
}

function FileGlyph({ path, size }: { path: string; size?: "row" | "medium" }) {
  const file = useContext(SyncFiles).get(path);
  return <TypeIcon kind={getFileKind(file?.content_type ?? null, baseName(path))} size={size} reuse cover={file && rowCover(file)} />;
}

/** 卡片里的文件：平铺的封面、名称、位置与大小；有说明的（不能同步的原因）每个占一行。先显示一部分，展开后全部列出。 */
function FileTiles({ items, more = 0 }: { items: { path: string; note?: string }[]; more?: number }) {
  const files = useContext(SyncFiles), [all, setAll] = useState(false);
  const noted = items.some(item => item.note), limit = noted ? 6 : 12;
  // 只多出一两个时直接列出，不必再点一次。
  const shown = all || items.length <= limit + 2 ? items : items.slice(0, limit), hidden = items.length - shown.length;
  return <div className="sy-files">
    <ul className={noted ? "is-rows" : undefined}>{shown.map(({ path, note }) => { const size = files.get(path)?.size; return <li key={path} title={path}>
      <FileGlyph path={path} size="medium" />
      <span><strong>{baseName(path)}</strong><small>{[parentPath(path) && folderPath(path), size !== undefined && formatBytes(size)].filter(Boolean).join(" · ")}</small></span>
      {note && <em>{note}</em>}
    </li>; })}</ul>
    {(hidden > 0 || all) && <Button size="sm" variant="ghost" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "收起" : `显示全部 ${(items.length + more).toLocaleString()} 个`}</Button>}
    {more > 0 && !hidden && <p>还有 {more.toLocaleString()} 个未列出。</p>}
  </div>;
}
/** 相对同步文件夹的位置，最外层是「/」。 */
const folderPath = (path: string) => "/" + parentPath(path).replace(/\/$/, "");

type Tab = "todo" | "activity" | "settings";
function Detail({ pair, online, menu, toolsHost, onOpenFolder, onOpenTrash, onOpenLocalTrash, run }: { pair: SyncPair; online: boolean; menu: ReactNode; toolsHost: HTMLElement | null; onOpenFolder: (prefix: string) => void; onOpenTrash: () => void; onOpenLocalTrash: () => void; run: (action: Promise<unknown>) => void }) {
  const [detail, setDetail] = useState<SyncDetail>();
  const [tab, setTab] = useState<Tab>(todo(pair) ? "todo" : "activity");
  const latest = useRef(0);
  const read = useCallback(async () => {
    const turn = ++latest.current;
    try { const value = await folderSync!.detail(pair.id); if (turn === latest.current) setDetail(value); } catch { /* 移除或停止时由列表更新 */ }
  }, [pair.id]);
  // 传输时状态每 250 ms 变一次，详情只在数量或状态变化时重新读取。
  const mark = [pair.status, pair.progress?.done, pair.issues, pair.conflicts, pair.held.local, pair.held.remote, pair.syncedAt].join();
  useEffect(() => { const timer = window.setTimeout(() => void read(), detail ? 400 : 0); return () => window.clearTimeout(timer); }, [mark, read]);
  const act = async (action: Promise<unknown>) => { try { await action; } catch (reason) { toast.error(explain(reason)); } await read(); };
  const count = todo(pair);
  const totals = detail?.totals ?? { issues: pair.issues, conflicts: pair.conflicts, activity: detail?.activity.length ?? 0 };
  const files = useSyncFiles(pair.remote, detail, online);
  return <SyncFiles.Provider value={files}><div className="sy-page is-detail">
    {toolsHost && createPortal(<>
      {!pair.paused && <button type="button" className="dk-button is-ghost" disabled={pair.status === "checking" || pair.status === "syncing"} onClick={() => run(folderSync!.now(pair.id))}><Icon name="refresh" size={15} />立即检查</button>}
      <button type="button" className="dk-button" onClick={() => run(folderSync!.pause(pair.id, !pair.paused))}><Icon name={pair.paused ? "play" : "pause"} size={15} />{pair.paused ? "继续同步" : "暂停"}</button>
      {menu}
    </>, toolsHost)}
    <section className="sy-summary">
      <SyncRoute local={pair.local} remote={pair.remote} mode={pair.mode}
        onLocal={() => run(folderSync!.reveal(pair.id))} onCloud={() => onOpenFolder(pair.remote)} />
      <div className="sy-status">
        <span className="sy-state" data-tone={tone(pair)}><StateMark pair={pair} size={15} /><span>{statusText(pair)}</span></span>
        <small>{stateDetail(pair)}</small>
        <small className="sy-count">{fileCount(pair)}{pair.ignored > 0 && ` · 已忽略 ${pair.ignored.toLocaleString()} 项`}</small>
        <TransferBar pair={pair} />
      </div>
      {pair.status === "stopped" && pair.reason !== "offline" && <Notice tone="warning">{STOPPED[pair.reason ?? "error"] ?? STOPPED.error}<Button size="sm" variant="ghost" onClick={() => run(folderSync!.now(pair.id))}>重试</Button></Notice>}
    </section>
    <Tabs<Tab> label="同步文件夹详情" value={tab} onChange={setTab} options={[
      { value: "activity", label: "最近活动" },
      { value: "todo", label: "需要处理", count: count || undefined },
      { value: "settings", label: "规则与方式" },
    ]} />
    {!detail ? <LoadingState label="正在读取" /> : tab === "todo" ? <Todo pair={pair} detail={detail} act={act} onActivity={() => setTab("activity")} />
      : tab === "activity" ? <Activity pair={pair} items={detail.activity} total={totals.activity} onOpenFolder={onOpenFolder} onOpenTrash={onOpenTrash} onOpenLocalTrash={onOpenLocalTrash} onReveal={key => run(folderSync!.reveal(pair.id, key))} />
      : <Rules key={JSON.stringify([pair.mode, pair.propagateDeletes, pair.gitignore, pair.rules])} pair={pair} defaults={detail.defaults} onSave={patch => folderSync!.update(pair.id, patch)} />}
  </div></SyncFiles.Provider>;
}

const STOPPED: Record<string, string> = {
  root: "找不到这个本机文件夹。请接上磁盘或把文件夹放回原处，云端的文件不会被删除。",
  "remote-root": "云端文件夹已被删除或移走，本机文件不会被删除。可以从回收站还原云端文件夹，或移除后重新添加。",
  account: "这个文件夹属于另一个账号。请移除后重新添加。",
  login: "登录已过期，请重新登录。",
  disk: "这台电脑的空间不足，清理后会自动继续。",
  "too-many": "文件太多，超过了单个文件夹的上限。请在规则里排除一部分，或改选更小的文件夹。",
  server: "服务器暂时不能同步。请确认服务器已更新并且没有锁定。",
  error: "同步出错，稍后会自动重试。",
};

function Todo({ pair, detail, act, onActivity }: { pair: SyncPair; detail: SyncDetail; onActivity: () => void; act: (action: Promise<unknown>) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ side: "local" | "remote"; held: SyncHeld }>();
  const go = async (action: () => Promise<unknown>) => { setBusy(true); try { await act(action()); } finally { setBusy(false); } };
  const issues = detail.issues.filter(item => item.kind !== "changing"), sides = (["remote", "local"] as const).filter(side => detail.held[side]);
  const displayedIssueCount = detail.issues.filter(item => !["changing", "busy", "not-empty"].includes(item.kind)).length;
  const totals = detail.totals ?? { issues: pair.issues, conflicts: pair.conflicts, activity: detail.activity.length };
  if (!sides.length && !detail.conflicts.length && !issues.length) return <div className="sy-clear">
    <Icon name="checkCircle" size={28} />
    <div><h3>暂无待处理事项</h3><p>文件冲突、大量删除和同步问题会显示在这里。</p></div>
    <Button size="sm" variant="ghost" onClick={onActivity}>查看最近活动</Button>
  </div>;
  return <div className="sy-todo">
    {totals.conflicts > detail.conflicts.length && <Notice tone="warning">还有 {(totals.conflicts - detail.conflicts.length).toLocaleString()} 个冲突未展开，请先处理当前列表。</Notice>}
    {totals.issues > displayedIssueCount && <Notice tone="warning">还有 {(totals.issues - displayedIssueCount).toLocaleString()} 个问题未展开，请先处理当前列表。</Notice>}
    {sides.map(side => { const held = detail.held[side]!; return <section className="sy-card" key={side}>
      <header><div>
        <h3>{side === "remote" ? `这台电脑上少了 ${held.count.toLocaleString()} 个文件` : `云端少了 ${held.count.toLocaleString()} 个文件`}</h3>
        <p>{side === "remote" ? "数量较多，所以没有自动从云端删除。" : "数量较多，所以没有自动从这台电脑删除。"}</p></div>
        <div className="sy-actions">
          <Button size="sm" disabled={busy} onClick={() => void go(() => folderSync!.decide(pair.id, side, held.token, false))}>{pair.mode === "upload-only" ? "保留云端文件" : side === "remote" ? "不删除，下载回来" : "不删除，重新上传"}</Button>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => setAsking({ side, held })}>{side === "remote" ? "从云端删除" : "从这台电脑删除"}</Button>
        </div></header>
      <FileTiles items={held.paths.map(path => ({ path }))} more={held.count - held.paths.length} />
    </section>; })}
    {detail.conflicts.map(item => <Conflict key={item.id} item={item} mode={pair.mode} busy={busy} pair={pair.id} onKeep={keep => void go(() => folderSync!.resolve(pair.id, item.id, keep))} onReveal={key => void act(folderSync!.reveal(pair.id, key))} />)}
    {issues.length > 0 && <section className="sy-card">
      <header><div><h3>暂时没有同步的文件</h3></div>
        <div className="sy-actions"><Button size="sm" disabled={busy || pair.paused} onClick={() => void go(() => folderSync!.now(pair.id))}>重试</Button></div></header>
      <FileTiles items={issues.map(item => ({ path: item.path, note: item.message }))} />
    </section>}
    {asking && <ConfirmDialog title={`删除 ${asking.held.count.toLocaleString()} 个文件？`} confirmLabel="删除" onClose={() => setAsking(undefined)}
      description={asking.side === "remote" ? "文件会移到云端回收站，可以还原。其他同步这个文件夹的电脑也会跟着删除。" : `文件会移到这台电脑的${BIN}，可以还原。`}
      onConfirm={async () => { await go(() => folderSync!.decide(pair.id, asking.side, asking.held.token, true)); setAsking(undefined); }} />}
  </div>;
}

function Conflict({ item, mode, busy, pair, onKeep, onReveal }: { item: SyncConflict; mode: SyncMode; busy: boolean; pair: string; onKeep: (keep: "original" | "copy" | "both") => void; onReveal: (key: string) => void }) {
  const upload = mode === "upload-only";
  const [comparing, setComparing] = useState(false);
  const labels: [string, string] = [upload ? "这台电脑的版本" : "云端的版本", upload ? "云端原来的版本" : "这台电脑的版本"];
  const side = (title: string, key: string, info: SyncConflict["original"], keep: "original" | "copy", local: boolean) => <div className="sy-side">
    <FileGlyph path={key} size="medium" />
    <div><strong>{title}</strong>
    <span>{info ? `${formatWhen(info.modified / 1000)} · ${formatBytes(info.size)}` : "已不在"}</span>
    {local && info ? <button type="button" title={`显示「${key}」`} onClick={() => onReveal(key)}>{baseName(key)}</button> : <small title={key}>{baseName(key)}</small>}</div>
    {!(upload && keep === "copy") && <Button size="sm" disabled={busy || !info} onClick={() => onKeep(keep)}>保留这份</Button>}
  </div>;
  return <section className="sy-card">
    <header><div>
      <h3 title={item.path}>{baseName(item.path)}</h3>
      <p>两边都改过，两份都已保留。{upload ? "选择保留本机这份时，云端另存的那份移到云端回收站。" : `选择其中一份后，另一份移到${BIN}。`}</p></div>
      <div className="sy-actions">{item.original && item.other && comparable(item) && <Button size="sm" variant="ghost" onClick={() => setComparing(true)}>查看差异</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onKeep("both")}>两份都保留</Button></div></header>
    <div className="sy-sides">
      {side(labels[0], item.path, item.original, "original", true)}
      {side(labels[1], item.copy, item.other, "copy", !upload)}
    </div>
    {comparing && <CompareDialog pair={pair} item={item} labels={labels} onClose={() => setComparing(false)} />}
  </section>;
}

/** 这些类型肯定不是文本，不提供对比；其余由外壳按内容判断。 */
const BINARY = /\.(?:docx?|xlsx?|pptx?|wps|et|dps|pdf|dwg|dxb|rvt|skp|psd|ai|sketch|zip|rar|7z|gz|png|jpe?g|gif|webp|heic|bmp|tiff?|mp[34]|m4[av]|mov|mkv|avi|flac|wav|exe|dmg|sqlite|db)$/i;
const comparable = (item: SyncConflict) => !BINARY.test(item.path) && Math.max(item.original?.size ?? 0, item.other?.size ?? 0) <= 1024 * 1024;

function CompareDialog({ pair, item, labels, onClose }: { pair: string; item: SyncConflict; labels: [string, string]; onClose: () => void }) {
  const [texts, setTexts] = useState<{ original: string | null; other: string | null }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void folderSync!.compare(pair, item.id).then(value => { if (alive) setTexts(value); }, reason => { if (alive) setError(explain(reason)); });
    return () => { alive = false; };
  }, [pair, item.id]);
  const parts = useMemo(() => texts?.original != null && texts.other != null ? hunks(diffLines(texts.original, texts.other)) : null, [texts]);
  return <Modal className="sy-compare" size="lg" title={`「${baseName(item.path)}」的差异`} onClose={onClose} initialFocus="dialog"
    description={<span className="sy-legend"><span data-kind="removed">− {labels[0]}</span><span data-kind="added">+ {labels[1]}</span></span>}>
    {error ? <Notice tone="danger">{error}</Notice> : !texts ? <LoadingState label="正在比较" /> : !parts ? <EmptyState compact icon="fileText" title="这个文件不能按文本比较" description="可以分别打开两份查看。" />
      : !parts.length ? <EmptyState compact icon="checkCircle" title="文字内容相同" description="只有换行符等看不见的差异。" />
      : <div className="sy-diff" role="table" aria-label="逐行差异" tabIndex={0}>{parts.map((part, at) => <div key={at} role="rowgroup">
        {part.skipped > 0 && <p>省略 {part.skipped.toLocaleString()} 行相同内容</p>}
        {part.lines.map((line, index) => <div role="row" data-kind={line.kind} key={index}><span role="cell">{line.left ?? ""}</span><span role="cell">{line.right ?? ""}</span>
          <code role="cell" aria-label={line.kind === "same" ? undefined : `${line.kind === "removed" ? labels[0] : labels[1]}：${line.text}`}>{line.kind === "removed" ? "−" : line.kind === "added" ? "+" : " "} {line.text}</code></div>)}
      </div>)}</div>}
  </Modal>;
}

type ActivityFilter = "all" | "upload" | "download" | "trash" | "other";
const ACTIVITY: Record<SyncActivity["kind"], { icon: IconName; label: string; group: ActivityFilter }> = {
  upload: { icon: "upload", label: "已上传", group: "upload" }, download: { icon: "download", label: "已下载", group: "download" },
  "trash-remote": { icon: "trash", label: "已移到云端回收站", group: "trash" }, "trash-local": { icon: "trash", label: `已移到本机${BIN}`, group: "trash" },
  conflict: { icon: "copy", label: "两边都改过，已留两份", group: "other" }, move: { icon: "move", label: "已改名或移动", group: "other" },
};
const FILTERS: { value: ActivityFilter; label: string }[] = [{ value: "all", label: "全部" }, { value: "upload", label: "上传" }, { value: "download", label: "下载" }, { value: "trash", label: "删除" }, { value: "other", label: "移动与冲突" }];
function Activity({ pair, items, total, onOpenFolder, onOpenTrash, onOpenLocalTrash, onReveal }: { pair: SyncPair; items: SyncActivity[]; total: number; onOpenFolder: (prefix: string) => void; onOpenTrash: () => void; onOpenLocalTrash: () => void; onReveal: (key: string) => void }) {
  const files = useContext(SyncFiles);
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [query, setQuery] = useState("");
  const rows = useMemo(() => items.filter(item => (filter === "all" || ACTIVITY[item.kind].group === filter) && matchQuery(query, item.path, item.copy)).map((item): TaskRow => {
    const { icon, label } = ACTIVITY[item.kind], trashed = item.kind === "trash-remote" || item.kind === "trash-local";
    const size = trashed ? undefined : files.get(item.path)?.size;
    const main: TaskAction = item.kind === "trash-remote" ? { id: "trash", label: "打开云端回收站", run: onOpenTrash }
      : item.kind === "trash-local" ? { id: "trash", label: `打开本机${BIN}`, run: onOpenLocalTrash }
      : { id: "reveal", label: isMac ? "在访达中显示" : "在资源管理器中显示", run: () => onReveal(item.path) };
    const cloud: TaskAction = { id: "cloud", label: "打开云端所在文件夹", run: () => onOpenFolder(pair.remote + parentPath(item.path)) };
    return {
      key: String(item.id), name: baseName(item.path), icon: <FileGlyph path={item.path} />, title: item.path,
      place: folderPath(item.path), sub: item.kind === "move" && item.copy ? `原来是 /${item.copy}` : undefined,
      status: <span className="sy-did"><Icon name={icon} size={13} />{label}</span>, tone: "muted",
      size: size === undefined ? "" : formatBytes(size), time: formatWhen(item.at / 1000), sort: { status: label, size: size ?? -1, time: item.at },
      onOpen: main.run,
      actions: <><RowAction icon={trashed ? "trash" : "folder"} label={main.label} onClick={main.run} />{!trashed && <RowAction icon="cloud" label={cloud.label} onClick={cloud.run} />}</>,
      menu: () => menuGroups<TaskAction>(trashed ? [main] : [main, cloud]),
    };
  }), [items, filter, query, files, pair.remote]);
  if (!items.length) return <EmptyState icon="clock" title="还没有活动" description="上传、下载、改名和删除的文件会记录在这里。" />;
  const options = FILTERS.map(option => ({ ...option, count: option.value === "all" ? undefined : items.filter(item => ACTIVITY[item.kind].group === option.value).length }))
    .filter(option => option.value === "all" || option.count || option.value === filter);
  return <div className="sy-activity">
    <TaskFilterBar label="活动类型" value={filter} options={options.length > 2 ? options : []} onChange={setFilter} query={query} onQuery={setQuery} placeholder="搜索文件名或文件夹" />
    <TaskTable rows={rows} label="最近活动" sortKey="sync" columns={{ place: items.some(item => parentPath(item.path)) ? "所在位置" : undefined, status: "状态", size: "大小", time: "时间" }} batch={[]} scope={JSON.stringify([filter, query])} empty={<EmptyState icon="search" title="没有符合条件的活动" />} />
    {total > items.length && <p className="sy-note">只列出最近 {items.length.toLocaleString()} 条，更早的 {(total - items.length).toLocaleString()} 条未显示。</p>}
  </div>;
}

function Rules({ pair, defaults, onSave }: { pair: SyncPair; defaults: string[]; onSave: (patch: { mode: SyncMode; propagateDeletes: boolean; gitignore: boolean; rules: string[] | null }) => Promise<void> }) {
  const initial = (pair.rules ?? defaults).join("\n");
  const [mode, setMode] = useState(pair.mode);
  const [propagateDeletes, setPropagate] = useState(pair.propagateDeletes);
  const [gitignore, setGitignore] = useState(pair.gitignore);
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const changed = mode !== pair.mode || propagateDeletes !== pair.propagateDeletes || gitignore !== pair.gitignore || text !== initial;
  const save = async () => {
    setBusy(true);
    try { await onSave({ mode, propagateDeletes, gitignore, rules: text === defaults.join("\n") ? null : text.split("\n") }); toast.success("已保存"); } catch (reason) { toast.error(explain(reason)); } finally { setBusy(false); }
  };
  return <div className="sy-rules">
    <section><h3>同步方式</h3>
      <ModeChoice value={mode} onChange={setMode} />
      {mode !== pair.mode && <Notice>{mode === "two-way" ? "保存后会重新比较两边：云端多出的文件会下载到这台电脑。" : "保存后只上传这台电脑的变化，已经下载的文件会保留。"}</Notice>}
      <div className="sy-switches">
        {mode === "upload-only" && <Switch checked={propagateDeletes} onChange={setPropagate} label="本机删除时，云端也移到回收站" description="关闭时，云端会一直保留这台电脑上删除的文件。" />}
        <Switch checked={gitignore} onChange={setGitignore} label="遵守 .gitignore" description="代码项目里 .gitignore 排除的文件不同步。" />
      </div>
    </section>
    <section>
      <header><h3 id="sy-ignore">忽略规则</h3>
        <Button size="sm" variant="ghost" disabled={busy || text === defaults.join("\n")} onClick={() => setText(defaults.join("\n"))}>恢复默认规则</Button>
      </header>
      <textarea aria-labelledby="sy-ignore" aria-describedby="sy-ignore-hint" rows={9} spellCheck={false} value={text} onChange={event => setText(event.target.value)} />
      <p id="sy-ignore-hint">每行一条，写法与 .gitignore 相同。已忽略的文件在两端都会保留。</p>
    </section>
    {changed && <div className="sy-save"><span>有未保存的更改</span>
      <Button disabled={busy} onClick={() => { setMode(pair.mode); setPropagate(pair.propagateDeletes); setGitignore(pair.gitignore); setText(initial); }}>撤销更改</Button>
      <Button variant="primary" loading={busy} onClick={() => void save()}>保存更改</Button>
    </div>}
  </div>;
}

/** 设置窗口里的开关。 */
export function SyncSettings() {
  const enabled = useFolderSyncEnabled();
  const [busy, setBusy] = useState(false);
  if (enabled === null) return <LoadingState label="正在读取设置…" />;
  const toggle = async (on: boolean) => { setBusy(true); try { await appSettings!.update({ folderSync: on }); } catch (reason) { toast.error(explain(reason)); } finally { setBusy(false); } };
  return <div className="dk-settings-group">
      <Switch checked={enabled} disabled={busy} onChange={on => void toggle(on)} label="启用文件夹同步（实验功能）"
        description={enabled ? "关闭后停止同步并隐藏入口，已添加的文件夹会保留，再次开启后继续。" : "让本机文件夹与云端文件夹自动保持一致，适合在几台电脑之间接着工作。需要服务器支持，建议先用不重要的文件夹试用。"} />
      {enabled && <div className="dk-setting"><span><strong>同步文件夹</strong><small>在主窗口的「同步」里添加和管理，最多 {MAX} 个。使用「下载与传输」里的限速。</small></span>
        <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings!.mainCommand("go:sync")}>打开</button></span></div>}
    </div>;
}

export function useSyncedFolders(pairs: SyncPair[] | null): ReadonlySet<string> {
  const mark = (pairs ?? []).map(pair => pair.remote).join("\n");
  return useMemo(() => new Set(mark ? mark.split("\n") : []), [mark]);
}
