/** 存储通道页的「双频道副本」：启用、选择范围，并显示后台复制的进度。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { Badge, Button, EmptyState, Modal, Notice, Panel, Progress, Segmented, SkeletonRows, Switch, formatBytes, formatDateTime, toast } from "../ui";

const number = (value: number) => value.toLocaleString("zh-CN");

/** 需要处理的优先于进度：读不出来的分片不会自己变好，后台也没有在复制它们。 */
function summary(status: api.ReplicaStatus): { tone?: "accent" | "success" | "warning" | "danger"; text: string } {
  const left = status.total - status.copied - status.unverified;
  if (!status.enabled) return { text: "未启用" };
  if (status.unreadable) return { tone: "danger", text: `${number(status.unreadable)} 个分片需要处理` };
  if (status.error || status.paused.length) return { tone: "warning", text: status.error ? "等待重试" : "部分通道不可用" };
  if (left > 0) return { tone: "accent", text: status.state === "running" ? "正在复制" : "等待复制" };
  if (status.unverified || status.unverified_channels) return { tone: "warning", text: "频道待核实" };
  return { tone: "success", text: status.total ? "已全部复制" : "已开启" };
}

export function ReplicasPanel({ revision }: { /** 通道增减或启停后递增，重新读取可用频道数。 */ revision: string }) {
  const [status, setStatus] = useState<api.ReplicaStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.replicaStatus().then(value => { setStatus(value); setError(""); }, reason => setError(api.errorMessage(reason, "副本状态读取失败"))), []);
  useEffect(() => { void load(); }, [load, revision]);
  const working = Boolean(status?.enabled && status.copied + status.unreadable < status.total);
  const [listing, setListing] = useState(false);
  // 换回这个页面时马上更新，不等下一次定时读取。
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") void load(); };
    window.addEventListener("focus", visible); document.addEventListener("visibilitychange", visible);
    return () => { window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible); };
  }, [load]);
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [working, load]);
  async function save(enabled: boolean, mode: api.ReplicaStatus["mode"]) {
    setBusy(true);
    try { setStatus(await api.saveReplicas(enabled, mode)); toast.success(enabled ? "已保存，后台开始复制" : "已停止保存第二份"); }
    catch (reason) { toast.error(api.errorMessage(reason, "没有保存，请稍后重试")); }
    finally { setBusy(false); }
  }
  // 还没有核实的通道在打开时会先向 Telegram 查询，不提前拦住。
  const lacking = status !== null && status.channels + status.unverified_channels < 2;
  const state = status && summary(status), badge = state && <Badge tone={state.tone} dot={Boolean(state.tone)}>{state.text}</Badge>;
  const single = status ? status.total - status.copied - status.unverified : 0;
  return <Panel title={<span className="panel-title-with-badge">双频道副本{badge}</span>}
    description="把加密分片在另一个 Telegram 频道再存一份。原频道读不出来时自动改用第二份，文件校验发现损坏时自动修复。">
    {error && !status ? <Notice tone="danger">{error}</Notice> : !status ? <SkeletonRows rows={2} /> : <div className="replica-panel">
      <Switch label="保存第二份" checked={status.enabled} disabled={busy || (lacking && !status.enabled)} onChange={enabled => void save(enabled, status.mode)}
        description={lacking && !status.enabled ? "需要至少两个已启用、且频道不同的存储通道。" : "上传完成后在后台复制，会多用一次下载和上传的流量，不占用用户的空间配额。"} />
      {status.enabled && <>
        <div className="replica-scope">
          <Segmented label="保存范围" showLabels value={status.mode} onChange={mode => void save(true, mode)}
            options={[{ value: "all", label: "全部文件" }, { value: "folders", label: "选定的文件夹" }]} />
          <small className="muted">{status.mode === "all" ? "包含私密空间。封面和回收站不复制。" : "各账号在文件夹的「目录统计」（桌面版是「显示信息」）里打开「保存两份」。"}</small>
        </div>
        {status.total > 0 && <div className="replica-progress">
          <Progress value={status.copied / status.total * 100} label="副本复制进度" />
          <span className="muted">{single > 0 || status.unverified ? `已复制 ${number(status.copied)}／${number(status.total)} 个分片，还剩 ${formatBytes(status.pending_bytes)}` : `${number(status.total)} 个分片都有两份，共 ${formatBytes(status.bytes)}`}</span>
          <span className="replica-meta muted">{[status.last_copied_at && `最近复制 ${formatDateTime(status.last_copied_at)}`, status.checked_at && `上次核对 ${formatDateTime(status.checked_at)}`].filter(Boolean).join(" · ")}
            {single > 0 && <button type="button" className="link-button" onClick={() => setListing(true)}>查看只有一份的文件</button>}</span>
        </div>}
        {status.total === 0 && <p className="muted">{status.mode === "folders" ? "还没有账号选定文件夹。" : "还没有需要复制的文件。"}</p>}
        {lacking && <Notice tone="warning">可用的频道不足两个，新文件暂时只有一份。请启用或添加另一个存储通道。</Notice>}
        {status.error && !lacking && <Notice tone="warning">{status.error}。稍后自动重试。</Notice>}
        {status.paused.map(item => <Notice key={item.name} tone="warning">{item.name}：{item.reason}。{{ read: "保存在这里的分片暂停复制", write: "暂时不能在这里保存第二份", both: "暂停在这里读取和保存" }[item.action]}，{formatDateTime(item.retry_at)} 重试，其他通道不受影响。</Notice>)}
        {status.together > 0 && <Notice tone="info">{number(status.together)} 个分片的两份在同一个频道，正在另一个频道补一份，补好后移除原来的。</Notice>}
        {(status.unverified > 0 || status.unverified_channels > 0) && <Notice tone="warning">有通道使用 @用户名，还没有向 Telegram 核实它是哪个频道{status.unverified ? `，${number(status.unverified)} 个分片是否真的分开存放还不能确定` : ""}。请在上方检查这个通道的连接。</Notice>}
        {status.unreadable > 0 && <Notice tone="danger">{number(status.unreadable)} 个分片读不出来，也没有第二份，无法复制。<a className="link-button" href="/admin/maintenance#scrub">运行文件校验</a>，确认受影响的文件。</Notice>}
      </>}
      {!status.enabled && status.copied > 0 && <p className="muted">已有的 {number(status.copied)} 个副本仍可用于读取和修复，并随文件一起删除。</p>}
      {listing && <SingleCopies onClose={() => setListing(false)} />}
    </div>}
  </Panel>;
}

/** 只有一份的文件：按账号给数量，不显示文件名（管理员看不到用户的文件）。 */
function SingleCopies({ onClose }: { onClose: () => void }) {
  const [accounts, setAccounts] = useState<api.ReplicaAccount[] | null>(null), [error, setError] = useState("");
  useEffect(() => { api.replicaAccounts().then(setAccounts, reason => setError(api.errorMessage(reason, "读取失败，请稍后重试"))); }, []);
  return <Modal title="只有一份的文件" size="sm" onClose={onClose} description="等待复制或无法复制的文件。为保护隐私，这里只显示各账号的数量。" footer={<Button onClick={onClose}>关闭</Button>}>
    {error ? <Notice tone="danger">{error}</Notice> : !accounts ? <SkeletonRows rows={2} /> : !accounts.length ? <EmptyState compact icon="check" title="所有文件都有两份" />
      : <ul className="replica-accounts">{accounts.map(item => <li key={item.username}><strong className="cell-truncate">{item.username}</strong>
        <span>{number(item.files)} 个文件 · {formatBytes(item.bytes)}</span>{item.unreadable > 0 && <span className="tone-danger">{number(item.unreadable)} 个文件有读不出来的分片</span>}</li>)}</ul>}
  </Modal>;
}
