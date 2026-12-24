import { useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { LoadingState, Button, Icon, Modal, formatBytes, formatDateTime, toast } from "../ui";

export type OrganizeTool = "batch" | "duplicates" | "versions" | "history";
export type RenameRecord = api.VersionedMove;
export type Change = { title: string; time: number; items: RenameRecord[]; trash?: string[] };
const names = { batch: "批量重命名", duplicates: "查找重复文件", versions: "文件版本", history: "最近操作" };
const stem = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
};

export function renamePlan(files: api.FileItem[], existing: string[], prefix: string, suffix: string, find: string, replace: string, number: boolean) {
  const taken = new Set(existing.map(name => name.replace(/\/$/, "").normalize("NFC")));
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  return files.map((file, i) => {
    const [name, ext] = stem(baseName(file.key));
    const next = prefix + (find ? name.split(find).join(replace) : name) + suffix +
      (number ? "-" + String(i + 1).padStart(Math.max(2, String(files.length).length), "0") : "") + ext;
    const to = (parentPath(file.key) + next).normalize("NFC");
    const error = !next.trim() || next !== next.trim() || /[\\/\x00-\x1f]/.test(next) || next === "." || next === ".." || to === ".tgdrive" || to.startsWith(".tgdrive/") || encoder.encode(to).length > 1024 ? "名称无效"
      : to === file.key ? "未变化" : taken.has(to) || seen.has(to) ? "同名，跳过" : "";
    if (!error) seen.add(to);
    return { from: file.key, to, etag: file.etag, error };
  });
}

export function duplicateGroups(files: api.FileItem[]) {
  const groups = new Map<string, api.FileItem[]>();
  for (const file of files) {
    if (!file.etag || file.size <= 0 || file.key.endsWith("/")) continue;
    const key = file.etag + ":" + file.size;
    const group = groups.get(key);
    if (group) group.push(file); else groups.set(key, [file]);
  }
  const extra = (items: api.FileItem[]) => (items.length - 1) * items[0].size;
  return [...groups.values()].filter(v => v.length > 1).sort((a,b) => extra(b) - extra(a));
}

export function Organize({ tool, files, targets, existing, history, onClose, onRefresh, select, remember, forget }: {
  tool: OrganizeTool; files: api.FileItem[]; targets: api.FileItem[]; existing: string[]; history: Change[];
  onClose: () => void; onRefresh: () => void; select: (keys: string[]) => void;
  remember: (entry: Change) => void; forget: (entry: Change) => void;
}) {
  const [prefix, setPrefix] = useState(""), [suffix, setSuffix] = useState("");
  const [find, setFind] = useState(""), [replace, setReplace] = useState("");
  const [number, setNumber] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [limit, setLimit] = useState(50);
  const [confirm, setConfirm] = useState<Change>();
  const mounted = useRef<HTMLDivElement>(null);
  const csrf = useRef(api.getCsrf());
  const active = () => !!mounted.current && csrf.current === api.getCsrf();
  const plan = useMemo(() => tool === "batch" ? renamePlan(targets, existing, prefix, suffix, find, replace, number) : [],
    [tool, targets, existing, prefix, suffix, find, replace, number]);
  const changed = plan.filter(item => !item.error);
  const duplicates = useMemo(() => tool === "duplicates" ? duplicateGroups(files) : [], [tool, files]);
  const file = targets[0];
  const [trash, setTrash] = useState<api.TrashItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [moreTrash, setMoreTrash] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [restoring, setRestoring] = useState<string>();
  useEffect(() => {
    if (tool !== "versions") return;
    const controller = new AbortController();
    setReading(true); setReadFailed(false);
    void api.listTrashPage(cursor, 50, "", controller.signal, file.key).then(page => {
      if (controller.signal.aborted) return;
      const items = page.items.filter(item => !item.is_folder && item.path === file.key);
      setTrash(old => cursor ? [...old, ...items.filter(item => !old.some(v => v.id === item.id))] : items);
      setMoreTrash(page.next_cursor);
    }).catch(() => { if (!controller.signal.aborted) setReadFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setReading(false); });
    return () => controller.abort();
  }, [file?.key, cursor, tool, retry]);
  const [root, extension] = stem(file ? baseName(file.key) : "");
  const versionBase = root + " (版本 ";
  const versions = useMemo(() => tool === "versions" ? files.filter(f => {
    const [name, ext] = stem(baseName(f.key));
    return ext === extension && name.startsWith(versionBase) && /^\d{14}-[a-f0-9]{12}\)$/.test(name.slice(versionBase.length));
  }).sort((a,b) => b.key.localeCompare(a.key)) : [], [files, tool, extension, versionBase]);
  async function run(operation: () => Promise<string>) {
    if (busy || !active()) return;
    setBusy(true); setError("");
    try {
      const result = await operation();
      if (active()) { toast.success(result); onClose(); onRefresh(); }
    } catch (reason) { setError(api.errorMessage(reason, "操作失败，请刷新后重试")); }
    finally { setBusy(false); }
  }
  async function rename() {
    const result = await api.moveChecked(changed.map(({from,to,etag}) => ({ from, to, etag })));
    if (!active()) return "";
    const success = new Set(result.results.filter(r => r.moved && !r.skipped && !r.error).map(r => r.from));
    const done = changed.filter(item => success.has(item.from));
    if (!done.length) throw new Error("没有成功重命名的文件，请检查是否有同名文件或目录已变化。");
    remember({ title: "批量重命名", time: Date.now(), items: done });
    const failed = result.results.filter(item => item.error).length;
    return `已重命名 ${done.length} 项，跳过 ${plan.length - done.length} 项` + (failed ? `，其中 ${failed} 项已变化或无法处理` : "");
  }
  async function undo(entry: Change) {
    if (entry.trash) {
      await api.restoreTrash(entry.trash);
      forget(entry);
      return "已还原，同名文件将保留两份";
    }
    const result = await api.moveChecked(entry.items.map(({from,to,etag}) => ({ from: to, to: from, etag })));
    if (!active()) return "";
    const done = new Set(result.results.filter(r => r.moved && !r.skipped && !r.error).map(r => r.from));
    if (!done.size) throw new Error("文件已变化或原位置不可用，未覆盖同名文件。");
    forget(entry);
    const rest = entry.items.filter(item => !done.has(item.to));
    if (rest.length) remember({ ...entry, items: rest });
    return `已撤销 ${done.size} 项，跳过 ${rest.length} 项`;
  }
  async function copy(source: api.FileItem) {
    const stamp = new Date().toISOString().replace(/\D/g,"").slice(0,14);
    const restore = file !== source;
    const name = root + (restore ? " (恢复 " : " (版本 ") + stamp + "-" + crypto.randomUUID().replace(/-/g,"").slice(0,12) + ")" + extension;
    const target = parentPath(file.key) + name;
    await api.copyChecked({ from: source.key, to: target, etag: source.etag });
    return restore ? "已恢复为独立副本" : "版本副本已保存在当前目录";
  }
  const field = (title: string, value: string, set: (v: string) => void) =>
    <label>{title}<input className="input" maxLength={200} disabled={busy} value={value} onChange={e => set(e.target.value)} /></label>;
  const more = (count: number) => count > limit && <button type="button" className="dk-button" onClick={() => setLimit(v => v+50)}>显示更多</button>;
  return <Modal size="md" title={names[tool]} className="dk-organize" onClose={onClose} dismissible={!busy} closable={!busy}
    footer={<><Button disabled={busy} onClick={onClose}>关闭</Button>
      {tool === "batch" && <Button variant="primary" loading={busy} disabled={!changed.length || busy} onClick={() => void run(rename)}>重命名 {changed.length} 项</Button>}
      {tool === "versions" && <Button variant="primary" loading={busy} onClick={() => void run(() => copy(file))}>保存当前版本</Button>}</>}>
    <div ref={mounted} className="dk-organize-body">
      {tool === "batch" && <>
        <div className="dk-organize-fields">{field("前缀",prefix,setPrefix)}{field("后缀",suffix,setSuffix)}{field("查找文字",find,setFind)}{field("替换为",replace,setReplace)}</div>
        <label><input type="checkbox" checked={number} disabled={busy} onChange={e => setNumber(e.target.checked)} /> 按当前顺序追加编号</label>
        <p>保留扩展名。将修改 {changed.length} 项，跳过 {plan.length-changed.length} 项。</p>
        <div className="dk-organize-list">{plan.slice(0,limit).map(item => <div key={item.from}>
          <span title={item.from}>{baseName(item.from)}</span><Icon name="arrowRight" size={14}/><span title={item.to}>{baseName(item.to)}</span>{item.error && <small>{item.error}</small>}
        </div>)}{more(plan.length)}</div>
      </>}
      {tool === "duplicates" && <>
        <p>仅比较当前目录的非空文件，按内容摘要和大小分组。共 {duplicates.length} 组，重复内容的逻辑大小 {formatBytes(duplicates.reduce((n,g) => n+g[0].size*(g.length-1),0))}。实际可释放空间取决于底层去重。</p>
        {!duplicates.length && <p>当前目录未发现相同内容。</p>}
        <div className="dk-organize-list">{duplicates.slice(0,limit).map(group => <div key={group[0].key}>
          <span title={group[0].key}>{baseName(group[0].key)}</span><small>{group.length} 份 · 每份 {formatBytes(group[0].size)}</small>
          <button type="button" className="dk-button" onClick={() => select(group.map(f => f.key))}>选中这组</button>
        </div>)}{more(duplicates.length)}</div>
      </>}
      {tool === "versions" && <>
        <p>为「{baseName(file.key)}」手动保存版本。副本会出现在当前目录，跟随文件夹分享设置。恢复只创建新文件，不覆盖原件。列表按同目录、同名规则识别，改名或移动后不会自动关联。</p>
        <strong>回收站中的同路径记录</strong>
        <p>部分编辑会保留覆盖前的版本，同一文件 10 分钟内最多保留一次。这里也包含同路径的普通删除记录。还原后该条记录会移出回收站，遇到同名文件自动改名。</p>
        <div className="dk-organize-list">
          {trash.map(item => <div key={item.id}>
            <span title={"清理时间 " + formatDateTime(item.purge_at)}>{formatDateTime(item.deleted_at)}</span><small>{formatBytes(item.size)}</small>
            <button type="button" className="dk-button" disabled={busy} onClick={() => restoring === item.id ? void run(async () => {
              await api.restoreTrash([item.id]);
              return "已还原文件，当前版本已保留";
            }) : setRestoring(item.id)}>{restoring === item.id ? "确认还原" : "还原"}</button>
          </div>)}
          {reading ? <LoadingState label="正在读取记录…" /> : readFailed ? <button type="button" className="dk-button" onClick={() => setRetry(n=>n+1)}>读取失败，重试</button>
            : moreTrash ? <button type="button" className="dk-button" onClick={() => setCursor(moreTrash)}>继续查找</button> : !trash.length && <p>暂无同路径记录</p>}
        </div>
        <strong>手动保存的版本</strong>
        {!versions.length && <p>还没有手动保存的版本。</p>}
        <div className="dk-organize-list">{versions.slice(0,limit).map(v => <div key={v.key}>
          <span title={baseName(v.key)}>{formatDateTime(v.modified_at)}</span><small>{formatBytes(v.size)}</small>
          <button type="button" className="dk-button" disabled={busy} onClick={() => void run(() => copy(v))}>恢复为副本</button>
        </div>)}{more(versions.length)}</div>
      </>}
      {tool === "history" && <>
        <p>仅列出本次登录期间普通文件夹内可撤销的操作，最多保留 20 条。撤销时跳过同名文件。</p>
        {!history.length && <p>还没有可撤销的操作。</p>}
        <div className="dk-organize-list">{history.map((entry,i) => <div key={i}>
          <span title={entry.items.slice(0,10).map(item=>item.from + " → " + item.to).join("\n")}>{entry.title} · {entry.trash?.length ?? entry.items.length} 项
            {entry.items.length > 0 && <small style={{display:"block",overflow:"hidden",textOverflow:"ellipsis"}}>{entry.items[0].from} → {entry.items[0].to}</small>}</span><small>{new Date(entry.time).toLocaleTimeString()}</small>
          <button type="button" className="dk-button" disabled={busy} onClick={() => confirm === entry ? void run(() => undo(entry)) : setConfirm(entry)}>{confirm === entry ? "确认撤销" : "撤销"}</button>
        </div>)}</div>
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </Modal>;
}
