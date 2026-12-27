/** 设置：账号、访问密钥、私密空间。 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import * as api from "../api";
import { Notice, Switch, toast } from "../ui";
import { AccountSettings } from "../user/account";
import { useAssistantConfig } from "../user/assistant-hooks";
import { KeysView } from "../user/keys";
import { usePrivateAccess } from "../user/private-session";
import { biometricLabel, biometricLogin, biometricUnlock, openAccountConversation, platform } from "./native";
import { type SectionProps } from "./settings-fields";

type Quick = { status: () => Promise<{ supported: boolean; enabled: boolean }>; enable: (password: string) => Promise<boolean>; disable: () => Promise<void> };

/** 用 Touch ID／Windows Hello 代替输入登录密码的开关：开启时核对一次密码。不支持时不显示，onSupported 告诉调用方。 */
function QuickSetting({ bridge, title, on, off, onSupported }: { bridge: Quick; title: string; /** 已启用、未启用时的说明。 */ on: string; off: string; onSupported?: (value: boolean) => void }) {
  const [status, setStatus] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const [enabling, setEnabling] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId(), supported = useRef(onSupported);
  supported.current = onSupported;
  const refresh = useCallback(() => {
    void bridge.status().catch(() => ({ supported: false, enabled: false })).then(value => { setStatus(value); supported.current?.(value.supported); });
  }, [bridge]);
  useEffect(() => {
    refresh();
    // 修改密码后保存的旧密码已删除。
    window.addEventListener("tessera:private-policy-changed", refresh);
    return () => window.removeEventListener("tessera:private-policy-changed", refresh);
  }, [refresh]);
  async function enable() {
    setBusy(true); setError("");
    try {
      if (await bridge.enable(password)) { toast.success(`已启用，可以${title}`); setEnabling(false); }
      else setError("设备验证未完成，可以重试。");
      refresh();
    } catch (reason) { setError(api.errorMessage(reason, `无法启用 ${biometricLabel}`)); }
    finally { setBusy(false); setPassword(""); }
  }
  async function disable() {
    setBusy(true); setError("");
    try { await bridge.disable(); refresh(); }
    catch (reason) { setError(api.errorMessage(reason, `无法关闭 ${biometricLabel}`)); }
    finally { setBusy(false); }
  }
  if (!status?.supported) return null;
  return <>
    <div className="dk-setting">
      <span><strong>{title}</strong><small>{status.enabled ? on : off}</small></span>
      <button type="button" className="dk-button" disabled={busy || enabling} onClick={() => { if (status.enabled) void disable(); else { setError(""); setEnabling(true); } }}>
        {status.enabled ? "关闭" : "启用"}
      </button>
    </div>
    {enabling && !status.enabled && <form className="dk-settings-inline-form" onSubmit={event => { event.preventDefault(); void enable(); }}>
      <label htmlFor={id}>输入一次账号登录密码</label>
      <p>核对密码后，通过 {biometricLabel} 验证即可启用。</p>
      <input id={id} className="input" type="password" autoFocus value={password} autoComplete="current-password" disabled={busy} onChange={event => setPassword(event.target.value)} />
      <div className="dk-setting-actions">
        <button type="button" className="dk-button" disabled={busy} onClick={() => { setEnabling(false); setError(""); setPassword(""); }}>取消</button>
        <button type="submit" className="dk-button is-primary" disabled={!password || busy}>{busy ? "正在验证…" : "验证并启用"}</button>
      </div>
    </form>}
    {error && <Notice tone="danger" role="alert">{error}</Notice>}
  </>;
}

const stored = platform === "mac" ? "登录密码将加密存入这台电脑的钥匙串。" : "登录密码将加密保存在这台电脑上，由 Windows 按当前用户保护。";

export function PrivateSection({ settings, update, signedIn }: SectionProps & { signedIn: boolean }) {
  const [supported, setSupported] = useState(true);
  return <>
    <p className="dk-settings-description">以下设置只影响这台电脑。账号的闲置锁定时间可在账号设置中调整。</p>
    <div className="dk-settings-group">
      <Switch checked={settings.lockOnSleep} onChange={value => void update({ lockOnSleep: value })} label="锁屏或睡眠时锁定"
        description="锁屏或睡眠时锁定私密空间，本机私密副本也会锁定。" />
      {signedIn && biometricUnlock && <QuickSetting bridge={biometricUnlock} title={`用 ${biometricLabel} 解锁`} onSupported={setSupported}
        on="已启用 · 退出账号或修改密码时自动关闭。" off={`未启用 · 验证后，${stored}`} />}
    </div>
    {!supported && <p className="dk-settings-description">{platform === "mac" ? "这台 Mac 没有可用的 Touch ID。" : "这台电脑没有可用的 Windows Hello。在 Windows「设置 → 账户 → 登录选项」中设置 PIN、指纹或面容后即可使用。"}</p>}
  </>;
}

export function AccountSection({ session, onSessionChange }: { session: api.Session; onSessionChange: (patch: Partial<api.Session>) => void }) {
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
    loginExtra={biometricLogin && <QuickSetting bridge={biometricLogin} title={`用 ${biometricLabel} 登录`}
      on="已启用 · 退出登录后仍可使用，修改密码后需要重新启用。" off={`未启用 · 启用后登录这个账号不用输入密码，${stored}`} />}
    passkeyOriginNote={`桌面版暂不支持通行密钥，请在浏览器中添加和使用。${biometricLogin ? `登录和解锁私密空间可以改用 ${biometricLabel}。` : ""}`} />;
}

export function AccessKeysSection() {
  const [bucketName, setBucketName] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api.me().then(value => { if (active) setBucketName(`user-${value.id}`); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return <KeysView bucketName={bucketName} layout="settings" />;
}
