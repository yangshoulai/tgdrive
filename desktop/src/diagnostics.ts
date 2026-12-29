/** 主进程日志与诊断信息。只保存排障所需的分类、计数和代码位置，不收集请求、文件内容和用户输入。 */
import fs from "node:fs";
import path from "node:path";
import { checkFile, directoryUnder } from "./local-paths.js";

const MAX_LINES = 1000, MAX_FILE = 1024 * 1024;
type Level = "info" | "warn" | "error";

/** 只接受程序自带的脚本名称和行列号，丢弃网址、目录、参数和函数参数。 */
export function scriptPosition(source: string, line?: number) {
  const match = /(?:^|[/\\])((?:app|desktop-init|preview-[a-z]+|composer|assistant)-[a-f0-9]{12}\.js|(?:main|preload|gateway|installer|engine|index-db|downloads|uploads|transfers|queue|store|hls|open|offline|diagnostics|runtime-diagnostics|connect|react-dom|controller|worker|catalog|runtime|inference|models|media|knowledge|ocr|speech|channel)\.c?js)(?::(\d{1,9})(?::(\d{1,9}))?)?(?=$|[)?#\s])/i.exec(source.slice(0, 2048));
  return match ? [match[1], match[2] || line, match[3]].filter(Boolean).join(":") : "";
}

/** IPC、网络和运行时异常可能把链接、Cookie 或完整路径拼进 message。只取已知故障类型。 */
export function errorSummary(reason: unknown): string {
  try {
    const error = reason instanceof Error ? reason : null;
    const text = (error ? error.message : typeof reason === "string" ? reason : "").slice(0, 2048);
    const type = /\b(?:TypeError|ReferenceError|RangeError|SyntaxError|URIError|AggregateError|AbortError|TimeoutError|DOMException|NotAllowedError|NotSupportedError)\b/.exec((error?.name ?? "") + " " + text)?.[0] ?? "Error";
    const code = /\b(?:EACCES|EIO|EEXIST|EPERM|ENOSPC|ENOMEM|ENOENT|ENOTDIR|EISDIR|EROFS|EMFILE|EBUSY|EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ERR_[A-Z_]{2,40}|SQLITE_[A-Z_]{2,32})\b/.exec(
      String((error as NodeJS.ErrnoException | null)?.code ?? "") + " " + text)?.[0];
    const category = /database is not open/i.test(text) ? "database-closed"
      : /database is locked|database is busy/i.test(text) ? "database-busy"
      : /database disk image is malformed/i.test(text) ? "database-corrupt"
      : /磁盘空间不足|no space left/i.test(text) ? "disk-full"
      : /没有登录|未登录|登录已失效|认证失败/.test(text) ? "login-required"
      : /不允许的调用|拒绝访问|没有权限/.test(text) ? "access-denied"
      : /取消|aborted|cancelled/i.test(text) ? "cancelled"
      : /解密失败|无法解密|无法读取下载凭据/.test(text) ? "decrypt-failed"
      : /封装.*失败|FFmpeg/i.test(text) ? "mux-failed"
      : /object has been destroyed|render frame was disposed/i.test(text) ? "window-destroyed"
      : /not a function/i.test(text) ? "not-callable" : /cannot read properties/i.test(text) ? "invalid-property"
      : /out of memory|heap limit/i.test(text) ? "out-of-memory" : /超时|timed out/i.test(text) ? "timeout" : "";
    const frames = error?.stack?.slice(0, 8192).split("\n").filter(row => /^\s+at /.test(row))
      .map(row => scriptPosition(row)).filter(Boolean).slice(0, 5) ?? [];
    const status = /\bHTTP\s+[45]\d\d\b/i.exec(text)?.[0];
    // 只含汉字、数字与标点的短句是程序自己写的固定原因，不会夹带文件名、账号或地址；带引号、冒号、空格或字母的一律不记。
    const fixed = category ? "" : /^(?:Error invoking remote method '[a-z-]+:[a-z-]+': Error: |Error occurred in handler for '[a-z-]+:[a-z-]+': Error: )?([\u4e00-\u9fff][\u4e00-\u9fff，。、；0-9]{2,39})$/.exec(text)?.[1] ?? "";
    return [type, code, category, status, fixed, ...frames].filter(Boolean).join(" ");
  } catch { return "Error"; }
}

/** 同时用于旧日志和手动导出。包含凭据的请求头按整段移除，避免漏掉空格后的 Bearer 值及第二个 Cookie。 */
export function redact(text: string, home: string): string {
  if (home && home.length > 1) text = text.split(home).join("~");
  return text
    .replace(/\b(?:https?|tessera|file):\/\/[^\s"'<>]+/gi, "[地址]")
    .replace(/\b(?:authorization|cookie|set-cookie|x-csrf-token|x-private-access|password|passwd|secret|(?:access[_-]?|refresh[_-]?|auth[_-]?)token|tg_session|ct0|api[_-]?key)["']*[ \t]*[:=][^\r\n]*/gi, "[已隐藏]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,]+/gi, "[已隐藏]")
    .replace(/[A-Za-z0-9_\-+/=]{40,}/g, "…");
}

export class MainLog {
  private lines: string[] = [];
  private pending: string[] = [];
  private timer?: NodeJS.Timeout;
  private writing?: Promise<void>;
  private dropped = 0;
  private failed = false;
  private repeated = new Map<string, { last: number; count: number }>();

  constructor(private readonly file: string | null, private readonly home = "") {
    if (file) {
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); }
      catch { this.failed = true; }
    }
  }

  write(level: Level, ...parts: unknown[]) {
    const text = parts.map(part => part instanceof Error ? `${part.name}: ${part.message}` : typeof part === "string" ? part : safeJson(part)).join(" ");
    const message = level.toUpperCase() + " " + redact(text.slice(0, 4096).replace(/\s+/g, " "), this.home).slice(0, 2000);
    const now = Date.now(), previous = this.repeated.get(message);
    if (previous && now - previous.last < 30_000) { previous.count++; return false; }
    if (this.repeated.size >= 100 && !previous) {
      const first = this.repeated.keys().next().value!;
      this.summarize(first);
      this.repeated.delete(first);
    }
    this.summarize(message);
    this.repeated.set(message, { last: now, count: 0 });
    this.enqueue(message);
    return true;
  }

  private summarize(message: string) {
    const entry = this.repeated.get(message);
    if (entry?.count) {
      this.enqueue(`${message}（另重复 ${entry.count} 次）`);
      entry.count = 0;
    }
  }

  private enqueue(message: string) {
    const line = `${new Date().toISOString()} [desktop] ${message}`;
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.shift();
    if (!this.file) return;
    if (this.pending.length >= MAX_LINES) { this.pending.shift(); this.dropped++; }
    this.pending.push(line);
    if (!this.timer && !this.writing) {
      this.timer = setTimeout(() => { void this.flush(); }, 250);
      this.timer.unref();
    }
  }

  /** 始终只有一个写入者。批量追加、滚动与读取都不阻塞主线程。 */
  async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing) return this.writing;
    if (!this.file || !this.pending.length) return;
    const file = this.file;
    this.writing = (async () => {
      while (this.pending.length) {
        const batch = this.pending.splice(0, 64).join("\n") + "\n";
        try {
          const size = await fs.promises.stat(file).then(stat => stat.size, () => 0);
          if (size && size + Buffer.byteLength(batch) > MAX_FILE) await fs.promises.rename(file, file + ".1");
          await fs.promises.appendFile(file, batch, { mode: 0o600 });
        } catch { this.failed = true; }
      }
    })();
    try { await this.writing; } finally { this.writing = undefined; }
  }

  async drain() {
    for (const message of this.repeated.keys()) this.summarize(message);
    await this.flush();
  }

  /** 等待旧日志写完，再清除这三份文件和内存副本。后续日志仍可正常写入。 */
  async clear(current: () => boolean) {
    await this.drain();
    if (!current() || !this.file) throw new Error("日志状态已变化");
    directoryUnder(path.dirname(path.dirname(this.file)), path.dirname(this.file));
    for (const file of [this.file, this.file + ".1", this.file + ".fatal"]) {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
      checkFile(file);
      fs.unlinkSync(file);
    }
    this.lines = []; this.repeated.clear(); this.dropped = 0; this.failed = false;
  }

  /** 只在主进程即将异常退出时同步保留最后一条错误，避免异步队列未及写盘。 */
  fatal(origin: string, error: unknown) {
    if (!this.file) return;
    try {
      fs.writeFileSync(this.file + ".fatal", `${new Date().toISOString()} ERROR ${origin} ${errorSummary(error)}\n`, { mode: 0o600 });
    } catch { /* 不干扰运行时原有的异常处理 */ }
  }

  /** 导出时兼顾本轮与上轮日志，轮转后仍能看到导致上次中断的事件。 */
  async recent(limit = 400): Promise<string[]> {
    await this.drain();
    const readTail = async (file: string) => {
      try {
        const handle = await fs.promises.open(file, "r");
        try {
          const size = (await handle.stat()).size, start = Math.max(0, size - MAX_FILE);
          const data = Buffer.alloc(Math.min(MAX_FILE, size));
          const { bytesRead } = await handle.read(data, 0, data.length, start);
          return data.toString("utf8", 0, bytesRead).split("\n").slice(start ? 1 : 0).filter(Boolean);
        } finally { await handle.close(); }
      } catch { return []; }
    };
    const current = this.file ? await readTail(this.file) : [];
    const previous = this.file && current.length < limit ? await readTail(this.file + ".1") : [];
    const fatal = this.file ? await readTail(this.file + ".fatal") : [];
    const merged = this.failed ? [...new Set([...previous, ...current, ...this.lines])].sort() : this.file ? [...previous, ...current] : this.lines;
    const result = merged.slice(-limit).map(line => {
      // 旧版记录了原始异常正文。保留时间、通道和错误类型，不把历史路径、链接或请求带入导出文件。
      if (/^\S+ \[desktop\] /.test(line)) return redact(line.slice(0, 2200), this.home);
      const legacy = /^(\d{4}-[\dT:.Z-]+ (?:INFO|ERROR|WARN)) (?:Error occurred in handler for '([a-z-]+:[a-z-]+)': )?(.*)$/i.exec(line);
      if (!legacy) return "（旧版日志已隐藏）";
      const version = /^启动 Tessera (\d+\.\d+\.\d+(?:-beta\.\d+)?)/.exec(legacy[3])?.[1];
      if (version) return `${legacy[1]} 启动 Tessera ${version}`;
      return `${legacy[1]} ${legacy[2] ? "IPC " + legacy[2] : "旧版日志"} ${errorSummary(legacy[3])}`;
    });
    if (fatal.length) result.push("最近一次主进程未捕获异常 " + redact(fatal.at(-1)!, this.home));
    if (this.failed) result.push("部分日志无法写入磁盘，已附上本次运行的内存记录。");
    if (this.dropped) result.push(`日志队列达到上限，共跳过 ${this.dropped} 条。`);
    return result;
  }
}

function safeJson(value: unknown) {
  try { return JSON.stringify(value); } catch { return "[无法序列化]"; }
}

export type ReportInput = {
  app: Record<string, unknown>;
  system: Record<string, unknown>;
  settings: Record<string, unknown>;
  store: Record<string, unknown> | null;
  transfers: Record<string, unknown> | null;
  smartIndex?: Record<string, unknown> | null;
  log: string[];
};

export function buildReport(input: ReportInput, home: string): string {
  const section = (title: string, value: unknown) => `## ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`;
  const text = [
    `# Tessera 桌面版诊断信息\n生成时间：${new Date().toISOString()}\n不含 Cookie、密码、密钥和文件内容。\n`,
    section("应用", input.app),
    section("系统", input.system),
    section("设置", input.settings),
    section("本机存储", input.store ?? "未登录或不可用"),
    section("传输", input.transfers ?? "不可用"),
    section("智能索引", input.smartIndex ?? "未登录或不可用"),
    section("最近的日志", input.log.join("\n") || "（无）"),
  ].join("\n");
  return redact(text, home);
}

const COVER_PREFIX = "[tessera:cover] ";
const COVER_OUTCOMES: Record<string, string> = { skipped: "补封面跳过", none: "补封面记为没有封面", failed: "补封面失败" };

/** 页面的补封面记录（web/src/user/thumbnail-backfill.ts 的 CoverReport，经控制台消息传来）。
 *  只保留列出的字段并限制长度，原因里再去掉地址和路径；不是这种消息时返回 null。 */
export function parseCoverReport(message: string): { title: string; detail: Record<string, string | number> } | null {
  if (!message.startsWith(COVER_PREFIX) || message.length > 2000) return null;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(message.slice(COVER_PREFIX.length)) as Record<string, unknown>; } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const title = COVER_OUTCOMES[String(raw.outcome)];
  if (!title) return null;
  const text = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : "";
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value * 10) / 10) : 0;
  const reason = text(raw.reason, 160).replace(/\w+:\/\/\S+/g, "<地址>").replace(/(?:[A-Za-z]:)?[\\/][^\s"'，。]*[\\/][^\s"'，。]*/g, "<路径>");
  const ext = /^[a-z0-9]{1,6}$/.test(text(raw.ext, 6)) ? text(raw.ext, 6) : "";
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(text(raw.type, 60)) ? text(raw.type, 60) : "";
  // 技术细节只保留字母数字、汉字与少量符号（阶段、媒体元素状态、box 类型与大小），去掉地址与路径的可能。
  const detail = text(raw.detail, 400).replace(/\w+:\/\/\S+/g, "<地址>").replace(/[^\w\u4e00-\u9fff =.,:()+…-]/g, "");
  return { title, detail: { reason, kind: text(raw.kind, 10).replace(/[^a-z]/g, ""), ext, type, sizeMiB: number(raw.sizeMiB), elapsedMs: number(raw.elapsedMs), ...(detail ? { detail } : {}) } };
}

const VIDEO_PREFIX = "[tessera:video] ";
const VIDEO_ACTIONS: Record<string, string> = { seek: "视频画面停住，已原地恢复解码", reload: "视频画面停住，已从当前位置重新加载", failed: "视频画面停住，多次恢复无效", recovered: "视频画面已恢复" };

/** 页面的播放异常记录（web/src/video-stall.ts）：只保留扩展名与播放器状态数字；不是这种消息时返回 null。 */
export function parseVideoReport(message: string): { title: string; detail: Record<string, string> } | null {
  if (!message.startsWith(VIDEO_PREFIX) || message.length > 2000) return null;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(message.slice(VIDEO_PREFIX.length)) as Record<string, unknown>; } catch { return null; }
  const title = raw && typeof raw === "object" && Object.hasOwn(VIDEO_ACTIONS, String(raw.action)) ? VIDEO_ACTIONS[String(raw.action)] : undefined;
  if (!title) return null;
  const ext = typeof raw.ext === "string" && /^[a-z0-9]{1,6}$/.test(raw.ext) ? raw.ext : "";
  const detail = typeof raw.detail === "string" ? raw.detail.split(" ").filter(part => /^[a-z]{1,10}=-?[\dx.]{1,16}$/.test(part)).join(" ") : "";
  return { title, detail: { ext, detail } };
}
