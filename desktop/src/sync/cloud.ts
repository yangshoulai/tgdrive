// 与服务器通信（docs/folder-sync-design.md §9）：所有写入都带版本条件，被拒绝时抛出 Stale，由下一轮重新对比。
import fs from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Upstream } from "../engine/keys.js";
import type { Upload } from "./state.js";
import { TokenBucket } from "../transfer/throttle.js";
import { Blocked, Pause, Stale, type RemoteEntry } from "./types.js";

const API = "/api/user/v1";
const MULTIPART = 64 * 1024 * 1024;
const INSTANT = 64 * 1024;
const PROBE = 8 * 1024 * 1024;

export type RawEntry = { key: string; size?: number; etag?: string; modified?: number; fingerprint?: string | null };
export type ListPage = { bucket: number; entries: RawEntry[]; cursor: string | null; journal?: string };
export type Changes = { bucket: number; reset?: boolean; rewound?: boolean; journal: string; more: boolean; entries: RawEntry[]; gone: string[] };
export type TrashResult = { folder?: "trashed" | "kept" | "gone"; results: { path: string; status: "trashed" | "gone" | "conflict" }[] };
export type Condition = { ifMatch: string; keep: boolean } | { ifAbsent: true };
export type Put = {
  key: string; file: string; size: number; fingerprint: string; condition: Condition; signal?: AbortSignal;
  resume: { get(): Upload | null; set(value: Upload | null): void };
  /** 提交前最后一次确认源文件没有变化。 */
  verify: () => Promise<void>;
};
export type CloudOptions = { upstream: Upstream; multipart?: number; parts?: number; retries?: number; retryDelay?: number;
  /** 为 true 时只用一路，让手动上传下载先走。 */ yielding?: () => boolean;
  /** 字节/秒，0 不限。 */ limits?: () => { upload: number; download: number };
  /** 每传输一段调用一次，用于显示进度。 */ onBytes?: (bytes: number) => void };

export class Cloud {
  private csrf: string | null = null;
  private readonly up: TokenBucket;
  private readonly down: TokenBucket;
  constructor(private readonly options: CloudOptions) {
    this.up = new TokenBucket(() => options.limits?.().upload ?? 0);
    this.down = new TokenBucket(() => options.limits?.().download ?? 0);
  }
  private async *metered(source: AsyncIterable<Uint8Array>, bucket: TokenBucket) {
    for await (const chunk of source) { await bucket.take(chunk.length); this.options.onBytes?.(chunk.length); yield chunk; }
  }
  private async body(file: string, start: number, length: number): Promise<Uint8Array | ReadableStream<Uint8Array>> {
    if (length <= 1024 * 1024) { const data = readPart(file, start, length); await this.up.take(length); this.options.onBytes?.(length); return data; }
    return Readable.toWeb(Readable.from(this.metered(fs.createReadStream(file, { start, end: start + length - 1, highWaterMark: 256 * 1024 }), this.up))) as unknown as ReadableStream<Uint8Array>;
  }

  list(root: string, cursor: string, signal?: AbortSignal) { return this.post<ListPage>("/sync/list", { root, cursor }, signal); }
  changes(root: string, journal: string, signal?: AbortSignal) { return this.post<Changes>("/sync/changes", { root, journal }, signal); }
  trash(items: { path: string; etag: string }[], folder: string | null, signal?: AbortSignal) {
    return this.post<TrashResult>("/sync/trash", { items, ...(folder === null ? {} : { folder }) }, signal);
  }
  mkdir(key: string, signal?: AbortSignal) { return this.post("/folders", { path: key.replace(/\/$/, "") }, signal); }
  async move(from: string, to: string, etag: string, signal?: AbortSignal) { if (!(await this.moves([{ from, to, etag }], signal)).has(from)) throw new Stale(); }
  /** 一次移动多个文件，返回成功的那些原路径。版本变了或目标已存在的不会移动。 */
  async moves(items: { from: string; to: string; etag: string }[], signal?: AbortSignal): Promise<Set<string>> {
    const value = await this.post<{ results: { from: string; moved?: number }[] }>("/move-checked", { items }, signal);
    return new Set(value.results.filter(item => item.moved === 1).map(item => item.from));
  }

  async put(put: Put): Promise<RemoteEntry> {
    const { condition, size, signal } = put;
    const guard = "ifMatch" in condition ? { if_match: condition.ifMatch, ...(condition.keep ? { keep_version: "always" } : {}) } : { if_absent: true };
    const done = (value: Record<string, unknown>): RemoteEntry => ({ size, etag: String(value.etag), fingerprint: put.fingerprint, modified: Number(value.modified_at) || Date.now() / 1000 });
    if (size >= INSTANT && (size < PROBE || (await this.post<{ candidates: boolean }>("/files/instant/probe", { path: put.key, size }, signal)).candidates)) {
      await put.verify();
      const hit = await this.post("/files/instant", { path: put.key, size, fingerprint: put.fingerprint, ...guard }, signal);
      if (hit.hit) return done(hit);
    }
    if (size > (this.options.multipart ?? MULTIPART)) return done(await this.multipart(put, guard));
    await put.verify();
    const headers = { "content-type": "application/octet-stream", ...("ifMatch" in condition
      ? { "if-match": `"${condition.ifMatch}"`, ...(condition.keep ? { "x-keep-version": "always" } : {}) } : { "if-none-match": "*" }) };
    return done(await this.json(`/files?path=${encodeURIComponent(put.key)}`, async () => ({ method: "PUT", headers, body: await this.body(put.file, 0, size) }), signal));
  }

  private async multipart(put: Put, guard: Record<string, unknown>): Promise<Record<string, unknown>> {
    let upload = put.resume.get();
    const parts = new Map<number, string>(), length = (number: number) => Math.min(upload!.part_size, put.size - (number - 1) * upload!.part_size);
    if (upload) {
      try {
        const state = await this.json<{ path: string; completed: boolean; parts: { part_no: number; size: number; etag: string }[] }>(`/uploads/${upload.id}`, () => ({ method: "GET" }), put.signal);
        if (state.completed || state.path !== put.key) upload = null;
        else for (const part of state.parts) if (part.size === length(part.part_no)) parts.set(part.part_no, part.etag);
      } catch (error) { if (error instanceof Pause) throw error; upload = null; }
    }
    if (!upload) {
      const created = await this.post("/uploads", { path: put.key, content_type: "application/octet-stream" }, put.signal);
      upload = { id: String(created.upload_id), part_size: Number(created.part_size) };
      put.resume.set(upload);
    }
    const id = upload.id, size = upload.part_size;
    const todo = Array.from({ length: Math.ceil(put.size / size) }, (_, i) => i + 1).filter(number => !parts.has(number));
    let failure: unknown = null;
    await Promise.all(Array.from({ length: this.options.parts ?? 3 }, async (_, lane) => {
      for (let number; !failure;) {
        await yieldTurn(lane, () => todo.length > 0 && !failure, this.options.yielding, put.signal);
        if ((number = todo.shift()) === undefined) break;
        const at = number;
        try {
          const part = await this.json(`/uploads/${id}/parts/${at}`, async () => ({ method: "PUT", headers: { "content-type": "application/octet-stream" }, body: await this.body(put.file, (at - 1) * size, length(at)) }), put.signal);
          parts.set(at, String(part.etag));
        } catch (error) { failure ??= error; }
      }
    }));
    if (failure) throw failure;
    try {
      await put.verify();
      const result = await this.post(`/uploads/${id}/complete`, { parts: [...parts].sort((a, b) => a[0] - b[0]), ...guard }, put.signal);
      put.resume.set(null);
      return result;
    } catch (error) {
      // 源文件变了，或云端已有别的版本：这些分段不会再用到。
      if (error instanceof Stale) { put.resume.set(null); await this.json(`/uploads/${id}`, () => ({ method: "DELETE" })).catch(() => undefined); }
      throw error;
    }
  }

  /** 下载到 file；已有的部分继续下载。版本不是预期的那个时抛出 Stale。 */
  async download(key: string, remote: RemoteEntry, file: string, signal?: AbortSignal) {
    const fresh = () => fs.promises.stat(file).then(stat => stat.size < remote.size ? stat.size : 0, () => 0);
    for (let attempt = 0; ; attempt++) {
      const start = await fresh();
      const response = await this.send(`/content?path=${encodeURIComponent(key)}`, { method: "GET", signal,
        // 从头下载也用分段读取：反向代理压缩文本时会改写或去掉 ETag，就认不出是不是这个版本了。
        headers: { "x-tessera-background": "cache", "accept-encoding": "identity", ...(remote.size ? { range: `bytes=${start}-`, "if-range": `"${remote.etag}"` } : {}) } });
      if (response.status === 404) { await response.body?.cancel(); throw new Stale(); }
      if (!response.ok) await this.fail(response);
      if ((response.headers.get("etag") ?? "").replace(/^W\//, "").replace(/"/g, "").replace(/[-;](?:gzip|br|zstd|deflate)$/, "") !== remote.etag) {
        await response.body?.cancel(); throw new Stale("云端返回的版本与清单不一致，可能是反向代理改写了内容");
      }
      try {
        const append = start > 0 && response.status === 206;
        if (response.body) await pipeline(Readable.from(this.metered(Readable.fromWeb(response.body as never), this.down)), fs.createWriteStream(file, { flags: append ? "a" : "w" }), { signal });
        else await fs.promises.writeFile(file, "");
        const size = (await fs.promises.stat(file)).size;
        if (size === remote.size) return;
        throw new Error("下载不完整");
      } catch (error) {
        signal?.throwIfAborted();
        if (isDiskFull(error)) throw new Pause("disk", "这台电脑的空间不足");
        if (attempt >= (this.options.retries ?? 3)) throw new Pause("offline", "下载中断，连上服务器后继续");
        await this.wait(attempt);
      }
    }
  }

  // ---------- 请求 ----------

  private post<T = Record<string, unknown>>(route: string, value: unknown, signal?: AbortSignal): Promise<T> {
    return this.json<T>(route, () => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) }), signal);
  }

  /** build 每次重试都重新生成请求体。写入都带条件，重发不会覆盖别人的改动。 */
  private async json<T = Record<string, unknown>>(route: string, build: () => Init | Promise<Init>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.send(route, { ...await build(), signal });
      if (response.ok) {
        try { const text = await response.text(); return (text ? JSON.parse(text) : {}) as T; } catch { throw new Pause("offline", "连接中断，稍后继续"); }
      }
      if ((response.status === 429 || response.status === 503) && attempt < (this.options.retries ?? 3) && !/"locked"/.test(await response.clone().text().catch(() => ""))) {
        await response.body?.cancel(); await this.wait(attempt); continue;
      }
      await this.fail(response);
    }
  }

  private async send(route: string, init: { method: string; headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream<Uint8Array>; signal?: AbortSignal }): Promise<Response> {
    const call = async (path: string, value: typeof init) => {
      try { return await this.options.upstream(path, value); } catch { init.signal?.throwIfAborted(); throw new Pause("offline", "连不上服务器"); }
    };
    if (this.csrf === null) {
      const me = await call("/api/auth/v1/me", { method: "GET", signal: init.signal });
      if (!me.ok) await this.fail(me);
      this.csrf = String((await me.json() as { csrf_token?: string }).csrf_token ?? "");
    }
    const response = await call(API + route, { ...init, headers: { ...init.headers, "x-csrf-token": this.csrf } });
    // 令牌过期：下一轮重新读取。请求体可能已经用掉，不在这里重发。
    if (response.status === 403) this.csrf = null;
    return response;
  }

  private async fail(response: Response): Promise<never> {
    let error: { code?: string; message?: string } = {};
    try { error = ((await response.json()) as { error?: typeof error }).error ?? {}; } catch { /* 反向代理返回的网页 */ }
    const { status } = response;
    if (status === 401) throw new Pause("login", "登录已过期，请重新登录");
    if (status === 409 || (status === 404 && error.code === "not_found")) throw new Stale();
    if (error.code === "locked") throw new Pause("server", "服务器正在等待管理员解锁");
    if (status >= 502 && status <= 504 && !error.code) throw new Pause("offline", "连不上服务器");
    if (status === 404) throw new Pause("server", "请先更新服务器以支持文件夹同步");
    throw new Blocked("failed", error.message ?? `服务器返回 HTTP ${status}`);
  }

  private wait(attempt: number) { return new Promise(resolve => setTimeout(resolve, (this.options.retryDelay ?? 1000) * 2 ** attempt)); }
}

type Init = { method: string; headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream<Uint8Array> };
function readPart(file: string, start: number, length: number): Uint8Array {
  const data = Buffer.alloc(length), handle = fs.openSync(file, "r");
  try { let at = 0; while (at < length) { const read = fs.readSync(handle, data, at, length - at, start + at); if (!read) throw new Stale(); at += read; } } finally { fs.closeSync(handle); }
  return data;
}
/** 第一路照常进行；其余几路在手动传输期间先等着，没有剩余的事情时不再等。 */
export async function yieldTurn(lane: number, left: () => boolean, yielding?: () => boolean, signal?: AbortSignal) {
  while (lane > 0 && left() && yielding?.() && !signal?.aborted) await new Promise(resolve => setTimeout(resolve, 250));
}
export const isDiskFull = (error: unknown) => ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException)?.code ?? "");
