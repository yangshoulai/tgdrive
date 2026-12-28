/**
 * 用 Touch ID／Windows Hello 登录（docs/desktop-client-design.md §4.6）。不依赖 Electron：加密、系统验证与确认对话框由调用方注入。
 *
 * - 用密码登录成功后询问一次是否启用；同意并通过一次系统验证后，把登录密码加密保存（safeStorage）。每个账号单独启用。
 * - 登录：先通过系统验证，再由主进程提交登录（经网关，与页面自己登录走同一条路）；密码不回到页面，页面只看得到邮箱。
 * - 服务器拒绝这个密码（401：已修改，或账号不可用）时删除，改回手动输入。
 * - 退出登录后保留，下次可以直接登录；在设置里关闭、修改密码、从这台电脑移除账号、更换服务器时删除。
 */
import fs from "node:fs";
import path from "node:path";
import type { Upstream } from "./engine/keys.js";
import type { Verifier } from "./verifier.js";
import { replaceSync } from "./replace.js";

export type BiometricLoginOptions = {
  file: string;
  verifier: Pick<Verifier, "label" | "available" | "verify">;
  server: () => string | null;
  /** 带当前登录会话的请求：确认账号、核对密码。 */
  upstream: Upstream;
  /** 提交登录，成功后新会话在应用里生效。 */
  submit: (body: { username: string; password: string; remember: boolean }) => Promise<Response>;
  /** 询问是否启用（原生对话框）。 */
  confirm: (username: string) => Promise<boolean>;
  encrypt: (text: string) => Promise<Buffer>;
  decrypt: (data: Buffer) => Promise<string>;
};

type Item = { server: string; id: number; username: string; /** 询问时选了「暂不」：不再问，没有密码。 */ secret: string | null };
type Account = { server: string; id: number; username: string };
const MAX_ITEMS = 40;

export class BiometricLogin {
  /** 关闭、移除、更换服务器时加一：在这之前开始、还在等验证的操作不得再保存或提交。 */
  private version = 0;
  private busy = false;

  constructor(private readonly options: BiometricLoginOptions) {}

  /** 当前登录的账号：设置页显示。 */
  async status(): Promise<{ supported: boolean; enabled: boolean }> {
    if (!await this.options.verifier.available()) return { supported: false, enabled: false };
    const account = await this.account().catch(() => null);
    return { supported: true, enabled: Boolean(account && this.find(account)?.secret) };
  }

  /** 登录页：当前服务器上可以直接登录的邮箱。 */
  async list(): Promise<string[]> {
    const server = this.options.server();
    if (!server || !await this.options.verifier.available()) return [];
    return this.read().filter(item => item.server === server && item.secret).map(item => item.username);
  }

  /** 用密码登录成功后调用：没有启用也没有拒绝过时询问一次。已启用时改存这次的密码。 */
  async offer(password: string): Promise<boolean> {
    if (!valid(password) || !await this.options.verifier.available()) return false;
    const version = this.version, account = await this.account();
    if (!account || version !== this.version) return false;
    const known = this.find(account);
    if (known?.secret) return this.save(account, password, version);
    if (known) return false;
    if (!await this.options.confirm(account.username)) {
      if (version === this.version) this.put({ ...account, secret: null });
      return false;
    }
    return this.enroll(account, password, version);
  }

  /** 在设置里开启：先核对密码，错误时不保存。 */
  async enable(password: string): Promise<boolean> {
    if (!valid(password)) throw new Error("请输入账号登录密码");
    const { label } = this.options.verifier;
    if (!await this.options.verifier.available()) throw new Error(`这台电脑不能使用 ${label}`);
    const version = this.version, account = await this.account();
    if (!account) throw new Error("请先登录");
    const response = await this.options.upstream("/api/user/v1/private/unlock", { method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": account.csrf }, body: JSON.stringify({ password }) });
    if (!response.ok) throw new Error(await reason(response, "登录密码不正确"));
    await response.body?.cancel();
    return this.enroll(account, password, version);
  }

  /** 用系统验证登录，返回服务器的会话信息。 */
  async login(username: string, remember: boolean): Promise<unknown> {
    if (this.busy) throw new Error("正在登录，请稍候");
    this.busy = true;
    try {
      const { label, available, verify } = this.options.verifier;
      const version = this.version, server = this.options.server();
      const item = this.read().find(item => item.server === server && item.username === username && item.secret);
      if (!item || !await available()) throw new Error(`还不能用 ${label} 登录这个账号，请输入密码`);
      const current = () => { if (version !== this.version || server !== this.options.server()) throw new Error("登录信息已改变，请重试"); };
      if (!await verify(`登录 ${username}`)) throw new Error("没有通过验证，可以重试或输入密码");
      current();
      let password: string;
      try { password = await this.options.decrypt(Buffer.from(item.secret!, "base64")); }
      catch { current(); this.drop(item); throw new Error("保存的密码无法读取，请输入密码登录"); }
      current();
      const response = await this.options.submit({ username, password, remember });
      if (response.status === 401) {
        await response.body?.cancel();
        if (version === this.version) this.drop(item);
        throw new Error(`密码已修改或账号不可用，请输入密码登录（之后可以重新启用 ${label}）`);
      }
      if (!response.ok) throw new Error(response.status === 429 ? "登录失败次数过多，请 15 分钟后再试"
        : response.status === 503 ? "系统当前已锁定，请联系管理员解锁后再登录" : await reason(response, "登录失败，请稍后重试"));
      return await response.json();
    } finally { this.busy = false; }
  }

  /** 设置里关闭：当前登录的账号。留下记录，下次用密码登录时不再询问。 */
  async disable() {
    const account = await this.account();
    if (!account) throw new Error("请先登录");
    this.version++;
    this.put({ server: account.server, id: account.id, username: account.username, secret: null });
  }
  /** 修改了登录密码：删除旧密码，下次用新密码登录时重新询问。 */
  changed(id: number | null | undefined) { this.remove(item => item.id === id); }
  /** 从这台电脑移除账号。 */
  forget(username: string) { this.remove(item => item.username === username); }
  /** 更换服务器。 */
  clear() { this.version++; this.write([]); }
  /** 登录邮箱改了：按账号编号更新，否则之后登录会用旧邮箱。 */
  renamed(id: unknown, username: unknown) {
    const server = this.options.server(), items = this.read();
    const item = items.find(item => item.server === server && item.id === id);
    if (!item || typeof username !== "string" || !username || item.username === username) return;
    this.write(items.map(other => other === item ? { ...item, username } : other));
  }

  private async enroll(account: Account, password: string, version: number) {
    if (version !== this.version || !await this.options.verifier.verify(`启用 ${this.options.verifier.label} 登录`)) return false;
    return this.save(account, password, version);
  }
  private async save({ server, id, username }: Account, password: string, version: number) {
    const secret = (await this.options.encrypt(password)).toString("base64");
    if (version !== this.version || server !== this.options.server()) return false;
    this.put({ server, id, username, secret });
    return true;
  }

  private find(account: Account) { return this.read().find(item => item.server === account.server && item.id === account.id); }
  private put(next: Item) { this.write([...this.read().filter(item => item.server !== next.server || item.id !== next.id), next].slice(-MAX_ITEMS)); }
  private drop(item: Item) { this.write(this.read().filter(other => other.server !== item.server || other.id !== item.id)); }
  private remove(match: (item: Item) => boolean) {
    const server = this.options.server();
    this.version++;
    this.write(this.read().filter(item => item.server !== server || !match(item)));
  }

  private read(): Item[] {
    try {
      const value = JSON.parse(fs.readFileSync(this.options.file, "utf8")) as { items?: unknown };
      return Array.isArray(value.items) ? (value.items as Item[]).filter(item => typeof item?.server === "string" && Number.isSafeInteger(item.id)
        && typeof item.username === "string" && (item.secret === null || typeof item.secret === "string")) : [];
    } catch { return []; }
  }
  private write(items: Item[]) {
    if (!items.length) { fs.rmSync(this.options.file, { force: true }); return; }
    fs.mkdirSync(path.dirname(this.options.file), { recursive: true });
    const temp = this.options.file + ".tmp";
    fs.writeFileSync(temp, JSON.stringify({ items }), { mode: 0o600 });
    replaceSync(temp, this.options.file);
  }

  private async account(): Promise<Account & { csrf: string } | null> {
    const server = this.options.server();
    if (!server) return null;
    const me = await this.options.upstream("/api/auth/v1/me");
    if (!me.ok) { await me.body?.cancel(); return null; }
    const body = await me.json() as { bucket_id?: unknown; username?: unknown; csrf_token?: unknown };
    return typeof body.bucket_id === "number" && typeof body.username === "string" && server === this.options.server()
      ? { server, id: body.bucket_id, username: body.username, csrf: String(body.csrf_token ?? "") } : null;
  }
}

const valid = (password: string) => Boolean(password) && password.length <= 1024;
async function reason(response: Response, fallback: string) {
  try { const body = await response.json() as { error?: { message?: unknown } }; return String(body.error?.message ?? fallback); }
  catch { return fallback; }
}
