// 本机文件引擎的索引（docs/desktop-client-design.md §7.3.4），使用 Node 自带的 node:sqlite，不需要原生模块。
// 敏感文字（路径、文件名、etag）只以密文或散列出现；块的写入与位图更新由调用方按「先写数据、再记位图」的顺序执行，
// 异常退出后以位图为准：位图里没有的块按缺失处理。
import { DatabaseSync } from "node:sqlite";

export type EntryState = "auto" | "pinned";
export type EntryRow = { id: string; size: number; blocks: number; bitmap: Buffer; present: number; bytes: number; info: Buffer; state: EntryState; used_at: number };
export type PathRow = { hash: string; etag: Buffer; entry: string; confirmed_at: number };

const SCHEMA = 1;

export class StoreIndex {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY, size INTEGER NOT NULL, blocks INTEGER NOT NULL, bitmap BLOB NOT NULL,
        present INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, info BLOB NOT NULL,
        state TEXT NOT NULL DEFAULT 'auto', created_at INTEGER NOT NULL, used_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_used ON entries(state, used_at);
      CREATE TABLE IF NOT EXISTS paths (hash TEXT PRIMARY KEY, path BLOB NOT NULL, etag BLOB NOT NULL, entry TEXT NOT NULL, confirmed_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS paths_entry ON paths(entry);
    `);
    if (!this.meta("schema")) this.setMeta("schema", String(SCHEMA));
  }

  close() { this.db.close(); }

  meta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
  setMeta(key: string, value: string) { this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); }

  /** 清空全部条目与路径（层级密钥变化时）；数据文件由调用方删除。 */
  wipe() { this.db.exec("DELETE FROM entries; DELETE FROM paths;"); }

  entry(id: string): EntryRow | null {
    const row = this.db.prepare("SELECT * FROM entries WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? toEntry(row) : null;
  }

  createEntry(id: string, size: number, blocks: number, info: Buffer, now = Date.now()) {
    this.db.prepare("INSERT OR IGNORE INTO entries(id,size,blocks,bitmap,info,created_at,used_at) VALUES(?,?,?,?,?,?,?)")
      .run(id, size, blocks, Buffer.alloc(Math.ceil(blocks / 8)), info, now, now);
  }

  /** 记下第 index 块已写入（数据已经落盘）；已有时不重复计数。返回是否新增。 */
  markBlock(id: string, index: number, length: number): boolean {
    const row = this.entry(id);
    if (!row || index >= row.blocks || hasBit(row.bitmap, index)) return false;
    row.bitmap[index >> 3] |= 1 << (index & 7);
    this.db.prepare("UPDATE entries SET bitmap=?, present=present+1, bytes=bytes+? WHERE id=?").run(row.bitmap, length, id);
    return true;
  }

  /** 某块解密失败：从位图去掉，按缺失处理。 */
  clearBlock(id: string, index: number, length: number) {
    const row = this.entry(id);
    if (!row || !hasBit(row.bitmap, index)) return;
    row.bitmap[index >> 3] &= ~(1 << (index & 7));
    this.db.prepare("UPDATE entries SET bitmap=?, present=present-1, bytes=bytes-? WHERE id=?").run(row.bitmap, length, id);
  }

  touch(id: string, now = Date.now()) { this.db.prepare("UPDATE entries SET used_at=? WHERE id=?").run(now, id); }
  setState(id: string, state: EntryState) { this.db.prepare("UPDATE entries SET state=? WHERE id=?").run(state, id); }

  deleteEntry(id: string) {
    this.db.prepare("DELETE FROM entries WHERE id=?").run(id);
    this.db.prepare("DELETE FROM paths WHERE entry=?").run(id);
  }

  totalBytes(): number {
    return Number((this.db.prepare("SELECT COALESCE(SUM(bytes),0) AS total FROM entries").get() as { total: number }).total);
  }

  /** 淘汰候选：只取「本机可用」，最久没用的在前。 */
  evictable(limit = 50): EntryRow[] {
    return (this.db.prepare("SELECT * FROM entries WHERE state='auto' ORDER BY used_at ASC LIMIT ?").all(limit) as Record<string, unknown>[]).map(toEntry);
  }

  path(hash: string): PathRow | null {
    const row = this.db.prepare("SELECT hash, etag, entry, confirmed_at FROM paths WHERE hash=?").get(hash) as Record<string, unknown> | undefined;
    return row ? { hash: String(row.hash), etag: Buffer.from(row.etag as Uint8Array), entry: String(row.entry), confirmed_at: Number(row.confirmed_at) } : null;
  }

  setPath(hash: string, path: Buffer, etag: Buffer, entry: string, confirmedAt: number) {
    this.db.prepare("INSERT INTO paths(hash,path,etag,entry,confirmed_at) VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET path=excluded.path, etag=excluded.etag, entry=excluded.entry, confirmed_at=excluded.confirmed_at")
      .run(hash, path, etag, entry, confirmedAt);
  }

  confirmPath(hash: string, at: number) { this.db.prepare("UPDATE paths SET confirmed_at=? WHERE hash=?").run(at, hash); }
  forgetPath(hash: string) { this.db.prepare("DELETE FROM paths WHERE hash=?").run(hash); }
}

export const hasBit = (bitmap: Uint8Array, index: number) => (bitmap[index >> 3] & (1 << (index & 7))) !== 0;

function toEntry(row: Record<string, unknown>): EntryRow {
  return {
    id: String(row.id), size: Number(row.size), blocks: Number(row.blocks), bitmap: Buffer.from(row.bitmap as Uint8Array),
    present: Number(row.present), bytes: Number(row.bytes), info: Buffer.from(row.info as Uint8Array),
    state: row.state === "pinned" ? "pinned" : "auto", used_at: Number(row.used_at),
  };
}
