/** 多账号切换（docs/desktop-client-design.md §7.10）：登录状态由主进程保存，页面只看得到名称与邮箱。切换后整页重新载入。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { LAST_USERNAME } from "../shell";
import { Avatar, ConfirmDialog, Icon, toast } from "../ui";
import { accountStore, biometricLabel, biometricLogin, type SavedAccount } from "./native";

export const accountLabel = (account: Pick<SavedAccount, "name" | "username" | "signedIn">) => `${account.name === account.username ? account.username : `${account.name}（${account.username}）`}${account.signedIn ? "" : "，需要重新登录"}`;

/** 账号菜单里的名称：平时只写昵称，昵称相同时才带邮箱，长邮箱不撑宽菜单。 */
export function menuAccountLabel(account: Pick<SavedAccount, "name" | "username" | "signedIn">, all: Pick<SavedAccount, "name">[]) {
  if (all.filter(other => other.name === account.name).length > 1) return accountLabel(account);
  return `${account.name || account.username}${account.signedIn ? "" : "，需要重新登录"}`;
}

/** 切换到保存过的账号；null 为打开登录页添加账号。 */
export async function switchAccount(account: SavedAccount | null, origin: string | null) {
  try {
    const access = api.getPrivateAccess();
    if (access) await api.lockPrivate(access).catch(() => undefined);
    // 需要输入密码时，登录页直接填好这个账号的邮箱。
    try { localStorage.setItem(origin ? `${LAST_USERNAME}:${origin}` : LAST_USERNAME, account?.username ?? ""); } catch { /* 只影响预填 */ }
    await accountStore!.switch(account?.id ?? null);
  } catch (reason) { toast.error(api.errorMessage(reason, "暂时不能切换账号，请稍后重试")); }
}

type LoginAccount = Omit<SavedAccount, "id"> & { /** 已退出登录、只保留了 Touch ID／Windows Hello 登录的账号没有编号。 */ id: number | null; quick: boolean };

/**
 * 登录页上方：这台电脑上的账号，点一下直接进入。仍在登录状态的直接切换；启用了 Touch ID／Windows Hello 登录的，验证后登录；其余填好邮箱等待输入密码。
 */
export function SavedAccounts({ origin, quick, disabled, onPick, onQuick, onChanged }: { origin: string | null; /** 可以用系统验证登录的邮箱。 */ quick: string[]; disabled: boolean;
  /** 需要重新输入密码的账号。 */ onPick: (username: string) => void; onQuick: (username: string) => void; onChanged: () => void }) {
  const [items, setItems] = useState<SavedAccount[]>([]);
  const [removing, setRemoving] = useState<LoginAccount>();
  const [busy, setBusy] = useState(false);
  const read = useCallback(() => { void accountStore?.list().then(setItems, () => undefined); }, []);
  useEffect(read, [read]);
  const accounts: LoginAccount[] = [...items.map(item => ({ ...item, quick: quick.includes(item.username) })),
    ...quick.filter(username => !items.some(item => item.username === username)).map(username => ({ id: null, username, name: username, active: false, signedIn: false, quick: true }))];
  if (!accounts.length) return null;
  const blocked = busy || disabled;
  const enter = async (item: LoginAccount) => {
    if (item.id === null || !item.signedIn || item.active) { if (item.quick) onQuick(item.username); else onPick(item.username); return; }
    setBusy(true); await switchAccount({ ...item, id: item.id }, origin); setBusy(false);
  };
  const note = (item: LoginAccount) => item.signedIn && !item.active ? "" : item.quick ? `用 ${biometricLabel} 登录` : item.signedIn ? "" : "需要重新登录";
  return <section className="dk-saved-accounts" aria-label="这台电脑上的账号">
    <ul>{accounts.map(item => <li key={item.username}>
      <button type="button" disabled={blocked} onClick={() => void enter(item)}>
        <Avatar name={item.name} size={28} /><span><strong>{item.name}</strong><small>{[item.name === item.username ? "" : item.username, note(item)].filter(Boolean).join(" · ")}</small></span>
        {item.quick && (item.active || !item.signedIn) ? <Icon name="fingerprint" size={20} /> : <Icon name="chevronRight" size={14} />}</button>
      <button type="button" className="dk-icon-button" title="从这台电脑移除" aria-label={`从这台电脑移除 ${item.username}`} disabled={blocked} onClick={() => setRemoving(item)}><Icon name="x" size={14} /></button>
    </li>)}</ul>
    <p className="dk-saved-divider"><span>{accounts.some(item => item.quick) ? "或输入密码登录" : "或登录其他账号"}</span></p>
    {removing && <ConfirmDialog title={`从这台电脑移除 ${removing.username}？`} confirmLabel="移除" onClose={() => setRemoving(undefined)}
      description={`${removing.id === null ? "" : "会退出这个账号在这台电脑上的登录。"}${removing.quick ? `保存的登录密码会一起删除，不能再用 ${biometricLabel} 登录。` : ""}云端文件不受影响，重新登录后可以继续使用原来的传输记录和同步文件夹。`}
      onConfirm={async () => { try { if (removing.id !== null) await accountStore!.remove(removing.id); if (removing.quick) await biometricLogin?.forget(removing.username); setRemoving(undefined); read(); onChanged(); } catch (reason) { toast.error(api.errorMessage(reason, "移除失败，请稍后重试")); } }} />}
  </section>;
}
