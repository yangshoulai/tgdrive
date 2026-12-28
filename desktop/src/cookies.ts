// 网关的 Cookie 罐（docs/desktop-client-design.md §7.2）。
// M0 验证：Chromium 不保存协议处理器响应里的 Set-Cookie，所以由主进程保存服务器下发的 Cookie，转发时附上。
// Cookie 跟随本地档案；外壳在修改服务器地址前持久化清空，避免旧会话被转发给另一台服务器。
// 持久化时用 safeStorage 加密（macOS 钥匙串、Windows DPAPI）；页面始终看不到这些 Cookie。
import { safeStorage } from "electron";
import fs from "node:fs";
import path from "node:path";
import { replace } from "./replace.js";

export type CookieEntry = { name: string; value: string; path: string; expires: number | null };
type Entry = CookieEntry;

/** 用系统安全存储加密；系统不支持时与旧版本一样按原文保存，文件只有本人可读。 */
export const seal = async (text: string) => await safeStorage.isAsyncEncryptionAvailable() ? safeStorage.encryptStringAsync(text) : Buffer.from(text, "utf8");
export const unseal = async (raw: Buffer) => await safeStorage.isAsyncEncryptionAvailable() ? (await safeStorage.decryptStringAsync(raw)).result : raw.toString("utf8");

export class CookieJar {
  private entries = new Map<string, Entry>();

  private writing: Promise<void> = Promise.resolve();

  private constructor(private file: string | null) {}

  /** 只在内存中保存（自检用）。 */
  static memory() { return new CookieJar(null); }

  /** 从加密文件读取；没有文件或无法解密时从空开始，等同于需要重新登录。 */
  static async open(file: string) {
    const jar = new CookieJar(file);
    try {
      const text = await unseal(fs.readFileSync(file));
      for (const entry of JSON.parse(text) as Entry[]) jar.entries.set(`${entry.name};${entry.path}`, entry);
    } catch { /* 从空开始 */ }
    return jar;
  }

  /** 等待已排队的写入完成。 */
  flush() { return this.writing; }

  /** 生成转发请求的 Cookie 头；没有可用 Cookie 时返回 null。 */
  header(requestPath: string, now = Date.now()): string | null {
    let changed = false;
    const parts: string[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.expires !== null && entry.expires <= now) { this.entries.delete(key); changed = true; continue; }
      if (pathMatches(requestPath, entry.path)) parts.push(`${entry.name}=${entry.value}`);
    }
    if (changed) this.save();
    return parts.length ? parts.join("; ") : null;
  }

  /** 记录服务器响应里的 Set-Cookie。 */
  store(setCookies: string[], requestPath: string, now = Date.now()) {
    if (!setCookies.length) return;
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      let cookiePath = defaultPath(requestPath), expires: number | null = null, maxAge: number | null = null;
      for (const attr of attrs) {
        const [rawKey, ...rest] = attr.split("=");
        const key = rawKey.trim().toLowerCase(), val = rest.join("=").trim();
        if (key === "path" && val.startsWith("/")) cookiePath = val;
        else if (key === "max-age" && /^-?\d+$/.test(val)) maxAge = Number(val);
        else if (key === "expires") { const t = Date.parse(val); if (!Number.isNaN(t)) expires = t; }
      }
      if (maxAge !== null) expires = now + maxAge * 1000;
      const key = `${name};${cookiePath}`;
      if (expires !== null && expires <= now) this.entries.delete(key);
      else this.entries.set(key, { name, value, path: cookiePath, expires });
    }
    this.save();
  }

  /** 恢复请求的服务器已冻结时调用，旧记录从磁盘清除后才能提交新地址。 */
  clear() { return this.replace([]); }

  /** 全部 Cookie，切换账号时存到账号列表里；不交给页面。 */
  all(): CookieEntry[] { return [...this.entries.values()]; }

  /** 换成另一个账号的 Cookie；没能写进磁盘时保持原样。 */
  async replace(entries: CookieEntry[]) {
    const previous = this.entries;
    this.entries = new Map(entries.map(entry => [`${entry.name};${entry.path}`, entry]));
    try { await this.save(); }
    catch (error) { this.entries = previous; throw error; }
  }

  /** 只用于自检与诊断：列出 Cookie 名称、路径与是否会话 Cookie，不含值。 */
  describe() { return [...this.entries.values()].map(e => ({ name: e.name, path: e.path, session: e.expires === null })); }

  private save() {
    const file = this.file;
    if (!file) return this.writing;
    // 会话 Cookie（没有 Max-Age／Expires）不落盘，与浏览器行为一致。写入按顺序排队，后一次总是最新状态。
    const text = JSON.stringify([...this.entries.values()].filter(e => e.expires !== null));
    const write = this.writing.then(async () => {
      const data = await seal(text);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const temp = file + ".tmp";
      await fs.promises.writeFile(temp, data, { mode: 0o600 });
      await replace(temp, file);
    });
    this.writing = write.catch(error => console.error("保存 Cookie 失败", error));
    return write;
  }
}

function pathMatches(requestPath: string, cookiePath: string) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

function defaultPath(requestPath: string) {
  const i = requestPath.lastIndexOf("/");
  return i <= 0 ? "/" : requestPath.slice(0, i);
}
