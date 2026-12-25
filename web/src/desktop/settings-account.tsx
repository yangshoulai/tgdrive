/** 设置：账号、访问密钥、私密空间。 */
import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import { Notice, Switch, toast } from "../ui";
import { AccountSettings } from "../user/account";
import { useAssistantConfig } from "../user/assistant-hooks";
import { KeysView } from "../user/keys";
import { usePrivateAccess } from "../user/private-session";
import { biometricUnlock, openAccountConversation, platform } from "./native";
import { type SectionProps } from "./settings-fields";

export function PrivateSection({ settings, update, signedIn }: SectionProps & { signedIn: boolean }) {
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
    passkeyOriginNote={`桌面版暂不支持通行密钥，请在浏览器中添加和使用。${platform === "mac" ? "解锁私密空间可在「私密空间」分区开启 Touch ID。" : ""}`} />;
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
