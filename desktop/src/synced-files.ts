// 预览直接读取同步文件夹里的原件（docs/folder-sync-design.md §16）：不联网，也不再存一份加密副本。
// 只返回同步确认过、之后没有动过的同一版本；对不上、读不到时按没有处理，由网关照常使用本机副本或联网读取。
// 不依赖 Electron，只读。本机路径只留在主进程，不进入响应、页面和日志。
import path from "node:path";
import { BLOCK_SIZE } from "./engine/crypto.js";
import type { Upstream } from "./engine/keys.js";
import { syncedCopy } from "./indexing/originals.js";
import type { Located, Wanted } from "./sync/host.js";

const CONTENT_PATH = "/api/user/v1/content";
/** 同步线程正忙时最多等这么久，超过就走原来的途径，不能让预览干等。 */
const WAIT_MS = 400;
/** 记住的位置个数：看视频、翻 PDF 会对同一个文件连续发很多次请求。 */
const KNOWN = 200;
/** 页面按文件记录里的类型选择预览方式，这里只需让 <img>、<audio>、<video> 能认出来。网页一律不给可执行的类型。 */
const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", m4b: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac",
  pdf: "application/pdf", txt: "text/plain", md: "text/plain", csv: "text/plain", log: "text/plain", srt: "text/plain", vtt: "text/plain", lrc: "text/plain",
};

type Client = { locate(files: Wanted[]): Promise<(Located | null)[]> };
type Options = {
  /** 这组同步文件夹所属账号的存储桶。 */
  bucket: number;
  /** 同步没有开启、正在停止或已换账号时为 null。 */
  client: () => Client | null;
  /** 正在同步（含暂停）的云端文件夹。 */
  folders: () => readonly { remote: string }[];
  /** 读到一半文件被改动时，从服务器接着取剩下的部分。 */
  upstream: Upstream;
  wait?: number;
};

export class SyncedFiles {
  private known = new Map<string, Located>();
  private owner: Client | null = null;

  constructor(private readonly options: Options) {}

  covers(key: string) {
    return Boolean(key) && !key.endsWith("/") && !key.startsWith(".tgdrive/") && this.options.folders().some(folder => key.startsWith(folder.remote));
  }

  /** 哪些文件在同步文件夹里有同一版本。 */
  async locate(files: Wanted[]): Promise<(Located | null)[]> {
    const client = this.options.client(), out: (Located | null)[] = files.map(() => null);
    const hits = client ? files.flatMap((file, n) => file.etag && this.covers(file.key) ? [n] : []) : [];
    for (let i = 0; i < hits.length; i += 500) {
      const batch = hits.slice(i, i + 500);
      const found = await this.soon(client!.locate(batch.map(n => files[n]!)));
      if (!found) break;
      batch.forEach((n, at) => { out[n] = found[at] ?? null; });
    }
    return out;
  }

  private async soon<T>(work: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work.catch(() => null), new Promise<null>(done => { timer = setTimeout(done, this.options.wait ?? WAIT_MS, null); })]); }
    finally { clearTimeout(timer); }
  }

  /** 网关调用：能用同步文件夹里的原件回答时返回响应，否则返回 null。 */
  async handle(request: Request, url: URL): Promise<Response | null> {
    if (request.method !== "GET" || url.pathname !== CONTENT_PATH) return null;
    const query = url.searchParams, key = query.get("path") ?? "", etag = query.get("v"), size = Number(query.get("size") || NaN);
    // 只处理写明版本的请求：没有版本就无法确定页面要的是不是这一份。下载仍走传输队列。
    if (!etag || !Number.isSafeInteger(size) || size <= 0 || query.get("download") === "1" || query.get("bucket_id") !== String(this.options.bucket) || !this.covers(key)) return null;
    const range = parseRange(request.headers.get("range"), size), condition = request.headers.get("if-range");
    if (!range || condition && condition !== `"${etag}"`) return null;
    const client = this.options.client();
    if (!client) return null;
    if (this.owner !== client) { this.owner = client; this.known.clear(); }

    const id = `${etag}\n${key}`, first = Math.floor(range.start / BLOCK_SIZE), last = Math.floor(range.end / BLOCK_SIZE);
    // 记住的位置带着确认时的大小与时间，每次读取都会重新核对，所以可以一直沿用；对不上时再问一次同步。
    let at = this.known.get(id) ?? null, head = at && await syncedCopy(at).read(first);
    if (!head) {
      this.known.delete(id);
      [at] = await this.locate([{ key, size, etag }]);
      head = at && await syncedCopy(at).read(first);
    }
    if (!at || !head || request.signal.aborted || this.options.client() !== client) return null;
    this.known.delete(id); this.known.set(id, at);
    if (this.known.size > KNOWN) this.known.delete(this.known.keys().next().value!);

    const copy = syncedCopy(at);
    let index = first, rest: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      pull: async controller => {
        request.signal.throwIfAborted();
        if (!rest) {
          if (index > last) { controller.close(); return; }
          if (this.options.client() !== client) throw new Error("同步已停止");
          const data = head ?? await copy.read(index); head = null;
          if (data) {
            const from = index * BLOCK_SIZE;
            controller.enqueue(data.subarray(Math.max(0, range.start - from), Math.min(data.length, range.end - from + 1)));
            index++; return;
          }
          // 看到一半文件被改了：这一版还在云端，接着从那里取，已经显示的内容不受影响。
          this.known.delete(id);
          rest = await this.remainder(url, etag, Math.max(range.start, index * BLOCK_SIZE), range.end, request.signal);
        }
        const part = await rest.read();
        if (part.done) controller.close(); else controller.enqueue(part.value);
      },
      cancel: reason => rest?.cancel(reason),
    });
    const headers = new Headers({
      "content-type": TYPES[path.posix.extname(key).slice(1).toLowerCase()] ?? "application/octet-stream", etag: `"${etag}"`, "accept-ranges": "bytes",
      "content-length": String(range.end - range.start + 1), "cache-control": "private, no-cache", "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox", "content-disposition": "inline", "x-tessera-local": "synced",
    });
    if (range.partial) headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
    return new Response(body, { status: range.partial ? 206 : 200, headers });
  }

  private async remainder(url: URL, etag: string, start: number, end: number, signal: AbortSignal) {
    const response = await this.options.upstream(url.pathname + url.search, { headers: { range: `bytes=${start}-${end}`, "if-range": `"${etag}"` }, signal });
    if (response.status !== 206 || !response.body || response.headers.get("etag")?.replace(/^W\//, "") !== `"${etag}"`) {
      await response.body?.cancel();
      throw new Error("文件刚刚有变化");
    }
    return response.body.getReader();
  }
}

/** 单个区间；多区间、超出范围的交给原来的途径回答。 */
function parseRange(value: string | null, size: number) {
  if (!value) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || !match[1] && !match[2]) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end, partial: true } : null;
}
