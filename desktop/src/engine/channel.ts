// 两端都只接收本应用的专用消息端口，端口与请求编号不暴露给页面。
import type { MessagePort, Transferable, Worker } from "node:worker_threads";
import { transferableAbortSignal } from "node:util";

type ResponseData = { status: number; statusText: string; headers: [string, string][]; body: ReadableStream<Uint8Array> | null };
type Message =
  | { id: number; queuedAt: number; method: string; args: unknown[]; signal?: AbortSignal }
  | { id: number; result?: unknown; response?: ResponseData; error?: string };

/**
 * 发送方交出所有权的字节：整块转移，不复制（发送后原对象不可再用）。
 * 只在结果不会再被发送方引用时使用，例如为一次请求新分配的文件内容。
 */
export class Owned { constructor(readonly bytes: Uint8Array) {} }

export class Channel {
  private next = 0;
  private ended = false;
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();

  constructor(private port: Worker | MessagePort,
    private run: (method: string, args: unknown[], signal?: AbortSignal) => unknown,
    private onDelay?: (method: string, delayMs: number) => void) {
    port.on("message", (message: Message) => void this.receive(message));
    port.on("messageerror", () => this.close());
  }

  call<T>(method: string, args: unknown[] = [], signal?: AbortSignal, transfer: Transferable[] = []): Promise<T> {
    if (this.ended) return Promise.reject(new Error("本机存储已关闭"));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject });
      try {
        const abort = signal && transferableAbortSignal(signal);
        this.port.postMessage({ id, method, args, queuedAt: performance.now(), signal: abort }, abort ? [abort as unknown as Transferable, ...transfer] : transfer);
      } catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  notify(method: string, ...args: unknown[]) {
    if (!this.ended) this.port.postMessage({ id: 0, method, args, queuedAt: performance.now() }, []);
  }

  private async receive(message: Message) {
    const { id } = message;
    if (!("method" in message)) {
      const job = this.pending.get(id);
      this.pending.delete(id);
      if (!job) { await message.response?.body?.cancel().catch(() => undefined); return; }
      if (message.error) { job.reject(new Error(message.error)); return; }
      const data = message.response;
      try { job.resolve(data ? new Response(data.body, data) : message.result); }
      catch { job.reject(new Error("本机存储响应无效")); }
      return;
    }
    try {
      if (this.onDelay) {
        const delay = Math.round(performance.now() - message.queuedAt);
        if (delay >= 200) this.onDelay(message.method, delay);
      }
      const result = await this.run(message.method, message.args, message.signal);
      if (!id) return;
      if (this.ended) { if (result instanceof Response) await result.body?.cancel(); return; }
      // Web 流转移读取权并传播背压和取消，不能先读取完整文件再通过消息传递。
      if (result instanceof Response) {
        const { status, statusText, body } = result;
        this.port.postMessage({ id, response: { status, statusText, headers: [...result.headers], body } },
          body ? [body as unknown as Transferable] : []);
      } else if (result instanceof Owned) {
        const b = result.bytes;
        // 只有独占整个 ArrayBuffer 的视图才能转移；共享池或子视图退回复制。
        const own = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && b.buffer instanceof ArrayBuffer ? b : Uint8Array.from(b);
        this.port.postMessage({ id, result: own }, [own.buffer as ArrayBuffer]);
      } else if (Buffer.isBuffer(result)) {
        // localCopy 按块交付，不能转移 Node 共享池或复用中的读缓冲。
        const bytes = Uint8Array.from(result);
        this.port.postMessage({ id, result: bytes }, [bytes.buffer]);
      } else this.port.postMessage({ id, result }, []);
    } catch (error) {
      if (id && !this.ended) this.port.postMessage({ id, error: (error instanceof Error && error.message) || "本机存储操作失败" }, []);
    }
  }

  close() {
    this.ended = true;
    for (const job of this.pending.values()) job.reject(new Error("本机存储工作线程已关闭"));
    this.pending.clear();
  }
}
