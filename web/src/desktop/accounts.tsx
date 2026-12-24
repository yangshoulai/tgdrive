/** 多账号切换（外壳 v65，docs/desktop-client-design.md §7.10）：登录状态由主进程保存，页面只看得到名称与邮箱。切换后整页重新载入。 */
import { useCallback, useEffect, useState } from "react";
import * as api from "../api";
import { LAST_USERNAME } from "../shell";
import { Avatar, ConfirmDialog, Icon, toast } from "../ui";
import { accountStore, type SavedAccount } from "./native";

export const accountLabel = (account: Pick<SavedAccount, "name" | "username" | "signedIn">) => `${account.name === account.username ? account.username : `${account.name}（${account.username}）`}${account.signedIn ? "" : "，需要重新登录"}`;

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

/** 登录页上方：这台电脑上的其他账号，点一下直接进入。 */
export function SavedAccounts({ origin, onPick }: { origin: string | null; /** 需要重新输入密码的账号。 */ onPick: (username: string) => void }) {
  const [items, setItems] = useState<SavedAccount[]>([]);
  const [removing, setRemoving] = useState<SavedAccount>();
  const [busy, setBusy] = useState(false);
  const read = useCallback(() => { void accountStore?.list().then(setItems, () => undefined); }, []);
  useEffect(read, [read]);
  if (!items.length) return null;
  const enter = async (item: SavedAccount) => {
    if (!item.signedIn || item.active) { onPick(item.username); return; }
    setBusy(true); await switchAccount(item, origin); setBusy(false);
  };
  return <section className="dk-saved-accounts" aria-label="这台电脑上的账号">
    <ul>{items.map(item => <li key={item.id}>
      <button type="button" disabled={busy} onClick={() => void enter(item)}>
        <Avatar name={item.name} size={28} /><span><strong>{item.name}</strong><small>{item.name === item.username ? "" : item.username}{item.signedIn ? "" : item.name === item.username ? "需要重新登录" : " · 需要重新登录"}</small></span><Icon name="chevronRight" size={14} /></button>
      <button type="button" className="dk-icon-button" title="从这台电脑移除" aria-label={`从这台电脑移除 ${item.username}`} disabled={busy} onClick={() => setRemoving(item)}><Icon name="x" size={14} /></button>
    </li>)}</ul>
    <p className="dk-saved-divider"><span>或登录其他账号</span></p>
    {removing && <ConfirmDialog title={`从这台电脑移除 ${removing.username}？`} confirmLabel="移除" onClose={() => setRemoving(undefined)}
      description="会退出这个账号在这台电脑上的登录。云端文件不受影响，重新登录后可以继续使用原来的传输记录和同步文件夹。"
      onConfirm={async () => { try { await accountStore!.remove(removing.id); setRemoving(undefined); read(); } catch (reason) { toast.error(api.errorMessage(reason, "移除失败，请稍后重试")); } }} />}
  </section>;
}
