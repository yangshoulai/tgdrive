// 平台视频（YouTube、X）的本机下载（docs/desktop-client-design.md §7.9）：用 yt-dlp 官方单文件版解析与下载，
// 合并音视频用随应用附带的 FFmpeg。yt-dlp 不打进安装包：第一次使用时从官方发布下载并按 SHA2-256SUMS 校验，
// 存在应用数据目录的 tools/ 里；之后每天最多用 yt-dlp -U 自我更新一次（它会校验签名）。
// YouTube 的签名挑战需要 JavaScript 运行时：用 Electron 自带的 Node（ELECTRON_RUN_AS_NODE=1）。不依赖 Electron，便于测试。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cancelled } from "./http.js";
import { platformOf, type FetchRequest } from "./request.js";
import { replaceSync } from "../replace.js";

const RELEASES = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
const UPDATE_EVERY = 24 * 3600_000;

export type YtDlpOptions = {
  dir: string;
  /** 下载 yt-dlp 本体用（应用里经 net.request 与配置的网络代理）。 */
  fetcher: (url: string, signal: AbortSignal) => Promise<Response>;
  /** 作为 JavaScript 运行时的 Node 可执行文件（应用里是 Electron 本身）。 */
  node: string | null;
  ffmpeg: () => string | null;
  /** 每次开始或重试下载时读取本机的下载连接数（1–16）。 */
  connections?: () => number;
  /** 访问某个网址时使用的代理（http://主机:端口），没有时为 null。 */
  proxy?: (url: string) => Promise<string | null>;
  /** 测试用：直接指定 yt-dlp 可执行文件，不下载。 */
  binary?: string;
};

export type Progress = { downloaded: number; total: number | null; speed: number };
export type Cookies = { text: string; site: "x" | "youtube" } | null;
export type XPublicApi = "syndication";
/** 平台拒绝了提供的登录凭据（过期、已退出或账号不符）：保存的平台账号据此清除。 */
export class LoginRejected extends Error {}

/** cookies.txt 里是否有平台的登录凭据：X 的 auth_token，YouTube 的 SID／__Secure-1PSID／__Secure-3PSID。 */
export function hasLogin(netscape: string, site: "x" | "youtube") {
  const names = site === "x" ? ["auth_token"] : ["SID", "__Secure-1PSID", "__Secure-3PSID"];
  return netscape.split("\n").some(line => { const fields = line.split("\t"); return fields.length === 7 && names.includes(fields[5]) && Boolean(fields[6]); });
}

export class XVideoNotFound extends Error {
  constructor(readonly guest = false) { super("本机未识别到这条 X 帖子里可下载的视频"); }
}
const DOMAINS = { x: "x.com", youtube: "youtube.com" };
const COOKIE_DOMAINS: Record<string, string[]> = { "x.com": ["x.com", "twitter.com"], "youtube.com": ["youtube.com", "google.com"] };

export function assetName(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return "yt-dlp_macos";
  if (platform === "win32") return arch === "arm64" ? "yt-dlp_arm64.exe" : "yt-dlp.exe";
  return "yt-dlp_linux";
}

type CookieRecord = { domain: string; path: string; secure: string; expires: string; name: string; value: string; httpOnly: boolean };

function checkCookie(record: CookieRecord) {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(record.name) || record.value.length > 8192) throw new Error("Cookie 名称或长度不正确");
  if (!record.path.startsWith("/") || record.path.length > 1024 || /[\x00-\x1f\x7f]/.test(record.path + record.value)) {
    throw new Error("Cookie 包含不合法的路径或控制字符");
  }
  if (/[^\x00-\xff]/.test(record.value)) throw new Error("Cookie 必须符合 HTTP 字符编码");
  return record;
}

function cookiePairs(text: string, domain: string) {
  return text.split(/[;\n]/).map(pair => pair.trim().replace(/^Cookie:\s*/i, "")).filter(Boolean).map(pair => {
    const at = pair.indexOf("=");
    if (at <= 0) throw new Error("Cookie 文本应为 name=value，以分号分隔");
    return checkCookie({ domain: `.${domain}`, path: "/", secure: "TRUE", expires: "0",
      name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), httpOnly: false });
  });
}

function cookieRecords(text: string, domain: string): CookieRecord[] {
  text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Cookie 文本也可能用制表符缩进，由文件头或实际的七个字段识别 Netscape 格式。
  if (!/^# (?:Netscape )?HTTP Cookie File/m.test(text) && !text.split("\n").some(line => line.split("\t").length === 7)) {
    return cookiePairs(text, domain);
  }
  const domains = COOKIE_DOMAINS[domain] ?? [domain];
  const records = new Map<string, CookieRecord>(), legacy = new Map<string, CookieRecord>();
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue;
    const fields = line.split("\t");
    if (fields.length !== 7) throw new Error("请使用 Netscape cookies.txt 格式，或 Cookie 请求头文本");
    const [rawDomain, include, path, secure, expires, name, value] = fields;
    const cookieDomain = rawDomain.replace(/^#HttpOnly_/, "").toLowerCase();
    const host = cookieDomain.replace(/^\./, "");
    if (!domains.some(parent => host === parent || host.endsWith("." + parent))) continue;
    if (!["TRUE", "FALSE"].includes(include) || (include === "TRUE") !== cookieDomain.startsWith(".")
      || !["TRUE", "FALSE"].includes(secure) || !/^\d+$/.test(expires)) {
      throw new Error("Cookie 的域、有效期或格式不正确");
    }
    const oldRoot = domain === "x.com" && host === "twitter.com";
    const record = checkCookie({ domain: oldRoot ? (include === "TRUE" ? ".x.com" : "x.com") : cookieDomain,
      path, secure, expires, name, value, httpOnly: rawDomain.startsWith("#HttpOnly_") });
    const destination = oldRoot ? legacy : records;
    destination.set(`${record.domain}\t${path}\t${name}`, record);
  }
  // 相同域和路径上的现行 Cookie 优先，旧域适配不扩大子域范围。
  return [...records.values(), ...[...legacy].filter(([key]) => !records.has(key)).map(([, record]) => record)];
}

const cookieKey = ({ domain, path, name }: CookieRecord) => `${domain}\t${path}\t${name}`;
const unexpired = (record: CookieRecord, now: number) => Number(record.expires) === 0 || Number(record.expires) > now;

/** 合并明确填写的 Cookie，保留文件原有域、路径和有效期。 */
export function combineCookies(text: string, headers: FetchRequest["headers"], site: "x" | "youtube"): string | null {
  const domain = DOMAINS[site];
  const headerValues = headers.filter(([name]) => name.toLowerCase() === "cookie").map(([, value]) => value);
  if (Buffer.byteLength(text) + Buffer.byteLength(headerValues.join("; ")) > 32768) throw new Error("Cookie 文本不能超过 32 KB");
  if (!text.trim() && !headerValues.some(value => value.trim())) return null;
  const imported = cookieRecords(text, domain);
  const raw = headerValues.flatMap(value => cookiePairs(value, domain));
  const now = Date.now() / 1000;
  const account = (record: CookieRecord) => record.name === "auth_token" && record.path === "/"
    && ["x.com", ".x.com", "api.x.com", ".api.x.com"].includes(record.domain) && record.value && unexpired(record, now);
  const importedAccount = site === "x" ? imported.find(account) : undefined;
  const changesAccount = importedAccount && raw.some(record => record.name === "auth_token" && record.value !== importedAccount.value);
  const entries = new Map<string, CookieRecord>();
  for (const record of raw) {
    // 如果文件提供了另一个账号，别混用命令中旧账号的登录和 CSRF 凭据。
    if (changesAccount && (record.name === "auth_token" || record.name === "ct0")) continue;
    entries.set(cookieKey(record), record);
  }
  for (const record of imported) {
    if (unexpired(record, now) || !entries.has(cookieKey(record))) entries.set(cookieKey(record), record);
  }
  return serializeCookies([...entries.values()], site);
}

function serializeCookies(entries: CookieRecord[], site: "x" | "youtube") {
  if (!entries.length) throw new Error("Cookie 文件中没有找到该平台的 Cookie");
  if (entries.length > 128) throw new Error("同一平台最多导入 128 个 Cookie");
  const now = Date.now() / 1000;
  const records = entries.filter(record => unexpired(record, now));
  if (site === "x" && entries.some(record => record.name === "auth_token")
    && !records.some(record => record.name === "auth_token" && record.value)) {
    throw new Error("X 登录 Cookie 已过期或为空，请重新导出后重试本机解析");
  }
  if (!records.length) throw new Error("该平台的 Cookie 已过期，请重新导出后重试");
  return ["# Netscape HTTP Cookie File", ...records.map(record => [
    (record.httpOnly ? "#HttpOnly_" : "") + record.domain, record.domain.startsWith(".") ? "TRUE" : "FALSE",
    record.path, record.secure, record.expires, record.name, record.value,
  ].join("\t"))].join("\n") + "\n";
}

export function cookiesFile(text: string, domain: string): string {
  return serializeCookies(cookieRecords(text, domain), domain === "x.com" ? "x" : "youtube");
}

export class YtDlp {
  private installing: Promise<string> | null = null;
  constructor(private readonly options: YtDlpOptions) {}

  private get file() { return this.options.binary ?? path.join(this.options.dir, assetName()); }

  /** 取得可用的 yt-dlp（没有时下载并校验）；每天最多检查一次更新。 */
  async ensure(signal?: AbortSignal): Promise<string> {
    if (this.options.binary) return this.options.binary;
    if (!fs.existsSync(this.file)) {
      this.installing ??= this.install().finally(() => { this.installing = null; });
      return this.installing;
    }
    const stamp = path.join(this.options.dir, "checked");
    const checked = fs.existsSync(stamp) ? fs.statSync(stamp).mtimeMs : 0;
    if (Date.now() - checked > UPDATE_EVERY) {
      fs.writeFileSync(stamp, new Date().toISOString());
      // 自我更新失败（断网、限流）不影响这次使用旧版本。
      await this.baseArgs(RELEASES, null).then(args => this.run([...args, "-U"], { signal, timeout: 120_000 })).catch(() => undefined);
    }
    return this.file;
  }

  private async install(): Promise<string> {
    fs.mkdirSync(this.options.dir, { recursive: true });
    const name = assetName();
    const signal = AbortSignal.timeout(120_000);
    const sums = await this.options.fetcher(RELEASES + "SHA2-256SUMS", signal);
    if (!sums.ok) throw new Error(`无法下载 yt-dlp（HTTP ${sums.status}）`);
    const expected = (await sums.text()).split("\n").map(line => line.trim().split(/\s+/)).find(parts => parts[1] === name)?.[0];
    if (!expected) throw new Error("yt-dlp 的校验文件里没有当前系统的版本");
    const response = await this.options.fetcher(RELEASES + name, signal);
    if (!response.ok) throw new Error(`无法下载 yt-dlp（HTTP ${response.status}）`);
    const data = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(data).digest("hex") !== expected) throw new Error("下载的 yt-dlp 校验失败，请稍后重试");
    const temp = this.file + ".part";
    fs.writeFileSync(temp, data, { mode: 0o755 });
    replaceSync(temp, this.file);
    fs.writeFileSync(path.join(this.options.dir, "checked"), new Date().toISOString());
    return this.file;
  }

  /** 把 Cookie 写成临时的 cookies.txt，用完删除（只在本机，任务结束即清除）。 */
  private async withCookies<T>(cookies: Cookies, run: (file: string | null) => Promise<T>): Promise<T> {
    if (!cookies) return run(null);
    const contents = cookiesFile(cookies.text, DOMAINS[cookies.site]);
    const root = path.join(this.options.dir, "cookies");
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await fs.promises.mkdtemp(path.join(root, "request-"));
    const file = path.join(dir, "cookies.txt");
    try {
      await fs.promises.writeFile(file, contents, { mode: 0o600, flag: "wx" });
      return await run(file);
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined); }
  }

  private async baseArgs(url: string, cookies: string | null) {
    const args = ["--no-playlist", "--no-warnings", "--no-config", "--no-cache-dir"];
    if (this.options.node) args.push("--no-js-runtimes", "--js-runtimes", `node:${this.options.node}`);
    if (this.options.proxy) args.push("--proxy", await this.options.proxy(url) ?? "");
    if (cookies) args.push("--cookies", cookies);
    return args;
  }

  private async mediaArgs(request: FetchRequest, cookies: string | null, publicApi?: XPublicApi) {
    const args = await this.baseArgs(request.url, cookies);
    const site = platformOf(request.url);
    const agent = request.headers.find(([name]) => name.toLowerCase() === "user-agent")?.[1];
    if (agent) {
      if (agent.length > 1024) throw new Error("User-Agent 不能超过 1024 个字符");
      args.push(`--add-headers=User-Agent:${agent}`);
    }
    // yt-dlp 会把普通请求头用于后续来源。只传同平台 HTTPS 的来源地址，避免把页面路径或签名带到后续来源。
    const referer = request.headers.find(([name]) => name.toLowerCase() === "referer")?.[1];
    const origin = referer && URL.canParse(referer) ? new URL(referer) : null;
    if (site && origin?.protocol === "https:" && !origin.username && !origin.password && platformOf(origin.href) === site) {
      args.push(`--add-headers=Referer:${origin.origin}/`);
    }
    if (site === "x" && publicApi === "syndication" && !cookies) args.push("--extractor-args", "twitter:api=syndication");
    return args;
  }

  private run(args: string[], { signal, timeout = 0, onLine, site }: {
    signal?: AbortSignal; timeout?: number; onLine?: (line: string) => void; site?: "x" | "youtube" | null;
  }): Promise<string> {
    if (signal?.aborted) return Promise.reject(new Cancelled());
    return new Promise((resolve, reject) => {
      const child = spawn(this.file, args, { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PYTHONIOENCODING: "utf-8" } });
      let out = "", err = "", buffer = "";
      child.stdout.on("data", (data: Buffer) => {
        const text = data.toString("utf8");
        if (!onLine) { out += text; return; }
        buffer += text;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) onLine(line);
      });
      child.stderr.on("data", (data: Buffer) => { err = (err + data.toString("utf8")).slice(-6000); });
      const kill = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", kill, { once: true });
      let timedOut = false;
      const timer = timeout ? setTimeout(() => { timedOut = true; kill(); }, timeout) : null;
      child.once("error", error => { if (timer) clearTimeout(timer); reject(new Error(`无法启动 yt-dlp：${error.message}`)); });
      child.once("close", code => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
        if (signal?.aborted) { reject(new Cancelled()); return; }
        if (timedOut) { reject(new Error("本机读取平台响应超时，请稍后重试")); return; }
        if (code === 0) { if (buffer && onLine) onLine(buffer); resolve(out); return; }
        reject(friendlyError(err, code, site));
      });
    });
  }

  /** 读取视频信息（yt-dlp -J）。 */
  async info(request: FetchRequest, cookies: Cookies, signal?: AbortSignal, publicApi?: XPublicApi): Promise<Record<string, unknown>> {
    await this.ensure(signal);
    const site = platformOf(request.url);
    const text = await this.withCookies(cookies, async file => {
      const args = await this.mediaArgs(request, file, publicApi);
      // -J 默认静默。只在填写了 X Cookie 时观察是否仍有访客请求，诊断文本不离开主进程。
      if (site === "x" && file) args.push("--verbose");
      return this.run([...args, "-J", request.url], { signal, timeout: publicApi ? 20_000 : 120_000, site });
    });
    return JSON.parse(text) as Record<string, unknown>;
  }

  /** 下载到 dir，返回成品路径。format 是 yt-dlp 的格式选择表达式。 */
  async download(request: FetchRequest, format: string, dir: string, cookies: Cookies, signal: AbortSignal,
    onProgress: (progress: Progress) => void, publicApi?: XPublicApi): Promise<string> {
    await this.ensure(signal);
    return this.withCookies(cookies, file => this.fetchMedia(request, format, dir, file, signal, onProgress, publicApi));
  }

  private async fetchMedia(request: FetchRequest, format: string, dir: string, cookies: string | null, signal: AbortSignal,
    onProgress: (progress: Progress) => void, publicApi?: XPublicApi): Promise<string> {
    const ffmpeg = this.options.ffmpeg();
    const args = [...await this.mediaArgs(request, cookies, publicApi), "-f", format, "--merge-output-format", "mp4", "--remux-video", "mp4",
      "-o", path.join(dir, "media.%(ext)s"), "--newline", "--continue", "--no-mtime",
      // 只对 yt-dlp 的 DASH 与原生 HLS 下载生效，普通 HTTP 文件仍由它按原协议读取。
      "--concurrent-fragments", String(this.options.connections?.() ?? 4),
      // --print 会隐含 --quiet，进度也随之不再输出；--progress 让安静模式下仍输出进度模板。
      "--progress",
      "--progress-template", "download:TESSERA %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s",
      "--print", "after_move:TESSERA-FILE %(filepath)s"];
    if (ffmpeg) args.push("--ffmpeg-location", ffmpeg);
    let file: string | null = null;
    // 视频与音频分开下载时，进度按「已完成的部分 + 当前部分」累计。
    let finished = 0, lastTotal = 0, lastDownloaded = 0;
    const onLine = (line: string) => {
      if (line.startsWith("TESSERA-FILE ")) { file = line.slice(13).trim(); return; }
      const match = /^TESSERA (\S+) (\S+) (\S+) (\S+)/.exec(line);
      if (!match) return;
      const num = (value: string) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : null; };
      const downloaded = num(match[1]) ?? 0, total = num(match[2]) ?? num(match[3]);
      if (downloaded < lastDownloaded) { finished += lastTotal || lastDownloaded; }
      lastDownloaded = downloaded; lastTotal = total ?? 0;
      onProgress({ downloaded: finished + downloaded, total: total ? finished + total : null, speed: num(match[4]) ?? 0 });
    };
    await this.run([...args, request.url], { signal, onLine, site: platformOf(request.url) });
    if (!file || !fs.existsSync(file)) throw new Error("yt-dlp 没有生成文件");
    return file;
  }
}

function friendlyError(stderr: string, code: number | null, site?: "x" | "youtube" | null): Error {
  const error = stderr.split("\n").map(line => line.trim()).filter(line => line.startsWith("ERROR:")).pop() ?? stderr.trim().split("\n").pop() ?? "";
  const text = error.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?(\S+:\s*)?/, "");
  if (site === "x") {
    if (/could not authenticate you|invalid or expired token|csrf token|credentials/i.test(text)) return new LoginRejected("X 拒绝了登录凭据，请更新 X 账号 Cookie 后重试本机解析");
    if (/\b429\b|too many requests|rate[- ]limit/i.test(text)) return new Error("X 限制了请求频率，请稍后重试本机解析");
    if (/nsfw tweet|protected tweet|not authorized|login required|log in to|sign in to|requires authentication/i.test(text)) {
      return new Error("这条 X 帖子需要登录或授权，请在「平台登录 Cookie」里导入有访问权限的 X 账号 Cookie 后重试本机解析");
    }
    if (/No video could be found in this tweet|No video formats found/i.test(text)) {
      return new XVideoNotFound(/^\[twitter\]\s+[^\n]+:\s+Downloading guest token\s*$/m.test(stderr));
    }
    if (/tweet (?:is )?unavailable|video unavailable|has been removed/i.test(text)) {
      return new Error("本机无法访问这条 X 帖子或视频，请先确认浏览器能打开原帖并播放");
    }
    // yt-dlp 的未知异常可能附带有凭据的 URL 或请求参数。
    return new Error(`本机无法读取 X 的媒体信息（yt-dlp 退出码 ${code ?? "未知"}）`);
  } else if (/cookies are no longer valid/i.test(stderr)) {
    // yt-dlp 以 WARNING 报告失效的账号 Cookie（浏览器已轮换），随后的 ERROR 往往是要求登录。
    return new LoginRejected("YouTube 的登录 Cookie 已失效，请重新导出后重试");
  } else if (/confirm you.?re not a bot|Sign in to confirm/i.test(text)) {
    return new Error("YouTube 要求登录验证，请在「平台登录 Cookie」里填入 YouTube 的 Cookie 后重试");
  }
  if (/Private video|members-only|This video is private/i.test(text)) return new Error("这是私密或会员视频，请提供有权限的账号 Cookie");
  if (/Video unavailable|has been removed/i.test(text)) return new Error("视频不可用或已被删除");
  return new Error(text.slice(0, 300) || `yt-dlp 退出码 ${code}`);
}
