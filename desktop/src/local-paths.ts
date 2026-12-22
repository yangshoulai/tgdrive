import fs from "node:fs";
import path from "node:path";

// 根由应用配置或系统选择器给出。其下每一级都不能经符号链接或 Windows 目录联接跳到别处。
export function directoryUnder(root: string, dir: string, create = false) {
  const relative = path.relative(root, dir);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) throw new Error("目录超出允许范围");
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat && create) { fs.mkdirSync(current, { mode: 0o700 }); stat = fs.lstatSync(current); }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error("目录不能是符号链接或文件");
  }
}

/** 跟踪任务实际创建的文件。仅路径相同不足以证明是原来的文件。 */
export function fileIdentity(stat: fs.BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("只能使用独立的普通文件");
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

export function checkFile(file: string, expected?: string) {
  const id = fileIdentity(fs.lstatSync(file, { bigint: true }));
  if (expected !== undefined && id !== expected) throw new Error("临时文件已被替换，请重新下载");
  return id;
}

export async function openExisting(file: string, flags: number, expected = checkFile(file)) {
  const handle = await fs.promises.open(file, flags | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (fileIdentity(await handle.stat({ bigint: true })) !== expected) throw new Error("文件已被替换");
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

/** 删除文件。Windows 上刚停下的进程或线程可能还占用着文件，稍等再试，最多约 5 秒。 */
export async function removeFile(file: string) {
  for (let i = 0; ; i++) {
    try { await fs.promises.rm(file, { force: true }); return; }
    catch (error) {
      if (i >= 50 || !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
