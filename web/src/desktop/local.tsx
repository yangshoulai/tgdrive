/**
 * 本机状态与本机存储页（docs/desktop-client-design.md §4.1、§7.3.5，desktop/DESIGN.md「列表」「信息面板」）。
 * 状态与操作都经外壳的 localStore（主进程的本机文件引擎）；在浏览器里打开桌面界面时 localStore 为空，这里的组件不显示。
 * 用词：「仅云端」「本机可用」「始终保留」，操作叫「保留在本机」「移除本机副本」；不出现「缓存」。
 */
import { startTransition, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import * as api from "../api";
import { PathSetting } from "./path-setting";
import { StatusPanel } from "./status-panel";
import { Icon, Progress, Switch, formatBytes, toast } from "../ui";
import type { Entry } from "./file-entries";
import { localStore, type LocalState, type StoreUsage } from "./native";


export const localAvailable = Boolean(localStore);
const CLOUD: LocalState = { state: "cloud" };

/** 本机存储有变化（保存、补齐、淘汰、规则变化）时递增；主进程最多每 500 ms 通知一次。 */
export function useStoreRevision(progress = true) {
  const [revision, setRevision] = useState(0);
  const track = useRef(progress);
  track.current = progress;
  useEffect(() => localStore?.onChanged(kind => {
    if (kind !== "progress" || track.current) setRevision(value => value + 1);
  }), []);
  return revision;
}

const queryItem = (entry: Entry) => entry.kind === "file" ? { path: entry.key, etag: entry.file.etag } : { path: entry.key };

/** 当前列表里每一项的本机状态；文件按目录里的 etag 查询，结果对应具体版本。 */
export function useLocalStates(entries: Entry[], refresh = 0) {
  const [states, setStates] = useState<Record<string, LocalState>>({});
  const trackProgress = useMemo(() => Object.values(states).some(item => item.progress !== undefined), [states]);
  const revision = useStoreRevision(trackProgress);
  const previous = useRef<{ revision: number; refresh: number; versions: Map<string, string | null | undefined>; states: Record<string, LocalState> }>();
  useEffect(() => {
    if (!localStore || !entries.length) {
      if (previous.current) { previous.current = undefined; setStates({}); }
      return;
    }
    let active = true;
    void (async () => {
      // 滚动时只查刚进入视口的文件。本机存储变化或刷新目录时重新查询，文件版本不变也可能刚保存到本机。
      const last = previous.current;
      const versions = new Map<string, string | null | undefined>();
      const next: Record<string, LocalState> = Object.create(null);
      const missing: ReturnType<typeof queryItem>[] = [];
      for (const entry of entries) {
        const item = queryItem(entry);
        versions.set(item.path, item.etag);
        if (last?.revision === revision && last.refresh === refresh && last.states[item.path] && last.versions.get(item.path) === item.etag) next[item.path] = last.states[item.path];
        else missing.push(item);
      }
      for (let i = 0; i < missing.length; i += 500) {
        Object.assign(next, await localStore!.states(missing.slice(i, i + 500)));
        if (!active) return;
      }
      // 通知只说明某个副本变了。保留相同状态的对象引用，避免重绘全部可见行。
      let changed = !last || versions.size !== last.versions.size;
      for (const item of missing) {
        const old = last?.states[item.path], value = next[item.path];
        if (old && old.state === value?.state && old.progress === value.progress && old.error === value.error && old.synced === value.synced) next[item.path] = old;
        else changed = true;
      }
      previous.current = { revision, refresh, versions, states: next };
      if (changed) startTransition(() => setStates(next));
    })().catch(() => undefined);
    return () => { active = false; };
  }, [entries, revision, refresh]);
  return states;
}

/** 媒体库（照片、视频、书籍、曲目）的本机状态角标：仅云端不显示，其余与文件网格相同（MediaLibraryView 的 useBadges）。 */
export function useMediaBadges(files: api.FileItem[]): (file: api.FileItem) => ReactNode {
  const entries = useMemo<Entry[]>(() => files.map(file => ({ kind: "file", key: file.key, file })), [files]);
  const states = useLocalStates(entries);
  return file => states[file.key] && (states[file.key].state !== "cloud" || states[file.key].synced) ? <LocalBadge state={states[file.key]} overlay /> : null;
}

/** 列表最后一列、网格封面右下角的状态图标。仅云端的文件夹不显示。 */
export function LocalBadge({ state, folder = false, overlay = false }: { state: LocalState | undefined; folder?: boolean; overlay?: boolean }) {
  if (!localStore || !state) return null;
  if (state.state === "cloud" && folder) return null;
  const { label, glyph } = describe(state);
  return <span className={`dk-local is-${state.synced ? "available" : state.state}${state.error ? " has-error" : ""}${overlay ? " is-overlay" : ""}`} title={label} aria-label={label} role="img">{glyph}</span>;
}

function describe(state: LocalState) {
  if (state.state === "pinned" && state.progress !== undefined) {
    const percent = Math.round(state.progress * 100);
    return { label: state.error ? `始终保留：${state.error}` : `始终保留：正在保存 ${percent}%`, glyph: <Ring value={state.progress} /> };
  }
  if (state.state === "pinned") return { label: "始终保留", glyph: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M4.8 8.2 7 10.3l4.2-4.6" fill="none" stroke="var(--surface, #fff)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg> };
  if (state.state === "available" || state.synced) return { label: state.synced ? "本机可用（在同步文件夹里）" : "本机可用", glyph: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M5.2 8.2 7.1 10l3.7-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg> };
  return { label: "仅云端", glyph: <Icon name="cloud" size={14} /> };
}

function Ring({ value }: { value: number }) {
  const length = 2 * Math.PI * 6;
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={`${Math.max(.04, value) * length} ${length}`} transform="rotate(-90 8 8)" />
  </svg>;
}

// ---------- 右键菜单与操作 ----------

export type LocalAction = "local:keep" | "local:release" | "local:remove";

/** 右键菜单里的本机项：全部已「始终保留」时显示取消，否则显示保留；有本机副本时可以移除。 */
/** 预览用：哪些文件在本机有完整副本（本机可用，或始终保留且已保存完）。私密文件不在这里判断。 */
export async function localImageCopies(files: api.FileItem[], signal?: AbortSignal): Promise<Set<string>> {
  // 私密文件也查询：私密空间锁定时引擎读不到它们，自然按仅云端返回。
  const items = files.map(file => ({ path: file.key, etag: file.etag }));
  if (!localStore || !items.length) return new Set();
  const states: Record<string, LocalState> = await localStore.states(items);
  if (signal?.aborted) return new Set();
  return new Set(Object.entries(states).filter(([, value]) => value.state === "available" || value.synced
    || (value.state === "pinned" && (value.progress === undefined || value.progress >= 1))).map(([key]) => key));
}

export function localMenuItems(targets: Entry[], states: Record<string, LocalState>) {
  if (!localStore || !targets.length) return [];
  const all = targets.map(target => states[target.key] ?? CLOUD);
  const pinned = all.every(state => state.state === "pinned");
  const hasCopy = all.some(state => state.state !== "cloud") || targets.some(target => target.kind === "folder");
  return [
    pinned ? { id: "local:release" as const, label: "取消始终保留" } : { id: "local:keep" as const, label: "保留在本机" },
    { id: "local:remove" as const, label: "移除本机副本", enabled: hasCopy },
  ];
}

export async function runLocalAction(action: LocalAction, targets: Entry[]) {
  if (!localStore) return;
  try {
    if (action === "local:keep") {
      await localStore.keep(targets.map(target => target.kind === "file" ? { path: target.key, etag: target.file.etag, size: target.file.size } : { path: target.key }));
      toast.success(targets.length === 1 && targets[0].kind === "folder" ? "文件夹会始终保留在本机，新增和变化的文件在后台保存" : "会始终保留在本机，正在后台保存");
    } else if (action === "local:release") {
      await localStore.release(targets.map(target => target.key));
      toast.success("已取消始终保留，本机副本会在空间不足时自动移除");
    } else {
      await localStore.remove(targets.map(queryItem));
      toast.success("已移除本机副本");
    }
  } catch (reason) {
    toast.error(reason instanceof Error ? reason.message : "操作失败");
  }
}

// ---------- 信息面板的「本机」卡片 ----------

export function LocalCard({ entry, state }: { entry: Entry; state: LocalState | undefined }) {
  const busy = useRef(false);
  if (!localStore) return null;
  const current = state ?? CLOUD;
  const folder = entry.kind === "folder";
  const text = current.state === "pinned"
    ? current.progress !== undefined ? (current.error ?? `正在保存到本机 ${Math.round(current.progress * 100)}%`) : folder ? "文件夹里的文件会始终保留在本机，新增和变化的文件在后台保存。" : "断网也能打开，不会被自动移除。"
    : current.synced ? "在同步文件夹里，直接打开本机的原文件，断网也能用。"
    : current.state === "available" ? "已保存在本机，可以直接打开。空间不足时会自动移除最久没用的文件。"
    : folder ? "打开过的文件会保存在本机。" : "只在云端，打开时会从服务器读取。";
  const act = async (action: LocalAction) => { if (busy.current) return; busy.current = true; try { await runLocalAction(action, [entry]); } finally { busy.current = false; } };
  return <div className="dk-ins-row">
    <LocalBadge state={current} />
    <div>
      <strong>{current.state === "pinned" ? "始终保留" : current.state === "available" || current.synced ? "本机可用" : folder ? "没有始终保留" : "仅云端"}</strong>
      <p>{text}</p>
      {current.state === "pinned" && current.progress !== undefined && <Progress value={current.progress * 100} tone={current.error ? "warning" : "success"} label="保存进度" />}
    </div>
    <div className="dk-ins-row-end">
      {current.state === "pinned"
        ? <button type="button" className="dk-button is-sm is-ghost" onClick={() => void act("local:release")}>取消始终保留</button>
        : <button type="button" className="dk-button is-sm is-ghost" onClick={() => void act("local:keep")}>始终保留</button>}
      {(current.state !== "cloud" || folder) && <button type="button" className="dk-icon-button" title="移除本机副本" aria-label="移除本机副本" onClick={() => void act("local:remove")}><Icon name="trash" size={14} /></button>}
    </div>
  </div>;
}

// ---------- 状态栏 ----------

export function useStoreUsage(summary = false) {
  const [revision, setRevision] = useState(0);
  // 规则只随保留设置、清理和空间授权变更重读，进度事件无需跨进程复制全部目录名。
  const needRules = useRef(true);
  useEffect(() => localStore?.onChanged(kind => {
    if (!kind || kind === "rules" || kind === "scope") needRules.current = true;
    setRevision(value => value + 1);
  }), []);
  const [usage, setUsage] = useState<StoreUsage | null>(null);
  useEffect(() => {
    let active = true;
    const brief = summary || !needRules.current;
    void localStore?.usage(brief).then(value => {
      if (!active) return;
      needRules.current = summary || Boolean(value.signedOut);
      setUsage(previous => {
        if (brief && !summary && !value.signedOut && previous?.rules)
          return { ...value, rules: previous.rules };
        if (summary && previous && !previous.rules && value.bytes === previous.bytes && value.capBytes === previous.capBytes
          && value.signedOut === previous.signedOut && value.queued === previous.queued && value.downloading === previous.downloading
          && value.speed === previous.speed && value.privateBytes === previous.privateBytes) return previous;
        return value;
      });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [revision, summary]);
  return { usage, setUsage, revision };
}

/** 状态栏的本机占用：点击向上展开用量摘要，由「管理本机存储」进入完整页面。 */
export function StoreStatus({ usage, onOpen }: { usage: StoreUsage | null; onOpen: () => void }) {
  const trigger = useRef<HTMLButtonElement>(null), [open, setOpen] = useState(false);
  if (!localStore || !usage || usage.signedOut) return null;
  const active = (usage.downloading ?? 0) + (usage.queued ?? 0);
  return <>
    <button ref={trigger} type="button" className="dk-store-status" title="查看本机占用" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {active > 0 ? <span className="spinner dk-spinner-xs" aria-hidden="true" /> : <Icon name="hardDrive" size={12} />}
      <span>{active > 0 ? `正在保存 ${active} 个文件${usage.speed ? ` · ${formatBytes(usage.speed)}/s` : ""}` : `本机 ${formatBytes(usage.bytes ?? 0)}`}</span>
    </button>
    {open && <StorePanel usage={usage} active={active} trigger={trigger} close={() => setOpen(false)} onOpen={() => { setOpen(false); onOpen(); }} />}
  </>;
}

function StorePanel({ usage, active, trigger, close, onOpen }: { usage: StoreUsage; active: number; trigger: RefObject<HTMLButtonElement>; close: () => void; onOpen: () => void }) {
  const cap = usage.capBytes ?? usage.settings.capGiB * 1024 ** 3;
  const pinned = usage.pinnedBytes ?? 0, auto = usage.autoBytes ?? 0;
  const rows: { label: string; note: string; value: string; tone?: string }[] = [
    { label: "始终保留", note: `${(usage.pinnedEntries ?? 0).toLocaleString()} 个文件`, value: formatBytes(pinned), tone: "is-pinned" },
    { label: "本机可用", note: "打开时自动保存，可以释放", value: formatBytes(auto), tone: "is-available" },
    ...(usage.extraBytes ? [{ label: "封面与目录", note: "", value: formatBytes(usage.extraBytes) }] : []),
  ];
  return <StatusPanel title="本机占用" trigger={trigger} close={close} footer={<button type="button" className="link-button" onClick={onOpen}>管理本机存储</button>}>
    <div className="dk-store-total"><strong>{formatBytes(usage.bytes ?? 0)}</strong><span>最多 {formatBytes(cap)}</span></div>
    <div className="dk-storage-bar" role="img" aria-label={`始终保留 ${formatBytes(pinned)}，本机可用 ${formatBytes(auto)}`}>
      <span className="is-pinned" style={{ width: `${Math.min(100, pinned / cap * 100)}%` }} />
      <span className="is-available" style={{ width: `${Math.min(100, auto / cap * 100)}%` }} />
    </div>
    <ul className="dk-net-list is-plain">{rows.map(row => <li key={row.label}><span className="dk-net-name"><span className="dk-store-label">{row.tone && <i className={row.tone} aria-hidden="true" />}{row.label}</span>{row.note && <small>{row.note}</small>}</span><strong>{row.value}</strong></li>)}
      {active > 0 && <li><span className="dk-net-name"><span>正在保存</span><small>{active} 个文件{usage.speed ? ` · ${formatBytes(usage.speed)}/s` : ""}</small></span><strong>{formatBytes(usage.pendingBytes ?? 0)}</strong></li>}
      {usage.freeBytes != null && <li><span>磁盘剩余</span><strong>{formatBytes(usage.freeBytes)}</strong></li>}</ul>
  </StatusPanel>;
}

// 本机条目只有 ETag。切页时仅保留已核对的文件规格，不能用同内容的其他路径替代自定义封面。
type StorageCover = { file: Pick<api.FileItem, "key" | "etag" | "has_thumbnail" | "thumbnails" | "thumbnail_versions"> & Partial<Pick<api.FileItem, "size" | "content_type" | "thumbnail_status">>; until: number };
const knownCovers = new Map<string, StorageCover>();
let coverGeneration = 0;
const coverKey = (path: string, etag: string) => api.thumbnailUrl(path, etag, `${etag}.thumb`) + "\n" + path;
if (typeof window !== "undefined") {
  for (const event of ["tessera:logout", "tgdrive:session-expired"]) window.addEventListener(event, () => {
    coverGeneration++;
    knownCovers.clear();
  });
  window.addEventListener("tessera:files-mutated", () => knownCovers.clear());
  const clearPrivate = () => {
    coverGeneration++;
    for (const [key, item] of knownCovers) if (api.isPrivatePath(item.file.key)) knownCovers.delete(key);
  };
  window.addEventListener("tessera:private-locked", clearPrivate);
  window.addEventListener("tessera:private-access", event => { if (!(event as CustomEvent).detail) clearPrivate(); });
  window.addEventListener(api.FILE_UPDATED_EVENT, event => {
    const file = (event as CustomEvent<api.FileItem>).detail;
    if (file?.etag) knownCovers.delete(coverKey(file.key, file.etag));
  });
}

/** 可见行先取加密索引里的小图。稍后只批量查版本，避免每个文件都等一次网络往返。 */
export function storageCovers() {
  type Row = { path: string; etag: string; update: (info: StorageCover) => void };
  const pending = new Set<Row>();
  let timer: number | undefined;
  let current: AbortController | undefined;
  const flush = async () => {
    timer = undefined;
    const controller = new AbortController();
    current = controller;
    try {
      for (const secret of [false, true]) {
        const rows = [...pending].filter(row => api.isPrivatePath(row.path) === secret);
        for (let start = 0; start < rows.length; start += 200) {
          const batch = rows.slice(start, start + 200).filter(row => pending.has(row));
          if (!batch.length || controller.signal.aborted) continue;
          const generation = coverGeneration;
          const result = await api.thumbnailStatus(batch.map(row => row.path), controller.signal).catch(() => null);
          if (controller.signal.aborted) return;
          if (generation !== coverGeneration) { pending.clear(); return; }
          for (const row of batch) {
            if (!pending.delete(row)) continue;
            const file = result?.files[row.path];
            if (!file || file.etag !== row.etag) continue;
            const { etag, size, content_type, has_thumbnail, thumbnails, thumbnail_versions, thumbnail_status } = file;
            const info = { file: { key: row.path, etag, size, content_type: content_type ?? null, has_thumbnail, thumbnails, thumbnail_versions, thumbnail_status }, until: Date.now() + 60_000 };
            if (has_thumbnail || thumbnails?.includes("thumb")) {
              knownCovers.set(coverKey(row.path, row.etag), info);
              if (knownCovers.size > 8192) knownCovers.delete(knownCovers.keys().next().value!);
            }
            row.update(info);
          }
        }
      }
    } finally {
      if (current === controller) { current = undefined; schedule(); }
    }
  };
  function schedule() {
    if (pending.size && !current && timer === undefined) timer = window.setTimeout(() => void flush(), 80);
  }
  return {
    lookup(path: string, etag: string) {
      const item = knownCovers.get(coverKey(path, etag));
      return item && item.until > Date.now() ? item : undefined;
    },
    watch(row: Row) {
      pending.add(row);
      schedule();
      return () => {
        pending.delete(row);
        if (!pending.size) current?.abort();
      };
    },
    close() {
      window.clearTimeout(timer);
      timer = undefined;
      current?.abort();
      current = undefined;
      pending.clear();
    },
  };
}
const CAP_CHOICES = [5, 10, 20, 50, 100, 200, 500, 1000];

/** 本机存储设置。 */
export function StoreSettings({ usage, setUsage }: { usage: StoreUsage; setUsage: (usage: StoreUsage) => void }) {
  const [moving, setMoving] = useState(false);
  const settings = usage.settings;
  const update = async (patch: Partial<typeof settings>) => {
    try { setUsage(await localStore!.settings(patch)); } catch (reason) { toast.error(reason instanceof Error ? reason.message : "设置失败"); }
  };
  const move = async (reset: boolean) => {
    setMoving(true);
    try {
      const next = reset ? await localStore!.resetLocation() : await localStore!.move();
      if (next) { setUsage(next); toast.success("存储位置已更改"); }
    } catch (reason) { toast.error(reason instanceof Error ? reason.message : "无法更改存储位置"); }
    finally { setMoving(false); }
  };
  const capChoices = [...new Set([...CAP_CHOICES, settings.capGiB])].sort((a, b) => a - b);
  return <>
  <section className="dk-storage-section dk-storage-settings">
    <h2>设置</h2>
    <Switch checked={settings.autoSave} onChange={value => void update({ autoSave: value })} label="预览时自动保存"
      description="打开过的文件保存在本机，再次打开时不用重新下载。关闭后只有「始终保留」的文件才保存到本机。" />
    <Switch checked={settings.privateCopies} onChange={value => void update({ privateCopies: value })} label="私密文件也保存到本机"
      description="私密副本用私密空间的密钥加密，只在私密空间解锁时可读；锁定、锁屏或睡眠后立即无法读取。关闭时仅删除当前账号的私密副本。" />
    <label className="dk-setting">
      <span><strong>最多占用</strong><small>超过时自动移除最久没用的「本机可用」文件；「始终保留」的文件不会被移除。</small></span>
      <select value={settings.capGiB} onChange={event => void update({ capGiB: Number(event.target.value) })}>
        {capChoices.map(value => <option key={value} value={value}>{value >= 1000 ? `${value / 1000} TB` : `${value} GB`}</option>)}
      </select>
    </label>
    <label className="dk-setting">
      <span><strong>下载连接数</strong><small>「始终保留」的文件共用连接数，受服务器读取并发限制。YouTube 和 X 的分片视频下载按每个任务单独使用此上限。</small></span>
      <select value={settings.connections} onChange={event => void update({ connections: Number(event.target.value) })}>
        {Array.from({ length: 16 }, (_, i) => i + 1).map(value => <option key={value} value={value}>{value}</option>)}
      </select>
    </label>
    <PathSetting label="存储位置" path={usage.location ?? ""} onReveal={() => void localStore!.reveal()} busy={moving || usage.moving}
      changeLabel={moving || usage.moving ? "正在搬移…" : "更改"} onChange={() => void move(false)} onReset={settings.location ? () => void move(true) : undefined} />
    <p className="dk-ins-hint">本机副本经过加密，只有登录同一账号的这台电脑能读取；更换服务器不影响已保存的文件。</p>
  </section>
  </>;
}
