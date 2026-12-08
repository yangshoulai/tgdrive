/**
 * Tessera 桌面端界面入口（docs/desktop-client-design.md §5、§7.5；视觉规范 desktop/DESIGN.md）。
 * 由服务器在 /desktop/ 提供，在 Electron 应用里经 https://tessera.localhost/desktop/ 加载。
 * 登录、会话过期与系统未解锁的处理沿用网页端；骨架、文件浏览等高频页面是桌面端自己的设计。
 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { BRAND } from "../brand";
import { FullPageLoading, LoginPage, useSessionGuard } from "../shell";
import { Button, Icon, Toaster, useDocumentTitle } from "../ui";
import { DesktopShell } from "./shell";
import { VideoApp, isVideoWindow } from "./video";
import { SettingsApp, isSettingsWindow, useDensity } from "./settings";
import { followSystemAccent, followSystemTheme, isDesktopShell, openServerSettings, platform, serverOrigin } from "./native";

export function App() {
  // 页面地址是 tessera.localhost：先取得服务器的真实地址，分享链接、S3 地址与助手的客户端环境才正确。
  const [ready, setReady] = useState(!isDesktopShell);
  useEffect(() => { void serverOrigin().then(origin => { api.setDetectedSiteOrigin(origin); setReady(true); }); }, []);
  useEffect(() => {
    document.documentElement.dataset.platform = platform;
    const theme = followSystemTheme(), accent = followSystemAccent();
    return () => { theme(); accent(); };
  }, []);
  return <>
    {ready && (isVideoWindow ? <VideoApp /> : isSettingsWindow ? <SettingsApp /> : <Session />)}
    <Toaster />
  </>;
}

function Session() {
  useDensity();
  const { session, setSession, checking } = useSessionGuard(api.restoreSession);
  if (checking) return <div className="dk-blank"><div className="dk-drag" /><FullPageLoading label="正在恢复登录状态" /></div>;
  if (!session) return <DesktopLogin onSuccess={value => { setSession(value); void api.restoreSession().then(setSession).catch(() => undefined); }} />;
  if (session.role !== "admin" && session.unlocked === false) return <Unavailable />;
  return <DesktopShell session={session} onLogout={() => setSession(null)} onSessionChange={patch => setSession(current => current && { ...current, ...patch })} />;
}

/** 登录页沿用网页端的表单，外面加一圈可拖动的窗口区域；底部可以修改服务器地址。 */
function DesktopLogin({ onSuccess }: { onSuccess: (session: api.Session) => void }) {
  return <div className="dk-auth">
    <div className="dk-drag" />
    <LoginPage onSuccess={onSuccess} />
    {isDesktopShell && <footer className="dk-auth-foot">
      <button type="button" className="link-button" onClick={openServerSettings}><Icon name="globe" size={13} />更改服务器地址</button>
    </footer>}
  </div>;
}

/** 系统刚重启、管理员还没有解锁：普通用户只能等待。管理员解锁要在浏览器里的控制台完成（桌面端不提供管理功能）。 */
function Unavailable() {
  useDocumentTitle(`服务暂时不可用 · ${BRAND}`);
  return <div className="dk-blank">
    <div className="dk-drag" />
    <div className="locked-gate">
      <span className="locked-icon"><Icon name="lock" size={26} /></span>
      <h1>服务暂时不可用</h1>
      <p>服务刚刚重启，正在等待管理员完成启动。请稍后再试，或联系管理员。</p>
      <Button onClick={() => window.location.reload()}>重新检查</Button>
    </div>
  </div>;
}
