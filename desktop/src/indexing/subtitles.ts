// 影片内置的文字字幕：完整本机副本经一次性的回环地址交给随附的 FFmpeg，转成 SRT 后留在内存里，明文不写磁盘。不依赖 Electron。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LocalCopy } from "../transfer/downloads.js";
import { BLOCK_SIZE } from "../engine/crypto.js";

const LIMIT = 4 * 1024 ** 2;
type Options = { ffmpeg: string; copy: LocalCopy; tracks: number[]; signal: AbortSignal; /** 返回 true 时停下（开始播放、副本失效），留到下次。 */ busy?: () => boolean; timeout?: number };

/** 返回各字幕轨的 SRT；中途让路时返回 null，影片读不出来时抛错。tracks 是字幕轨里的序号。 */
export async function extractSubtitles({ ffmpeg, copy, tracks, signal, busy, timeout = 20 * 60_000 }: Options): Promise<{ track: number; text: string }[] | null> {
  const secret = "/" + randomUUID() + "/", outputs = new Map<number, Buffer[]>();
  let yielded = false, received = 0;
  const server = http.createServer((req, res) => {
    void serve(req, res).catch(() => res.destroy());
  });
  async function serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const name = req.url?.startsWith(secret) ? req.url.slice(secret.length) : "";
    if (name === "in" && req.method === "GET") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      let start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), copy.size - 1) : copy.size - 1;
      if (start > end) { res.writeHead(416, { "content-range": `bytes */${copy.size}` }).end(); return; }
      res.writeHead(range ? 206 : 200, { "accept-ranges": "bytes", "content-length": end - start + 1, ...(range ? { "content-range": `bytes ${start}-${end}/${copy.size}` } : {}) });
      while (start <= end && !res.destroyed) {
        if (busy?.()) { yielded = true; child?.kill("SIGKILL"); return; }
        const block = await copy.read(Math.floor(start / BLOCK_SIZE));
        const piece = block?.subarray(start % BLOCK_SIZE, start % BLOCK_SIZE + end - start + 1);
        if (!piece?.length) { yielded = true; child?.kill("SIGKILL"); res.destroy(); return; }
        start += piece.length;
        // FFmpeg 跳转时会直接断开，等待写出的同时要留意关闭。
        if (!res.write(piece)) await new Promise<void>(resolve => { const go = () => { res.off("drain", go); res.off("close", go); resolve(); }; res.once("drain", go); res.once("close", go); });
      }
      res.end();
      return;
    }
    const out = /^out(\d+)$/.exec(name);
    if (out && ["POST", "PUT"].includes(req.method ?? "")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) { if ((received += chunk.length) > LIMIT) { req.destroy(); return; } chunks.push(chunk as Buffer); }
      outputs.set(Number(out[1]), chunks);
      res.writeHead(200).end();
      return;
    }
    res.writeHead(403).end();
  }
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  let child: ReturnType<typeof spawn> | undefined;
  const kill = () => child?.kill("SIGKILL");
  const timer = setTimeout(kill, timeout);
  try {
    signal.throwIfAborted();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${secret}`;
    // 代理变量会让 FFmpeg 把回环地址也交给代理。
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));
    child = spawn(ffmpeg, ["-hide_banner", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "http,tcp", "-i", base + "in",
      ...tracks.flatMap(track => ["-map", `0:s:${track}`, "-c:s", "srt", "-f", "srt", "-method", "PUT", `${base}out${track}`])], { stdio: "ignore", windowsHide: true, env });
    signal.addEventListener("abort", kill, { once: true });
    const code = await new Promise<number>((resolve, reject) => { child!.once("error", reject); child!.once("close", value => resolve(value ?? -1)); });
    signal.throwIfAborted();
    if (yielded) return null;
    if (code !== 0) throw new Error("读取内置字幕失败");
    return tracks.flatMap(track => outputs.has(track) ? [{ track, text: Buffer.concat(outputs.get(track)!).toString("utf8") }] : []);
  } finally {
    clearTimeout(timer); signal.removeEventListener("abort", kill); kill();
    server.closeAllConnections(); server.close();
  }
}
