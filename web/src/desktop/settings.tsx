/**
 * 设置窗口（docs/desktop-client-design.md §5.5、§6）：独立窗口，同一个桌面页面加 ?window=settings，左侧分区导航。
 * 应用自己的设置经 preload 读写（主进程保存并通知全部窗口）；本机存储、下载与传输复用对应页面里的设置部分；
 * 账号资料等服务器上的设置在主窗口的「账号」页修改。
 */
import { useEffect, useState, type ReactNode } from "react";
import * as api from "../api";
import { FullPageLoading, useSessionGuard } from "../shell";
import { Icon, Switch, toast, useDocumentTitle, type IconName } from "../ui";
import { StoreSettings, useStoreUsage } from "./local";
import { appSettings, biometricUnlock, platform, serverOrigin, onNativeCommand, type AppSettings, type NotifyKind, type UpdateState } from "./native";
import { DownloadSettings, UploadSettings, useTransferList } from "./transfers";

export const isSettingsWindow = new URLSearchParams(window.location.search).get("window") === "settings";

/** 读取并订阅应用设置；任一窗口修改后全部窗口收到最新值。 */
export function useAppSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  useEffect(() => {
    if (!appSettings) return;
    void appSettings.get().then(setSettings).catch(() => undefined);
    return appSettings.subscribe(setSettings);
  }, []);
  const update = async (patch: Parameters<NonNullable<typeof appSettings>["update"]>[0]) => {
    try { setSettings(await appSettings!.update(patch)); } catch (reason) { toast.error(reason instanceof Error ? reason.message : "设置失败"); }
  };
  return { settings, update };
}

/** 列表密度跟随设置（主窗口与设置窗口都应用）。 */
export function useDensity() {
  const { settings } = useAppSettings();
  useEffect(() => {
    if (settings) document.documentElement.dataset.density = settings.density;
  }, [settings?.density]);
}

const SECTIONS: { key: string; label: string; icon: IconName }[] = [
  { key: "general", label: "通用", icon: "settings" },
  { key: "appearance", label: "外观", icon: "palette" },
  { key: "storage", label: "本机存储", icon: "hardDrive" },
  { key: "transfers", label: "下载与传输", icon: "download" },
  { key: "network", label: "网络", icon: "globe" },
  { key: "private", label: "私密空间", icon: "lock" },
  { key: "account", label: "账号", icon: "user" },
  { key: "advanced", label: "高级", icon: "wrench" },
];

export function SettingsApp() {
  const { session, checking } = useSessionGuard(api.restoreSession);
  const [section, setSection] = useState(() => SECTIONS.some(item => item.key === window.location.hash.slice(1)) ? window.location.hash.slice(1) : "general");
  const { settings, update } = useAppSettings();
  useDensity();
  useDocumentTitle("设置");
  useEffect(() => onNativeCommand(command => { if (command.startsWith("settings:") && SECTIONS.some(item => item.key === command.slice(9))) setSection(command.slice(9)); }), []);
  if (checking || !settings) return <FullPageLoading label="正在读取设置" />;
  const current = SECTIONS.find(item => item.key === section)!;
  return <div className="dk-settings">
    <nav className="dk-settings-nav" aria-label="设置分区">
      <div className="dk-drag dk-settings-top" />
      {SECTIONS.map(item => <button key={item.key} type="button" className={item.key === section ? "is-active" : ""} aria-current={item.key === section ? "page" : undefined}
        onClick={() => setSection(item.key)}><Icon name={item.icon} size={15} />{item.label}</button>)}
    </nav>
    <main className="dk-settings-main">
      <header className="dk-drag dk-settings-head"><h1>{current.label}</h1></header>
      <div className="dk-settings-body">
        {section === "general" && <General settings={settings} update={update} />}
        {section === "appearance" && <Appearance settings={settings} update={update} />}
        {section === "storage" && (session ? <StorageSection /> : <SignedOut />)}
        {section === "transfers" && <TransfersSection />}
        {section === "network" && <Network />}
        {section === "private" && <PrivateSection settings={settings} update={update} signedIn={Boolean(session)} />}
        {section === "account" && <Account signedIn={Boolean(session)} />}
        {section === "advanced" && <Advanced settings={settings} update={update} />}
      </div>
    </main>
  </div>;
}

type SectionProps = { settings: AppSettings; update: ReturnType<typeof useAppSettings>["update"] };

function Choice<T extends string>({ label, description, value, options, onChange }: { label: string; description?: ReactNode; value: T; options: [T, string][]; onChange: (value: T) => void }) {
  return <label className="dk-setting">
    <span><strong>{label}</strong>{description && <small>{description}</small>}</span>
    <select value={value} onChange={event => onChange(event.target.value as T)}>{options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select>
  </label>;
}

const NOTIFY: [NotifyKind, string, string][] = [
  ["transfers", "上传、下载完成", "下载到文件夹或上传一批文件完成时"],
  ["offline", "离线下载完成", "服务器上的离线下载任务完成时"],
  ["failures", "任务失败", "上传、下载或离线下载失败时"],
  ["changes", "本机修改待上传", "用本机应用打开的文件保存了修改时"],
  ["assistant", "文件助手", "助手需要你确认，或长任务完成时"],
];

function Updates({ settings, update }: SectionProps) {
  const updates = appSettings?.updates;
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!updates) return;
    void updates.state().then(setState).catch(() => undefined);
    return updates.subscribe(setState);
  }, []);
  if (!updates) return null;
  const check = () => void updates.check().then(value => { if (value && !value.available && !value.error) toast.success(`已是最新版本（${settings.version}）`); }).catch(reason => toast.error(reason instanceof Error ? reason.message : "无法检查更新"));
  const install = state?.available && state.install?.version === state.available.version ? state.install : null;
  const status = state?.checking ? "正在检查…"
    : install?.phase === "downloading" ? `正在下载 ${install.version}（${install.percent}%）`
    : install?.phase === "ready" ? `${install.version} 已下载，重启后完成更新；也会在下次退出时自动安装`
    : install?.phase === "failed" || install?.phase === "manual" ? `有新版本 ${install.version} · ${install.error}`
    : state?.available ? `有新版本 ${state.available.version}` : state?.error ? state.error
    : state?.checkedAt ? `已是最新版本 · 检查于 ${new Date(state.checkedAt).toLocaleString("zh-CN", { hour12: false })}` : `当前版本 ${settings.version}`;
  const run = (action: () => Promise<unknown>) => void action().catch(reason => toast.error(reason instanceof Error ? reason.message : "更新失败"));
  return <>
    <h2 className="dk-settings-subhead">更新</h2>
    <Choice label="检查新版本" value={settings.updates} options={[["release", "正式版"], ["prerelease", "包含预发布版"], ["off", "不自动检查"]]}
      description="每天检查一次。有新版本时在后台下载，下载好后发通知，重启即可完成更新。" onChange={value => void update({ updates: value })} />
    <div className="dk-setting">
      <span><strong>Tessera 桌面版 {settings.version}</strong><small>{status}</small></span>
      <span className="dk-setting-actions">
        {install?.phase === "ready" && updates.install && <button type="button" className="dk-button is-primary" onClick={() => run(updates.install!)}>重启并更新</button>}
        {install?.phase === "failed" && updates.install && <button type="button" className="dk-button" onClick={() => run(updates.install!)}>重试</button>}
        {state?.available && (!install || install.phase === "failed" || install.phase === "manual") && <button type="button" className={`dk-button${install?.phase === "failed" ? "" : " is-primary"}`} onClick={() => void updates.open()}>打开下载页面</button>}
        <button type="button" className="dk-button" disabled={state?.checking} onClick={check}>检查更新</button>
      </span>
    </div>
  </>;
}

function General({ settings, update }: SectionProps) {
  const tray = platform === "mac" ? "菜单栏" : "任务栏通知区域";
  return <>
    <Choice label="关闭窗口时" value={settings.closeToTray ? "tray" : "quit"} options={[["tray", `缩到${tray}`], ["quit", "退出 Tessera"]]}
      description={`缩到${tray}时，传输、播放与文件助手继续进行。`} onChange={value => void update({ closeToTray: value === "tray" })} />
    <Switch checked={settings.openAtLogin} onChange={value => void update({ openAtLogin: value })} label="开机时启动"
      description={`登录电脑后在后台启动，只出现在${tray}，继续未完成的上传与下载。`} />
    <Switch checked={settings.clipboardOffer} onChange={value => void update({ clipboardOffer: value })} label="提示从剪贴板离线下载"
      description="回到 Tessera 时，剪贴板里有新复制的网址就提示添加离线下载。只在这台电脑上检查，不点击不会发送任何内容。" />
    <h2 className="dk-settings-subhead">通知</h2>
    <p className="dk-ins-hint">只在 Tessera 窗口不在前台时发送。</p>
    {NOTIFY.map(([kind, label, description]) => <Switch key={kind} checked={settings.notify[kind]} label={label} description={description}
      onChange={value => void update({ notify: { [kind]: value } })} />)}
    <Updates settings={settings} update={update} />
  </>;
}

function Appearance({ settings, update }: SectionProps) {
  return <>
    <Choice label="外观" value={settings.appearance} options={[["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]]} onChange={value => void update({ appearance: value })} />
    <Choice label="强调色" value={settings.accent} options={[["tessera", "Tessera 橙"], ["system", "跟随系统"]]}
      description="按钮、选中项与进度条使用的颜色。" onChange={value => void update({ accent: value })} />
    <Choice label="列表密度" value={settings.density} options={[["standard", "标准"], ["compact", "紧凑"]]}
      description="紧凑时文件列表每行更矮，一屏显示更多文件。" onChange={value => void update({ density: value })} />
  </>;
}

function StorageSection() {
  const { usage, setUsage } = useStoreUsage();
  if (!usage) return <span className="spinner" />;
  if (usage.signedOut) return <SignedOut />;
  return <div className="dk-settings-embed"><StoreSettings usage={usage} setUsage={setUsage} /></div>;
}

function TransfersSection() {
  const { list, setList } = useTransferList();
  if (!list) return <span className="spinner" />;
  return <div className="dk-settings-embed"><DownloadSettings list={list} setList={setList} /><UploadSettings list={list} setList={setList} /></div>;
}

function Network() {
  const [server, setServer] = useState<string | null>(null);
  useEffect(() => { void serverOrigin().then(setServer); }, []);
  return <>
    <div className="dk-setting">
      <span><strong>服务器地址</strong><small>{server ?? "未设置"}</small></span>
      <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings?.changeServer()}>更改服务器地址与代理…</button></span>
    </div>
    <p className="dk-ins-hint">在主窗口的连接页修改服务器地址与代理（跟随系统、不使用或手动）。更改服务器地址后，保存在本机的文件仍然可用。</p>
  </>;
}

function PrivateSection({ settings, update, signedIn }: SectionProps & { signedIn: boolean }) {
  const [status, setStatus] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const [enabling, setEnabling] = useState(false), [busy, setBusy] = useState(false);
  const refresh = () => void biometricUnlock?.status().then(setStatus).catch(() => setStatus({ supported: false, enabled: false }));
  useEffect(refresh, [signedIn]);
  async function enable() {
    setBusy(true);
    try { if (await biometricUnlock!.enable(password)) { toast.success("以后可以用 Touch ID 解锁私密空间"); setEnabling(false); setPassword(""); } refresh(); }
    catch (reason) { toast.error(reason instanceof Error ? reason.message : "无法启用"); }
    finally { setBusy(false); }
  }
  return <>
    <Switch checked={settings.lockOnSleep} onChange={value => void update({ lockOnSleep: value })} label="锁屏或睡眠时锁定"
      description="电脑锁屏或睡眠时立即锁定私密空间；保存在本机的私密副本随即无法读取。" />
    {status?.supported && signedIn && <>
      <Switch checked={status.enabled || enabling} label="用 Touch ID 解锁" description="登录密码加密保存在这台电脑的钥匙串里；退出登录或修改密码时自动删除。"
        onChange={value => { if (value) setEnabling(true); else { setEnabling(false); void biometricUnlock!.disable().then(refresh); } }} />
      {enabling && !status.enabled && <form className="dk-setting" onSubmit={event => { event.preventDefault(); void enable(); }}>
        <span><strong>输入一次账号登录密码</strong><small>核对密码后，通过 Touch ID 验证即可启用。</small></span>
        <span className="dk-setting-actions">
          <input className="input" type="password" autoFocus value={password} autoComplete="current-password" aria-label="账号登录密码" onChange={event => setPassword(event.target.value)} />
          <button type="submit" className="dk-button is-primary" disabled={!password || busy}>{busy ? "正在验证…" : "启用"}</button>
        </span>
      </form>}
    </>}
    {status && !status.supported && <p className="dk-ins-hint">{platform === "mac" ? "这台 Mac 没有可用的 Touch ID。" : "Windows Hello 解锁将在之后的版本提供，目前请用登录密码解锁。"}</p>}
    <p className="dk-ins-hint">闲置多久自动锁定，在「账号」的私密空间设置中调整。</p>
  </>;
}

function Account({ signedIn }: { signedIn: boolean }) {
  return <>
    <div className="dk-setting">
      <span><strong>账号资料、登录密码与私密空间</strong><small>这些设置保存在服务器上，在主窗口的账号页修改。</small></span>
      <span className="dk-setting-actions"><button type="button" className="dk-button" disabled={!signedIn} onClick={() => void appSettings?.mainCommand("go:account")}>打开账号设置</button></span>
    </div>
  </>;
}

function Advanced({ settings, update }: SectionProps) {
  return <>
    <Switch checked={settings.hardwareAcceleration} onChange={value => void update({ hardwareAcceleration: value })} label="硬件加速"
      description="遇到画面闪烁、空白等显示问题时可以关闭。重新启动 Tessera 后生效。" />
    {appSettings?.exportDiagnostics && <div className="dk-setting">
      <span><strong>导出诊断信息</strong><small>应用日志与设置摘要，用于排查问题；不含 Cookie、密码和文件内容，用户目录显示为 ~。</small></span>
      <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings!.exportDiagnostics!().catch(reason => toast.error(reason instanceof Error ? reason.message : "导出失败"))}>导出…</button></span>
    </div>}
    {appSettings?.reset && <div className="dk-setting">
      <span><strong>重置应用</strong><small>退出登录，删除这台电脑上的本机副本、传输记录和全部应用设置，然后重新启动。云端文件与已下载到文件夹的文件不受影响。</small></span>
      <span className="dk-setting-actions"><button type="button" className="dk-button is-danger" onClick={() => void appSettings!.reset!().catch(reason => toast.error(reason instanceof Error ? reason.message : "重置失败"))}>重置…</button></span>
    </div>}
    <div className="dk-setting"><span><strong>版本</strong><small>Tessera 桌面版 {settings.version}</small></span></div>
  </>;
}

function SignedOut() {
  return <p className="dk-ins-hint">登录后可以修改这些设置。</p>;
}
