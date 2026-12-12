// 平台视频（YouTube、X）的本机下载（docs/desktop-client-design.md §7.9）：用 yt-dlp 官方单文件版解析与下载，
// 合并音视频用随应用附带的 FFmpeg。yt-dlp 不打进安装包：第一次使用时从官方发布下载并按 SHA2-256SUMS 校验，
// 存在应用数据目录的 tools/ 里；之后每天最多用 yt-dlp -U 自我更新一次（它会校验签名）。
// YouTube 的签名挑战需要 JavaScript 运行时：用 Electron 自带的 Node（ELECTRON_RUN_AS_NODE=1）。不依赖 Electron，便于测试。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cancelled } from "./http.js";

const RELEASES = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
const UPDATE_EVERY = 24 * 3600_000;

export type YtDlpOptions = {
  dir: string;
  /** 下载 yt-dlp 本体用（应用里经 net.request 与配置的网络代理）。 */
  fetcher: (url: string, signal: AbortSignal) => Promise<Response>;
  /** 作为 JavaScript 运行时的 Node 可执行文件（应用里是 Electron 本身）。 */
  node: string | null;
  ffmpeg: () => string | null;
  /** 访问某个网址时使用的代理（http://主机:端口），没有时为 null。 */
  proxy?: (url: string) => Promise<string | null>;
  /** 测试用：直接指定 yt-dlp 可执行文件，不下载。 */
  binary?: string;
};

export type Progress = { downloaded: number; total: number | null; speed: number };
export type Cookies = { text: string; site: "x" | "youtube" } | null;
const DOMAINS = { x: "x.com", youtube: "youtube.com" };
const COOKIE_DOMAINS: Record<string, string[]> = { "x.com": ["x.com", "twitter.com"], "youtube.com": ["youtube.com", "google.com"] };

export function assetName(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return "yt-dlp_macos";
  if (platform === "win32") return arch === "arm64" ? "yt-dlp_arm64.exe" : "yt-dlp.exe";
  return "yt-dlp_linux";
}

/** 把用户粘贴的 Cookie（Netscape cookies.txt 或 name=value; …）转成 yt-dlp 认识的 cookies.txt。domain 是平台的主域名。 */
export function cookiesFile(text: string, domain: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n").filter(line => line.trim());
  if (lines.some(line => line.includes("\t"))) {
    const domains = COOKIE_DOMAINS[domain] ?? [domain];
    const records = lines.filter(line => {
      if (line.startsWith("#") && !line.startsWith("#HttpOnly_")) return false;
      const fields = line.split("\t");
      if (fields.length !== 7) throw new Error("请使用 Netscape cookies.txt 格式，或 Cookie 请求头文本");
      const host = fields[0].replace(/^#HttpOnly_/, "").replace(/^\./, "").toLowerCase();
      return domains.some(parent => host === parent || host.endsWith("." + parent));
    });
    if (!records.length) throw new Error("Cookie 文件中没有找到该平台的 Cookie");
    return ["# Netscape HTTP Cookie File", ...records].join("\n") + "\n";
  }
  const pairs = text.replace(/^\s*Cookie:\s*/i, "").split(/[;\n]/).map(item => item.trim()).filter(Boolean);
  if (!pairs.length || pairs.some(pair => pair.indexOf("=") <= 0)) throw new Error("Cookie 文本应为 name=value，以分号分隔");
  const expires = Math.floor(Date.now() / 1000) + 365 * 86400;
  return ["# Netscape HTTP Cookie File", ...pairs.map(pair => {
    const at = pair.indexOf("=");
    return [`.${domain}`, "TRUE", "/", "TRUE", String(expires), pair.slice(0, at).trim(), pair.slice(at + 1).trim()].join("\t");
  })].join("\n") + "\n";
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
      await this.baseArgs(RELEASES, null).then(args => this.run([...args, "-U"], signal, 120_000)).catch(() => undefined);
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
    fs.renameSync(temp, this.file);
    fs.writeFileSync(path.join(this.options.dir, "checked"), new Date().toISOString());
    return this.file;
  }

  /** 把 Cookie 写成临时的 cookies.txt，用完删除（只在本机，任务结束即清除）。 */
  private async withCookies<T>(cookies: Cookies, run: (file: string | null) => Promise<T>): Promise<T> {
    if (!cookies) return run(null);
    const dir = path.join(this.options.dir, "cookies");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(file, cookiesFile(cookies.text, DOMAINS[cookies.site]), { mode: 0o600 });
    try { return await run(file); } finally { fs.rmSync(file, { force: true }); }
  }

  private async baseArgs(url: string, cookies: string | null) {
    const args = ["--no-playlist", "--no-warnings", "--no-config", "--no-cache-dir"];
    if (this.options.node) args.push("--no-js-runtimes", "--js-runtimes", `node:${this.options.node}`);
    if (this.options.proxy) args.push("--proxy", await this.options.proxy(url) ?? "");
    if (cookies) args.push("--cookies", cookies);
    return args;
  }

  private run(args: string[], signal?: AbortSignal, timeout = 0, onLine?: (line: string) => void): Promise<string> {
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
      const timer = timeout ? setTimeout(kill, timeout) : null;
      child.once("error", error => { if (timer) clearTimeout(timer); reject(new Error(`无法启动 yt-dlp：${error.message}`)); });
      child.once("close", code => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
        if (signal?.aborted) { reject(new Cancelled()); return; }
        if (code === 0) { if (buffer && onLine) onLine(buffer); resolve(out); return; }
        reject(new Error(friendly(err) || `yt-dlp 退出码 ${code}`));
      });
    });
  }

  /** 读取视频信息（yt-dlp -J）。 */
  async info(url: string, cookies: Cookies, signal?: AbortSignal): Promise<Record<string, unknown>> {
    await this.ensure(signal);
    const text = await this.withCookies(cookies, async file => this.run([...await this.baseArgs(url, file), "-J", url], signal, 120_000));
    return JSON.parse(text) as Record<string, unknown>;
  }

  /** 下载到 dir，返回成品路径。format 是 yt-dlp 的格式选择表达式。 */
  async download(url: string, format: string, dir: string, cookies: Cookies, signal: AbortSignal, onProgress: (progress: Progress) => void): Promise<string> {
    await this.ensure(signal);
    return this.withCookies(cookies, file => this.fetchMedia(url, format, dir, file, signal, onProgress));
  }

  private async fetchMedia(url: string, format: string, dir: string, cookies: string | null, signal: AbortSignal, onProgress: (progress: Progress) => void): Promise<string> {
    const ffmpeg = this.options.ffmpeg();
    const args = [...await this.baseArgs(url, cookies), "-f", format, "--merge-output-format", "mp4", "--remux-video", "mp4",
      "-o", path.join(dir, "media.%(ext)s"), "--newline", "--continue", "--no-mtime",
      "--progress-template", "download:TESSERA %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s",
      "--print", "after_move:TESSERA-FILE %(filepath)s"];
    if (ffmpeg) args.push("--ffmpeg-location", ffmpeg);
    let file: string | null = null;
    // 视频与音频分开下载时，进度按「已完成的部分 + 当前部分」累计。
    let finished = 0, lastTotal = 0, lastDownloaded = 0;
    await this.run([...args, url], signal, 0, line => {
      if (line.startsWith("TESSERA-FILE ")) { file = line.slice(13).trim(); return; }
      const match = /^TESSERA (\S+) (\S+) (\S+) (\S+)/.exec(line);
      if (!match) return;
      const num = (value: string) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : null; };
      const downloaded = num(match[1]) ?? 0, total = num(match[2]) ?? num(match[3]);
      if (downloaded < lastDownloaded) { finished += lastTotal || lastDownloaded; }
      lastDownloaded = downloaded; lastTotal = total ?? 0;
      onProgress({ downloaded: finished + downloaded, total: total ? finished + total : null, speed: num(match[4]) ?? 0 });
    });
    if (!file || !fs.existsSync(file)) throw new Error("yt-dlp 没有生成文件");
    return file;
  }
}

function friendly(stderr: string): string {
  const error = stderr.split("\n").map(line => line.trim()).filter(line => line.startsWith("ERROR:")).pop() ?? stderr.trim().split("\n").pop() ?? "";
  const text = error.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?(\S+:\s*)?/, "");
  if (/confirm you.?re not a bot|Sign in to confirm/i.test(text)) return "YouTube 要求登录验证，请在「平台登录 Cookie」里填入 YouTube 的 Cookie 后重试";
  if (/Private video|members-only|This video is private/i.test(text)) return "这是私密或会员视频，请提供有权限的账号 Cookie";
  if (/No video could be found/i.test(text)) return "这条帖子里没有视频";
  if (/Video unavailable|has been removed/i.test(text)) return "视频不可用或已被删除";
  return text.slice(0, 300);
}
