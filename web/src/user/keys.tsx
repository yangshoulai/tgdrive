import { useId, useState, type FormEvent, type ReactNode } from "react";
import { useCursorPage } from "../pagination";
import { BRAND } from "../brand";
import { FolderPicker } from "./folders";
import * as api from "../api";

import { LoadingState, Badge, Button, ConfirmDialog, CopyField, EmptyState, Field, Icon, IconButton, KeyValue, Menu, Modal, Notice, PageHeader, Pagination, Panel, Segmented, SkeletonRows, copyText, formatDate, toast, useDocumentTitle } from "../ui";

/* ---------- 访问密钥 ---------- */

/** 与「可读写全部文件」不同的地方才说明。 */
function keyLimits(grants: api.ClientGrant[]) {
  const [grant] = grants;
  return grant ? [grant.perms === "ro" && "只读", grant.prefix && `仅 /${grant.prefix}`].filter(Boolean).join(" · ") : "";
}

/** embedded：放在设置的标签页里，不再显示页面标题，新建按钮移到密钥列表上。 */
export function KeysView({ bucketName, embedded = false, layout }: { bucketName: string | null; embedded?: boolean; layout?: "settings" }) {
  const id = useId();
  const settings = layout === "settings";
  const pagination = useCursorPage(api.userClientsPage);
  const clients = pagination.page?.clients ?? null;
  const load = pagination.reload;
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<(api.CreatedClient & { name: string }) | null>(null);
  const [disabling, setDisabling] = useState<{ client: string; key: string } | null>(null);
  const [deleting, setDeleting] = useState<{ client: string; key: string } | null>(null);
  useDocumentTitle(embedded || settings ? null : `访问密钥 · ${BRAND}`);

  const endpoint = api.s3Endpoint();
  const actualBucket = clients?.[0]?.grants[0]?.bucket_name ?? bucketName;
  const bucket = actualBucket ?? "你的存储桶";
  const connectionItems = [
    { label: "HTTP API", value: `${api.userSiteOrigin()}/api/v1`, copyLabel: "HTTP API 地址" },
    { label: "MCP 地址", value: `${api.userSiteOrigin()}/api/v1/mcp`, copyLabel: "MCP 地址" },
    { label: "S3 Endpoint", value: endpoint, copyLabel: "S3 Endpoint", placeholder: "管理员尚未设置此地址。" },
    { label: "存储桶", value: settings ? actualBucket : bucket, copyLabel: "存储桶名称", placeholder: "暂未获取到存储桶名称。" },
    { label: "区域", value: "us-east-1" },
  ];
  const createButton = <Button variant={settings ? "secondary" : "primary"} size="sm" icon="plus" onClick={() => setCreating(true)}>新建访问密钥</Button>;
  const keyCount = clients && clients.length > 0 && <Badge>{pagination.page?.total}</Badge>;
  const keyRows = clients?.flatMap(client => client.keys.map(key => {
    const active = key.status === "active" && client.status === "active";
    const limits = keyLimits(client.grants);
    const lastUsed = key.last_used_at ? formatDate(key.last_used_at) : "从未使用";
    const actions = <>
      <IconButton icon="copy" size="sm" label="复制 Access Key" onClick={() => void copyText(key.access_key_id, "已复制 Access Key")} />
      <Menu label={`${client.name} 的更多操作`} items={[
        ...(key.status === "active" ? [{ label: "禁用", icon: "lock" as const, onSelect: () => setDisabling({ client: client.name, key: key.access_key_id }) }] : []),
        { label: "删除", icon: "trash", danger: true, divider: key.status === "active", onSelect: () => setDeleting({ client: client.name, key: key.access_key_id }) },
      ]} />
    </>;
    return settings ? <li className="dk-setting" key={key.access_key_id}>
      <span>
        <strong className="dk-settings-key-name"><Icon name="key" size={15} />{client.name}</strong>
        <small className="dk-settings-key-meta"><code>{key.access_key_id}</code>{limits && <span>{limits}</span>}
          <span>{key.last_used_at ? `最近使用 ${lastUsed}` : lastUsed}</span></small>
      </span>
      <div className="dk-settings-key-actions"><span className={active ? "is-enabled" : undefined}>{active ? "已启用" : "已禁用"}</span>{actions}</div>
    </li> : <div key={key.access_key_id} role="row" className="data-row">
      <span role="cell" className="cell-strong">{client.name}{limits && <small className="keys-limits">{limits}</small>}</span>
      <span role="cell"><code className="mono">{key.access_key_id}</code></span>
      <span role="cell">{active ? <Badge tone="success" dot>启用</Badge> : <Badge dot>已禁用</Badge>}</span>
      <span role="cell" className="muted">{lastUsed}</span>
      <span role="cell" className="cell-actions">{actions}</span>
    </div>;
  }));
  let list: ReactNode;
  if (pagination.error) {
    list = settings ? <Notice tone="danger" className="dk-settings-key-status">
      <div className="dk-settings-key-feedback"><div><strong>访问密钥加载失败</strong><p>{pagination.error}</p></div><Button size="sm" onClick={() => void load()}>重试</Button></div>
    </Notice> : <EmptyState icon="alert" title="访问密钥加载失败" description={pagination.error} action={<Button onClick={() => void load()}>重试</Button>} />;
  } else if (clients === null) {
    list = settings ? <div className="dk-settings-key-loading"><LoadingState inline label="正在读取访问密钥…" /></div> : <SkeletonRows rows={3} />;
  } else if (clients.length === 0) {
    list = settings ? <p className="dk-settings-key-empty">还没有访问密钥。你可以为同步工具或脚本创建密钥。</p>
      : <EmptyState icon="key" title="还没有访问密钥" description="创建密钥后，就可以用命令行工具同步和备份文件。"
        action={<Button icon="plus" onClick={() => setCreating(true)}>新建访问密钥</Button>} />;
  } else if (settings) {
    list = <ul className="dk-settings-group dk-settings-key-list" aria-label="访问密钥">{keyRows}</ul>;
  } else {
    list = <div className="table-scroll"><div className="data-table keys-table" role="table" aria-label="访问密钥">
      <div className="data-row data-head" role="row">
        <span role="columnheader">名称</span><span role="columnheader">Access Key</span><span role="columnheader">状态</span><span role="columnheader">最近使用</span><span role="columnheader"><span className="sr-only">操作</span></span>
      </div>
      {keyRows}
    </div></div>;
  }
  return (
    <>
      {!embedded && !settings && <PageHeader title="访问密钥" description="供 rclone、AWS CLI 等工具或脚本访问你的文件，可以随时停用。"
        actions={<Button variant="primary" icon="plus" onClick={() => setCreating(true)}>新建访问密钥</Button>} />}
      {settings ? <>
        <section aria-labelledby={`${id}-keys`} className="dk-settings-key-section">
          <header className="dk-settings-key-heading"><h2 id={`${id}-keys`} className="dk-settings-subhead">已创建的密钥</h2>{createButton}</header>
          {list}
          <Pagination {...pagination} />
        </section>
        <section aria-labelledby={`${id}-connection`} className="dk-settings-key-section">
          <h2 id={`${id}-connection`} className="dk-settings-subhead">连接参数</h2>
          <dl className="dk-settings-group dk-settings-key-params">{connectionItems.map(({ label, value, copyLabel, placeholder }) => {
            const copyName = copyLabel ?? label;
            return <div key={label}>
              <dt>{label}</dt>
              <dd>{value ? <><code>{value}</code><IconButton icon="copy" size="sm" label={`复制${copyName}`} onClick={() => void copyText(value, `已复制${copyName}`)} /></> : <span className="muted">{placeholder}</span>}</dd>
            </div>;
          })}</dl>
        </section>
      </> : <div className="stack">
        <Panel title="连接信息" description="填进你的工具，写法见使用文档。">
          <KeyValue items={connectionItems.map(({label, value, copyLabel}) => [label, value ? copyLabel ? <CopyField value={value} label={copyLabel} /> : <code>{value}</code>
            : <span className="muted">管理员还没有设置这个地址，请联系管理员。</span>])} />
        </Panel>
        <Panel title="已创建的密钥" flush actions={<>{keyCount}{embedded && createButton}</>}>
          {list}
          <div className="panel-more"><Pagination {...pagination} /></div>
        </Panel>
      </div>}
      {creating && <CreateKeyDialog onClose={() => setCreating(false)} onCreated={value => { setCreating(false); setCreated(value); load(); }} />}
      {created && <SecretDialog created={created} endpoint={endpoint ?? "https://<S3 Endpoint>"} bucket={bucket} onClose={() => setCreated(null)} />}
      {deleting && <ConfirmDialog title={`删除「${deleting.client}」的密钥？`} description="使用该密钥的程序会立即失去访问权限，删除后无法恢复。如果只是暂时不用，可以选择“禁用”。" confirmLabel="删除密钥"
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          try { await api.deleteUserKey(deleting.key); toast.success("密钥已删除"); setDeleting(null); load(); }
          catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
        }} />}
      {disabling && <ConfirmDialog title={`禁用「${disabling.client}」的密钥？`} description="使用该密钥的程序会立即失去访问权限，禁用后无法重新启用。" confirmLabel="禁用密钥"
        onClose={() => setDisabling(null)}
        onConfirm={async () => {
          try { await api.disableUserKey(disabling.key); toast.success("密钥已禁用"); setDisabling(null); load(); }
          catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
        }} />}
    </>
  );
}

function CreateKeyDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (value: api.CreatedClient & { name: string }) => void }) {
  const [name, setName] = useState("");
  const [perms, setPerms] = useState<"rw" | "ro">("rw");
  const [limited, setLimited] = useState(false);
  const [folder, setFolder] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) { setError("请输入名称，方便以后识别这个密钥"); return; }
    setBusy(true);
    try { onCreated({ name: name.trim(), ...await api.createUserClient(name.trim(), perms, limited ? folder : "") }); }
    catch (reason) { setError(api.errorMessage(reason, "创建失败，请稍后重试")); }
    finally { setBusy(false); }
  }
  return (
    <Modal title="新建访问密钥" icon="key" onClose={onClose} size={limited ? "md" : "sm"}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" type="submit" form="key-form" loading={busy} disabled={limited && !folder}>创建</Button></>}>
      <form id="key-form" className="form" onSubmit={submit} noValidate>
        <Field label="名称" htmlFor="key-name" error={error} hint="例如设备或用途：NAS 备份、笔记本 rclone">
          <input id="key-name" className="input" value={name} onChange={event => { setName(event.target.value); setError(""); }} autoFocus />
        </Field>
        <Field label="权限" hint={perms === "ro" ? "只能查看和下载。给 AI 应用使用时选择只读。" : "可以上传、修改和删除文件。"}>
          <Segmented label="权限" value={perms} onChange={setPerms} options={[{ value: "rw", label: "读写" }, { value: "ro", label: "只读" }]} />
        </Field>
        <Field label="可访问的文件" hint={limited ? folder ? `只能访问 /${folder}` : "请选择一个文件夹" : undefined}>
          <Segmented label="可访问的文件" value={limited ? "folder" : "all"} onChange={value => setLimited(value === "folder")} options={[{ value: "all", label: "全部文件" }, { value: "folder", label: "指定文件夹" }]} />
        </Field>
        {limited && <FolderPicker value={folder} onChange={setFolder} creatable={false} />}
      </form>
    </Modal>
  );
}

function SecretDialog({ created, endpoint, bucket, onClose }: { created: api.CreatedClient & { name: string }; endpoint: string; bucket: string; onClose: () => void }) {
  const [example, setExample] = useState<"http" | "rclone" | "mcp">("http");
  const rclone = `[tessera]\ntype = s3\nprovider = Other\naccess_key_id = ${created.access_key_id}\nsecret_access_key = ${created.secret}\nendpoint = ${endpoint}\nforce_path_style = true`;
  const curl = `curl -u ${created.access_key_id}:${created.secret} \\\n  ${api.userSiteOrigin()}/api/v1/list`;
  const mcp = `claude mcp add --transport http tessera \\\n  ${api.userSiteOrigin()}/api/v1/mcp \\\n  --header "Authorization: Bearer ${created.access_key_id}:${created.secret}"`;
  const snippet = { http: curl, rclone, mcp }[example];
  return (
    <Modal title="保存你的 Secret Key" description={`「${created.name}」已创建。Secret Key 只显示这一次，关闭后无法再次查看。`} icon="alert" tone="warning" onClose={onClose}
      footer={<Button variant="primary" onClick={onClose}>我已安全保存</Button>}>
      <div className="form">
        <Field label="Access Key ID"><CopyField value={created.access_key_id} label="Access Key ID" /></Field>
        <Field label="Secret Access Key"><CopyField value={created.secret} label="Secret Access Key" secret copyMessage="已复制 Secret" /></Field>
        <Field label="使用示例" hint={{ http: "列出根目录文件；更多接口见使用文档的 API 参考。", rclone: `存储桶：${bucket}`, mcp: "让 Claude Code 等 AI 应用读取你的文件；其他应用的写法见使用文档。" }[example]}>
          <Segmented label="示例" value={example} onChange={setExample} options={[{ value: "http", label: "HTTP API" }, { value: "rclone", label: "rclone" }, { value: "mcp", label: "AI 应用（MCP）" }]} />
          <div className="code-block"><div className="code-block-bar"><span>{example === "rclone" ? "rclone.conf" : "Shell"}</span><button type="button" onClick={() => void copyText(snippet, "示例已复制")}><Icon name="copy" size={14} />复制</button></div><pre><code>{snippet.replace(created.secret, "•".repeat(12))}</code></pre></div>
        </Field>
      </div>
    </Modal>
  );
}
