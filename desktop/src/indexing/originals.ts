// 智能索引读取原件（docs/smart-index-design.md §35）：先用加密的本机副本，没有时用同步文件夹里的同一版本，都没有才由调用方决定是否下载。
// 不依赖 Electron，也不写入任何文件；同步文件夹的路径只留在主进程，不交给索引线程和页面，不写日志。
import fs from "node:fs";
import { BLOCK_SIZE } from "../engine/crypto.js";
import type { LocalStore } from "../store.js";
import { sameStamp } from "../sync/types.js";
import type { Located, Wanted } from "../sync/host.js";
import type { LocalCopy } from "../transfer/downloads.js";

/** 整份读进内存分析的本机文件上限。更大的文档按块读取，见 worker.ts 的 streamed。 */
export const READ_LIMIT = 64 * 1024 ** 2;
/** 知识库自动下载到内存里分析的单个文件上限。 */
export const DOWNLOAD_LIMIT = READ_LIMIT;
/** 下载时限按大小放宽：32 MiB 以内 3 分钟，64 MiB 6 分钟。AbortSignal.timeout 只接受整数。 */
export const downloadTimeout = (size: number) => Math.max(180_000, Math.ceil(size / DOWNLOAD_LIMIT * 360_000));
/** 不超过这个大小的文档整份交给解析窗口，更大的由解析窗口按块读取。 */
export const WHOLE_LIMIT = 32 * 1024 ** 2;
export type Original = Wanted & { kind?: string; grid?: string | null; original?: boolean };
type Store = Pick<LocalStore, "indexInput" | "indexProbe" | "localCopy">;

/** 同步文件夹里的一个文件。每次读取都重新打开并核对，不长时间占用文件；中途被修改、替换或移走时返回 null。 */
export function syncedCopy(at: Located): LocalCopy {
  return {
    size: at.size, blocks: Math.ceil(at.size / BLOCK_SIZE), release: () => undefined,
    read: async index => {
      const start = index * BLOCK_SIZE, bytes = Buffer.alloc(Math.max(0, Math.min(BLOCK_SIZE, at.size - start)));
      let file: fs.promises.FileHandle | undefined;
      try {
        // 不跟随符号链接：同步只记录真正的文件。
        file = await fs.promises.open(at.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        for (let done = 0; done < bytes.length;) {
          const { bytesRead } = await file.read(bytes, done, bytes.length - done, start + done);
          if (!bytesRead) return null;
          done += bytesRead;
        }
        const now = await file.stat();
        return now.isFile() && sameStamp(at, { size: now.size, mtime: now.mtimeMs, ctime: now.ctimeMs }) ? bytes : null;
      } catch { return null; } finally { await file?.close().catch(() => undefined); }
    },
  };
}

export class Originals {
  constructor(private readonly store: Store, private readonly namespace: string, private readonly synced: (files: Wanted[]) => Promise<(Located | null)[]>) {}

  /** 同步没有开启、正在停止时按没有处理。 */
  private async locate(files: Wanted[]): Promise<(Located | null)[]> {
    const list = files.map(({ key, size, etag }) => ({ key, size, etag }));
    return list.length ? await this.synced(list).catch(() => []) : [];
  }

  /** 哪些文件现在就能分析，不读内容。 */
  async probe(files: Original[]): Promise<boolean[]> {
    const out: boolean[] = [];
    for (let i = 0; i < files.length; i += 500) {
      const batch = files.slice(i, i + 500), found = await this.store.indexProbe(this.namespace, batch);
      const missing = batch.flatMap((_, n) => found[n] ? [] : [n]), here = await this.locate(missing.map(n => batch[n]!));
      missing.forEach((n, at) => { if (here[at]) found[n] = true; });
      out.push(...found);
    }
    return out;
  }

  /** 整份内容。图片特征可以用已保存的网格图，需要原图时传 original。 */
  async bytes(file: Original, original: boolean): Promise<Uint8Array | null> {
    const stored = await this.store.indexInput(this.namespace, file as Parameters<Store["indexInput"]>[1], false, original);
    if (stored instanceof Uint8Array) return stored;
    const [at] = await this.locate([file]);
    if (!at) return null;
    if (at.size > READ_LIMIT) throw new Error("文件超过本机分析上限");
    const copy = syncedCopy(at), out = Buffer.alloc(at.size);
    for (let i = 0; i < copy.blocks; i++) {
      const block = await copy.read(i);
      if (!block) return null;
      out.set(block, i * BLOCK_SIZE);
    }
    return out;
  }

  /** 按块读取，不限大小。mapped：加密副本必须是这个路径保存下来的，而不只是内容相同。 */
  async copy(file: Original, mapped: boolean): Promise<LocalCopy | null> {
    const stored = !mapped || await this.store.indexInput(this.namespace, file as Parameters<Store["indexInput"]>[1], true, true) ? await this.store.localCopy(file.etag) : null;
    if (stored) return stored;
    const [at] = await this.locate([file]);
    return at ? syncedCopy(at) : null;
  }
}
