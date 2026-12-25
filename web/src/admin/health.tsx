import { useEffect, useState } from "react";
import * as api from "../api";
import { Badge, Button, ButtonLink, EmptyState, Icon, IconButton, Panel, SkeletonRows, formatDateTime, type IconName } from "../ui";

type HealthStatus = { label: string; tone: "neutral" | "success" | "warning" | "danger" };

function formatBackupAttempt(backup: api.BackupHealth) {
  if (backup.last_attempt_at === null) return null;
  const outcome = backup.last_attempt_status === "failed" ? "失败" : backup.last_attempt_status === "succeeded" ? "成功" : "";
  return `最近尝试${outcome ? ` ${outcome} ·` : ""} ${formatDateTime(backup.last_attempt_at)}`;
}

function backupStatus(backup: api.BackupHealth, telegram = false): HealthStatus {
  if (backup.last_attempt_status === "failed") return { label: "最近尝试失败", tone: "danger" };
  if (backup.last_success_at === null) return { label: telegram ? "暂无发送记录" : "暂无本机备份", tone: "warning" };
  if (backup.overdue) return { label: telegram ? "发送超期" : "备份超期", tone: "warning" };
  return { label: telegram ? "近期已发送" : "近期有备份", tone: "success" };
}

function scrubStatus(scrub: api.AdminHealth["scrub"]): HealthStatus {
  if (scrub.failed) return { label: "最近执行失败", tone: "danger" };
  if (scrub.bad > 0) return { label: "发现异常", tone: "danger" };
  if (!scrub.enabled) return { label: "自动校验已关闭", tone: "neutral" };
  if (scrub.last_at === null) return { label: "暂无校验记录", tone: "neutral" };
  if (scrub.overdue) return { label: "近期无完成记录", tone: "warning" };
  return { label: "最近一轮已完成", tone: "success" };
}

function HealthRow({ title, icon, status, description, href, action }: {
  title: string; icon: IconName; status: HealthStatus; description?: (string | null)[]; href: string; action: string;
}) {
  return <li className="health-row">
    <span className={`attention-icon tone-${status.tone}`}><Icon name={icon} size={17} /></span>
    <div className="health-copy">
      <div className="health-title"><strong>{title}</strong><Badge tone={status.tone}>{status.label}</Badge></div>
      {description?.map(line => line && <small key={line}>{line}</small>)}
    </div>
    <ButtonLink size="sm" variant="ghost" href={href} aria-label={action}>查看</ButtonLink>
  </li>;
}

function HealthRows({ health }: { health: api.AdminHealth }) {
  const { local_backup: local, telegram_backup: telegram, scrub, gc, resources } = health;
  const gcTotal = gc.pending + gc.paused;
  const resourceStatus: HealthStatus = resources === null ? { label: "暂无检测数据", tone: "neutral" }
    : resources.pressure ? { label: "需要关注", tone: "warning" } : { label: "未检测到压力", tone: "neutral" };
  const scrubDescription = [
    scrub.last_at === null ? null : `最近记录 ${formatDateTime(scrub.last_at)}`,
    scrub.bad ? `最近完成的一轮发现 ${scrub.bad} 个异常。` : null,
    scrub.overdue && (scrub.failed || scrub.bad > 0) ? "近期没有完成记录。" : null,
  ].filter((line): line is string => line !== null);
  return <ul className="health-list">
    <HealthRow title="本机备份" icon="archive" status={backupStatus(local)} href="/admin/maintenance#backups" action="查看本机备份"
      description={[local.last_success_at === null ? null : `最新现存备份 ${formatDateTime(local.last_success_at)}${local.overdue ? " · 已超期" : ""}`, formatBackupAttempt(local)]} />
    <HealthRow title="Telegram 备份" icon="send" status={telegram.enabled ? backupStatus(telegram, true) : { label: "未启用", tone: "neutral" }}
      href="/admin/maintenance#telegram-backup" action="查看 Telegram 备份"
      description={telegram.enabled ? [telegram.last_success_at === null ? "当前频道暂无成功记录" : `最近发送成功 ${formatDateTime(telegram.last_success_at)}${telegram.overdue ? " · 已超期" : ""}`, formatBackupAttempt(telegram)] : undefined} />
    <HealthRow title="文件校验" icon="shield" status={scrubStatus(scrub)} href="/admin/maintenance#scrub" action="查看文件校验" description={scrubDescription} />
    <HealthRow title="清理积压" icon="trash" status={gc.actionable > 0 ? { label: "有待处理的暂停项", tone: "warning" } : { label: gcTotal ? "待清除" : "暂无积压", tone: "neutral" }}
      href="/admin/maintenance#gc" action="查看清理积压"
      description={gcTotal ? [`待清除 ${gcTotal} 项${gc.actionable > 0 ? `，其中 ${gc.actionable} 项连续失败并暂停重试` : ""}`] : undefined} />
    <HealthRow title="资源压力" icon="pulse" status={resourceStatus} href="/admin/settings?tab=resources" action="查看下载与资源"
      description={resources?.pressure ? [resources.pressure] : undefined} />
  </ul>;
}

export function HealthPanel() {
  const [health, setHealth] = useState<api.AdminHealth | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(value => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void api.adminHealth(controller.signal).then(value => {
      if (!controller.signal.aborted) setHealth(value);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(api.errorMessage(reason, "运行健康暂时无法读取"));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [revision]);

  return <Panel title="运行健康" className="overview-health" flush
    actions={health && !error ? <IconButton label="刷新运行健康" icon="refresh" variant="secondary" disabled={loading} spinning={loading} onClick={reload} /> : undefined}>
    {error ? <EmptyState compact icon="alert" title="运行健康读取失败" description={error} action={<Button size="sm" onClick={reload}>重试</Button>} />
      : health ? <HealthRows health={health} /> : <SkeletonRows rows={3} />}
  </Panel>;
}
