// 本机文件引擎的密钥保管处（docs/desktop-client-design.md §7.3.3）：用 safeStorage 加密写入档案目录（macOS 钥匙串、Windows DPAPI）。
// 设备编号也在这里生成：每个档案一个，22 位以上 base64url，服务器据此派生这台设备的层级密钥。
import { safeStorage } from "electron";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Vault } from "./engine/keys.js";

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
      await fs.promises.rename(file + ".tmp", file);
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
