// 应用实际收发的流量（状态栏的上传、下载速度与「网络活动」面板）：不依赖 Electron，便于用 node:test 验证（desktop/test/diagnostics.test.mjs）。
// 经 net.request 的请求（网关转发的播放、预览、目录，本机文件引擎取块，上传，下载到本机，直链与 M3U8 下载任务）
// 都在 gateway.ts 的 send() 里按用途计数；磁力与 yt-dlp 不经过它，由下载任务队列另报速度。

const SLOT_MS = 250;
/** 按最近 2 秒平均，播放时浏览器分段读取也不会忽高忽低到 0。 */
const WINDOW_SLOTS = 8;
/** 请求的响应体如果始终没人读完也没人取消，最多算这么久仍在进行，防止计数一直挂着。 */
const STALE_MS = 10 * 60_000;

/** 请求的用途：界面按这个分组显示。 */
export type TrafficCategory =
  | "preview"   // 播放与预览（含边看边保存）
  | "cover"     // 生成封面（截帧读取、保存封面）
  | "covers"    // 加载封面图
  | "browse"    // 浏览目录、搜索与文件信息
  | "save"      // 保存到本机（始终保留、后台补齐）
  | "sync"      // 同步本机副本的清单
  | "upload"    // 上传
  | "download"  // 下载到本机
  | "fetch"     // 下载任务
  | "assistant" // 文件助手
  | "index"     // 智能索引与知识库
  | "model"     // 下载本机识别模型
  | "other";    // 其他接口

type Slots = { download: Float64Array; upload: Float64Array };
export type CategoryActivity = { category: TrafficCategory; download: number; upload: number; active: number };

export class TrafficMeter {
  private readonly slots = new Map<TrafficCategory, Slots>();
  private readonly inflight = new Map<number, { category: TrafficCategory; since: number }>();
  private nextRequest = 0;
  private current = -1;

  constructor(private readonly now: () => number = Date.now) {}

  record(direction: "download" | "upload", bytes: number, category: TrafficCategory = "other") {
    if (!(bytes > 0)) return;
    const slot = this.advance();
    this.slotsOf(category)[direction][slot % WINDOW_SLOTS] += bytes;
  }

  /** 一个请求开始；返回结束函数（可重复调用）。 */
  begin(category: TrafficCategory): () => void {
    const id = this.nextRequest++;
    this.inflight.set(id, { category, since: this.now() });
    return () => { this.inflight.delete(id); };
  }

  /** 最近 2 秒的平均速度（字节/秒）。 */
  rates() {
    const all = this.snapshot();
    return { download: all.reduce((sum, item) => sum + item.download, 0), upload: all.reduce((sum, item) => sum + item.upload, 0) };
  }

  /** 各用途的速度与进行中的请求数；没有流量也没有请求的用途不列出。 */
  snapshot(): CategoryActivity[] {
    const slot = this.advance(), now = this.now();
    const active = new Map<TrafficCategory, number>();
    for (const [id, request] of this.inflight) {
      if (now - request.since > STALE_MS) { this.inflight.delete(id); continue; }
      active.set(request.category, (active.get(request.category) ?? 0) + 1);
    }
    // 正在进行的这一格还没满，只算已经结束的格子，避免刚开始的一瞬间速度偏低。
    const sum = (values: Float64Array) => {
      let total = 0;
      for (let i = 1; i < WINDOW_SLOTS; i++) total += values[(slot - i + WINDOW_SLOTS * 2) % WINDOW_SLOTS];
      return Math.round(total * 1000 / ((WINDOW_SLOTS - 1) * SLOT_MS));
    };
    const result: CategoryActivity[] = [];
    for (const category of new Set([...this.slots.keys(), ...active.keys()])) {
      const slots = this.slots.get(category);
      const item = { category, download: slots ? sum(slots.download) : 0, upload: slots ? sum(slots.upload) : 0, active: active.get(category) ?? 0 };
      if (item.download || item.upload || item.active) result.push(item);
    }
    return result;
  }

  private slotsOf(category: TrafficCategory) {
    let slots = this.slots.get(category);
    if (!slots) this.slots.set(category, slots = { download: new Float64Array(WINDOW_SLOTS), upload: new Float64Array(WINDOW_SLOTS) });
    return slots;
  }

  /** 移到当前时间所在的格子，清空中间跳过的格子。 */
  private advance() {
    const slot = Math.floor(this.now() / SLOT_MS);
    const reset = this.current < 0 || slot - this.current >= WINDOW_SLOTS;
    for (const values of this.slots.values()) {
      if (reset) { values.download.fill(0); values.upload.fill(0); continue; }
      for (let s = this.current + 1; s <= slot; s++) { values.download[s % WINDOW_SLOTS] = 0; values.upload[s % WINDOW_SLOTS] = 0; }
    }
    this.current = Math.max(this.current, slot);
    return this.current;
  }
}

/** 按请求判断用途。source 是发起方：页面经网关（page）、本机文件引擎（engine）、传输（transfers）、下载任务（fetch）、其他（other）。 */
export function classify(source: "page" | "engine" | "transfers" | "fetch" | "index" | "other", method: string, url: URL, headers: Record<string, string>): TrafficCategory {
  if (source === "fetch" || source === "index") return source;
  const path = url.pathname, route = path.replace(/^\/api\/user\/v1\/(?:private\/)?/, "");
  const background = Object.entries(headers).some(([name, value]) => name.toLowerCase() === "x-tessera-background" && value === "cache");
  if (route === "content") {
    if (url.searchParams.has("cover_read")) return "cover";
    if (source === "transfers") return "download";
    if (source === "engine") return background ? "save" : "preview";
    return url.searchParams.get("download") === "1" ? "download" : "preview";
  }
  if (route === "thumbnail" || route === "thumbnail/status" || route === "media/cover") return method === "GET" || route === "thumbnail/status" ? "covers" : "cover";
  if (route.startsWith("thumbnail/")) return "cover";
  if (/^(?:list|search|starred|library(?:\/.*)?|preview-list|preview-assets|files\/info|media\/preview)$/.test(route)) return source === "engine" ? "sync" : "browse";
  if (route === "cache/sync" || route === "cache/session" || route.startsWith("sync/")) return "sync";
  if (method !== "GET" && (/^(?:uploads(?:\/|$)|files(?:\/instant.*)?$)/.test(route) || source === "transfers")) return "upload";
  if (route.startsWith("assistant")) return "assistant";
  return "other";
}

/** 旧版服务器的界面不认识后来增加的用途，遇到会出错：并入它认识的分组。 */
export function legacyUses(items: CategoryActivity[]): CategoryActivity[] {
  const merged = new Map<TrafficCategory, CategoryActivity>();
  for (const item of items) {
    const category = item.category === "index" ? "other" : item.category === "model" ? "fetch" : item.category, held = merged.get(category);
    if (held) { held.download += item.download; held.upload += item.upload; held.active += item.active; } else merged.set(category, { ...item, category });
  }
  return [...merged.values()];
}

/** 主进程共用的一份。 */
export const traffic = new TrafficMeter();
