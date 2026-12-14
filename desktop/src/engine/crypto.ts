// 本机文件引擎的加密（docs/desktop-client-design.md §7.3.3）。只依赖 node:crypto，不依赖 Electron，便于在 Node 中测试。
//
// - 层级密钥（tier key）：服务器 /cache/session 按「用户 ‖ 设备 ‖ 纪元 ‖ 密码哈希」下发，32 字节。
// - 条目编号 = HMAC(层级密钥, "id|" + etag)，磁盘上看不出 etag；条目密钥 = HKDF(层级密钥, "entry|" + etag)。
// - 块：AES-256-GCM，nonce 由块序号决定。同一版本的内容不变，同一块重复写入得到相同密文，不会出现 nonce 复用不同明文。
// - 索引里的敏感文字（路径、文件名）用 HKDF(层级密钥, "index") 加密，随机 nonce。
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

export const BLOCK_SIZE = 1024 * 1024;
export const TAG_SIZE = 16;
/** 每块在数据文件中占用的固定长度（密文 + 认证标签）。 */
export const SLOT_SIZE = BLOCK_SIZE + TAG_SIZE;

const b64url = (data: Buffer) => data.toString("base64url");

export class TierKeys {
  private readonly indexKey: Buffer;
  /** 指纹：索引里记录它，层级密钥变化（改密码、重置纪元）时据此清除旧副本。 */
  readonly fingerprint: string;

  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("层级密钥长度不正确");
    this.indexKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "tessera-desktop index", 32));
    this.fingerprint = b64url(this.hmac("fingerprint")).slice(0, 22);
  }

  private hmac(message: string) { return createHmac("sha256", this.key).update(message).digest(); }

  entryId(etag: string) { return b64url(this.hmac("id|" + etag)).slice(0, 32); }
  entryKey(etag: string) { return Buffer.from(hkdfSync("sha256", this.key, Buffer.alloc(0), "tessera-desktop entry|" + etag, 32)); }
  /** 路径查找用的散列：索引里不出现明文路径。 */
  pathHash(path: string) { return b64url(this.hmac("path|" + path)); }

  seal(text: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.indexKey, nonce);
    const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, body, cipher.getAuthTag()]);
  }

  /** 二进制内容（封面、目录记录）的加密：与 seal 相同的格式。 */
  sealData(plain: Uint8Array): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.indexKey, nonce);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([nonce, body, cipher.getAuthTag()]);
  }

  /** 解开 sealData 的结果；认证失败时返回 null。 */
  openData(data: Uint8Array): Buffer | null {
    try { return Buffer.from(this.openBuffer(data)); } catch { return null; }
  }

  private openBuffer(data: Uint8Array): Buffer {
    const buffer = Buffer.from(data);
    const decipher = createDecipheriv("aes-256-gcm", this.indexKey, buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(buffer.length - TAG_SIZE));
    return Buffer.concat([decipher.update(buffer.subarray(12, buffer.length - TAG_SIZE)), decipher.final()]);
  }

  open(data: Uint8Array): string {
    const buffer = Buffer.from(data);
    const decipher = createDecipheriv("aes-256-gcm", this.indexKey, buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(buffer.length - TAG_SIZE));
    return Buffer.concat([decipher.update(buffer.subarray(12, buffer.length - TAG_SIZE)), decipher.final()]).toString("utf8");
  }
}

function blockNonce(index: number) {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(0x74657373, 0); // "tess"
  nonce.writeBigUInt64BE(BigInt(index), 4);
  return nonce;
}

export function sealBlock(entryKey: Buffer, index: number, plain: Uint8Array): Buffer {
  const cipher = createCipheriv("aes-256-gcm", entryKey, blockNonce(index));
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** 解密一块；认证失败（损坏、密钥不对）时返回 null，由调用方按缺块处理并回源重取。 */
export function openBlock(entryKey: Buffer, index: number, sealed: Uint8Array): Buffer | null {
  if (sealed.length < TAG_SIZE) return null;
  const buffer = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  try {
    const decipher = createDecipheriv("aes-256-gcm", entryKey, blockNonce(index));
    decipher.setAuthTag(buffer.subarray(buffer.length - TAG_SIZE));
    const plain = decipher.update(buffer.subarray(0, buffer.length - TAG_SIZE));
    // GCM 通常在 update 时输出整块。仍须通过 final 验证标签后才能返回明文。
    const tail = decipher.final();
    return tail.length ? Buffer.concat([plain, tail]) : plain;
  } catch {
    return null;
  }
}
