import { Worker } from "node:worker_threads";
import type { FileEngine, EngineOptions, EngineSettings, Forward, StoreChange } from "./engine.js";
import { noteMiss, type Miss } from "../performance.js";
import type { LocalCopy } from "../transfer/downloads.js";
import type { Upstream } from "./keys.js";
import type { Wanted } from "../sync/host.js";
import { Channel } from "./channel.js";
import { Copies, borrow } from "./copies.js";

export type WorkerConfig = { io: BigUint64Array; root: string; device: string; settings: EngineSettings; generation: Int32Array };
type Direct = "indexIdentity" | "indexInput" | "indexProbe" | "usage" | "normalProgress" | "normalUsage" | "diskUsage" | "clear" | "states" | "entries" | "page" |
  "keepFolder" | "release" | "importFile" | "listing" | "prefetch" | "scheduleEvict" | "refreshKeys" | "syncRules";
type Guard = () => boolean;

/** Electron 只保留网络、Vault 和生命周期。每个存储位置同时只有一个工作线程持有数据库。 */
export class EngineClient {
  private readonly worker: Worker;
  // 累计密文块字节数。只有打开性能面板时主进程才读取，不为每个分块发送消息。
  private readonly io = new BigUint64Array(new SharedArrayBuffer(16));
  counters() { return [Number(Atomics.load(this.io, 0)), Number(Atomics.load(this.io, 1))]; }
  private readonly rpc: Channel;
  /** 借给存储线程的同步文件夹原件。 */
  private readonly originals = new Copies();
  private readonly forwards = new Map<number, Forward>();
  private readonly checks = new Map<number, Guard>();
  private next = 0;
  private closed = false;
  private identity = 0;
  // 主进程可在工作线程忙于一个批次时立即使会话、私密授权或助手操作失效。
  private readonly generation = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  private unlocked = false;
  get unavailable() { return this.closed; }
  get privateAvailable() { return this.unlocked && !this.closed; }

  private constructor(private options: EngineOptions, private changed: (kind?: StoreChange) => void) {
    const data: WorkerConfig = { io: this.io, root: options.root, device: options.device, settings: options.settings(), generation: this.generation };
    this.worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: data, name: "tessera-storage" });
    this.rpc = new Channel(this.worker, (method, args, signal) => {
      const [first, second] = args;
      switch (method) {
        case "load": return options.vault.load();
        case "save": {
          this.identity++;
          return options.vault.save(first as string | null);
        }
        case "current": return this.checks.get(first as number)?.() ?? false;
        case "upstream": {
          if (this.closed) throw new Error("本机存储已关闭");
          return options.upstream(first as string, { ...second as Parameters<Upstream>[1], signal });
        }
        case "forward": {
          const forward = this.forwards.get(first as number);
          if (!forward) throw new Error("请求已取消");
          return forward(second as Miss | undefined);
        }
        case "changed":
          if (!this.closed && second === Atomics.load(this.generation, 1)) {
            // Worker 也会因服务端拒绝私密授权而主动上锁。
            if (this.unlocked && !first) Atomics.add(this.generation, 1, 1);
            this.unlocked = Boolean(first);
            changed(args[2] as StoreChange);
          }
          return;
        case "copy": return this.closed ? null : Promise.resolve(options.original?.(first as Wanted)).then(copy => this.originals.lend(copy));
        case "read": return this.originals.read(first as number, second as number);
        case "releaseCopy": return this.originals.release(first as number);
        case "metric": return options.metric?.(...args as [string, number, number, number]);
        default: throw new Error("不支持的存储请求");
      }
    });
    const failed = () => {
      this.rpc.close();
      this.originals.close();
      if (!this.closed) {
        this.closed = true;
        this.revoke(true);
        options.metric?.("worker-exit", 0, 0, 0);
        changed();
      }
    };
    this.worker.on("error", failed);
    this.worker.on("exit", failed);
  }

  static async open(options: EngineOptions, changed: (kind?: StoreChange) => void) {
    const client = new EngineClient(options, changed);
    try { await client.rpc.call("open"); return client; }
    catch (reason) { await client.worker.terminate(); throw reason; }
  }

  run<K extends Direct>(method: K, ...args: Parameters<FileEngine[K]>) {
    const scope = ["page", "entries", "states", "listing", "usage", "diskUsage"].includes(method) ? 1 : 0;
    const start = Atomics.load(this.generation, scope);
    return this.rpc.call<Awaited<ReturnType<FileEngine[K]>>>(method, args).then(value => {
      if (start !== Atomics.load(this.generation, scope)) throw new Error("本机存储授权已变化");
      return value;
    });
  }

  configure() { this.rpc.notify("settings", this.options.settings()); }
  background() { this.rpc.notify("background"); }
  revokeActions() { Atomics.add(this.generation, 2, 1); }
  private revoke(all: boolean) {
    if (all) { this.identity++; this.revokeActions(); Atomics.add(this.generation, 0, 1); }
    Atomics.add(this.generation, 1, 1);
    this.unlocked = false;
  }
  async lockPrivate(wipe = false) {
    this.revoke(false);
    await this.rpc.call(wipe ? "wipePrivate" : "lockPrivate");
    this.changed("scope");
  }
  async logout() {
    this.revoke(true);
    // 线程意外退出时也要清理系统密钥，避免下次离线恢复已退出的账号。
    if (this.closed) await this.options.vault.save(null);
    else {
      try { await this.rpc.call("logout"); }
      catch (error) { await this.options.vault.save(null); throw error; }
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.revoke(true);
    try { await this.rpc.call("close"); }
    finally { this.rpc.close(); this.originals.close(); await this.worker.terminate(); }
  }

  async verifiedAccount(bucket: number, current: Guard, bind: boolean, expectedNamespace?: string) {
    const id = ++this.next;
    this.checks.set(id, current);
    try {
      const namespace = await this.rpc.call<string>("verify", [bucket, bind, id, Atomics.load(this.generation, 2), expectedNamespace]);
      const identity = this.identity;
      if (!current() || this.closed) throw new Error("登录状态已改变");
      return { namespace, current: () => !this.closed && identity === this.identity && current() };
    } finally { this.checks.delete(id); }
  }

  async mutate(method: "keep" | "removeLocal" | "reclaim", args: unknown[], current?: Guard) {
    if (current && !current()) throw new Error("登录状态已改变");
    const epoch = current ? Atomics.load(this.generation, 2) : null;
    const result = await this.rpc.call(method, [args, epoch]);
    if (current && !current()) throw new Error("登录状态已改变");
    return result;
  }

  async localCopy(etag: string): Promise<LocalCopy | null> {
    const epoch = Atomics.load(this.generation, 0);
    const copy = await borrow(this.rpc, etag);
    return copy && { ...copy, read: async index => {
      const bytes = await copy.read(index);
      return epoch === Atomics.load(this.generation, 0) ? bytes : null;
    } };
  }

  async handle(request: Request, url: URL, forward: () => Promise<Response>) {
    if (this.closed || request.method !== "GET" || !/^\/api\/user\/v1\/(private\/)?(content|thumbnail|list)$/.test(url.pathname)) return null;
    const id = ++this.next;
    const scope = url.pathname.includes("/private/") ? 1 : 0;
    const start = Atomics.load(this.generation, scope);
    // 内容未命中时，Worker 只需要响应头来决定是否保存。原字节流直接返回网关。
    const source: { response?: Response } = {};
    this.forwards.set(id, url.pathname.endsWith("/content") ? async reason => {
      if (reason) noteMiss(request, reason);
      const original = source.response = await forward();
      return new Response(original.body ? new Uint8Array(0) : null, original);
    } : forward);
    try {
      const headers = [...request.headers].filter(([key]) => key === "range" || key === "x-private-access");
      const result = await this.rpc.call<Response | "capture" | null>("handle", [url.href, headers, id, scope, start], request.signal);
      const response = result === "capture" ? null : result;
      if (this.closed || request.signal.aborted || start !== Atomics.load(this.generation, scope)) {
        await response?.body?.cancel().catch(() => undefined);
        throw new Error("请求已取消");
      }
      if (!source.response) {
        if (!scope || !response?.body) return response;
        // 端口中可能仍有预读的私密块，锁定后在主进程交付前再核对一次。
        const reader = response.body.getReader(), valid = () => start === Atomics.load(this.generation, scope);
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            const part = await reader.read();
            if (!valid() || request.signal.aborted) {
              await reader.cancel().catch(() => undefined);
              throw new Error("私密授权已变化");
            }
            if (part.done) controller.close(); else controller.enqueue(part.value);
          },
          cancel: reason => reader.cancel(reason),
        }, { highWaterMark: 0 }), response);
      }
      await response?.body?.cancel().catch(() => undefined);
      if (!source.response.body || result !== "capture") return source.response;
      if (request.signal.aborted || start !== Atomics.load(this.generation, scope)) throw new Error("请求已取消");
      return this.capture(source.response, id, request.signal, () => start === Atomics.load(this.generation, scope));
    } catch (error) {
      this.rpc.notify("finish", id);
      await source.response?.body?.cancel().catch(() => undefined);
      throw error;
    } finally { this.forwards.delete(id); }
  }

  /** 只转移独占的缓冲区。最多两个在途块和一个拼接块，慢盘会反压，取消时不写残块。 */
  private capture(response: Response, id: number, signal: AbortSignal, current: () => boolean) {
    const input = response.body!.getReader(), rpc = this.rpc;
    const pending: Promise<unknown>[] = [];
    const block = Math.min(1024 * 1024, Math.max(4096, Number(response.headers.get("content-length")) || 1024 * 1024));
    let buffer: Uint8Array<ArrayBuffer> | undefined, offset = 0, closed = false;
    const send = () => {
      if (!buffer || !offset || closed) return;
      const part = buffer.subarray(0, offset);
      pending.push(rpc.call("writeBlock", [id, part], undefined, [buffer.buffer]).catch(() => undefined));
      buffer = undefined;
      offset = 0;
    };
    const finish = async () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", abort);
      await rpc.call("finish", [id]).catch(() => undefined);
    };
    const abort = () => { void input.cancel().catch(() => undefined); void finish(); };
    signal.addEventListener("abort", abort, { once: true });
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await input.read();
          if (!current() || signal.aborted) throw new Error("请求已取消");
          if (done) {
            send();
            await finish();
            controller.close();
            return;
          }
          for (let pos = 0; pos < value.length;) {
            buffer ??= new Uint8Array(block);
            const n = Math.min(block - offset, value.length - pos);
            buffer.set(value.subarray(pos, pos + n), offset);
            pos += n; offset += n;
            if (offset === block) {
              send();
              if (pending.length >= 2) await pending.shift();
            }
          }
          if (!closed && current()) controller.enqueue(value);
          else throw new Error("请求已取消");
        } catch (error) { abort(); controller.error(error); }
      },
      cancel() { abort(); },
    }, { highWaterMark: 0 });
    const headers = new Headers(response.headers);
    headers.set("x-tessera-local", "stored");
    return new Response(stream, { status: response.status, statusText: response.statusText, headers });
  }
}
