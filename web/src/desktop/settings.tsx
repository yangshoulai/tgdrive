/**
 * 设置窗口（docs/desktop-client-design.md §5.5、§6）：独立窗口，同一个桌面页面加 ?window=settings，左侧分区导航。
 * 应用自己的设置经 preload 读写（主进程保存并通知全部窗口）；本机存储、下载与传输复用对应页面里的设置部分；
 * 账号和访问密钥使用同一套服务器端设置，在窗口中分开显示。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FullPageLoading } from "../shell";
import { Icon, LogoMark, Notice, Switch, toast, useDocumentTitle, type IconName } from "../ui";
import { AccountSettings } from "../user/account";
import { useAssistantConfig } from "../user/assistant-hooks";
import { KeysView } from "../user/keys";
import { PrivateSessionProvider, usePrivateAccess } from "../user/private-session";
import { QuickUnlockContext } from "../user/private-quick-unlock";
import { touchIdUnlock } from "./biometric";
import { StoreSettings, useStoreUsage } from "./local";
import { announceAccountChange, appSettings, biometricUnlock, onAccountChange, openAccountConversation, platform, reconnect, serverOrigin, onNativeCommand, useOnline, type AppSettings, type NotifyKind, type UpdateState } from "./native";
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

const SETTINGS_GROUPS: { label: string; items: { key: string; label: string; icon: IconName }[] }[] = [
  { label: "这台电脑", items: [
    { key: "general", label: "通用", icon: "settings" },
    { key: "appearance", label: "外观", icon: "palette" },
    { key: "notifications", label: "通知", icon: "chat" },
    { key: "storage", label: "本机存储", icon: "hardDrive" },
    { key: "transfers", label: "下载与传输", icon: "download" },
    { key: "network", label: "服务器连接", icon: "globe" },
  ] },
  { label: "Tessera 账号", items: [
    { key: "account", label: "账号", icon: "user" },
    { key: "keys", label: "访问密钥", icon: "key" },
    { key: "private", label: "私密空间", icon: "lock" },
  ] },
  { label: "应用", items: [{ key: "advanced", label: "帮助与关于", icon: "info" }] },
];
const SECTIONS = SETTINGS_GROUPS.flatMap(group => group.items);

export function SettingsApp() {
  const [session, setSession] = useState<api.Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [serverLocked, setServerLocked] = useState(false);
  const [section, setSection] = useState(() => SECTIONS.some(item => item.key === window.location.hash.slice(1)) ? window.location.hash.slice(1) : "general");
  const body = useRef<HTMLDivElement>(null);
  const { settings, update } = useAppSettings();
  useDensity();
  useDocumentTitle("设置");
  useEffect(() => onNativeCommand(command => { if (command.startsWith("settings:") && SECTIONS.some(item => item.key === command.slice(9))) setSection(command.slice(9)); }), []);
  useEffect(() => {
    let request: AbortController | undefined;
    const clear = () => {
      request?.abort();
      api.setCsrf("");
      setSession(null); setChecking(false); setServerLocked(false);
    };
    const refresh = () => {
      request?.abort();
      const { signal } = request = new AbortController();
      void api.restoreSession(signal).then(value => {
        if (!signal.aborted) { setSession(value); setServerLocked(value.unlocked === false); }
      }, reason => {
        if (!signal.aborted) setServerLocked(reason instanceof api.ApiError && reason.code === "locked");
      }).finally(() => { if (!signal.aborted) setChecking(false); });
    };
    const unsubscribe = onAccountChange(event => {
      if (event === "signed-out") clear();
      else refresh();
    });
    window.addEventListener("tgdrive:session-expired", clear);
    refresh();
    return () => { request?.abort(); unsubscribe(); window.removeEventListener("tgdrive:session-expired", clear); };
  }, []);
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0; }, [section]);
  if (!appSettings) return <div className="dk-blank"><Notice>请在 Tessera 桌面应用中打开设置。</Notice></div>;
  if (!settings) return <FullPageLoading label="正在读取设置" />;
  const current = SECTIONS.find(item => item.key === section)!;
  const locked = session?.unlocked === false || serverLocked;
  const updateProfile = (patch: Partial<api.Session>) => {
    setSession(current => current && { ...current, ...patch });
    announceAccountChange("profile-changed");
  };
  return <div className="dk-settings">
    <div className="dk-settings-titlebar dk-drag" aria-hidden="true">
      <Icon name="settings" size={16} /><span>设置</span>
    </div>
    <nav className="dk-settings-nav" aria-label="设置分区">
      <div className="dk-settings-nav-scroll">
        {SETTINGS_GROUPS.map(group => <section className="dk-settings-nav-group" key={group.label} aria-label={group.label}>
          <h2>{group.label}</h2>
          {group.items.map(item => <button key={item.key} type="button" className={`dk-nav-item${item.key === section ? " is-active" : ""}`}
            aria-current={item.key === section ? "page" : undefined} onClick={() => setSection(item.key)}><Icon name={item.icon} size={16} /><span>{item.label}</span></button>)}
        </section>)}
      </div>
    </nav>
    <main className="dk-settings-main" aria-labelledby="dk-settings-title">
      <div className="dk-settings-body" ref={body}>
        <div className="dk-settings-content" key={section}>
          <header className="dk-settings-head"><h1 id="dk-settings-title">{current.label}</h1></header>
          {section === "general" && <General settings={settings} update={update} />}
          {section === "appearance" && <Appearance settings={settings} update={update} />}
          {section === "notifications" && <Notifications settings={settings} update={update} />}
          {section === "storage" && (checking ? <FullPageLoading label="正在读取本机存储设置" /> : session ? <StorageSection /> : <SignedOut />)}
          {section === "transfers" && <TransfersSection />}
          {section === "network" && <Network />}
          {section === "private" && <PrivateSection settings={settings} update={update} signedIn={Boolean(session)} />}
          {section === "account" && (checking ? <FullPageLoading label="正在读取账号" />
            : session ? <QuickUnlockContext.Provider value={touchIdUnlock}><PrivateSessionProvider enabled={!locked}>
              <AccountSection session={session} onSessionChange={updateProfile} />
            </PrivateSessionProvider></QuickUnlockContext.Provider> : <SignedOut />)}
          {section === "keys" && (checking ? <FullPageLoading label="正在读取访问密钥" />
            : locked ? <Notice>服务器正在等待管理员解锁，解锁后可管理访问密钥。</Notice>
              : session ? <AccessKeysSection /> : <SignedOut />)}
          {section === "advanced" && <Advanced settings={settings} update={update} />}
        </div>
      </div>
    </main>
  </div>;
}

type SectionProps = { settings: AppSettings; update: ReturnType<typeof useAppSettings>["update"] };

function Choice<T extends string>({ label, description, value, options, onChange }: { label: string; description?: ReactNode; value: T; options: [T, string][]; onChange: (value: T) => void }) {
  const id = useId();
  return <div className="dk-setting">
    <span><label htmlFor={id}>{label}</label>{description && <small id={`${id}-hint`}>{description}</small>}</span>
    <select id={id} aria-describedby={description ? `${id}-hint` : undefined} value={value} onChange={event => onChange(event.target.value as T)}>{options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select>
  </div>;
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
    <div className="dk-settings-group">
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
    </div>
  </>;
}

function General({ settings, update }: SectionProps) {
  const tray = platform === "mac" ? "菜单栏" : "任务栏通知区域";
  return <div className="dk-settings-group">
    <Choice label="关闭窗口时" value={settings.closeToTray ? "tray" : "quit"} options={[["tray", `缩到${tray}`], ["quit", "退出 Tessera"]]}
      description={`缩到${tray}时，传输、播放与文件助手继续进行。`} onChange={value => void update({ closeToTray: value === "tray" })} />
    <Switch checked={settings.openAtLogin} onChange={value => void update({ openAtLogin: value })} label="开机时启动"
      description={`登录电脑后在后台启动，只出现在${tray}，继续未完成的上传与下载。`} />
    <Switch checked={settings.clipboardOffer} onChange={value => void update({ clipboardOffer: value })} label="提示从剪贴板离线下载"
      description="回到 Tessera 时提示下载新复制的网址。仅在本机检查，点击后才发送网址。" />
  </div>;
}

function Notifications({ settings, update }: SectionProps) {
  return <>
    <p className="dk-settings-description">Tessera 在后台运行时，可以通过系统通知提示你。</p>
    <div className="dk-settings-group">
      {NOTIFY.map(([kind, label, description]) => <Switch key={kind} checked={settings.notify[kind]} label={label} description={description}
        onChange={value => void update({ notify: { [kind]: value } })} />)}
    </div>
  </>;
}

const APPEARANCES: [AppSettings["appearance"], string][] = [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]];

function ThemePreview({ theme }: { theme: "light" | "dark" }) {
  return <span className="dk-theme-preview" data-theme={theme} aria-hidden="true">
    <span className="dk-theme-mini-title"><i /><i /><i /><b /></span>
    <span className="dk-theme-mini-main"><span className="dk-theme-mini-nav"><i /><i /><i /></span><span className="dk-theme-mini-list"><i /><i /><i /></span></span>
  </span>;
}

function Appearance({ settings, update }: SectionProps) {
  return <>
    <fieldset className="dk-theme-options">
      <legend>主题</legend>
      {APPEARANCES.map(([key, label]) => <label className="dk-theme-option" key={key}>
        <input type="radio" name="desktop-theme" value={key} checked={settings.appearance === key} onChange={() => void update({ appearance: key })} />
        <span className="dk-theme-swatch">
          {key !== "dark" && <ThemePreview theme="light" />}
          {key !== "light" && <ThemePreview theme="dark" />}
        </span>
        <span className="dk-theme-option-caption"><span>{label}</span><Icon name="check" size={14} /></span>
      </label>)}
    </fieldset>
    <div className="dk-settings-group">
      <Choice label="列表密度" value={settings.density} options={[["standard", "标准"], ["compact", "紧凑"]]}
        description="紧凑视图在同一屏内显示更多文件。" onChange={value => void update({ density: value })} />
      <div className="dk-density-preview" aria-hidden="true">
        <span><Icon name="folder" size={15} />项目资料</span><span><Icon name="fileText" size={15} />交付清单.md</span><span><Icon name="fileText" size={15} />会议纪要.md</span>
      </div>
    </div>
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
  const online = useOnline();
  useEffect(() => { void serverOrigin().then(setServer); }, []);
  return <>
    <div className="dk-settings-group">
      <div className="dk-setting">
        <span><strong>当前服务器</strong><small className="dk-settings-address">{server ?? "未设置"}</small></span>
        <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings?.changeServer().catch(reason => toast.error(api.errorMessage(reason, "无法打开连接设置")))}>编辑连接…</button></span>
      </div>
      {server && <div className="dk-setting">
        <span><strong>连接状态</strong><small role="status"><Icon name={online ? "check" : "cloudOff"} size={13} /> {online ? "在线" : "无法访问服务器"}</small></span>
        {!online && <button type="button" className="dk-button" onClick={reconnect}>重试</button>}
      </div>}
    </div>
    <p className="dk-settings-description">服务器地址和网络代理只用于这台电脑。修改服务器地址后需要重新登录。</p>
  </>;
}

function PrivateSection({ settings, update, signedIn }: SectionProps & { signedIn: boolean }) {
  const [status, setStatus] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const [enabling, setEnabling] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => void biometricUnlock?.status().then(setStatus).catch(() => setStatus({ supported: false, enabled: false }));
  useEffect(refresh, [signedIn]);
  async function enable() {
    setBusy(true);
    setError("");
    try {
      if (await biometricUnlock!.enable(password)) { toast.success("以后可以用 Touch ID 解锁私密空间"); setEnabling(false); }
      else setError("设备验证未完成，可以重试。");
      refresh();
    } catch (reason) { setError(api.errorMessage(reason, "无法启用 Touch ID")); }
    finally { setBusy(false); setPassword(""); }
  }
  async function disable() {
    setBusy(true);
    setError("");
    try { await biometricUnlock!.disable(); refresh(); }
    catch (reason) { setError(api.errorMessage(reason, "无法关闭 Touch ID")); }
    finally { setBusy(false); }
  }
  return <>
    <p className="dk-settings-description">以下设置只影响这台电脑。账号的闲置锁定时间可在账号设置中调整。</p>
    <div className="dk-settings-group">
      <Switch checked={settings.lockOnSleep} onChange={value => void update({ lockOnSleep: value })} label="锁屏或睡眠时锁定"
        description="电脑锁屏或睡眠时立即锁定私密空间；保存在本机的私密副本随即无法读取。" />
      {status?.supported && signedIn && <>
        <div className="dk-setting">
          <span><strong>用 Touch ID 解锁</strong><small>{status.enabled ? "已启用 · 退出账号或修改密码时自动关闭。" : "未启用 · 验证后，登录密码将加密存入这台电脑的钥匙串。"}</small></span>
          <button type="button" className="dk-button" disabled={busy || enabling} onClick={() => { if (status.enabled) void disable(); else { setError(""); setEnabling(true); } }}>
            {status.enabled ? "关闭" : "启用…"}
          </button>
        </div>
        {enabling && !status.enabled && <form className="dk-settings-inline-form" onSubmit={event => { event.preventDefault(); void enable(); }}>
          <label htmlFor="dk-touch-id-password">输入一次账号登录密码</label>
          <p>核对密码后，通过 Touch ID 验证即可启用。</p>
          <input id="dk-touch-id-password" className="input" type="password" autoFocus value={password} autoComplete="current-password" disabled={busy} onChange={event => setPassword(event.target.value)} />
          <div className="dk-setting-actions">
            <button type="button" className="dk-button" disabled={busy} onClick={() => { setEnabling(false); setError(""); setPassword(""); }}>取消</button>
            <button type="submit" className="dk-button is-primary" disabled={!password || busy}>{busy ? "正在验证…" : "验证并启用"}</button>
          </div>
        </form>}
        {error && <Notice tone="danger" role="alert">{error}</Notice>}
      </>}
    </div>
    {status && !status.supported && <p className="dk-settings-description">{platform === "mac" ? "这台 Mac 没有可用的 Touch ID。" : "这台电脑可使用登录密码解锁私密空间。"}</p>}
  </>;
}

function AccountSection({ session, onSessionChange }: { session: api.Session; onSessionChange: (patch: Partial<api.Session>) => void }) {
  const { config } = useAssistantConfig(session.unlocked !== false);
  const access = usePrivateAccess();
  const restorePrivate = useRef(access.restore);
  restorePrivate.current = access.restore;
  useEffect(() => {
    const refresh = () => restorePrivate.current();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  return <AccountSettings session={session} onSessionChange={onSessionChange} assistant={Boolean(config?.available)}
    onOpenConversation={openAccountConversation} layout="settings" />;
}

function AccessKeysSection() {
  const [bucketName, setBucketName] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api.me().then(value => { if (active) setBucketName(`user-${value.id}`); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return <KeysView bucketName={bucketName} layout="settings" />;
}

function Advanced({ settings, update }: SectionProps) {
  return <>
    <div className="dk-settings-about"><LogoMark size={32} /><span><strong>{BRAND} 桌面版</strong><small>{settings.version}</small></span></div>
    <Updates settings={settings} update={update} />
    <h2 className="dk-settings-subhead">排查问题</h2>
    <div className="dk-settings-group">
      <Switch checked={settings.hardwareAcceleration} onChange={value => void update({ hardwareAcceleration: value })} label="硬件加速"
        description="遇到画面闪烁、空白等显示问题时可以关闭。重新启动 Tessera 后生效。" />
      {appSettings?.exportDiagnostics && <div className="dk-setting">
        <span><strong>导出诊断信息</strong><small>应用日志与设置摘要，用于排查问题；不含 Cookie、密码和文件内容，用户目录显示为 ~。</small></span>
        <span className="dk-setting-actions"><button type="button" className="dk-button" onClick={() => void appSettings!.exportDiagnostics!().catch(reason => toast.error(reason instanceof Error ? reason.message : "导出失败"))}>导出…</button></span>
      </div>}
    </div>
    {appSettings?.reset && <>
      <h2 className="dk-settings-subhead">重置</h2>
      <div className="dk-settings-group">
        <div className="dk-setting">
          <span><strong>重置应用</strong><small>退出登录，删除这台电脑上的本机副本、传输记录和全部应用设置，然后重新启动。云端文件与已下载到文件夹的文件不受影响。</small></span>
          <span className="dk-setting-actions"><button type="button" className="dk-button is-danger" onClick={() => void appSettings!.reset!().catch(reason => toast.error(reason instanceof Error ? reason.message : "重置失败"))}>重置…</button></span>
        </div>
      </div>
    </>}
  </>;
}

function SignedOut() {
  return <Notice>登录后可以修改这些设置。</Notice>;
}
