// 用随附的 FFmpeg 读一份本机媒体：内容经一次性的回环地址交过去，结果留在内存里，明文不写磁盘。不依赖 Electron。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { BLOCK_SIZE } from "../engine/crypto.js";

/** 按块读取的内容。本机副本本身就是这样；已经在内存里的字节用 inMemory 包一层。 */
export type MediaSource = { size: number; read(block: number): Promise<Uint8Array | null | undefined> };
export const inMemory = (bytes: Uint8Array): MediaSource => ({ size: bytes.byteLength, read: async block => bytes.subarray(block * BLOCK_SIZE, (block + 1) * BLOCK_SIZE) });

export type MediaOptions = { ffmpeg: string; copy: MediaSource; signal: AbortSignal;
  /** 返回 true 时停下（开始播放、副本失效），留到下次。 */
  busy?: () => boolean; timeout?: number };
type Job = {
  /** 参数。输入是 base + "in"，写到 base + 名称 的输出交给 output。 */
  args: (base: string) => string[]; limit?: number; output?: (name: string, bytes: Buffer) => void;
  /** 一共几份输出。FFmpeg 交完就退出、不等回应，要等这几份都收到才算结束。 */
  outputs?: number;
  /** 标准输出。处理完一批才继续读，FFmpeg 会跟着等待。 */
  stdout?: (chunk: Buffer) => Promise<void>;
};

/** 返回退出码；中途让路时返回 null，取消时抛错。 */
export async function runMedia({ ffmpeg, copy, signal, busy, timeout = 20 * 60_000 }: MediaOptions, { args, limit = 0, output, outputs = 0, stdout }: Job): Promise<number | null> {
  const secret = "/" + randomUUID() + "/";
  let yielded = false, received = 0, stored = 0, arrived = () => {};
  const server = http.createServer((req, res) => { void serve(req, res).catch(() => res.destroy()); });
  const yieldNow = () => { yielded = true; kill(); };
  async function serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const name = req.url?.startsWith(secret) ? req.url.slice(secret.length) : "";
    if (name === "in" && req.method === "GET") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      let start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), copy.size - 1) : copy.size - 1;
      if (start > end) { res.writeHead(416, { "content-range": `bytes */${copy.size}` }).end(); return; }
      res.writeHead(range ? 206 : 200, { "accept-ranges": "bytes", "content-length": end - start + 1, ...(range ? { "content-range": `bytes ${start}-${end}/${copy.size}` } : {}) });
      while (start <= end && !res.destroyed) {
        if (busy?.()) { yieldNow(); return; }
        const block = await copy.read(Math.floor(start / BLOCK_SIZE));
        const piece = block?.subarray(start % BLOCK_SIZE, start % BLOCK_SIZE + end - start + 1);
        if (!piece?.length) { yieldNow(); res.destroy(); return; }
        start += piece.length;
        // FFmpeg 跳转时会直接断开，等待写出的同时要留意关闭。
        if (!res.write(piece)) await new Promise<void>(resolve => { const go = () => { res.off("drain", go); res.off("close", go); resolve(); }; res.once("drain", go); res.once("close", go); });
      }
      res.end();
      return;
    }
    if (output && /^\w+$/.test(name) && ["POST", "PUT"].includes(req.method ?? "")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) { if ((received += chunk.length) > limit) { req.destroy(); return; } chunks.push(chunk as Buffer); }
      output(name, Buffer.concat(chunks));
      stored++; arrived();
      res.writeHead(200).end();
      return;
    }
    res.writeHead(403).end();
  }
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  let child: ReturnType<typeof spawn> | undefined;
  const kill = () => { child?.kill("SIGKILL"); };
  const timer = setTimeout(kill, timeout);
  try {
    signal.throwIfAborted();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${secret}`;
    // 代理变量会让 FFmpeg 把回环地址也交给代理。
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));
    child = spawn(ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "http,tcp", "-i", base + "in", ...args(base)],
      { stdio: ["ignore", stdout ? "pipe" : "ignore", "ignore"], windowsHide: true, env });
    signal.addEventListener("abort", kill, { once: true });
    const closed = new Promise<number>((resolve, reject) => { child!.once("error", reject); child!.once("close", value => resolve(value ?? -1)); });
    closed.catch(() => undefined);
    if (stdout) for await (const chunk of child.stdout!) {
      // 数据可能已经全部读进管道，识别期间也要让路。
      if (busy?.()) { yieldNow(); break; }
      await stdout(chunk as Buffer);
      signal.throwIfAborted();
    }
    const code = await closed;
    if (code === 0 && !yielded) for (const until = Date.now() + 5000; stored < outputs && Date.now() < until && !signal.aborted;) await new Promise<void>(resolve => {
      const wake = setTimeout(resolve, 100);
      arrived = () => { clearTimeout(wake); resolve(); };
    });
    signal.throwIfAborted();
    return yielded ? null : code;
  } finally {
    clearTimeout(timer); signal.removeEventListener("abort", kill); kill();
    server.closeAllConnections(); server.close();
  }
}

/** 影片内置的文字字幕，转成 SRT。返回各字幕轨的内容；中途让路时返回 null，影片读不出来时抛错。tracks 是字幕轨里的序号。 */
export async function extractSubtitles({ tracks, ...options }: MediaOptions & { tracks: number[] }): Promise<{ track: number; text: string }[] | null> {
  const outputs = new Map<string, Buffer>();
  const code = await runMedia(options, { limit: 4 * 1024 ** 2, outputs: tracks.length, output: (name, bytes) => outputs.set(name, bytes),
    args: base => tracks.flatMap(track => ["-map", `0:s:${track}`, "-c:s", "srt", "-f", "srt", "-method", "PUT", `${base}out${track}`]) });
  if (code === null) return null;
  if (code !== 0) throw new Error("读取内置字幕失败");
  return tracks.flatMap(track => outputs.has("out" + track) ? [{ track, text: outputs.get("out" + track)!.toString("utf8") }] : []);
}

/**
 * 第一条音轨解码成 16 kHz 单声道采样，每次约一秒交给 listen，处理完再继续。
 * 返回 false 表示中途让路；读不出任何声音（没有音轨、格式不支持）时 heard 为 0；complete 为 false 表示后半段读不出来。
 */
export async function readAudio(options: MediaOptions, listen: (samples: Float32Array) => Promise<void>) {
  const size = 16_000 * 4;
  let held = Buffer.alloc(0), heard = 0;
  const pass = async (bytes: Buffer) => { const copy = new Uint8Array(bytes); heard += copy.length / 4; await listen(new Float32Array(copy.buffer)); };
  // 识别比解码慢，几小时的录音也按有没有进展判断，这里只防止永远不结束。
  const code = await runMedia({ timeout: 6 * 3600_000, ...options }, { args: () => ["-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"], stdout: async chunk => {
    held = Buffer.concat([held, chunk]);
    for (; held.length >= size; held = held.subarray(size)) await pass(held.subarray(0, size));
  } });
  if (code === null) return false;
  if (held.length >= 4) await pass(held.subarray(0, held.length - held.length % 4));
  return { heard, complete: code === 0, code };
}
