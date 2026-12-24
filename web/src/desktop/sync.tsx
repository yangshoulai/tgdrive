/**
 * 文件夹同步（docs/folder-sync-design.md §12，实验功能）：同步在主进程的工作线程里进行，这里只有列表、添加向导、详情与设置。
 * 本机路径只能由系统窗口选择，页面拿到的是一次性凭据。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName } from "../files";
import { Badge, Button, Checkbox, ConfirmDialog, EmptyState, Icon, LoadingState, Menu, Modal, Notice, Progress, Switch, Tabs, formatBytes, toast, type IconName } from "../ui";
import { FolderPicker } from "../user/folders";
import { appSettings, folderSync, isMac, type SyncActivity, type SyncChosen, type SyncConflict, type SyncDetail, type SyncHeld, type SyncMode, type SyncPair, type SyncPreview } from "./native";
import { diffLines, hunks } from "./line-diff";
import { formatWhen } from "./task-table";

const MAX = 5;
const BIN = isMac ? "废纸篓" : "回收站";
const explain = (reason: unknown) => api.errorMessage(reason, "操作未完成，请稍后重试");
const pairName = (pair: Pick<SyncPair, "local">) => pair.local.split(/[\\/]/).filter(Boolean).pop() ?? pair.local;
const cloudName = (remote: string) => remote.split("/").filter(Boolean).join(" / ");
/** 需要处理的件数：一批待确认的删除算一件。 */
const todo = (pair: SyncPair) => pair.issues + pair.conflicts + (pair.held.local ? 1 : 0) + (pair.held.remote ? 1 : 0);
const troubled = (pair: SyncPair) => pair.status === "attention" || pair.status === "stopped" && pair.reason !== "offline";

const MODES: Record<SyncMode, { label: string; icon: IconName; hint: string }> = {
  "two-way": { label: "双向同步", icon: "refresh", hint: "两边保持一致。任意一边新建、修改或删除，另一边也跟着变。" },
  "upload-only": { label: "仅上传", icon: "upload", hint: "只把这台电脑的变化传到云端，云端的变化不会改动本机文件。" },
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
    case "synced": return `已同步${pair.syncedAt ? " · " + formatWhen(pair.syncedAt / 1000) : ""}`;
  }
}
const tone = (pair: SyncPair) => troubled(pair) ? "warning" : pair.status === "syncing" || pair.status === "checking" ? "accent" : pair.status === "synced" ? "success" : "neutral";

function StatusLine({ pair }: { pair: SyncPair }) {
  const { progress } = pair, moving = pair.status === "syncing" && progress && progress.phase !== "deleting";
  return <div className="sy-status">
    <span className="sy-state" data-tone={tone(pair)}>
      {pair.status === "syncing" || pair.status === "checking" ? <span className="spinner" aria-hidden="true" /> : <Icon name={troubled(pair) ? "alert" : pair.status === "synced" ? "checkCircle" : pair.status === "paused" ? "pause" : pair.reason === "offline" ? "cloudOff" : "clock"} size={14} />}
      <span>{statusText(pair)}</span>
      {moving && progress.totalBytes > 0 && <small>{formatBytes(progress.bytes)} / {formatBytes(progress.totalBytes)}{pair.speed > 0 ? ` · ${formatBytes(pair.speed)}/s` : ""}</small>}
    </span>
    {moving && progress.totalBytes > 0 && <Progress value={progress.bytes / progress.totalBytes * 100} label={`${pairName(pair)}的同步进度`} />}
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
  if (pair) return <><Detail key={pair.id} pair={pair} menu={<Menu label="更多操作" items={menu(pair)} />} toolsHost={toolsHost} onOpenFolder={onOpenFolder} onOpenTrash={onOpenTrash} onOpenLocalTrash={onOpenLocalTrash} run={run} />{dialogs}</>;
  return <div className="sy-page">
    {toolsHost && createPortal(<>
      {pairs.length > 1 && <button type="button" className="dk-button is-ghost" onClick={() => run(folderSync!.pause(null, active))}><Icon name={active ? "pause" : "play"} size={15} />{active ? "暂停全部" : "全部继续"}</button>}
      <button type="button" className="dk-button is-primary" disabled={full} title={full ? `最多同步 ${MAX} 个文件夹` : undefined} onClick={() => setAdding(true)}><Icon name="plus" size={15} />添加文件夹</button>
    </>, toolsHost)}
    {pairs.length ? <>
      <ul className="sy-list">{pairs.map(item => <li key={item.id}>
        <button type="button" className="sy-item" onClick={() => onOpen(item.id)}>
          <span className="sy-icon" aria-hidden="true"><Icon name={MODES[item.mode].icon} size={18} /></span>
          <span className="sy-name"><strong title={item.local}>{pairName(item)}</strong>
            <small><span title={item.local}>{item.local}</span><Icon name="arrowRight" size={12} /><span title={"/" + item.remote}>{cloudName(item.remote)}</span></small></span>
          <Badge>{MODES[item.mode].label}</Badge>
          <StatusLine pair={item} />
        </button>
        <Menu label={`「${pairName(item)}」的更多操作`} items={menu(item)} />
      </li>)}</ul>
      <p className="sy-foot">{full ? `已达到 ${MAX} 个文件夹的上限，移除一个后可以再添加。` : `已使用 ${pairs.length} / ${MAX}`}</p>
    </> : <EmptyState icon="refresh" title="让文件夹在几台电脑之间保持一致" description="选一个本机文件夹和一个云端文件夹，之后的修改会自动同步。在另一台电脑上选同一个云端文件夹，就能接着用。"
      action={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>添加文件夹</Button>} />}
    {dialogs}
  </div>;
}

function ModeChoice({ value, onChange }: { value: SyncMode; onChange: (mode: SyncMode) => void }) {
  return <div className="sy-modes" role="radiogroup" aria-label="同步方式">{(Object.keys(MODES) as SyncMode[]).map(mode => <label key={mode}>
    <input type="radio" name="sync-mode" checked={value === mode} onChange={() => onChange(mode)} />
    <span><strong>{MODES[mode].label}</strong><small>{MODES[mode].hint}</small></span>
  </label>)}</div>;
}

const STEPS = ["本机文件夹", "云端文件夹", "确认"];
function AddDialog({ pairs, onClose, onAdded }: { pairs: SyncPair[]; onClose: () => void; onAdded: () => void }) {
  const [step, setStep] = useState(0);
  const [local, setLocal] = useState<SyncChosen>();
  const [mode, setMode] = useState<SyncMode>("two-way");
  const [remote, setRemote] = useState("");
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState<SyncPreview>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [atLogin, setAtLogin] = useState<boolean>();
  useEffect(() => { if (!pairs.length) void appSettings?.get().then(settings => { if (!settings.openAtLogin) setAtLogin(true); }).catch(() => undefined); }, []);
  const choose = async () => { try { const picked = await folderSync!.choose(); if (picked) { setLocal(picked); setError(""); } } catch (reason) { setError(explain(reason)); } };
  const overlap = pairs.find(pair => remote && (pair.remote.startsWith(remote) || remote.startsWith(pair.remote)));
  const draft = local && { folder: local.folder, remote, mode };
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
  const next = step === 0 ? !local : step === 1 ? !remote || !ready || Boolean(overlap) : !preview;
  return <Modal className="sy-dialog" title="添加同步文件夹" description={`第 ${step + 1} 步，共 ${STEPS.length} 步 · ${STEPS[step]}`} onClose={onClose} dismissible={!busy && step === 0 && !local}
    footer={<>{step > 0 ? <Button disabled={busy} onClick={() => { setError(""); setStep(step - 1); }}>上一步</Button> : <Button onClick={onClose}>取消</Button>}
      {step < 2 ? <Button variant="primary" disabled={next} onClick={() => { setError(""); setStep(step + 1); }}>下一步</Button> : <Button variant="primary" loading={busy} disabled={next} onClick={() => void start()}>开始同步</Button>}</>}>
    {step === 0 && <>
      <div className="sy-pick"><Icon name="folder" size={20} />
        <span>{local ? <><strong>{local.name}</strong><small title={local.path}>{local.path}</small></> : <><strong>还没有选择</strong><small>也可以新建一个空文件夹，用来接收云端的文件。</small></>}</span>
        <Button size="sm" onClick={() => void choose()}>{local ? "重新选择" : "选择文件夹"}</Button></div>
      <ModeChoice value={mode} onChange={setMode} />
    </>}
    {step === 1 && <>
      <FolderPicker value={remote} onChange={setRemote} onReady={setReady} />
      {overlap ? <Notice tone="warning">与正在同步的「{cloudName(overlap.remote)}」重叠，请选择其他文件夹。</Notice>
        : <p className="sy-note">{remote ? `「${local!.name}」里的内容会直接放在「${cloudName(remote)}」下。` : "请进入一个文件夹，或新建一个。不能同步整个云端空间。"}</p>}
    </>}
    {step === 2 && <>
      <div className="sy-route"><span title={local!.path}>{local!.path}</span><Icon name="arrowRight" size={14} /><span>{cloudName(remote)}</span><Badge>{MODES[mode].label}</Badge></div>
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

type Tab = "todo" | "activity" | "settings";
function Detail({ pair, menu, toolsHost, onOpenFolder, onOpenTrash, onOpenLocalTrash, run }: { pair: SyncPair; menu: ReactNode; toolsHost: HTMLElement | null; onOpenFolder: (prefix: string) => void; onOpenTrash: () => void; onOpenLocalTrash: () => void; run: (action: Promise<unknown>) => void }) {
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
  return <div className="sy-page">
    {toolsHost && createPortal(<>
      <button type="button" className="dk-button is-ghost" onClick={() => run(folderSync!.pause(pair.id, !pair.paused))}><Icon name={pair.paused ? "play" : "pause"} size={15} />{pair.paused ? "继续同步" : "暂停"}</button>
      {menu}
    </>, toolsHost)}
    <section className="sy-summary">
      <div className="sy-route">
        <button type="button" className="kb-link" title="打开本机文件夹" onClick={() => run(folderSync!.reveal(pair.id))}>{pair.local}</button>
        <Icon name="arrowRight" size={14} />
        <button type="button" className="kb-link" title="打开云端文件夹" onClick={() => onOpenFolder(pair.remote)}>{cloudName(pair.remote)}</button>
        <Badge>{MODES[pair.mode].label}</Badge>
      </div>
      <StatusLine pair={pair} />
      {pair.files > 0 && <small>{pair.files.toLocaleString()} 个文件{pair.ignored ? ` · 忽略 ${pair.ignored.toLocaleString()} 项` : ""}</small>}
      {pair.status === "stopped" && pair.reason !== "offline" && <Notice tone="warning">{STOPPED[pair.reason ?? "error"] ?? STOPPED.error}<Button size="sm" variant="ghost" onClick={() => run(folderSync!.now(pair.id))}>重试</Button></Notice>}
    </section>
    <Tabs<Tab> label="同步文件夹详情" value={tab} onChange={setTab} options={[{ value: "todo", label: "需要处理", count: count || undefined }, { value: "activity", label: "最近活动" }, { value: "settings", label: "规则与方式" }]} />
    {!detail ? <LoadingState label="正在读取" /> : tab === "todo" ? <Todo pair={pair} detail={detail} act={act} />
      : tab === "activity" ? <Activity items={detail.activity} total={totals.activity} onOpenTrash={onOpenTrash} onOpenLocalTrash={onOpenLocalTrash} onReveal={key => run(folderSync!.reveal(pair.id, key))} />
      : <Rules key={JSON.stringify([pair.mode, pair.propagateDeletes, pair.gitignore, pair.rules])} pair={pair} defaults={detail.defaults} onSave={patch => folderSync!.update(pair.id, patch)} />}
  </div>;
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

function Todo({ pair, detail, act }: { pair: SyncPair; detail: SyncDetail; act: (action: Promise<unknown>) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ side: "local" | "remote"; held: SyncHeld }>();
  const go = async (action: () => Promise<unknown>) => { setBusy(true); try { await act(action()); } finally { setBusy(false); } };
  const issues = detail.issues.filter(item => item.kind !== "changing"), sides = (["remote", "local"] as const).filter(side => detail.held[side]);
  const displayedIssueCount = detail.issues.filter(item => !["changing", "busy", "not-empty"].includes(item.kind)).length;
  const totals = detail.totals ?? { issues: pair.issues, conflicts: pair.conflicts, activity: detail.activity.length };
  if (!sides.length && !detail.conflicts.length && !issues.length) return <EmptyState compact icon="checkCircle" title="没有需要处理的内容" />;
  return <div className="sy-todo">
    {totals.conflicts > detail.conflicts.length && <Notice tone="warning">还有 {(totals.conflicts - detail.conflicts.length).toLocaleString()} 个冲突未展开，请先处理当前列表。</Notice>}
    {totals.issues > displayedIssueCount && <Notice tone="warning">还有 {(totals.issues - displayedIssueCount).toLocaleString()} 个问题未展开，请先处理当前列表。</Notice>}
    {sides.map(side => { const held = detail.held[side]!; return <section className="sy-card" key={side}>
      <h3>{side === "remote" ? `这台电脑上少了 ${held.count.toLocaleString()} 个文件` : `云端少了 ${held.count.toLocaleString()} 个文件`}</h3>
      <p>{side === "remote" ? "数量较多，所以没有自动从云端删除。" : "数量较多，所以没有自动从这台电脑删除。"}</p>
      <Paths paths={held.paths} count={held.count} />
      <div className="sy-actions">
        <Button size="sm" disabled={busy} onClick={() => void go(() => folderSync!.decide(pair.id, side, held.token, false))}>{pair.mode === "upload-only" ? "保留云端文件" : side === "remote" ? "不删除，下载回来" : "不删除，重新上传"}</Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => setAsking({ side, held })}>{side === "remote" ? "从云端删除" : "从这台电脑删除"}</Button>
      </div>
    </section>; })}
    {detail.conflicts.map(item => <Conflict key={item.id} item={item} mode={pair.mode} busy={busy} pair={pair.id} onKeep={keep => void go(() => folderSync!.resolve(pair.id, item.id, keep))} onReveal={key => void act(folderSync!.reveal(pair.id, key))} />)}
    {issues.length > 0 && <section className="sy-card"><h3>暂时没有同步的文件</h3>
      <ul className="sy-issues">{issues.map(item => <li key={item.path}><span title={item.path}>{item.path}</span><small>{item.message}</small></li>)}</ul>
      <div className="sy-actions"><Button size="sm" disabled={busy || pair.paused} onClick={() => void go(() => folderSync!.now(pair.id))}>重试</Button></div>
    </section>}
    {asking && <ConfirmDialog title={`删除 ${asking.held.count.toLocaleString()} 个文件？`} confirmLabel="删除" onClose={() => setAsking(undefined)}
      description={asking.side === "remote" ? "文件会移到云端回收站，可以还原。其他同步这个文件夹的电脑也会跟着删除。" : `文件会移到这台电脑的${BIN}，可以还原。`}
      onConfirm={async () => { await go(() => folderSync!.decide(pair.id, asking.side, asking.held.token, true)); setAsking(undefined); }} />}
  </div>;
}

function Paths({ paths, count }: { paths: string[]; count: number }) {
  return <ul className="sy-paths" tabIndex={0} aria-label="文件列表">{paths.map(path => <li key={path} title={path}>{path}</li>)}{count > paths.length && <li>还有 {(count - paths.length).toLocaleString()} 个</li>}</ul>;
}

function Conflict({ item, mode, busy, pair, onKeep, onReveal }: { item: SyncConflict; mode: SyncMode; busy: boolean; pair: string; onKeep: (keep: "original" | "copy" | "both") => void; onReveal: (key: string) => void }) {
  const upload = mode === "upload-only";
  const [comparing, setComparing] = useState(false);
  const labels: [string, string] = [upload ? "这台电脑的版本" : "云端的版本", upload ? "云端原来的版本" : "这台电脑的版本"];
  const side = (title: string, key: string, info: SyncConflict["original"], keep: "original" | "copy", local: boolean) => <div className="sy-side">
    <small>{title}</small>
    {local && info ? <button type="button" className="kb-link" title={`显示「${key}」`} onClick={() => onReveal(key)}>{baseName(key)}</button> : <strong title={key}>{baseName(key)}</strong>}
    <span>{info ? `${formatBytes(info.size)} · ${formatWhen(info.modified / 1000)}` : "已不在"}</span>
    {!(upload && keep === "copy") && <Button size="sm" disabled={busy || !info} onClick={() => onKeep(keep)}>保留这份</Button>}
  </div>;
  return <section className="sy-card">
    <h3 title={item.path}>{baseName(item.path)}</h3>
    <p>两边都改过，两份都已保留。{upload ? "选择保留本机这份时，云端另存的那份移到云端回收站。" : `选择其中一份后，另一份移到${BIN}。`}</p>
    <div className="sy-sides">
      {side(labels[0], item.path, item.original, "original", true)}
      {side(labels[1], item.copy, item.other, "copy", !upload)}
    </div>
    <div className="sy-actions">{item.original && item.other && comparable(item) && <Button size="sm" variant="ghost" onClick={() => setComparing(true)}>查看差异</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => onKeep("both")}>两份都保留</Button></div>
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

const ACTIVITY: Record<SyncActivity["kind"], [IconName, string]> = {
  upload: ["upload", "已上传"], download: ["download", "已下载"], "trash-remote": ["trash", "已移到云端回收站"], "trash-local": ["trash", `已移到这台电脑的${BIN}`], conflict: ["copy", "两边都改过，已保留两份"], move: ["move", "已改名或移动"],
};
function Activity({ items, total, onOpenTrash, onOpenLocalTrash, onReveal }: { items: SyncActivity[]; total: number; onOpenTrash: () => void; onOpenLocalTrash: () => void; onReveal: (key: string) => void }) {
  if (!items.length) return <EmptyState compact icon="clock" title="还没有活动" />;
  return <><ul className="sy-activity">{items.map(item => { const [icon, label] = ACTIVITY[item.kind]; return <li key={item.id}>
    <Icon name={icon} size={15} /><span><strong title={item.path}>{item.path}</strong><small>{label}{item.kind === "move" && item.copy ? `，原来是 ${item.copy}` : ""}</small></span>
    {item.kind === "trash-remote" ? <Button size="sm" variant="ghost" onClick={onOpenTrash}>打开回收站</Button> : item.kind === "trash-local" ? <Button size="sm" variant="ghost" onClick={onOpenLocalTrash}>打开本机{BIN}</Button> : <Button size="sm" variant="ghost" onClick={() => onReveal(item.path)}>显示</Button>}
    <time>{formatWhen(item.at / 1000)}</time>
  </li>; })}</ul>{total > items.length && <p className="sy-note">还有 {(total - items.length).toLocaleString()} 条活动未显示。</p>}</>;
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
    <ModeChoice value={mode} onChange={setMode} />
    {mode !== pair.mode && <Notice>{mode === "two-way" ? "保存后会重新比较两边：云端多出的文件会下载到这台电脑。" : "保存后只上传这台电脑的变化，已经下载的文件会保留。"}</Notice>}
    {mode === "upload-only" && <Switch checked={propagateDeletes} onChange={setPropagate} label="本机删除时，云端也移到回收站" description="关闭时，云端会一直保留这台电脑上删除的文件。" />}
    <Switch checked={gitignore} onChange={setGitignore} label="遵守 .gitignore" description="代码项目里 .gitignore 排除的文件不同步。" />
    <label className="sy-field"><strong>忽略规则</strong><small>每行一条，写法与 .gitignore 相同。新忽略的文件两边都会保留，只是不再同步。</small>
      <textarea rows={10} spellCheck={false} value={text} onChange={event => setText(event.target.value)} /></label>
    <div className="sy-actions"><Button size="sm" variant="ghost" disabled={busy || text === defaults.join("\n")} onClick={() => setText(defaults.join("\n"))}>恢复默认规则</Button>
      <Button size="sm" variant="primary" loading={busy} disabled={!changed} onClick={() => void save()}>保存</Button></div>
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
