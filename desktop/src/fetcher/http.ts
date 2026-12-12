// 本机下载的网络请求（docs/desktop-client-design.md §7.9）：请求由外壳注入（应用里是 session.fetch，走系统或应用设置的代理），
// 只带用户在 curl 命令里提供的请求头。连接与读取分别有超时；网络抖动、408／429／5xx 原地重试。
import type { FetchRequest } from "./request.js";

export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<Response>;

export class HttpError extends Error {
  constructor(message: string, readonly status: number, readonly transient: boolean) { super(message); }
}
export class Cancelled extends Error {}

const CONNECT_TIMEOUT = 30_000, IDLE_TIMEOUT = 60_000;
export const RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000];

export function statusError(status: number, what = "来源"): HttpError {
  const transient = status === 408 || status === 429 || status >= 500;
  const hint = status === 401 || status === 403 ? "，链接可能已过期或需要登录" : status === 404 || status === 410 ? "，文件不存在或链接已失效" : "";
  return new HttpError(`${what}返回 HTTP ${status}${hint}`, status, transient);
}

function headerRecord(request: FetchRequest, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = {};
  for (const [key, value] of request.headers) {
    const lower = key.toLowerCase();
    const existing = Object.keys(headers).find(item => item.toLowerCase() === lower);
    if (existing) headers[existing] += lower === "cookie" ? `; ${value}` : `, ${value}`;
    else headers[key] = value;
  }
  return { ...headers, ...extra };
}

/** 发出请求并等到响应头；超过 30 秒没有响应时按网络抖动处理。range 为 [起点, 终点（含）]，终点为 null 表示到结尾。 */
export async function open(fetcher: Fetcher, request: FetchRequest, signal: AbortSignal, options: { url?: string; range?: [number, number | null] | null; method?: string; extra?: Record<string, string> } = {}): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, CONNECT_TIMEOUT);
  const extra = { ...options.extra, ...(options.range ? { Range: `bytes=${options.range[0]}-${options.range[1] ?? ""}` } : {}) };
  try {
    const response = await fetcher(options.url ?? request.url, {
      method: options.method ?? request.method, headers: headerRecord(request, extra),
      body: (options.method ?? request.method) === "POST" ? request.body ?? undefined : undefined, signal: controller.signal,
    });
    // 读取正文期间由 chunks() 的空闲计时接管；外部取消仍然有效。
    return response;
  } catch (error) {
    if (signal.aborted) throw new Cancelled();
    throw new HttpError(controller.signal.aborted ? "连接来源超时" : `无法连接来源：${error instanceof Error ? error.message : String(error)}`, 0, true);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

/** 逐块读取响应正文；60 秒没有收到数据时中断并按网络抖动处理。 */
export async function* chunks(response: Response, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let onAbort = () => {};
  const cancelled = new Promise<never>((_, reject) => { onAbort = () => reject(new Cancelled()); });
  cancelled.catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw new Cancelled();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError("来源长时间没有返回数据", 0, true)), IDLE_TIMEOUT); });
      let result: ReadableStreamReadResult<Uint8Array>;
      try { result = await Promise.race([reader.read(), stalled, cancelled]); }
      catch (error) {
        if (error instanceof Cancelled || error instanceof HttpError) throw error;
        throw new HttpError(`读取来源中断：${error instanceof Error ? error.message : String(error)}`, 0, true);
      } finally { clearTimeout(timer); }
      if (result.done) return;
      yield result.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => undefined);
  }
}

export async function readAll(response: Response, signal: AbortSignal, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of chunks(response, signal)) {
    size += chunk.length;
    if (size > limit) throw new HttpError("来源返回的内容过大", 0, false);
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(new Cancelled()); return; }
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
  const stop = () => { clearTimeout(timer); reject(new Cancelled()); };
  signal.addEventListener("abort", stop, { once: true });
});

/** 网络抖动时按 2、5、15、30 秒的间隔重试；内容、权限错误立即失败。 */
export async function retrying<T>(run: () => Promise<T>, signal: AbortSignal, onRetry?: (error: HttpError, attempt: number) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (signal.aborted || error instanceof Cancelled) throw new Cancelled();
      if (!(error instanceof HttpError) || !error.transient || attempt >= RETRY_DELAYS.length) throw error;
      onRetry?.(error, attempt + 1);
      await wait(RETRY_DELAYS[attempt], signal);
    }
  }
}

/** Content-Disposition 里的文件名（filename* 优先）。 */
export function dispositionName(value: string | null): string | null {
  if (!value) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (star) { try { return decodeURIComponent(star[2].trim().replace(/^"|"$/g, "")); } catch { /* 退回 filename */ } }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
  return plain ? (plain[2] ?? plain[1]).trim() : null;
}

/** Content-Range 的总长度（bytes a-b/total）。 */
export function rangeTotal(value: string | null): number | null {
  const match = value ? /\/(\d+)\s*$/.exec(value) : null;
  return match ? Number(match[1]) : null;
}
