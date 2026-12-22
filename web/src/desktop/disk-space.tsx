import { useEffect, useState } from "react";
import { Button, Checkbox, Icon, Modal, formatBytes, toast } from "../ui";
import { localStore, onNativeCommand, type DiskKind, type DiskUsage } from "./native";

const disk = localStore?.disk;
const cleanup: Record<DiskKind, [string, string]> = {
  temporary: ["临时文件残留", "已完成任务的残留，以及超过 24 小时的无关联临时文件。"],
  updates: ["旧安装包", "保留待安装版本和增量更新所需的文件。"],
  browser: ["浏览器缓存", "不退出登录，部分页面资源需要重新加载。"],
  logs: ["运行与异常日志", "清理后无法再导出这些排障记录。"],
  covers: ["文件封面", "再次浏览时重新加载，索引占用的空间可供后续复用。"],
  auto: ["本机可用的文件", "下次打开需联网读取。跳过正在使用和始终保留的文件。"],
};
const kinds = Object.keys(cleanup) as DiskKind[];
const defaults = kinds.filter(key => key !== "auto" && key !== "covers");
type Row = { key: Exclude<keyof DiskUsage, "token" | "sampledAt" | "privateUnlocked">; label?: string; to?: "storage" | "downloads" | "opened" | "index" };
const groups: { title: string; items: Row[] }[] = [
  { title: "文件副本", items: [{ key: "pinned", label: "始终保留的文件", to: "storage" }, { key: "auto" }] },
  { title: "封面与目录", items: [{ key: "covers" }, { key: "listings", label: "目录记录" }] },
  { title: "任务与编辑", items: [{ key: "transfers", label: "下载与续传数据", to: "downloads" }, { key: "temporary" },
    { key: "working", label: "本机打开的临时文件", to: "opened" }, { key: "drafts", label: "加密草稿", to: "opened" }] },
  { title: "应用数据", items: [{ key: "browser" }, { key: "logs" }, { key: "updates" },
    { key: "offline", label: "离线界面资源" }, { key: "other", label: "工具、任务记录及其他" }] },
  { title: "智能索引", items: [{ key: "index", label: "索引与知识库", to: "index" }, { key: "models", label: "本机模型（各账号共用）", to: "index" }] },
];
/** 旧版外壳不统计智能索引，这时不显示这一组。 */
const shownGroups = (data: DiskUsage | null) => data?.models === undefined ? groups.filter(group => group.title !== "智能索引") : groups;
const sum = (data: DiskUsage, keys: Row["key"][]) => keys.reduce((n, key) => n + (data[key] ?? 0), 0);

export function DiskPanel({ free, refreshUsage, onIndex }: { free?: number | null; refreshUsage: () => void; onIndex: () => void }) {
  const [data, setData] = useState<DiskUsage | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<DiskKind[] | null>(null);
  const [single, setSingle] = useState(false);
  const [result, setResult] = useState("");
  async function refresh(cached = false) {
    setBusy(true); setError(""); setResult("");
    try {
      if (cached) setData(await disk!("cached"));
      setData(await disk!("scan"));
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法统计应用空间"); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    void refresh(true);
    return onNativeCommand(command => {
      if (command === "private:revoked" || command === "private:hide" || command === "storage:scope-changed") { setSelection(null); setData(null); void refresh(); }
    });
  }, []);
  function choose(key?: DiskKind) {
    setSingle(Boolean(key));
    setSelection(key ? [key] : defaults.filter(k => data![k] > 0));
  }
  async function clean() {
    if (!data || !selection?.length || busy) return;
    setBusy(true); setResult(""); setError("");
    try {
      const next = await disk!("clean", { token: data.token, kinds: selection });
      const removed = selection.reduce((n, key) => n + Math.max(0, data[key] - next[key]), 0);
      setData(next);
      setResult(removed ? "已清理 " + formatBytes(removed) + " 数据" : "没有可移除的数据，使用中的项目已跳过");
      refreshUsage();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "清理未完成，请刷新后重试"); }
    finally { setSelection(null); setBusy(false); }
  }
  const visible = shownGroups(data), parts = visible.map(group => data ? sum(data, group.items.map(row => row.key)) : 0);
  const total = parts.reduce((a, b) => a + b, 0);
  const suggested = data ? sum(data, defaults) : 0;
  return <section className="dk-settings-group dk-disk" aria-label="存储空间管理" aria-busy={busy}>
    <div className="dk-disk-head">
      <div><strong>本机占用</strong> <b>{data ? formatBytes(total) : "—"}</b></div>
      <span>{free != null && "磁盘剩余 " + formatBytes(free)}
        <button type="button" className="dk-button is-ghost is-sm" aria-label="刷新占用统计" title="刷新占用统计" disabled={busy} onClick={() => { refreshUsage(); void refresh(); }}>
          {busy ? <span className="spinner" /> : <Icon name="refresh" size={14} />}</button></span>
    </div>
    {data && <>
      <div className="dk-disk-bar" aria-hidden="true">{parts.map((bytes, i) => <i key={i} data-part={i} style={{ width: (total ? bytes / total * 100 : 0) + "%" }} />)}</div>
      <div className="dk-disk-legend">{visible.map(({ title }, i) => <span key={title}><i data-part={i} />{title} <b>{formatBytes(parts[i])}</b></span>)}</div>
      <div className="dk-disk-actions">
        <button type="button" className="dk-button is-sm is-ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起明细" : "查看明细"}<Icon name={expanded ? "chevronDown" : "chevronRight"} size={13} /></button>
        <span role="status">{result || (suggested ? "建议清理 " + formatBytes(suggested) : "暂无建议清理项")}</span>
        <button type="button" className="dk-button is-primary is-sm" disabled={busy || !!error || !kinds.some(k => data[k])} onClick={() => choose()}>一键清理</button>
      </div>
      {expanded && <div className="dk-disk-detail">{visible.map(({ title, items }, i) => <div key={title}>
        <h3><i data-part={i} />{title}</h3>
        {items.map(({ key, label, to }) => {
          const kind = key as DiskKind;
          return <div className="dk-disk-row" key={key}><span>{label ?? cleanup[kind][0]}</span><span>{formatBytes(data[key] ?? 0)}</span>
            {to ? <button className="dk-button is-ghost is-sm" type="button" onClick={() => to === "index" ? onIndex() : void disk!("manage", to).catch(() => toast.error("无法打开对应页面"))}>管理</button>
              : key in cleanup && <button className="dk-button is-ghost is-sm" type="button" disabled={busy || !!error || !data[key]} onClick={() => choose(kind)}>清理</button>}
          </div>;
        })}
      </div>)}</div>}
      <p className="dk-disk-note">统计当前账号{data.privateUnlocked ? "（含已解锁的私密空间）" : "（不含已锁定的私密空间）"}和应用共享数据，按内容大小估算。{expanded && "下载到其他文件夹的文件不计入。"}</p>
    </>}
    {error && <div className="dk-disk-error" role="alert">{error}<button className="dk-button is-sm" onClick={() => void refresh()}>重试</button></div>}
    {data && selection && <Modal title={single ? "清理" + cleanup[selection[0]][0] + "？" : "清理存储空间"} size="sm" icon="trash"
      description="不会移除「始终保留」的文件、未上传的修改或续传数据，也不会影响云端文件。" initialFocus="cancel" dismissible={!busy} onClose={() => setSelection(null)}
      footer={<><Button data-cancel="" disabled={busy} onClick={() => setSelection(null)}>取消</Button>
        <Button variant="primary" loading={busy} disabled={!selection.length} onClick={() => void clean()}>{busy ? "正在清理" : "清理 " + formatBytes(sum(data, selection))}</Button></>}>
      <div className="dk-disk-options">{(single ? selection : kinds.filter(key => data[key])).map(key => <label key={key}>
        {!single && <Checkbox checked={selection.includes(key)} label={cleanup[key][0]} disabled={busy}
          onChange={on => setSelection(on ? [...selection, key] : selection.filter(k => k !== key))} />}
        <span><strong>{cleanup[key][0]}</strong><small>{cleanup[key][1]}</small></span><b>{formatBytes(data[key])}</b>
      </label>)}</div>
    </Modal>}
  </section>;
}
