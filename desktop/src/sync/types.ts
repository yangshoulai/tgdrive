// 文件夹同步（docs/folder-sync-design.md）的公共类型。本目录不依赖 Electron，废纸篓等由外壳注入。
//
// 路径一律是相对同步根目录的 NFC 形式，用 / 分隔；文件夹以 / 结尾，与同名文件是两个不同的键。

export type Mode = "two-way" | "upload-only";

/** 一眼判断文件有没有动过；任何一项不同就重新计算内容指纹。 */
export type Stamp = { size: number; mtime: number; ctime: number };
/** real 是磁盘上的实际写法（NTFS 区分 Unicode 规范形式）。 */
export type LocalEntry = Stamp & { real: string };
export type RemoteEntry = { size: number; etag: string; fingerprint: string | null; modified: number };
/** 上次确认两边一致时的样子。origin 为 down 表示内容由别处写入，覆盖它时服务器必须保留旧版本。 */
export type BaseEntry = Stamp & { etag: string; fingerprint: string; origin: "up" | "down" };

export type Issue = { path: string; kind: "busy" | "name" | "case" | "unreadable" | "special" | "changing" | "failed" | "not-empty"; message: string };

/** 整个目录需要停下来等待处理，不是单个文件的问题。 */
export type PauseReason = "root" | "remote-root" | "account" | "offline" | "login" | "disk" | "too-many" | "server";
export class Pause extends Error {
  constructor(readonly reason: PauseReason, message: string) { super(message); this.name = "Pause"; }
}
/** 执行期间两边又有变化：放弃这一步，下一轮重新对比。 */
export class Stale extends Error { constructor(message = "文件刚刚又有变化") { super(message); this.name = "Stale"; } }
/** 这一步做不了，稍后重试；不影响其他文件。 */
export class Blocked extends Error {
  constructor(readonly kind: Issue["kind"], message: string) { super(message); this.name = "Blocked"; }
}

export const isDir = (key: string) => key.endsWith("/");
export const parentOf = (key: string) => key.slice(0, key.replace(/\/$/, "").lastIndexOf("/") + 1);
export function ancestors(key: string): string[] {
  const out: string[] = [];
  for (let at = parentOf(key); at; at = parentOf(at)) out.push(at);
  return out;
}
export const sameStamp = (a: Stamp, b: Stamp) => a.size === b.size && a.mtime === b.mtime && a.ctime === b.ctime;
/** 内容是否相同；服务器没有指纹（旧文件、部分 S3 上传）时为 null，需要下载后才知道。 */
export function sameContent(a: { size: number; fingerprint: string | null }, b: { size: number; fingerprint: string | null }): boolean | null {
  if (a.size !== b.size) return false;
  if (a.size === 0) return true;
  return a.fingerprint && b.fingerprint ? a.fingerprint === b.fingerprint : null;
}
