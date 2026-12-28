// 本机文件引擎的密钥保管处（docs/desktop-client-design.md §7.3.3）：用 safeStorage 加密写入档案目录（macOS 钥匙串、Windows DPAPI）。
// 设备编号也在这里生成：每个档案一个，22 位以上 base64url，服务器据此派生这台设备的层级密钥。
import { safeStorage } from "electron";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Vault } from "./engine/keys.js";
import { atomicWrite, type Protection } from "./open-storage.js";
import { TierKeys } from "./engine/crypto.js";
import { checkFile } from "./local-paths.js";
import { replace } from "./replace.js";

/** 本机编辑草稿必须能跨退出登录恢复，且不能降级为明文或 Linux 的固定密码。 */
export async function editProtection(accountDir: string): Promise<Protection> {
  const file = path.join(accountDir, "opens.key");
  if (!await safeStorage.isAsyncEncryptionAvailable() ||
      (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text"))
    throw new Error("系统安全存储不可用");
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing) checkFile(file);
  const wrapped = existing ? fs.readFileSync(file) : await safeStorage.encryptStringAsync(randomBytes(32).toString("base64"));
  const keys = new TierKeys(Buffer.from((await safeStorage.decryptStringAsync(wrapped)).result, "base64"));
  // 首次打开文件才落盘。密钥只由系统安全存储封装，写入后复用内存中的账号密钥。
  let saved = Boolean(existing);
  return {
    seal(text) {
      if (!saved) {
        if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error("本机编辑密钥已改变");
        atomicWrite(file, wrapped);
        saved = true;
      }
      checkFile(file);
      if (!fs.readFileSync(file).equals(wrapped)) throw new Error("本机编辑密钥已改变");
      return keys.seal(text);
    },
    open: data => keys.open(data),
  };
}

export function fileVault(file: string): Vault {
  return {
    async load() {
      try {
        const raw = await fs.promises.readFile(file);
        return await safeStorage.isAsyncEncryptionAvailable() ? (await safeStorage.decryptStringAsync(raw)).result : raw.toString("utf8");
      } catch {
        return null;
      }
    },
    async save(text) {
      if (text === null) { await fs.promises.rm(file, { force: true }); return; }
      const data = await safeStorage.isAsyncEncryptionAvailable() ? await safeStorage.encryptStringAsync(text) : Buffer.from(text, "utf8");
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file + ".tmp", data, { mode: 0o600 });
      await replace(file + ".tmp", file);
    },
  };
}

export function deviceId(file: string): string {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{22,64}$/.test(value)) return value;
  } catch { /* 第一次启动 */ }
  const value = randomBytes(24).toString("base64url");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
  return value;
}
