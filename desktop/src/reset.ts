/**
 * 重置应用时要删除的本机数据（docs/desktop-client-design.md「重置应用」）。不依赖 Electron，便于用临时目录测试。
 *
 * 按名称逐项删除，不清空整个目录：TESSERA_DESKTOP_PROFILE 可以指向任意文件夹，里面可能有用户自己的文件。
 * 新增写进应用数据目录的内容时要加到这里。`Local State` 不删：Windows 的系统加密密钥在里面，本次启动已经读入，
 * 删掉后新保存的登录状态下次可能无法解开；它不含账号、文件或索引内容。
 */
import fs from "node:fs";
import path from "node:path";

/** 应用自己的数据：账号（含索引、传输记录、草稿）、本机副本、本机打开、模型与下载组件、浏览器分区、日志、设置。 */
const APP = ["profiles", "storage", "open", "tools", "Partitions", "logs", "settings.json", "settings.json.tmp"];
/** Chromium 的缓存与站点数据。 */
const BROWSER = ["Cache", "Code Cache", "GPUCache", "GPUPersistentCache", "ShaderCache", "GrShaderCache", "GraphiteDawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "blob_storage", "Local Storage", "Session Storage", "IndexedDB", "Service Worker", "WebStorage", "Shared Dictionary", "Extension State", "Network",
  "Network Persistent State", "Cookies", "Cookies-journal", "DIPS", "DIPS-wal", "DIPS-shm", "Trust Tokens", "Trust Tokens-journal",
  "declarative_performance_observer.db", "declarative_performance_observer.db-journal"];

/** 删除本机数据，返回没能删掉的路径。storage 是用户换过的本机存储位置，updates 是自动更新的下载目录。 */
export function wipeAppData(userData: string, { storage = null, updates = null }: { storage?: string | null; updates?: string | null } = {}): string[] {
  const targets = [...APP, ...BROWSER].map(name => path.join(userData, name));
  // 换过存储位置时，数据在所选文件夹下应用自己建的「Tessera Storage」里；其他名称可能是用户的文件夹，不删。
  if (storage && path.basename(storage) === "Tessera Storage") targets.push(storage);
  if (updates && path.basename(updates) === "tessera-desktop-updater") targets.push(updates);
  const left: string[] = [];
  for (const target of targets) {
    // 上一个进程可能刚退出，Windows 上文件会短暂占用，稍等重试。
    try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); }
    catch { left.push(target); }
  }
  return left;
}
