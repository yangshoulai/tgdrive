// 令牌桶限速（docs/desktop-client-design.md §7.4「公共规则」）：作用于主进程的全部下载，速率随设置变化，0 表示不限。
export class TokenBucket {
  private tokens = 0;
  private last = Date.now();

  constructor(private readonly rate: () => number) {}

  /** 取得 n 字节的额度；超出速率时等待。不限速时立即返回。 */
  async take(n: number) {
    for (;;) {
      const rate = this.rate();
      if (!(rate > 0)) { this.tokens = 0; this.last = Date.now(); return; }
      const now = Date.now();
      // 桶容量为一秒的额度：空闲后不会一下子放出大量突发流量。
      this.tokens = Math.min(rate, this.tokens + (now - this.last) / 1000 * rate);
      this.last = now;
      if (this.tokens >= n || (this.tokens >= rate && n > rate)) { this.tokens -= n; return; }
      const wait = Math.min(1000, Math.max(5, (Math.min(n, rate) - this.tokens) / rate * 1000));
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}
