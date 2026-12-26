/** 网格视图补取文件夹封面：列表视图读取目录时不带封面，切到网格后按批读取（files.tsx）。 */
import type { FileItem } from "../api";

export type FolderPreviews = Record<string, FileItem[]>;
/** 与服务端 /folders/previews 的单次上限一致。 */
const BATCH = 200;
const RETRY_DELAYS = [1000, 4000];

/** 下一批还没有读取过封面的文件夹；读取过但没有封面的是空数组，不会重复读取。 */
export const missingFolderPreviews = (folders: string[], previews: FolderPreviews) => {
  const missing: string[] = [];
  for (const path of folders) {
    if (Object.prototype.hasOwnProperty.call(previews, path)) continue;
    if (missing.push(path) === BATCH) break;
  }
  return missing;
};

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done);
});

/** 读取一批封面。网络错误与服务器繁忙时重试两次；取消、无权限或重试后仍失败返回 null，刷新目录时会再读取。 */
export async function loadFolderPreviews(paths: string[], read: (paths: string[], signal: AbortSignal) => Promise<{ folder_previews: FolderPreviews }>,
  signal: AbortSignal, delays = RETRY_DELAYS): Promise<FolderPreviews | null> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    try {
      const { folder_previews } = await read(paths, signal);
      // 每个请求过的文件夹都要有结果，否则会被当成缺失反复读取。
      return Object.fromEntries(paths.map(path => [path, folder_previews[path] ?? []]));
    } catch (reason) {
      const status = (reason as { status?: number } | null)?.status ?? 0;
      if (signal.aborted || attempt >= delays.length || status >= 400 && status < 500 && status !== 429) return null;
      await pause(delays[attempt], signal);
    }
  }
  return null;
}
