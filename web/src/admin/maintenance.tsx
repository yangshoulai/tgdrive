import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useCursorPage } from "../pagination";
import { SITE } from "../brand";
import * as api from "../api";
import * as ai from "../assistant-api";

import { Notice, ButtonLink, Badge, Button, ConfirmDialog, EmptyState, Field, Icon, KeyValue, Menu, Modal, PageHeader, PasswordField, Pagination, Panel, Segmented, SkeletonRows, Tabs, Switch, formatBytes, formatDateTime, toast, useDocumentTitle } from "../ui";

import { UnlockForm } from "./lock";

/* ---------- 安全与维护 ---------- */

export function Maintenance({ status, onStatus, onLocked }: { status: api.SystemStatus | null; onStatus: (status: api.SystemStatus) => void; onLocked: () => void }) {
  const [locking, setLocking] = useState(false);
  const unlocked = status?.unlocked;
  const [section, setSection] = useState<"maintenance" | "security">(unlocked ? "maintenance" : "security");
  useEffect(() => { if (!unlocked) setSection("security"); }, [unlocked]);
  useEffect(() => {
    const target = window.location.hash.slice(1);
    if (!unlocked || section !== "maintenance" || !["gc", "scrub", "backups", "telegram-backup"].includes(target)) return;
    // 控制台按需加载，锚点可能在浏览器首次定位之后才挂载。
    const frame = window.requestAnimationFrame(() => {
      const node = document.getElementById(target);
      node?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [section, unlocked]);
  useDocumentTitle(`安全与维护 · ${SITE.admin}`);
  return (
    <>
      <PageHeader title="安全与维护" />
      <Tabs label="维护区域" value={section} onChange={setSection} options={[{ value: "maintenance", label: "维护与备份", icon: "wrench" }, { value: "security", label: "安全设置", icon: "shield" }]} />
      <div className="stack maintenance-section" hidden={section !== "maintenance"}>
        <TasksPanel unlocked={Boolean(unlocked)} active={section === "maintenance"} />
        <ThumbnailTasksPanel active={section === "maintenance"} />
        <div id="backups" className="maintenance-anchor" tabIndex={-1}><BackupsPanel unlocked={Boolean(unlocked)} /></div>
      </div>
      <div className="stack maintenance-section" hidden={section !== "security"}>
        <Panel title="系统锁定" actions={unlocked ? <Badge tone="success" dot>已解锁</Badge> : <Badge tone="warning" dot>已锁定</Badge>}>
          {unlocked ? <div className="key-panel">
            <p>系统正在正常运行。锁定后所有账号退出登录，文件和公开链接暂停访问，需输入加密口令重新解锁。</p>
            <Button variant="danger" icon="lock" onClick={() => setLocking(true)}>锁定系统</Button>
          </div> : <div className="key-panel"><p>输入初始化时设置的加密口令以解锁系统。</p><UnlockForm onUnlocked={onStatus} /></div>}
        </Panel>
        {unlocked && <PassphrasePanel />}
        <Panel title="系统信息"><KeyValue items={[["用户数", String(status?.user_count ?? "—")], ["初始化", status?.initialized ? "已完成" : "未完成"], ["用户端地址", <a className="link" href={api.userSiteOrigin()} target="_blank" rel="noreferrer">{api.userSiteOrigin()}</a>]]} /></Panel>
      </div>
      {locking && <ConfirmDialog title="锁定系统？" description="所有用户和管理员会被立即登出，公开链接暂停访问，直到再次输入加密口令解锁。" confirmLabel="锁定系统"
        onClose={() => setLocking(false)} onConfirm={async () => {
          try { await api.adminLock(); toast.success("系统已锁定"); setLocking(false); onLocked(); }
          catch (reason) { toast.error(api.errorMessage(reason, "锁定失败，请稍后重试")); }
        }} />}
    </>
  );
}

export function Audit() {
  useDocumentTitle(`审计日志 · ${SITE.admin}`);
  return <><PageHeader title="审计日志" /><AuditPanel /></>;
}

const ACTOR_LABEL: Record<api.AuditEvent["actor_type"], string> = { admin: "管理员", user: "用户", key: "访问密钥" };

const STATUS_LABEL: Record<string, string> = {
  active: "启用", disabled: "停用", ok: "连接正常", completed: "已完成", pending: "待确认", confirmed: "已确认", rejected: "已拒绝",
  expired: "已过期", running: "执行中", done: "已完成", partial: "部分完成", failed: "失败", cancelled: "已取消",
  interrupted: "已中断", undoing: "撤销中", undone: "已撤销",
};
/** 审计只保存错误代码（不保存可能含敏感内容的原文），这里换成管理员读得懂的原因。 */
const ERROR_LABEL: Record<string, string> = {
  bad_request: "参数不合法或校验未通过", unauthorized: "未登录或登录已过期", forbidden: "没有权限", not_found: "目标不存在",
  wrong_passphrase: "加密口令不正确", too_many_attempts: "尝试次数过多", quota_exceeded: "空间不足", transfer_busy: "传输繁忙",
  locked: "系统未解锁", private_locked: "私密空间未解锁", password_required: "需要访问密码", share_expired: "分享已过期",
  assistant_unavailable: "文件助手不可用", integrity_error: "完整性校验失败", range_not_satisfiable: "字节范围无效", internal_error: "服务内部错误",
};
const count = (value: unknown, label: string) => typeof value === "number" ? `${label} ${value.toLocaleString("zh-CN")} 项` : null;

function auditDetail(event: api.AuditEvent) {
  const detail = event.detail ?? {};
  const parts: (string | null)[] = [];
  if (detail.method === "passkey") parts.push("通行密钥验证");
  if (typeof detail.kind === "string") parts.push(ai.ACTION_KINDS[detail.kind] ?? detail.kind);
  if (typeof detail.status === "string") parts.push(STATUS_LABEL[detail.status] ?? detail.status);
  if (typeof detail.enabled === "boolean") parts.push(detail.enabled ? "启用" : "停用");
  if ("public" in detail) parts.push(detail.public ? "开启" : "关闭");
  if (detail.password === "set" || detail.password === "cleared") parts.push(detail.password === "set" ? "设置访问密码" : "清除访问密码");
  if (typeof detail.expires_at === "number") parts.push(`有效期至 ${formatDateTime(detail.expires_at)}`);
  if (typeof detail.count === "number") parts.push(`${detail.count} 项`);
  if (typeof detail.saved === "number") parts.push(`保存 ${detail.saved} 项`);
  parts.push(count(detail.removed, "移除"), count(detail.purged, "清除"), count(detail.deleted_objects, "删除文件"), count(detail.deleted, "删除"),
    count(detail.added, "新增"), count(detail.updated, "更新"), count(detail.processed, "处理"), count(detail.checked, "校验"));
  if (typeof detail.bad === "number" && detail.bad) parts.push(`异常 ${detail.bad} 项`);
  if ("quota_bytes" in detail) parts.push(detail.quota_bytes ? `配额 ${formatBytes(Number(detail.quota_bytes))}` : "不限配额");
  if (typeof detail.name === "string") parts.push(detail.name);
  if (typeof detail.keep === "number") parts.push(`最多保留 ${detail.keep} 份备份`);
  if (typeof detail.model === "string") parts.push(detail.model);
  if (Array.isArray(detail.models)) parts.push(`${detail.models.length} 个模型`);
  if (detail.api_key === "changed") parts.push("更换 API Key");
  if (typeof detail.full_access === "boolean") parts.push(detail.full_access ? "允许完全访问" : "关闭完全访问");
  if (typeof detail.public_base_url === "string" || typeof detail.s3_endpoint === "string") parts.push(Object.entries(detail).map(([key, value]) => `${key === "s3_endpoint" ? "S3" : "公开地址"}：${value || "默认"}`).join("，"));
  if (typeof detail.error === "string") parts.push(`失败原因：${ERROR_LABEL[detail.error] ?? detail.error}`);
  return parts.filter(Boolean).join("，");
}

function AuditPanel() {
  const [failedOnly, setFailedOnly] = useState(false);
  const [deleting, setDeleting] = useState<api.AuditEvent | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const fetchPage = useCallback((cursor: string | null) => api.adminAudit({ failedOnly, cursor: cursor === null ? null : Number(cursor) }), [failedOnly]);
  const pagination = useCursorPage(fetchPage);
  const events = pagination.page?.events ?? null;
  return (
    <Panel title="活动记录" description="记录账号、安全操作和结果，不记录文件名、路径、来源链接或凭据。" flush
      actions={<><Segmented label="筛选" value={failedOnly ? "failed" : "all"} onChange={value => setFailedOnly(value === "failed")} options={[{ value: "all", label: "全部" }, { value: "failed", label: "仅失败" }]} />
        <Menu label="审计日志操作" items={[{ label: "清空全部日志", icon: "trash", danger: true, onSelect: () => { setConfirmText(""); setClearing(true); } }]} /></>}>
      {pagination.error ? <EmptyState icon="alert" title="审计日志加载失败" description={pagination.error} action={<Button onClick={() => void pagination.reload()}>重试</Button>} /> : events === null ? <SkeletonRows rows={4} /> : events.length === 0 ? <EmptyState icon="shield" title={failedOnly ? "没有失败的操作" : "还没有记录"} /> : (
        <>
          <div className="table-scroll"><div className="data-table audit-table" role="table" aria-label="审计日志">
            <div className="data-row data-head" role="row">
              <span role="columnheader">时间</span><span role="columnheader">操作者</span><span role="columnheader">操作</span><span role="columnheader">对象与详情</span><span role="columnheader">结果</span><span role="columnheader"><span className="sr-only">操作</span></span>
            </div>
            {events.map(event => { const detail = auditDetail(event); return (
              <div key={event.id} role="row" className="data-row">
                <span role="cell" className="muted" title={event.ip ? `来源 IP：${event.ip}` : undefined}>{formatDateTime(event.ts)}</span>
                <span role="cell" className="name-stack"><strong>{event.actor ?? "—"}</strong><small>{ACTOR_LABEL[event.actor_type] ?? event.actor_type}</small></span>
                <span role="cell" className="audit-action" title={event.action}>{event.label}</span>
                <span role="cell" className="name-stack audit-detail">{event.target && <span className="mono audit-target" title={event.target}>{event.target}</span>}{detail && <small title={detail}>{detail}</small>}</span>
                <span role="cell">{event.ok ? <Badge tone="success" dot>成功</Badge> : <Badge tone="danger" dot>失败</Badge>}</span>
                <span role="cell" className="cell-actions"><Menu label={`日志 ${event.id} 的操作`} items={[
                  { label: "删除日志", icon: "trash", danger: true, onSelect: () => setDeleting(event) },
                ]} /></span>
              </div>
            ); })}
          </div></div>
          <div className="panel-more"><Pagination {...pagination} /></div>
        </>
      )}
      {deleting && <ConfirmDialog title="删除这条审计日志？" description={`${formatDateTime(deleting.ts)} · ${deleting.label}。此记录将被永久删除，无法撤销；本次删除操作会写入新的审计记录。`}
        confirmLabel="删除日志" onClose={() => setDeleting(null)} onConfirm={async () => {
          try { await api.deleteAuditEvent(deleting.id); toast.success("审计日志已删除"); setDeleting(null); void pagination.reload(); }
          catch (reason) { toast.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
        }} />}
      {clearing && <ConfirmDialog title="清空全部审计日志？" description="将永久删除所有在线审计日志，包括其他分页和筛选条件下的记录，无法撤销。已有归档和备份保留，清空后会留下本次清空操作的审计记录。"
        confirmLabel="清空全部日志" onClose={() => setClearing(false)} onConfirm={async () => {
          if (confirmText !== "清空") { toast.error("请输入“清空”确认"); return; }
          try {
            const result = await api.clearAudit(confirmText); toast.success(`已清空 ${result.deleted} 条审计日志`); setClearing(false); setFailedOnly(false); void pagination.reload();
          } catch (reason) { toast.error(api.errorMessage(reason, "清空失败，请稍后重试")); }
        }}>
        <Field label="输入“清空”确认"><input className="input" value={confirmText} onChange={event => setConfirmText(event.target.value)} autoComplete="off" autoFocus /></Field>
      </ConfirmDialog>}
    </Panel>
  );
}

function since(seconds?: number) {
  if (!seconds) return "从未运行";
  return formatDateTime(seconds);
}

function ThumbnailTasksPanel({ active }: { active: boolean }) {
  const [status, setStatus] = useState<api.ThumbnailQueueStatus | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => { void api.thumbnailQueue().then(value => { setStatus(value); setError(""); }).catch(reason => setError(api.errorMessage(reason, "封面队列读取失败"))); }, []);
  useEffect(() => {
    if (!active) return;
    load();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") load(); }, 5000);
    return () => window.clearInterval(timer);
  }, [active, load]);
  const labels: Record<string, string> = { queued: "待处理", running: "处理中", waiting_client: "等待浏览器", waiting_data: "等待数据", done: "已完成", failed: "失败", cancelled: "已取消" };
  const kinds = { image: "图片", video: "视频", audio: "音频" };
  return <Panel title="封面队列" description="上传、离线下载与 Bot 保存完成后自动排队，优先使用缓存，不足时立即排队从存储读取；网页上传先等待浏览器本地生成。旧文件由空闲补图兜底。此处仅显示任务编号与处理情况。"
    actions={<Button size="sm" icon="refresh" onClick={load}>刷新</Button>}>
    {error ? <EmptyState icon="alert" title="队列读取失败" description={error} /> : !status ? <SkeletonRows rows={2} /> : <>
      <KeyValue items={[["队列", `${status.jobs.length} / ${status.capacity}`], ["当前处理", `${status.jobs.filter(job => job.state === "running").length} 项`],
        ["缓存", `${formatBytes(status.cache.bytes)} / ${formatBytes(status.cache.limit_bytes)}`], ["从存储读取（本次运行）", formatBytes(status.remote_bytes)],
        ["待补图", `${status.backfill.pending} 项`],
        ...(status.limits ? [["解码内存上限", `${formatBytes(status.limits.memory_cap)}${status.limits.memory_available != null ? `（当前可用 ${formatBytes(status.limits.memory_available)}）` : ""}`] as [string, string],
          ["存储读取速度", status.limits.read_rate ? `${formatBytes(status.limits.read_rate)}/s` : "尚未测得"] as [string, string],
          ...(status.limits.unsuitable ? [["资源不适合、已跳过", `${status.limits.unsuitable} 个文件`] as [string, string]] : [])] : []),
        ...(status.inline.count ? [["数据库中待转存", `${status.inline.count} 张（${formatBytes(status.inline.bytes)}）${status.inline.skipped_quota ? `，${status.inline.skipped_quota} 张因空间已满暂缓` : ""}`] as [string, string]] : [])]} />
      {!status.available && <Notice tone="warning">服务器未安装 FFmpeg，后台生成不可用；网页仍可用本地文件或已加载的画面生成。</Notice>}
      {!status.unlocked && <Notice>系统已锁定，后台任务暂停。</Notice>}
      {status.pressure && <Notice tone="warning">{status.pressure}</Notice>}
      {status.jobs.length === 0 ? <p className="muted">当前没有待处理的封面任务。</p> : <div className="table-scroll"><div className="data-table thumbnail-jobs-table" role="table" aria-label="封面任务">
        <div className="data-row data-head" role="row"><span role="columnheader">任务</span><span role="columnheader">类型</span><span role="columnheader">状态</span><span role="columnheader">说明</span></div>
        {status.jobs.map(job => <div className="data-row" role="row" key={job.id}><span role="cell" className="mono">{job.id}</span><span role="cell">{kinds[job.kind]}</span>
          <span role="cell"><Badge tone={job.state === "running" ? "accent" : "neutral"}>{job.backfill && job.state === "queued" ? "自动补图" : labels[job.state] ?? job.state}</Badge></span>
          <span role="cell" className="muted">{job.detail}{job.wait_seconds ? `（${job.wait_seconds} 秒）` : ""}</span></div>)}
      </div></div>}
      {status.recent.length > 0 && <details><summary>最近处理记录（{status.recent.length}）</summary><ul className="task-list">
        {status.recent.slice(0, 20).map(job => <li key={job.id}><span className="mono">{job.id}</span><span className="attention-copy"><strong>{kinds[job.kind]} · {labels[job.state] ?? job.state}</strong><small>{job.detail}</small></span><small className="muted">{job.at ? formatDateTime(job.at) : ""}</small></li>)}
      </ul></details>}
      <p className="muted">每个任务开始前按解码所需内存（由分辨率与文件大小估算）、服务器当前可用内存、临时目录空间与存储读取速度评估：超过本机上限的文件不再自动生成（浏览器预览时仍可生成），暂时不满足的稍后再试。浏览器停止响应 {status.client_timeout_seconds} 秒后由服务器接管；解码器卡住超过 {Math.round(status.task_timeout_seconds / 60)} 分钟会被结束并稍后重试。已收数据最长缓存 {Math.round(status.cache.ttl_seconds / 60)} 分钟。</p>
    </>}
  </Panel>;
}

const GC_BATCH_SIZE = 500;

/** Telegram 明确拒绝删除的记录计入积压，其他类别仍需管理员处理。 */
function gcAttention(status: api.MaintenanceStatus | null) {
  const all = status?.gc_failures ?? [];
  const rejected = all.find(failure => failure.reason === "delete_forbidden");
  const failures = all.filter(failure => failure.reason !== "delete_forbidden");
  const quietOnly = rejected !== undefined && failures.length === 0;
  const actionableDead = quietOnly ? 0 : Math.max(0, (status?.gc_dead ?? 0) - (rejected?.dead ?? 0));
  return { failures, quietOnly, rejected: rejected?.count ?? 0, actionableDead };
}

function hasGcFailureToReview(result: Partial<api.GcReport> | undefined, quietOnly: boolean) {
  const failed = result?.failed ?? 0;
  // 旧记录没有本轮拒绝数，用当前积压的失败分类判断。
  return result?.delete_forbidden === undefined ? failed > 0 && !quietOnly : failed > result.delete_forbidden;
}

function describeGcRun({ processed = 0, deleted = 0, failed = 0 }: Partial<api.GcReport> = {}) {
  return `尝试 ${processed} 个分片，已清除 ${deleted} 个${failed > 0 ? `，未清除 ${failed} 个` : ""}`;
}

/** 自动任务每 10 分钟运行一次（完整性校验与备份每天一次）；这里显示最近结果并允许立即运行。 */
function TasksPanel({ unlocked, active }: { unlocked: boolean; active: boolean }) {
  const [status, setStatus] = useState<api.MaintenanceStatus | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [deep, setDeep] = useState(false);
  const { failures, quietOnly, rejected, actionableDead } = gcAttention(status);
  const lastGc = status?.gc;
  const lastGcWarning = hasGcFailureToReview(lastGc, quietOnly) || actionableDead > 0;
  const load = useCallback(async () => {
    try { const value = await api.maintenanceStatus(); setStatus(value); return value; }
    catch { return null; /* 下轮再刷新，不覆盖已有结果。 */ }
  }, []);
  useEffect(() => {
    if (!active || !unlocked) return;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 5000);
    return () => window.clearInterval(timer);
  }, [active, unlocked, load]);
  async function run(name: string, action: () => Promise<string>) {
    setRunning(name);
    try { toast.success(await action()); }
    catch (reason) { toast.error(api.errorMessage(reason, "执行失败，请稍后重试")); }
    finally { setRunning(null); void load(); }
  }
  async function collect(retry = false) {
    setRunning(retry ? "retry" : "gc");
    try {
      if (retry) {
        const result = await api.retryDeadGc();
        toast.info(`已重新排队 ${result.requeued} 个分片，正在尝试清除`);
        await load();
      }
      const result = await api.runAdminGc(GC_BATCH_SIZE);
      const current = await load();
      const message = describeGcRun(result);
      if (hasGcFailureToReview(result, gcAttention(current).quietOnly)) toast.error(`${message}，请查看失败原因`);
      else if (result.failed || !result.processed) toast.info(message);
      else toast.success(message);
    } catch (reason) { toast.error(api.errorMessage(reason, "清除失败，请稍后重试")); void load(); }
    finally { setRunning(null); }
  }
  const outcome = (task?: api.MaintenanceTask, describe?: (task: api.MaintenanceTask) => string, warning = false, neutral = false) => !task ? <small className="muted">从未运行</small>
    : task.error ? <span className="task-outcome tone-danger"><Icon name="alert" size={14} />{task.error}<span className="muted">{since(task.at)}</span></span>
      : <span className={`task-outcome ${warning ? "tone-warning" : neutral ? "muted" : "tone-success"}`}><Icon name={warning ? "alert" : neutral ? "info" : "check"} size={14} />{describe?.(task) ?? "完成"}<span className="muted">{since(task.at)}</span></span>;
  const n = (value: unknown) => Number(value ?? 0);
  return (
    <Panel title="维护任务" description="服务运行时会自动执行：清理类任务每 10 分钟一次，文件校验与备份每天一次。系统锁定时暂停。" flush>
      <ul className="task-list">
        <li id="gc" className="maintenance-anchor" tabIndex={-1}>
          <span className="attention-icon tone-accent"><Icon name="trash" size={17} /></span>
          <div className="attention-copy">
            <strong>清除已删除的文件</strong>
            <small>待清除 {status ? status.gc_pending + status.gc_dead : "—"} 个存储分片{status && status.gc_dead > 0 ? `（其中 ${status.gc_dead} 个已暂停重试）` : ""}。每轮最多尝试 {GC_BATCH_SIZE} 个。</small>
            {rejected > 0 && <small>待清除分片中有 {rejected} 个被 Telegram 拒绝删除。请检查消息是否超过 Bot API 的 48 小时删除时限，以及 Bot 是否有频道删除权限。</small>}
            {outcome(lastGc, () => `最近一轮：${describeGcRun(lastGc)}`, lastGcWarning, Boolean(lastGc?.failed || rejected))}
            {status && status.gc_dead > 0 && <span className={`task-outcome${actionableDead > 0 ? " tone-warning" : ""}`}>
              {actionableDead > 0 && <><Icon name="alert" size={14} />{actionableDead} 个分片连续删除失败，已暂停自动重试。请先查看原因。</>}
              <Button size="sm" variant="ghost" loading={running === "retry"} disabled={!unlocked || running !== null} onClick={() => void collect(true)}>重新尝试</Button></span>}
            {failures.length > 0 && <details className="gc-failures"><summary>查看失败原因</summary><div className="gc-failure-list">
              {failures.map(failure => <div className="gc-failure" key={failure.reason}><strong>{failure.count} 项：{failure.label}</strong><small>{failure.hint}</small></div>)}
            </div></details>}
          </div>
          <Button size="sm" loading={running === "gc" || running === "retry"} disabled={!unlocked || running !== null} onClick={() => void collect()}>立即运行</Button>
        </li>
        <li>
          <span className="attention-icon tone-accent"><Icon name="upload" size={17} /></span>
          <span className="attention-copy">
            <strong>清理未完成的上传</strong><small>清除 7 天没有继续的上传，以及服务中断时遗留的临时数据。</small>
            {outcome(status?.cleanup, task => `中止 ${n(task.aborted_uploads)} 个上传，清理 ${n(task.stale_blobs)} 份临时数据`)}
          </span>
          <Button size="sm" loading={running === "cleanup"} disabled={!unlocked || running !== null} onClick={() => void run("cleanup", async () => {
            const result = await api.runCleanup(); return `中止 ${result.aborted_uploads} 个上传，清理 ${result.stale_blobs} 份临时数据`;
          })}>立即运行</Button>
        </li>
        <li id="scrub" className="maintenance-anchor" tabIndex={-1}>
          <span className="attention-icon tone-accent"><Icon name="checkCircle" size={17} /></span>
          <span className="attention-copy">
            <strong>文件校验</strong><small>每天按「系统设置 → 下载与资源」中的读取量检查已保存的数据是否完好；从上次停下的位置继续，所有文件轮流被检查。网络短暂中断会自动重试，持续中断或存储凭据失效时停止并提示，已检查的进度保留，不会误报为损坏。</small>
            {outcome(status?.scrub, task => {
              const read = typeof task.bytes === "number" ? `（读取 ${formatBytes(task.bytes)}）` : "";
              return n(task.bad) ? `检查 ${n(task.checked)} 个文件${read}，发现 ${n(task.bad)} 个损坏` : `检查 ${n(task.checked)} 个文件${read}，全部完好${task.wrapped ? "（已完成一轮）" : ""}`;
            }, n(status?.scrub?.bad) > 0)}
            <Switch checked={deep} onChange={setDeep} label="深度校验" description="手动运行时额外检查文件内容能否正常打开，耗时更长。" />
          </span>
          <Button size="sm" loading={running === "scrub"} disabled={!unlocked || running !== null} onClick={() => void run("scrub", async () => {
            const result = await api.runAdminScrub(100, deep);
            return result.bad.length ? `发现 ${result.bad.length} 个损坏的文件` : `检查 ${result.checked} 个文件，全部完好`;
          })}>立即运行</Button>
        </li>
        <li>
          <span className="attention-icon tone-accent"><Icon name="refresh" size={17} /></span>
          <span className="attention-copy">
            <strong>清理回收站</strong><small>永久删除在回收站中超过 30 天的文件。</small>
            {outcome(status?.trash, task => `永久删除 ${n(task.purged)} 项`)}
          </span>
        </li>
      </ul>
    </Panel>
  );
}

function BackupsPanel({ unlocked }: { unlocked: boolean }) {
  const [backups, setBackups] = useState<api.Backup[] | null>(null);
  const [settings, setSettings] = useState<api.BackupSettings | null>(null);
  const [editing, setEditing] = useState(false);
  const [keep, setKeep] = useState("");
  const [remote, setRemote] = useState<api.RemoteBackupStatus | null>(null);
  const [remoteForm, setRemoteForm] = useState({ enabled: false, channel: "", keep: "7", token: "" });
  const [remoteError, setRemoteError] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<api.Backup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    void Promise.all([api.listBackups(), api.backupSettings(), api.remoteBackupSettings()]).then(([items, config, channel]) => { setBackups(items); setSettings(config); setRemote(channel); })
      .catch(reason => setError(api.errorMessage(reason, "备份列表加载失败，请稍后重试")));
  }, []);
  useEffect(load, [load]);
  const loaded = backups !== null || Boolean(error);
  useEffect(() => {
    const anchor = document.activeElement;
    if (loaded && anchor?.id === "telegram-backup" && anchor.getBoundingClientRect().top >= window.innerHeight) {
      // 首次载入备份列表后，频道说明可能被列表推出视口。
      anchor.scrollIntoView({ block: "start" });
    }
  }, [loaded]);
  const latestRemote = remote?.uploaded.find(item => item.channel === remote.channel);
  async function create() {
    setBusy(true);
    try {
      const backup = await api.createBackup();
      if (backup.remote_error) toast.error(`已创建本机备份 ${backup.name}，但${backup.remote_error}`);
      else toast.success(backup.remote ? `已创建备份 ${backup.name}，并发送到 Telegram 频道` : `已创建备份 ${backup.name}`);
      load();
    }
    catch (reason) { toast.error(api.errorMessage(reason, "备份失败，请稍后重试")); }
    finally { setBusy(false); }
  }
  async function saveSettings(event: FormEvent) {
    event.preventDefault();
    const value = Number(keep);
    if (!Number.isInteger(value) || value < 1 || value > 1000) { toast.error("备份最大数量必须是 1–1000 的整数"); return; }
    const remoteKeep = Number(remoteForm.keep);
    if (remoteForm.enabled && (!Number.isInteger(remoteKeep) || remoteKeep < 1 || remoteKeep > 100)) { setRemoteError("频道中保留的备份数量必须是 1–100 的整数"); return; }
    setSaving(true); setRemoteError("");
    try {
      // 先保存频道设置（启用时服务端向 Telegram 检查 Bot 与频道权限），通过后再保存本机设置，失败时两者都不改。
      const channel = await api.configureRemoteBackup({ enabled: remoteForm.enabled, channel: remoteForm.channel.trim(), keep: remoteForm.enabled ? remoteKeep : (remote?.keep ?? 7),
        ...(remoteForm.token.trim() ? { token: remoteForm.token.trim() } : {}) });
      const config = await api.configureBackups(value);
      setSettings(config); setRemote(channel);
      toast.success(channel.enabled && channel.bot ? `备份设置已保存，已确认 @${channel.bot} 可以向备份频道发消息` : "备份设置已保存，下次成功备份后生效"); setEditing(false);
    }
    catch (reason) { setRemoteError(api.errorMessage(reason, "保存失败，请稍后重试")); }
    finally { setSaving(false); }
  }
  return (
    <Panel title="数据备份" description={`数据库记录了每个文件保存在哪里、如何打开。它丢失后，已保存的文件将无法读取。系统每天自动备份一次${settings ? `，最多保留最近 ${settings.keep} 份` : ""}。`}
      actions={<><Button size="sm" disabled={!settings || busy} onClick={() => { if (settings) { setKeep(String(settings.keep)); setRemoteForm({ enabled: remote?.enabled ?? false, channel: remote?.channel ?? "", keep: String(remote?.keep ?? 7), token: "" }); setRemoteError(""); setEditing(true); } }}>备份设置</Button>
        <Button size="sm" icon="plus" loading={busy} disabled={!unlocked} onClick={() => void create()}>立即备份</Button></>} flush>
      {error ? <EmptyState icon="alert" title="备份列表加载失败" description={error} action={<Button onClick={load}>重试</Button>} /> : backups === null ? <SkeletonRows rows={2} /> : backups.length === 0 ? <EmptyState icon="shield" title="还没有备份" description="解锁后系统会自动创建第一份备份。" /> : (
        <div className="table-scroll"><div className="data-table backups-table" role="table" aria-label="备份">
          <div className="data-row data-head" role="row"><span role="columnheader">备份文件</span><span role="columnheader">大小</span><span role="columnheader">创建时间</span><span role="columnheader"><span className="sr-only">操作</span></span></div>
          {backups.map(backup => (
            <div key={backup.name} role="row" className="data-row">
              <span role="cell" className="mono">{backup.name}</span>
              <span role="cell" className="muted">{formatBytes(backup.size)}</span>
              <span role="cell" className="muted">{formatDateTime(backup.created_at)}</span>
              <span role="cell" className="cell-actions"><ButtonLink variant="ghost" size="sm" icon="download" href={api.backupUrl(backup.name)} aria-label={`下载备份 ${backup.name}`} title="下载备份" download />
                <Menu label={`备份 ${backup.name} 的操作`} items={[{ label: "删除备份", icon: "trash", danger: true, disabled: busy, onSelect: () => setDeleting(backup) }]} /></span>
            </div>
          ))}
        </div></div>
      )}
      <div className="panel-note maintenance-anchor" id="telegram-backup" tabIndex={-1}>
        {remote?.enabled ? <p>每份备份还会由备份 Bot {remote.bot ? `@${remote.bot} ` : ""}发送到 Telegram 备份频道 {remote.channel}，频道中保留最近 {remote.keep} 份{latestRemote ? `，最近一次发送于 ${formatDateTime(latestRemote.uploaded_at)}` : ""}。超过 45 MB 的备份分卷发送（*.tgdbak.001、.002…），恢复前按序号拼接：<code>cat 名称.tgdbak.0* &gt; 名称.tgdbak</code>。</p>
          : <Notice tone="warning">备份目前只保存在本机磁盘。磁盘损坏时备份也会一起丢失，建议在「备份设置」里开启发送到 Telegram 频道。</Notice>}
        <p>备份已用加密口令加密，可以放在其他机器或网盘。请把备份保存在服务器以外的地方。可先运行 <code>tgdrive verify-backup 备份文件.tgdbak --data-dir 数据副本目录</code>，以只读方式检查备份与样本分片。需要正式恢复时，先停止服务，再执行：</p>
        <div className="code-block"><pre><code>tgdrive restore tgdrive-20261007-030000.tgdbak --data-dir /var/lib/tgdrive</code></pre></div>
        <p className="muted">恢复需要输入<strong>创建该备份时</strong>的加密口令。原数据库会被保留为 meta.db.before-restore-*，不会被覆盖。</p>
      </div>
      {editing && <Modal title="备份设置" description="每次成功创建备份后，按上限保留最新备份并自动删除超量旧备份。" size="sm" onClose={() => setEditing(false)} dismissible={!saving}
        footer={<><Button disabled={saving} onClick={() => setEditing(false)}>取消</Button><Button variant="primary" loading={saving} type="submit" form="backup-settings-form">保存</Button></>}>
        <form id="backup-settings-form" className="form" noValidate onSubmit={event => void saveSettings(event)}>
          <Field label="备份最大数量" hint="可设为 1–1000 份。修改不会立即删除现有备份；下次手动或自动备份成功后生效。">
            <input className="input" type="number" min={1} max={1000} step={1} value={keep} onChange={event => setKeep(event.target.value)} disabled={saving} autoFocus />
          </Field>
          <Switch checked={remoteForm.enabled} onChange={enabled => setRemoteForm({ ...remoteForm, enabled })} label="同时发送到 Telegram 频道"
            description="使用单独的 Bot 和频道，与存储通道分开。备份已加密，发到频道不会泄露内容；服务器磁盘损坏时，可以从频道下载备份恢复。" />
          {remoteForm.enabled && <>
            <PasswordField label="备份 Bot token" value={remoteForm.token} onChange={token => setRemoteForm({ ...remoteForm, token })} autoComplete="off" disabled={saving}
              hint={remote?.has_token ? `已保存${remote.bot ? ` @${remote.bot}` : ""}，留空保持不变。` : "在 @BotFather 新建一个专用于备份的 Bot，填写它的 token。不能使用存储通道的 Bot；token 加密保存，不会再显示。"} />
            <Field label="备份频道" hint="新建一个私有频道，把上面的备份 Bot 加为管理员（允许发布和删除消息），填写以 -100 开头的频道 ID（把频道里的一条消息转发给 @userinfobot 可以查到）；公开频道也可以填 @用户名。保存时会检查 Bot 能否向这个频道发消息。">
              <input className="input" value={remoteForm.channel} placeholder="-1001234567890" onChange={event => setRemoteForm({ ...remoteForm, channel: event.target.value })} disabled={saving} />
            </Field>
            <Field label="频道中保留的份数" hint="1–100 份。更早的备份消息会被删除；超过 48 小时的消息 Telegram 可能不允许 Bot 删除，需要手动清理。">
              <input className="input" type="number" min={1} max={100} step={1} value={remoteForm.keep} onChange={event => setRemoteForm({ ...remoteForm, keep: event.target.value })} disabled={saving} />
            </Field>
          </>}
          {remoteError && <Notice tone="danger">{remoteError}</Notice>}
        </form>
      </Modal>}
      {deleting && <ConfirmDialog title="删除这份备份？" description={`备份 ${deleting.name} 将被永久删除，无法撤销。当前数据库和已保存的文件不受影响。删除前请确认已有其他可用备份。`}
        confirmLabel="删除备份" onClose={() => setDeleting(null)} onConfirm={async () => {
          try { await api.deleteBackup(deleting.name); toast.success("备份已删除"); setDeleting(null); load(); }
          catch (reason) { toast.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
        }} />}
    </Panel>
  );
}

function PassphrasePanel() {
  const [form, setForm] = useState({ old: "", next: "", confirm: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!form.old) next.old = "请输入当前加密口令";
    if (form.next.length < 12) next.next = "新口令至少 12 个字符";
    else if (form.next !== form.confirm) next.confirm = "两次输入的口令不一致";
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const result = await api.changePassphrase(form.old, form.next);
      setForm({ old: "", next: "", confirm: "" });
      toast.success(`加密口令已更换，重新加密了 ${result.rewrapped_files} 个文件的密钥`);
    } catch (reason) {
      setErrors(reason instanceof api.ApiError && reason.code === "wrong_passphrase" ? { old: "当前口令不正确" } : { form: api.errorMessage(reason, "更换失败，请稍后重试") });
    } finally { setBusy(false); }
  }
  const field = (key: keyof typeof form, label: string) => (
    <Field label={label} htmlFor={`pass-${key}`} error={errors[key]}>
      <input id={`pass-${key}`} className="input" type="password" autoComplete={key === "old" ? "current-password" : "new-password"}
        value={form[key]} onChange={event => setForm({ ...form, [key]: event.target.value })} />
    </Field>
  );
  return (
    <Panel title="更换加密口令" description="用新口令重新保护所有文件、访问密钥和存储通道的凭据，已保存的文件不需要重新上传。更换后旧口令立即失效。">
      <form className="form passphrase-form" onSubmit={submit} noValidate>
        {field("old", "当前加密口令")}
        <div className="form-row">{field("next", "新加密口令")}{field("confirm", "确认新口令")}</div>
        {errors.form && <Notice tone="danger">{errors.form}</Notice>}
        <Notice tone="warning">之前的备份仍需用当时的旧口令恢复。新口令同样无法找回，请先保存到密码管理器。</Notice>
        <div><Button type="submit" variant="primary" loading={busy}>更换口令</Button></div>
      </form>
    </Panel>
  );
}
