import fs from "node:fs";

/**
 * 用写好的临时文件替换正式文件。Windows 上刚写完的文件常被杀毒软件或索引服务短暂打开，这时改名会报 EPERM，
 * 稍等就好；不重试的话设置、账号、待同步队列等会丢掉这次改动。其他系统上这些错误是真的没有权限，直接报出来。
 */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
/** 逐次放宽等待，合计约 1.5 秒。 */
const WAITS = [10, 20, 40, 80, 150, 300, 400, 500];
const busy = (error: unknown, platform: string) => platform === "win32" && BUSY.has((error as NodeJS.ErrnoException).code ?? "");

export async function replace(from: string, to: string, platform: string = process.platform) {
  for (let i = 0; ; i++) {
    try { return await fs.promises.rename(from, to); }
    catch (error) { if (i >= WAITS.length || !busy(error, platform)) throw error; }
    await new Promise(resolve => setTimeout(resolve, WAITS[i]));
  }
}
/** 同步版本，只用于很小的状态文件：等待期间会停住当前线程。 */
export function replaceSync(from: string, to: string, platform: string = process.platform) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); }
    catch (error) { if (i >= WAITS.length || !busy(error, platform)) throw error; }
    Atomics.wait(cell, 0, 0, WAITS[i]);
  }
}
