// 应用实际收发的流量（状态栏的上传、下载速度）：不依赖 Electron，便于用 node:test 验证（desktop/test/traffic.test.mjs）。
// 经 net.request 的请求（网关转发的播放、预览、目录，本机文件引擎取块，上传，下载到本机，直链与 M3U8 下载任务）
// 都在 gateway.ts 的 send() 里计数；磁力与 yt-dlp 不经过它，由下载任务队列另报速度。

const SLOT_MS = 250;
/** 按最近 2 秒平均，播放时浏览器分段读取也不会忽高忽低到 0。 */
const WINDOW_SLOTS = 8;

export class TrafficMeter {
  private readonly slots = { download: new Float64Array(WINDOW_SLOTS), upload: new Float64Array(WINDOW_SLOTS) };
  private current = -1;

  constructor(private readonly now: () => number = Date.now) {}

  record(direction: "download" | "upload", bytes: number) {
    if (!(bytes > 0)) return;
    const slot = this.advance();
    this.slots[direction][slot % WINDOW_SLOTS] += bytes;
  }

  /** 最近 2 秒的平均速度（字节/秒）。 */
  rates() {
    const slot = this.advance();
    // 正在进行的这一格还没满，只算已经结束的格子，避免刚开始的一瞬间速度偏低。
    const sum = (values: Float64Array) => {
      let total = 0;
      for (let i = 1; i < WINDOW_SLOTS; i++) total += values[(slot - i + WINDOW_SLOTS * 2) % WINDOW_SLOTS];
      return Math.round(total * 1000 / ((WINDOW_SLOTS - 1) * SLOT_MS));
    };
    return { download: sum(this.slots.download), upload: sum(this.slots.upload) };
  }

  /** 移到当前时间所在的格子，清空中间跳过的格子。 */
  private advance() {
    const slot = Math.floor(this.now() / SLOT_MS);
    if (this.current < 0 || slot - this.current >= WINDOW_SLOTS) {
      this.slots.download.fill(0); this.slots.upload.fill(0);
    } else {
      for (let s = this.current + 1; s <= slot; s++) { this.slots.download[s % WINDOW_SLOTS] = 0; this.slots.upload[s % WINDOW_SLOTS] = 0; }
    }
    this.current = Math.max(this.current, slot);
    return this.current;
  }
}

/** 主进程共用的一份。 */
export const traffic = new TrafficMeter();
