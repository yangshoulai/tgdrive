// 分段（fragmented）MP4 转成普通 MP4（docs/desktop-client-design.md §7.9）：直链下载到的分段 MP4（直播切片、部分网站与抓取脚本拿到的视频）
// 打开时浏览器要逐段跳读整个文件的段头才能播放和截帧，远端读取每跳一次等一次往返，大文件封面一直超时、播放起步很慢。
// 下载完成后用随安装包附带的 FFmpeg 原样复制编码（不重新压缩）成 moov 在前的普通 MP4，与服务器离线下载（offline/mp4.py）的做法一致。
import { spawn } from "node:child_process";
import fs from "node:fs";
import { Cancelled } from "./http.js";

/** 判断时读取的开头长度：分段 MP4 的 moov 很小。 */
export const FRAGMENT_PROBE = 64 * 1024;

/** 文件开头是否为分段 MP4：moov 里有 mvex，或在 mdat 之前出现 moof／sidx／styp。规则与服务器的 is_fragmented 一致；
 *  只看顶层 box 头，不完整的 box 按「不是」处理（普通 MP4 的 moov 可能很大而读不全）。 */
export function isFragmented(head: Uint8Array): boolean {
  const view = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (view.length < 8 || view.toString("latin1", 4, 8) !== "ftyp") return false;
  const boxes = function* (start: number, end: number) {
    let position = start;
    while (position + 8 <= end) {
      let size = view.readUInt32BE(position), header = 8;
      if (size === 1) {
        if (position + 16 > end) return;
        size = Number(view.readBigUInt64BE(position + 8)); header = 16;
      }
      if (size < header || !Number.isSafeInteger(size)) return;
      yield { type: view.toString("latin1", position + 4, position + 8), position, header, size };
      if (size === 0) return;
      position += size;
    }
  };
  for (const box of boxes(0, view.length)) {
    if (box.type === "moof" || box.type === "sidx" || box.type === "styp") return true;
    if (box.type === "mdat" || box.size === 0) return false;
    if (box.type === "moov") {
      if (box.position + box.size > view.length) return false;
      for (const child of boxes(box.position + box.header, box.position + box.size)) if (child.type === "mvex") return true;
      return false;
    }
  }
  return false;
}

export async function fileIsFragmented(file: string) {
  const handle = await fs.promises.open(file, "r");
  try {
    const head = Buffer.alloc(FRAGMENT_PROBE);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return isFragmented(head.subarray(0, bytesRead));
  } finally { await handle.close(); }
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
