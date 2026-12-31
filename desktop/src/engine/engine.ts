// 本机文件引擎（docs/desktop-client-design.md §7.3）：网关把读取文件的请求交给它，由它决定从本机读、补块还是回源。
// M2a：普通文件的 /content 读取（命中、部分命中补块、边读边存、版本核对、断网读取、空间上限）。
// M2b：三种本机状态、「始终保留」规则、下载器、后台核对。
// M2c：封面、目录记录、播放预读与快速查看预读、私密副本（私密层密钥只在内存中，锁定即丢弃）。
//
// 不依赖 Electron：密钥保管（Vault）与回源（Upstream）由外壳注入，便于在 Node 中测试（desktop/test/engine.test.mjs）。
import { READ_LIMIT } from "../indexing/originals.js";
import { contentType } from "../content-types.js";
import type { Miss } from "../performance.js";
import type { Wanted } from "../sync/host.js";
import type { LocalCopy } from "../transfer/downloads.js";
import fs from "node:fs";
import path from "node:path";
import { checkFile, directoryUnder, openExisting } from "../local-paths.js";
import { BLOCK_SIZE, SLOT_SIZE, TierKeys, openBlock, sealBlock } from "./crypto.js";
import { PrivateManifest } from "./private-sync.js";
import { StoreIndex, hasBit, type EntryRow } from "./index-db.js";
import { KeyRing, type Upstream, type Vault } from "./keys.js";
import { storagePage, type StorageEntry, type StorageQuery } from "./catalog.js";
import { DIRECTORY_TYPE, directoryStream } from "./directory-stream.js";

export type EngineSettings = { autoSave: boolean; capBytes: number; /** 「始终保留」下载共用的连接数（§6，1–16）。 */ connections?: number;
  /** 私密文件也保存到本机（§6，默认关闭）。 */ privateCopies?: boolean };
/** 一个文件或文件夹在本机的状态（§4.1）。progress：「始终保留」还没补齐时的进度（0–1）。 */
export type LocalState = { state: "cloud" | "available" | "pinned"; progress?: number; error?: string; synced?: boolean };
export type StoreChange = "progress" | "entries" | "rules" | "scope";
export type EngineUsage = { ruleCount: number; bytes: number; pinnedBytes: number; autoBytes: number; pinnedEntries: number; autoEntries: number; pendingBytes: number;
  capBytes: number; freeBytes: number | null; downloading: number; queued: number; speed: number; rules: { kind: "file" | "folder"; path: string }[];
  /** 私密副本的占用（私密空间解锁时才能统计，否则为 null）、封面与目录记录的占用。 */
  privateBytes: number | null; extraBytes: number };
type Rule = { hash: string; kind: "file" | "folder"; path: string };
/** 原样回源。reason 只用于「性能与诊断」说明读取文件内容为什么要联网，是固定的几类。 */
export type Forward = (reason?: Miss) => Promise<Response>;
export type Capture = { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> };
export type EngineOptions = {
  blockIO?: (direction: "read" | "write", bytes: number) => void;
  /** 存储位置（应用设置「存储位置」）。 */
  root: string;
  /** 本机设备编号（22–64 位 base64url），保存在应用档案里。 */
  device: string;
  vault: Vault;
  upstream: Upstream;
  settings: () => EngineSettings;
  /** 同步文件夹里同一版本的原件；「始终保留」先从那里复制，缺的部分才联网。 */
  original?: (file: Wanted) => Promise<LocalCopy | null>;
  now?: () => number;
  /** 路径到版本的映射在这段时间内确认过，就不再向服务器核对（毫秒）。 */
  freshMs?: number;
  metric?: (phase: string, elapsedMs: number, items: number, changed: number) => void;
};

type Info = { etag: string; type: string; disposition: string; cache: string; /** 还没有回源过，类型与文件名是占位值。 */ pending?: boolean };
/** 存储空间：n 是普通文件，p 是私密文件（私密层密钥，只在解锁期间打开）。 */
type Space = { kind: "n" | "p"; namespace: string; keys: TierKeys; index: StoreIndex; dir: string; manifest?: PrivateManifest };
type Located = { space: Space; path: string; hash: string; etag: string; entry: EntryRow; info: Info; offline: boolean };
type LocalReader = { key: Buffer; sealed: Buffer };

const CONTENT_PATH = "/api/user/v1/content";
const PRIVATE_CONTENT_PATH = "/api/user/v1/private/content";
const THUMB_PATH = "/api/user/v1/thumbnail";
const PRIVATE_THUMB_PATH = "/api/user/v1/private/thumbnail";
const PRIVATE_LIST_PATH = "/api/user/v1/private/list";
const PRIVATE_PREFIX = ".tgdrive/private/";
/** 单张封面超过这个大小不保存。 */
const THUMB_LIMIT = 4 * 1024 * 1024;
/** 封面规格缺失时的退回顺序（与服务端、web/src/api.ts 的 THUMBNAIL_FALLBACK 一致）。 */
const COVER_FALLBACK: Record<string, string[]> = { thumb: ["thumb"], grid: ["grid", "poster", "thumb"], poster: ["poster", "grid", "thumb"] };
/**
 * 带「etag.规格.修订号」与存储桶的封面地址只对应一版内容（与服务端 _thumbnail_cache_control 判断长期缓存的规则相同）：
 * 保存后一直用本机这份。私密封面的响应被服务端统一改成 no-store（不让浏览器与代理保存明文），不能靠缓存头判断。
 */
function versionedThumb(url: URL) {
  const etag = url.searchParams.get("etag") ?? "", variant = url.searchParams.get("variant") ?? "thumb", version = url.searchParams.get("v") ?? "";
  const prefix = `${etag}.${variant}.`;
  return Boolean(etag && url.searchParams.get("bucket_id")) && version.startsWith(prefix) && version.length > prefix.length;
}
/** 列表里与封面有关的字段。 */
type CoverFile = { key: string; etag: string; content_type?: string | null; has_thumbnail?: boolean; thumbnails?: string[]; thumbnail_versions?: Record<string, string | number> };
/** 播放音视频时，在读取位置之后预读的块数（16 MiB）。 */
const READ_AHEAD = 16;
/** 一次补块最多连续请求的块数：既减少往返，又让第一块尽快到达。 */
const RUN_BLOCKS = 4;
/** 下载器一次请求的块数：更大的区间减少请求次数。 */
const DOWNLOAD_RUN = 8;
/** 同时下载的文件数至少这么多；连接数更多时按连接数（小文件一段就下完，文件数太少会让连接闲着）。 */
const FILES_AT_ONCE = 2;
const LIST_PATH = "/api/user/v1/list";
const HANDLE_LIMIT = 32;

function checkIndex(dir: string) {
  for (const name of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
    const file = path.join(dir, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) checkFile(file);
  }
}

const yieldIO = () => new Promise<void>(resolve => setImmediate(resolve));
type PinFile = CoverFile & { size: number };
class VersionChanged extends Error {}
class Offline extends Error {}

export class FileEngine {
  private readonly keys: KeyRing;
  private space: Space | null = null;
  private readonly now: () => number;
  private readonly freshMs: number;
  /** 正在回源的块：同一块的读取合并为一次请求（single-flight）。 */
  private readonly inflight = new Map<string, Promise<Buffer>>();
  private readonly validating = new Map<string, Promise<"same" | "changed" | "offline">>();
  private readonly handles = new Map<string, Promise<fs.promises.FileHandle>>();
  /** 正在读写的条目不参与淘汰。 */
  private readonly busy = new Map<string, number>();
  private evicting: Promise<void> | null = null;
  private closed = false;
  private signingOut = false;
  private readonly listeners = new Set<(kind: StoreChange) => void>();
  private changeKind: StoreChange = "progress";
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly queue = new Set<string>();
  private queueHead?: SetIterator<string>;
  private readonly downloading = new Set<string>();
  private readonly errors = new Map<string, string>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private serverReadLimit: number | null = null;
  /** 「始终保留」的下载共用的连接：所有文件合计不超过 connections()，先到先得（各文件轮流取得）。 */
  private slotsInUse = 0;
  private slotLimit = 4;
  private readonly slotWaiters: (() => void)[] = [];
  private received = { bytes: 0, since: 0, speed: 0 };
  private ruleCaches = new WeakMap<Space, Map<string, Rule>>();
  private background: ReturnType<typeof setInterval> | null = null;
  private checking?: Promise<number>;
  private readonly verifiedMappings = new WeakMap<Space, number>();
  private readonly syncing = new WeakMap<Space, Promise<number>>();
  private readonly coverJobs = new WeakMap<Space, Map<string, Promise<void>>>();
  private coverSlots = 4;
  private readonly coverWaiters: (() => void)[] = [];
  private keeps = Promise.resolve();
  private rulesGeneration = 0;
  private privateSpace: Space | null = null;
  private coverBucket: string | null = null;
  /** 页面最近一次带来的私密访问凭据：回源私密内容时使用。 */
  private privateAccess: string | null = null;
  private privateOpening: Promise<Space | null> | null = null;
  private readonly readingAhead = new Set<string>();

  private constructor(private readonly options: EngineOptions) {
    this.keys = new KeyRing(options.vault, options.device);
    this.now = options.now ?? Date.now;
    this.freshMs = options.freshMs ?? 60_000;
  }

  static async open(options: EngineOptions) {
    const engine = new FileEngine(options);
    await engine.keys.load();
    return engine;
  }

  /** 登录后、启动联网后调用：向服务器取得最新的层级密钥（改密码后会变化，旧副本随之清除）。 */
  async refreshKeys() {
    if (this.signingOut) return;
    await this.keys.refresh(this.options.upstream);
    if (await this.openSpace()) this.changed("scope");
  }

  async verifiedAccount(bucket: number, current: () => boolean, bind = false, verify?: () => Promise<boolean>, expectedNamespace?: string) {
    const tier = await this.keys.online(this.options.upstream);
    if (expectedNamespace !== undefined && tier.namespace !== expectedNamespace) throw new Error("本机存储账号已变化");
    if (verify && !await verify()) throw new Error("登录状态已改变");
    if (bind && current() && tier.bucket === bucket && !this.signingOut && !this.closed) {
      await this.keys.accept(tier);
      if (current() && await this.openSpace()) this.changed("scope");
    }
    const space = this.space;
    if (!current() || tier.bucket !== bucket || !space || !this.isCurrentSpace(space) ||
        space.namespace !== tier.namespace || space.keys.fingerprint !== tier.keys.fingerprint)
      throw new Error("当前账号的本机空间尚未确认，请重新登录或稍后重试");
    return { namespace: space.namespace, current: () => current() && this.isCurrentSpace(space) };
  }

  /** 退出登录：删除保存的密钥，副本保留但无法读取。 */
  async logout() {
    this.rulesGeneration++;
    this.signingOut = true;
    try {
      await Promise.all([this.lockPrivate(), this.keys.forget()]);
    } finally {
      await this.closeSpace();
      this.signingOut = false;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.listeners.clear();
    if (this.background) { clearInterval(this.background); this.background = null; }
    await this.lockPrivate();
    await this.closeSpace();
  }

  /**
   * 网关调用：能处理的请求返回响应；forward 是原样回源（带 Cookie 等），未命中时用它并顺带保存。
   * 返回 null 表示与引擎无关，由网关自行转发。
   */
  async handle(request: Request, url: URL, forward: Forward, capture?: (sink: Capture) => void): Promise<Response | null> {
    if (request.method !== "GET") return null;
    // 页面请求带的存储桶编号：后台保存封面时用同一个，保存的封面才能被页面的封面地址命中。
    const bucket = url.searchParams.get("bucket_id");
    if (bucket) this.coverBucket = bucket;
    switch (url.pathname) {
      case CONTENT_PATH: return this.handleContent(await this.openSpace(), request, url, forward, capture);
      case PRIVATE_CONTENT_PATH: {
        const access = request.headers.get("x-private-access") || url.searchParams.get("access");
        if (!access || !this.options.settings().privateCopies) return null;
        return this.handleContent(await this.openPrivate(access), request, url, forward, capture);
      }
      case THUMB_PATH: return this.handleThumbnail(await this.openSpace(), url, forward);
      // 私密列表与封面同样带着私密凭据：浏览私密空间（不必打开文件）时就打开本机私密空间，「始终保留」才能在解锁后使用。
      case PRIVATE_THUMB_PATH: return this.handleThumbnail(this.options.settings().privateCopies ? await this.privateFrom(request, url) : null, url, forward);
      case LIST_PATH: return this.handleListing(await this.openSpace(), url, forward, request.signal);
      case PRIVATE_LIST_PATH: return this.options.settings().privateCopies ? this.handleListing(await this.privateFrom(request, url), url, forward, request.signal) : null;
      default: return null;
    }
  }

  private async privateFrom(request: Request, url: URL) {
    const access = request.headers.get("x-private-access") || url.searchParams.get("access");
    return access ? this.openPrivate(access) : this.privateSpace;
  }

  private async handleContent(space: Space | null, request: Request, url: URL, forward: Forward, capture?: (sink: Capture) => void): Promise<Response | null> {
    if (!space) return null;
    const filePath = url.searchParams.get("path");
    // 普通空间不处理系统区（.tgdrive/）；私密空间只处理私密区（.tgdrive/private/）。
    if (!filePath || filePath.endsWith("/") || (space.kind === "p" ? !filePath.startsWith(PRIVATE_PREFIX) : filePath.startsWith(".tgdrive/"))) return null;
    const range = parseRange(request.headers.get("range"));
    if (range === "unsupported") return null;
    const bucket = url.searchParams.get("bucket_id");
    const owner = this.keys.get()?.bucket;
    if (space.kind === "n" && bucket && owner !== undefined && bucket !== String(owner))
      return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
    const preview = url.searchParams.get("preview") === "1" && !url.searchParams.has("download") && !url.searchParams.has("cover_read");
    // 核对后映射可能已被删除，所以先看有没有，才能区分「没有副本」与「副本是旧版本」。
    const known = Boolean(space.index.path(space.keys.pathHash(filePath)));
    const located = await this.locate(space, filePath, request.signal, preview ? url.searchParams : null);
    // 核对时发现私密授权已失效：私密空间随之锁定，这次读取原样回源（由服务器拒绝）。
    if (space.kind === "p" && this.privateSpace !== space) return forward();
    if (!this.isCurrentSpace(space)) throw new Error("登录状态已改变");
    // 生成封面的读取（1 为后台补封面，2 为用户手动生成，服务器只对 1 降低优先级）：使用完整本机副本；
    // 缺内容时直接回源，不保存、不触发媒体预读，否则截一帧会把整个视频下载到本机。
    const coverRead = url.searchParams.has("cover_read");
    if (coverRead && (!located || located.etag !== url.searchParams.get("v") || countMissing(located.entry, 0, located.entry.blocks - 1))) return forward(located ? "incomplete" : known ? "outdated" : "absent");
    if (located) {
      try {
        return await this.serveLocal(located, range, url.searchParams.get("download") === "1", request.signal, coverRead);
      } catch (error) {
        if (error instanceof VersionChanged) space.index.forgetPath(located.hash);
        else if (!(error instanceof Offline)) throw error;
      }
    }
    const response = await forward(known ? "outdated" : "absent");
    if (!this.isCurrentSpace(space)) { await response.body?.cancel(); throw new Error("登录状态已改变"); }
    return this.passThrough(space, filePath, response, capture);
  }

  // ---------- 定位与版本核对 ----------

  private async locate(space: Space, filePath: string, signal: AbortSignal | null, preview: URLSearchParams | null): Promise<Located | null> {
    const hash = space.keys.pathHash(filePath);
    const mapping = space.index.path(hash);
    if (!mapping) return null;
    const entry = space.index.entry(mapping.entry);
    if (!entry) { space.index.forgetPath(hash); return null; }
    let etag: string, info: Info;
    try { etag = space.keys.open(mapping.etag); info = JSON.parse(space.keys.open(entry.info)) as Info; } catch { space.index.forgetPath(hash); return null; }
    // 预览只读用户选中的版本。路径相同但列表已换版时，即使在 60 秒内也不能命中旧副本。
    const version = preview?.get("v"), size = preview?.get("size");
    if (space.kind === "n" && ((version && version !== etag) || (size && size !== String(entry.size)))) return null;
    if (info.etag !== etag || entry.id !== space.keys.entryId(etag)) return null;
    const bucket = this.keys.get()?.bucket;
    const localPreview = space.kind === "n" && bucket !== undefined && preview?.get("bucket_id") === String(bucket)
      && version === etag && size === String(entry.size) && entry.present === entry.blocks;
    let offline = false;
    if (!localPreview && this.now() - mapping.confirmed_at >= this.freshMs) {
      const verdict = await this.validate(space, filePath, hash, etag, signal);
      // 核对时私密空间被锁定（授权失效）：索引已关闭，副本保留，之后重新解锁仍可使用。
      if (!this.spaceOpen(space)) return null;
      if (verdict === "changed") { space.index.forgetPath(hash); return null; }
      if (verdict === "same") space.index.confirmPath(hash, this.now());
      offline = verdict === "offline";
    }
    return { space, path: filePath, hash, etag, entry, info, offline };
  }

  /** 带 If-None-Match 请求第一个字节：304 表示仍是同一版本，服务器只查元数据，不读取文件内容。 */
  private validate(space: Space, filePath: string, hash: string, etag: string, signal: AbortSignal | null) {
    let pending = this.validating.get(hash);
    if (!pending) {
      pending = (async (): Promise<"same" | "changed" | "offline"> => {
        try {
          const target = this.contentRequest(space, filePath);
          const response = await this.options.upstream(target.url, { headers: { ...target.headers, "if-none-match": `"${etag}"`, range: "bytes=0-0" }, signal: signal ?? undefined });
          await response.body?.cancel();
          if (response.status === 304) return "same";
          // 私密授权失效（锁定、空闲超时）：立即丢弃私密层密钥，不再从本机返回私密副本。
          if (space.kind === "p" && (response.status === 401 || response.status === 403)) { await this.lockPrivate(); return "changed"; }
          if (response.status === 200 || response.status === 206) return unquote(response.headers.get("etag")) === etag ? "same" : "changed";
          // 401、403、404、5xx：不能确认，按无法联系服务器处理（本机副本照常可用，读取缺块时再报错）。
          return response.status === 404 ? "changed" : "offline";
        } catch {
          return "offline";
        }
      })().finally(() => this.validating.delete(hash));
      this.validating.set(hash, pending);
    }
    return pending;
  }

  // ---------- 从本机返回 ----------

  private async serveLocal(found: Located, range: Range | null, download: boolean, signal: AbortSignal | null, coverRead = false): Promise<Response> {
    const { entry, info } = found;
    const size = entry.size;
    const start = range ? (range.suffix ? Math.max(0, size - range.suffix) : range.start) : 0;
    const end = range ? Math.min(range.suffix ? size - 1 : range.end ?? size - 1, size - 1) : size - 1;
    if (size === 0 || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    const first = Math.floor(start / BLOCK_SIZE), last = Math.floor(end / BLOCK_SIZE);
    const media = !coverRead && /^(audio|video)\//.test(info.type);
    const prefetch = media && entry.present < entry.blocks && this.options.settings().autoSave;
    // 断网时只能返回本机已有的块；缺块直接回落到网关（它会返回「无法连接服务器」）。
    if (found.offline && entry.present < entry.blocks) for (let i = first; i <= last; i++) if (!hasBit(entry.bitmap, i)) throw new Offline();
    // 同一响应的 pull 串行执行。完整媒体复用密文缓冲区和条目密钥，不跨请求保留明文。
    const reader = media && first !== last && entry.present === entry.blocks
      ? { key: found.space.keys.entryKey(found.etag), sealed: Buffer.allocUnsafe(SLOT_SIZE) } : undefined;
    const read = (i: number) => this.block(found, i, signal, { reader });
    // 第一块先取到再提交响应头：版本变化或断网时还能改走回源。
    let head: Buffer | null = await read(first);
    signal?.throwIfAborted();
    if (!this.isCurrentSpace(found.space)) throw new Error("登录状态已改变");
    const missing = entry.present === entry.blocks ? 0 : countMissing(entry, first, last);
    found.space.index.touch(entry.id, this.now());
    let index = first;
    const engine = this;
    this.hold(entry.id);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener("abort", release);
      engine.drop(entry.id);
    };
    signal?.addEventListener("abort", release, { once: true });
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (index > last) { controller.close(); release(); return; }
          signal?.throwIfAborted();
          const data = head ?? await read(index);
          head = null;
          signal?.throwIfAborted();
          if (released) return;
          if (!engine.isCurrentSpace(found.space)) throw new Error("登录状态已改变");
          if (prefetch) engine.readAhead(found, index);
          const from = index === first ? start - first * BLOCK_SIZE : 0;
          const to = index === last ? end - last * BLOCK_SIZE + 1 : data.length;
          controller.enqueue(data.subarray(from, to));
          index++;
        } catch (error) {
          controller.error(error); release();
        }
      },
      cancel() { release(); },
    });
    const headers = new Headers({
      "content-type": info.type, etag: `"${info.etag}"`, "accept-ranges": "bytes", "content-length": String(end - start + 1),
      "cache-control": info.cache || "private, no-cache", "x-content-type-options": "nosniff", "content-security-policy": "sandbox",
      "content-disposition": download ? info.disposition.replace(/^inline/, "attachment") : info.disposition,
      "x-tessera-local": missing ? "partial" : "hit",
    });
    if (range) headers.set("content-range", `bytes ${start}-${end}/${size}`);
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  /** 读取第 index 块：本机有就解密返回，没有（或解密失败）就回源，同一块的并发读取只回源一次。 */
  private async block(found: Located, index: number, signal: AbortSignal | null, options: { reader?: LocalReader; backgroundRun?: number } = {}): Promise<Buffer> {
    const { space, entry } = found;
    signal?.throwIfAborted();
    if (!this.isCurrentSpace(space)) throw new Error("登录状态已改变");
    // 完整副本已在定位时读过位图。缺块、损坏仍走原有的合并回源流程。
    const current = options.reader ? entry : space.index.entry(entry.id) ?? entry;
    if (hasBit(current.bitmap, index)) {
      const data = await this.readBlock(space, current, found.etag, index, options.reader);
      signal?.throwIfAborted();
      if (!this.isCurrentSpace(space)) throw new Error("登录状态已改变");
      if (data) return data;
      space.index.clearBlock(entry.id, index, blockLength(entry.size, index));
      this.changed();
    }
    const key = `${entry.id}:${index}`;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    if (found.offline) throw new Offline();
    return this.fetchRun(found, index, signal, options.backgroundRun ?? RUN_BLOCKS, options.backgroundRun !== undefined);
  }

  /** 从 first 开始，回源一段连续的缺块（最多 RUN_BLOCKS 块），每块写入后即可供读取。 */
  private fetchRun(found: Located, first: number, signal: AbortSignal | null, run: number, background: boolean): Promise<Buffer> {
    const { space, entry, etag } = found;
    if (!this.isCurrentSpace(space)) return Promise.reject(new Offline("登录状态已改变"));
    const current = space.index.entry(entry.id) ?? entry;
    let last = first;
    while (last + 1 < entry.blocks && last + 1 - first < run && !hasBit(current.bitmap, last + 1) && !this.inflight.has(`${entry.id}:${last + 1}`)) last++;
    const waiters = new Map<number, { resolve: (data: Buffer) => void; reject: (error: unknown) => void }>();
    for (let i = first; i <= last; i++) {
      const promise = new Promise<Buffer>((resolve, reject) => waiters.set(i, { resolve, reject }));
      promise.catch(() => undefined);
      this.inflight.set(`${entry.id}:${i}`, promise);
    }
    const done = (i: number) => this.inflight.delete(`${entry.id}:${i}`);
    void (async () => {
      const from = first * BLOCK_SIZE, to = Math.min(entry.size, (last + 1) * BLOCK_SIZE) - 1;
      let response: Response;
      try {
        const target = this.contentRequest(space, found.path);
        response = await this.options.upstream(target.url, {
          headers: { ...target.headers, range: `bytes=${from}-${to}`, "if-range": `"${etag}"`, ...(background ? { "x-tessera-background": "cache" } : {}) }, signal: signal ?? undefined,
        });
        if (!this.isCurrentSpace(space)) {
          await response.body?.cancel();
          throw new Offline("登录状态已改变");
        }
      } catch (error) {
        for (const [i, waiter] of waiters) { done(i); waiter.reject(new Offline(String(error))); }
        return;
      }
      if (response.status !== 206 || unquote(response.headers.get("etag")) !== etag) {
        await response.body?.cancel();
        for (const [i, waiter] of waiters) { done(i); waiter.reject(response.status === 200 || response.status === 206 ? new VersionChanged() : new Offline(`HTTP ${response.status}`)); }
        return;
      }
      // 「始终保留」时先建的条目还不知道内容类型与文件名：用第一次回源的响应补上。
      if (found.info.pending) {
        found.info = { etag, type: response.headers.get("content-type") ?? found.info.type, disposition: response.headers.get("content-disposition") ?? found.info.disposition,
          cache: response.headers.get("cache-control") ?? "" };
        space.index.setInfo(entry.id, space.keys.seal(JSON.stringify(found.info)));
      }
      let index = first;
      const pieces: Buffer[] = [];
      let filled = 0;
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          let offset = 0;
          while (offset < chunk.length && index <= last) {
            const need = blockLength(entry.size, index) - filled;
            const piece = Buffer.from(chunk.subarray(offset, offset + need));
            pieces.push(piece); filled += piece.length; offset += piece.length;
            this.count(piece.length);
            if (filled === blockLength(entry.size, index)) {
              const data = Buffer.concat(pieces);
              pieces.length = 0; filled = 0;
              await this.writeBlock(space, entry, etag, index, data);
              done(index); waiters.get(index)!.resolve(data);
              index++;
            }
          }
        }
        if (index <= last) throw new Offline("连接提前结束");
      } catch (error) {
        for (let i = index; i <= last; i++) { done(i); waiters.get(i)!.reject(error instanceof VersionChanged ? error : new Offline(String(error))); }
      }
    })();
    return this.inflight.get(`${entry.id}:${first}`)!;
  }

  // ---------- 回源并顺带保存 ----------

  private passThrough(space: Space, filePath: string, response: Response, capture?: (sink: Capture) => void): Response {
    const settings = this.options.settings();
    const etag = unquote(response.headers.get("etag"));
    if (!settings.autoSave || !etag || !response.body || (response.status !== 200 && response.status !== 206)) return response;
    let start = 0, size: number | null = null;
    if (response.status === 206) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
      if (!match) return response;
      start = Number(match[1]); size = Number(match[3]);
    } else {
      const length = response.headers.get("content-length");
      size = length === null ? null : Number(length);
    }
    // 单个自动保存的文件不超过上限的一半（§7.3.5）；空文件不保存。
    if (size === null || !Number.isFinite(size) || size <= 0 || size > settings.capBytes / 2) return response;
    const keys = space.keys;
    const id = keys.entryId(etag);
    const blocks = Math.ceil(size / BLOCK_SIZE);
    const info: Info = { etag, type: response.headers.get("content-type") ?? "application/octet-stream",
      disposition: response.headers.get("content-disposition") ?? "inline", cache: response.headers.get("cache-control") ?? "" };
    space.index.createEntry(id, size, blocks, keys.seal(JSON.stringify(info)), this.now());
    space.index.setPath(keys.pathHash(filePath), keys.seal(filePath), keys.seal(etag), id, this.now());
    const entry = space.index.entry(id)!;
    const writer = new BlockWriter(start, size, (index, data) => {
      if (!this.isCurrentSpace(space) || hasBit((space.index.entry(id) ?? entry).bitmap, index)) return Promise.resolve();
      return this.writeBlock(space, entry, etag, index, data);
    });
    this.hold(id);
    const engine = this;
    if (capture) {
      capture({
        write: chunk => {
          if (this.isCurrentSpace(space)) writer.push(chunk, true);
          return writer.finish();
        },
        close: async () => {
          await writer.finish();
          this.drop(id);
          if (this.isCurrentSpace(space)) void this.scheduleEvict().catch(() => undefined);
        },
      });
      return response;
    }
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { writer.push(chunk); controller.enqueue(chunk); },
      async flush() { await writer.finish(); engine.drop(id); engine.scheduleEvict(); },
    }));
    // 读取被取消（拖动、关闭预览）时 flush 不会执行：已写完的整块保留，不完整的块丢弃。
    const headers = new Headers(response.headers);
    headers.set("x-tessera-local", "stored");
    return new Response(stream, { status: response.status, statusText: response.statusText, headers });
  }

  // ---------- 数据文件 ----------

  private dataFile(space: Space, id: string, create = false) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(id)) throw new Error("本机副本编号不正确");
    const dir = path.join(space.dir, "n", id.slice(0, 2));
    directoryUnder(this.options.root, dir, create);
    const file = path.join(dir, id + ".data");
    if (fs.lstatSync(file, { throwIfNoEntry: false })) checkFile(file);
    return file;
  }

  private fileHandle(space: Space, entryId: string): Promise<fs.promises.FileHandle> {
    const id = handleKey(space, entryId);
    let pending = this.handles.get(id);
    if (!pending) {
      const file = this.dataFile(space, entryId, true);
      pending = fs.existsSync(file) ? openExisting(file, fs.constants.O_RDWR) : fs.promises.open(file, "wx+", 0o600);
      this.handles.set(id, pending);
      pending.catch(() => this.handles.delete(id));
      if (this.handles.size > HANDLE_LIMIT) {
        const [oldest] = this.handles.keys();
        if (oldest !== id && !this.busy.has(oldest.slice(2))) void this.closeHandle(oldest);
      }
    }
    return pending;
  }

  private async closeHandle(id: string) {
    const pending = this.handles.get(id);
    this.handles.delete(id);
    if (pending) await (await pending.catch(() => null))?.close().catch(() => undefined);
  }

  private async readBlock(space: Space, entry: EntryRow, etag: string, index: number, reader?: LocalReader): Promise<Buffer | null> {
    const length = blockLength(entry.size, index) + 16;
    const buffer = reader ? reader.sealed.subarray(0, length) : Buffer.alloc(length);
    try {
      const file = await this.fileHandle(space, entry.id);
      const { bytesRead } = await file.read(buffer, 0, length, index * SLOT_SIZE);
      this.options.blockIO?.("read", bytesRead);
      if (bytesRead !== length) return null;
    } catch { return null; }
    return openBlock(reader?.key ?? space.keys.entryKey(etag), index, buffer);
  }

  private async writeBlock(space: Space, entry: EntryRow, etag: string, index: number, data: Buffer) {
    const sealed = sealBlock(space.keys.entryKey(etag), index, data);
    const file = await this.fileHandle(space, entry.id);
    const { bytesWritten } = await file.write(sealed, 0, sealed.length, index * SLOT_SIZE);
    this.options.blockIO?.("write", bytesWritten);
    if (bytesWritten !== sealed.length) throw new Error("本机副本写入不完整");
    if (!this.isCurrentSpace(space)) throw new Error("登录状态已改变");
    // 首次预览、拖动补块和预读共用写入入口。以索引实际补齐为准，不依赖某一条响应是否正常结束。
    if (space.index.markBlock(entry.id, index, data.length)) this.changed();
  }

  // ---------- 空间上限与淘汰 ----------

  private hold(id: string) { this.busy.set(id, (this.busy.get(id) ?? 0) + 1); }
  private drop(id: string) { const left = (this.busy.get(id) ?? 1) - 1; if (left > 0) this.busy.set(id, left); else this.busy.delete(id); }

  /** 超过「最多占用」时，按最近使用时间淘汰「本机可用」的条目；正在读写的跳过。 */
  scheduleEvict(): Promise<void> {
    if (this.evicting) return this.evicting;
    this.evicting = (async () => {
      // 一屏封面常常同时写完，合并短时间内的空间统计，避免主进程每张都同步扫描索引。
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      if (!this.closed && !this.signingOut) {
        // 普通与私密副本共用上限：先按最近使用淘汰两边的「本机可用」文件，文件淘汰完仍超出时再淘汰封面。
        const spaces = [this.space, this.privateSpace].filter((space): space is Space => space !== null);
        if (!spaces.length) return;
        const cap = this.options.settings().capBytes;
        const total = () => spaces.reduce((sum, space) => sum + space.index.totalBytes(), 0);
        for (;;) {
          let remaining = total();
          if (remaining <= cap) break;
          const candidates = spaces.flatMap(space => space.index.evictable(50).filter(row => !this.busy.has(row.id)).map(row => ({ space, row })))
            .sort((a, b) => a.row.used_at - b.row.used_at);
          if (candidates.length) {
            for (const { space, row } of candidates) {
              if (this.busy.has(row.id)) continue;
              await this.removeEntry(space, row.id);
              // 等待文件句柄关闭或磁盘操作时可能已经退出账号、锁定私密空间。
              if (!spaces.every(item => this.isCurrentSpace(item))) return;
              if (total() <= cap) return;
            }
            continue;
          }
          const thumbs = spaces.flatMap(space => space.index.oldestThumbs(100).map(row => ({ space, row }))).sort((a, b) => a.row.used_at - b.row.used_at);
          if (!thumbs.length) break;
          // 这一批内没有异步操作，按实际删除的字节递减，避免每删一张封面就重新统计全部占用。
          for (const { space, row } of thumbs) {
            space.index.deleteThumb(row.hash);
            remaining -= row.bytes;
            if (remaining <= cap) return;
          }
          await new Promise<void>(resolve => setImmediate(resolve));
          if (!spaces.every(item => this.isCurrentSpace(item))) return;
        }
      }
    })().finally(() => { this.evicting = null; });
    return this.evicting;
  }

  private async removeEntry(space: Space, id: string, current?: () => boolean) {
    await this.closeHandle(handleKey(space, id));
    if (current && !current()) throw new Error("登录状态已改变");
    if (!this.isCurrentSpace(space)) return;
    const file = this.dataFile(space, id);
    space.index.deleteEntry(id);
    this.changed();
    await fs.promises.rm(file, { force: true });
  }

  // ---------- 本机状态与「始终保留」（M2b，§7.3.5） ----------

  /** 状态变化（保存、补齐、淘汰、规则变化）：合并为每 500 ms 最多一次通知。 */
  on(listener: (kind: StoreChange) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(kind: StoreChange = "entries") {
    if (this.closed) return;
    if (kind === "scope") {
      if (this.changeTimer) clearTimeout(this.changeTimer);
      this.changeTimer = null;
      this.changeKind = "progress";
      for (const listener of this.listeners) try { listener(kind); } catch { /* 窗口已关闭 */ }
      return;
    }
    const priority = { progress: 0, entries: 1, rules: 2, scope: 3 };
    if (priority[kind] > priority[this.changeKind]) this.changeKind = kind;
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      const reason = this.changeKind;
      this.changeTimer = null;
      this.changeKind = "progress";
      for (const listener of this.listeners) try { listener(reason); } catch { /* 窗口已关闭 */ }
    }, 500);
    this.changeTimer.unref?.();
  }

  private rulesOf(space: Space) {
    let rules = this.ruleCaches.get(space);
    if (!rules) {
      rules = new Map<string, Rule>();
      for (const row of space.index.rules()) {
        try {
          const path = space.keys.open(row.path);
          rules.set(path, { hash: row.hash, kind: row.kind, path });
        } catch { /* 无法解开的规则跳过 */ }
      }
      this.ruleCaches.set(space, rules);
    }
    return rules;
  }
  /** 检查路径本身和上级文件夹，复杂度只随路径深度变化。 */
  private ruleFor(space: Space, filePath: string): Rule | null {
    const rules = this.rulesOf(space);
    if (!rules.size) return null;
    const direct = rules.get(filePath);
    if (direct) return direct;
    for (let i = filePath.indexOf("/"); i >= 0; i = filePath.indexOf("/", i + 1)) {
      const folder = rules.get(filePath.slice(0, i + 1));
      if (folder?.kind === "folder") return folder;
    }
    return null;
  }

  /** 查询一批路径的本机状态；etag 是界面目录里的版本（文件夹不需要）。 */
  async states(items: { path: string; etag?: string | null }[]): Promise<Record<string, LocalState>> {
    const result: Record<string, LocalState> = {};
    for (const item of items) {
      const space = await this.spaceOf(item.path, false);
      if (!space) { result[item.path] = { state: "cloud" }; continue; }
      const rule = this.ruleFor(space, item.path);
      if (item.path.endsWith("/")) { result[item.path] = { state: rule ? "pinned" : "cloud" }; continue; }
      const id = item.etag ? space.keys.entryId(item.etag) : null;
      const entry = id ? space.index.status(id) : undefined;
      const complete = entry !== undefined && entry.present === entry.blocks;
      // 规则覆盖的路径：当前版本还没建条目（等待同步）或条目由规则保留时算「始终保留」；旧版本按普通副本算。
      if (rule && (!entry || entry.state === "pinned")) {
        const error = entry && id ? this.errors.get(handleKey(space, id)) : undefined;
        result[item.path] = { state: "pinned", ...(complete ? {} : { progress: entry ? entry.present / entry.blocks : 0 }), ...(error ? { error } : {}) };
      } else result[item.path] = { state: complete ? "available" : "cloud" };
    }
    return result;
  }

  /**
   * 路径所在的本机空间。私密路径（.tgdrive/private/）要开启「私密文件也保存到本机」且私密空间已解锁（私密层密钥只在内存中），
   * 其余 .tgdrive/ 下的内部路径不保存。strict 时不能保存就说明原因，否则返回 null（按仅云端处理）。
   */
  private async spaceOf(filePath: string, strict: boolean): Promise<Space | null> {
    if (!filePath.startsWith(".tgdrive/")) {
      const space = await this.openSpace();
      if (!space && strict) throw new Error("还没有登录，暂时不能保存到本机");
      return space;
    }
    const fail = (message: string) => { if (strict) throw new Error(message); return null; };
    if (!filePath.startsWith(PRIVATE_PREFIX)) return fail("这个位置的文件不能保存到本机");
    if (!this.options.settings().privateCopies) return fail("私密文件要保留在本机，请先在「设置 → 本机存储」中开启「私密文件也保存到本机」");
    if (!this.privateSpace || this.signingOut || this.closed) return fail("请先解锁私密空间");
    return this.privateSpace;
  }

  /** 始终保留这些文件：记下规则并排入下载。「始终保留」放不下时拒绝，说明还差多少（§7.3.5）。私密文件记在私密空间里。 */
  async keep(items: { path: string; etag: string; size: number }[], current?: () => boolean) {
    // 入队时固定代次，不能让上一账号排队的操作等到下一账号打开后才开始。
    const generation = this.rulesGeneration;
    const run = this.keeps.then(() => {
      if (this.closed || this.signingOut || generation !== this.rulesGeneration || (current && !current()))
        throw new Error("本机存储已变化，请刷新");
      return this.keepFiles(items, current);
    });
    this.keeps = run.catch(() => undefined);
    return run;
  }

  private async keepFiles(items: { path: string; etag: string; size: number }[], current?: () => boolean) {
    const generation = this.rulesGeneration;
    const groups = new Map<Space, { path: string; etag: string; size: number }[]>();
    for (const item of items) {
      if (item.path.endsWith("/")) continue;
      const space = (await this.spaceOf(item.path, true))!;
      if (current && !current()) throw new Error("登录状态已改变");
      const group = groups.get(space);
      if (group) group.push(item); else groups.set(space, [item]);
    }
    let needed = 0;
    for (const [space, files] of groups) {
      for (let i = 0; i < files.length; i++) {
        if (i && i % 128 === 0) await yieldIO();
        if (!this.isCurrentSpace(space) || (current && !current())) throw new Error("登录状态已改变");
        const item = files[i];
        if (space.index.status(space.keys.entryId(item.etag))?.state !== "pinned") needed += Math.max(0, item.size);
      }
    }
    this.ensureRoom(needed);
    for (const [space, files] of groups) {
      await this.pinBatch(space, files.map(f => ({ ...f, key: f.path })), null,
        () => generation === this.rulesGeneration && (!current || current()));
    }
    for (const [space, files] of groups) void this.coversOf(space, files.map(item => item.path)).catch(() => undefined);
  }

  /** 始终保留整个文件夹：文件夹里新增或变化的文件在后台补齐。 */
  async keepFolder(prefix: string) {
    if (!prefix.endsWith("/")) throw new Error("文件夹路径不正确");
    const space = (await this.spaceOf(prefix, true))!;
    const hash = space.keys.pathHash(prefix);
    space.index.addRule(hash, "folder", space.keys.seal(prefix), this.now());
    this.ruleCaches = new WeakMap();
    this.changed("rules");
    const rule = { hash, kind: "folder" as const, path: prefix };
    if (space.manifest) await this.syncPrivate(space, [rule]);
    else await this.syncRule(space, rule);
  }

  /** 取消始终保留：规则删除，已保存的副本降为「本机可用」，之后可被淘汰。 */
  async release(paths: string[], bound?: Map<string, Space>, current?: () => boolean) {
    if (!paths.length) return;
    this.rulesGeneration++;
    const targets = new Map<Space, string[]>();
    for (const path of new Set(paths)) {
      const space = bound?.get(path) ?? (await this.spaceOf(path, true))!;
      const list = targets.get(space);
      if (list) list.push(path); else targets.set(space, [path]);
    }
    for (const [space, list] of targets) {
      for (let i = 0; i < list.length;) {
        if (!this.isCurrentSpace(space) || (current && !current()))
          throw new Error("本机存储已变化，请刷新");
        const until = performance.now() + 6, end = Math.min(list.length, i + 48);
        const released: string[] = [], ids: string[] = [];
        // 在事务前建立只读规则快照，回滚时不会把事务内未提交的状态写到缓存。
        const rules = this.rulesOf(space);
        space.index.batch(() => {
          do {
            const target = list[i++], hash = space.keys.pathHash(target);
            if (!space.index.rule(hash)) {
              const ancestor = this.ruleFor(space, target);
              if (ancestor && !released.includes(ancestor.path))
                throw new Error(`「${target}」所在的文件夹设为始终保留，请对文件夹取消`);
              continue;
            }
            for (const id of space.index.idsByRule(hash)) ids.push(id);
            space.index.removeRule(hash);
            space.index.releaseRule(hash);
            released.push(target);
          } while (i < end && performance.now() < until);
        });
        for (const path of released) {
          rules.delete(path);
          space.manifest?.forget(space.keys.pathHash(path));
        }
        for (const id of ids) { space.index.dirty?.add(id); this.cancelDownload(space, id); }
        if (released.length) this.changed("rules");
        if (i < list.length) await yieldIO();
      }
    }
    if (!bound) void this.scheduleEvict();
  }

  /** 移除本机副本：同时取消对应的规则。文件夹只移除由它的规则保留的副本。 */
  async removeLocal(items: { path: string; etag?: string | null }[], current?: () => boolean) {
    const spaces = new Map<string, Space>();
    for (const item of items) {
      const space = (await this.spaceOf(item.path, true))!;
      if (current) {
        if (!current() || space.kind !== "n" || !item.etag || item.path.endsWith("/")) throw new Error("不能移除此副本");
        const mapping = space.index.path(space.keys.pathHash(item.path));
        if (!mapping) continue;
        if (mapping.entry !== space.keys.entryId(item.etag) || space.keys.open(mapping.etag) !== item.etag)
          throw new Error("本机副本版本已变化，请重新查询");
      }
      spaces.set(item.path, space);
    }
    // 要取消的「始终保留」：目标自己的规则；目标是文件夹时还包括其中单独设置的文件与子文件夹，
    // 否则移除文件夹的本机副本后，里面单独保留的文件仍显示「始终保留」。
    const releasing = new Map<string, Space>();
    for (const [target, space] of spaces) {
      if (!target.endsWith("/")) {
        if (space.index.rule(space.keys.pathHash(target))) releasing.set(target, space);
        continue;
      }
      const rules = this.rulesOf(space);
      // 上级文件夹设为始终保留时只移除其中一部分没有意义（会被重新保存），明确告诉用户。
      for (let i = target.indexOf("/"); i >= 0 && i < target.length - 1; i = target.indexOf("/", i + 1)) {
        const ancestor = rules.get(target.slice(0, i + 1));
        if (ancestor?.kind === "folder") {
          const name = ancestor.path.split("/").filter(Boolean).pop() ?? ancestor.path;
          throw new Error(`上级文件夹「${name}」设为始终保留，请先对它取消始终保留`);
        }
      }
      for (const path of rules.keys()) if (path.startsWith(target)) releasing.set(path, space);
    }
    await this.release([...releasing.keys()], releasing, current);
    const folders = new Map<Space, Set<string>>();
    for (const item of items) {
      const space = spaces.get(item.path);
      if (!space) continue;
      if (!this.isCurrentSpace(space) || (current && !current())) throw new Error("登录状态已改变");
      if (item.path.endsWith("/")) {
        const prefixes = folders.get(space) ?? new Set<string>();
        prefixes.add(item.path);
        folders.set(space, prefixes);
      } else if (item.etag) {
        await this.removeEntry(space, space.keys.entryId(item.etag), current);
      }
    }
    // 多选目录只遍历一次，按完整路径段判断，同一条目可以有多条路径。
    for (const [space, prefixes] of folders) {
      let after = 0;
      while (this.isCurrentSpace(space)) {
        const rows = space.index.autoIds(after);
        for (const row of rows) {
          if (!this.isCurrentSpace(space)) throw new Error("登录状态已改变");
          const under = space.index.pathsOf(row.id).some(sealed => {
            try {
              const name = space.keys.open(sealed);
              for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1))
                if (prefixes.has(name.slice(0, i + 1))) return true;
            } catch { /* 无法解开的路径不匹配 */ }
            return false;
          });
          if (under && space.index.status(row.id)?.state === "auto") await this.removeEntry(space, row.id, current);
        }
        if (rows.length < 128) break;
        after = rows[rows.length - 1].pos;
        await yieldIO();
      }
    }
    this.changed();
    return spaces.size;
  }

  get privateAvailable() { return this.privateSpace !== null; }

  /** 设置页只统计可访问空间，不解密路径或展开保留规则。 */
  diskUsage() {
    const normal = this.space;
    if (!normal || !this.isCurrentSpace(normal)) throw new Error("本机存储尚未就绪");
    const counts = { pinned: 0, auto: 0, covers: 0, listings: 0 };
    for (const space of [normal, this.privateSpace]) {
      if (!space) continue;
      const stats = space.index.stats(), covers = space.index.coverBytes();
      counts.pinned += stats.pinnedBytes;
      counts.auto += stats.autoBytes;
      counts.covers += covers;
      counts.listings += space.index.extraBytes() - covers;
    }
    return { ...counts, privateUnlocked: Boolean(this.privateSpace) };
  }

  /** 按键分批清理，避开已开始读取、重新保留或刚写入的副本。 */
  async reclaim(kind: "covers" | "auto", before: number, includePrivate: boolean, current: () => boolean) {
    const spaces = [this.space, ...(includePrivate ? [this.privateSpace] : [])];
    for (const space of spaces) {
      if (!space) continue;
      let after = 0;
      for (;;) {
        if (!current() || !this.isCurrentSpace(space)) throw new Error("本机存储已变化，请刷新");
        const rows = space.index.cleanupBatch(kind, after, before);
        if (!rows.length) break;
        for (const { id, pos } of rows) {
          if (!(pos > after)) throw new Error("本机清理进度无效，请刷新");
          after = pos;
          if (kind === "covers") { space.index.deleteThumb(id); continue; }
          if (this.busy.has(id)) continue;
          await this.closeHandle(handleKey(space, id));
          if (!current() || !this.isCurrentSpace(space)) throw new Error("本机存储已变化，请刷新");
          const entry = space.index.entry(id);
          if (entry?.state !== "auto" || entry.used_at > before || this.busy.has(id)) continue;
          const file = this.dataFile(space, id);
          // 文件校验、删除和移除索引之间不能插入新的读取或保留操作。
          try { fs.unlinkSync(file); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          space.index.deleteEntry(id);
          await new Promise<void>(resolve => setImmediate(resolve));
          if (!current() || !this.isCurrentSpace(space)) throw new Error("本机存储已变化，请刷新");
        }
        this.changed();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
  }

  /** 清理：auto 只清「本机可用」，all 清除全部副本与规则。 */
  async clear(kind: "auto" | "all") {
    const space = await this.requireSpace();
    if (kind === "all") {
      this.rulesGeneration++;
      for (const key of [...this.queue, ...this.downloading]) this.cancelKey(key);
      for (const id of [...this.handles.keys()]) await this.closeHandle(id);
      if (!this.isCurrentSpace(space)) throw new Error("账号已切换");
      await this.wipePrivate();
      if (!this.isCurrentSpace(space)) throw new Error("账号已切换");
      const normal = path.join(space.dir, "n");
      directoryUnder(this.options.root, normal);
      space.index.wipe();
      await fs.promises.rm(normal, { recursive: true, force: true });
      this.ruleCaches = new WeakMap();
    } else {
      await this.reclaim("auto", this.now(), this.privateAvailable, () => this.isCurrentSpace(space));
    }
    this.changed(kind === "all" ? "rules" : "entries");
  }

  /** 助手不需要设备路径、其它空间的统计或文件规则。 */
  normalUsage() {
    const space = this.space;
    if (!space || !this.isCurrentSpace(space)) throw new Error("账号已切换");
    return { normal_bytes: space.index.totalBytes(), normal_limit_bytes: this.options.settings().capBytes,
      pinned_bytes: space.index.stats().pinnedBytes };
  }

  normalProgress() {
    const space = this.space;
    if (!space || !this.isCurrentSpace(space)) throw new Error("账号已切换");
    return { downloading: [...this.downloading].filter(id => id.startsWith("n:")).length,
      queued: [...this.queue].filter(id => id.startsWith("n:")).length, pending_bytes: space.index.stats().pendingBytes };
  }

  async usage(summary = false): Promise<EngineUsage | null> {
    const space = await this.openSpace();
    if (!space) return null;
    let freeBytes: number | null = null;
    try { const stat = await fs.promises.statfs(space.dir); freeBytes = Number(stat.bavail) * Number(stat.bsize); } catch { /* 不支持时不显示 */ }
    if (!this.isCurrentSpace(space)) return null;
    const speed = this.now() - this.received.since < 3000 ? this.received.speed : 0;
    const stats = space.index.stats();
    const extraBytes = space.index.extraBytes();
    const privateStats = this.privateSpace?.index.stats();
    const privateExtra = this.privateSpace?.index.extraBytes() ?? 0;
    const privateBytes = privateStats ? privateStats.pinnedBytes + privateStats.autoBytes + privateExtra : null;
    if (privateStats) for (const [name, value] of Object.entries(privateStats)) stats[name as keyof typeof stats] += value;
    const ruleCount = space.index.ruleCount() + (this.privateSpace?.index.ruleCount() ?? 0);
    const rules = summary ? [] : [...this.rulesOf(space).values(), ...(this.privateSpace ? this.rulesOf(this.privateSpace).values() : [])];
    return { bytes: stats.pinnedBytes + stats.autoBytes + extraBytes + privateExtra, ...stats, capBytes: this.options.settings().capBytes, freeBytes,
      downloading: this.downloading.size, queued: this.queue.size, speed, ruleCount, rules: rules.map(rule => ({ kind: rule.kind, path: rule.path })),
      privateBytes, extraBytes };
  }

  private readonly catalogs = new WeakMap<Space, Map<string, StorageEntry>>();
  private readonly readingCatalog = new WeakMap<Space, Promise<Map<string, StorageEntry>>>();

  private async catalog(space: Space) {
    const pending = this.readingCatalog.get(space);
    if (pending) return pending;
    const reading = this.updateCatalog(space).finally(() => this.readingCatalog.delete(space));
    this.readingCatalog.set(space, reading);
    return reading;
  }

  private async updateCatalog(space: Space) {
    const index = space.index, cached = this.catalogs.get(space);
    const full = !cached || !index.dirty || index.dirty.size > 4096;
    const result = full ? new Map<string, StorageEntry>() : cached;
    const dirty = full ? [] : [...index.dirty!];
    const next = index.dirty = new Set<string>();
    const valid = () => this.isCurrentSpace(space) && index.dirty === next;
    let after = "", offset = 0;
    try {
      while (valid()) {
        const rows = full ? index.storageRows(after, 128) : dirty.slice(offset, offset + 128).flatMap(id => {
          const changed = index.storageRows(id, 1, true);
          if (!changed[0]?.path) result.delete(id);
          return changed;
        });
        for (const row of rows) {
          if (!row.path) continue;
          try {
            const info = JSON.parse(space.keys.open(row.info)) as Info;
            result.set(row.id, { path: space.keys.open(row.path), etag: info.etag, size: row.size, bytes: row.bytes,
              state: row.state === "pinned" ? "pinned" : "available",
              progress: row.blocks ? row.present / row.blocks : 1, usedAt: row.used_at });
          } catch { result.delete(row.id); /* 无法解开的条目交给后台核对 */ }
        }
        offset += 128;
        if (full ? rows.length < 128 : offset >= dirty.length) break;
        if (full) after = rows[rows.length - 1].id;
        await yieldIO();
      }
      if (!valid()) return new Map<string, StorageEntry>();
      this.catalogs.set(space, result);
      return result;
    } catch (error) { index.dirty = undefined; throw error; }
  }

  /** 旧界面仍可取全集。新版界面的筛选、排序和分页都在存储线程完成。 */
  async entries(limit = 100_000, includePrivate = true) {
    const normal = await this.openSpace();
    if (!normal) return [];
    const spaces = [normal, ...(includePrivate && this.privateSpace ? [this.privateSpace] : [])];
    const result: StorageEntry[] = [];
    for (const space of spaces) {
      const rows = await this.catalog(space);
      if (!spaces.every(item => this.isCurrentSpace(item))) return [];
      for (const [id, row] of rows) {
        const error = this.errors.get(handleKey(space, id));
        result.push(error ? { ...row, error } : row);
      }
    }
    return result.sort((a, b) => b.usedAt - a.usedAt).slice(0, limit);
  }

  async page(options: StorageQuery) {
    return storagePage(await this.entries(100_000, options.includePrivate), options);
  }

  private async requireSpace() {
    const space = await this.openSpace();
    if (!space) throw new Error("还没有登录，暂时不能保存到本机");
    return space;
  }

  /** 「始终保留」合计（普通与已解锁的私密空间）加上这次需要的空间不能超过最多占用。 */
  private ensureRoom(needed: number) {
    const cap = this.options.settings().capBytes;
    const total = [this.space, this.privateSpace].reduce((sum, space) => {
      if (!space) return sum;
      const stats = space.index.stats();
      return sum + stats.pinnedBytes + stats.pendingBytes;
    }, needed);
    if (total > cap) throw new Error(`「始终保留」需要的空间超过了最多占用（${formatSize(cap)}），还差 ${formatSize(total - cap)}`);
  }

  /** 页内使用短事务，提交成功后才允许下载器看见新任务。规则被用户撤销时，旧同步不得恢复它。 */
  private async pinBatch(space: Space, files: PinFile[], rule: Rule | null, valid: () => boolean, unchanged = false) {
    const started = performance.now();
    let changed = 0;
    let committed = 0;
    try {
      while (committed < files.length) {
        let i = committed;
        if (!this.isCurrentSpace(space) || !valid()) throw new Error("本机存储已变化，请刷新");
        const jobs: string[] = [];
        const until = performance.now() + 6;
        const end = Math.min(i + 48, files.length);
        const before = changed;
        space.index.batch(() => {
          do {
            const file = files[i++], hash = space.keys.pathHash(file.key);
            if (!rule && !space.index.rule(hash)) {
              space.index.addRule(hash, "file", space.keys.seal(file.key), this.now());
              changed++;
            }
            if (file.size <= 0) continue;
            const id = space.keys.entryId(file.etag), owner = rule?.hash ?? hash;
            const row = space.index.pinStatus(hash);
            if (row?.id === id && row.state === "pinned" && row.rule === owner) {
              if (!unchanged) space.index.confirmPath(hash, this.now());
              if (row.present < row.blocks) jobs.push(id);
              continue;
            }
            const entry = space.index.status(id);
            if (!entry) {
              const info: Info = { etag: file.etag, type: "application/octet-stream", disposition: "inline", cache: "", pending: true };
              space.index.createEntry(id, file.size, Math.ceil(file.size / BLOCK_SIZE), space.keys.seal(JSON.stringify(info)), this.now());
            }
            space.index.setPath(hash, space.keys.seal(file.key), space.keys.seal(file.etag), id, this.now());
            space.index.setState(id, "pinned", owner);
            if (!entry || entry.present < entry.blocks) jobs.push(id);
            changed++;
          } while (i < end && performance.now() < until);
        });
        if (before !== changed) {
          if (!rule) this.ruleCaches.delete(space);
          this.changed(rule ? "entries" : "rules");
        }
        for (const id of jobs) this.enqueue(space, id);
        committed = i;
        if (i < files.length) await yieldIO();
      }
    } catch (error) {
      if (committed && !rule) throw new Error(`已处理 ${committed} 项，后续操作中断，请刷新本机状态后重试`);
      throw error;
    }
    this.options.metric?.("pin", Math.round(performance.now() - started), files.length, changed);
  }

  private async restoreQueue(space: Space) {
    let after = 0;
    while (this.isCurrentSpace(space)) {
      const rows = space.index.incomplete(after);
      for (const row of rows) this.enqueue(space, row.id);
      if (rows.length < 128) return;
      after = rows[rows.length - 1].pos;
      await yieldIO();
    }
  }

  // ---------- 下载器（§7.4）：多连接分段补齐「始终保留」的条目 ----------

  /** 下载队列、进行中、错误与重试都按「空间:条目」记（handleKey），普通与私密空间的条目共用同一组连接。 */
  private enqueue(space: Space, id: string) { this.enqueueKey(handleKey(space, id)); }
  private enqueueKey(key: string) {
    if (this.closed) return;
    if (this.queue.has(key) || this.downloading.has(key)) return;
    clearTimeout(this.retryTimers.get(key)); this.retryTimers.delete(key);
    this.queue.add(key);
    this.pump();
  }

  private cancelDownload(space: Space, id: string) { this.cancelKey(handleKey(space, id)); }
  private cancelKey(key: string) {
    this.queue.delete(key);
    if (!this.queue.size) this.queueHead = undefined;
    clearTimeout(this.retryTimers.get(key)); this.retryTimers.delete(key);
    this.errors.delete(key);
  }

  private pump() {
    while (this.downloading.size < Math.max(FILES_AT_ONCE, this.slotLimit) && this.queue.size) {
      this.queueHead ??= this.queue.values();
      const id = this.queueHead.next().value!;
      this.queue.delete(id);
      if (!this.queue.size) this.queueHead = undefined;
      this.downloading.add(id);
      void this.download(id).finally(() => { this.downloading.delete(id); this.changed(); this.pump(); });
    }
  }

  private async connections() {
    const wanted = Math.max(1, Math.min(16, Math.round(this.options.settings().connections ?? 4)));
    if (this.serverReadLimit === null) {
      try {
        const response = await this.options.upstream("/api/user/v1/upload-config");
        // cache_concurrency：后台读取最多可用的路数，其余留给播放、预览与封面；旧服务器没有时退回 read_concurrency。
        const value = response.ok ? await response.json() as { read_concurrency?: unknown; cache_concurrency?: unknown } : {};
        const limit = typeof value.cache_concurrency === "number" ? value.cache_concurrency : value.read_concurrency;
        this.serverReadLimit = typeof limit === "number" && limit > 0 ? limit : 16;
      } catch { return wanted; }
    }
    return Math.min(wanted, this.serverReadLimit);
  }

  private async acquireSlot() {
    this.slotLimit = await this.connections();
    if (this.slotsInUse < this.slotLimit && !this.slotWaiters.length) { this.slotsInUse++; return; }
    await new Promise<void>(resolve => this.slotWaiters.push(resolve));
  }

  private releaseSlot() {
    // 连接数调小时先不交出，等占用数降到新上限以下。
    if (this.slotsInUse <= this.slotLimit) { const next = this.slotWaiters.shift(); if (next) { next(); return; } }
    this.slotsInUse--;
    this.pump();
  }

  private async download(key: string) {
    const id = key.slice(2);
    const space = key.startsWith("p:") ? this.privateSpace : this.space;
    const entry = space?.index.entry(id);
    if (!space || !entry || entry.state !== "pinned" || entry.present >= entry.blocks) return;
    let filePath: string, info: Info;
    try {
      filePath = space.keys.open(space.index.pathsOf(id)[0]);
      info = JSON.parse(space.keys.open(entry.info)) as Info;
    } catch { return; }
    const found: Located = { space, path: filePath, hash: space.keys.pathHash(filePath), etag: info.etag, entry, info, offline: false };
    let cursor = 0;
    const next = () => {
      if (!this.isCurrentSpace(space)) return -1;
      const current = space.index.entry(id);
      if (!current || current.state !== "pinned") return -1;
      for (; cursor < entry.blocks; cursor++) if (!hasBit(current.bitmap, cursor) && !this.inflight.has(`${id}:${cursor}`)) return cursor++;
      return -1;
    };
    this.hold(id);
    try {
      await this.fromOriginal(found);
      const workers = await this.connections();
      // 每个文件最多 workers 路，每一段先从共用的连接里取得一路：多个文件同时下载时合计不超过连接数。
      await Promise.all(Array.from({ length: workers }, async () => {
        for (;;) {
          await this.acquireSlot();
          try {
            const index = next();
            if (index < 0) return;
            // 等这一段全部写完再取下一段：block 在第一块到达时就返回，这一段的请求还在传输，不等就会超过连接数。
            const rest: Promise<Buffer>[] = [this.block(found, index, null, { backgroundRun: DOWNLOAD_RUN })];
            for (let i = index + 1; i < index + DOWNLOAD_RUN && this.inflight.has(`${id}:${i}`); i++) rest.push(this.inflight.get(`${id}:${i}`)!);
            await Promise.all(rest);
          } finally { this.releaseSlot(); }
          this.changed("progress");
        }
      }));
      this.errors.delete(key);
    } catch (error) {
      // 断网、服务器出错：记下原因，30 秒后重试；版本变化由后台同步处理（新版本会重新排入）。
      this.errors.set(key, error instanceof VersionChanged ? "文件已在别处修改，等待重新同步" : "暂时无法连接服务器，稍后自动重试");
      if (!(error instanceof VersionChanged) && this.isCurrentSpace(space)) {
        const timer = setTimeout(() => { this.retryTimers.delete(key); this.enqueueKey(key); }, 30_000);
        timer.unref?.();
        this.retryTimers.set(key, timer);
      }
    } finally {
      this.drop(id);
    }
  }

  /** 从同步文件夹的原件补齐缺块，不联网。原件中途变化、取消保留或退出登录时停下，剩下的照常从服务器下载。 */
  private async fromOriginal(found: Located) {
    const { space, entry, etag } = found, { id } = entry;
    if (space.kind !== "n" || !this.options.original) return;
    const copy = await this.options.original({ key: found.path, etag, size: entry.size }).catch(() => null);
    if (!copy) return;
    const missing = (index: number) => {
      const current = this.isCurrentSpace(space) ? space.index.entry(id) : null;
      return current?.state === "pinned" ? !hasBit(current.bitmap, index) && !this.inflight.has(`${id}:${index}`) : null;
    };
    try {
      if (copy.size !== entry.size) return;
      for (let index = 0; index < entry.blocks; index++) {
        if (missing(index) === false) continue;
        const data = missing(index) ? await copy.read(index).catch(() => null) : null;
        if (!data) return;
        // 读原件期间可能已有别处在补这一块，同一位置不能同时写两次。
        const still = missing(index);
        if (still === null) return;
        if (!still) continue;
        const work = this.writeBlock(space, entry, etag, index, data).then(() => data);
        this.inflight.set(`${id}:${index}`, work);
        try { await work; } finally { this.inflight.delete(`${id}:${index}`); }
        // 还没有回源过：先按文件名给出类型，以后真的回源时再以服务器的为准。
        if (found.info.pending && !found.info.cache) {
          found.info = { ...found.info, type: contentType(found.path), cache: "private, no-cache",
            disposition: `inline; filename*=UTF-8''${encodeURIComponent(found.path.slice(found.path.lastIndexOf("/") + 1))}` };
          space.index.setInfo(id, space.keys.seal(JSON.stringify(found.info)));
        }
        this.changed("progress");
      }
    } finally { copy.release(); }
  }

  private count(bytes: number) {
    const now = this.now();
    if (now - this.received.since >= 1000) {
      this.received.speed = this.received.since ? this.received.bytes * 1000 / Math.max(1, now - this.received.since) : this.received.bytes;
      this.received = { bytes: 0, since: now, speed: this.received.speed };
    }
    this.received.bytes += bytes;
  }

  // ---------- 后台：核对已删除的版本、同步文件夹规则 ----------

  /** 启动后台任务：立即执行一次，之后每 30 分钟一次。 */
  startBackground() {
    if (this.background) return;
    const run = () => {
      void this.reconcile().catch(() => undefined);
      void this.syncRules().catch(() => undefined);
    };
    run();
    this.background = setInterval(run, 30 * 60_000);
    this.background.unref?.();
  }

  /** 用 /cache/check 确认版本仍被引用；已在别处删除的版本清除（§7.3.5）。返回清除的条目数。 */
  reconcile(): Promise<number> {
    this.checking ??= this.checkVersions().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async checkVersions() {
    const space = await this.openSpace();
    if (!space) return 0;
    let removed = await this.checkSpace(space);
    if (this.isCurrentSpace(space) && this.privateSpace && this.privateAccess) removed += await this.checkSpace(this.privateSpace);
    if (removed) this.changed();
    return removed;
  }

  private async checkSpace(space: Space) {
    const checkedAt = this.now();
    const started = performance.now(), access = this.privateAccess, secret = space.kind === "p";
    const active = () => this.isCurrentSpace(space) && (!secret || access === this.privateAccess);
    let after = "", scanned = 0, removed = 0;
    const pending = new Map<string, string>();
    const batchSize = space.manifest ? 4096 : 500;
    while (active()) {
      const rows = space.index.versions(after);
      for (const row of rows) {
        if (!active()) return removed;
        after = row.id;
        scanned++;
        try { pending.set((JSON.parse(space.keys.open(row.info)) as Info).etag, row.id); }
        catch { await this.removeEntry(space, row.id); }
      }
      const last = rows.length < 128;
      if (pending.size >= batchSize || (last && pending.size)) {
        do {
          const etags = [...pending.keys()].slice(0, batchSize);
          if (!active()) return removed;
          const legacy = secret && !space.manifest;
          const endpoint = secret ? (legacy ? "/api/user/v1/private/cache/keys" : "/api/user/v1/private/cache/check") : "/api/user/v1/cache/check";
          const response = await this.options.upstream(endpoint, {
            method: "POST", headers: { "content-type": "application/json", ...(secret ? { "x-private-access": access! } : {}) },
            body: JSON.stringify(legacy ? { device: this.options.device, etags } : { etags }),
          });
          if (!response.ok || !active()) {
            await response.body?.cancel();
            if (secret && active() && [401, 403, 423].includes(response.status)) await this.lockPrivate();
            return removed;
          }
          const result = await response.json() as { checked?: number; valid?: string[]; missing?: string[]; keys?: Record<string, unknown> };
          // 未通过批次完整性检查时一律保留副本。旧版只认服务器明确返回的 null。
          if (!legacy && (!Array.isArray(result.valid) || (secret && result.checked !== etags.length))) return removed;
          const valid = new Set(legacy ? [] : result.valid);
          if (secret && !legacy) {
            if (!Array.isArray(result.missing) || result.missing.length + result.valid!.length !== etags.length) return removed;
            const missing = new Set(result.missing);
            if (etags.some(tag => valid.has(tag) === missing.has(tag))) return removed;
          }
          for (const tag of etags) {
            if (!active()) return removed;
            const id = pending.get(tag)!;
            pending.delete(tag);
            if (legacy ? result.keys?.[tag] !== null : valid.has(tag)) continue;
            // 核对响应在路上时可能重新上传、保留或开始读取此版本，下一轮再确认。
            if (this.busy.has(id) || space.index.referencedSince(id, checkedAt)) continue;
            this.cancelDownload(space, id);
            await this.removeEntry(space, id);
            removed++;
          }
        } while (last && pending.size);
      }
      if (last) break;
      await yieldIO();
    }
    this.options.metric?.("reconcile", Math.round(performance.now() - started), scanned, removed);
    return removed;
  }

  async syncRules() {
    const space = await this.openSpace();
    if (!space) return 1;
    let failures = await this.syncSpace(space);
    if (this.privateSpace) failures += await this.syncSpace(this.privateSpace);
    return failures;
  }

  private syncSpace(space: Space): Promise<number> {
    const running = this.syncing.get(space);
    if (running) return running;
    const started = performance.now();
    const task = space.manifest ? this.syncPrivate(space, [...this.rulesOf(space).values()], true).then(() => 0) : this.syncGroups(space);
    const run = task.finally(() => {
      this.syncing.delete(space);
      if (!space.manifest && this.isCurrentSpace(space))
        this.options.metric?.("sync", Math.round(performance.now() - started), space.index.ruleCount(), 0);
    });
    this.syncing.set(space, run);
    return run;
  }

  /** 新服务器一次返回多条规则的扁平分页。只有本轮仍授权、全部页有效时才能降级旧条目。 */
  private async syncPrivate(space: Space, rules: Rule[], all = false) {
    const access = this.privateAccess, generation = this.rulesGeneration, manifest = space.manifest;
    if (!access || !manifest) return;
    const current = () => this.isCurrentSpace(space) && access === this.privateAccess && generation === this.rulesGeneration;
    const started = performance.now();
    const initial = space.index.mappingRevision;
    const verified = all && this.verifiedMappings.get(space) === initial;
    let calls = 0, wait = 0;
    try {
      const report = await manifest.sync(rules, {
        current,
        read: async batch => {
          const sent = performance.now();
          calls++;
          const response = await this.options.upstream("/api/user/v1/private/cache/sync", {
            method: "POST", headers: { "content-type": "application/json", "x-private-access": access },
            body: JSON.stringify({ rules: batch }),
          });
          if (!response.ok || !current()) {
            await response.body?.cancel();
            if (current() && [401, 403, 423].includes(response.status)) await this.lockPrivate();
            throw new Offline("私密同步中断，请解锁后重试");
          }
          const result = await response.json();
          wait += performance.now() - sent;
          return result;
        },
        apply: async (rule, files, reused) => {
          // 两端都没变时跳过路径散列与逐条查库。封面失败仍能重试。
          if (!reused || !verified || space.index.mappingRevision !== initial)
            await this.pinBatch(space, files, rule, current, reused);
          if (current()) void this.saveCovers(space, files).catch(() => undefined);
        },
        finish: async (rule, pages) => {
          const ids = new Set<string>();
          for (const page of pages) {
            if (!current()) return;
            for (const file of page.files) ids.add(space.keys.entryId(file.etag));
            await yieldIO();
          }
          if (ids.size || rule.kind === "folder") await this.retireVersions(space, new Map([[rule.hash, ids]]), current);
        },
      });
      if (!current()) {
        this.verifiedMappings.delete(space);
        return;
      }
      if (all && space.index.mappingRevision === initial) this.verifiedMappings.set(space, initial);
      if (verified && report.reused) await this.restoreQueue(space);
      this.options.metric?.("private-pages", Math.round(performance.now() - started), report.pages, report.pages - report.reused);
      this.options.metric?.("private-network", Math.round(wait), calls, report.received);
    } catch (error) {
      // 未提交整轮时不能复用旧页来跳过下一轮的旧版本处理。
      this.verifiedMappings.delete(space);
      if (current()) for (const rule of rules) manifest.forget(rule.hash);
      throw error;
    }
  }

  /** 同一父目录的文件规则共享一轮分页，完整列举后再清理旧版本。 */
  private async syncGroups(space: Space) {
    let failures = 0;
    const groups = new Map<string, Rule[]>();
    const generation = this.rulesGeneration;
    for (const rule of this.rulesOf(space).values()) {
      const key = rule.kind === "folder" ? rule.path : rule.path.slice(0, rule.path.lastIndexOf("/") + 1);
      const list = groups.get(key);
      if (list) list.push(rule); else groups.set(key, [rule]);
    }
    for (const rules of groups.values()) {
      if (!this.isCurrentSpace(space) || generation !== this.rulesGeneration) return failures + 1;
      for (const folder of rules.filter(rule => rule.kind === "folder")) await this.syncRule(space, folder).catch(() => { failures++; });
      const files = rules.filter(rule => rule.kind === "file");
      if (files.length && this.isCurrentSpace(space) && generation === this.rulesGeneration)
        await this.syncRule(space, files[0], files).catch(() => { failures++; });
      await yieldIO();
    }
    return failures;
  }

  private async syncRule(space: Space, rule: Rule, group: Rule[] = [rule]) {
    const generation = this.rulesGeneration;
    const active = () => this.isCurrentSpace(space) && generation === this.rulesGeneration;
    const folder = rule.kind === "folder";
    const wanted = new Map(group.map(r => [r.path, r]));
    const versions = new Map<string, Set<string>>();
    if (folder) versions.set(rule.hash, new Set());
    const folders = [folder ? rule.path : rule.path.slice(0, rule.path.lastIndexOf("/") + 1)];
    for (let i = 0; i < folders.length; i++) {
      for await (const page of this.list(space, folders[i])) {
        if (!active()) return;
        const files = page.objects.filter(file => !file.key.endsWith("/") && (folder || wanted.has(file.key)));
        for (const file of files) {
          const hash = folder ? rule.hash : wanted.get(file.key)!.hash;
          const ids = versions.get(hash) ?? new Set<string>();
          ids.add(space.keys.entryId(file.etag));
          versions.set(hash, ids);
          wanted.delete(file.key);
        }
        // 文件规则已有独立的路径哈希，复用批量写入，保留原文件夹规则归属。
        await this.pinBatch(space, files, folder ? rule : null, active);
        if (!active()) return;
        void this.saveCovers(space, files).catch(() => undefined);
        if (folder) folders.push(...page.common_prefixes);
        else if (!wanted.size) break;
      }
    }
    await this.retireVersions(space, versions, active);
  }

  private async retireVersions(space: Space, versions: Map<string, Set<string>>, active: () => boolean) {
    // 只有整轮成功且规则仍有效才降级。文件规则未找到时仍沿用已有副本。
    let until = performance.now() + 6;
    for (const [hash, ids] of versions) {
      let after = 0;
      while (active()) {
        const rows = space.index.ruleIds(hash, after);
        const obsolete = rows.filter(row => !ids.has(row.id));
        if (obsolete.length) {
          space.index.batch(() => { for (const row of obsolete) space.index.setState(row.id, "auto"); });
          for (const row of obsolete) this.cancelDownload(space, row.id);
          this.changed();
        }
        if (rows.length < 128) break;
        after = rows[rows.length - 1].pos;
        await yieldIO();
      }
      if (!active()) return;
      if (performance.now() >= until) { await yieldIO(); until = performance.now() + 6; }
    }
  }

  private async *list(space: Space, prefix: string) {
    let cursor: string | null = null;
    do {
      if (!this.isCurrentSpace(space)) throw new Offline("登录状态已改变");
      const query = `?prefix=${encodeURIComponent(prefix)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const response = space.kind === "p"
        ? await this.options.upstream(PRIVATE_LIST_PATH + query, { headers: this.privateAccess ? { "x-private-access": this.privateAccess } : {} })
        : await this.options.upstream(LIST_PATH + query);
      if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
      const page = await response.json() as { objects: (CoverFile & { size: number })[]; common_prefixes: string[]; next_cursor: string | null };
      if (!this.isCurrentSpace(space)) throw new Offline("登录状态已改变");
      yield page;
      cursor = page.next_cursor;
    } while (cursor);
  }

  // ---------- 封面与目录记录（M2c，§7.3.6） ----------

  indexIdentity() {
    const tier = this.keys.get();
    if (!tier?.bucket || this.closed || this.signingOut) return null;
    return { bucket: tier.bucket, namespace: tier.namespace, key: tier.keys.searchKey() };
  }

  /** 绝不使用会核对或补块的预览路径。缺失时交还队列等待下次扫描。 */
  async indexInput(namespace: string, file: { key: string; size: number; etag: string; kind?: string; grid?: string | null }, probe = false, original = false) {
    const tier = this.keys.get();
    if (!tier?.bucket || tier.namespace !== namespace || !file.key || file.key.startsWith(".tgdrive/")) return null;
    const space = await this.openSpace();
    if (!space || space.keys !== tier.keys) return null;
    // 图像特征可以用已保存的网格图；OCR 等需要原图细节的分析传 original。
    if (!original && file.kind === "image" && file.grid && /^\d+$/.test(file.grid)) {
      const hash = this.thumbHash(space, String(tier.bucket), file.etag, "grid", file.etag + ".grid." + file.grid);
      const data = space.index.thumb(hash);
      const image = data && space.keys.openData(data);
      if (image && image.length > 2) {
        const header = image.readUInt16BE(0);
        const offset = (header & 0x8000 ? 10 : 2) + (header & 0x7fff);
        if (offset < image.length) return probe ? true : image.subarray(offset);
      }
    }
    const mapped = space.index.path(space.keys.pathHash(file.key));
    if (!mapped || mapped.entry !== space.keys.entryId(file.etag)) return null;
    const entry = space.index.entry(mapped.entry);
    if (!entry || entry.size !== file.size || entry.present !== entry.blocks || space.keys.open(mapped.etag) !== file.etag) return null;
    if (probe) return true;
    if (entry.size > READ_LIMIT) throw new Error("文件超过本机分析上限");
    const copy = await this.localCopy(file.etag);
    if (!copy) return null;
    try {
      const out = Buffer.alloc(entry.size);
      let offset = 0;
      for (let i = 0; i < copy.blocks; i++) {
        if (!this.spaceOpen(space)) return null;
        const bytes = await copy.read(i);
        if (!bytes) return null;
        out.set(bytes, offset);
        offset += bytes.length;
      }
      return offset === entry.size && this.spaceOpen(space) ? out : null;
    } finally { copy.release(); }
  }

  /** 批量判断哪些文件已有可分析的本机内容（只查索引，不读块）。 */
  async indexProbe(namespace: string, files: { key: string; size: number; etag: string; kind?: string; grid?: string | null; original?: boolean }[]) {
    if (!Array.isArray(files) || files.length > 500) throw new Error("一次最多核对 500 个文件");
    const out: boolean[] = [];
    for (const file of files) out.push(await this.indexInput(namespace, file, true, file.original === true) === true);
    return out;
  }

  private thumbHash(space: Space, bucket: string, etag: string, variant: string, version: string) {
    return space.keys.pathHash(`thumb|${bucket}|${etag}|${variant}|${version}`);
  }

  /** 本机存储页没有修订号，额外保存一个很小的加密索引，不重复保存图片本身。 */
  private thumbRef(space: Space, bucket: string, etag: string) {
    return space.keys.pathHash(`thumb-ref|${bucket}|${etag}`);
  }

  private rememberThumb(space: Space, bucket: string, etag: string, version: string) {
    const revision = version.slice(etag.length + ".thumb.".length);
    // 自定义封面按文件而非内容区分，相同 ETag 的两个文件不能共用它。
    if (!bucket || !version.startsWith(`${etag}.thumb.`) || !/^(?:\d+|legacy)$/.test(revision)) return;
    const ref = this.thumbRef(space, bucket, etag);
    const previous = space.index.thumb(ref);
    const [last, at] = (previous ? space.keys.openData(previous)?.toString("utf8") ?? "" : "").split("|");
    if (last === revision && this.now() - Number(at) < this.freshMs) return;
    if (Number(last) > (Number(revision) || 0)) return;
    space.index.putThumb(ref, space.keys.seal(`${revision}|${this.now()}`), this.now());
  }

  private async handleThumbnail(space: Space | null, url: URL, forward: () => Promise<Response>): Promise<Response | null> {
    const etag = url.searchParams.get("etag"), version = url.searchParams.get("v");
    const bucket = url.searchParams.get("bucket_id") ?? "", variant = url.searchParams.get("variant") ?? "thumb";
    const localOnly = url.searchParams.get("local_cover") === "1";
    const miss = () => new Response(null, { status: 204, headers: { "cache-control": "no-store", "x-tessera-local": "hit" } });
    if (!space || !etag || !version || !this.spaceOpen(space)) return localOnly ? miss() : null;
    const owner = this.keys.get()?.bucket;
    if (bucket && owner !== undefined && bucket !== String(owner))
      return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
    const exact = versionedThumb(url);
    let hash = this.thumbHash(space, bucket, etag, variant, version);
    let stored: Buffer | null = null;
    let resolvedRevision = "";
    // 已给出修订号时只读精确匹配。没有修订号时，普通请求仍遵守原来的 60 秒核对周期。
    if (version === `${etag}.thumb` && variant === "thumb") {
      const ref = this.thumbRef(space, bucket, etag);
      const sealed = space.index.thumb(ref);
      const [revision, savedAt] = (sealed ? space.keys.openData(sealed)?.toString("utf8") ?? "" : "").split("|");
      if (revision && (localOnly || this.now() - Number(savedAt) < this.freshMs)) {
        const pointer = this.thumbHash(space, bucket, etag, variant, `${version}.${revision}`);
        stored = space.index.thumb(pointer);
        if (stored) {
          space.index.touchThumb(ref, this.now());
          hash = pointer;
          resolvedRevision = revision;
        }
      }
    }
    stored ??= space.index.thumb(hash);
    const plain = stored ? space.keys.openData(stored) : null;
    let saved: { type: string; data: Uint8Array<ArrayBuffer>; fresh: boolean } | null = null;
    if (plain && plain.length > 2) {
      const head = plain.readUInt16BE(0), revalidate = (head & 0x8000) !== 0, typeLength = head & 0x7fff;
      const offset = revalidate ? 10 : 2;
      const savedAt = revalidate ? plain.readDoubleBE(2) : 0;
      saved = { type: plain.subarray(offset, offset + typeLength).toString("utf8"), data: new Uint8Array(plain.subarray(offset + typeLength)) as Uint8Array<ArrayBuffer>,
        fresh: !revalidate || exact || this.now() - savedAt < this.freshMs };
    }
    const local = (item: { type: string; data: Uint8Array<ArrayBuffer> }, mark: string) => new Response(item.data, { status: 200, headers: {
      "content-type": item.type, "cache-control": space.kind === "p" || !exact ? "no-store" : "private, max-age=31536000, immutable",
      ...(resolvedRevision ? { etag: `"${etag}-thumb-${resolvedRevision}"` } : {}),
      "x-content-type-options": "nosniff", "x-tessera-local": mark } });
    if (saved && (localOnly || saved.fresh)) {
      space.index.touchThumb(hash, this.now());
      if (exact && variant === "thumb") this.rememberThumb(space, bucket, etag, version);
      return local(saved, "hit");
    }
    if (localOnly) return miss();
    let response: Response;
    try {
      response = await forward();
    } catch (error) {
      if (saved && this.spaceOpen(space)) return local(saved, "offline");
      throw error;
    }
    if (saved && response.status >= 500) {
      await response.body?.cancel();
      if (!this.spaceOpen(space)) throw new Error("登录状态已改变");
      return local(saved, "offline");
    }
    if (response.status !== 200 || !this.options.settings().autoSave) return response;
    const data = await readCover(response);
    if (!data) return response;
    if (!this.spaceOpen(space)) throw new Error("登录状态已改变");
    this.storeThumb(space, bucket, { etag, variant, version }, response, data);
    const headers = new Headers(response.headers);
    headers.set("x-tessera-local", "stored");
    return new Response(new Uint8Array(data), { status: 200, statusText: response.statusText, headers });
  }

  /** 刚设为「始终保留」的文件：按所在文件夹读一次列表取得封面信息，再保存封面。 */
  private async coversOf(space: Space, paths: string[]) {
    const byParent = new Map<string, Set<string>>();
    for (const item of paths) {
      const parent = item.slice(0, item.lastIndexOf("/") + 1);
      byParent.set(parent, (byParent.get(parent) ?? new Set()).add(item));
    }
    const found: CoverFile[] = [];
    for (const [parent, wanted] of byParent) {
      for await (const page of this.list(space, parent)) {
        for (const file of page.objects) if (wanted.delete(file.key)) found.push(file);
        if (!wanted.size) break;
      }
    }
    await this.saveCovers(space, found);
  }

  /**
   * 「始终保留」的文件把封面也存到本机（列表小图与网格图，音视频再加预览大图），浏览这些文件时封面不再等回源。
   * 地址与页面一致（etag＋规格＋版本＋存储桶，按服务端的规格退回顺序），已保存的跳过；同时最多 4 个请求。
   */
  private async saveCovers(space: Space, files: CoverFile[]) {
    if (!files.length) return;
    const bucket = await this.bucketForCovers();
    if (bucket === null) return;
    const jobs: { etag: string; variant: string; version: string }[] = [];
    for (const file of files) {
      if (!file.thumbnails?.includes("thumb") && !file.has_thumbnail) continue;
      const wanted = /^(video|audio)\//.test(file.content_type ?? "") ? ["thumb", "grid", "poster"] : ["thumb", "grid"];
      const variants = new Set<string>();
      for (const variant of wanted) {
        const resolved = COVER_FALLBACK[variant].find(item => item === "thumb" || file.thumbnails?.includes(item)) ?? "thumb";
        if (variants.has(resolved)) continue;
        variants.add(resolved);
        const revision = file.thumbnail_versions?.[resolved];
        jobs.push({ etag: file.etag, variant: resolved, version: `${file.etag}.${resolved}${revision ? `.${revision}` : ""}` });
      }
    }
    let next = 0;
    let until = performance.now() + 6;
    const worker = async () => {
      while (next < jobs.length && this.spaceOpen(space)) {
        await this.saveCover(space, bucket, jobs[next++]).catch(() => undefined);
        if (performance.now() >= until) { await yieldIO(); until = performance.now() + 6; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker));
  }

  private async saveCover(space: Space, bucket: string, job: { etag: string; variant: string; version: string }) {
    const hash = this.thumbHash(space, bucket, job.etag, job.variant, job.version);
    if (space.index.hasThumb(hash)) return;
    const jobs = this.coverJobs.get(space) ?? new Map<string, Promise<void>>();
    this.coverJobs.set(space, jobs);
    const pending = jobs.get(hash);
    if (pending) return pending;
    const request = this.fetchCover(space, bucket, hash, job).finally(() => jobs.delete(hash));
    jobs.set(hash, request);
    return request;
  }

  private async fetchCover(space: Space, bucket: string, hash: string, job: { etag: string; variant: string; version: string }) {
    if (this.coverSlots > 0) this.coverSlots--;
    else await new Promise<void>(resolve => this.coverWaiters.push(resolve));
    try {
      if (!this.spaceOpen(space) || space.index.hasThumb(hash)) return;
      await this.loadCover(space, bucket, job);
    } finally {
      const resume = this.coverWaiters.shift();
      if (resume) resume(); else this.coverSlots++;
    }
  }

  private async loadCover(space: Space, bucket: string, job: { etag: string; variant: string; version: string }) {
    const query = new URLSearchParams({ etag: job.etag, variant: job.variant, v: job.version });
    if (bucket) query.set("bucket_id", bucket);
    const secret = space.kind === "p";
    const response = await this.options.upstream(`${secret ? PRIVATE_THUMB_PATH : THUMB_PATH}?${query}`,
      { headers: secret && this.privateAccess ? { "x-private-access": this.privateAccess } : {} });
    const data = response.status === 200 ? await readCover(response) : null;
    if (!data) { await response.body?.cancel(); return; }
    if (this.spaceOpen(space)) this.storeThumb(space, bucket, job, response, data);
  }

  /** 存储桶编号：优先用页面请求里看到的；还没有时问一次服务器（没有存储桶时为空串，与页面不带 bucket_id 的地址一致）。 */
  private async bucketForCovers(): Promise<string | null> {
    if (this.coverBucket !== null) return this.coverBucket;
    try {
      const response = await this.options.upstream("/api/auth/v1/me");
      if (!response.ok) { await response.body?.cancel(); return null; }
      const me = await response.json() as { bucket_id?: number | null };
      this.coverBucket = me.bucket_id === null || me.bucket_id === undefined ? "" : String(me.bucket_id);
      return this.coverBucket;
    } catch { return null; }
  }

  private storeThumb(space: Space, bucket: string, job: { etag: string; variant: string; version: string }, response: Response, data: Buffer) {
    const { etag, variant, version } = job;
    const prefix = `${etag}.${variant}`;
    const validator = response.headers.get("etag")?.replace(/^W\//, "").replace(/^"|"$/g, "");
    const revision = validator?.startsWith(`${etag}-${variant}-`) ? validator.slice(prefix.length + 1) : "";
    const actual = bucket && /^(?:\d+|legacy)$/.test(revision) ? `${prefix}.${revision}` : version;
    const hash = this.thumbHash(space, bucket, etag, variant, actual);
    const versioned = Boolean(bucket) && actual.startsWith(prefix + ".") && actual.length > prefix.length + 1;
    const revalidate = !versioned && !/\bimmutable\b/.test(response.headers.get("cache-control") ?? "");
    const type = Buffer.from(response.headers.get("content-type") ?? "image/jpeg", "utf8");
    const header = Buffer.alloc(revalidate ? 10 : 2);
    header.writeUInt16BE(type.length | (revalidate ? 0x8000 : 0), 0);
    if (revalidate) header.writeDoubleBE(this.now(), 2);
    space.index.putThumb(hash, space.keys.sealData(Buffer.concat([header, type, data])), this.now());
    if (variant === "thumb" && versioned) this.rememberThumb(space, bucket, etag, actual);
    void this.scheduleEvict();
  }

  private listingKey(space: Space, prefix: string, kind = "", publicOnly = "0", stream = false) {
    return space.keys.pathHash(`${stream ? "directory" : "list"}|${prefix}|${kind}|${publicOnly === "1" || publicOnly === "true" ? "1" : "0"}`);
  }

  /** 浏览目录和其他按需查询分别保存，避免短查询覆盖完整目录。 */
  private async handleListing(space: Space | null, url: URL, forward: () => Promise<Response>, signal: AbortSignal): Promise<Response | null> {
    if (!space || url.searchParams.get("cursor")) return null;
    const stream = url.searchParams.get("stream") === "1";
    const hash = this.listingKey(space, url.searchParams.get("prefix") ?? "", url.searchParams.get("kind") ?? "", url.searchParams.get("public") ?? "0", stream);
    const active = () => !signal.aborted && this.isCurrentSpace(space);
    let response: Response;
    try {
      response = await forward();
    } catch (error) {
      if (!active()) throw error;
      const stored = space.index.listing(hash);
      const plain = stored ? space.keys.openData(stored) : null;
      if (!plain) throw error;
      if (stream) return new Response(new Uint8Array(plain), { headers: {
        "content-type": DIRECTORY_TYPE, "cache-control": "no-store", "x-tessera-local": "offline",
      } });
      return new Response(new Uint8Array(plain), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", "x-tessera-local": "offline" } });
    }
    if (stream) return directoryStream(response, {
      active,
      save: data => {
        try {
          if (data) space.index.putListing(hash, space.keys.sealData(data), this.now());
          else space.index.removeListing(hash);
        } catch (error) { console.warn("保存目录记录失败", error); }
      },
    });
    if (response.status !== 200 || !(response.headers.get("content-type") ?? "").includes("json")) return response;
    const text = Buffer.from(await response.arrayBuffer());
    if (this.spaceOpen(space)) space.index.putListing(hash, space.keys.sealData(text), this.now());
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(text, { status: 200, statusText: response.statusText, headers });
  }

  /** 桌面界面打开文件夹时先显示的目录记录（私密目录只在解锁时可读）。 */
  async listing(prefix: string, privateSpace = false): Promise<unknown | null> {
    const space = privateSpace ? this.privateSpace : await this.openSpace();
    if (!space) return null;
    const stored = space.index.listing(this.listingKey(space, prefix, "", "0", true))
      ?? space.index.listing(this.listingKey(space, prefix));
    const plain = stored ? space.keys.openData(stored) : null;
    if (!plain) return null;
    try { return JSON.parse(plain.toString("utf8")); } catch { return null; }
  }

  private spaceOpen(space: Space) { return this.isCurrentSpace(space); }

  // ---------- 预读（M2c，§7.3.6） ----------

  /** 播放时，在读取位置之后预读 READ_AHEAD 块；同一文件同时只有一次预读。 */
  private readAhead(found: Located, index: number) {
    const key = handleKey(found.space, found.entry.id);
    if (this.readingAhead.has(key) || found.offline) return;
    const current = found.space.index.entry(found.entry.id);
    if (!current) return;
    let from = -1;
    for (let i = index + 1; i < Math.min(current.blocks, index + 1 + READ_AHEAD); i++) {
      if (!hasBit(current.bitmap, i) && !this.inflight.has(`${current.id}:${i}`)) { from = i; break; }
    }
    if (from < 0) return;
    this.readingAhead.add(key);
    this.hold(current.id);
    void (async () => {
      try {
        const end = Math.min(current.blocks, index + 1 + READ_AHEAD);
        for (let i = from; i < end && this.spaceOpen(found.space); i += DOWNLOAD_RUN) {
          // 每段不超出预读窗口；已有或正在取的块由 block 直接返回。
          const run = Math.min(DOWNLOAD_RUN, end - i);
          await this.block(found, i, null, { backgroundRun: run });
          for (let j = i + 1; j < i + run; j++) await this.inflight.get(`${current.id}:${j}`)?.catch(() => undefined);
        }
      } catch { /* 预读失败不影响播放 */ }
      finally { this.readingAhead.delete(key); this.drop(current.id); }
    })();
  }

  /** 快速查看时预读相邻文件的开头（默认 2 MiB）。只用于普通文件；关闭自动保存或文件过大时跳过。 */
  async prefetch(items: { path: string; etag: string; size: number }[], bytes = 2 * BLOCK_SIZE) {
    const space = await this.openSpace();
    const settings = this.options.settings();
    if (!space || !settings.autoSave) return;
    for (const item of items.slice(0, 8)) {
      if (item.size <= 0 || item.size > settings.capBytes / 2 || item.path.endsWith("/") || item.path.startsWith(".tgdrive/")) continue;
      const id = space.keys.entryId(item.etag);
      if (!space.index.entry(id)) {
        const info: Info = { etag: item.etag, type: "application/octet-stream", disposition: "inline", cache: "", pending: true };
        space.index.createEntry(id, item.size, Math.ceil(item.size / BLOCK_SIZE), space.keys.seal(JSON.stringify(info)), this.now());
      }
      space.index.setPath(space.keys.pathHash(item.path), space.keys.seal(item.path), space.keys.seal(item.etag), id, this.now());
      const entry = space.index.entry(id)!;
      let info: Info;
      try { info = JSON.parse(space.keys.open(entry.info)) as Info; } catch { continue; }
      const found: Located = { space, path: item.path, hash: space.keys.pathHash(item.path), etag: item.etag, entry, info, offline: false };
      const blocks = Math.min(entry.blocks, Math.ceil(bytes / BLOCK_SIZE));
      this.hold(id);
      try {
        for (let i = 0; i < blocks; i++) if (!hasBit((space.index.entry(id) ?? entry).bitmap, i)) await this.block(found, i, null, { backgroundRun: blocks - i });
      } catch { /* 预读失败不影响 */ }
      finally { this.drop(id); }
    }
    void this.scheduleEvict();
    this.changed();
  }

  // ---------- 下载到文件夹与用本机应用打开（M3，§7.4） ----------

  /**
   * 某个版本在本机的完整副本：有时返回逐块读取的接口（解密后的明文），没有或不完整时返回 null。
   * 下载到文件夹、用本机应用打开时直接从这里写出，不走网络。调用方读完后调用 release。
   */
  async localCopy(etag: string): Promise<{ size: number; blocks: number; read(index: number): Promise<Buffer | null>; release(): void } | null> {
    const space = await this.openSpace();
    if (!space) return null;
    const entry = space.index.entry(space.keys.entryId(etag));
    if (!entry || entry.present < entry.blocks) return null;
    this.hold(entry.id);
    space.index.touch(entry.id, this.now());
    let released = false;
    return {
      size: entry.size, blocks: entry.blocks,
      read: index => this.spaceOpen(space) ? this.readBlock(space, entry, etag, index) : Promise.resolve(null),
      release: () => { if (!released) { released = true; this.drop(entry.id); } },
    };
  }

  /**
   * 刚上传的文件保存为本机副本（§4.2）：按块从本机文件加密写入，状态为「本机可用」，上传后立即打开不用再下载。
   * 关闭自动保存、文件超过上限的一半、私密文件但私密空间没有解锁或没有开启私密副本时跳过。
   */
  async importFile(remotePath: string, etag: string, size: number, contentType: string, localFile: string) {
    const settings = this.options.settings();
    if (!settings.autoSave || size <= 0 || size > settings.capBytes / 2 || remotePath.endsWith("/")) return false;
    const isPrivate = remotePath.startsWith(PRIVATE_PREFIX);
    if (!isPrivate && remotePath.startsWith(".tgdrive/")) return false;
    const space = isPrivate ? (settings.privateCopies ? this.privateSpace : null) : await this.openSpace();
    if (!space) return false;
    const id = space.keys.entryId(etag);
    const name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
    const info: Info = { etag, type: contentType || "application/octet-stream", disposition: `inline; filename*=UTF-8''${encodeURIComponent(name)}`, cache: "private, no-cache" };
    space.index.createEntry(id, size, Math.ceil(size / BLOCK_SIZE), space.keys.seal(JSON.stringify(info)), this.now());
    space.index.setPath(space.keys.pathHash(remotePath), space.keys.seal(remotePath), space.keys.seal(etag), id, this.now());
    const entry = space.index.entry(id)!;
    this.hold(id);
    try {
      const file = await fs.promises.open(localFile, "r");
      try {
        for (let index = 0; index < entry.blocks && this.spaceOpen(space); index++) {
          if (hasBit((space.index.entry(id) ?? entry).bitmap, index)) continue;
          const length = blockLength(size, index);
          const data = Buffer.alloc(length);
          const { bytesRead } = await file.read(data, 0, length, index * BLOCK_SIZE);
          if (bytesRead !== length) return false;
          await this.writeBlock(space, entry, etag, index, data);
        }
      } finally { await file.close(); }
    } catch { return false; }
    finally { this.drop(id); }
    void this.scheduleEvict();
    this.changed();
    return true;
  }

  // ---------- 私密副本（M2c，§7.3.7） ----------

  /** 用页面带来的私密访问凭据取得私密层密钥并打开私密空间；密钥只在内存中。 */
  private async openPrivate(access: string): Promise<Space | null> {
    if (this.signingOut) return null;
    this.privateAccess = access;
    if (this.privateSpace) return this.privateSpace;
    if (this.privateOpening) return this.privateOpening;
    this.privateOpening = (async () => {
      const normal = await this.openSpace();
      if (!normal) return null;
      try {
        const response = await this.options.upstream("/api/user/v1/private/cache/session", { method: "POST",
          headers: { "content-type": "application/json", "x-private-access": access }, body: JSON.stringify({ device: this.options.device }) });
        if (!response.ok) { await response.body?.cancel(); return null; }
        const value = await response.json() as { namespace?: unknown; key?: unknown; sync_version?: number };
        if (value.namespace !== normal.namespace || typeof value.key !== "string" || this.privateAccess !== access || this.closed) return null;
        const keys = new TierKeys(Buffer.from(value.key, "base64url"));
        const dir = path.join(normal.dir, "p");
        directoryUnder(this.options.root, dir, true);
        checkIndex(dir);
        if (this.privateAccess !== access || this.space !== normal || this.closed) return null;
        const index = new StoreIndex(path.join(dir, "index.sqlite"));
        const fingerprint = index.meta("fingerprint");
        if (fingerprint !== keys.fingerprint) {
          if (fingerprint !== null) { index.wipe(); await fs.promises.rm(path.join(dir, "n"), { recursive: true, force: true }); }
          index.setMeta("fingerprint", keys.fingerprint);
        }
        if (this.privateAccess !== access || this.space !== normal || this.closed) { index.close(); return null; }
        const space: Space = { kind: "p", namespace: normal.namespace, keys, index, dir,
          manifest: value.sync_version === 1 ? new PrivateManifest() : undefined };
        this.privateSpace = space;
        this.changed("scope");
        // 解锁后继续补齐私密的「始终保留」，并按文件夹规则同步（关闭了私密副本时不下载）。
        if (this.options.settings().privateCopies) {
          void this.restoreQueue(space).catch(() => undefined);
          void this.syncSpace(space).catch(() => undefined);
        }
        return space;
      } catch {
        return null;
      }
    })().finally(() => { this.privateOpening = null; });
    return this.privateOpening;
  }

  /** 私密空间锁定、退出登录、锁屏或睡眠：丢弃私密层密钥，私密副本随即无法读取。 */
  async lockPrivate() {
    const space = this.privateSpace;
    this.privateSpace = null;
    if (space) { this.catalogs.delete(space); this.ruleCaches.delete(space); }
    this.privateAccess = null;
    // 排队的私密下载取消；进行中的在下一段前停下（isCurrentSpace），重新解锁后从已保存的块继续。
    for (const key of [...this.queue, ...this.retryTimers.keys()]) if (key.startsWith("p:")) this.cancelKey(key);
    if (!space) return;
    for (const id of [...this.handles.keys()]) if (id.startsWith("p:")) await this.closeHandle(id);
    space.index.close();
    this.changed("scope");
  }

  /** 仅清理当前已确认账号的私密副本，禁止遍历同一设备上的其他命名空间。 */
  async wipePrivate() {
    const space = this.space;
    if (!space || !this.isCurrentSpace(space)) throw new Error("请登录后再清理私密副本");
    await this.lockPrivate();
    if (!this.isCurrentSpace(space)) throw new Error("账号已切换");
    const dir = path.join(space.dir, "p");
    directoryUnder(this.options.root, dir);
    await fs.promises.rm(dir, { recursive: true, force: true });
    this.changed();
  }

  private contentRequest(space: Space, filePath: string): { url: string; headers: Record<string, string> } {
    if (space.kind === "p") return { url: `${PRIVATE_CONTENT_PATH}?path=${encodeURIComponent(filePath)}`, headers: this.privateAccess ? { "x-private-access": this.privateAccess } : {} };
    return { url: contentUrl(filePath), headers: {} };
  }

  // ---------- 存储空间（按命名空间） ----------

  private opening: Promise<Space | null> | null = null;
  private isCurrentSpace(space: Space) {
    return !this.closed && !this.signingOut && (space.kind === "p" ? this.privateSpace === space && this.space?.namespace === space.namespace
      : this.space === space && this.keys.get()?.keys === space.keys);
  }
  /** 打开当前密钥对应的存储空间；并发调用共用同一次打开。 */
  private openSpace(): Promise<Space | null> {
    if (this.closed || this.signingOut) return Promise.resolve(null);
    const tier = this.keys.get();
    if (tier && this.space?.namespace === tier.namespace && this.space.keys === tier.keys) return Promise.resolve(this.space);
    if (this.opening) return this.opening;
    this.opening = this.doOpenSpace();
    void this.opening.finally(() => { this.opening = null; }).catch(() => undefined);
    return this.opening;
  }

  private async doOpenSpace(): Promise<Space | null> {
    const tier = this.keys.get() ?? await this.keys.refresh(this.options.upstream);
    if (!tier) return null;
    if (this.space?.namespace === tier.namespace && this.space.keys === tier.keys) return this.space;
    if (this.privateSpace) await this.lockPrivate();
    await this.closeSpace();
    const dir = path.join(this.options.root, tier.namespace);
    await fs.promises.mkdir(this.options.root, { recursive: true });
    directoryUnder(this.options.root, dir, true);
    checkIndex(dir);
    if (this.keys.get() !== tier || this.closed) return null;
    const index = new StoreIndex(path.join(dir, "index.sqlite"));
    const fingerprint = index.meta("fingerprint");
    if (fingerprint !== tier.keys.fingerprint) {
      // 层级密钥变了（改密码、重置纪元）：旧副本已无法解开，全部清除。
      if (fingerprint !== null) { index.wipe(); await fs.promises.rm(path.join(dir, "n"), { recursive: true, force: true }); }
      index.setMeta("fingerprint", tier.keys.fingerprint);
    }
    if (this.keys.get() !== tier || this.closed) { index.close(); return null; }
    this.space = { kind: "n", namespace: tier.namespace, keys: tier.keys, index, dir };
    this.ruleCaches = new WeakMap();
    // 上次没补齐的「始终保留」继续下载。
    void this.restoreQueue(this.space).catch(() => undefined);
    return this.space;
  }

  private async closeSpace() {
    for (const key of [...this.queue].filter(item => item.startsWith("n:"))) this.cancelKey(key);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const id of [...this.handles.keys()]) if (id.startsWith("n:")) await this.closeHandle(id);
    if (this.space) {
      this.catalogs.delete(this.space);
      this.ruleCaches.delete(this.space);
      this.space.index.close();
    }
    this.space = null;
    this.coverBucket = null;
  }

}

/** 反向代理可能没有返回 Content-Length。只对已知的封面接口做有上限的读取。 */
async function readCover(response: Response): Promise<Buffer | null> {
  if (!response.body || Number(response.headers.get("content-length")) > THUMB_LIMIT) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > THUMB_LIMIT) throw new Error("封面超过本机保存上限");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** 把回源响应按块边界切开写入：响应起点不在块边界时，跳过开头不完整的部分；最后一块按文件末尾截断。 */
class BlockWriter {
  private index: number;
  private skip: number;
  private pieces: Buffer[] = [];
  private filled = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(start: number, private readonly size: number, private readonly write: (index: number, data: Buffer) => Promise<void>) {
    this.index = Math.ceil(start / BLOCK_SIZE);
    this.skip = this.index * BLOCK_SIZE - start;
  }

  push(chunk: Uint8Array, owned = false) {
    let offset = 0;
    if (this.skip > 0) { const n = Math.min(this.skip, chunk.length); this.skip -= n; offset = n; }
    while (offset < chunk.length && this.index * BLOCK_SIZE < this.size) {
      const length = blockLength(this.size, this.index);
      const slice = chunk.subarray(offset, offset + length - this.filled);
      const piece = owned ? Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength) : Buffer.from(slice);
      this.pieces.push(piece); this.filled += piece.length; offset += piece.length;
      if (this.filled === length) {
        const data = this.pieces.length === 1 ? this.pieces[0] : Buffer.concat(this.pieces), index = this.index;
        this.pieces = []; this.filled = 0; this.index++;
        this.chain = this.chain.then(() => this.write(index, data)).catch(() => undefined);
      }
    }
  }

  finish() { return this.chain; }
}

type Range = { start: number; end: number | null; suffix?: undefined } | { suffix: number; start: 0; end: null };

/** 只支持单个区间（媒体元素与下载器都只发单区间）；多区间交给服务器处理。 */
function parseRange(value: string | null): Range | null | "unsupported" {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return "unsupported";
  if (!match[1]) return { suffix: Number(match[2]), start: 0, end: null };
  const start = Number(match[1]), end = match[2] ? Number(match[2]) : null;
  if (end !== null && end < start) return "unsupported";
  return { start, end };
}

const blockLength = (size: number, index: number) => Math.min(BLOCK_SIZE, size - index * BLOCK_SIZE);
const countMissing = (entry: EntryRow, first: number, last: number) => { let n = 0; for (let i = first; i <= last; i++) if (!hasBit(entry.bitmap, i)) n++; return n; };
const unquote = (value: string | null) => value ? value.replace(/^W\//, "").replace(/^"|"$/g, "") : null;
const handleKey = (space: Space, id: string) => `${space.kind}:${id}`;
const formatSize = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
const contentUrl = (filePath: string) => `${CONTENT_PATH}?path=${encodeURIComponent(filePath)}`;
