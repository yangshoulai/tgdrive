// 同步目录的数量与位置限制（docs/folder-sync-design.md §10）。
import path from "node:path";
import type { Mode } from "./types.js";

export const MAX_PAIRS = 5;
export type Pair = { id: string; local: string; remote: string; mode: Mode; propagateDeletes: boolean; rules: string[] | null; gitignore: boolean };

const lib = (platform: NodeJS.Platform) => platform === "win32" ? path.win32 : path.posix;
const fold = (value: string, platform: NodeJS.Platform) => platform === "linux" ? lib(platform).resolve(value) : lib(platform).resolve(value).toLowerCase().normalize("NFC");
const within = (parent: string, child: string, sep: string) => parent === child || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
/** 两个本机文件夹相同，或一个在另一个里面。 */
export function overlaps(a: string, b: string, platform: NodeJS.Platform = process.platform) {
  const x = fold(a, platform), y = fold(b, platform), { sep } = lib(platform);
  return within(x, y, sep) || within(y, x, sep);
}

/** 返回不能添加的原因；可以添加时为 null。protectedPaths 是不能同步的位置：应用数据、系统目录等。 */
export function checkPair(existing: Pick<Pair, "local" | "remote">[], next: Pick<Pair, "local" | "remote">, protectedPaths: string[], home: string, platform: NodeJS.Platform = process.platform): string | null {
  const { isAbsolute, parse, sep } = lib(platform), inside = (parent: string, child: string) => within(parent, child, sep);
  if (existing.length >= MAX_PAIRS) return `最多同步 ${MAX_PAIRS} 个文件夹`;
  const local = fold(next.local, platform);
  if (!isAbsolute(next.local) || local === parse(local).root) return "不能同步整个磁盘";
  if (inside(local, fold(home, platform))) return "不能同步整个用户文件夹";
  if (protectedPaths.some(item => overlaps(local, item, platform))) return "不能同步系统或应用的文件夹";
  if (existing.some(item => overlaps(item.local, local, platform))) return "这个文件夹与已同步的文件夹重叠";
  const remote = next.remote.endsWith("/") ? next.remote : next.remote + "/";
  if (remote === "/" || remote.startsWith("/")) return "请选择云端文件夹";
  if (remote.startsWith(".tgdrive/")) return "不能同步私密空间";
  if (existing.some(item => item.remote.startsWith(remote) || remote.startsWith(item.remote))) return "这个云端文件夹与已同步的文件夹重叠";
  return null;
}
