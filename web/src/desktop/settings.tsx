/**
 * 设置窗口（docs/desktop-client-design.md §5.5、§6）：独立窗口，同一个桌面页面加 ?window=settings，左侧分区导航。
 * 应用自己的设置经 preload 读写（主进程保存并通知全部窗口）；本机存储、下载与传输复用对应页面里的设置部分；
 * 账号和访问密钥使用同一套服务器端设置，在窗口中分开显示。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FullPageLoading } from "../shell";
import { FILE_TYPES } from "./task-batch";
import { LoadingState, Checkbox, ConfirmDialog, Icon, LogoMark, Modal, Notice, Segmented, Switch, formatDateTime, toast, useDocumentTitle, type IconName } from "../ui";
import { FolderPicker } from "../user/folders";
import { AccountSettings } from "../user/account";
import { useAssistantConfig } from "../user/assistant-hooks";
import { KeysView } from "../user/keys";
import { PrivateSessionProvider, usePrivateAccess } from "../user/private-session";
import { QuickUnlockContext } from "../user/private-quick-unlock";
import { touchIdUnlock } from "./biometric";
import { TypeIcon } from "./file-icon";
import { IndexSettings } from "./smart-index";
import { SyncSettings } from "./sync";
import { folderSync, smartIndex, supportsIndexMetrics } from "./native";
import { PerformanceSection } from "./performance";
import { DiskPanel } from "./disk-space";
import { StoreSettings, useStoreUsage } from "./local";
import { localFetch, localStore, announceAccountChange, appSettings, biometricUnlock, onAccountChange, openAccountConversation, platform, reconnect, serverOrigin, onNativeCommand, useOnline, type AppSettings, type PlatformLogin, type PlatformSite, type ProxyInput, type ProxySettings, type NotifyKind, type UpdateState } from "./native";
import { DownloadSettings, TransferReadError, UploadSettings, useTransferList } from "./transfers";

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
function useDensityValue(density?: AppSettings["density"]) {
  useLayoutEffect(() => {
    if (density) document.documentElement.dataset.density = density;
  }, [density]);
}

export function useDensity() {
  const { settings } = useAppSettings();
  useDensityValue(settings?.density);
  return settings?.externalFolder;
}

const SETTINGS_GROUPS: { label: string; items: { key: string; label: string; icon: IconName }[] }[] = [
  { label: "这台电脑", items: [
    { key: "general", label: "通用", icon: "settings" },
    { key: "appearance", label: "外观", icon: "palette" },
    { key: "notifications", label: "通知", icon: "chat" },
    ...(smartIndex ? [{key:"index", label:"智能索引",icon:"search" as const}] : []),
    ...(folderSync ? [{ key: "sync", label: "文件夹同步", icon: "refresh" as const }] : []),
    { key: "storage", label: "本机存储", icon: "hardDrive" },
    { key: "transfers", label: "下载与传输", icon: "download" },
    { key: "network", label: "服务器连接", icon: "server" },
    { key: "proxy", label: "网络代理", icon: "globe" },
    { key: "platforms", label: "平台账号", icon: "at" },
    ...(appSettings?.imageHostAvailable ? [{ key: "image-host", label: "文件外链", icon: "link" as const }] : []),
  ] },
  { label: "Tessera 账号", items: [
    { key: "account", label: "账号", icon: "user" },
    { key: "keys", label: "访问密钥", icon: "key" },
    { key: "private", label: "私密空间", icon: "lock" },
  ] },
  { label: "应用", items: [...(appSettings?.performance ? [{ key: "performance", label: "性能与诊断", icon: "pulse" as const }] : []), { key: "advanced", label: "帮助与关于", icon: "info" }] },
];
const SECTIONS = SETTINGS_GROUPS.flatMap(group => group.items);

// 只索引静态标签，不搜索或保存用户输入、路径和账号值。第二列是可选的同义词。
const SEARCH_ITEMS: Record<string, [string, string?][]> = {
  general: [["关闭窗口时", "托盘 菜单栏 退出"], ["开机时启动", "自启动"], ["在状态栏显示 CPU 和内存占用", "资源用量"], ["提示下载剪贴板中的链接", "复制"]],
  appearance: [["主题", "深色 浅色 暗色 系统"], ["列表密度", "紧凑 行高"]],
  notifications: [["文件传输完成"], ["下载任务完成"], ["任务失败"], ["本机修改待上传"], ["文件助手"]],
  index: [["分析范围", "文件夹 搜索 正文"],["中文搜图", "模型 相似图片"],["资源限制", "线程 电池"],...(supportsIndexMetrics ? [["运行诊断","索引 核对 检索 重试 耗时"] as [string,string]] : [])],
  sync: [["启用文件夹同步", "双向 备份 电脑之间 目录"]],
  storage: [["预览时自动保存", "缓存 离线"], ["私密文件也保存到本机"], ["最多占用", "容量 上限"], ["下载连接数", "并发 分片"], ["存储位置", "搬移 路径"]],
  transfers: [["下载位置", "目录 路径"], ["每次询问保存位置"], ["下载限速", "速度"], ["上传限速", "速度"], ["有任务时阻止电脑睡眠", "休眠"]],
  "image-host": [["外链目录", "剪贴板 图床"], ["记录类型", "图片 视频 文档 压缩包 音频 代码"], ["记录数量"], ["记录剪贴板", "最近复制"], ["链接格式"]],
  network: [["当前服务器", "编辑连接 地址"], ["连接状态", "重连"]],
  proxy: [["使用代理服务器", "代理端口 SOCKS HTTP PAC"]],
  account: [["登录方式", "邮箱 密码"], ["通行密钥", "passkey"], ["私密空间", "自动锁定时间"], ["Telegram", "机器人 绑定"]],
  private: [["锁屏或睡眠时锁定", "休眠"]],
  performance: [["内存趋势", "释放 内存明细 CPU"], ["高级诊断", "P95 延迟 卡顿 封面 读取 预览"]],
  advanced: [["硬件加速", "GPU 显卡"], ["重置应用", "清空数据 卸载 删除索引 模型"]],
};

function searchSettings(query: string, settings: AppSettings) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return SECTIONS.flatMap(section => {
    const items: [string, string?][] = [[section.label], ...(SEARCH_ITEMS[section.key] ?? [])];
    if (section.key === "private" && settings.biometricSupported) items.push(["用 Touch ID 解锁", "指纹"]);
    if (section.key === "storage" && localStore?.disk) items.push(["本机占用", "清理 日志 临时文件 缓存"]);
    if (section.key === "platforms") items[0][1] = "YouTube X Cookies";
    if (section.key === "keys") items[0][1] = "S3 API";
    if (section.key === "account") items[0][1] = "头像 昵称";
    if (section.key === "advanced" && appSettings?.updates) items.push(["检查新版本", "更新"]);
    if (section.key === (appSettings?.performance ? "performance" : "advanced") && appSettings?.exportDiagnostics)
      items.push(["导出诊断信息", "日志"]);
    return items.filter(([label, aliases]) => {
      const haystack = [section.label, label, aliases].join(" ").toLowerCase();
      return words.every(word => haystack.includes(word));
    }).map(([label]) => ({ section, label }));
  });
}

export function SettingsApp() {
  const [session, setSession] = useState<api.Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [serverLocked, setServerLocked] = useState(false);
  const [section, setSection] = useState(() => SECTIONS.some(item => item.key === window.location.hash.slice(1)) ? window.location.hash.slice(1) : "general");
  const body = useRef<HTMLDivElement>(null);
  const { settings, update } = useAppSettings();
  useDensityValue(settings?.density);
  const nav = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<{ label: string } | null>(null);
  useLayoutEffect(() => {
    if (query && nav.current) nav.current.scrollTop = 0;
  }, [query]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" || document.querySelector(".modal-backdrop")) return;
      event.preventDefault(); search.current?.focus(); search.current?.select();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  useLayoutEffect(() => {
    const root = body.current;
    if (!root || !target) return;
    let row: HTMLElement | null = null;
    const locate = () => {
      const labels = root.querySelectorAll<HTMLElement>("h1,h2,legend,summary,.switch-label,.dk-setting strong,.dk-setting label,.dk-disk-head strong,.dk-settings-head button");
      const label = Array.from(labels).find(el => el.textContent?.trim() === target.label);
      if (!label) return;
      observer.disconnect();
      row = label.closest<HTMLElement>(".switch-row,.dk-setting,.dk-theme-options,.dk-disk-head,.dk-perf-top") ?? label;
      if (label.tagName === "SUMMARY" && label.parentElement instanceof HTMLDetailsElement) {
        label.parentElement.open = true;
      }
      row.classList.add("is-search-hit");
      row.scrollIntoView({ block: "nearest" });
    };
    const observer = new MutationObserver(locate);
    observer.observe(root, { childList: true, subtree: true });
    locate();
    const timer = window.setTimeout(() => setTarget(null), 3000);
    return () => { observer.disconnect(); window.clearTimeout(timer); row?.classList.remove("is-search-hit"); };
  }, [target]);
  useDocumentTitle("设置");
  // 窗口常驻（外壳 v32）：每次打开（settings:shown）重新挂载当前分区以读取最新数据，并回到顶部。
  const [shown, setShown] = useState(0);
  useEffect(() => onNativeCommand(command => {
    if (command.startsWith("settings:")) { setQuery(""); setTarget(null); }
    if (command === "settings:shown") { setShown(value => value + 1); body.current?.scrollTo({ top: 0 }); return; }
    if (command.startsWith("settings:") && SECTIONS.some(item => item.key === command.slice(9))) setSection(command.slice(9));
  }), []);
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
  useLayoutEffect(() => {
    if (!target && body.current) body.current.scrollTop = 0;
    // 从主窗口直接打开分区时，定位左侧当前项，不移动右侧表单的输入焦点。
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [section, shown, settings?.density]);
  if (!appSettings) return <div className="dk-blank"><Notice>请在 Tessera 桌面应用中打开设置。</Notice></div>;
  if (!settings) return <FullPageLoading label="正在读取设置" />;
  const results = query.trim() ? searchSettings(query, settings) : null;
  const choose = (result: NonNullable<typeof results>[number]) => {
    setQuery(""); setSection(result.section.key); setTarget({ label: result.label });
    search.current?.focus();
  };
  const current = SECTIONS.find(item => item.key === section)!;
  const locked = session?.unlocked === false || serverLocked;
  const updateProfile = (patch: Partial<api.Session>) => {
    setSession(current => current && { ...current, ...patch });
    announceAccountChange("profile-changed");
  };
  return <div className="dk-settings">
    <div className="dk-settings-titlebar dk-drag">
      <Icon name="settings" size={16} /><span>设置</span>
      <label className="dk-settings-search"><Icon name="search" size={14} />
        <input ref={search} type="search" aria-label="搜索设置" placeholder="搜索设置" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { event.preventDefault(); setQuery(""); }
            if (event.key === "Enter" && results?.length) { event.preventDefault(); choose(results[0]); }
            if (event.key === "ArrowDown" && results?.length) { event.preventDefault(); nav.current?.querySelector("button")?.focus(); }
          }} />
      </label>
    </div>
    <nav className="dk-settings-nav" aria-label="设置分区">
      <div className="dk-settings-nav-scroll" ref={nav}>
        {results ? <div className="dk-setting-results" onKeyDown={event => {
          if (event.key === "Escape") { setQuery(""); search.current?.focus(); return; }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
          const next = buttons.indexOf(event.target as HTMLButtonElement) + (event.key === "ArrowUp" ? -1 : 1);
          if (next < 0) search.current?.focus(); else buttons[next]?.focus();
        }}>
          <p role="status">{results.length ? `${results.length} 项匹配` : "没有匹配的设置"}</p>
          {results.map(result => <button key={result.section.key + result.label} type="button" onClick={() => choose(result)}>
            <span>{result.label}</span>{result.label !== result.section.label && <small>{result.section.label}</small>}
          </button>)}
        </div> : SETTINGS_GROUPS.map(group => <section className="dk-settings-nav-group" key={group.label} aria-label={group.label}>
          <h2>{group.label}</h2>
          {group.items.map(item => <button key={item.key} type="button" className={`dk-nav-item${item.key === section ? " is-active" : ""}`}
            aria-current={item.key === section ? "page" : undefined} onClick={() => { setTarget(null); setSection(item.key); }}><Icon name={item.icon} size={16} /><span>{item.label}</span></button>)}
        </section>)}
      </div>
    </nav>
    <main className="dk-settings-main" aria-labelledby="dk-settings-title">
      <div className="dk-settings-body" ref={body}>
        <div className="dk-settings-content" key={`${section}:${shown}`}>
          <header className="dk-settings-head">
            <h1 id="dk-settings-title">{current.label}</h1>
            {appSettings.exportDiagnostics && section === (appSettings.performance ? "performance" : "advanced") && <DiagnosticsButton />}
          </header>
          {section === "index" && (session?.unlocked ? <IndexSettings session={session} /> : <SignedOut />)}
          {section === "sync" && <SyncSettings />}
          {section === "performance" && <PerformanceSection memoryEnabled={settings.showResourceUsage !== false} />}
          {section === "general" && <General settings={settings} update={update} />}
          {section === "appearance" && <Appearance settings={settings} update={update} />}
          {section === "notifications" && <Notifications settings={settings} update={update} />}
          {section === "storage" && (checking ? <FullPageLoading label="正在读取本机存储设置" /> : session ? <StorageSection key={session.bucket_id} onIndex={() => setSection("index")} /> : <SignedOut />)}
          {section === "transfers" && <TransfersSection />}
          {section === "network" && <Network />}
          {section === "image-host" && <ImageHostSection key={session?.bucket_id} signedIn={!!session && !locked} settings={settings} update={update} />}
          {section === "proxy" && <ProxySection settings={settings} update={update} />}
          {section === "platforms" && <PlatformsSection />}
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
  ["transfers", "文件传输完成", "文件已上传或下载到本机文件夹"],
  ["offline", "下载任务完成", "本机或服务器已完成链接下载"],
  ["failures", "任务失败", "文件传输或下载任务失败"],
  ["changes", "本机修改待上传", "在本机应用中保存修改后提醒上传"],
  ["assistant", "文件助手", "操作需要确认或长任务已完成"],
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
    : state?.checkedAt ? `已是最新版本 · 检查于 ${new Date(state.checkedAt).toLocaleString("zh-CN", { hour12: false })}` : "尚未检查";
  const run = (action: () => Promise<unknown>) => void action().catch(reason => toast.error(reason instanceof Error ? reason.message : "更新失败"));
  return <>
    <h2 className="dk-settings-subhead">更新</h2>
    <div className="dk-settings-group">
      <Choice label="检查新版本" value={settings.updates} options={[["release", "正式版"], ["prerelease", "包含预发布版"], ["off", "不自动检查"]]}
        description={settings.updates === "off" ? "只在点击「检查更新」时检查新版本。" : "每天自动检查，下载完成后通知你重启更新。"} onChange={value => void update({ updates: value })} />
      <div className="dk-setting">
        <span><strong>更新状态</strong><small>{status}</small></span>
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
  const tray = platform === "mac" ? "菜单栏" : "系统托盘";
  return <div className="dk-settings-group">
    <Choice label="关闭窗口时" value={settings.closeToTray ? "tray" : "quit"} options={[["tray", `缩到${tray}`], ["quit", "退出 Tessera"]]}
      description={settings.closeToTray ? "传输、播放和文件助手继续在后台运行。" : "关闭主窗口时退出应用，本机传输暂停。"} onChange={value => void update({ closeToTray: value === "tray" })} />
    <Switch checked={settings.openAtLogin} onChange={value => void update({ openAtLogin: value })} label="开机时启动"
      description="登录电脑后在后台启动，继续未完成的传输。" />
    {appSettings?.resourceUsage && <Switch checked={settings.showResourceUsage !== false}
      onChange={value => void update({ showResourceUsage: value })} label="在状态栏显示 CPU 和内存占用"
      description="显示 Tessera 各进程的合计用量。窗口隐藏时暂停刷新。" />}
    <Switch checked={settings.clipboardOffer} onChange={value => void update({ clipboardOffer: value })} label="提示下载剪贴板中的链接"
      description="返回应用时在本机检查链接，点击提示后才添加下载。" />
  </div>;
}

function ImageHostSection({ settings, update, signedIn }: SectionProps & { signedIn: boolean }) {
  const host = settings.imageHost;
  const types = host.types;
  const [picker, setPicker] = useState(false);
  const [folder, setFolder] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState<api.FileItem | null>(null);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(String(host.maxItems));
  useEffect(() => setLimit(String(host.maxItems)), [host.maxItems]);
  // 外链默认只提供直链：一条外链泄露时，别人不能借同一个令牌打开分享页浏览整个目录（含其他剪贴板截图）。
  const [directOnly, setDirectOnly] = useState(true);
  const [browsable, setBrowsable] = useState(false);
  useEffect(() => {
    setBrowsable(false);
    if (!signedIn || !host.folder || !host.shareToken) return;
    const controller = new AbortController();
    void api.fileInfo(host.folder, controller.signal)
      .then(info => setBrowsable(info.public_token === host.shareToken && info.public_browse !== false)).catch(() => undefined);
    return () => controller.abort();
  }, [signedIn, host.folder, host.shareToken]);
  // 选中已公开且可浏览的目录时提示：勾选「仅直链」会让原分享页不再列出文件。
  const [sharedFolder, setSharedFolder] = useState(false);
  useEffect(() => {
    setSharedFolder(false);
    if (!picker || !ready || !folder || !signedIn) return;
    const controller = new AbortController();
    void api.fileInfo(folder, controller.signal)
      .then(info => setSharedFolder(Boolean(info.public_token) && info.public_browse !== false)).catch(() => undefined);
    return () => controller.abort();
  }, [picker, ready, folder, signedIn]);
  async function restrict() {
    if (!host.folder || busy) return;
    setBusy(true);
    try {
      await api.setPublic([host.folder], true, { browse: false });
      setBrowsable(false);
      toast.success("外链目录已改为仅直链，已复制的外链继续可用");
    } catch (reason) { toast.error(api.errorMessage(reason, "无法更改目录分享，请重试")); }
    finally { setBusy(false); }
  }
  const set = (patch: Partial<typeof host>) => void update({ imageHost: patch });
  const change = (path: string) => { setReady(false); setFolder(path); setError(""); };
  async function enable(confirmed?: api.FileItem) {
    if (!folder || !ready || busy || !signedIn || folder.startsWith(".tgdrive/")) return;
    setBusy(true); setError(""); setWarning(null);
    try {
      // 重复开启保留原密码。只在用户确认后提交需要变更的字段。
      const options: api.ShareOptions = {};
      if (confirmed?.public_has_password) options.password = null;
      if (confirmed?.public_expires_at && confirmed.public_expires_at <= Date.now() / 1000) options.expires_at = null;
      if (directOnly) options.browse = false;
      const result = await api.setPublic([folder], true, options);
      const shared = result.objects.find(item => item.key === folder);
      if (!shared?.public_token) throw new Error("未能确认目录分享状态");
      if (shared.public_has_password || (shared.public_expires_at && shared.public_expires_at <= Date.now() / 1000)) {
        setWarning(shared);
        return;
      }
      await appSettings!.update({ imageHost: { folder, shareToken: shared.public_token } });
      setPicker(false);
      toast.success("已设置外链目录");
    } catch (reason) { setError(api.errorMessage(reason, "设置文件外链失败，请重试")); }
    finally { setBusy(false); }
  }
  const expired = !!warning?.public_expires_at && warning.public_expires_at <= Date.now() / 1000;
  return <>
    <div className="dk-settings-group dk-host">
      <div className="dk-setting">
        <span><strong>外链目录</strong><small className="dk-host-folder"><Icon name="folder" size={14} />{host.folder ? api.privatePathLabel(host.folder) : "尚未选择"}</small></span>
        <button type="button" className="dk-button is-primary" onClick={() => { change(host.folder || ""); setPicker(true); }}>{host.folder ? "更换目录" : "选择目录"}</button>
      </div>
      {browsable && <div className="dk-setting">
        <span><strong>目录可被浏览</strong><small>持任意一条外链的人都能打开分享页，看到这个目录里的全部文件。</small></span>
        <button type="button" className="dk-button" disabled={busy} onClick={() => void restrict()}>改为仅直链</button>
      </div>}
      <div className="dk-setting"><span><strong>链接格式</strong><small>上传成功后自动复制到剪贴板</small></span>
        <Segmented label="链接格式" disabled={!signedIn} showLabels value={host.linkFormat} options={[{ value: "direct", label: "直链" }, { value: "markdown", label: "Markdown" }]}
          onChange={value => set({ linkFormat: value })} /></div>
    </div>
    <h2 className="dk-settings-subhead">{platform === "mac" ? "菜单栏" : "系统托盘"}记录</h2>
    <div className="dk-settings-group dk-host">
      <Switch checked={host.monitor} disabled={!signedIn} onChange={monitor => set({ monitor })} label="记录剪贴板"
        description="仅在本机保留图片和文件，点选才上传。锁屏或退出时清空。" />
      {types && <div className="dk-setting dk-host-types">
        <span><strong id="host-types-label">记录类型</strong>
          <small>{types.length ? "取消勾选会移除该类型的剪贴板记录，已上传文件不受影响。" : "未选择类型，暂停记录。"}</small></span>
        <div role="group" aria-labelledby="host-types-label">
          {Object.entries(FILE_TYPES).map(([type, label]) => <label key={type}>
            <Checkbox label={label} checked={types.includes(type)} disabled={!signedIn}
              onChange={checked => set({ types: checked ? [...types, type] : types.filter(t => t !== type) })} />{label}
          </label>)}
        </div>
      </div>}
      <div className="dk-setting"><span><label htmlFor="host-limit">记录数量</label><small>两份列表分别保留，最多 500 条</small></span>
        <span className="dk-host-count"><input id="host-limit" disabled={!signedIn} className="input" type="number" min={1} max={500} value={limit}
          onChange={e => setLimit(e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
          onBlur={() => {
            const n = Number(limit);
            if (Number.isInteger(n) && n >= 1 && n <= 500 && n !== host.maxItems) set({ maxItems: n });
            else setLimit(String(host.maxItems));
          }} />条</span>
      </div>
    </div>
    <p className="dk-settings-description dk-host-note"><Icon name="info" size={14} />{signedIn
      ? "在「文件外链 → 最近复制」中点选上传。标有「✓ 已上传」的项目点击即可复制外链。" : "登录后可选择云端目录、记录剪贴板和上传文件。"}</p>
    {picker && <Modal title="选择外链目录" icon="folder" className="dk-host-picker" dismissible={!busy} onClose={() => setPicker(false)}
      footer={<><button type="button" className="dk-button is-ghost" disabled={busy} onClick={() => setPicker(false)}>取消</button>
        {signedIn && <button type="button" className="dk-button is-primary" disabled={!folder || !ready || busy} onClick={() => void enable()}>
          {busy ? "正在设置…" : "分享并使用此目录"}</button>}</>}>
      {signedIn ? <>
        <fieldset className="dk-host-browser" disabled={busy}><FolderPicker value={folder} onChange={change} onReady={setReady} /></fieldset>
        <label className="dk-host-direct"><Checkbox label="仅提供直链" checked={directOnly} onChange={setDirectOnly} />
          <span><strong>仅提供直链（推荐）</strong><small>访客只能打开收到的链接，不能浏览目录里的其他文件。</small></span></label>
        {directOnly && sharedFolder && <Notice tone="warning">这个目录已经公开分享。继续后，原分享页将不再列出文件，已发出的文件直链不受影响。</Notice>}
        <p className="dk-host-note"><Icon name="globe" size={15} />{directOnly ? "目录以公开分享的方式提供外链。建议新建专用文件夹。"
          : "持任意一条外链的人都可以浏览整个目录，包括子目录和以后新增的文件。建议新建专用文件夹。"}</p>
        {error && <Notice tone="danger">{error}</Notice>}
      </> : <div className="dk-host-empty"><Icon name="folder" size={32} /><strong>登录后选择外链目录</strong>
        <span>请先在主窗口连接服务器并登录。</span><button className="dk-button" onClick={() => { setPicker(false); void appSettings?.mainCommand("go:files"); }}>打开主窗口</button></div>}
    </Modal>}
    {warning && <ConfirmDialog title={warning.public_has_password ? "移除分享密码？" : "分享已过期"}
      description={<>「{warning.key}」{warning.public_has_password ? "已设置访问密码。" : ""}{expired ? "继续将把分享改为永久有效。" : ""}继续后，持有原链接的人无需密码即可{directOnly ? "访问目录中的文件" : "访问目录和子目录中的所有文件"}。</>}
      confirmLabel={warning.public_has_password ? "移除密码并使用" : "永久分享并使用"} cancelLabel="换一个目录"
      onConfirm={() => enable(warning)} onClose={() => { setWarning(null); change(""); }} />}
  </>;
}

function Notifications({ settings, update }: SectionProps) {
  return <>
    <p className="dk-settings-description">选择在后台运行时接收的系统通知。</p>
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
      <div className="dk-setting dk-density-choice">
        <span><strong>列表密度</strong><small>下方预览与文件列表使用相同行高。</small></span>
        <Segmented label="列表密度" value={settings.density} showLabels
          options={[{ value: "standard", label: "标准" }, { value: "compact", label: "紧凑" }]}
          onChange={density => void update({ density })} />
      </div>
      <div className="dk-density-preview" aria-hidden="true">
        <span><TypeIcon kind="folder" />项目资料</span>
        <span><TypeIcon kind="pdf" />项目计划.pdf</span>
        <span><TypeIcon kind="text" />会议纪要.md</span>
      </div>
    </div>
  </>;
}

function StorageSection({ onIndex }: { onIndex: () => void }) {
  const { usage, setUsage } = useStoreUsage(true);
  if (!usage) return <LoadingState label="正在读取本机存储…" />;
  if (usage.signedOut) return <SignedOut />;
  return <div className="dk-settings-embed">
    {localStore?.disk && <DiskPanel free={usage.freeBytes} onIndex={onIndex} refreshUsage={() => void localStore!.usage(true).then(setUsage).catch(() => undefined)} />}
    <StoreSettings usage={usage} setUsage={setUsage} />
  </div>;
}

function TransfersSection() {
  const { list, setList, failed, retry } = useTransferList(false);
  if (failed) return <TransferReadError retry={retry} />;
  if (!list) return <LoadingState label="正在读取传输设置…" />;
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
function PlatformsSection() {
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
function ProxySection({ settings, update }: SectionProps) {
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
          <small>用逗号分隔，本机地址默认直连。{localFetch?.magnet && magnetNetwork === "proxy" && "磁力下载始终经过代理，不受这个列表影响。"}</small></label>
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
    {localFetch?.magnet && <>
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
      if (await biometricUnlock!.enable(password)) { toast.success("已启用 Touch ID 解锁"); setEnabling(false); }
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
        description="锁屏或睡眠时锁定私密空间，本机私密副本也会锁定。" />
      {status?.supported && signedIn && <>
        <div className="dk-setting">
          <span><strong>用 Touch ID 解锁</strong><small>{status.enabled ? "已启用 · 退出账号或修改密码时自动关闭。" : "未启用 · 验证后，登录密码将加密存入这台电脑的钥匙串。"}</small></span>
          <button type="button" className="dk-button" disabled={busy || enabling} onClick={() => { if (status.enabled) void disable(); else { setError(""); setEnabling(true); } }}>
            {status.enabled ? "关闭" : "启用"}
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
    onOpenConversation={openAccountConversation} layout="settings"
    passkeyOriginNote={`桌面版暂不支持通行密钥，请在浏览器中添加和使用。${platform === "mac" ? "解锁私密空间可在「私密空间」分区开启 Touch ID。" : ""}`} />;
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

function DiagnosticsButton() {
  const [exporting, setExporting] = useState(false);
  const exportReport = async () => {
    if (exporting || !appSettings?.exportDiagnostics) return;
    setExporting(true);
    try {
      if (await appSettings.exportDiagnostics()) toast.success("诊断信息已保存");
    } catch { toast.error("无法保存诊断信息，请选择可写入的文件夹。"); }
    finally { setExporting(false); }
  };
  return <button type="button" className="dk-button" disabled={exporting} aria-busy={exporting}
    title="将近期日志和运行状态保存到本机，不会自动上传" onClick={exportReport}>
    <Icon name="download" size={14} />{exporting ? "正在导出…" : "导出诊断信息"}
  </button>;
}

function Advanced({ settings, update }: SectionProps) {
  return <>
    <div className="dk-settings-about"><LogoMark size={32} /><span><strong>{BRAND} 桌面版</strong><small>{settings.version}</small></span></div>
    <Updates settings={settings} update={update} />
    <h2 className="dk-settings-subhead">排查问题</h2>
    <div className="dk-settings-group">
      <Switch checked={settings.hardwareAcceleration} onChange={value => void update({ hardwareAcceleration: value })} label="硬件加速"
        description="画面闪烁或空白时可尝试关闭。重启后生效。" />
    </div>
    {appSettings?.reset && <>
      <h2 className="dk-settings-subhead">重置</h2>
      <div className="dk-settings-group">
        <div className="dk-setting">
          <span><strong>重置应用</strong><small>退出登录并重启，清除这台电脑上的 Tessera 数据，确认前会列出范围。云端文件和已下载到文件夹的文件不受影响。</small></span>
          <span className="dk-setting-actions"><button type="button" className="dk-button is-danger" onClick={() => void appSettings!.reset!().catch(reason => toast.error(reason instanceof Error ? reason.message : "重置失败"))}>重置</button></span>
        </div>
      </div>
    </>}
  </>;
}

function SignedOut() {
  return <Notice>请先登录。</Notice>;
}
