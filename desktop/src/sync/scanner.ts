// 读取本机目录：只看文件信息，不读内容。读不到的位置记下来，那里这一轮不产生任何动作（§7）。
import fs from "node:fs";
import path from "node:path";
import { Ignore, WORK } from "./ignore.js";
import { Pause, type Issue, type LocalEntry } from "./types.js";

const PARALLEL = 32;

export type Scan = {
  files: Map<string, LocalEntry>;
  /** 文件夹 → 磁盘上的实际写法。 */
  dirs: Map<string, string>;
  /** 读不到、或不是普通文件的位置。 */
  blocked: Map<string, Issue>;
  ignored: number;
  /** 预览用的忽略清单，避免为几十万条规则占用内存。 */
  ignoredPaths: string[];
};
export type ScanOptions = { root: string; ignore: Ignore; gitignore: boolean; maxFiles: number; signal?: AbortSignal };

export async function scan({ root, ignore, gitignore, maxFiles, signal }: ScanOptions): Promise<Scan> {
  const out: Scan = { files: new Map(), dirs: new Map(), blocked: new Map(), ignored: 0, ignoredPaths: [] };
  const queue: { key: string; real: string }[] = [{ key: "", real: "" }];
  const block = (key: string, kind: Issue["kind"], message: string) => out.blocked.set(key, { path: key, kind, message });
  while (queue.length) {
    signal?.throwIfAborted();
    const { key: folder, real } = queue.pop()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(path.join(root, real), { withFileTypes: true }); } catch {
      if (!folder) throw new Pause("root", "读不到这个文件夹，请检查磁盘是否已连接");
      // 包括刚刚被删掉的情况：等下一轮确认，不在这一轮推断删除。
      block(folder, "unreadable", "没有权限读取这个文件夹"); continue;
    }
    if (gitignore && entries.some(entry => entry.name === ".gitignore" && entry.isFile())) {
      try { ignore.add(folder, await fs.promises.readFile(path.join(root, real, ".gitignore"), "utf8")); } catch {
        // 不知道该忽略哪些，就先不动这个文件夹。
        if (!folder) throw new Pause("root", "读不到 .gitignore");
        block(folder, "unreadable", "读不到 .gitignore"); continue;
      }
    }
    const pending: { key: string; real: string }[] = [];
    for (const entry of entries) {
      if (!folder && entry.name === WORK) continue;
      const directory = entry.isDirectory(), key = folder + entry.name.normalize("NFC") + (directory ? "/" : ""), joined = real ? path.join(real, entry.name) : entry.name;
      // 写法相同就共用一个字符串：十万个文件时能省下不少内存。
      const at = joined === key ? key : joined;
      if (ignore.ignored(key)) { out.ignored++; if (out.ignoredPaths.length < 500) out.ignoredPaths.push(key); continue; }
      if (out.files.has(key) || out.dirs.has(key) || pending.some(item => item.key === key && item.real !== at)) { block(key, "name", "有两个写法几乎相同的名称"); continue; }
      if (directory) { out.dirs.set(key, at); queue.push({ key, real: at }); }
      else if (entry.isFile()) pending.push({ key, real: at });
      else block(key, "special", entry.isSymbolicLink() ? "不同步符号链接" : "不是普通文件");
    }
    for (let i = 0; i < pending.length; i += PARALLEL) {
      await Promise.all(pending.slice(i, i + PARALLEL).map(async item => {
        try {
          const stat = await fs.promises.lstat(path.join(root, item.real));
          if (stat.isFile()) out.files.set(item.key, { size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs, real: item.real });
          else block(item.key, "special", "不是普通文件");
        } catch { block(item.key, "unreadable", "读不到这个文件"); }
      }));
      if (out.files.size > maxFiles) throw new Pause("too-many", `文件超过 ${maxFiles.toLocaleString("zh-CN")} 个，请选择更小的文件夹或添加忽略规则`);
    }
  }
  return out;
}
