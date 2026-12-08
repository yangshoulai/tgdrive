/** 私密空间的 Touch ID 解锁（docs/desktop-client-design.md §4.6），经 QuickUnlockContext 注入网页的解锁表单。 */
import type * as api from "../api";
import { toast } from "../ui";
import type { QuickUnlock } from "../user/private-quick-unlock";
import { biometricUnlock } from "./native";

const bridge = biometricUnlock;
export const touchIdUnlock: QuickUnlock | null = bridge ? {
  label: "Touch ID",
  hint: "由系统验证指纹；登录密码加密保存在这台电脑的钥匙串里。",
  available: async () => (await bridge.status()).enabled,
  unlock: async () => await bridge.unlock() as api.PrivateGrant,
  afterPassword: password => {
    void bridge.offer(password).then(enabled => { if (enabled) toast.success("以后可以用 Touch ID 解锁私密空间"); }).catch(() => undefined);
  },
} : null;
