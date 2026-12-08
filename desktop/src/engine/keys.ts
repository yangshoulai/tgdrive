// 层级密钥（docs/desktop-client-design.md §7.3.3）：服务器 /cache/session 按「用户 ‖ 设备 ‖ 纪元 ‖ 密码哈希」下发。
// 密钥用 Vault 保存（应用里是 safeStorage 加密的文件），重启后断网也能读取本机副本；退出登录时删除，
// 同一账号再次登录得到相同的密钥，副本恢复可用；改密码后密钥改变，旧副本由引擎清除。
import { TierKeys } from "./crypto.js";

/** 持久化的密钥保管处：应用里由 safeStorage 实现，测试里用内存实现。 */
export type Vault = { load(): Promise<string | null>; save(text: string | null): Promise<void> };
/** 经网关（带 Cookie 罐）向服务器发请求；path 含查询参数。 */
export type Upstream = (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream<Uint8Array>; signal?: AbortSignal }) => Promise<Response>;

export type Tier = { namespace: string; keys: TierKeys };

export class KeyRing {
  private current: Tier | null = null;
  private refreshing: Promise<Tier | null> | null = null;

  constructor(private readonly vault: Vault, private readonly device: string) {}

  async load() {
    try {
      const text = await this.vault.load();
      if (!text) return;
      const value = JSON.parse(text) as { namespace?: unknown; key?: unknown };
      if (typeof value.namespace === "string" && typeof value.key === "string") this.current = { namespace: value.namespace, keys: new TierKeys(Buffer.from(value.key, "base64url")) };
    } catch { /* 无法读取：等登录后重新取得 */ }
  }

  get(): Tier | null { return this.current; }

  /** 向服务器取得当前的层级密钥。未登录（401）或断网时保持原状并返回现有的密钥。 */
  refresh(upstream: Upstream): Promise<Tier | null> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const response = await upstream("/api/user/v1/cache/session", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: this.device }),
        });
        if (!response.ok) { await response.body?.cancel(); return this.current; }
        const value = await response.json() as { namespace?: unknown; key?: unknown };
        if (typeof value.namespace !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value.namespace) || typeof value.key !== "string") return this.current;
        const key = Buffer.from(value.key, "base64url");
        if (this.current?.namespace !== value.namespace || this.current.keys.fingerprint !== new TierKeys(key).fingerprint) {
          this.current = { namespace: value.namespace, keys: new TierKeys(key) };
          await this.vault.save(JSON.stringify({ namespace: value.namespace, key: value.key }));
        }
        return this.current;
      } catch {
        return this.current;
      }
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  /** 退出登录：删除保存的密钥，本机副本保留但无法读取。 */
  async forget() {
    this.current = null;
    await this.vault.save(null);
  }
}
