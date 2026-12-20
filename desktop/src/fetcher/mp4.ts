// 分段（fragmented）MP4 转成普通 MP4（docs/desktop-client-design.md §7.9）：直链下载到的分段 MP4（直播切片、部分网站与抓取脚本拿到的视频）
// 打开时浏览器要逐段跳读整个文件的段头才能播放和截帧，远端读取每跳一次等一次往返，大文件封面一直超时、播放起步很慢。
// 下载完成后用随安装包附带的 FFmpeg 原样复制编码（不重新压缩）成 moov 在前的普通 MP4，与服务器离线下载（offline/mp4.py）的做法一致。
import { spawn } from "node:child_process";
import fs from "node:fs";
import { Cancelled } from "./http.js";

/** 判断时读取的开头长度：分段 MP4 的 moov 很小。 */
export const FRAGMENT_PROBE = 64 * 1024;

/** moov 最多读这么大来判断：分段 MP4 的 moov 通常很小，有的把第一段的样本表也放在里面，约 1 MB。 */
const MOOV_LIMIT = 16 * 1024 * 1024;
const FILLER = new Set(["free", "skip", "wide", "uuid", "udta", "meta"]);

/** 文件开头是否为分段 MP4：moov 里有 mvex，在 mdat 之前出现 moof／sidx／styp，或 moov 之后（跳过填充）紧接着 moof。
 *  只看顶层 box 头；moov 或其后的 box 头不在 head 里时返回 null，表示要多读一些（见 fileIsFragmented）。 */
export function isFragmented(head: Uint8Array): boolean | null {
  const view = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (view.length < 8 || view.toString("latin1", 4, 8) !== "ftyp") return false;
  let position = 0, afterMoov = false;
  while (true) {
    if (position + 8 > view.length) return afterMoov ? null : false;
    let size = view.readUInt32BE(position), header = 8;
    if (size === 1) {
      if (position + 16 > view.length) return afterMoov ? null : false;
      size = Number(view.readBigUInt64BE(position + 8)); header = 16;
    }
    if (size !== 0 && (size < header || !Number.isSafeInteger(size))) return false;
    const type = view.toString("latin1", position + 4, position + 8);
    if (type === "moof" || type === "sidx" || type === "styp") return true;
    if (afterMoov) { if (!FILLER.has(type) || size === 0) return false; }
    else {
      if (type === "mdat" || size === 0) return false;
      if (type === "moov") {
        if (position + size > view.length) return null;
        for (let child = position + header; child + 8 <= position + size;) {
          const length = view.readUInt32BE(child);
          if (view.toString("latin1", child + 4, child + 8) === "mvex") return true;
          if (length < 8) break;
          child += length;
        }
        afterMoov = true;
      }
    }
    position += size;
  }
}

/** 本机文件是否为分段 MP4：先看开头 64 KB，moov 比这大时读完 moov 和其后的 box 头再判断（最多 16 MB）。 */
export async function fileIsFragmented(file: string) {
  const handle = await fs.promises.open(file, "r");
  try {
    const size = (await handle.stat()).size;
    let length = Math.min(size, FRAGMENT_PROBE);
    for (;;) {
      const head = Buffer.alloc(length);
      const { bytesRead } = await handle.read(head, 0, length, 0);
      const verdict = isFragmented(head.subarray(0, bytesRead));
      if (verdict !== null) return verdict;
      if (length >= size || length >= MOOV_LIMIT) return false;
      // 读到 moov 结尾之后再多 64 KB（看得到其后的 box 头）；不知道 moov 多大时翻倍。
      const moov = moovEnd(head.subarray(0, bytesRead));
      length = Math.min(size, MOOV_LIMIT, Math.max(length * 2, moov ? moov + 64 * 1024 : 0));
    }
  } finally { await handle.close(); }
}

function moovEnd(head: Buffer): number | null {
  let position = 0;
  while (position + 8 <= head.length) {
    let size = head.readUInt32BE(position);
    if (size === 1 && position + 16 <= head.length) size = Number(head.readBigUInt64BE(position + 8));
    if (size < 8) return null;
    if (head.toString("latin1", position + 4, position + 8) === "moov") return position + size;
    position += size;
  }
  return null;
}

/** 用 FFmpeg 把 input 复制编码为 moov 在前的普通 MP4，写到 output。onProgress 按已写出的大小估算 0–1。 */
export async function defragment(options: { ffmpeg: string; input: string; output: string; signal: AbortSignal; onProgress?: (fraction: number) => void }) {
  const { signal } = options;
  if (signal.aborted) throw new Cancelled();
  const total = (await fs.promises.stat(options.input)).size;
  const args = ["-hide_banner", "-nostats", "-loglevel", "error", "-y", "-i", options.input,
    "-map", "0:v?", "-map", "0:a?", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", options.output];
  const child = spawn(options.ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-4000); });
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", error => reject(new Error(`无法启动 FFmpeg：${error.message}`)));
    child.once("close", code => resolve(code ?? -1));
  });
  const kill = () => child.kill("SIGKILL");
  signal.addEventListener("abort", kill, { once: true });
  // +faststart 先写完整个文件再把 moov 挪到前面，按输出大小估算到 95% 为止。
  const timer = options.onProgress && setInterval(() => {
    fs.promises.stat(options.output).then(stat => options.onProgress!(Math.min(0.95, stat.size / Math.max(1, total)))).catch(() => undefined);
  }, 500);
  try {
    const code = await exited;
    if (signal.aborted) throw new Cancelled();
    if (code !== 0) throw new Error(`转换 MP4 失败：${stderr.trim().split("\n").pop() || `FFmpeg 退出码 ${code}`}`);
    options.onProgress?.(1);
  } catch (error) {
    kill();
    await fs.promises.rm(options.output, { force: true });
    throw error;
  } finally {
    if (timer) clearInterval(timer);
    signal.removeEventListener("abort", kill);
  }
}
