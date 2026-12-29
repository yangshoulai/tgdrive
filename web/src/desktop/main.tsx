/**
 * Tessera 桌面端界面入口（docs/desktop-client-design.md §5、§7.5；视觉规范 desktop/DESIGN.md）。
 * 由服务器在 /desktop/ 提供，在 Electron 应用里经 https://tessera.localhost/desktop/ 加载。
 * 登录、会话过期与系统未解锁的处理沿用网页端；骨架、文件浏览等高频页面是桌面端自己的设计。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FullPageLoading, LAST_USERNAME, LoginPage, staySignedIn, useSessionGuard } from "../shell";
import { Button, Icon, LogoMark, Notice, Toaster, toast, useDocumentTitle } from "../ui";
import { SavedAccounts } from "./accounts";
import { useDensity } from "./app-settings";
import { setCoverReporter } from "../user/thumbnail-backfill";
import { setRootLabel } from "../user/root-label";
import { setFileGlyph } from "../files";
import { typeGlyph } from "./file-icon";
import { type UpdateState, MIN_SHELL_RELEASE, announceAccountChange, appSettings, biometricLabel, biometricLogin, documentWindow, followSystemAccent, followSystemTheme, followWindowFocus, imageWindow, isDesktopShell, musicWindow, onAccountChange, onNativeCommand, openServerSettings, platform, serverOrigin, shellOutdated, useOnline } from "./native";
import { isAudioWindow, isFilePreviewWindow, isMiniWindow, isSettingsWindow, isVideoWindow, windowKind } from "./window-kind";
import { lazyView, windowChunk } from "../lazy";
import { installTooltips } from "./tooltip";
import { setPlaybackReporter } from "../playback-report";

// 每类窗口只加载自己的界面：播放、图片、设置等小窗不必带上整个工作区。
// 加载中不显示内容（窗口等首帧再出现），加载失败时整个窗口给出说明与「重新加载」，不能留下空白窗口。
const blank = <></>;
const DesktopShell = lazyView(windowChunk(() => import("./shell")), module => module.DesktopShell, blank);
const VideoApp = lazyView(windowChunk(() => import("./video")), module => module.VideoApp, blank);
const FilePreviewWindow = lazyView(windowChunk(() => import("./file-preview-window")), module => module.FilePreviewWindow, blank);
const AudioApp = lazyView(windowChunk(() => import("./player")), module => module.AudioApp, blank);
const MiniPlayerApp = lazyView(windowChunk(() => import("./player")), module => module.MiniPlayerApp, blank);
const SettingsApp = lazyView(windowChunk(() => import("./settings")), module => module.SettingsApp, blank);
// 与恢复登录同时开始下载工作区，登录状态确认后直接显示。
if (!windowKind) void DesktopShell.preload();

// 后台补封面没有完成的原因写进主进程日志（导出诊断信息时可见）：主进程只接收这个前缀的控制台消息，见 runtime-diagnostics.ts。
// 桌面端侧栏把普通文件根目录叫作「全部文件」，共用的媒体库等组件跟着用这个叫法。
setRootLabel("全部文件");
installTooltips();
setFileGlyph(typeGlyph);
if (isDesktopShell) {
  setCoverReporter(report => console.info("[tessera:cover] " + JSON.stringify(report)));
  // 视频画面卡住与自动恢复的结果同样写进诊断日志。
  setPlaybackReporter(report => console.info("[tessera:video] " + JSON.stringify(report)));
}

export function App() {
  // 页面地址是 tessera.localhost：先取得服务器的真实地址，分享链接、S3 地址与助手的客户端环境才正确。
  const [origin, setOrigin] = useState<string | null | undefined>(isDesktopShell ? undefined : null);
  useEffect(() => { void serverOrigin().then(value => { api.setDetectedSiteOrigin(value); setOrigin(value); }); }, []);
  useEffect(() => {
    document.documentElement.dataset.platform = platform;
    const theme = followSystemTheme(), accent = followSystemAccent(), focus = followWindowFocus();
    return () => { theme(); accent(); focus(); };
  }, []);
  useEffect(() => onNativeCommand(command => {
    if (command === "private:lock" || command === "private:hide") {
      window.dispatchEvent(new Event(command === "private:lock" ? "tessera:lock-now" : "tessera:hide-private"));
    } else if (command === "private:revoked") {
      const access = api.getPrivateAccess();
      if (access) window.dispatchEvent(new CustomEvent("tessera:private-locked", { detail: access }));
    }
  }), []);
  return <>
    {origin !== undefined && shellOutdated && (isVideoWindow || isFilePreviewWindow || isAudioWindow || isMiniWindow || isSettingsWindow ? null : <UpdateRequired origin={origin} />)}
    {origin !== undefined && !shellOutdated && (isVideoWindow ? <VideoApp /> : isFilePreviewWindow ? <FilePreviewWindow /> : isAudioWindow ? <AudioApp /> : isMiniWindow ? <MiniPlayerApp /> : isSettingsWindow ? <SettingsApp /> : <Session origin={origin} />)}
    <Toaster />
  </>;
}

function Session({ origin }: { origin: string | null }) {
  const externalFolder = useDensity();
  const { session, setSession, checking, restoreError } = useSessionGuard(api.restoreSession);
  const online = useOnline();
  const wasSignedIn = useRef(false);
  useEffect(() => {
    if (session?.unlocked === false || !session && wasSignedIn.current) { imageWindow?.close(); documentWindow?.close(); }
    if (session) {
      wasSignedIn.current = true;
      if (session.unlocked === false && session.role !== "admin") musicWindow?.close();
    } else if (wasSignedIn.current) musicWindow?.close();
  }, [session]);
  useEffect(() => onAccountChange(event => {
    if (event !== "profile-changed") return;
    void api.restoreSession().then(value => setSession(current => current && current.bucket_id === value.bucket_id ? value : current)).catch(() => undefined);
  }), [setSession]);
  // 服务器重启后等待管理员解锁：任何一个请求得知后都记到会话里，由工作区定时重查（DesktopShell）或显示等待页。
  useEffect(() => {
    const locked = () => setSession(current => current && current.unlocked !== false ? { ...current, unlocked: false } : current);
    window.addEventListener("tessera:system-locked", locked);
    return () => window.removeEventListener("tessera:system-locked", locked);
  }, [setSession]);
  if (checking) return <div className="dk-blank"><div className="dk-drag" /><FullPageLoading label="正在恢复登录状态" /></div>;
  if (!session) {
    const error = restoreError instanceof api.ApiError ? restoreError : null;
    if (error?.status === 503 && error.code === "locked") return <Unavailable origin={origin} />;
    if (!online || error && (error.status === 0 || error.status >= 500)) return <Unavailable origin={origin} connection />;
    return <DesktopLogin origin={origin} expired={wasSignedIn.current}
      onSuccess={value => { setSession(value); announceAccountChange("signed-in"); void api.restoreSession().then(setSession).catch(() => undefined); }} />;
  }
  if (session.role !== "admin" && session.unlocked === false) return <Unavailable origin={origin} />;
  return <DesktopShell externalFolder={externalFolder} key={JSON.stringify([origin, session.bucket_id])} session={session} origin={origin} onLogout={() => {
    musicWindow?.close(); imageWindow?.close(); documentWindow?.close();
    wasSignedIn.current = false; setSession(null); announceAccountChange("signed-out");
  }}
    onSessionChange={patch => setSession(current => current && { ...current, ...patch })} />;
}

function AuthFrame({ title, children, origin, footer }: { title: string; children: ReactNode; origin: string | null; footer?: ReactNode }) {
  return <main className="dk-auth">
    <div className="dk-auth-titlebar dk-drag" aria-hidden="true" />
    <div className="dk-auth-body">
      <section className="dk-auth-panel dk-auth-card" aria-labelledby="dk-auth-title">
        <header className="dk-auth-heading dk-auth-mark"><LogoMark size={44} /><h1 id="dk-auth-title">{title}</h1></header>
        {isDesktopShell && <div className="dk-auth-server">
          <Icon name="globe" size={16} />
          <span><strong>服务器</strong><small title={origin ?? undefined}>{origin ?? "尚未连接服务器"}</small></span>
          <button type="button" className="dk-button is-ghost is-sm" aria-label="更改服务器" onClick={openServerSettings}>更改</button>
        </div>}
        {children}
        {footer && <footer className="dk-auth-footer">{footer}</footer>}
      </section>
    </div>
  </main>;
}

/** 共用登录表单与服务端认证，桌面宿主负责外框和登录目标。 */
function DesktopLogin({ onSuccess, origin, expired }: { onSuccess: (session: api.Session) => void; origin: string | null; expired: boolean }) {
  const usernameKey = origin ? `${LAST_USERNAME}:${origin}` : LAST_USERNAME;
  const [picked, setPicked] = useState(0);
  const remember = (username: string) => { try { localStorage.setItem(usernameKey, username); } catch { /* 只影响预填 */ } };
  // 用 Touch ID／Windows Hello 登录：先取得名单再显示登录页，账号不会在页面出来之后才冒出来。
  const [quick, setQuick] = useState<string[] | null>(biometricLogin ? null : []);
  const [verifying, setVerifying] = useState(false), [error, setError] = useState("");
  const readQuick = useCallback(() => { void biometricLogin?.list().then(setQuick, () => setQuick([])); }, []);
  useEffect(() => {
    readQuick();
    const timer = window.setTimeout(() => setQuick(value => value ?? []), 1500);
    return () => window.clearTimeout(timer);
  }, [readQuick]);
  const enter = async (username: string) => {
    setVerifying(true); setError("");
    try {
      const session = api.acceptLogin(await biometricLogin!.login(username, staySignedIn(origin ?? undefined, true)) as api.Session);
      remember(session.username); onSuccess(session);
    } catch (reason) {
      // 改用密码：填好这个账号的邮箱。密码已失效的不再列出。
      remember(username); setPicked(value => value + 1); setVerifying(false); readQuick();
      setError(api.errorMessage(reason, `${biometricLabel} 登录失败，请输入密码`));
    }
  };
  const offer = biometricLogin ? (password: string) => {
    void biometricLogin!.offer(password).then(enabled => { if (enabled) toast.success(`以后可以用 ${biometricLabel} 登录`); }).catch(() => undefined);
  } : undefined;
  if (!quick) return <div className="dk-blank"><div className="dk-drag" /></div>;
  return <LoginPage key={picked} onSuccess={onSuccess} onPassword={offer} storageScope={origin ?? undefined} hideUnavailablePasskey rememberDefault rememberHint="下次打开应用时无需重新登录。"
    notice={expired ? <Notice>登录已过期，请重新登录。</Notice> : undefined}
    layout={(form, footer) => <AuthFrame title={`登录 ${BRAND}`} origin={origin} footer={footer}>
      <SavedAccounts origin={origin} quick={quick} disabled={verifying} onChanged={readQuick} onQuick={username => void enter(username)}
        onPick={username => { setError(""); remember(username); setPicked(value => value + 1); }} />
      {verifying && <p className="dk-auth-help" role="status">请在系统提示中完成验证</p>}
      {error && <Notice tone="danger" role="alert">{error}</Notice>}
      {form}</AuthFrame>} />;
}

/**
 * 外壳低于 MIN_SHELL_VERSION（native.ts）：桌面界面由服务器提供，旧外壳缺少界面依赖的接口，只提示更新。
 * v14 起的外壳能在应用内下载并安装，v13 只能打开下载页；更早的外壳给出下载地址。
 */
function UpdateRequired({ origin }: { origin: string | null }) {
  useDocumentTitle(`请更新桌面版 · ${BRAND}`);
  const updates = appSettings?.updates ?? null;
  const [state, setState] = useState<UpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!updates) return;
    let active = true, pushed = false;
    const stop = updates.subscribe(value => { pushed = true; setState(value); setNotice(""); });
    void updates.state().then(value => { if (active && !pushed) setState(value); }).catch(() => undefined);
    return () => { active = false; stop(); };
  }, [updates]);
  const install = state?.install;
  const ready = install?.phase === "ready";
  const downloading = install?.phase === "downloading";
  const manual = install?.phase === "manual" || !updates?.install;
  const status = notice || (ready ? `${install.version} 已下载，重启后完成更新。`
    : downloading ? `正在下载 ${install.version}（${install.percent}%）`
    : state?.checking ? "正在检查更新…" : state?.error || install?.error);
  const update = async (openPage = false) => {
    if (!updates || busy || downloading) return;
    setBusy(true); setNotice("");
    try {
      if (openPage || (manual && state?.available)) {
        await updates.open();
      } else if (ready || (install?.phase === "failed" && state?.available)) {
        // 同一接口在下载完成前只负责准备安装包，重启需用户明确点击。
        if (!await updates.install?.() && ready) setNotice("尚未重启，可再次点击「重启并更新」。");
      } else {
        const next = await updates.check();
        setState(next);
        if (!next?.available) setNotice(next?.error || "没有找到可用的新版本，请稍后重试。");
        else if (!updates.install) await updates.open();
        else if (!next.install || next.install.phase === "idle") await updates.install();
      }
    } catch (error) { setNotice(api.errorMessage(error, "更新失败，请稍后重试")); }
    finally { setBusy(false); }
  };
  return <AuthFrame title="请更新桌面版" origin={origin}>
    <p className="dk-auth-help">这台服务器需要 {BRAND} 桌面版 {MIN_SHELL_RELEASE} 或更高版本。更新后会保留登录状态、本机副本和下载记录。</p>
    {updates && <Button variant="primary" block loading={busy || downloading || state?.checking} onClick={() => void update()}>
      {ready ? "重启并更新" : downloading ? "正在下载" : manual && state?.available ? "打开下载页面" : install?.phase === "failed" && state?.available ? "重试下载" : "检查更新"}
    </Button>}
    {status && <p className="dk-auth-help" role="status">{status}</p>}
    {updates && state?.available && install?.phase === "failed" && !manual &&
      <Button block disabled={busy} onClick={() => void update(true)}>打开下载页面</Button>}
    {(!updates || (!state?.available && status)) && <p className="dk-auth-help">也可从 <a href="https://github.com/yangshoulai/tgdrive/releases" target="_blank" rel="noreferrer">GitHub Releases</a> 下载最新的桌面版。</p>}
  </AuthFrame>;
}

/** 系统刚重启、管理员还没有解锁：普通用户只能等待。管理员解锁要在浏览器里的控制台完成（桌面端不提供管理功能）。 */
function Unavailable({ origin, connection = false }: { origin: string | null; connection?: boolean }) {
  const title = connection ? "暂时无法连接服务器" : "等待管理员解锁";
  useDocumentTitle(`${title} · ${BRAND}`);
  // 应用常在后台运行（文件夹同步、传输），没有人来点「重新检查」：服务器恢复后自己回到工作区。
  useEffect(() => {
    const timer = window.setInterval(() => void api.restoreSession().then(value => value.unlocked !== false,
      reason => reason instanceof api.ApiError && reason.status === 401).then(ready => { if (ready) window.location.reload(); }), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return <AuthFrame title={title} origin={origin}>
    <p className="dk-auth-help">{connection ? "检查网络或服务器地址后重试。" : "服务器尚未解锁，请联系管理员。"}</p>
    <Button variant="primary" block onClick={() => window.location.reload()}>重新检查</Button>
  </AuthFrame>;
}
