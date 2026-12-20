// 分块 MP4 转成普通 MP4（docs/desktop-client-design.md §7.9）：直链下载到的分段（fragmented）MP4（直播切片、部分网站与抓取脚本拿到的视频）
// 和每段音视频各写一个 mdat 的 MP4，打开时浏览器要把几百个顶层 box 逐个跳读一遍，远端读取每跳一次等一次往返，大文件封面一直超时、播放起步很慢。
// 下载完成后用随安装包附带的 FFmpeg 原样复制编码（不重新压缩）成 moov 在前的普通 MP4，与服务器离线下载（offline/mp4.py）的做法一致。
import { spawn } from "node:child_process";
import fs from "node:fs";
import { Cancelled } from "./http.js";

/** moov 最多读这么大来找 mvex：分段 MP4 的 moov 通常很小，有的把第一段的样本表也放在里面，约 1 MB。 */
const MOOV_LIMIT = 16 * 1024 * 1024;
/** 顶层 box 最多看这么多个：超过时按需要转换处理（几百个已经足够让浏览器逐个跳读）。 */
const BOX_LIMIT = 100_000;

/** 判断规则作用在依次读到的顶层 box 上；moov 要整个读入（找 mvex），其他只看头。 */
type TopBox = { type: string; size: number; moov?: Buffer };
const hasMvex = (moov: Buffer, header: number) => {
  for (let child = header; child + 8 <= moov.length;) {
    const length = moov.readUInt32BE(child);
    if (moov.toString("latin1", child + 4, child + 8) === "mvex") return true;
    if (length < 8) return false;
    child += length;
  }
  return false;
};

/** 是否要转成普通 MP4：分段 MP4（moov 有 mvex，或有 moof／sidx／styp），或有两个以上的 mdat（有的录制工具每段音视频写一个 mdat）。
 *  这两种文件都有很多顶层 box，浏览器打开时要逐个跳读，远端播放起步很慢、补封面超时。只有一个 mdat 的普通 MP4 不转换。 */
export function needsRemux(boxes: Iterable<TopBox>): boolean {
  const check = remuxCheck();
  for (const box of boxes) {
    const verdict = check(box);
    if (verdict !== null) return verdict;
  }
  return false;
}

/** 逐个送入顶层 box：返回 true／false 表示已有结论，null 表示继续看下一个。 */
function remuxCheck() {
  let mdats = 0, first = true;
  return (box: TopBox): boolean | null => {
    if (first && box.type !== "ftyp") return false;
    first = false;
    if (box.type === "moof" || box.type === "sidx" || box.type === "styp") return true;
    if (box.type === "moov" && box.moov && hasMvex(box.moov, box.moov.readUInt32BE(0) === 1 ? 16 : 8)) return true;
    if (box.type === "mdat" && ++mdats >= 2) return true;
    return null;
  };
}

/** 文件开头（至少包含 ftyp 与 moov）是否为分段 MP4，或在这段里已经能看出有多个 mdat；看不出时返回 false。用于测试与已在内存里的数据。 */
export function isFragmented(head: Uint8Array): boolean {
  const view = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  const boxes = function* (): Generator<TopBox> {
    let position = 0;
    while (position + 8 <= view.length) {
      let size = view.readUInt32BE(position);
      if (size === 1) { if (position + 16 > view.length) return; size = Number(view.readBigUInt64BE(position + 8)); }
      if (size === 0) size = view.length - position;
      if (size < 8 || !Number.isSafeInteger(size)) return;
      const type = view.toString("latin1", position + 4, position + 8);
      yield { type, size, moov: type === "moov" && position + size <= view.length ? view.subarray(position, position + size) : undefined };
      position += size;
    }
  };
  return needsRemux(boxes());
}

/** 不下载整个文件判断云端视频要不要转换：先读开头 1 MB，再沿顶层 box 头逐个跳读（每跳一次读 16 字节，moov 整个读入），
 *  最多再读 8 次。返回 true 要转换，false 不需要（已看完全部顶层 box），null 判断不了（要下载整个文件再看）。 */
export async function remoteVerdict(read: (offset: number, length: number) => Promise<Buffer>, total: number): Promise<boolean | null> {
  const head = await read(0, Math.min(total, 1024 * 1024));
  let hops = 0;
  const bytes = async (offset: number, length: number) => {
    if (offset + length <= head.length) return head.subarray(offset, offset + length);
    if (++hops > 8) return null;
    const data = await read(offset, length);
    return data.length >= length ? data : null;
  };
  const check = remuxCheck();
  let position = 0;
  while (position < total) {
    const header = await bytes(position, Math.min(16, total - position));
    if (!header || header.length < 8) return null;
    let size = header.readUInt32BE(0);
    if (size === 1) { if (header.length < 16) return null; size = Number(header.readBigUInt64BE(8)); }
    if (size === 0) size = total - position;
    if (size < 8 || !Number.isSafeInteger(size) || position + size > total) return null;
    const type = header.toString("latin1", 4, 8);
    let moov: Buffer | undefined;
    if (type === "moov") {
      if (size > MOOV_LIMIT) return null;
      const data = await bytes(position, size);
      if (!data) return null;
      moov = data;
    }
    const verdict = check({ type, size, moov });
    if (verdict !== null) return verdict;
    position += size;
  }
  return false;
}

/** 本机文件是否要转成普通 MP4：逐个读顶层 box 头（本机读取很快），moov 整个读入找 mvex。 */
export async function fileIsFragmented(file: string) {
  const handle = await fs.promises.open(file, "r");
  try {
    const total = (await handle.stat()).size;
    const head = Buffer.alloc(16);
    const read = async (buffer: Buffer, position: number) => (await handle.read(buffer, 0, buffer.length, position)).bytesRead;
    const check = remuxCheck();
    let position = 0, count = 0;
    while (position + 8 <= total && count < BOX_LIMIT) {
      if (await read(head, position) < 8) break;
      let size = head.readUInt32BE(0);
      if (size === 1) size = Number(head.readBigUInt64BE(8));
      if (size === 0) size = total - position;
      if (size < 8 || !Number.isSafeInteger(size) || position + size > total) break;
      const type = head.toString("latin1", 4, 8);
      let moov: Buffer | undefined;
      if (type === "moov" && size <= MOOV_LIMIT) { moov = Buffer.alloc(size); if (await read(moov, position) < size) moov = undefined; }
      const verdict = check({ type, size, moov });
      if (verdict !== null) return verdict;
      position += size; count++;
    }
    return count >= BOX_LIMIT;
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
