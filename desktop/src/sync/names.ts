// 冲突命名与跨平台文件名（docs/folder-sync-design.md §5、§8.5）。
import { isDir } from "./types.js";

const MAX_BYTES = 240;
const two = (value: number) => String(value).padStart(2, "0");
/** 时间里有点号，必须先认出整个标记再拆扩展名，否则没有扩展名的文件会认错。 */
const COPY = /^(.+) \(冲突 \d{4}-\d\d-\d\d \d\d\.\d\d\)(?: \(\d+\))?(\.[^.]*)?$/s;
const original = (name: string) => { const match = COPY.exec(name); return match ? match[1] + (match[2] ?? "") : name; };

function split(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

/** `报告.docx` → `报告 (冲突 2026-12-24 15.30).docx`；taken 已占用时加序号。对冲突副本不再套一层。 */
export function conflictName(path: string, at: number, taken: (path: string) => boolean): string {
  const slash = path.lastIndexOf("/") + 1, [raw, extension] = split(original(path.slice(slash)));
  const date = new Date(at);
  const tag = ` (冲突 ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}.${two(date.getMinutes())})`;
  let stem = raw;
  while (stem.length > 1 && Buffer.byteLength(stem + tag + extension) > MAX_BYTES) stem = [...stem].slice(0, -1).join("");
  for (let n = 1; ; n++) {
    const target = path.slice(0, slash) + stem + tag + (n > 1 ? ` (${n})` : "") + extension;
    if (!taken(target)) return target;
  }
}

/** other 是不是 path 的冲突副本：重做一次冲突处理时，已有内容相同的副本就不再新建。 */
export function isConflictCopy(path: string, other: string): boolean {
  const cut = (value: string) => { const at = value.lastIndexOf("/") + 1; return [value.slice(0, at), value.slice(at)]; };
  const [folder, name] = cut(path), [otherFolder, otherName] = cut(other);
  // 两台电脑可能同时产生同名副本：文件自己不算自己的副本，否则会以为已经存好而直接覆盖。
  return other !== path && folder === otherFolder && COPY.test(otherName) && original(otherName) === original(name);
}

/** 不能写到这台电脑上的名称，返回原因。 */
export function unsupportedName(path: string, platform: NodeJS.Platform): string | null {
  for (const part of path.replace(/\/$/, "").split("/")) {
    if (!part || part === "." || part === ".." || part.includes("\0")) return "文件名不正确";
    if (Buffer.byteLength(part) > 255 || part.length > 255) return "文件名太长";
    if (platform !== "win32") continue;
    if (/[<>:"\\|?*\u0000-\u001f]/.test(part)) return "文件名含有 Windows 不支持的字符";
    if (/[. ]$/.test(part)) return "Windows 文件名不能以空格或点结尾";
    if (/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)) return "这个名称被 Windows 保留";
  }
  return null;
}

const fold = (path: string) => path.toLowerCase().normalize("NFC");
/** 只有大小写不同的路径：返回不能写入本机的那些。已经在本机上的一份优先。 */
export function caseClashes(local: Iterable<string>, incoming: Iterable<string>): Map<string, string> {
  const seen = new Map<string, string>(), out = new Map<string, string>();
  const bare = (path: string) => fold(isDir(path) ? path.slice(0, -1) : path);
  for (const path of local) seen.set(bare(path) + (isDir(path) ? "/" : ""), path);
  for (const path of incoming) {
    const key = bare(path) + (isDir(path) ? "/" : ""), other = seen.get(key);
    if (other === undefined) seen.set(key, path);
    else if (other !== path) out.set(path, other);
  }
  return out;
}
