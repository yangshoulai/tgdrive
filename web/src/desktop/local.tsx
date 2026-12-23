/**
 * 本机状态与本机存储页（docs/desktop-client-design.md §4.1、§7.3.5，desktop/DESIGN.md「列表」「信息面板」）。
 * 状态与操作都经外壳的 localStore（主进程的本机文件引擎）；在浏览器里打开桌面界面时 localStore 为空，这里的组件不显示。
 * 用词：「仅云端」「本机可用」「始终保留」，操作叫「保留在本机」「移除本机副本」；不出现「缓存」。
 */
import { startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { baseName, getFileKind, parentPath, type FileKind } from "../files";
import { PathSetting } from "./path-setting";
import { usePrivateUnlocked } from "../user/private-session";
import { useFileMenu } from "./file-menu";
import { TypeIcon, rowCover } from "./file-icon";
import { batchActions, taskType, TaskTypeFilter } from "./task-batch";
import { usePageSize } from "../pagination";
import { RowAction, TaskFilterBar, TaskTable, TaskPagination, readSort, type SortState, formatWhen, matchQuery, type DeferredTaskRow, type TaskAction, type TaskRow } from "./task-table";
import { ConfirmDialog, EmptyState, Icon, Progress, Switch, formatBytes, toast } from "../ui";
import type { Entry } from "./files";
import { appSettings, localStore, menuGroups, supportsLocalCover, type LocalState, type StoreEntry, type StoragePageData, type StoreUsage } from "./native";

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
        if (old && old.state === value?.state && old.progress === value.progress && old.error === value.error) next[item.path] = old;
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
  return file => states[file.key] && states[file.key].state !== "cloud" ? <LocalBadge state={states[file.key]} overlay /> : null;
}

/** 列表最后一列、网格封面右下角的状态图标。仅云端的文件夹不显示。 */
export function LocalBadge({ state, folder = false, overlay = false }: { state: LocalState | undefined; folder?: boolean; overlay?: boolean }) {
  if (!localStore || !state) return null;
  if (state.state === "cloud" && folder) return null;
  const { label, glyph } = describe(state);
  return <span className={`dk-local is-${state.state}${state.error ? " has-error" : ""}${overlay ? " is-overlay" : ""}`} title={label} aria-label={label} role="img">{glyph}</span>;
}

function describe(state: LocalState) {
  if (state.state === "pinned" && state.progress !== undefined) {
    const percent = Math.round(state.progress * 100);
    return { label: state.error ? `始终保留：${state.error}` : `始终保留：正在保存 ${percent}%`, glyph: <Ring value={state.progress} /> };
  }
  if (state.state === "pinned") return { label: "始终保留", glyph: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M4.8 8.2 7 10.3l4.2-4.6" fill="none" stroke="var(--surface, #fff)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg> };
  if (state.state === "available") return { label: "本机可用", glyph: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M5.2 8.2 7.1 10l3.7-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg> };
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
  return new Set(Object.entries(states).filter(([, value]) => value.state === "available"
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
    : current.state === "available" ? "已保存在本机，可以直接打开。空间不足时会自动移除最久没用的文件。"
    : folder ? "打开过的文件会保存在本机。" : "只在云端，打开时会从服务器读取。";
  const act = async (action: LocalAction) => { if (busy.current) return; busy.current = true; try { await runLocalAction(action, [entry]); } finally { busy.current = false; } };
  return <div className="dk-ins-row">
    <LocalBadge state={current} />
    <div>
      <strong>{current.state === "pinned" ? "始终保留" : current.state === "available" ? "本机可用" : folder ? "没有始终保留" : "仅云端"}</strong>
      <p>{text}</p>
      {current.state === "pinned" && current.progress !== undefined && <Progress value={current.progress * 100} tone={current.error ? "warning" : "success"} label="保存进度" />}
    </div>
    <div className="dk-ins-row-end">
      {current.state === "pinned"
        ? <button type="button" className="dk-button is-sm" onClick={() => void act("local:release")}>取消始终保留</button>
        : <button type="button" className="dk-button is-sm" onClick={() => void act("local:keep")}>始终保留</button>}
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

export function StoreStatus({ usage, onOpen }: { usage: StoreUsage | null; onOpen: () => void }) {
  if (!localStore || !usage || usage.signedOut) return null;
  const active = (usage.downloading ?? 0) + (usage.queued ?? 0);
  return <button type="button" onClick={onOpen} title="本机存储">
    {active > 0 ? <span className="spinner dk-spinner-xs" aria-hidden="true" /> : <Icon name="hardDrive" size={12} />}
    {active > 0 ? `正在保存 ${active} 个文件${usage.speed ? ` · ${formatBytes(usage.speed)}/s` : ""}` : `本机 ${formatBytes(usage.bytes ?? 0)}`}
  </button>;
}

// ---------- 本机存储页 ----------

type Filter = "all" | "pinned" | "available" | "saving";
/** 与本机文件引擎 entries() 的防护上限一致（表格只渲染可见行，正常不会达到）。 */
const ENTRY_LIMIT = 100_000;

function StorageStat({ label, note, bytes, count, tone }: { label: string; note: string; bytes: number | null; count: number | null; tone?: string }) {
  return <div className="dk-storage-stat">
    <span className="dk-storage-stat-label">{tone && <i className={tone} />}{label}</span>
    <strong>{bytes == null ? "—" : formatBytes(bytes)}</strong>
    <small>{count == null ? note : `${count} 个文件 · ${note}`}</small>
  </div>;
}

/** 这些类型的文件可能有封面：本机列表里按文件版本取小图（封面已保存在本机时离线也能显示），没有封面时退回类型图标。 */
const COVERED = new Set<FileKind>(["image", "video", "audio", "pdf", "document", "presentation"]);

const storageKey = (entry: StoreEntry) => `${entry.etag}\n${entry.path}`;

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

function StorageIcon({ entry, kind, covers }: { entry: StoreEntry; kind: FileKind; covers: ReturnType<typeof storageCovers> }) {
  const { path, etag } = entry;
  const [info, setInfo] = useState(() => covers.lookup(path, etag));
  const available = COVERED.has(kind);
  useEffect(() => {
    if (!supportsLocalCover || !available || covers.lookup(path, etag)) return;
    return covers.watch({ path, etag, update: setInfo });
  }, [covers, path, etag, available]);
  const local = api.thumbnailUrl(path, etag, `${etag}.thumb`) + (supportsLocalCover ? "&local_cover=1" : "");
  return <TypeIcon kind={kind} reuse={supportsLocalCover} cover={info ? rowCover(info.file) : available ? local : undefined} />;
}

function storageRow(entry: StoreEntry, onOpenLocation: (prefix: string) => void, covers: ReturnType<typeof storageCovers>): TaskRow {
  const name = baseName(entry.path), folder = parentPath(entry.path);
  const kind = getFileKind(null, name);
  const target = [{ kind: "file", key: entry.path, file: { key: entry.path, etag: entry.etag, size: entry.size } } as Entry];
  const saving = entry.progress < 1;
  const show = () => onOpenLocation(folder);
  const toggle = () => void runLocalAction(entry.state === "pinned" ? "local:release" : "local:keep", target);
  const remove = () => void runLocalAction("local:remove", target);
  return {
    key: storageKey(entry), icon: <StorageIcon entry={entry} kind={kind} covers={covers} />, name, title: `${api.privatePathLabel(folder)} / ${name}`,
    // 保存进度只由行尾的圆形标记显示（状态列只写百分比），不再另画进度条。
    badge: <LocalBadge state={{ state: entry.state, ...(saving ? { progress: entry.progress } : {}), ...(entry.error ? { error: entry.error } : {}) }} />,
    status: entry.error ?? (saving ? `正在保存 ${Math.floor(entry.progress * 100)}%` : api.privatePathLabel(folder)),
    tone: entry.error ? "error" : saving ? undefined : "muted",
    size: formatBytes(entry.size), time: formatWhen(entry.usedAt / 1000), onOpen: show,
    actions: <>
      <RowAction icon="folder" label="打开所在文件夹" onClick={show} />
      <RowAction icon={entry.state === "pinned" ? "pin" : "hardDrive"} label={entry.state === "pinned" ? "取消始终保留" : "始终保留"} onClick={toggle} />
      <RowAction icon="x" label="移除本机副本" onClick={remove} />
    </>,
    menu: () => menuGroups<TaskAction>(
      [{ id: "show", label: "打开所在文件夹", run: show }],
      [{ id: "toggle", label: entry.state === "pinned" ? "取消始终保留" : "始终保留", run: toggle },
        { id: "remove", label: "移除本机副本", run: remove }],
    ),
  };
}
const CAP_CHOICES = [5, 10, 20, 50, 100, 200, 500, 1000];

export function StoragePage({ state, onOpenLocation, onStats }: { state: ReturnType<typeof useStoreUsage>; onOpenLocation: (prefix: string) => void; /** 状态栏左侧的摘要。 */ onStats?: (text: string) => void }) {
  const { usage, setUsage } = state;
  const unlocked = usePrivateUnlocked();
  const [syncing, setSyncing] = useState(false);
  const syncNow = async () => {
    if (!localStore?.syncRules || syncing) return;
    setSyncing(true);
    try {
      const failures = await localStore.syncRules();
      if (failures) toast.error("部分保留规则未能同步，请检查连接后重试");
      else toast.success("已检查保留规则，新增文件将排队保存");
    }
    catch (reason) { toast.error(api.errorMessage(reason, "暂时无法同步，请检查连接")); }
    finally { setSyncing(false); }
  };
  const [loaded, setEntries] = useState<StoreEntry[] | null>(null);
  const covers = useMemo(storageCovers, [unlocked]);
  useEffect(() => () => covers.close(), [covers]);
  const legacy = useMemo(() => unlocked || !loaded ? loaded : loaded.filter(entry => !api.isPrivatePath(entry.path)), [loaded, unlocked]);
  const [filter, setFilter] = useState<Filter>("all");
  const [type, setType] = useState("");
  const [query, setQuery] = useState("");
  const [clearing, setClearing] = useState<"auto" | "all" | null>(null);

  const paged = Boolean(localStore?.page);
  const [sort, setSort] = useState<SortState>(() => readSort("storage"));
  const { pageSize, changePageSize, sizes } = usePageSize("tessera:task-page:storage");
  const scope = JSON.stringify([filter, type, query, unlocked, sort, pageSize]);
  const [position, setPosition] = useState({ scope, page: 1 });
  const page = position.scope === scope ? position.page : 1;
  const goto = (value: number) => setPosition({ scope, page: value });
  const [result, setResult] = useState<{ key: string; value: StoragePageData; unlocked: boolean }>();
  const request = useMemo(() => ({ page, size: pageSize, filter, type, query, sort, includePrivate: unlocked }),
    [page, pageSize, filter, type, query, sort, unlocked]);
  const key = JSON.stringify(request);
  const data = result?.unlocked === unlocked ? result.value : undefined;
  const entries = paged ? data?.items ?? null : legacy;
  const loading = paged && result?.key !== key;
  const order = (value: SortState) => {
    setSort(value);
    try { localStorage.setItem("tessera:task-sort:storage", JSON.stringify(value)); } catch { /* 只在本次有效 */ }
  };
  useEffect(() => {
    if (position.scope !== scope) goto(1);
    else if (!loading && data && page !== data.page) goto(data.page);
  }, [scope, loading, data, page]);

  useEffect(() => {
    if (!localStore) return;
    let active = true, busy = false, pending = false, timer: number | undefined;
    const schedule = () => {
      if (!active || document.hidden || timer !== undefined) return;
      if (busy) { pending = true; return; }
      timer = window.setTimeout(read, 1200);
    };
    const read = async () => {
      timer = undefined;
      if (!active || document.hidden) return;
      busy = true;
      try {
        if (localStore!.page) {
          const value = await localStore!.page(request);
          if (active) startTransition(() => setResult({ key, value, unlocked }));
        } else {
          const value = await localStore!.entries();
          if (active) startTransition(() => setEntries(value));
        }
      } catch {
        if (active) {
          setEntries(old => old ?? []);
          if (paged) {
            toast.error("读取本机文件失败，请稍后重试");
            setResult(old => old?.key === key ? old : { key, unlocked, value: { page: 1, items: [], total: 0,
              counts: { pinned: 0, available: 0, secret: 0, saving: 0, plainBytes: 0, all: 0 } } });
          }
        }
      }
      finally {
        busy = false;
        if (pending) { pending = false; schedule(); }
      }
    };
    const stop = localStore.onChanged(schedule);
    document.addEventListener("visibilitychange", schedule);
    if (paged && request.query) timer = window.setTimeout(read, 160);
    else void read();
    return () => { active = false; stop(); window.clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [paged ? request : unlocked]);
  const saving = data?.counts.saving ?? (entries ?? []).filter(entry => entry.state === "pinned" && entry.progress < 1).length;
  const counts = useMemo(() => data?.counts ?? ({
    pinned: (entries ?? []).filter(entry => entry.state === "pinned" && entry.progress >= 1).length,
    available: (entries ?? []).filter(entry => entry.state === "available").length,
    secret: (entries ?? []).filter(entry => api.isPrivatePath(entry.path)).length,
    all: entries?.length ?? 0,
    // 私密空间锁定时没有私密部分的大小，普通文件的大小直接按本机列表合计。
    plainBytes: (entries ?? []).reduce((sum, entry) => api.isPrivatePath(entry.path) ? sum : sum + entry.bytes, 0),
  }), [entries, data]);
  useEffect(() => { if (entries && !loading && !saving && filter === "saving") setFilter("all"); }, [entries, saving, loading, filter]);
  useEffect(() => { if (entries && usage && !usage.signedOut) onStats?.(`${counts.all} 个文件 · 占用 ${formatBytes(usage.bytes ?? 0)}`); }, [entries, usage, counts.all, onStats]);
  const cleanButton = useRef<HTMLButtonElement>(null);
  const cleanup = useFileMenu(cleanButton, "cleanup");
  const shown = useMemo(() => paged ? (loading ? [] : entries ?? []) : (entries ?? [])
    .filter(entry => filter === "all" || (filter === "saving" ? entry.state === "pinned" && entry.progress < 1 : entry.state === filter && entry.progress >= 1))
    .filter(entry => (!type || taskType(entry.path) === type) && matchQuery(query, entry.path)), [entries, filter, query, type, paged, loading]);
  const rows = useMemo<DeferredTaskRow[]>(() => shown.map(entry => ({
    key: storageKey(entry), name: baseName(entry.path),
    sort: { status: entry.progress < 1 ? "" : `/${parentPath(entry.path)}`, size: entry.size, time: entry.usedAt },
    render: () => storageRow(entry, onOpenLocation, covers),
  })), [shown, onOpenLocation, covers]);
  const batch = useMemo(() => {
    const rules = usage?.rules;
    const direct = new Set(rules?.filter(rule => rule.kind === "file").map(rule => rule.path));
    return batchActions(shown, storageKey, [
      { label: "始终保留", icon: "pin", accepts: entry => entry.state !== "pinned", limit: 500,
        apply: files => localStore!.keep(files.map(({ path, etag, size }) => ({ path, etag, size }))) },
      { label: "取消始终保留", icon: "hardDrive", accepts: entry => entry.state === "pinned" && (!rules || direct.has(entry.path)), limit: 500,
        apply: files => localStore!.release(files.map(entry => entry.path)) },
      { label: "移除本机副本", icon: "trash", accepts: () => true, limit: 500,
        confirm: "只移除这台电脑上的副本并取消所选文件的保留设置，云端文件不受影响。上级文件夹的保留规则仍然有效。",
        apply: files => localStore!.remove(files.map(({ path, etag }) => ({ path, etag }))) },
    ]);
  }, [shown, usage?.rules]);

  if (!localStore) return <EmptyState icon="hardDrive" title="本机存储需要在 Tessera 桌面版中使用" description="在浏览器中打开时不保存文件到本机。" />;
  if (!usage) return <div className="dk-storage"><span className="spinner" /></div>;
  if (usage.signedOut) return <EmptyState icon="hardDrive" title="登录后可以使用本机存储" description="退出登录后，保存在本机的文件无法读取；同一账号再次登录后恢复。" />;

  const cap = usage.capBytes ?? usage.settings.capGiB * 1024 ** 3;
  const pinned = usage.pinnedBytes ?? 0, auto = usage.autoBytes ?? 0;

  const clean = () => cleanup.show([
    { id: "auto", label: "移除本机可用的文件", enabled: auto > 0 },
    { separator: true },
    { id: "all", label: "全部移除", enabled: Boolean(usage.bytes || usage.rules?.length) },
  ], choice => { if (choice === "auto" || choice === "all") setClearing(choice); }, { trigger: cleanButton.current ?? undefined });

  return <div className="dk-storage">
    <section className="dk-storage-usage" aria-label="占用">
      <div className="dk-storage-head">
        <strong>{formatBytes(usage.bytes ?? 0)}</strong><span>／ 最多 {formatBytes(cap)}{usage.freeBytes != null ? ` · 磁盘剩余 ${formatBytes(usage.freeBytes)}` : ""}</span>
        <div className="dk-storage-actions">
          {cleanup.popup}
          {localStore?.syncRules && Boolean(usage.rules?.length) && <button type="button" className="dk-button is-ghost" disabled={syncing} onClick={syncNow}>
            <Icon name="refresh" size={14} />{syncing ? "正在同步…" : "立即同步"}</button>}
          <button ref={cleanButton} type="button" className="dk-button is-ghost" aria-haspopup="menu" onClick={clean}><Icon name="trash" size={14} />清理</button>
          {appSettings && <button type="button" className="dk-button is-ghost" onClick={() => void appSettings?.open("storage")}><Icon name="settings" size={15} />设置</button>}
        </div>
      </div>
      <div className="dk-storage-bar" role="img" aria-label={`始终保留 ${formatBytes(pinned)}，本机可用 ${formatBytes(auto)}`}>
        <span className="is-pinned" style={{ width: `${Math.min(100, pinned / cap * 100)}%` }} />
        <span className="is-available" style={{ width: `${Math.min(100, auto / cap * 100)}%` }} />
        {(usage.privateBytes ?? 0) > 0 && <span className="is-private" style={{ width: `${Math.min(100, (usage.privateBytes ?? 0) / cap * 100)}%` }} />}
      </div>
      {/* 两种分法各两格：保存方式（手动「始终保留」／自动「本机可用」）与空间（普通／私密）。私密空间锁定时不显示私密部分的大小。 */}
      <div className="dk-storage-stats">
        <StorageStat tone="is-pinned" label="始终保留" note="手动保存" bytes={pinned} count={usage.pinnedEntries ?? 0} />
        <StorageStat tone="is-available" label="本机可用" note="打开时自动保存" bytes={auto} count={usage.autoEntries ?? 0} />
        <StorageStat label="普通文件" note="全部文件" bytes={usage.privateBytes == null ? counts.plainBytes : Math.max(0, pinned + auto - usage.privateBytes)} count={counts.all - counts.secret} />
        <StorageStat tone="is-private" label="私密文件" note={usage.privateBytes == null ? "私密空间锁定时不显示" : usage.settings.privateCopies ? "解锁时才能读取" : "未开启保存私密文件"}
          bytes={usage.privateBytes ?? null} count={usage.privateBytes == null ? null : counts.secret} />
      </div>
      {((usage.extraBytes ?? 0) > 0 || (usage.pendingBytes ?? 0) > 0) && <p className="dk-storage-extra">
        {(usage.extraBytes ?? 0) > 0 && <span>封面与目录 {formatBytes(usage.extraBytes ?? 0)}</span>}
        {(usage.pendingBytes ?? 0) > 0 && <span>还要保存 {formatBytes(usage.pendingBytes ?? 0)}{usage.speed ? `，${formatBytes(usage.speed)}/s` : ""}</span>}
      </p>}
    </section>

    <section className="dk-storage-section" aria-label="本机文件">
      {entries === null ? <div className="dk-transfer-loading" role="status"><span className="spinner" aria-hidden="true" />正在读取本机文件</div> : <>
        {(counts.all > 0 || query || type) && <TaskFilterBar label="本机文件状态" value={filter} onChange={setFilter} query={query} onQuery={setQuery} placeholder="搜索本机文件"
          types={<TaskTypeFilter value={type} onChange={setType} />} options={[
          { value: "all", label: "全部", count: counts.all },
          { value: "pinned", label: "始终保留", count: counts.pinned },
          { value: "available", label: "本机可用", count: counts.available },
          ...(saving > 0 || filter === "saving" ? [{ value: "saving" as const, label: "正在保存", count: saving }] : []),
        ]} />}
        <TaskTable label="本机文件" batch={batch} scope={paged ? key : JSON.stringify([filter, type, query, unlocked])}
          sorting={paged ? { value: sort, onChange: order, columns: ["name", "status", "size", "time"] } : undefined}
          sortKey="storage" rows={rows} columns={{ status: "位置", size: "大小", time: "最近使用" }}
          empty={loading ? <span role="status">正在读取本机文件</span> : !counts.all
          ? <EmptyState icon="hardDrive" title="暂无本机文件副本" description={`${usage?.extraBytes ? "封面与目录另占 " + formatBytes(usage.extraBytes) + "。" : ""}右键选择「保留在本机」即可离线使用。`}
            action={<button type="button" className="dk-button" onClick={() => onOpenLocation("")}>去全部文件</button>} />
          : <p className="dk-task-none">没有符合条件的文件。</p>} />
        {data && data.total > sizes[0] && <TaskPagination number={data.page} hasPrevious={data.page > 1}
          hasNext={data.page * pageSize < data.total} previous={() => goto(data.page - 1)} next={() => goto(data.page + 1)}
          goto={goto} loading={loading} total={data.total} pageSize={pageSize} changePageSize={changePageSize} sizes={sizes} />}
        {counts.all >= ENTRY_LIMIT && <p className="dk-ins-hint">只列出最近使用的 {ENTRY_LIMIT.toLocaleString("zh-CN")} 个文件；占用统计包含全部文件。</p>}
      </>}
    </section>

    {!appSettings && <StoreSettings usage={usage} setUsage={setUsage} />}

    {clearing && <ConfirmDialog title={clearing === "auto" ? "移除本机可用的文件？" : "移除全部本机副本？"}
      description={clearing === "auto" ? "「始终保留」的文件不受影响。之后打开这些文件时会重新从服务器读取。" : "所有本机副本都会被删除，「始终保留」的设置也会一并取消。云端的文件不受影响。"}
      confirmLabel="移除" onClose={() => setClearing(null)}
      onConfirm={async () => { const kind = clearing; setClearing(null); try { await localStore!.clear(kind); toast.success("已移除"); } catch (reason) { toast.error(reason instanceof Error ? reason.message : "移除失败"); } }} />}
  </div>;
}

/** 本机存储设置（设置窗口和旧版外壳下的本机存储页共用）。 */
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
