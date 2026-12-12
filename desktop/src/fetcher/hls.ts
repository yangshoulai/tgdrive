// M3U8 下载与封装（docs/desktop-client-design.md §7.9）：分片、密钥与初始化分片并行下载到任务目录（原样保存，写完整后改名，
// 继续时跳过已完成的分片）；封装时按顺序解密，经标准输入送给 FFmpeg 复制编码为 MP4。独立音轨先解密拼成一个文件作为第二个输入。
// 不生成本地 m3u8，不依赖 FFmpeg 的 HLS 解复用（新版对扩展名有严格检查）。
import { spawn } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Cancelled, HttpError, chunks, contentRange, open, readAll, retrying, statusError, type Fetcher } from "./http.js";
import type { Asset, Key, Playlist } from "./playlist.js";
import type { FetchRequest } from "./request.js";

const SEGMENT_LIMIT = 256 * 1024 * 1024;
const hash = (value: string) => createHash("sha1").update(value).digest("hex").slice(0, 16);
const assetId = (asset: Asset) => hash(`${asset.url}|${asset.range?.join("@") ?? ""}`);

export type Track = { playlist: Playlist; dir: string };

const segmentPath = (track: Track, index: number) => path.join(track.dir, `s${String(index).padStart(6, "0")}.bin`);
const initPath = (track: Track, asset: Asset) => path.join(track.dir, `i-${assetId(asset)}.bin`);
const keyPath = (track: Track, key: Key) => path.join(track.dir, `k-${hash(key.url)}.key`);

/** 已经完整保存的分片数（继续任务时显示进度）。 */
export function savedSegments(track: Track) {
  return track.playlist.segments.reduce((sum, _, index) => sum + (fs.existsSync(segmentPath(track, index)) ? 1 : 0), 0);
}

async function fetchAsset(fetcher: Fetcher, request: FetchRequest, asset: { url: string; range: [number, number] | null }, signal: AbortSignal,
  take: (n: number) => Promise<void>, onBytes: (n: number) => void): Promise<Buffer> {
  return await retrying(async () => {
    const range: [number, number] | null = asset.range ? [asset.range[0], asset.range[0] + asset.range[1] - 1] : null;
    const response = await open(fetcher, request, signal, { url: asset.url, method: "GET", range, extra: range ? { "Accept-Encoding": "identity" } : undefined });
    if (!response.ok) { await response.body?.cancel(); throw statusError(response.status, "分片地址"); }
    if (response.status === 206) {
      const received = contentRange(response.headers.get("content-range"));
      if (!range || received?.start !== range[0] || received.end !== range[1]) {
        await response.body?.cancel();
        throw new HttpError("来源返回了错误的 M3U8 分片范围", 206, false);
      }
    }
    const parts: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of chunks(response, signal)) {
        await take(chunk.length);
        size += chunk.length;
        if (size > SEGMENT_LIMIT) throw new HttpError("M3U8 单个分片过大", 0, false);
        parts.push(Buffer.from(chunk));
        onBytes(chunk.length);
      }
    } catch (error) { onBytes(-size); throw error; }
    let data = Buffer.concat(parts);
    // 来源忽略范围请求、返回整个资源时，按声明的范围截取。
    if (asset.range && response.status === 200) data = data.subarray(asset.range[0], asset.range[0] + asset.range[1]);
    if (asset.range && data.length !== asset.range[1]) { onBytes(-size); throw new HttpError("M3U8 分片长度与字节范围不一致", 0, true); }
    return data;
  }, signal);
}

async function writeAtomic(file: string, data: Buffer) {
  const temp = file + ".part";
  await fs.promises.writeFile(temp, data);
  await fs.promises.rename(temp, file);
}

/** 下载一条轨道的全部分片、初始化分片与密钥。onSegment 在每个分片保存后调用。 */
export async function downloadTrack(options: {
  fetcher: Fetcher; request: FetchRequest; track: Track; concurrency: number; signal: AbortSignal;
  take: (n: number) => Promise<void>; onBytes: (n: number) => void; onSegment: () => void;
}) {
  const { fetcher, request, track } = options;
  await fs.promises.mkdir(track.dir, { recursive: true });
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort();
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  const keys = new Map<string, Promise<void>>();
  const needKey = (key: Key | null) => {
    if (!key) return Promise.resolve();
    const file = keyPath(track, key);
    if (fs.existsSync(file)) return Promise.resolve();
    let pending = keys.get(file);
    if (!pending) {
      pending = retrying(async () => {
        const response = await open(fetcher, request, signal, { url: key.url, method: "GET" });
        if (!response.ok) { await response.body?.cancel(); throw statusError(response.status, "解密密钥地址"); }
        const data = await readAll(response, signal, 1024);
        if (data.length !== 16) throw new HttpError("M3U8 解密密钥长度不正确", 0, false);
        await writeAtomic(file, data);
      }, signal);
      keys.set(file, pending);
    }
    return pending;
  };
  const inits = new Map<string, Promise<void>>();
  const needInit = (asset: Asset | null) => {
    if (!asset) return Promise.resolve();
    const file = initPath(track, asset);
    if (fs.existsSync(file)) return Promise.resolve();
    let pending = inits.get(file);
    if (!pending) {
      pending = needKey(asset.key).then(() => fetchAsset(fetcher, request, asset, signal, options.take, options.onBytes)).then(data => writeAtomic(file, data));
      inits.set(file, pending);
    }
    return pending;
  };
  const segments = track.playlist.segments;
  let next = 0;
  let failure: unknown;
  const worker = async () => {
    try {
      while (next < segments.length && !signal.aborted) {
        const index = next++;
        const file = segmentPath(track, index);
        if (fs.existsSync(file)) continue;
        const segment = segments[index];
        await Promise.all([needKey(segment.asset.key), needInit(segment.init)]);
        const data = await fetchAsset(fetcher, request, segment.asset, signal, options.take, options.onBytes);
        if (signal.aborted) return;
        await writeAtomic(file, data);
        options.onSegment();
      }
    } catch (error) {
      failure ??= error;
      controller.abort();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, segments.length)) }, worker));
    await Promise.allSettled([...keys.values(), ...inits.values()]);
    if (failure) throw failure;
    if (signal.aborted) throw new Cancelled();
  } finally { options.signal.removeEventListener("abort", abort); }
}

async function* readPart(track: Track, file: string, key: Key | null, sequence: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  try {
    let decipher: ReturnType<typeof createDecipheriv> | null = null;
    if (key) {
      const secret = await fs.promises.readFile(keyPath(track, key), { signal });
      const iv = Buffer.alloc(16);
      if (key.iv) Buffer.from(key.iv, "hex").copy(iv);
      else iv.writeBigUInt64BE(BigInt(sequence), 8);
      decipher = createDecipheriv("aes-128-cbc", secret, iv);
    }
    const input = fs.createReadStream(file, { signal, highWaterMark: 256 * 1024 });
    for await (const chunk of input) yield decipher ? decipher.update(chunk) : chunk;
    if (decipher) {
      try { yield decipher.final(); }
      catch { throw new Error("M3U8 分片解密失败，密钥可能不正确"); }
    }
  } catch (error) {
    if (signal.aborted) throw new Cancelled();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("M3U8 分片或密钥缺失，请重新下载");
    throw error;
  }
}

/** 按顺序产出一条轨道解密后的内容；初始化分片变化时先输出新的初始化分片。 */
async function* plainTrack(track: Track, signal: AbortSignal, onSegment?: (count: number) => void): AsyncGenerator<Buffer> {
  let lastInit = "";
  for (const [index, segment] of track.playlist.segments.entries()) {
    if (signal.aborted) throw new Cancelled();
    const sequence = track.playlist.sequence + index;
    if (segment.init) {
      const id = assetId(segment.init);
      if (id !== lastInit) {
        lastInit = id;
        yield* readPart(track, initPath(track, segment.init), segment.init.key, sequence, signal);
      }
    }
    yield* readPart(track, segmentPath(track, index), segment.asset.key, sequence, signal);
    onSegment?.(index + 1);
  }
}

/** 已下载分片的总大小（封装前检查磁盘空间）。 */
export function trackBytes(track: Track) {
  let total = 0;
  for (const name of fs.existsSync(track.dir) ? fs.readdirSync(track.dir) : []) if (name.endsWith(".bin")) total += fs.statSync(path.join(track.dir, name)).size;
  return total;
}

/** 用 FFmpeg 把视频轨（及独立音轨）复制编码为 MP4。onProgress 收到 0–1 的进度。 */
export async function mux(options: { ffmpeg: string; video: Track; audio: Track | null; output: string; signal: AbortSignal; onProgress: (fraction: number) => void }) {
  const { video, audio, signal } = options;
  let audioFile: string | null = null;
  if (audio) {
    audioFile = path.join(audio.dir, "audio.joined");
    try { await pipeline(Readable.from(plainTrack(audio, signal), { objectMode: false }), fs.createWriteStream(audioFile), { signal }); }
    catch (error) {
      await fs.promises.rm(audioFile, { force: true });
      if (signal.aborted) throw new Cancelled();
      throw error;
    }
  }
  const args = ["-hide_banner", "-nostats", "-loglevel", "error", "-y", "-i", "pipe:0"];
  if (audioFile) args.push("-i", audioFile, "-map", "0:v?", "-map", "1:a:0");
  else args.push("-map", "0:v?", "-map", "0:a?");
  args.push("-c", "copy", "-movflags", "+faststart", "-f", "mp4", options.output);
  const child = spawn(options.ffmpeg, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-4000); });
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", error => reject(new Error(`无法启动 FFmpeg：${error.message}`)));
    child.once("close", code => resolve(code ?? -1));
  });
  // 启动错误可能先于输入流结束，留给下方统一处理。
  void exited.catch(() => undefined);
  const kill = () => child.kill("SIGKILL");
  signal.addEventListener("abort", kill, { once: true });
  try {
    const total = video.playlist.segments.length;
    try {
      const samples = plainTrack(video, signal, fed => options.onProgress(fed / (total + 1)));
      await pipeline(Readable.from(samples, { objectMode: false }), child.stdin, { signal });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (signal.aborted) throw new Cancelled();
      if (code !== "EPIPE" && code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
    }
    const code = await exited;
    if (signal.aborted) throw new Cancelled();
    if (code !== 0) throw new Error(`封装 MP4 失败：${stderr.trim().split("\n").pop() || `FFmpeg 退出码 ${code}`}`);
    options.onProgress(1);
  } catch (error) {
    kill();
    await exited.catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", kill);
    if (audioFile) await fs.promises.rm(audioFile, { force: true });
  }
}
