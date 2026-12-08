/**
 * 主进程日志与诊断信息（docs/desktop-client-design.md §6「导出诊断信息」）。不依赖 Electron。
 * 诊断信息只含应用日志与设置摘要：不读取 Cookie、密码、密钥与文件内容；写出前把用户目录换成 ~，
 * 把形如令牌的长串换成「…」。
 */
import fs from "node:fs";
import path from "node:path";

const MAX_LINES = 1000, MAX_FILE = 1024 * 1024;

export class MainLog {
  private lines: string[] = [];

  constructor(private readonly file: string | null) {
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  write(level: "info" | "warn" | "error", ...parts: unknown[]) {
    const text = parts.map(part => part instanceof Error ? `${part.name}: ${part.message}` : typeof part === "string" ? part : safeJson(part)).join(" ");
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${text.replace(/\s+/g, " ").slice(0, 2000)}`;
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    if (!this.file) return;
    try {
      if (fs.existsSync(this.file) && fs.statSync(this.file).size > MAX_FILE) fs.renameSync(this.file, this.file + ".1");
      fs.appendFileSync(this.file, line + "\n");
    } catch { /* 日志写不进去时不影响应用 */ }
  }

  /** 最近的日志：本次运行的内存记录，加上次运行留在文件里的尾部。 */
  recent(limit = 400): string[] {
    let previous: string[] = [];
    if (this.file) {
      try { previous = fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean); } catch { /* 没有日志文件 */ }
    }
    const merged = previous.length >= this.lines.length ? previous : [...previous, ...this.lines];
    return merged.slice(-limit);
  }
}

function safeJson(value: unknown) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** 去掉可能识别用户或可被利用的内容。 */
export function redact(text: string, home: string): string {
  let result = text;
  if (home && home.length > 1) result = result.split(home).join("~");
  return result
    .replace(/(authorization|cookie|x-csrf-token|x-private-access|password|secret|token)(["':=\s]+)[^\s"',}]+/gi, "$1$2…")
    .replace(/[A-Za-z0-9_\-+/=]{40,}/g, "…");
}

export type ReportInput = {
  app: Record<string, unknown>;
  system: Record<string, unknown>;
  settings: Record<string, unknown>;
  store: Record<string, unknown> | null;
  transfers: Record<string, unknown> | null;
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
    section("最近的日志", input.log.join("\n") || "（无）"),
  ].join("\n");
  return redact(text, home);
}
