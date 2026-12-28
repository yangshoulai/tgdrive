// 断网使用（docs/desktop-client-design.md §4.9 [2]）：不依赖 Electron，便于用 node:test 验证（desktop/test/offline.test.mjs）。
//
// 1. OfflineShelf：桌面界面本身由服务器的 /desktop/ 提供。每次成功取得界面的静态文件、以及启动必需的账号记录
//    （RECORD_PATHS）时，在本机留一份；连不上服务器时网关返回这一份（x-tessera-local: offline），应用照常启动。
//    静态文件是公开的界面代码，明文保存；账号记录含个人信息，用注入的 encrypt/decrypt（safeStorage）加密。
// 2. Connectivity：综合网关每次转发的结果与定时探测（带退避），判断能否连上服务器，变化时通知界面。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { replaceSync } from "./replace.js";

/** 启动与外壳必需的接口：断网时返回最近一次的结果。只放只读、与账号有关的少量接口。 */
export const RECORD_PATHS = new Set(["/api/auth/v1/me", "/api/user/v1/usage", "/api/user/v1/favorites"]);
/** 不保存的路径：接口（RECORD_PATHS 除外）、分享页（服务端按分享内容改写）、Service Worker。 */
const NOT_STATIC = /^\/(api|s|m)(\/|$)|^\/sw\.js$/;
/** 只保存界面的静态文件类型；流式响应（text/event-stream 等）原样转发，不读进内存。 */
const STATIC_TYPES = /^(text\/(html|css|javascript)|application\/(javascript|json|manifest\+json|wasm)|image\/|font\/)/i;
/**
 * 文件名带内容哈希、或放在版本目录里的界面文件，内容不会再变：服务器同时声明 immutable 时留在本机，之后（含重启后）直接使用，
 * 不再请求服务器。工作区入口 HTML 仍然回源，更新后引用的文件名自动变化。不要改成列举具体的文件名：界面由服务器提供，构建方式会变。
 */
const IMMUTABLE_ASSET = /^\/(?:desktop\/)?[\w.-]+-(?:[0-9a-f]{12}|[0-9a-f]{8}|[0-9A-Z]{8})\.(?:js|css)$|^\/pdfjs\/[\d.]+\/pdf\.worker\.js$|^\/heif\/[\d.]+\/libheif\.wasm$/;
// 只在工作区已加载后复用这一份入口，主窗口打开和刷新仍从服务器获取最新页面。
// 设置窗口闲置后会销毁重建，重开时同样复用，不能排在补封面等后台读取后面等服务器返回页面。
const VIEWER_PAGE = /^\?window=(?:video|music|image|document|settings)$/;
const FRAMEWORK = /^\/desktop\/react(?:-dom)?\.js$/;
const MAX_ITEM = 32 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;
/** 这么久没用过的静态文件在启动整理时删除（界面每次发版都会换带哈希的文件名）。 */
const STALE_MS = 30 * 24 * 3600 * 1000;

/**
 * 网关前面的反向代理在服务器不可用时返回 502–504：按「连不上服务器」处理。
 * Tessera 自己返回的 503（如系统刚重启、等待管理员解锁，JSON 错误）说明服务器在线，不算。
 */
export const unreachable = (status: number, type?: string | null) =>
  (status === 502 || status === 503 || status === 504) && !(type ?? "").includes("application/json");

type Item = { key: string; origin: string; path: string; type: string; size: number; savedAt: number; usedAt: number; record: boolean; previewDigest?: string };
export type ShelfOptions = {
  dir: string;
  encrypt: (data: Buffer) => Buffer;
  decrypt: (data: Buffer) => Buffer;
  now?: () => number;
  maxTotal?: number;
};

export class OfflineShelf {
  private readonly items = new Map<string, Item>();
  private readonly assets = new Map<string, { body: Buffer<ArrayBuffer>; headers: Headers }>();
  private recordVersion = 0;
  private listing: { origin: string; path: string } | null = null;
  private listingTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;
  private readonly maxTotal: number;

  constructor(private readonly options: ShelfOptions) {
    this.now = options.now ?? Date.now;
    this.maxTotal = options.maxTotal ?? MAX_TOTAL;
    fs.mkdirSync(options.dir, { recursive: true });
    try {
      const list = JSON.parse(fs.readFileSync(this.indexFile, "utf8")) as Item[];
      for (const item of list) if (item && typeof item.key === "string" && fs.existsSync(this.file(item.key))) this.items.set(item.key, item);
    } catch { /* 没有或损坏：从空开始 */ }
    this.prune();
  }

  /** 这个请求是否值得在本机留一份。 */
  eligible(url: URL) {
    return RECORD_PATHS.has(url.pathname) || !NOT_STATIC.test(url.pathname);
  }

  /** 多个常驻窗口加载相同的脚本与样式，不重复下载和同步写盘，也不影响在线状态判定。 */
  desktopAsset(origin: string, url: URL): Response | null {
    const page = url.pathname === "/desktop/" && VIEWER_PAGE.test(url.search);
    if (!page && url.search) return null;
    if (IMMUTABLE_ASSET.test(url.pathname)) {
      const key = this.key(origin, url, false);
      const item = this.items.get(key);
      if (!item?.previewDigest || item.record || item.origin !== origin || item.path !== url.pathname) return null;
      try {
        const data = fs.readFileSync(this.file(key));
        if (crypto.createHash("sha256").update(data).digest("hex") !== item.previewDigest) return null;
        item.usedAt = this.now();
        return new Response(data, { headers: { "content-type": item.type, "cache-control": "public, immutable" } });
      } catch { return null; }
    }
    if (!page && !FRAMEWORK.test(url.pathname)) return null;
    const asset = this.assets.get(origin + url.pathname);
    return asset ? new Response(asset.body, { headers: asset.headers }) : null;
  }

  /**
   * 转发成功后调用：200 的响应读进内存、保存后原样返回；账号记录遇到 401／403 时删除（会话已失效）。
   * 其他响应不改动。
   */
  async remember(origin: string, url: URL, response: Response, stillCurrent?: () => boolean): Promise<Response> {
    if (!this.eligible(url)) return response;
    const record = RECORD_PATHS.has(url.pathname);
    const version = this.recordVersion;
    const key = this.key(origin, url, record);
    if (record && (response.status === 401 || response.status === 403)) { this.drop(key); this.save(); return response; }
    if (response.status !== 200 || response.headers.get("x-tessera-local")) return response;
    if (!record && (!STATIC_TYPES.test(response.headers.get("content-type") ?? "") || /no-store/i.test(response.headers.get("cache-control") ?? ""))) return response;
    const length = Number(response.headers.get("content-length") ?? "");
    if (length > MAX_ITEM) return response;
    const policy = response.headers.get("cache-control") ?? "";
    const immutable = /\bpublic\b/i.test(policy) && /\bimmutable\b/i.test(policy) && !/private|no-cache|max-age=0\b/i.test(policy);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length <= MAX_ITEM && (!record || version === this.recordVersion) && (stillCurrent?.() ?? true)) {
      const type = response.headers.get("content-type") ?? "application/octet-stream";
      const now = this.now();
      try {
        this.write(this.file(key), record ? this.options.encrypt(body) : body);
        const previewDigest = !url.search && immutable && IMMUTABLE_ASSET.test(url.pathname)
          && /^(text\/(css|javascript)|application\/(javascript|wasm))\b/i.test(type)
          ? crypto.createHash("sha256").update(body).digest("hex") : undefined;
        this.items.set(key, { key, origin, path: url.pathname, type, size: body.length, savedAt: now, usedAt: now, record, previewDigest });
        this.prune();
        this.save();
      } catch { /* 磁盘写不进去不影响这次请求 */ }
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    if (!url.search && body.length <= 4 * 1024 * 1024 && (stillCurrent?.() ?? true)) {
      const type = headers.get("content-type") ?? "";
      const page = url.pathname === "/desktop/" && /^text\/html\b/i.test(type) && !/private|no-store/i.test(policy);
      const script = FRAMEWORK.test(url.pathname) && immutable
        && /^(text\/(css|javascript)|application\/javascript)\b/i.test(type);
      if (page || script) {
        if (page) this.assets.clear();
        this.assets.set(origin + url.pathname, { body, headers });
        // 一份入口、两份旧版服务器的框架脚本。
        if (this.assets.size > 3) this.assets.delete(this.assets.keys().next().value!);
      }
    }
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  }

  /** 连不上服务器时：返回本机这一份，没有时为 null。 */
  recall(origin: string, url: URL): Response | null {
    if (!this.eligible(url)) return null;
    const record = RECORD_PATHS.has(url.pathname);
    const key = this.key(origin, url, record);
    const item = this.items.get(key);
    if (!item) return null;
    let body: Buffer;
    try {
      const raw = fs.readFileSync(this.file(key));
      if (item.previewDigest && crypto.createHash("sha256").update(raw).digest("hex") !== item.previewDigest) return null;
      body = record ? this.options.decrypt(raw) : raw;
    } catch {
      this.drop(key); this.save();
      return null;
    }
    item.usedAt = this.now();
    return new Response(new Uint8Array(body), { status: 200, headers: {
      "content-type": item.type, "cache-control": "no-store", "x-tessera-local": "offline", "x-tessera-saved-at": String(item.savedAt),
    } });
  }

  /** 上次打开的列表请求（路径含文件夹名，加密保存），下次启动时预取。 */
  get lastListing(): { origin: string; path: string } | null {
    try { return JSON.parse(this.options.decrypt(fs.readFileSync(this.listingFile)).toString()); } catch { return null; }
  }
  rememberListing(origin: string, path: string) {
    this.listing = { origin, path };
    this.listingTimer ??= setTimeout(() => this.saveListing(), 1000);
  }
  private saveListing() {
    clearTimeout(this.listingTimer); this.listingTimer = undefined;
    if (!this.listing) return;
    try { this.write(this.listingFile, this.options.encrypt(Buffer.from(JSON.stringify(this.listing)))); } catch { /* 只影响下次启动的速度 */ }
    this.listing = null;
  }

  /** 退出登录、重置时删除账号记录；界面的静态文件保留。 */
  forgetRecords() {
    clearTimeout(this.listingTimer); this.listingTimer = undefined; this.listing = null;
    fs.rmSync(this.listingFile, { force: true });
    this.recordVersion++;
    this.assets.clear();
    for (const item of [...this.items.values()]) if (item.record) this.drop(item.key);
    this.save();
  }

  /** 删掉长期没用的静态文件，总量超过上限时从最久没用的开始删。 */
  prune() {
    const now = this.now();
    for (const item of [...this.items.values()]) if (!item.record && now - item.usedAt > STALE_MS) this.drop(item.key);
    let total = 0;
    for (const item of this.items.values()) total += item.size;
    if (total <= this.maxTotal) return;
    for (const item of [...this.items.values()].filter(item => !item.record).sort((a, b) => a.usedAt - b.usedAt)) {
      if (total <= this.maxTotal) break;
      total -= item.size;
      this.drop(item.key);
    }
  }

  /** 关闭时记下使用时间（recall 只改内存）。 */
  flush() { this.saveListing(); this.save(); }

  get size() { return this.items.size; }

  private key(origin: string, url: URL, record: boolean) {
    // 静态文件不看查询参数（如 /desktop/?window=video 与 /desktop/ 是同一个页面）；账号记录按完整地址。
    return crypto.createHash("sha256").update(`${origin}|${record ? url.pathname + url.search : url.pathname}`).digest("hex").slice(0, 40);
  }
  private file(key: string) { return path.join(this.options.dir, key + ".bin"); }
  private get listingFile() { return path.join(this.options.dir, "listing.bin"); }
  private get indexFile() { return path.join(this.options.dir, "index.json"); }
  private drop(key: string) {
    this.items.delete(key);
    fs.rmSync(this.file(key), { force: true });
  }
  private save() {
    try { this.write(this.indexFile, Buffer.from(JSON.stringify([...this.items.values()]))); } catch { /* 下次再写 */ }
  }
  private write(file: string, data: Buffer) {
    const temp = file + ".tmp";
    fs.writeFileSync(temp, data);
    replaceSync(temp, file);
  }
}

export type ConnectivityOptions = {
  /** 探测一次：能连上服务器返回 true。 */
  probe: () => Promise<boolean>;
  /** reason：转为离线时是触发它的请求（如「GET /api/user/v1/list：HTTP 502」），恢复时为空。 */
  changed: (online: boolean, reason?: string) => void;
  /** 系统报告的网络状态（net.isOnline）；没有网络时不探测。 */
  networkUp?: () => boolean;
  /** 退避：第 n 次失败后等多久再探测（毫秒）。 */
  backoff?: (attempt: number) => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/** 默认退避：2 秒起，每次翻倍，最多 1 分钟。 */
export const defaultBackoff = (attempt: number) => Math.min(60_000, 2000 * 2 ** Math.max(0, attempt - 1));

/**
 * 在线状态：开始时认为在线。网关的转发失败（或 502–504）后先立刻探测一次，探测也失败才转为离线并开始退避探测
 * （大量下载占满代理、反向代理偶尔丢掉一个请求时不误报断网）；系统报告没有网络时直接离线。
 * 任何一次成功（转发或探测）即恢复在线并停止探测。
 */
export class Connectivity {
  private state = true;
  private attempt = 0;
  private timer: unknown = null;
  private probing = false;
  private closed = false;
  private confirming = false;

  constructor(private readonly options: ConnectivityOptions) {}

  get online() { return this.state; }

  /** 网关每次转发后调用：true 表示服务器有回应；reason 说明失败的请求（只写日志）。 */
  report(ok: boolean, reason?: string) {
    if (ok) { this.set(true); return; }
    if (!this.state || this.confirming || this.closed) return;
    if (this.options.networkUp && !this.options.networkUp()) { this.set(false, reason); this.schedule(); return; }
    this.confirming = true;
    void (async () => {
      let reachable = false;
      try { reachable = await this.options.probe(); } catch { reachable = false; }
      this.confirming = false;
      if (reachable || !this.state || this.closed) return;
      this.set(false, reason);
      this.schedule();
    })();
  }

  /** 系统网络恢复、窗口回到前台、用户点「重试」：立刻探测一次。 */
  check() {
    if (this.closed || this.state) return;
    this.attempt = 0;
    this.stopTimer();
    void this.run();
  }

  close() { this.closed = true; this.stopTimer(); }

  private set(online: boolean, reason?: string) {
    if (online) { this.attempt = 0; this.stopTimer(); }
    if (online === this.state) return;
    this.state = online;
    this.options.changed(online, online ? undefined : reason);
  }

  private schedule() {
    if (this.closed || this.state || this.timer !== null || this.probing) return;
    this.attempt++;
    const wait = (this.options.backoff ?? defaultBackoff)(this.attempt);
    this.timer = (this.options.setTimer ?? setTimeout)(() => { this.timer = null; void this.run(); }, wait);
  }

  private async run() {
    if (this.closed || this.state || this.probing) return;
    if (this.options.networkUp && !this.options.networkUp()) { this.schedule(); return; }
    this.probing = true;
    let ok = false;
    try { ok = await this.options.probe(); } catch { ok = false; }
    this.probing = false;
    if (ok) this.set(true);
    else this.schedule();
  }

  private stopTimer() {
    if (this.timer !== null) (this.options.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>);
    this.timer = null;
  }
}
