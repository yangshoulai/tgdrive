/**
 * Tessera 桌面端界面入口（docs/desktop-client-design.md §5、§7.5；视觉规范 desktop/DESIGN.md）。
 * 由服务器在 /desktop/ 提供，在 Electron 应用里经 https://tessera.localhost/desktop/ 加载。
 * 登录、会话过期与系统未解锁的处理沿用网页端；骨架、文件浏览等高频页面是桌面端自己的设计。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FullPageLoading, LoginPage, useSessionGuard } from "../shell";
import { Button, Icon, LogoMark, Notice, Toaster, useDocumentTitle } from "../ui";
import { DesktopShell } from "./shell";
import { VideoApp, isVideoWindow } from "./video";
import { FilePreviewWindow, isFilePreviewWindow } from "./file-preview-window";
import { AudioApp, MiniPlayerApp, isAudioWindow, isMiniWindow } from "./player";
import { SettingsApp, isSettingsWindow, useDensity } from "./settings";
import { announceAccountChange, documentWindow, followSystemAccent, followSystemTheme, followWindowFocus, imageWindow, isDesktopShell, musicWindow, onAccountChange, onNativeCommand, openServerSettings, platform, serverOrigin, useOnline } from "./native";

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
    {origin !== undefined && (isVideoWindow ? <VideoApp /> : isFilePreviewWindow ? <FilePreviewWindow /> : isAudioWindow ? <AudioApp /> : isMiniWindow ? <MiniPlayerApp /> : isSettingsWindow ? <SettingsApp /> : <Session origin={origin} />)}
    <Toaster />
  </>;
}

function Session({ origin }: { origin: string | null }) {
  useDensity();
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
  if (checking) return <div className="dk-blank"><div className="dk-drag" /><FullPageLoading label="正在恢复登录状态" /></div>;
  if (!session) {
    const error = restoreError instanceof api.ApiError ? restoreError : null;
    if (error?.status === 503 && error.code === "locked") return <Unavailable origin={origin} />;
    if (!online || error && (error.status === 0 || error.status >= 500)) return <Unavailable origin={origin} connection />;
    return <DesktopLogin origin={origin} expired={wasSignedIn.current}
      onSuccess={value => { setSession(value); announceAccountChange("signed-in"); void api.restoreSession().then(setSession).catch(() => undefined); }} />;
  }
  if (session.role !== "admin" && session.unlocked === false) return <Unavailable origin={origin} />;
  return <DesktopShell key={JSON.stringify([origin, session.bucket_id])} session={session} origin={origin} onLogout={() => {
    musicWindow?.close(); imageWindow?.close(); documentWindow?.close();
    wasSignedIn.current = false; setSession(null); announceAccountChange("signed-out");
  }}
    onSessionChange={patch => setSession(current => current && { ...current, ...patch })} />;
}

function AuthFrame({ title, children, origin, footer }: { title: string; children: ReactNode; origin: string | null; footer?: ReactNode }) {
  return <main className="dk-auth">
    <div className="dk-auth-titlebar dk-drag" aria-hidden="true"><LogoMark size={20} /><span>{BRAND}</span></div>
    <div className="dk-auth-body">
      <section className="dk-auth-panel dk-auth-card" aria-labelledby="dk-auth-title">
        <header className="dk-auth-heading"><h1 id="dk-auth-title">{title}</h1></header>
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
  return <LoginPage onSuccess={onSuccess} storageScope={origin ?? undefined} hideUnavailablePasskey
    notice={expired ? <Notice>登录已过期，请重新登录。</Notice> : undefined}
    layout={(form, footer) => <AuthFrame title={`登录 ${BRAND}`} origin={origin} footer={footer}>{form}</AuthFrame>} />;
}

/** 系统刚重启、管理员还没有解锁：普通用户只能等待。管理员解锁要在浏览器里的控制台完成（桌面端不提供管理功能）。 */
function Unavailable({ origin, connection = false }: { origin: string | null; connection?: boolean }) {
  const title = connection ? "暂时无法连接服务器" : "等待管理员解锁";
  useDocumentTitle(`${title} · ${BRAND}`);
  return <AuthFrame title={title} origin={origin}>
    <p className="dk-auth-help">{connection ? "检查网络或服务器地址后重试。" : "服务端正在等待管理员完成启动。可以稍后重试，或联系管理员。"}</p>
    <Button variant="primary" block onClick={() => window.location.reload()}>重新检查</Button>
  </AuthFrame>;
}
