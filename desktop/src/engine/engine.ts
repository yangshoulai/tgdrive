// 本机文件引擎（docs/desktop-client-design.md §7.3）：网关把读取文件的请求交给它，由它决定从本机读、补块还是回源。
// M2a：普通文件的 /content 读取（命中、部分命中补块、边读边存、版本核对、断网读取、空间上限）。
// 私密文件、封面、目录记录在 M2c 接入；在那之前这些请求原样回源。
//
// 不依赖 Electron：密钥保管（Vault）与回源（Upstream）由外壳注入，便于在 Node 中测试（desktop/test/engine.test.mjs）。
import fs from "node:fs";
import path from "node:path";
import { BLOCK_SIZE, SLOT_SIZE, openBlock, sealBlock, type TierKeys } from "./crypto.js";
import { StoreIndex, hasBit, type EntryRow } from "./index-db.js";
import { KeyRing, type Upstream, type Vault } from "./keys.js";

export type EngineSettings = { autoSave: boolean; capBytes: number };
export type EngineOptions = {
  /** 存储位置（应用设置「存储位置」）。 */
  root: string;
  /** 本机设备编号（22–64 位 base64url），保存在应用档案里。 */
  device: string;
  vault: Vault;
  upstream: Upstream;
  settings: () => EngineSettings;
  now?: () => number;
  /** 路径到版本的映射在这段时间内确认过，就不再向服务器核对（毫秒）。 */
  freshMs?: number;
};

type Info = { etag: string; type: string; disposition: string; cache: string };
type Space = { namespace: string; keys: TierKeys; index: StoreIndex; dir: string };
type Located = { space: Space; path: string; hash: string; etag: string; entry: EntryRow; info: Info; offline: boolean };

const CONTENT_PATH = "/api/user/v1/content";
/** 一次补块最多连续请求的块数：既减少往返，又让第一块尽快到达。 */
const RUN_BLOCKS = 4;
const HANDLE_LIMIT = 32;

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
  async refreshKeys() { await this.keys.refresh(this.options.upstream); }

  /** 退出登录：删除保存的密钥，副本保留但无法读取。 */
  async logout() {
    await this.keys.forget();
    await this.closeSpace();
  }

  async close() { await this.closeSpace(); }

  /**
   * 网关调用：能处理的请求返回响应；forward 是原样回源（带 Cookie 等），未命中时用它并顺带保存。
   * 返回 null 表示与引擎无关，由网关自行转发。
   */
  async handle(request: Request, url: URL, forward: () => Promise<Response>): Promise<Response | null> {
    if (request.method !== "GET" || url.pathname !== CONTENT_PATH) return null;
    const filePath = url.searchParams.get("path");
    if (!filePath || filePath.endsWith("/") || filePath.startsWith(".tgdrive/")) return null;
    const range = parseRange(request.headers.get("range"));
    if (range === "unsupported") return null;
    const space = await this.openSpace();
    if (!space) return null;
    const located = await this.locate(space, filePath, request.signal);
    if (located) {
      try {
        return await this.serveLocal(located, range, url.searchParams.get("download") === "1", request.signal);
      } catch (error) {
        if (error instanceof VersionChanged) space.index.forgetPath(located.hash);
        else if (!(error instanceof Offline)) throw error;
      }
    }
    return this.passThrough(space, filePath, await forward());
  }

  // ---------- 定位与版本核对 ----------

  private async locate(space: Space, filePath: string, signal: AbortSignal | null): Promise<Located | null> {
    const hash = space.keys.pathHash(filePath);
    const mapping = space.index.path(hash);
    if (!mapping) return null;
    const entry = space.index.entry(mapping.entry);
    if (!entry) { space.index.forgetPath(hash); return null; }
    let etag: string, info: Info;
    try { etag = space.keys.open(mapping.etag); info = JSON.parse(space.keys.open(entry.info)) as Info; } catch { space.index.forgetPath(hash); return null; }
    let offline = false;
    if (this.now() - mapping.confirmed_at >= this.freshMs) {
      const verdict = await this.validate(filePath, hash, etag, signal);
      if (verdict === "changed") { space.index.forgetPath(hash); return null; }
      if (verdict === "same") space.index.confirmPath(hash, this.now());
      offline = verdict === "offline";
    }
    return { space, path: filePath, hash, etag, entry, info, offline };
  }

  /** 带 If-None-Match 请求第一个字节：304 表示仍是同一版本，服务器只查元数据，不读取文件内容。 */
  private validate(filePath: string, hash: string, etag: string, signal: AbortSignal | null) {
    let pending = this.validating.get(hash);
    if (!pending) {
      pending = (async (): Promise<"same" | "changed" | "offline"> => {
        try {
          const response = await this.options.upstream(contentUrl(filePath), { headers: { "if-none-match": `"${etag}"`, range: "bytes=0-0" }, signal: signal ?? undefined });
          await response.body?.cancel();
          if (response.status === 304) return "same";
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

  private async serveLocal(found: Located, range: Range | null, download: boolean, signal: AbortSignal | null): Promise<Response> {
    const { entry, info } = found;
    const size = entry.size;
    const start = range ? (range.suffix ? Math.max(0, size - range.suffix) : range.start) : 0;
    const end = range ? Math.min(range.suffix ? size - 1 : range.end ?? size - 1, size - 1) : size - 1;
    if (size === 0 || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    const first = Math.floor(start / BLOCK_SIZE), last = Math.floor(end / BLOCK_SIZE);
    // 断网时只能返回本机已有的块；缺块直接回落到网关（它会返回「无法连接服务器」）。
    if (found.offline) for (let i = first; i <= last; i++) if (!hasBit(entry.bitmap, i)) throw new Offline();
    // 第一块先取到再提交响应头：版本变化或断网时还能改走回源。
    const head = await this.block(found, first, signal);
    const missing = countMissing(entry, first, last);
    found.space.index.touch(entry.id, this.now());
    let index = first;
    const engine = this;
    this.hold(entry.id);
    let released = false;
    const release = () => { if (!released) { released = true; engine.drop(entry.id); } };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (index > last) { controller.close(); release(); return; }
          const data = index === first ? head : await engine.block(found, index, signal);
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
  private async block(found: Located, index: number, signal: AbortSignal | null): Promise<Buffer> {
    const { space, entry } = found;
    const current = space.index.entry(entry.id) ?? entry;
    if (hasBit(current.bitmap, index)) {
      const data = await this.readBlock(space, current, found.etag, index);
      if (data) return data;
      space.index.clearBlock(entry.id, index, blockLength(entry.size, index));
    }
    const key = `${entry.id}:${index}`;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    if (found.offline) throw new Offline();
    return this.fetchRun(found, index, signal);
  }

  /** 从 first 开始，回源一段连续的缺块（最多 RUN_BLOCKS 块），每块写入后即可供读取。 */
  private fetchRun(found: Located, first: number, signal: AbortSignal | null): Promise<Buffer> {
    const { space, entry, etag } = found;
    const current = space.index.entry(entry.id) ?? entry;
    let last = first;
    while (last + 1 < entry.blocks && last + 1 - first < RUN_BLOCKS && !hasBit(current.bitmap, last + 1) && !this.inflight.has(`${entry.id}:${last + 1}`)) last++;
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
        response = await this.options.upstream(contentUrl(found.path), {
          headers: { range: `bytes=${from}-${to}`, "if-range": `"${etag}"` }, signal: signal ?? undefined,
        });
      } catch (error) {
        for (const [i, waiter] of waiters) { done(i); waiter.reject(new Offline(String(error))); }
        return;
      }
      if (response.status !== 206 || unquote(response.headers.get("etag")) !== etag) {
        await response.body?.cancel();
        for (const [i, waiter] of waiters) { done(i); waiter.reject(response.status === 200 || response.status === 206 ? new VersionChanged() : new Offline(`HTTP ${response.status}`)); }
        return;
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

  private passThrough(space: Space, filePath: string, response: Response): Response {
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
      if (hasBit((space.index.entry(id) ?? entry).bitmap, index)) return Promise.resolve();
      return this.writeBlock(space, entry, etag, index, data);
    });
    this.hold(id);
    const engine = this;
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

  private dataFile(space: Space, id: string) { return path.join(space.dir, "n", id.slice(0, 2), id + ".data"); }

  private fileHandle(space: Space, id: string): Promise<fs.promises.FileHandle> {
    let pending = this.handles.get(id);
    if (!pending) {
      const file = this.dataFile(space, id);
      pending = (async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        try { return await fs.promises.open(file, "r+"); } catch { return fs.promises.open(file, "w+"); }
      })();
      this.handles.set(id, pending);
      pending.catch(() => this.handles.delete(id));
      if (this.handles.size > HANDLE_LIMIT) {
        const [oldest] = this.handles.keys();
        if (oldest !== id && !this.busy.has(oldest)) void this.closeHandle(oldest);
      }
    }
    return pending;
  }

  private async closeHandle(id: string) {
    const pending = this.handles.get(id);
    this.handles.delete(id);
    if (pending) await (await pending.catch(() => null))?.close().catch(() => undefined);
  }

  private async readBlock(space: Space, entry: EntryRow, etag: string, index: number): Promise<Buffer | null> {
    const length = blockLength(entry.size, index) + 16;
    const buffer = Buffer.alloc(length);
    try {
      const file = await this.fileHandle(space, entry.id);
      const { bytesRead } = await file.read(buffer, 0, length, index * SLOT_SIZE);
      if (bytesRead !== length) return null;
    } catch { return null; }
    return openBlock(space.keys.entryKey(etag), index, buffer);
  }

  private async writeBlock(space: Space, entry: EntryRow, etag: string, index: number, data: Buffer) {
    const sealed = sealBlock(space.keys.entryKey(etag), index, data);
    const file = await this.fileHandle(space, entry.id);
    await file.write(sealed, 0, sealed.length, index * SLOT_SIZE);
    space.index.markBlock(entry.id, index, data.length);
  }

  // ---------- 空间上限与淘汰 ----------

  private hold(id: string) { this.busy.set(id, (this.busy.get(id) ?? 0) + 1); }
  private drop(id: string) { const left = (this.busy.get(id) ?? 1) - 1; if (left > 0) this.busy.set(id, left); else this.busy.delete(id); }

  /** 超过「最多占用」时，按最近使用时间淘汰「本机可用」的条目；正在读写的跳过。 */
  scheduleEvict(): Promise<void> {
    if (this.evicting) return this.evicting;
    // 先赋值再在 finally 里清除：函数可能没有任何 await 就结束，不能在函数体内清除标记。
    this.evicting = (async () => {
      {
        const space = this.space;
        if (!space) return;
        const cap = this.options.settings().capBytes;
        while (space.index.totalBytes() > cap) {
          const candidates = space.index.evictable(50).filter(row => !this.busy.has(row.id));
          if (!candidates.length) break;
          for (const row of candidates) {
            await this.removeEntry(space, row.id);
            if (space.index.totalBytes() <= cap) break;
          }
        }
      }
    })().finally(() => { this.evicting = null; });
    return this.evicting;
  }

  private async removeEntry(space: Space, id: string) {
    await this.closeHandle(id);
    space.index.deleteEntry(id);
    await fs.promises.rm(this.dataFile(space, id), { force: true });
  }

  // ---------- 存储空间（按命名空间） ----------

  private async openSpace(): Promise<Space | null> {
    const tier = this.keys.get() ?? await this.keys.refresh(this.options.upstream);
    if (!tier) return null;
    if (this.space?.namespace === tier.namespace && this.space.keys === tier.keys) return this.space;
    await this.closeSpace();
    const dir = path.join(this.options.root, tier.namespace);
    await fs.promises.mkdir(dir, { recursive: true });
    const index = new StoreIndex(path.join(dir, "index.sqlite"));
    const fingerprint = index.meta("fingerprint");
    if (fingerprint !== tier.keys.fingerprint) {
      // 层级密钥变了（改密码、重置纪元）：旧副本已无法解开，全部清除。
      if (fingerprint !== null) { index.wipe(); await fs.promises.rm(path.join(dir, "n"), { recursive: true, force: true }); }
      index.setMeta("fingerprint", tier.keys.fingerprint);
    }
    this.space = { namespace: tier.namespace, keys: tier.keys, index, dir };
    return this.space;
  }

  private async closeSpace() {
    for (const id of [...this.handles.keys()]) await this.closeHandle(id);
    this.space?.index.close();
    this.space = null;
  }

  /** 统计与测试用。 */
  async usage() {
    const space = await this.openSpace();
    return space ? { bytes: space.index.totalBytes() } : null;
  }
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

  push(chunk: Uint8Array) {
    let offset = 0;
    if (this.skip > 0) { const n = Math.min(this.skip, chunk.length); this.skip -= n; offset = n; }
    while (offset < chunk.length && this.index * BLOCK_SIZE < this.size) {
      const length = blockLength(this.size, this.index);
      const piece = Buffer.from(chunk.subarray(offset, offset + length - this.filled));
      this.pieces.push(piece); this.filled += piece.length; offset += piece.length;
      if (this.filled === length) {
        const data = Buffer.concat(this.pieces), index = this.index;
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
const contentUrl = (filePath: string) => `${CONTENT_PATH}?path=${encodeURIComponent(filePath)}`;
