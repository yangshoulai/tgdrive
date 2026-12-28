// 平台账号（docs/desktop-client-design.md §7.9「平台登录」）：本机解析 X、YouTube 需要登录时使用的 Cookie。
// 来源：下载任务里提供过的 Cookie（抓取脚本交接或导入的文件，解析成功后记住）、设置里导入的 cookies.txt，
// 或在应用内登录（X：持久会话 persist:platform-x，每次使用时从会话现取，会话自己续期）。
// 加密保存（外壳注入 encrypt/decrypt，即 safeStorage），退出 Tessera 账号或更换服务器时清除。不依赖 Electron，便于测试。
import fs from "node:fs";
import path from "node:path";
import { cookiesFile, hasLogin } from "./ytdlp.js";
import { replaceSync } from "../replace.js";

export type PlatformSite = "x" | "youtube";
export type LoginSource = "saved" | "import" | "login";
export type PlatformLogin = { site: PlatformSite; source: LoginSource; updated: number };
type Entry = { source: LoginSource; cookies: string | null; updated: number };

const SITES: PlatformSite[] = ["x", "youtube"];
const DOMAINS: Record<PlatformSite, string> = { x: "x.com", youtube: "youtube.com" };

export type PlatformLoginsOptions = {
  file: string;
  encrypt: (text: string) => string;
  decrypt: (text: string) => string;
  /** 应用内登录的会话里现取 Cookie（Netscape 文本）；会话里没有登录时返回 null。 */
  live?: (site: PlatformSite) => Promise<string | null>;
  /** 清除应用内登录的会话。 */
  clearLive?: (site: PlatformSite) => Promise<void>;
};

export class PlatformLogins {
  private entries: Partial<Record<PlatformSite, Entry>> = {};

  constructor(private readonly options: PlatformLoginsOptions) {
    try {
      const raw = JSON.parse(fs.readFileSync(options.file, "utf8")) as Partial<Record<PlatformSite, { source?: unknown; cookies?: unknown; updated?: unknown }>>;
      for (const site of SITES) {
        const item = raw[site];
        if (!item || !["saved", "import", "login"].includes(item.source as string) || typeof item.updated !== "number") continue;
        const cookies = typeof item.cookies === "string" ? options.decrypt(item.cookies) : null;
        if (item.source !== "login" && !cookies) continue;
        this.entries[site] = { source: item.source as LoginSource, cookies, updated: item.updated };
      }
    } catch { /* 没有记录，或钥匙串已更换而解不开：当作没有保存 */ }
  }

  list(): PlatformLogin[] {
    return SITES.flatMap(site => { const entry = this.entries[site]; return entry ? [{ site, source: entry.source, updated: entry.updated }] : []; });
  }

  /** 解析时使用的 Cookie（Netscape 文本）；没有保存时为 null。 */
  async get(site: PlatformSite): Promise<string | null> {
    const entry = this.entries[site];
    if (!entry) return null;
    if (entry.source === "login") return (await this.options.live?.(site).catch(() => null)) ?? null;
    return entry.cookies;
  }

  /** 记住一份带登录凭据的 Cookie。text 可以是 cookies.txt 或 name=value 文本；没有登录凭据时报错。 */
  save(site: PlatformSite, text: string, source: Exclude<LoginSource, "login">) {
    const cookies = cookiesFile(text, DOMAINS[site]);
    if (!hasLogin(cookies, site)) throw new Error(site === "x" ? "这份 Cookie 里没有 X 的登录凭据（auth_token）" : "这份 Cookie 里没有 YouTube 的登录凭据（SID）");
    this.entries[site] = { source, cookies, updated: Date.now() };
    this.write();
  }

  /** 应用内登录完成：只记下来源，Cookie 每次从会话现取。 */
  markLogin(site: PlatformSite) {
    this.entries[site] = { source: "login", cookies: null, updated: Date.now() };
    this.write();
  }

  async clear(site?: PlatformSite) {
    for (const item of site ? [site] : SITES) {
      const entry = this.entries[item];
      delete this.entries[item];
      if (entry?.source === "login" || !site) await this.options.clearLive?.(item).catch(() => undefined);
    }
    this.write();
  }

  private write() {
    const data: Record<string, unknown> = {};
    for (const site of SITES) {
      const entry = this.entries[site];
      if (entry) data[site] = { source: entry.source, updated: entry.updated, cookies: entry.cookies ? this.options.encrypt(entry.cookies) : null };
    }
    fs.mkdirSync(path.dirname(this.options.file), { recursive: true });
    const temp = this.options.file + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    replaceSync(temp, this.options.file);
  }
}
