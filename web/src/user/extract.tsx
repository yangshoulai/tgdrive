import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import * as api from "../api";
import { archiveChildren, archiveFiles, expandSelection, folderCounts, folderState, selectionIndices } from "../archive-selection";
import { FileGlyph, getFileKind, parentPath } from "../files";
import { LoadingState, Button, Checkbox, Field, Icon, KeyValue, Modal, Notice, PasswordField, Progress, Segmented, Switch, formatBytes } from "../ui";
import { archiveJobActive, archiveLabel, openArchiveTasks, useArchiveJobTracking } from "./archive-job-tracking";
import { FolderPicker } from "./folders";
import { archiveBase } from "./archive-name";
import { rootLabel } from "./root-label";

const usesDecoder = (format?: string) => format === "7z" || format === "rar";

type Place = "folder" | "here" | "other";
const CONFLICTS: { value: api.ArchiveConflict; label: string }[] = [
  { value: "rename", label: "保留两者" }, { value: "skip", label: "跳过" }, { value: "overwrite", label: "覆盖" },
];
const CONFLICT_HINTS: Record<api.ArchiveConflict, string> = {
  rename: "同名文件自动改名为「名称 (1)」，已有文件不变。",
  skip: "已有同名文件时不解出这个文件。",
  overwrite: "用压缩包里的文件替换已有同名文件，原文件会被覆盖。",
};

/** 一次最多显示的行数：展开很大的文件夹时其余行用「再显示」继续，避免一次挂载几万行。 */
const TREE_PAGE = 500;

const CLASH_RESULT: Record<api.ArchiveConflict, string> = { rename: "，解出的文件会自动改名", skip: "，这些文件不会解出", overwrite: "，已有文件会被替换" };

/** 选择要解压的文件：按目录展开的树（文件夹的复选框选中其中全部文件，部分选中显示半选），可搜索文件名。 */
function ArchiveTree({ entries, selected, onChange, disabled }: { entries: api.ArchiveEntry[]; selected: Set<string>; onChange: (next: Set<string>) => void; disabled?: boolean }) {
  const files = useMemo(() => archiveFiles(entries), [entries]);
  const [open, setOpen] = useState<Set<string>>(() => {
    // 只有一个顶层文件夹时直接展开它，免得多点一下。
    const top = archiveChildren(entries, "");
    return new Set(top.length === 1 && top[0].dir ? [top[0].path] : []);
  });
  const [query, setQuery] = useState(""), [limit, setLimit] = useState(TREE_PAGE);
  const counts = useMemo(() => folderCounts(entries, selected), [entries, selected]);
  const terms = query.trim().toLowerCase();
  const rows = useMemo(() => {
    if (terms) return files.filter(entry => entry.name.toLowerCase().includes(terms)).map(entry => ({ item: { name: entry.name, path: entry.name, dir: false, size: entry.size, entry, files: 1 }, depth: 0 }));
    const result: { item: ReturnType<typeof archiveChildren>[number]; depth: number }[] = [];
    const walk = (folder: string, depth: number) => {
      for (const item of archiveChildren(entries, folder)) {
        result.push({ item, depth });
        if (item.dir && open.has(item.path)) walk(item.path, depth + 1);
      }
    };
    walk("", 0);
    return result;
  }, [entries, files, open, terms]);
  const set = (names: Iterable<string>, on: boolean) => {
    const next = new Set(selected);
    for (const name of names) { if (on) next.add(name); else next.delete(name); }
    onChange(next);
  };
  const shown = terms ? rows.map(row => row.item.path) : null;
  const allChosen = shown ? shown.length > 0 && shown.every(name => selected.has(name)) : selected.size === files.length;
  const someChosen = shown ? shown.some(name => selected.has(name)) : selected.size > 0;
  const bytes = useMemo(() => files.reduce((sum, entry) => selected.has(entry.name) ? sum + entry.size : sum, 0), [files, selected]);
  return <div className="extract-select">
    <div className="extract-select-head">
      <Checkbox label={terms ? "选择全部搜索结果" : "全选"} checked={allChosen} indeterminate={someChosen && !allChosen}
        onChange={on => set(shown ?? files.map(entry => entry.name), on)} />
      <span className="extract-select-count">已选 <strong>{selected.size.toLocaleString()}</strong> / {files.length.toLocaleString()} 个文件 · {formatBytes(bytes)}</span>
      <label className="extract-select-search"><Icon name="search" size={14} />
        <input type="search" placeholder="搜索文件名" aria-label="搜索压缩包里的文件" value={query} spellCheck={false} disabled={disabled}
          onChange={event => { setQuery(event.target.value); setLimit(TREE_PAGE); }} /></label>
    </div>
    <div className="extract-tree" role="tree" aria-label="压缩包里的文件" aria-multiselectable="true">
      {rows.slice(0, limit).map(({ item, depth }) => {
        const state = item.dir ? folderState(counts, item.path) : selected.has(item.path) ? "all" : "none";
        const expanded = item.dir && open.has(item.path);
        const blocked = item.entry && (item.entry.encrypted ? "已加密" : !item.entry.supported ? "不支持的压缩方式" : null);
        return <div key={item.path} role="treeitem" aria-level={depth + 1} aria-expanded={item.dir ? expanded : undefined} aria-selected={state === "all"}
          className={`extract-tree-row${item.dir ? " is-folder" : ""}`} style={{ "--tree-depth": depth } as CSSProperties}>
          {item.dir ? <button type="button" className="extract-tree-toggle" aria-label={expanded ? `收起 ${item.name}` : `展开 ${item.name}`}
            onClick={() => setOpen(current => { const next = new Set(current); if (next.has(item.path)) next.delete(item.path); else next.add(item.path); return next; })}>
            <Icon name={expanded ? "chevronDown" : "chevronRight"} size={14} /></button> : <span className="extract-tree-toggle" aria-hidden="true" />}
          <Checkbox label={`选择 ${item.name}`} checked={state === "all"} indeterminate={state === "some"}
            onChange={on => set(item.dir ? expandSelection(entries, [item.path]) : [item.path], on)} />
          <FileGlyph kind={item.dir ? "folder" : getFileKind(null, item.name)} size={18} />
          <span className="extract-tree-name" title={item.path}>{terms ? item.path : item.name}</span>
          {blocked && <span className="extract-tree-tag">{blocked}</span>}
          <span className="extract-tree-meta">{item.dir ? `${item.files.toLocaleString()} 个文件 · ` : ""}{formatBytes(item.size)}</span>
        </div>;
      })}
      {rows.length > limit && <button type="button" className="extract-tree-more" onClick={() => setLimit(value => value + TREE_PAGE)}>再显示 {Math.min(TREE_PAGE, rows.length - limit).toLocaleString()} 项（共 {rows.length.toLocaleString()} 项）</button>}
      {!rows.length && <p className="extract-tree-empty">{terms ? `没有名称包含「${query.trim()}」的文件` : "压缩包是空的"}</p>}
    </div>
  </div>;
}

/** 在线解压：预览压缩包、输入密码、选择位置与同名处理，开始后显示进度；关闭后任务在服务器上继续。
 *  ZIP 可以在文件树里勾选只解压一部分；picks 是从预览带过来的勾选（文件名），不传表示全部。 */
export function ExtractDialog({ file, picks, volumes, restart, onClose, onOpenFolder }: {
  file: Pick<api.FileItem, "key">;
  picks?: string[];
  volumes?: string[];
  restart?: { destination: string; partial: boolean };
  onClose: () => void;
  onOpenFolder?: (folder: string) => void;
}) {
  const parent = parentPath(file.key);
  const name = archiveLabel(file.key);
  const defaultFolder = `${parent}${archiveBase(file.key)}/`;
  const [place, setPlace] = useState<Place>(!restart || restart.destination === defaultFolder ? "folder" : restart.destination === parent ? "here" : "other");
  const [other, setOther] = useState(restart?.destination ?? parent);
  const [otherReady, setOtherReady] = useState(place !== "other");
  const destination = place === "here" ? parent : place === "folder" ? defaultFolder : other;
  const [info, setInfo] = useState<api.ArchiveInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [conflict, setConflict] = useState<api.ArchiveConflict>(restart ? "skip" : "rename");
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  const privateJob = api.isPrivatePath(file.key);
  const privateClass = restart && privateJob ? "private-dialog archive-task-private-dialog" : undefined;
  const tracker = useArchiveJobTracking(privateJob);
  const { job } = tracker;
  const chosen = useRef(Boolean(restart));
  const selectionRequired = Boolean(restart?.partial);
  // ZIP 的完整目录与勾选的文件，其他格式整包解压。
  const [listing, setListing] = useState<api.ArchiveEntry[] | null>(null);
  const [listingError, setListingError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!info?.listable || listing) return;
    let alive = true;
    void api.browseArchive(file.key).then(value => {
      if (!alive) return;
      if (!value.listable) { setListingError("压缩包已变化，请返回文件列表重新选择。"); return; }
      setListingError("");
      setListing(value.entries);
      setSelected(selectionRequired ? new Set() : picks?.length ? expandSelection(value.entries, picks) : new Set(archiveFiles(value.entries).map(entry => entry.name)));
    }, reason => { if (alive) setListingError(api.errorMessage(reason, "无法读取压缩包里的文件列表")); });
    return () => { alive = false; };
  }, [info?.listable, file.key, selectionRequired]);  // eslint-disable-line react-hooks/exhaustive-deps
  const totalFiles = listing ? archiveFiles(listing).length : 0;
  const partial = Boolean(listing && (selectionRequired || selected.size < totalFiles));
  const selectedBytes = useMemo(() => listing ? listing.reduce((sum, entry) => !entry.dir && selected.has(entry.name) ? sum + entry.size : sum, 0) : 0, [listing, selected]);
  // 分卷预检只校验源文件，无需因保存位置改变而重新读取。
  const inspectDestination = volumes ? undefined : destination;
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      api.inspectArchive(file.key, { destination: inspectDestination, volumes }).then(value => {
        if (cancelled) return;
        setInfo(value); setError("");
        // 压缩包里已经只有一个顶层文件夹，或是单个 .gz：默认解压到当前文件夹，不再多套一层。
        if (!chosen.current) { chosen.current = true; if (value.single_root || value.single_name) setPlace("here"); }
      }, reason => { if (!cancelled) { if (restart) setInfo(null); setError(api.errorMessage(reason, "无法读取压缩包")); } })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, info ? 300 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.key, inspectDestination, volumes]);
  const close = () => {
    tracker.runInBackground(onOpenFolder);
    onClose();
  };
  const viewTasks = () => { onClose(); openArchiveTasks(); };

  // 重新解压部分文件且允许跳过或覆盖时，已有产物占用的空间由服务端按选中项精确计算。
  const need = info?.total_bytes == null ? null : partial ? selectedBytes
    : Math.max(0, info.total_bytes - (conflict === "skip" || conflict === "overwrite" ? info.conflict_bytes ?? 0 : 0));
  const short = !(restart && partial && conflict !== "rename") && need !== null && info?.room != null && need > info.room;
  // 保存位置已有同名文件的条目；只解压一部分时只算所选的。
  const clashes = useMemo(() => (info?.conflict_names ?? []).filter(item => !listing || selected.has(item)), [info?.conflict_names, listing, selected]);
  const clashCount = partial ? clashes.length : info?.conflicts ?? 0;
  const selectionPending = selectionRequired && (!info?.listable || !listing || !selected.size);
  const optionalPassword = usesDecoder(info?.format);
  const needsPassword = listing ? listing.some(entry => entry.encrypted && !entry.dir && selected.has(entry.name)) : Boolean(info?.encrypted);
  const showPassword = optionalPassword || needsPassword;
  async function start() {
    const scope = tracker.requestScope();
    if (!scope || busy || loading || !info || short || selectionPending || place === "other" && !otherReady) return;
    if (listing && !selected.size) { setError("请至少选择一个文件"); return; }
    // 部分任务重新发起始终传明确的文件编号，避免目录加载失败或全选分支悄悄改为整包解压。
    const entries = listing ? selectionRequired ? archiveFiles(listing).filter(entry => selected.has(entry.name)).map(entry => entry.index)
      : selectionIndices(listing, selected) ?? undefined : undefined;
    if (selectionRequired && !entries?.length) return;
    if (needsPassword && !password) { setPasswordError("请输入压缩包密码"); return; }
    setBusy(true); setError(""); setPasswordError("");
    try {
      const started = await api.extractArchive(file.key, { destination, password: showPassword && password ? password : undefined, conflict,
        keep_archive: Boolean(volumes) || keep || partial, entries, volumes }, scope.signal);
      if (!scope.valid()) return;
      tracker.update(started);
      setPassword("");
    } catch (reason) {
      if (!scope.valid()) return;
      const message = api.errorMessage(reason, "无法开始解压");
      if (showPassword && /密码/.test(message)) setPasswordError(message); else setError(message);
    } finally { if (scope.valid()) setBusy(false); }
  }

  if (tracker.missing) return <Modal title="任务记录已失效" icon="archive" onClose={onClose} className={privateClass}
    footer={<><Button onClick={onClose}>关闭</Button><Button variant="primary" onClick={viewTasks}>查看任务</Button></>}>
    <p className="muted">可到任务中心查看仍保留的记录。</p>
  </Modal>;

  if (job) {
    const active = archiveJobActive(job);
    const interrupted = job.status === "interrupted";
    const retryPassword = job.status === "failed" && job.password_error;
    const inputPercent = job.archive_size ? job.read_bytes / job.archive_size * 100 : 0;
    const percent = !job.staging && job.total_bytes ? job.done_bytes / job.total_bytes * 100 : inputPercent;
    const progressMessage = tracker.cancelling ? "正在取消…" : job.status === "queued" ? "排队中…" : job.staging
      ? `正在准备压缩包… ${formatBytes(job.read_bytes)} / ${formatBytes(job.archive_size)}`
      : job.current ? `正在解压并写回 ${job.current}` : "正在读取压缩包…";
    const title = job.status === "completed" ? job.failed ? "解压完成，部分文件失败" : "解压完成" : job.status === "failed" ? "解压失败" : job.status === "cancelled" ? "已取消解压" : interrupted ? "解压已中断" : "正在解压";
    return <Modal title={title} icon="archive" description={name} onClose={close} dismissible={!active} className={privateClass}
      footer={active ? <><Button loading={tracker.cancelling} onClick={() => void tracker.cancel()}>取消解压</Button><Button variant="primary" onClick={close}>后台运行</Button></>
        : <>{onOpenFolder && (job.status === "completed" || interrupted || job.done_files > 0) && <Button onClick={() => { if (tracker.requestScope()) { onClose(); onOpenFolder(job.destination); } }}>{interrupted ? "检查保存位置" : "打开文件夹"}</Button>}
          <Button variant={retryPassword ? "secondary" : "primary"} onClick={interrupted ? viewTasks : onClose}>{interrupted ? "查看任务" : "完成"}</Button>
          {retryPassword && <Button variant="primary" onClick={() => { setPasswordError(job.error); tracker.update(null); }}>重新输入密码</Button>}</>}>
      <div className="extract-progress">
        {active && (usesDecoder(job.format) && !job.staging ? <div className="task-unknown is-running" role="progressbar" aria-label="解压进度" /> : <Progress value={percent} label="解压进度" />)}
        {active && <p className="muted extract-current" title={progressMessage}>{progressMessage}</p>}
        {interrupted ? <Notice tone="warning">这里显示最后记录的进度，保存位置可能已有解出的文件。</Notice> : job.error && <Notice tone="danger">{job.error}</Notice>}
        <KeyValue items={[
          [interrupted ? "最后记录已解出" : "已解出", `${job.done_files}${job.total_files != null ? ` / ${job.total_files}` : ""} 个文件 · ${formatBytes(job.done_bytes)}${job.total_bytes ? ` / ${formatBytes(job.total_bytes)}` : ""}`],
          ...(job.skipped ? [["跳过同名", `${job.skipped} 个`] as [string, string]] : []),
          ...(job.renamed ? [["自动改名", `${job.renamed} 个`] as [string, string]] : []),
          ...(job.failed ? [["失败", `${job.failed} 个`] as [string, string]] : []),
          ["保存到", api.privatePathLabel(job.destination) || rootLabel()],
          ...(!active && !interrupted ? [[volumes ? "原分卷" : "原压缩包", job.archive_removed ? "已移到回收站" : "已保留"] as [string, string]] : []),
        ]} />
        {job.failures.length > 0 && <details className="extract-failures"><summary>查看失败的文件</summary>
          <ul>{job.failures.map((item, index) => <li key={index}><strong>{item.name}</strong><span>{item.error}</span></li>)}</ul>
        </details>}
        {!active && !interrupted && job.failed > 0 && !job.keep_archive && <p className="muted">有文件失败，原压缩包已保留。</p>}
      </div>
    </Modal>;
  }

  return <Modal title="解压" icon="archive" description={name} size={info?.listable ? "lg" : "md"} className={privateClass ? `extract-dialog ${privateClass}` : "extract-dialog"} onClose={onClose} dismissible={!busy}
    footer={<>{listing && <span className="extract-footer-note">{partial ? `解压选中的 ${selected.size.toLocaleString()} 个文件` : "解压全部文件"} · {formatBytes(partial ? selectedBytes : info?.total_bytes ?? 0)}</span>}
      <Button disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={!info || loading || short || selectionPending || place === "other" && !otherReady || Boolean(listing && !selected.size)} onClick={() => void start()}>{partial ? "解压选中项" : "开始解压"}</Button></>}>
    <div className="extract-form">
      {error && <Notice tone="danger">{error}</Notice>}
      {restart && <Notice tone="warning">保存位置可能已有上次解出的文件。{selectionRequired ? "请重新勾选要解压的文件。" : "请核对设置，确认后将从头开始解压。"}</Notice>}
      {!info && !error && <LoadingState inline label={volumes ? "正在检查分卷…" : "正在读取压缩包…"} />}
      {info && <>
        <KeyValue items={[
          ["格式", `${info.format === "7z" ? "7z" : info.format.toUpperCase()}${volumes ? " 分卷" : ""}`],
          volumes ? ["已选分卷", `${volumes.length.toLocaleString()} 卷 · ${formatBytes(info.size)}`]
            : ["内容", info.listable ? `${info.files} 个文件 · 解压后 ${formatBytes(info.total_bytes)}` : info.single_name ? `1 个文件：${info.single_name}` : "解压时统计文件数与大小"],
          ["可用空间", info.room == null ? "不限" : formatBytes(Math.max(0, info.room))],
        ]} />
        {info.listable && (listing ? <ArchiveTree entries={listing} selected={selected} onChange={next => { setSelected(next); setError(""); }} disabled={busy} />
          : listingError ? <Notice tone="danger">{listingError}</Notice> : <div className="extract-select is-loading"><LoadingState inline label="正在读取文件列表…" /></div>)}
        {selectionRequired && !info.listable && <Notice tone="danger">压缩包当前无法列出文件，请返回文件列表重新选择。</Notice>}
        {short && <Notice tone="danger">空间不足：解压后约 {formatBytes(need)}，可用 {formatBytes(Math.max(0, info.room ?? 0))}。请清理空间或联系管理员调整配额。</Notice>}
        {!info.listable && !info.single_name && <p className="muted">{volumes ? "逐文件检查空间，空间不足时停止并保留已解出的文件。" : "解压时如果空间用完会停止，已解出的文件保留。"}</p>}
        {(info.unsafe ?? 0) > 0 && <Notice tone="warning">{info.unsafe} 个条目的路径指向保存位置之外（如 ../），会被跳过。</Notice>}
        {(info.unsupported ?? 0) > 0 && <Notice tone="warning">{info.unsupported} 个文件使用了不支持的压缩方式，会解压失败。</Notice>}
        {showPassword && <div onKeyDown={event => {
          if (event.target instanceof HTMLInputElement && event.key === "Enter" && !event.repeat && !event.nativeEvent.isComposing) void start();
        }}>
          <PasswordField label="压缩包密码" value={password} autoComplete="off" disabled={busy}
            autoFocus={needsPassword || Boolean(passwordError)} error={passwordError}
            hint={optionalPassword ? "加密压缩包请填写" : info.encryption === "aes" ? "AES 加密" : "传统 ZIP 加密"}
            onChange={value => { setPassword(value); setPasswordError(""); }} />
        </div>}
        <Field label="解压到">
          <Segmented label="解压到" value={place} onChange={setPlace} showLabels options={[
            { value: "folder", label: `「${archiveBase(file.key)}」文件夹` }, { value: "here", label: "当前文件夹" }, { value: "other", label: "其他位置" },
          ]} />
        </Field>
        {place === "other" && <div className="extract-picker"><FolderPicker value={other} onChange={setOther} onReady={setOtherReady} /></div>}
        <p className="muted extract-destination">保存到 {api.privatePathLabel(destination) || rootLabel()}{partial ? "，保留压缩包里的目录结构" : ""}</p>
        {info.listable && clashCount > 0 && <div className="extract-clashes" role="status">
          <p><Icon name="alert" size={16} /><span><strong>{clashCount.toLocaleString()} 个文件与保存位置的文件同名</strong>{CLASH_RESULT[conflict]}</span></p>
          {clashes.length > 0 && <details><summary>查看同名文件</summary>
            <ul>{clashes.slice(0, 200).map(item => <li key={item} title={item}>{item}</li>)}{clashCount > 200 && <li className="muted">还有 {(clashCount - 200).toLocaleString()} 个</li>}</ul></details>}
        </div>}
        <Field label="同名文件" hint={CONFLICT_HINTS[conflict]}>
          <Segmented label="同名文件" value={conflict} onChange={setConflict} showLabels options={CONFLICTS} />
        </Field>
        {volumes ? <p className="muted">解压后保留全部分卷。</p>
          : <Switch checked={keep || partial} onChange={setKeep} disabled={partial} label="解压后保留压缩包"
            description={partial ? "只解压部分文件时总是保留压缩包，其余文件以后还能解压。" : keep ? "压缩包原样保留。" : "全部文件成功解出后，压缩包移到回收站，可以还原；有文件失败时保留。"} />}
        <p className="muted">解压由服务器处理。关闭窗口后，任务会继续在后台运行。</p>
      </>}
    </div>
  </Modal>;
}
