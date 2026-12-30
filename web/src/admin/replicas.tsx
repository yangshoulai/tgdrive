/** 存储通道页的「双频道副本」：启用、选择范围，并显示后台复制的进度。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { Badge, Notice, Panel, Progress, Segmented, SkeletonRows, Switch, formatBytes, toast } from "../ui";

const number = (value: number) => value.toLocaleString("zh-CN");

export function ReplicasPanel({ revision }: { /** 通道增减或启停后递增，重新读取可用频道数。 */ revision: string }) {
  const [status, setStatus] = useState<api.ReplicaStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.replicaStatus().then(value => { setStatus(value); setError(""); }, reason => setError(api.errorMessage(reason, "副本状态读取失败"))), []);
  useEffect(() => { void load(); }, [load, revision]);
  const working = Boolean(status?.enabled && status.copied < status.total);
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
  const lacking = status !== null && status.channels < 2;
  const badge = !status ? null : !status.enabled ? <Badge>未启用</Badge> : status.error ? <Badge tone="warning" dot>等待重试</Badge>
    : working ? <Badge tone="accent" dot>正在复制</Badge> : status.total ? <Badge tone="success" dot>已全部复制</Badge> : <Badge tone="success" dot>已开启</Badge>;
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
          <span className="muted">{working ? `已复制 ${number(status.copied)}／${number(status.total)} 个分片，还剩 ${formatBytes(status.pending_bytes)}` : `${number(status.total)} 个分片都有两份，共 ${formatBytes(status.bytes)}`}</span>
        </div>}
        {status.total === 0 && <p className="muted">{status.mode === "folders" ? "还没有账号选定文件夹。" : "还没有需要复制的文件。"}</p>}
        {lacking && <Notice tone="warning">可用的频道不足两个，新文件暂时只有一份。请启用或添加另一个存储通道。</Notice>}
        {status.error && !lacking && <Notice tone="warning">{status.error}。稍后自动重试。</Notice>}
        {status.unreadable > 0 && <Notice tone="danger">{number(status.unreadable)} 个分片读不出来，也没有第二份，无法复制。请在「安全与维护」运行文件校验。</Notice>}
      </>}
      {!status.enabled && status.copied > 0 && <p className="muted">已有的 {number(status.copied)} 个副本仍可用于读取和修复，并随文件一起删除。</p>}
    </div>}
  </Panel>;
}
