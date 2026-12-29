// 在线程之间按块借用本机文件：一边保管打开的副本，另一边逐块读取，读完归还。内容不整份搬运。
import type { LocalCopy } from "../transfer/downloads.js";
import type { Channel } from "./channel.js";

type Held = { id: number; size: number; blocks: number };

/** 出借的一方。对应 borrow 发来的 copy、read、releaseCopy 三种请求。 */
export class Copies {
  private next = 0;
  private closed = false;
  private readonly held = new Map<number, LocalCopy>();

  lend(copy: LocalCopy | null | undefined): Held | null {
    if (!copy) return null;
    if (this.closed) { copy.release(); return null; }
    const id = ++this.next;
    this.held.set(id, copy);
    return { id, size: copy.size, blocks: copy.blocks };
  }
  read(id: number, index: number): Promise<Buffer | null> | null { return this.held.get(id)?.read(index) ?? null; }
  release(id: number) { this.held.get(id)?.release(); this.held.delete(id); }
  /** 对方已经停止：归还全部副本，之后不再出借。 */
  close() { this.closed = true; this.clear(); }
  clear() { for (const id of [...this.held.keys()]) this.release(id); }
}

/** 借用的一方。没有可用的副本时返回 null；读取中途失效时 read 返回 null。 */
export async function borrow(rpc: Channel, ...args: unknown[]): Promise<LocalCopy | null> {
  const copy = await rpc.call<Held | null>("copy", args);
  if (!copy) return null;
  return {
    size: copy.size, blocks: copy.blocks,
    read: async index => {
      const bytes = await rpc.call<Uint8Array | null>("read", [copy.id, index]);
      return bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    release: () => rpc.notify("releaseCopy", copy.id),
  };
}
