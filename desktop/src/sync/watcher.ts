// 监听本机文件夹（docs/folder-sync-design.md §6）。事件只表示「可能有变化」，漏掉或多报都不影响结果：真正的判断来自扫描。
import fs from "node:fs";

export type WatchOptions = {
  root: string;
  /** 不必理会的路径（相对路径，/ 分隔，NFC）。 */ ignores: (key: string) => boolean;
  changed: () => void;
  /** 最后一次变化后等多久；一直在变化时最多等多久。 */ delay?: number; maxDelay?: number;
  retry?: number;
};

export class Watcher {
  private watcher: fs.FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private again: ReturnType<typeof setTimeout> | undefined;
  private since = 0;
  private closed = false;

  constructor(private readonly options: WatchOptions) { this.open(); }

  /** 重新监听：磁盘拔出再接上、文件夹被移走再放回之后，旧的监听不再有效。 */
  open() {
    clearTimeout(this.again);
    this.watcher?.close(); this.watcher = null;
    if (this.closed) return;
    try {
      const watcher = this.watcher = fs.watch(this.options.root, { recursive: true, persistent: false }, (_kind, name) => {
        const key = typeof name === "string" ? name.replaceAll("\\", "/").normalize("NFC") : "";
        if (!key || !this.options.ignores(key)) this.touch();
      });
      watcher.on("error", () => { if (this.watcher === watcher) this.fail(); });
    } catch { this.fail(); }
  }
  private fail() {
    this.watcher?.close(); this.watcher = null;
    if (this.closed) return;
    clearTimeout(this.again);
    this.again = setTimeout(() => { this.open(); this.touch(); }, this.options.retry ?? 60_000);
    this.again.unref();
  }
  private touch() {
    if (this.closed) return;
    const { delay = 2000, maxDelay = 15_000 } = this.options, now = Date.now();
    this.since ||= now;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.since = 0; this.options.changed(); }, Math.max(0, Math.min(delay, this.since + maxDelay - now)));
  }
  /** 有变化还在等待合并。 */
  get pending() { return this.since > 0; }
  close() { this.closed = true; clearTimeout(this.timer); clearTimeout(this.again); this.watcher?.close(); this.watcher = null; }
}
