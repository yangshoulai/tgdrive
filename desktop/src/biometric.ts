import { replaceSync } from "./replace.js";
/**
 * 用 Touch ID／Windows Hello 解锁私密空间（docs/desktop-client-design.md §4.6）。不依赖 Electron：加密、系统验证与确认对话框由调用方注入。
 *
 * - 用登录密码解锁成功后，询问是否以后用它解锁；同意并通过一次系统验证后，把登录密码加密保存
 *   （safeStorage：macOS 钥匙串、Windows DPAPI），记录属于哪台服务器上的哪个账号。
 * - 解锁：先通过系统验证，再由主进程自己提交 /api/user/v1/private/unlock，把授权交给页面；密码不回到页面。
 * - 服务器拒绝这个密码（400：密码不正确或已修改）时删除保存的密码，改回手动输入。
 * - 关闭、退出登录、修改登录密码、换服务器或账号时删除（换服务器或账号时因归属不符而不可用，下次写入时覆盖）。
 */
import fs from "node:fs";
import path from "node:path";
import type { Upstream } from "./engine/keys.js";

export type BiometricOptions = {
  /** 每个账号一份，切换后各用各的。 */ file: string | (() => string);
  upstream: Upstream;
  /** 当前服务器地址；未设置时不可用。 */
  server: () => string | null;
  /** 系统能否进行生物识别验证。 */
  supported: () => boolean | Promise<boolean>;
  /** 界面上的名称：Touch ID 或 Windows Hello。 */
  label?: string;
  /** 弹出系统验证；通过返回 true，取消或失败返回 false。 */
  prompt: (reason: string) => Promise<boolean>;
  /** 询问是否启用（原生对话框）。 */
  confirm: () => Promise<boolean>;
  encrypt: (text: string) => Promise<Buffer>;
  decrypt: (data: Buffer) => Promise<string>;
};

type Saved = { account: string; secret: string };
export type BiometricStatus = { supported: boolean; enabled: boolean };

export class BiometricUnlock {
  private declined = new Set<string>();
  private version = 0;

  constructor(private readonly options: BiometricOptions) {}

  private get label() { return this.options.label ?? "Touch ID"; }
  private get file() { return typeof this.options.file === "string" ? this.options.file : this.options.file(); }

  async status(): Promise<BiometricStatus> {
    if (!await this.options.supported()) return { supported: false, enabled: false };
    const account = await this.account().catch(() => null);
    return { supported: true, enabled: Boolean(account && this.read()?.account === account) };
  }

  /** 用登录密码解锁成功后调用：未启用时询问一次（同一次运行里拒绝过就不再问），同意并通过验证后保存。 */
  async offer(password: string): Promise<boolean> {
    if (!password || password.length > 1024 || !await this.options.supported()) return false;
    const version = this.version;
    const account = await this.account();
    if (!account || version !== this.version || this.declined.has(account)) return false;
    if (this.read()?.account === account) {
      // 已启用：密码可能在别处改过又用新密码解锁了，保存最新的。
      return this.save(account, password, version);
    }
    if (!await this.options.confirm()) { this.declined.add(account); return false; }
    return this.enroll(password, account, version);
  }

  /** 在设置里开启：需要先输入一次登录密码。 */
  async enable(password: string): Promise<boolean> {
    if (!password || password.length > 1024) throw new Error("请输入账号登录密码");
    if (!await this.options.supported()) throw new Error(`这台电脑不能使用 ${this.label}`);
    const version = this.version;
    const account = await this.account();
    if (!account) throw new Error("请先登录");
    // 先核对密码：用它解锁一次，错误时不保存。
    const response = await this.submit(password, version);
    if (!response.ok) throw new Error(await this.reason(response, "登录密码不正确"));
    return this.enroll(password, account, version);
  }

  disable() {
    this.version++;
    try { fs.rmSync(this.file, { force: true }); } catch { /* 文件已不存在 */ }
  }

  /** 用 Touch ID 解锁：返回服务器给的私密授权。 */
  async unlock(): Promise<unknown> {
    if (!await this.options.supported()) throw new Error(`这台电脑不能使用 ${this.label}`);
    const version = this.version;
    const saved = this.read(), account = await this.account();
    if (!saved || !account || saved.account !== account) throw new Error(`还没有为这个账号启用 ${this.label} 解锁`);
    if (!await this.options.prompt("解锁私密空间")) throw new Error("没有通过验证");
    let password: string;
    try { password = await this.options.decrypt(Buffer.from(saved.secret, "base64")); }
    catch { this.requireCurrent(version); this.disable(); throw new Error("保存的密码无法读取，请输入登录密码解锁"); }
    const response = await this.submit(password, version);
    this.requireCurrent(version);
    if (response.status === 400) {
      this.disable();
      throw new Error(`登录密码已修改，请输入新密码解锁（之后可以重新启用 ${this.label}）`);
    }
    if (!response.ok) throw new Error(await this.reason(response, "解锁失败，请稍后重试"));
    return response.json();
  }

  private async enroll(password: string, account: string, version: number) {
    if (version !== this.version || !await this.options.prompt(`启用 ${this.label} 解锁私密空间`)) return false;
    return this.save(account, password, version);
  }

  private async save(account: string, password: string, version: number) {
    const secret = (await this.options.encrypt(password)).toString("base64");
    if (version !== this.version) return false;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + ".tmp";
    fs.writeFileSync(temp, JSON.stringify({ account, secret } satisfies Saved), { mode: 0o600 });
    replaceSync(temp, this.file);
    return true;
  }

  private read(): Saved | null {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Saved>;
      return typeof value.account === "string" && typeof value.secret === "string" ? { account: value.account, secret: value.secret } : null;
    } catch { return null; }
  }

  /** 归属：服务器地址加账号编号。换服务器或账号后保存的密码不再使用。 */
  private async account(): Promise<string | null> {
    const server = this.options.server();
    if (!server) return null;
    const me = await this.options.upstream("/api/auth/v1/me");
    if (!me.ok) return null;
    const body = await me.json() as { id?: unknown };
    return typeof body.id === "number" ? `${server}#${body.id}` : null;
  }

  private async submit(password: string, version: number): Promise<Response> {
    this.requireCurrent(version);
    const me = await this.options.upstream("/api/auth/v1/me");
    if (!me.ok) throw new Error("请先登录");
    const csrf = String((await me.json() as { csrf_token?: unknown }).csrf_token ?? "");
    this.requireCurrent(version);
    return this.options.upstream("/api/user/v1/private/unlock", { method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ password }) });
  }

  private requireCurrent(version: number) {
    if (version !== this.version) throw new Error("登录状态已改变，请重新解锁");
  }

  private async reason(response: Response, fallback: string) {
    try { const body = await response.json() as { error?: { message?: unknown }; message?: unknown }; return String(body.error?.message ?? body.message ?? fallback); }
    catch { return fallback; }
  }
}
