/** 设置：文件助手可以查看的本机文件夹（docs/desktop-client-design.md §7.12），以及供其他 AI 应用读取的服务（docs/mcp-design.md）。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { FullPageLoading } from "../shell";
import { Icon, IconButton, Notice, Segmented, Switch, copyText, formatDate, toast } from "../ui";
import { assistantLocal, isMac, mcpService, type McpState } from "./native";

type Folder = { id: string; name: string; path: string; available: boolean };

export function AssistantSection({ session }: { session: api.Session }) {
  const { csrf_token: csrf, bucket_id: bucket } = session;
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const call = useCallback(<T,>(op: string, args: Record<string, unknown> = {}) => assistantLocal!({ csrf, bucket: bucket!, op, args }) as Promise<T>, [csrf, bucket]);
  const load = useCallback(() => call<Folder[]>("folders", { full: true }).then(value => { setFolders(value); setFailed(false); }).catch(() => setFailed(true)), [call]);
  useEffect(() => { void load(); }, [load]);
  if (failed) return <Notice tone="warning" role="alert">无法读取允许的文件夹，请确认应用已联网登录。
    <button type="button" className="link-button" onClick={() => void load()}>重试</button></Notice>;
  if (!folders) return <FullPageLoading label="正在读取设置" />;
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    try { await task(); await load(); } catch (reason) { toast.error(api.errorMessage(reason, "操作失败")); } finally { setBusy(false); }
  };
  return <>
    <p className="dk-settings-description">文件助手可以查看这些文件夹里的文件名、大小和修改时间，并按你的要求上传。它看不到文件内容，也不能改动或删除电脑上的文件。文件名会发送给管理员配置的模型服务。</p>
    <div className="dk-settings-group">
      <div className="dk-setting"><span><strong>允许查看的本机文件夹</strong><small>{folders.length ? `${folders.length} 个文件夹，包含其中的子文件夹` : "还没有允许任何文件夹"}</small></span>
        <button type="button" className="dk-button" disabled={busy} onClick={() => void run(() => call("folder_choose"))}><Icon name="plus" size={14} />添加文件夹</button></div>
      {folders.map(folder => <div className="dk-setting" key={folder.id}>
        <span><strong>{folder.name}</strong><small className={folder.available ? undefined : "tone-warning"}>{folder.available ? folder.path : `现在打不开：${folder.path}`}</small></span>
        <IconButton icon="x" size="sm" label={`不再允许查看 ${folder.name}`} disabled={busy} onClick={() => void run(() => call("folder_remove", { id: folder.id }))} />
      </div>)}
    </div>
    {mcpService && <OtherApps service={mcpService} />}
  </>;
}

type Client = "desktop" | "code" | "other";

/** 供其他 AI 应用读取的服务：默认关闭，打开后给出各应用的连接方式。 */
function OtherApps({ service }: { service: NonNullable<typeof mcpService> }) {
  const [state, setState] = useState<McpState | null>(null);
  const [client, setClient] = useState<Client>("desktop");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const read = () => { if (!document.hidden) void service.state().then(value => { if (alive) setState(value); }).catch(() => undefined); };
    read();
    // 「最近使用」随其他应用的调用变化。
    const timer = window.setInterval(read, 10_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [service]);
  if (!state) return null;
  const save = async (change: Parameters<typeof service.save>[0], done?: string) => {
    setBusy(true);
    try { setState(await service.save(change)); if (done) toast.success(done); }
    catch (reason) { toast.error(api.errorMessage(reason, "没能保存，请稍后重试")); } finally { setBusy(false); }
  };
  const stdio = { command: state.command, args: state.args, env: { ELECTRON_RUN_AS_NODE: "1" } }, bearer = `Bearer ${state.token}`;
  const quote = isMac ? "'" : '"';
  const guide: Record<Client, { file: string; text: string; hint: string }> = {
    desktop: { file: "claude_desktop_config.json", text: JSON.stringify({ mcpServers: { tessera: stdio } }, null, 2),
      hint: "在 Claude 桌面版打开「设置 → 开发者 → 编辑配置」，把内容合并进配置文件，然后重启 Claude。配置里没有密钥。" },
    code: { file: "终端", text: `claude mcp add --transport http tessera ${state.url} --header ${quote}Authorization: ${bearer}${quote}`, hint: "在终端运行一次。命令里有连接密钥，不要发给别人。" },
    other: { file: "mcp.json", text: JSON.stringify({ mcpServers: { tessera: { url: state.url, headers: { Authorization: bearer } } } }, null, 2),
      hint: "Cursor 等应用使用这种写法。只支持启动程序的应用，请用「Claude 桌面版」的配置。配置里有连接密钥，不要发给别人。" },
  };
  const { file, text, hint } = guide[client];
  return <>
    <h2 className="dk-settings-subhead">其他 AI 应用</h2>
    <p className="dk-settings-description">让这台电脑上的 Claude、Cursor 等支持 MCP 的应用查找和读取你的文件。它们只能读取，看不到私密空间。读到的内容会交给这些应用，并可能发送给它们使用的模型服务。</p>
    <div className="dk-settings-group">
      <Switch checked={state.enabled} disabled={busy} onChange={enabled => void save({ enabled })} label="允许其他 AI 应用读取"
        description={state.used ? `最近读取${state.used.source === "knowledge" ? "知识库" : state.used.source === "files" ? "文件" : ""}：自称「${state.used.name}」的应用，${formatDate(state.used.at / 1000)}`
          : state.enabled ? "Tessera 打开并登录时可用" : "先在下面选好可以读取的内容，再打开"} />
      <Switch checked={state.files} disabled={busy} onChange={files => void save({ files })} label="全部普通文件" description="云端的全部文件，不含私密空间，与上面允许查看的本机文件夹无关。可以按名称、类型和时间查找，读取文档、文本、图片、歌词与字幕" />
      <Switch checked={state.knowledge} disabled={busy} onChange={knowledge => void save({ knowledge })} label="知识库"
        description={state.bases ? `按内容检索 ${state.bases} 个知识库。是否询问，按每个知识库的助手授权设置` : "还没有可以使用的知识库。开启智能索引并新建知识库后即可检索"} />
      {state.enabled && !state.files && !state.knowledge && <Notice tone="info">没有选择可以读取的内容，其他应用连接后什么也读不到。</Notice>}
      {state.error && <Notice tone="warning" role="alert">{state.error}</Notice>}
    </div>
    {state.enabled && !state.error && <>
      <h2 className="dk-settings-subhead">连接方式</h2>
      <div className="dk-settings-group dk-mcp">
        <Segmented label="要连接的应用" value={client} onChange={setClient} options={[{ value: "desktop", label: "Claude 桌面版" }, { value: "code", label: "Claude Code" }, { value: "other", label: "其他应用" }]} />
        <div className="code-block"><div className="code-block-bar"><span>{file}</span><button type="button" onClick={() => void copyText(text, "已复制")}><Icon name="copy" size={14} />复制</button></div>
          <pre tabIndex={0}><code>{text.replaceAll(state.token, "•".repeat(12))}</code></pre></div>
        <p className="dk-settings-description">{hint}</p>
        <div className="dk-setting"><span><strong>连接密钥</strong><small>更换后，写有旧密钥的应用需要重新配置，Claude 桌面版不受影响</small></span>
          <button type="button" className="dk-button" disabled={busy} onClick={() => void save({ renew: true }, "已更换连接密钥")}>更换密钥</button></div>
      </div>
    </>}
  </>;
}
