import { createContext } from "react";
import type * as api from "../api";

/**
 * 私密空间的另一种快捷解锁，由外壳注入（桌面端的 Touch ID，docs/desktop-client-design.md §4.6）；网页端不提供，解锁表单只用账号通行密钥。
 * - available：这台设备、这个账号当前能否使用；
 * - unlock：完成验证并返回私密授权；
 * - afterPassword：用登录密码解锁成功后调用（外壳可以询问是否以后用它解锁）。
 */
export type QuickUnlock = {
  label: string; hint: string;
  available: () => Promise<boolean>;
  unlock: () => Promise<api.PrivateGrant>;
  afterPassword?: (password: string) => void;
};

export const QuickUnlockContext = createContext<QuickUnlock | null>(null);
