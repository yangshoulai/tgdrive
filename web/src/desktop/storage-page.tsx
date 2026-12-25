/** 本机存储页面 */
import { startTransition, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import { baseName, getFileKind, parentPath, type FileKind } from "../files";
import { usePrivateUnlocked } from "../user/private-session";
import { useFileMenu } from "./file-menu";
import { TypeIcon, rowCover } from "./file-icon";
import { batchActions, taskType, TaskTypeFilter } from "./task-batch";
import { usePageSize } from "../pagination";
import { RowAction, TaskFilterBar, TaskTable, TaskPagination, readSort, type SortState, formatWhen, matchQuery, type DeferredTaskRow, type TaskAction, type TaskRow } from "./task-table";
import { LoadingState, ConfirmDialog, EmptyState, Icon, formatBytes, toast } from "../ui";
import type { Entry } from "./files";
import { appSettings, localStore, menuGroups, supportsLocalCover, type StoreEntry, type StoragePageData } from "./native";
import { LocalBadge, runLocalAction, useStoreUsage, storageCovers, StoreSettings } from "./local";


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
  if (!usage) return <LoadingState label="正在读取本机存储…" />;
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
      {entries === null ? <LoadingState label="正在读取本机文件…" /> : <>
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
          empty={loading ? <LoadingState label="正在读取本机文件…" /> : !counts.all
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
