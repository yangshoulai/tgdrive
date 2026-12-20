/** 「分块」MP4 的开头几块：浏览器打开 MP4 时会把顶层 box 逐个跳读一遍才算读完索引。分段（fragmented）MP4 的 moof／mdat
 *  与 moov 之后跟着很多个 mdat 的文件（有的录制工具每段音视频写一个 mdat）都有几百个顶层 box，远端每跳一次等一次往返，
 *  大文件截一帧要几十上百次请求、常常超时。生成封面时只取 moov 加开头几块拼成一个小视频交给浏览器。
 *  纯函数，便于用 Node 测试（tests/test_video_fragments.cjs）。 */

const ascii = (bytes: Uint8Array, start: number) => String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
const uint32 = (bytes: Uint8Array, at: number) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

/** 读 box 头：返回类型、头长与总长；数据不够读出头时返回 null。 */
function boxAt(data: Uint8Array, offset: number, end: number, total: number) {
  if (offset + 8 > data.length) return null;
  let size = uint32(data, offset), header = 8;
  if (size === 1) {
    if (offset + 16 > data.length) return null;
    size = uint32(data, offset + 8) * 2 ** 32 + uint32(data, offset + 12); header = 16;
  }
  if (size === 0) size = end - offset;
  if (!Number.isSafeInteger(size) || size < header || offset + size > total) return "invalid" as const;
  return { type: ascii(data, offset + 4), header, size };
}

export type FragmentPlan = {
  /** 要拼小视频的文件：moov 在前，且其后是分段（moov 有 mvex，或跳过填充紧接着 moof），或者至少有两个 mdat。
   *  为假时按原文件交给浏览器。 */
  fragmented: boolean;
  /** 到这里为止是完整的 ftyp + moov + 若干完整的 mdat（分段时连同各自的 moof），可以截下来单独播放；0 表示还没有完整的一块。 */
  cut: number;
  /** 要继续取，至少读到这里：拼小视频时是下一个不完整 box 的结尾；undecided 时是判断所需的长度。 */
  need: number;
  /** 还判断不了（moov 没读全，或还看不到后面的 box 头），读到 need 再判断。 */
  undecided?: boolean;
};

/** 判断时最多读这么多：moov 通常不到 1 MB，第一块 mdat 也不大；普通 MP4 只有一个大 mdat，判断时不会读它。 */
export const MOOV_LIMIT = 16 * 1024 * 1024;
const FILLER = new Set(["free", "skip", "wide", "uuid", "udta", "meta"]);

/** data 是文件从 0 开始的前缀，total 是文件总大小。 */
export function planFragmentedPrefix(data: Uint8Array, total: number): FragmentPlan {
  const plain = { fragmented: false, cut: 0, need: 0 };
  const undecided = (need: number) => need <= Math.min(total, MOOV_LIMIT + 1024) ? { fragmented: false, cut: 0, need, undecided: true } : plain;
  // split：确定要拼小视频；mdats：moov 之后见到的 mdat 个数（还没确定时用来判断）。
  let offset = 0, moov = false, split = false, mdats = 0, cut = 0;
  while (offset < total) {
    const box = boxAt(data, offset, total, total);
    if (box === "invalid") return plain;
    if (!box) {
      if (!moov) return plain;
      return split ? { fragmented: true, cut, need: Math.min(total, offset + 16) } : undecided(Math.min(total, offset + 16));
    }
    const end = offset + box.size;
    if (!moov) {
      // mdat 在 moov 之前（索引在末尾）：不处理。
      if (box.type === "mdat" || box.type === "moof") return plain;
      if (box.type === "moov") {
        // moov 没读全：先读完再判断（太大的是普通 MP4 的完整索引）。
        if (end > data.length) return undecided(end + 16);
        for (let child = offset + box.header; child + 8 <= end;) {
          const inner = boxAt(data, child, end, end);
          if (!inner || inner === "invalid") return plain;
          if (inner.type === "mvex") { split = true; break; }
          child += inner.size;
        }
        moov = true;
      }
    } else if (!split) {
      if (box.type === "moof" || (box.type === "mdat" && mdats >= 1)) split = true;
      else if (box.type === "mdat") mdats++;
      else if (!FILLER.has(box.type)) return plain;
      // 第一块 mdat 一直到文件末尾：普通 MP4。
      if (!split && box.type === "mdat" && end >= total) return plain;
      if (!split) { offset = end; continue; }
      // 刚确定要拼：前面那个 mdat 已经完整，从这里起按拼接处理。
      cut = offset;
    }
    if (split && moov && offset >= cut) {
      if (end > data.length) return { fragmented: true, cut, need: end };
      if (box.type === "mdat") cut = end;
    }
    offset = end;
  }
  return split ? { fragmented: true, cut, need: total } : plain;
}

/** 诊断用：开头能看到的顶层 box 及大小，如「ftyp 32B, moov 1.2M(mvex), mdat 160M」。只含 box 类型与大小，不含内容。 */
export function describeLayout(data: Uint8Array, total: number): string {
  const size = (bytes: number) => bytes >= 1048576 ? (Math.round(bytes / 1048576 * 10) / 10) + "M" : bytes >= 1024 ? Math.round(bytes / 1024) + "K" : bytes + "B";
  const parts: string[] = [];
  let offset = 0;
  while (offset < total && parts.length < 8) {
    const box = boxAt(data, offset, total, total);
    if (!box) { parts.push("…"); break; }
    if (box === "invalid") { parts.push("无效"); break; }
    const type = /^[\x20-\x7e]{4}$/.test(box.type) ? box.type.trim() : "?";
    let note = "";
    if (box.type === "moov" && offset + box.size <= data.length) {
      for (let child = offset + box.header; child + 8 <= offset + box.size;) {
        const inner = boxAt(data, child, offset + box.size, offset + box.size);
        if (!inner || inner === "invalid") break;
        if (inner.type === "mvex") { note = "(mvex)"; break; }
        child += inner.size;
      }
    }
    parts.push(`${type} ${size(box.size)}${note}`);
    offset += box.size;
  }
  return parts.join(", ");
}
