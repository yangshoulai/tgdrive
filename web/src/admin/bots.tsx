import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { SITE } from "../brand";
import * as api from "../api";

import { ReplicasPanel } from "./replicas";
import { Notice, Badge, Button, ConfirmDialog, EmptyState, Field, Icon, IconButton, KeyValue, Menu, Modal, PageHeader, Panel, Segmented, SetupGuide, SkeletonRows, formatBytes, formatDate, formatDateTime, toast, useDocumentTitle } from "../ui";

/* ---------- 存储通道 ---------- */

/** 存储通道配置步骤；完整说明在管理员文档「存储通道」页（docs-admin-content.tsx），两处同步修改。 */
const STORAGE_STEPS = [
  { title: "创建 Bot，获取 token", body: <p>在 Telegram 中打开 <code>@BotFather</code>，发送 <code>/newbot</code>，按提示设置名称和以 <code>bot</code> 结尾的用户名。完成后它会回复一串形如 <code>123456789:AAH…</code> 的 token，复制备用，不要发给别人。</p> },
  { title: "新建一个私有频道", body: <p>在 Telegram 中选择「新建频道」，类型选<strong>私有</strong>。这个频道只用来存放加密后的分片，不需要邀请其他成员，也不要公开链接。</p> },
  { title: "把 Bot 设为频道管理员", body: <p>进入频道的「管理员」→「添加管理员」，搜索刚才的 Bot 用户名并添加。权限只需保留<strong>发布消息</strong>；Bot 会用它上传分片，并在垃圾回收时删除自己发的消息。</p> },
  { title: "获取频道 ID", body: <>
    <p>私有频道的 ID 是以 <code>-100</code> 开头的数字，例如 <code>-1001234567890</code>。任选一种方式：</p>
    <ul>
      <li>在频道里随便发一条消息，转发给 <code>@userinfobot</code> 或 <code>@RawDataBot</code>，回复中的 <code>id</code> 即是。</li>
      <li>在网页版 <code>web.telegram.org</code> 打开频道，地址栏 <code>#-</code> 后面的数字前加上 <code>-100</code>。</li>
    </ul>
  </> },
  { title: "在这里添加通道", body: <p>点击「添加通道」，填写显示名称、token 和频道 ID。保存后会立即检查 token、频道访问和发消息权限，结果显示在「最近连接检查」列；token 只以密文保存。</p> },
  { title: "按需添加更多通道", body: <p>多个启用的通道会分担上传。Telegram 对单个 Bot 有发送频率限制，文件多、上传频繁时建议准备 2–3 个 Bot 和频道。停用的通道不再接收新分片，已有分片仍可读取。</p> },
];

export function Bots() {
  const [bots, setBots] = useState<api.BotConfig[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [disabling, setDisabling] = useState<api.BotConfig | null>(null);
  const [checking, setChecking] = useState<number | null>(null);
  const [reclaiming, setReclaiming] = useState<api.BotConfig | null>(null);
  const [error, setError] = useState("");
  useDocumentTitle(`存储通道 · ${SITE.admin}`);
  const load = useCallback(() => { setError(""); void api.adminBots().then(setBots).catch(reason => setError(api.errorMessage(reason, "存储通道加载失败，请稍后重试"))); }, []);
  useEffect(load, [load]);
  async function setStatus(bot: api.BotConfig, status: "active" | "disabled") {
    try { await api.setAdminBotStatus(bot.id, status); toast.success(status === "active" ? `已启用 ${bot.name}` : `已停用 ${bot.name}`); load(); return true; }
    catch (reason) { toast.error(api.errorMessage(reason, "状态更新失败，请稍后重试")); return false; }
  }
  async function check(bot: api.BotConfig, quiet = false) {
    setChecking(bot.id);
    try {
      const result = await api.checkAdminBot(bot.id);
      if (!quiet) result.ok ? toast.success(`${bot.name} 连接正常`) : toast.error(`${bot.name}：${result.status}`);
      load();
    } catch (reason) { toast.error(api.errorMessage(reason, "检查失败，请稍后重试")); }
    finally { setChecking(null); }
  }
  const active = (bots ?? []).filter(bot => bot.status === "active").length;
  return (
    <>
      <PageHeader title="存储通道"
        actions={bots?.length ? <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>添加通道</Button> : undefined} />
      {bots !== null && <SetupGuide id="storage-channels" description="在 Telegram 中准备 Bot 和私有频道，大约需要 5 分钟。" steps={STORAGE_STEPS}
        docHref="/docs/storage-channels" />}
      {/* 还没有通道时只由空状态说明并提供“添加通道”，不再叠加页头按钮和警告横幅。 */}
      {!error && bots !== null && bots.length > 0 && active === 0 && <Notice tone="warning" className="banner">当前没有启用的通道，新上传的文件会加密后暂存在服务器本地磁盘。</Notice>}
      <section className="file-surface table-scroll">
        {error ? <EmptyState icon="alert" title="存储通道加载失败" description={error} action={<Button icon="refresh" onClick={load}>重试</Button>} /> : bots === null ? <SkeletonRows rows={3} /> : bots.length === 0 ? (
          <EmptyState icon="send" title="还没有存储通道" description="在 Telegram 中通过 BotFather 创建 Bot，把它设为私有频道的管理员，然后在这里添加。添加之前，新上传的文件会加密后暂存在服务器本地磁盘。" action={<Button variant="primary" icon="plus" onClick={() => setCreating(true)}>添加通道</Button>} />
        ) : (
          <div className="data-table bots-table" role="table" aria-label="存储通道">
            <div className="data-row data-head" role="row">
              <span role="columnheader">通道</span><span role="columnheader">频道 ID</span><span role="columnheader">分片数量</span><span role="columnheader">存储大小</span><span role="columnheader">启用状态</span><span role="columnheader">最近连接检查</span><span role="columnheader"><span className="sr-only">操作</span></span>
            </div>
            {bots.map(bot => (
              <div key={bot.id} role="row" className="data-row">
                <span role="cell" className="cell-user"><span className={`channel-mark${bot.status === "active" ? " is-active" : ""}`}><Icon name="send" size={16} /></span><span className="name-stack"><strong>{bot.name}</strong><small>添加于 {formatDate(bot.created_at)}</small></span></span>
                <span role="cell"><code className="mono">{bot.channel_id}</code></span>
                <span role="cell" className="cell-size muted">{bot.chunk_count == null ? "—" : `${bot.chunk_count.toLocaleString("zh-CN")} 个`}</span>
                <span role="cell" className="cell-size muted">{bot.stored_bytes == null ? "—" : formatBytes(bot.stored_bytes)}</span>
                <span role="cell">{bot.status === "active" ? <Badge tone="success" dot>启用</Badge> : <Badge dot>已停用</Badge>}</span>
                <span role="cell" className="check-cell">
                  {!bot.last_check_at ? <span className="muted">尚未检查</span>
                    : bot.last_check_status === "ok" ? <Badge tone="success" icon="check">连接正常</Badge>
                      : <Badge tone="danger" icon="alert">连接异常</Badge>}
                  {bot.last_check_at && <small className="muted" title={bot.last_check_status === "ok" ? undefined : bot.last_check_status ?? undefined}>
                    {bot.last_check_status === "ok" ? formatDateTime(bot.last_check_at) : bot.last_check_status}
                  </small>}
                  {bot.runtime?.cooldown_seconds ? <small className="tone-warning">限速退避 {Math.ceil(bot.runtime.cooldown_seconds)} 秒</small>
                    : bot.runtime?.failures ? <small className="tone-warning">连续失败 {bot.runtime.failures} 次</small> : null}
                </span>
                <span role="cell" className="cell-actions">
                  <IconButton icon="refresh" size="sm" label={checking === bot.id ? "正在检查连接" : "检查连接"} spinning={checking === bot.id} disabled={checking === bot.id} onClick={() => void check(bot)} />
                  <Menu label={`${bot.name} 的操作`} items={[
                    bot.status === "active"
                      ? { label: "停用通道", icon: "lock", danger: true, onSelect: () => setDisabling(bot) }
                      : { label: "启用通道", icon: "unlock", onSelect: () => void setStatus(bot, "active") },
                    { label: "转交分片给其他 Bot", icon: "refresh", disabled: !bot.chunk_count, onSelect: () => setReclaiming(bot) },
                  ]} />
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
      {bots && bots.length > 0 && <p className="channel-storage-note">分片是文件加密后拆分的存储单元。统计包含上传中及回收站的分片，大小为加密后的容量；待清理分片和频道中的其他消息不计入。</p>}
      <details className="settings-disclosure channel-help"><summary><Icon name="shield" size={17} /><span>通道与安全说明</span><Icon name="chevronDown" size={16} /></summary><div className="disclosure-body">
        <ul className="plain-list">
          <li>每个通道由一个 Telegram Bot 和一个私有频道组成，新文件保存到已启用的通道。</li>
          <li>Bot token 加密保存，页面和接口都不会再显示明文。</li>
          <li>私有频道中只保留存储用的 Bot，并关闭不需要的管理员权限。</li>
          <li>停用通道只影响之后上传的文件；已经保存在这个通道里的文件仍可正常读取。</li>
          <li>Bot 被封禁或 token 作废时，它上传的分片仍在频道里，但只有它自己能读取。可在操作菜单中选择「转交分片给其他 Bot」，由另一个已启用、且是原频道管理员的 Bot 转发并接管这些分片。</li>
        </ul>
      </div></details>
      <div className="stack-panels">
        {bots && bots.length > 0 && <ReplicasPanel revision={bots.map(bot => `${bot.id}:${bot.status}:${bot.last_check_at}`).join()} />}
        <InteractionBotPanel />
      </div>
      {creating && <CreateBotDialog onClose={() => setCreating(false)} onCreated={bot => { setCreating(false); void check(bot, true); }} />}
      {reclaiming && <ReclaimDialog bot={reclaiming} onClose={() => { setReclaiming(null); load(); }} />}
      {disabling && <ConfirmDialog title={`停用 ${disabling.name}？`} description="新上传的文件不会再保存到这个通道，已保存的文件仍可正常读取。" confirmLabel="停用通道" onClose={() => setDisabling(null)}
        onConfirm={async () => { if (await setStatus(disabling, "disabled")) setDisabling(null); }} />}
    </>
  );
}

function ReclaimDialog({ bot, onClose }: { bot: api.BotConfig; onClose: () => void }) {
  const [pending, setPending] = useState<{ chunks: number; gc: number; replicas?: number } | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState({ reclaimed: 0, failed: 0 });
  const [errors, setErrors] = useState<Record<string, number>>({});
  const [error, setError] = useState("");
  const stop = useRef(false);
  useEffect(() => { void api.reclaimStatus(bot.id).then(setPending).catch(reason => setError(api.errorMessage(reason, "读取待转交的分片失败"))); }, [bot.id]);
  async function start() {
    setRunning(true); setError(""); stop.current = false;
    let total = { reclaimed: 0, failed: 0 }; const reasons: Record<string, number> = {};
    try {
      while (!stop.current) {
        const result = await api.reclaimBot(bot.id);
        total = { reclaimed: total.reclaimed + result.reclaimed, failed: total.failed + result.failed };
        for (const item of result.errors) reasons[item.reason] = (reasons[item.reason] ?? 0) + item.count;
        setDone(total); setErrors({ ...reasons }); setPending({ chunks: result.remaining, gc: 0 });
        // 本批没有任何进展（全部失败）时停下，避免对同一批反复请求。
        if (!result.remaining || !result.reclaimed) break;
      }
    } catch (reason) { setError(api.errorMessage(reason, "转交失败，请稍后重试")); }
    finally { setRunning(false); }
  }
  return (
    <Modal title={`转交 ${bot.name} 的分片`} size="sm" onClose={() => { stop.current = true; onClose(); }} dismissible={!running}
      description="由其他已启用的 Bot 把这些分片消息转发到自己的存储频道并接管读取；原消息之后由新 Bot 删除。适用于 Bot 被封禁或 token 作废的情况。"
      footer={<><Button disabled={running} onClick={onClose}>关闭</Button>
        {running ? <Button onClick={() => { stop.current = true; }}>暂停</Button>
          : <Button variant="primary" disabled={!pending?.chunks && !pending?.replicas} onClick={() => void start()}>{done.reclaimed || done.failed ? "继续转交" : "开始转交"}</Button>}</>}>
      <div className="form">
        {pending === null && !error ? <SkeletonRows rows={1} /> : pending && <p>{pending.chunks ? `还有 ${pending.chunks.toLocaleString("zh-CN")} 个分片属于这个 Bot。` : pending.replicas ? `这个 Bot 只保存着 ${pending.replicas.toLocaleString("zh-CN")} 个第二份副本，移除后会在后台重新补上。` : "这个 Bot 已没有需要转交的分片。"}</p>}
        {(done.reclaimed > 0 || done.failed > 0) && <p className="muted">已转交 {done.reclaimed.toLocaleString("zh-CN")} 个{done.failed ? `，失败 ${done.failed.toLocaleString("zh-CN")} 个` : ""}。</p>}
        {Object.entries(errors).map(([reason, count]) => <Notice key={reason} tone="warning">{count} 个：{reason}</Notice>)}
        {error && <Notice tone="danger">{error}</Notice>}
        <Notice tone="info">接管的 Bot 必须是原频道的管理员。每个分片需要一次转发，速度受 Bot 发送间隔限制。保存过两份的分片转发不成时，会改用第二份。</Notice>
      </div>
    </Modal>
  );
}

function CreateBotDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (bot: api.BotConfig) => void }) {
  const [form, setForm] = useState({ name: "", token: "", channel: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!form.name.trim()) next.name = "请输入显示名称";
    if (!/^\d+:[\w-]{20,}$/.test(form.token.trim())) next.token = "格式应为 123456789:AA… 的完整 token";
    if (!/^(-100\d+|@\w{4,})$/.test(form.channel.trim())) next.channel = "填写 -100 开头的数字 ID，或 @频道用户名";
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const bot = await api.createAdminBot(form.name.trim(), form.token.trim(), form.channel.trim());
      toast.success("存储通道已添加，正在检查连接");
      onCreated(bot);
    }
    catch (reason) { setErrors({ token: api.errorMessage(reason, "添加失败，请检查 token 和频道") }); }
    finally { setBusy(false); }
  }
  return (
    <Modal title="添加存储通道" description="token 保存后只以密文存在，不会再次显示。" icon="send" onClose={onClose}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" type="submit" form="bot-form" loading={busy}>添加通道</Button></>}>
      <form id="bot-form" className="form" onSubmit={submit} noValidate>
        <Field label="显示名称" htmlFor="bot-name" error={errors.name}>
          <input id="bot-name" className="input" value={form.name} placeholder="例如：主存储" onChange={event => setForm({ ...form, name: event.target.value })} autoFocus />
        </Field>
        <Field label="Bot token" htmlFor="bot-token" error={errors.token} hint="在 Telegram 中向 @BotFather 发送 /newbot 获取，见页面上方「配置指南」第 1 步。">
          <input id="bot-token" className="input mono" type="password" autoComplete="new-password" value={form.token} onChange={event => setForm({ ...form, token: event.target.value })} />
        </Field>
        <Field label="私有频道" htmlFor="bot-channel" error={errors.channel} hint="以 -100 开头的频道 ID；Bot 必须是该频道的管理员并能发布消息，见「配置指南」第 3、4 步。">
          <input id="bot-channel" className="input mono" value={form.channel} placeholder="-1001234567890" onChange={event => setForm({ ...form, channel: event.target.value })} />
        </Field>
      </form>
    </Modal>
  );
}

/* ---------- Telegram 交互机器人 ---------- */

/** 用户在 Telegram 私聊里使用的机器人：与存储通道分开，另用一个 Bot（不能复用存储 Bot，避免把存储频道的 Bot 暴露给所有用户）。
 * token 只写不读；保存时先用 getMe 校验并移除 Webhook，服务端用长轮询收消息，不需要公网地址。 */
function InteractionBotPanel() {
  const [status, setStatus] = useState<api.InteractionBotStatus | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [server, setServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void api.adminTelegramBot().then(value => { setStatus(value); setError(""); }, reason => setError(api.errorMessage(reason, "读取失败，请稍后重试"))); }, []);
  useEffect(load, [load]);
  // 刚保存或出错时稍后再读一次，显示轮询是否已经连上。
  useEffect(() => {
    if (!status?.enabled || status.last_poll_at) return;
    const timer = window.setTimeout(load, 4000);
    return () => window.clearTimeout(timer);
  }, [status, load]);
  async function toggle(enabled: boolean) {
    setBusy(true);
    try { setStatus(await api.saveAdminTelegramBot({ enabled })); toast.success(enabled ? "已启用 Telegram 机器人" : "已停用 Telegram 机器人"); }
    catch (reason) { toast.error(api.errorMessage(reason, "保存失败，请稍后重试")); }
    finally { setBusy(false); }
  }
  const badge = !status?.configured ? <Badge>未配置</Badge> : !status.enabled ? <Badge dot>已停用</Badge>
    : status.last_error ? <Badge tone="danger" icon="alert">连接异常</Badge> : status.last_poll_at ? <Badge tone="success" dot>运行中</Badge> : <Badge tone="warning" dot>正在连接</Badge>;
  return <Panel title={<span className="panel-title-with-badge">Telegram 机器人{status && badge}</span>}
    description="用户绑定后，可以在 Telegram 私聊里发链接创建离线下载、转发文件保存到网盘、向文件助手提问，并收到下载完成提醒。请另建一个 Bot，不要使用存储通道的 Bot。"
    actions={status?.configured ? <Menu label="Telegram 机器人的操作" size="md" items={[
      { label: "更换 token", icon: "key", onSelect: () => setEditing(true) },
      { label: "Bot API 服务", icon: "server", onSelect: () => setServer(true) },
      status.enabled ? { label: "停用", icon: "lock", onSelect: () => void toggle(false) } : { label: "启用", icon: "unlock", onSelect: () => void toggle(true) },
      { label: "删除配置", icon: "trash", danger: true, divider: true, onSelect: () => setRemoving(true) },
    ]} /> : undefined}>
    {error ? <Notice tone="danger">{error}</Notice> : !status ? <SkeletonRows rows={2} /> : !status.configured ? (
      <div className="interaction-bot-empty">
        <p>在 Telegram 中向 <code>@BotFather</code> 发送 <code>/newbot</code> 创建一个新的 Bot，复制它给出的 token 填到这里。机器人只在私聊中响应，群组里的消息会被忽略。</p>
        <Button variant="primary" icon="plus" onClick={() => setEditing(true)}>配置机器人</Button>
      </div>
    ) : <>
      <KeyValue items={[
        ["机器人", status.username ? <a className="link" href={`https://t.me/${status.username}`} target="_blank" rel="noreferrer">@{status.username}</a> : "—"],
        ["已绑定用户", `${status.linked_users} 人`],
        ["Bot API 服务", status.api_url ? <span className="interaction-bot-server">自建 <code>{status.api_url}</code>{status.api_url_source === "startup" && <small className="muted">（启动参数）</small>}</span> : "官方服务器"],
        ["单个文件上限", `${formatBytes(status.file_limit)}${status.api_url ? `，大文件同时下载 ${status.import_concurrency} 个` : ""}`],
        ...(status.api_url ? [["文件目录", <span className="interaction-bot-server"><code>{status.files_dir}</code>{status.files_dir_ready
          ? <Badge tone="success">可读取{status.files_dir_free != null ? ` · 剩余 ${formatBytes(status.files_dir_free)}` : ""}</Badge>
          : <Badge tone="danger">未挂载或无权限</Badge>}</span>] as [string, ReactNode]] : []),
        ["最近收到消息检查", status.last_poll_at ? formatDateTime(status.last_poll_at) : "—"],
      ]} />
      {status.enabled && status.last_error && <Notice tone="danger">{status.last_error}</Notice>}
      {!status.enabled && <Notice tone="info">机器人已停用：不再收消息和发送提醒，已有的绑定保留。</Notice>}
    </>}
    {editing && <InteractionBotDialog configured={Boolean(status?.configured)} busy={busy} onClose={() => setEditing(false)}
      onSaved={value => { setStatus(value); setEditing(false); toast.success(`已连接 @${value.username ?? "机器人"}`); }} />}
    {server && status && <BotApiServerDialog status={status} onClose={() => setServer(false)}
      onSaved={value => { setStatus(value); setServer(false); toast.success(value.api_url ? "已切换到自建 Bot API 服务" : "已切换到官方 Bot API 服务器"); }} />}
    {removing && <ConfirmDialog title="删除 Telegram 机器人配置？" confirmLabel="删除" onClose={() => setRemoving(false)}
      description="机器人会停止收消息和发送提醒。用户的绑定会保留，重新配置同一个或新的机器人后继续可用（换成新机器人时，用户需要在 Telegram 里先点一次「开始」）。"
      onConfirm={async () => { setStatus(await api.deleteAdminTelegramBot()); setRemoving(false); toast.success("已删除 Telegram 机器人配置"); }} />}
  </Panel>;
}

function InteractionBotDialog({ configured, busy, onClose, onSaved }: { configured: boolean; busy: boolean; onClose: () => void; onSaved: (status: api.InteractionBotStatus) => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!/^\d+:[\w-]{20,}$/.test(token.trim())) { setError("格式应为 123456789:AA… 的完整 token"); return; }
    setSaving(true);
    try { onSaved(await api.saveAdminTelegramBot({ token: token.trim() })); }
    catch (reason) { setError(api.errorMessage(reason, "保存失败，请检查 token")); }
    finally { setSaving(false); }
  }
  return <Modal title={configured ? "更换机器人 token" : "配置 Telegram 机器人"} description="token 保存后只以密文存在，不会再次显示。保存时会检查 token 并设置机器人的命令菜单。" icon="send" onClose={onClose} dismissible={!saving}
    footer={<><Button disabled={saving} onClick={onClose}>取消</Button><Button variant="primary" type="submit" form="interaction-bot-form" loading={saving} disabled={busy}>保存</Button></>}>
    <form id="interaction-bot-form" className="form" onSubmit={submit} noValidate>
      <Field label="Bot token" htmlFor="interaction-bot-token" error={error} hint="向 @BotFather 发送 /newbot 获取。请使用一个新的 Bot，不要填存储通道正在使用的 token。">
        <input id="interaction-bot-token" className="input mono" type="password" autoComplete="new-password" value={token} autoFocus
          onChange={event => { setToken(event.target.value); setError(""); }} />
      </Field>
    </form>
  </Modal>;
}

/** 选择 Bot API 服务：官方服务器（机器人只能接收 20 MB 以内的文件）或自建的 telegram-bot-api（--local 模式，2000 MB 以内）。
 * 切换时机器人先在原服务上退出；从自建服务换回官方后，官方服务器约 10 分钟内不能登录。 */
function BotApiServerDialog({ status, onClose, onSaved }: { status: api.InteractionBotStatus; onClose: () => void; onSaved: (status: api.InteractionBotStatus) => void }) {
  const [mode, setMode] = useState<"official" | "local">(status.api_url ? "local" : "official");
  const [url, setUrl] = useState(status.api_url || status.default_api_url || "http://telegram-bot-api:8081");
  const [dir, setDir] = useState(status.files_dir);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true); setError("");
    try { onSaved(await api.saveAdminTelegramBot(mode === "official" ? { api_url: "" } : { api_url: url.trim(), files_dir: dir.trim() })); }
    catch (reason) { setError(api.errorMessage(reason, "切换失败，请检查地址后重试")); }
    finally { setSaving(false); }
  }
  return <Modal title="Bot API 服务" description="官方服务器只允许机器人接收 20 MB 以内的文件；自建 telegram-bot-api 服务（docker-compose 的 bot-api 配置）可到 2000 MB。" icon="server"
    onClose={onClose} dismissible={!saving}
    footer={<><Button disabled={saving} onClick={onClose}>取消</Button><Button variant="primary" type="submit" form="bot-api-form" loading={saving}>保存并切换</Button></>}>
    <form id="bot-api-form" className="form" onSubmit={submit} noValidate>
      <Segmented label="Bot API 服务" showLabels value={mode} onChange={setMode}
        options={[{ value: "official", label: "官方服务器" }, { value: "local", label: "自建服务" }]} />
      {mode === "local" && <>
        <Field label="服务地址" htmlFor="bot-api-url" hint="容器网络里的地址，例如 http://telegram-bot-api:8081。不要把这个端口开放到公网。">
          <input id="bot-api-url" className="input mono" value={url} onChange={event => { setUrl(event.target.value); setError(""); }} />
        </Field>
        <Field label="文件目录" htmlFor="bot-api-dir" hint="自建服务的工作目录在 Tessera 容器里的挂载路径，两个容器挂载同一个数据卷。">
          <input id="bot-api-dir" className="input mono" value={dir} onChange={event => { setDir(event.target.value); setError(""); }} />
        </Field>
      </>}
      <Notice tone="info">切换时机器人会先在原来的服务上退出登录。从自建服务换回官方服务器后，官方服务器约 10 分钟内不能登录，期间机器人收不到消息。</Notice>
      {error && <Notice tone="danger">{error}</Notice>}
    </form>
  </Modal>;
}
