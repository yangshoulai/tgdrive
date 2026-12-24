// 智能索引与知识库的诊断日志：只记步骤、数量、耗时和错误类别，不记文件名、路径、查询和识别出的文字（docs/smart-index-design.md §21）。
import { errorSummary } from "../diagnostics.js";

export type Detail = Record<string, unknown>;
export type IndexLog = (level: "info" | "warn", event: string, detail?: Detail) => void;

/** 代码里固定的错误说明，不含用户内容，可以原样记录。其余错误只取类别和代码位置。 */
const KNOWN = new Set(["本机模型暂不可用", "已停止", "请下载并校验模型", "解析超时或进程已退出", "本机识别超时", "本机识别失败", "本机识别返回无效", "本机提取器加载失败", "无法解码", "本机副本已变化",
  "文件超过本机分析上限", "额度不足", "等待联网", "请先更新服务器以支持智能索引", "无法核对索引范围", "文件清单不正确", "清单无效", "索引输入已失效", "索引会话已失效", "读取内置字幕失败",
  "本机账号尚未确认", "索引账号已变化", "索引校验失败", "资源无效", "资源已变化", "无法读取已登记资源", "无法读取歌词或字幕文件", "无法读取歌曲自带的歌词", "文件包含二进制数据", "文件片段过多",
  "模型大小不符", "模型校验失败", "模型校验失败，请重新下载", "模型服务器不支持续传", "模型字表不正确", "模型词表不正确", "模型说明不正确", "请至少预留 2 GiB 可用磁盘空间", "连接中断", "下载失败",
  "像素尺寸不符", "特征无效", "本机存储已关闭", "本机存储工作线程已关闭", "原件读取未授权", "原件版本已变化", "变更清单无效"]);
export const known = (error: unknown) => error instanceof Error && (KNOWN.has(error.message) || /^模型服务器拒绝下载（\d{3}）/.test(error.message));
export function cause(error: unknown): string {
  if (known(error)) return (error as Error).message;
  const text = error instanceof Error ? error.message : "";
  // onnxruntime 的错误正文带有模型路径，只取类别。
  const model = /Protobuf parsing failed|INVALID_PROTOBUF/i.test(text) ? "model-corrupt" : /bad.?alloc|failed to allocate/i.test(text) ? "out-of-memory"
    : /specified module could not be found|dlopen/i.test(text) ? "library-missing" : /non-zero status code|RUNTIME_EXCEPTION/i.test(text) ? "model-run-failed" : "";
  const inner = error instanceof Error && error.cause instanceof Error ? errorSummary(error.cause) : "";
  return [errorSummary(error), model, inner && "← " + inner].filter(Boolean).join(" ");
}

/** 文件大小只记区间，不能用来辨认具体文件。 */
export const sizeRange = (bytes: number) => bytes <= 1024 ** 2 ? "≤1MB" : bytes <= 10 * 1024 ** 2 ? "≤10MB" : bytes <= 100 * 1024 ** 2 ? "≤100MB" : ">100MB";

/** 写入前再检查一遍：只留数字、布尔、短文字和一层计数表，带斜杠的文字（可能是路径）去掉。 */
export function clean(detail: Detail = {}): Detail {
  const text = (value: string) => value.length <= 160 && !/[\\/]/.test(value);
  const plain = (value: unknown) => typeof value === "number" && Number.isFinite(value) || typeof value === "boolean" || typeof value === "string" && !!value && text(value);
  return Object.fromEntries(Object.entries(detail).flatMap(([key, value]) => {
    if (plain(value)) return [[key, value]];
    if (!value || typeof value !== "object") return [];
    const inner = Object.entries(value).filter(([k, v]) => text(k) && plain(v)).slice(0, 40);
    return inner.length ? [[key, Object.fromEntries(inner)]] : [];
  }));
}

/** 一轮分析的统计。逐个文件只累加，结束时写一条汇总。 */
export class Round {
  private at = performance.now();
  private said = this.at;
  private slow = 0;
  processed = 0; reused = 0; skipped = 0; audioSeconds = 0;
  private results: Record<string, number> = {};
  private failures: Record<string, number> = {};
  private times: Record<string, { n: number; ms: number; max: number }> = {};
  constructor(readonly mode: string, private log: IndexLog) {}
  done(analyzer: string, state: string) { this.results[analyzer + " " + state] = (this.results[analyzer + " " + state] ?? 0) + 1; }
  /** 一个文件的一项分析用时。单个文件特别慢时另记一条，每轮最多 10 条。 */
  took(analyzer: string, ms: number, file: { kind: string; size: number }, more: { seconds?: number; megapixels?: number } = {}) {
    const time = this.times[analyzer] ??= { n: 0, ms: 0, max: 0 };
    time.n++; time.ms += ms; time.max = Math.max(time.max, ms);
    if (more.seconds) this.audioSeconds += more.seconds;
    // 录音按时长判断：慢于播放速度的五倍才算慢。
    if (ms >= Math.max(20_000, (more.seconds ?? 0) * 200) && this.slow++ < 10)
      this.log("info", "处理较慢", { analyzer, kind: file.kind, size: sizeRange(file.size), ms: Math.round(ms), ...more });
  }
  failed(analyzer: string, file: { kind: string; size: number }, reason: string) {
    const key = [analyzer, file.kind, sizeRange(file.size), reason].join(" ");
    if (key in this.failures || Object.keys(this.failures).length < 30) this.failures[key] = (this.failures[key] ?? 0) + 1;
  }
  private detail(): Detail {
    return { mode: this.mode, ms: Math.round(performance.now() - this.at), processed: this.processed, reused: this.reused, skipped: this.skipped,
      ...(this.audioSeconds ? { audioSeconds: Math.round(this.audioSeconds) } : {}), results: this.results,
      averageMs: Object.fromEntries(Object.entries(this.times).map(([a, t]) => [a, Math.round(t.ms / t.n)])), maxMs: Object.fromEntries(Object.entries(this.times).map(([a, t]) => [a, Math.round(t.max)])),
      failures: this.failures };
  }
  /** 很长的一轮每 10 分钟记一次，应用中途退出也留下进度。 */
  tick() { if (performance.now() - this.said >= 600_000) { this.said = performance.now(); this.log("info", "分析进行中", this.detail()); } }
  /** 定期的增量检查大多没有新文件，正常结束时不记录。 */
  end(outcome: "完成" | "暂停" | "中断" | "取消", reason = "", counts?: Record<string, number>) {
    const failures = Object.keys(this.failures).length;
    if (this.mode !== "full" && !this.processed && !failures && outcome !== "中断") return;
    this.log(failures || outcome === "中断" ? "warn" : "info", "分析" + outcome, { ...this.detail(), reason, ...(counts ? { files: counts } : {}) });
  }
}


/** 只保留最近 128 次成功调用的耗时，取消不算失败。实例随本机账号和工作线程释放。 */
export class Timings {
  private samples:number[]=[];
  private success=0;
  private failed=0;
  private cancelled=0;
  async measure<T>(work:()=>Promise<T>) {
    const start=performance.now();
    try {
      const result=await work();
      this.samples[this.success++ % 128]=Math.ceil(performance.now()-start);
      return result;
    } catch (error) {
      if (error instanceof Error && ["已取消","已停止","搜索已取消"].includes(error.message)) this.cancelled++;
      else this.failed++;
      throw error;
    }
  }
  summary() {
    const ms=[...this.samples].sort((a,b)=>a-b);
    return {success:this.success,failed:this.failed,cancelled:this.cancelled,samples:ms.length,
      p95Ms:ms.length ? ms[Math.ceil(ms.length*.95)-1] : undefined};
  }
}
