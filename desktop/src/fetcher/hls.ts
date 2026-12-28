// M3U8 下载与封装（docs/desktop-client-design.md §7.9）：分片、密钥与初始化分片并行下载到任务目录（原样保存，写完整后改名，
// 继续时跳过已完成的分片）；封装时按顺序解密，经标准输入送给 FFmpeg 复制编码为 MP4。独立音轨先解密拼成一个文件作为第二个输入。
// 不生成本地 m3u8，不依赖 FFmpeg 的 HLS 解复用（新版对扩展名有严格检查）。
import { spawn } from "node:child_process";
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Cancelled, HttpError, chunks, contentRange, open, readAll, retrying, statusError, type Fetcher } from "./http.js";
import type { Asset, Key, Playlist } from "./playlist.js";
import type { FetchRequest } from "./request.js";
import { replace } from "../replace.js";

const SEGMENT_LIMIT = 256 * 1024 * 1024;
const hash = (value: string) => createHash("sha1").update(value).digest("hex").slice(0, 16);
const assetId = (asset: Asset) => hash(`${asset.url}|${asset.range?.join("@") ?? ""}`);

export type Track = { playlist: Playlist; dir: string };

const segmentPath = (track: Track, index: number) => path.join(track.dir, `s${String(index).padStart(6, "0")}.bin`);
const initPath = (track: Track, asset: Asset) => path.join(track.dir, `i-${assetId(asset)}.bin`);
const keyPath = (track: Track, key: Key) => path.join(track.dir, `k-${hash(key.url)}.key`);

/** 续传只扫描一次磁盘。限制并发，避免长播放列表的数万次同步 stat 挡住窗口事件。 */
export async function inspectTrack(track: Track, signal: AbortSignal) {
  const files = new Set<string>();
  let bytes = 0, segments = 0;
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(track.dir, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { files, bytes, segments };
    throw error;
  }
  let next = 0;
  const scan = async () => {
    while (next < entries.length) {
      if (signal.aborted) throw new Cancelled();
      const entry = entries[next++];
      if (!entry.isFile() || !/\.(bin|key)$/.test(entry.name)) continue;
      const file = path.join(track.dir, entry.name);
      const segment = /^s(\d{6})\.bin$/.exec(entry.name);
      if (segment && Number(segment[1]) >= track.playlist.segments.length) continue;
      if (entry.name.endsWith(".bin")) {
        const stat = await fs.promises.stat(file);
        bytes += stat.size;
      }
      if (segment) segments++;
      files.add(file);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, entries.length) }, scan));
  return { files, bytes, segments };
}

async function fetchAsset(file: string, fetcher: Fetcher, request: FetchRequest, asset: { url: string; range: [number, number] | null }, signal: AbortSignal,
  take: (n: number) => Promise<void>, onBytes: (n: number) => void): Promise<void> {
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
    // 来源忽略 Range 时也只写入需要的区间。每个工作线程只持有正在写的一块。
    const start = response.status === 200 && range ? range[0] : 0;
    const end = asset.range ? start + asset.range[1] : Infinity;
    if (end !== Infinity && end > SEGMENT_LIMIT) {
      await response.body?.cancel();
      throw new HttpError("M3U8 单个分片过大", 0, false);
    }
    const temp = file + "." + randomUUID() + ".part";
    let received = 0, saved = 0;
    try {
      const output = await fs.promises.open(temp, "wx", 0o600);
      try {
        for await (const chunk of chunks(response, signal)) {
          await take(chunk.length);
          if (signal.aborted) throw new Cancelled();
          const offset = received;
          received += chunk.length;
          const part = chunk.subarray(Math.max(0, start - offset), Math.min(chunk.length, end - offset));
          if (received > SEGMENT_LIMIT) throw new HttpError("M3U8 单个分片过大", 0, false);
          if (part.length) {
            await output.writeFile(part);
            saved += part.length;
            onBytes(part.length);
          }
          if (received >= end && response.status === 200) break;
          if (received > end) throw new HttpError("M3U8 分片超出请求范围", 206, false);
        }
      } finally { await output.close(); }
      if (signal.aborted) throw new Cancelled();
      if (asset.range && saved !== asset.range[1]) throw new HttpError("M3U8 分片长度与字节范围不一致", 0, true);
      await replace(temp, file);
    } catch (error) {
      if (saved) onBytes(-saved);
      void response.body?.cancel().catch(() => undefined);
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }, signal);
}

async function writeAtomic(file: string, data: Buffer) {
  const temp = file + "." + randomUUID() + ".part";
  await fs.promises.writeFile(temp, data, { flag: "wx", mode: 0o600 });
  await replace(temp, file);
}

/** 下载一条轨道的全部分片、初始化分片与密钥。onSegment 在每个分片保存后调用。 */
export async function downloadTrack(options: {
  fetcher: Fetcher; request: FetchRequest; track: Track; saved?: ReadonlySet<string>; concurrency: number; signal: AbortSignal;
  take: (n: number) => Promise<void>; onBytes: (n: number) => void; onSegment: () => void;
}) {
  const { fetcher, request, track } = options;
  await fs.promises.mkdir(track.dir, { recursive: true });
  const saved = options.saved ?? (await inspectTrack(track, options.signal)).files;
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort();
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  const keys = new Map<string, Promise<void>>();
  const needKey = (key: Key | null) => {
    if (!key) return Promise.resolve();
    const file = keyPath(track, key);
    if (saved.has(file)) return Promise.resolve();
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
    if (saved.has(file)) return Promise.resolve();
    let pending = inits.get(file);
    if (!pending) {
      pending = needKey(asset.key).then(() => fetchAsset(file, fetcher, request, asset, signal, options.take, options.onBytes));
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
        const segment = segments[index];
        if (segment.asset.key || segment.init) await Promise.all([needKey(segment.asset.key), needInit(segment.init)]);
        if (saved.has(file)) continue;
        await fetchAsset(file, fetcher, request, segment.asset, signal, options.take, options.onBytes);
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

/** 用 FFmpeg 把视频轨（及独立音轨）复制编码为 MP4。onProgress 收到 0–1 的进度。 */
export async function mux(options: { ffmpeg: string; video: Track; audio: Track | null; output: string; signal: AbortSignal; onProgress: (fraction: number) => void }) {
  const { video, audio, signal } = options;
  let audioFile: string | null = null;
  if (audio) {
    audioFile = path.join(audio.dir, randomUUID() + ".joined");
    try { await pipeline(Readable.from(plainTrack(audio, signal), { objectMode: false }), fs.createWriteStream(audioFile, { flags: "wx", mode: 0o600 }), { signal }); }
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
