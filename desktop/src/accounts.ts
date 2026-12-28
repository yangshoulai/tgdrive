// 这台电脑上登录过的账号（docs/desktop-client-design.md §7.10）：同一服务器上可以保存多个账号的登录状态，切换时不用重新输入密码。
// 当前账号的 Cookie 在 CookieJar 里，这里只放其他账号的；整个文件由外壳加密。不依赖 Electron，便于测试。
import fs from "node:fs";
import path from "node:path";
import type { CookieEntry } from "./cookies.js";
import { replace } from "./replace.js";

export const MAX_ACCOUNTS = 10;
type Saved = {
  /** 存储桶编号：同一服务器上每个账号唯一。 */ id: number;
  username: string; name: string;
  /** 本机数据目录名（main.ts 的 owner），用来说明同步文件夹属于谁。 */ owner: string | null;
  /** 平台登录、Touch ID 等按账号存放的文件后缀；第一个账号沿用旧版本的文件，为空。 */ slot: string;
  used: number; cookies: CookieEntry[];
};
export type AccountView = { id: number; username: string; name: string; active: boolean; /** 不用输入密码就能切换。 */ signedIn: boolean };
type Profile = { bucket_id?: unknown; username?: unknown; nickname?: unknown; display_name?: unknown };
export type AccountsOptions = { file: string; seal: (text: string) => Promise<Buffer>; open: (data: Buffer) => Promise<string>; log?: (error: unknown) => void };

const alive = (cookies: CookieEntry[], now: number) => cookies.filter(item => item.expires === null || item.expires > now);

export class Accounts {
  private items: Saved[] = [];
  /** 当前登录的账号；停在登录页时为 null。 */ active: number | null = null;
  private writing: Promise<void> = Promise.resolve();

  private constructor(private readonly options: AccountsOptions) {}

  /** 没有文件或无法解密时从空开始：各账号重新登录一次即可。 */
  static async load(options: AccountsOptions) {
    const accounts = new Accounts(options);
    try {
      const raw = JSON.parse(await options.open(await fs.promises.readFile(options.file))) as { active?: unknown; items?: unknown };
      if (Array.isArray(raw.items)) accounts.items = (raw.items as Saved[]).filter(item => Number.isSafeInteger(item?.id) && typeof item.username === "string" && typeof item.slot === "string" && /^[a-z0-9]*$/.test(item.slot) && Array.isArray(item.cookies));
      if (accounts.items.some(item => item.id === raw.active)) accounts.active = raw.active as number;
    } catch { /* 从空开始 */ }
    return accounts;
  }

  list(now = Date.now()): AccountView[] {
    return this.items.map(item => ({ id: item.id, username: item.username, name: item.name, active: item.id === this.active, signedIn: item.id === this.active || alive(item.cookies, now).length > 0 }));
  }
  get(id: number) { return this.items.find(item => item.id === id); }
  get slot() { return this.items.find(item => item.id === this.active)?.slot ?? ""; }
  /** 本机数据目录 → 邮箱。 */
  owners(): Record<string, string> { return Object.fromEntries(this.items.flatMap(item => item.owner ? [[item.owner, item.username]] : [])); }

  /** 登录或恢复会话后记下当前账号。 */
  async signedIn(profile: Profile) {
    const id = profile.bucket_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof profile.username !== "string") return;
    const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
    const old = this.get(id), name = text(profile.nickname) ?? text(profile.display_name) ?? old?.name ?? profile.username;
    if (old && this.active === id && old.username === profile.username && old.name === name && !old.cookies.length) return;
    const next: Saved = { id, username: profile.username, name, owner: old?.owner ?? null, slot: old?.slot ?? (this.items.some(item => item.slot === "") ? `a${id}` : ""), used: Date.now(), cookies: [] };
    this.items = old ? this.items.map(item => item === old ? next : item) : [...this.items, next];
    this.active = id;
    await this.save();
  }
  async own(id: number, owner: string) { const item = this.get(id); if (item && item.owner !== owner) { item.owner = owner; await this.save(); } }

  /** 离开当前账号：存下它的 Cookie，并返回要换上的（目标需要重新登录或只是去登录页时为空）。文件写好才算数。 */
  async leave(cookies: CookieEntry[], target: number | null, now = Date.now()): Promise<CookieEntry[]> {
    const items = this.items, active = this.active, next = target === null ? [] : alive(this.get(target)?.cookies ?? [], now);
    this.items = items.map(item => item.id === active ? { ...item, cookies: alive(cookies, now), used: now } : item);
    this.active = target;
    try { await this.save(); } catch (error) { this.items = items; this.active = active; throw error; }
    return next;
  }
  /** 会话失效：保留账号，之后登录时不用再输入邮箱。 */
  async expired() { if (this.active === null) return; const item = this.get(this.active); if (item) item.cookies = []; this.active = null; await this.save(); }
  /** 退出登录或移除：不再显示。 */
  async remove(id: number) { this.items = this.items.filter(item => item.id !== id); if (this.active === id) this.active = null; await this.save(); }
  async clear() { this.items = []; this.active = null; await this.save(); }

  private save() {
    // 会话 Cookie（登录时没有选「保持登录」）不落盘，重启后需要重新登录，与 CookieJar 一致。
    const text = JSON.stringify({ active: this.active, items: this.items.map(item => ({ ...item, cookies: item.cookies.filter(cookie => cookie.expires !== null) })) });
    const write = this.writing.then(async () => {
      const data = await this.options.seal(text), temp = this.options.file + ".tmp";
      await fs.promises.mkdir(path.dirname(this.options.file), { recursive: true });
      await fs.promises.writeFile(temp, data, { mode: 0o600 });
      await replace(temp, this.options.file);
    });
    this.writing = write.catch(error => this.options.log?.(error));
    return write;
  }
}
