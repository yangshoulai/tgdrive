// 生成封面读取文件内容（cover_read）的逐个请求记录：补封面失败时附在诊断日志里，看清卡在等服务器、读得慢还是来回跳读。
// 只记录位置、状态、耗时与字节数，不记录地址和路径；文件用响应里的总大小区分。不依赖 Electron（desktop/test/cover-trace.test.mjs）。

type Entry = { at: number; start: number; total: number; status: number; headerMs: number; bytes: number; lifeMs: number; end: "done" | "cancel" | "error" | "open" };
const LIMIT = 80;

const mib = (bytes: number) => bytes >= 1048576 ? (Math.round(bytes / 1048576 * 10) / 10) + "M" : Math.round(bytes / 1024) + "K";
const secs = (ms: number) => (Math.round(ms / 100) / 10) + "s";
const END = { done: "完", cancel: "取消", error: "错误", open: "进行中" } as const;

export class CoverTrace {
  private readonly entries: Entry[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  /** range 是请求的 Range 头。返回响应头到达、收到数据与结束三个回调。 */
  begin(range: string | null) {
    const entry: Entry = { at: this.now(), start: Number(/bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0), total: 0, status: 0, headerMs: -1, bytes: 0, lifeMs: -1, end: "open" };
    this.entries.push(entry);
    if (this.entries.length > LIMIT) this.entries.shift();
    return {
      response: (status: number, contentRange: string | null) => {
        entry.status = status; entry.headerMs = this.now() - entry.at;
        entry.total = Number(/\/(\d+)$/.exec(contentRange ?? "")?.[1] ?? 0);
      },
      bytes: (count: number) => { entry.bytes += count; },
      end: (how: "done" | "cancel" | "error") => {
        if (entry.end !== "open") return;
        entry.end = how; entry.lifeMs = this.now() - entry.at;
      },
    };
  }

  /** 最近 windowMs 内开始的请求，按时间顺序：「+相对开始秒 @起点/总大小 状态 首字节 收到 持续 结束」，请求多时只列开头与结尾。 */
  summary(windowMs: number, sizeMiB?: number): string {
    const now = this.now();
    // 同时补两个文件时，去掉总大小与报告不符（相差超过 0.1 MiB）的请求；还没收到响应头、不知道大小的请求保留（正卡在等服务器的就是它们）。
    let picked = this.entries.filter(entry => now - entry.at <= windowMs);
    if (sizeMiB) picked = picked.filter(entry => !entry.total || Math.abs(entry.total / 1048576 - sizeMiB) <= 0.1);
    if (!picked.length) return "";
    const first = picked[0].at;
    const parts = picked.map(entry => {
      const life = entry.end === "open" ? now - entry.at : entry.lifeMs;
      return `+${secs(entry.at - first)} @${mib(entry.start)} ${entry.status || "-"} 首字节${entry.headerMs < 0 ? "-" : secs(entry.headerMs)} 收${mib(entry.bytes)} 共${secs(life)} ${END[entry.end]}`;
    });
    // 日志单行最多约 2000 字符：请求太多时保留开头与结尾各 12 个。
    const shown = parts.length > 24 ? [...parts.slice(0, 12), `…省略 ${parts.length - 24} 次…`, ...parts.slice(-12)] : parts;
    return `${picked.length} 次：` + shown.join("；");
  }
}

export const coverTrace = new CoverTrace();
