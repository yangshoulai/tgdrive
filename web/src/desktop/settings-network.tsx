/** 设置：服务器连接、网络代理、平台账号。 */
import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FullPageLoading } from "../shell";
import { LoadingState, ConfirmDialog, Icon, Notice, Switch, formatDateTime, toast } from "../ui";
import { appSettings, reconnect, serverOrigin, useOnline, type PlatformLogin, type PlatformSite, type ProxyInput, type ProxySettings } from "./native";
import { Choice, type SectionProps } from "./settings-fields";

export function Network() {
  const [server, setServer] = useState<string | null>(null);
  const online = useOnline();
  useEffect(() => { void serverOrigin().then(setServer); }, []);
  return <>
    <div className="dk-settings-group">
      <div className="dk-setting">
        <span><strong>当前服务器</strong><small className="dk-settings-address">{server ?? "未设置"}</small></span>
        <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings?.changeServer().catch(reason => toast.error(api.errorMessage(reason, "无法打开连接设置")))}>编辑连接</button></span>
      </div>
      {server && <div className="dk-setting">
        <span><strong>连接状态</strong><small role="status"><Icon name={online ? "check" : "cloudOff"} size={13} /> {online ? "在线" : "无法访问服务器"}</small></span>
        {!online && <button type="button" className="dk-button" onClick={reconnect}>重试</button>}
      </div>}
    </div>
    <p className="dk-settings-description">服务器地址只用于这台电脑，修改后需要重新登录。网络代理在「网络代理」里设置。</p>
  </>;
}

const PLATFORMS: { site: PlatformSite; label: string; login: boolean }[] = [{ site: "x", label: "X", login: true }, { site: "youtube", label: "YouTube", login: false }];

const LOGIN_SOURCE: Record<PlatformLogin["source"], string> = { login: "已在应用内登录", saved: "已保存（来自下载任务）", import: "已导入 Cookie" };

/** 平台账号：本机解析 X、YouTube 需要登录时使用。X 可以在应用内登录；也可以导入 cookies.txt，或在下载任务里提供一次后自动记住。 */
export function PlatformsSection() {
  const bridge = appSettings?.platforms;
  const [list, setList] = useState<PlatformLogin[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const importing = useRef<PlatformSite>("x");
  const [clearing, setClearing] = useState<PlatformSite | null>(null);
  const [readError, setReadError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void bridge?.list().then(value => { if (active) setList(value); }).catch(() => { if (active) setReadError(true); });
    return () => { active = false; };
  }, [bridge, revision]);
  if (!bridge) return <p className="dk-settings-description">更新 {BRAND} 后可保存 X 和 YouTube 的登录信息。</p>;
  if (readError) return <Notice tone="warning" role="alert">无法读取本机的平台账号。
    <button type="button" className="link-button" onClick={() => { setReadError(false); setRevision(value => value + 1); }}>重试</button>
  </Notice>;
  if (!list) return <FullPageLoading label="正在读取平台账号" />;
  const run = async (key: string, task: () => Promise<PlatformLogin[]>, done?: (next: PlatformLogin[]) => void) => {
    setBusy(key);
    try { const next = await task(); setList(next); done?.(next); }
    catch (reason) { toast.error(api.errorMessage(reason, "操作失败")); }
    finally { setBusy(null); }
  };
  async function importFile(file: File) {
    if (file.size > 32768) { toast.error("cookies.txt 不能超过 32 KB"); return; }
    const site = importing.current;
    await run(`import:${site}`, async () => bridge!.save(site, await file.text()), () => toast.success("已保存登录 Cookie"));
  }
  return <>
    <p className="dk-settings-description">在本机下载需要登录的内容时，自动使用对应平台的账号。</p>
    <div className="dk-settings-group dk-platforms">
      {PLATFORMS.map(({ site, label, login }) => {
        const saved = list.find(item => item.site === site);
        return <div className="dk-setting" key={site}>
          <span>
            <strong className="dk-platform-name">{label}{saved && <Icon name="checkCircle" size={14} />}</strong>
            <small>{saved ? LOGIN_SOURCE[saved.source] : "未登录，仅可下载公开内容"}</small>
            {saved && <small className="dk-platform-time">{formatDateTime(saved.updated / 1000)} 更新</small>}
          </span>
          <span className="dk-setting-actions is-wide">
            {login && <button type="button" className="dk-button" disabled={Boolean(busy)} onClick={() => void run(`login:${site}`, () => bridge.login(site),
              next => { if (next.some(item => item.site === site && item.source === "login")) toast.success(`已登录 ${label}`); })}>{busy === `login:${site}` ? "正在登录…" : saved?.source === "login" ? "重新登录" : "在应用内登录"}</button>}
            <button type="button" className="dk-button" aria-label={`为 ${label} 导入 cookies.txt`} disabled={Boolean(busy)} onClick={() => { importing.current = site; picker.current?.click(); }}>
              {busy === `import:${site}` ? "正在导入…" : "导入 cookies.txt"}</button>
            {saved && <button type="button" className="dk-button is-ghost is-danger" disabled={Boolean(busy)} aria-label={`清除 ${label} 登录信息`} onClick={() => setClearing(site)}>清除</button>}
          </span>
        </div>;
      })}
    </div>
    <input ref={picker} type="file" accept=".txt,text/plain" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importFile(file); }} />
    <div className="dk-platform-notes">
      <p>登录信息在本机加密保存。本机解析时不会发给 {BRAND} 服务器。退出 {BRAND} 账号、更换服务器或登录失效时会清除。</p>
      <p>YouTube 可从抓取脚本接收登录信息，也可导入 cookies.txt。本机任务解析成功后会记住有效登录。</p>
    </div>
    {clearing && <ConfirmDialog title={`清除 ${clearing === "x" ? "X" : "YouTube"} 登录信息？`}
      description="只清除这台电脑上保存的登录信息。下次下载受限内容时需要重新登录或导入。" confirmLabel="清除"
      onClose={() => setClearing(null)} onConfirm={() => run(`clear:${clearing}`, () => bridge.clear(clearing), () => setClearing(null))} />}
  </>;
}

const PROXY_TYPES: [ProxyType, string][] = [["http", "HTTP"], ["https", "HTTPS"], ["socks5", "SOCKS5"]];

type ProxyType = "http" | "https" | "socks5";

type ProxyDraft = { enabled: boolean; fallback: "system" | "direct"; type: ProxyType; host: string; port: string; raw: string | null; bypass: string; username: string; password: string };

/** 把保存的代理规则拆成类型、主机和端口；规则复杂（多条、按协议分流）时原样保留在 raw 里。 */
function draftOf(value: ProxySettings): ProxyDraft {
  const base: ProxyDraft = { enabled: false, fallback: value.mode === "direct" ? "direct" : "system", type: "http", host: "", port: "", raw: null, bypass: "", username: "", password: "" };
  if (value.mode !== "fixed") return base;
  const match = /^(?:(https?|socks5?):\/\/)?(\[[^\]]+\]|[^:/\s;=,]+):(\d{1,5})\/?$/i.exec(value.rules.trim());
  const scheme = match?.[1]?.toLowerCase();
  return { ...base, enabled: true, bypass: value.bypass ?? "", username: value.username ?? "",
    ...(match ? { type: (scheme === "socks" ? "socks5" : scheme ?? "http") as ProxyType, host: match[2], port: match[3] } : { raw: value.rules }) };
}

/** 网络代理（§6）：开启后主进程的全部出站请求都走这个代理；保存前先用新设置测试能否连上服务器。 */
export function ProxySection({ settings, update }: SectionProps) {
  const bridge = appSettings?.proxy;
  const [saved, setSaved] = useState<ProxySettings | null>(null);
  const [draft, setDraft] = useState<ProxyDraft | null>(null);
  const magnetNetwork = settings.magnetNetwork ?? "proxy";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { void bridge?.get().then(value => { setSaved(value); setDraft(draftOf(value)); }).catch(() => setError("无法读取代理设置")); }, []);
  if (!bridge) return <>
    <p className="dk-settings-description">请在「服务器连接 → 编辑连接 → 高级网络」设置代理。更新 {BRAND} 后可在此设置。</p>
    <button type="button" className="dk-button" onClick={() => void appSettings?.changeServer()}>编辑连接</button>
  </>;
  if (!draft || !saved) return error ? <Notice tone="danger">{error}</Notice> : <LoadingState label="正在读取代理设置…" />;
  const set = (patch: Partial<ProxyDraft>) => { setDraft(current => current && { ...current, ...patch }); setError(""); };
  const original = draftOf(saved);
  const dirty = JSON.stringify({ ...draft, password: "" }) !== JSON.stringify({ ...original, password: "" }) || Boolean(draft.password);
  const hasPassword = saved.mode === "fixed" && saved.hasPassword && draft.username.trim() === (saved.username ?? "");
  async function save() {
    if (!draft) return;
    let value: ProxyInput;
    if (!draft.enabled) value = { mode: draft.fallback };
    else {
      const port = Number(draft.port);
      if (draft.raw === null && !draft.host.trim()) { setError("请填写代理服务器地址"); return; }
      if (draft.raw === null && !(Number.isInteger(port) && port >= 1 && port <= 65535)) { setError("端口须为 1–65535"); return; }
      if (draft.raw !== null && !draft.raw.trim()) { setError("请填写代理规则"); return; }
      const host = draft.host.trim().replace(/^[a-z0-9]+:\/\//i, "");
      value = { mode: "fixed", rules: draft.raw ?? `${draft.type}://${host}:${port}`, bypass: draft.bypass, username: draft.username, password: draft.password };
    }
    setBusy(true); setError("");
    try {
      const next = await bridge!.save(value);
      setSaved(next); setDraft(draftOf(next));
      toast.success(value.mode === "fixed" ? "已启用代理，连接测试通过" : "代理设置已保存");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败"); }
    finally { setBusy(false); }
  }
  return <>
    <p className="dk-settings-description">代理用于本机 {BRAND} 的所有连接，包括传输、下载任务和应用更新。保存前会测试服务器连接。</p>
    <div className="dk-settings-group">
      <Switch checked={draft.enabled} onChange={enabled => set({ enabled })} label="使用代理服务器" description="代理只用于这台电脑，账号密码加密保存在本机。" />
      {!draft.enabled && <Choice label="不使用代理服务器时" value={draft.fallback} options={[["system", "跟随系统设置"], ["direct", "直接连接"]]}
        description="使用系统代理时也会应用自动配置脚本。" onChange={fallback => set({ fallback })} />}
      {draft.enabled && <div className="dk-proxy-form">
        {draft.raw === null ? <>
          <label className="dk-proxy-field"><span>类型</span>
            <select className="input" value={draft.type} onChange={event => set({ type: event.target.value as ProxyType })}>{PROXY_TYPES.map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select></label>
          <label className="dk-proxy-field is-host"><span>服务器</span>
            <input className="input" value={draft.host} placeholder="127.0.0.1" autoComplete="off" spellCheck={false} onChange={event => set({ host: event.target.value })} /></label>
          <label className="dk-proxy-field"><span>端口</span>
            <input className="input" value={draft.port} placeholder="7890" inputMode="numeric" autoComplete="off" onChange={event => set({ port: event.target.value.replace(/\D/g, "").slice(0, 5) })} /></label>
        </> : <label className="dk-proxy-field is-wide"><span>代理规则</span>
          <input className="input" value={draft.raw} spellCheck={false} autoComplete="off" onChange={event => set({ raw: event.target.value })} />
          <small>以前在连接设置里填写的规则。<button type="button" className="link-button" onClick={() => set({ raw: null })}>改为填写服务器和端口</button></small></label>}
        <label className="dk-proxy-field is-wide"><span>不使用代理的地址（可选）</span>
          <input className="input" value={draft.bypass} placeholder="*.lan, 192.168.0.0/16" spellCheck={false} autoComplete="off" onChange={event => set({ bypass: event.target.value })} />
          <small>用逗号分隔，本机地址默认直连。{(magnetNetwork === "proxy") && "磁力下载始终经过代理，不受这个列表影响。"}</small></label>
        <label className="dk-proxy-field is-half"><span>账号（可选）</span>
          <input className="input" value={draft.username} autoComplete="off" spellCheck={false} onChange={event => set({ username: event.target.value })} /></label>
        <label className="dk-proxy-field is-half"><span>密码</span>
          <input className="input" type="password" value={draft.password} placeholder={hasPassword ? "已保存" : ""} autoComplete="new-password" disabled={!draft.username.trim()} onChange={event => set({ password: event.target.value })} /></label>
      </div>}
      {error && <Notice tone="danger">{error}</Notice>}
      {(dirty || busy) && <div className="dk-setting">
        <span><small>{busy ? "正在用新设置测试连接…" : "有未保存的修改"}</small></span>
        <span className="dk-setting-actions">
          <button type="button" className="dk-button" disabled={busy} onClick={() => { setDraft(original); setError(""); }}>放弃</button>
          <button type="button" className="dk-button is-primary" disabled={busy} onClick={() => void save()}>{busy ? "正在测试" : "保存"}</button>
        </span>
      </div>}
    </div>
    {<>
      <h2 className="dk-settings-subhead">磁力下载</h2>
      <div className="dk-settings-group">
        <Choice label="连接方式" value={magnetNetwork} options={[["proxy", "仅通过代理"], ["direct", "允许直接连接"]]}
          description={magnetNetwork === "proxy"
            ? "只经上面的代理连接 Tracker 和节点。没有可用代理时不会连接，也不会改用直连。经代理时只能使用 HTTP(S) Tracker 和链接里指定的节点。"
            : "直接连接节点，并可使用 DHT 和 UDP Tracker 查找节点。其他节点能看到你的 IP 地址。"}
          onChange={value => void update({ magnetNetwork: value })} />
      </div>
      <p className="dk-settings-description">更改代理或连接方式时，正在下载的磁力任务会断开并按新设置重新连接。经代理添加的任务不会改为直接连接。</p>
    </>}
  </>;
}
