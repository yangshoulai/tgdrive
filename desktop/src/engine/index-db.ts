// 本机文件引擎的索引（docs/desktop-client-design.md §7.3.4），使用 Node 自带的 node:sqlite，不需要原生模块。
// 敏感文字（路径、文件名、etag）只以密文或散列出现；块的写入与位图更新由调用方按「先写数据、再记位图」的顺序执行，
// 异常退出后以位图为准：位图里没有的块按缺失处理。
import { DatabaseSync } from "node:sqlite";

export type EntryState = "auto" | "pinned";
export type EntryRow = { id: string; size: number; blocks: number; bitmap: Buffer; present: number; bytes: number; info: Buffer; state: EntryState; used_at: number; rule: string | null };
/** 「始终保留」的规则：作用于路径（文件或文件夹），不随版本变化（§7.3.5）。 */
export type RuleRow = { hash: string; kind: "file" | "folder"; path: Buffer; created_at: number };
export type PathRow = { hash: string; etag: Buffer; entry: string; confirmed_at: number };

const SCHEMA = 1;

export class StoreIndex {
  private readonly db: DatabaseSync;
  private thumbBytes?: number;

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
      CREATE TABLE IF NOT EXISTS rules (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, path BLOB NOT NULL, created_at INTEGER NOT NULL);
      -- 封面（M2c）：按「路径 + etag + 规格 + 版本」长期保存，整张加密存在索引里；计入空间上限但最后淘汰。
      CREATE TABLE IF NOT EXISTS thumbs (hash TEXT PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER NOT NULL, used_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS thumbs_used ON thumbs(used_at);
      -- 目录记录（M2c）：每个文件夹第一页的列表，打开文件夹时先显示，断网时代替服务器返回。
      CREATE TABLE IF NOT EXISTS listings (hash TEXT PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER NOT NULL, saved_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS listings_saved ON listings(saved_at);
    `);
    // entries.rule：条目因哪条规则而「始终保留」（取消规则时据此降为「本机可用」）。
    const columns = (this.db.prepare("PRAGMA table_info(entries)").all() as { name: string }[]).map(column => column.name);
    if (!columns.includes("rule")) this.db.exec("ALTER TABLE entries ADD COLUMN rule TEXT; CREATE INDEX IF NOT EXISTS entries_rule ON entries(rule);");
    if (!this.meta("schema")) this.setMeta("schema", String(SCHEMA));
  }

  close() { this.db.close(); }

  meta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
  setMeta(key: string, value: string) { this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); }

  /** 清空全部条目与路径（层级密钥变化时）；数据文件由调用方删除。 */
  wipe() { this.db.exec("DELETE FROM entries; DELETE FROM paths; DELETE FROM rules; DELETE FROM thumbs; DELETE FROM listings;"); this.thumbBytes = 0; }

  entry(id: string): EntryRow | null {
    const row = this.db.prepare("SELECT * FROM entries WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? toEntry(row) : null;
  }

  /** 目录滚动只读状态，不传输整份位图和加密的文件信息。 */
  private statusQuery?: ReturnType<DatabaseSync["prepare"]>;
  status(id: string) {
    this.statusQuery ??= this.db.prepare("SELECT state,present,blocks FROM entries WHERE id=?");
    return this.statusQuery.get(id) as Pick<EntryRow, "state" | "present" | "blocks"> | undefined;
  }

  /** 按主键分段，不持有跨事件循环的 SQLite 读游标。每个条目只需一条已加密的路径。 */
  storageRows(after: string, limit: number) {
    return this.db.prepare(`SELECT id, size, bytes, state, present, blocks, used_at, info,
      (SELECT path FROM paths WHERE entry=entries.id LIMIT 1) AS path
      FROM entries WHERE id>? ORDER BY id LIMIT ?`).all(after, limit) as
      (Pick<EntryRow, "id" | "size" | "bytes" | "state" | "present" | "blocks" | "used_at"> & { info: Uint8Array; path: Uint8Array | null })[];
  }

  createEntry(id: string, size: number, blocks: number, info: Buffer, now = Date.now()) {
    this.db.prepare("INSERT OR IGNORE INTO entries(id,size,blocks,bitmap,info,created_at,used_at) VALUES(?,?,?,?,?,?,?)")
      .run(id, size, blocks, Buffer.alloc(Math.ceil(blocks / 8)), info, now, now);
  }

  /** 记下第 index 块已写入（数据已经落盘）；已有时不重复计数。仅当本次写入补齐整个副本时返回 true。 */
  markBlock(id: string, index: number, length: number): boolean {
    const row = this.entry(id);
    if (!row || index >= row.blocks || hasBit(row.bitmap, index)) return false;
    row.bitmap[index >> 3] |= 1 << (index & 7);
    this.db.prepare("UPDATE entries SET bitmap=?, present=present+1, bytes=bytes+? WHERE id=?").run(row.bitmap, length, id);
    return row.present + 1 === row.blocks;
  }

  /** 某块解密失败：从位图去掉，按缺失处理。 */
  clearBlock(id: string, index: number, length: number) {
    const row = this.entry(id);
    if (!row || !hasBit(row.bitmap, index)) return;
    row.bitmap[index >> 3] &= ~(1 << (index & 7));
    this.db.prepare("UPDATE entries SET bitmap=?, present=present-1, bytes=bytes-? WHERE id=?").run(row.bitmap, length, id);
  }

  touch(id: string, now = Date.now()) { this.db.prepare("UPDATE entries SET used_at=? WHERE id=?").run(now, id); }
  setState(id: string, state: EntryState, rule: string | null = null) { this.db.prepare("UPDATE entries SET state=?, rule=? WHERE id=?").run(state, state === "pinned" ? rule : null, id); }
  setInfo(id: string, info: Buffer) { this.db.prepare("UPDATE entries SET info=? WHERE id=?").run(info, id); }
  /** 取消规则：由它保留的条目降为「本机可用」。返回受影响的条目数。 */
  releaseRule(rule: string): number { return Number(this.db.prepare("UPDATE entries SET state='auto', rule=NULL WHERE rule=?").run(rule).changes); }
  /** 「始终保留」但还没补齐的条目（启动时继续下载）。 */
  pinnedIncomplete(): EntryRow[] { return (this.db.prepare("SELECT * FROM entries WHERE state='pinned' AND present<blocks").all() as Record<string, unknown>[]).map(toEntry); }
  allEntries(): EntryRow[] { return (this.db.prepare("SELECT * FROM entries").all() as Record<string, unknown>[]).map(toEntry); }
  /** 指向某个条目的路径（加密）。 */
  pathsOf(entry: string): Buffer[] { return (this.db.prepare("SELECT path FROM paths WHERE entry=?").all(entry) as { path: Uint8Array }[]).map(row => Buffer.from(row.path)); }

  /** 占用统计：按状态分组的字节数与条目数。 */
  stats(): { pinnedBytes: number; autoBytes: number; pinnedEntries: number; autoEntries: number; pendingBytes: number } {
    const rows = this.db.prepare("SELECT state, COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes, COALESCE(SUM(size-bytes),0) AS pending FROM entries GROUP BY state").all() as { state: string; n: number; bytes: number; pending: number }[];
    const pinned = rows.find(row => row.state === "pinned"), auto = rows.find(row => row.state === "auto");
    return { pinnedBytes: Number(pinned?.bytes ?? 0), autoBytes: Number(auto?.bytes ?? 0), pinnedEntries: Number(pinned?.n ?? 0), autoEntries: Number(auto?.n ?? 0), pendingBytes: Number(pinned?.pending ?? 0) };
  }

  entriesByRule(rule: string): EntryRow[] { return (this.db.prepare("SELECT * FROM entries WHERE rule=?").all(rule) as Record<string, unknown>[]).map(toEntry); }

  rules(): RuleRow[] {
    return (this.db.prepare("SELECT * FROM rules ORDER BY created_at").all() as Record<string, unknown>[])
      .map(row => ({ hash: String(row.hash), kind: row.kind === "folder" ? "folder" : "file", path: Buffer.from(row.path as Uint8Array), created_at: Number(row.created_at) }));
  }
  rule(hash: string): RuleRow | null {
    const row = this.db.prepare("SELECT * FROM rules WHERE hash=?").get(hash);
    return row ? { hash, kind: row.kind === "folder" ? "folder" : "file", path: Buffer.from(row.path as Uint8Array), created_at: Number(row.created_at) } : null;
  }
  addRule(hash: string, kind: "file" | "folder", path: Buffer, now: number) {
    this.db.prepare("INSERT INTO rules(hash,kind,path,created_at) VALUES(?,?,?,?) ON CONFLICT(hash) DO NOTHING").run(hash, kind, path, now);
  }
  removeRule(hash: string) { this.db.prepare("DELETE FROM rules WHERE hash=?").run(hash); }

  deleteEntry(id: string) {
    this.db.prepare("DELETE FROM entries WHERE id=?").run(id);
    this.db.prepare("DELETE FROM paths WHERE entry=?").run(id);
  }

  /** 全部占用：文件副本 + 封面 + 目录记录。 */
  totalBytes(): number {
    return this.fileBytes() + this.extraBytes();
  }
  fileBytes(): number {
    return Number((this.db.prepare("SELECT COALESCE(SUM(bytes),0) AS total FROM entries").get() as { total: number }).total);
  }
  /** 封面占用，与目录记录分开统计。 */
  coverBytes(): number {
    // 每个空间只有本实例写入。首次统计后按实际替换的字节更新，避免每一批封面都扫描整个 BLOB 表。
    this.thumbBytes ??= Number(this.db.prepare("SELECT COALESCE(SUM(bytes),0) AS total FROM thumbs").get()?.total ?? 0);
    return this.thumbBytes;
  }
  extraBytes(): number {
    const listings = (this.db.prepare("SELECT COALESCE(SUM(bytes),0) AS total FROM listings").get() as { total: number }).total;
    return this.coverBytes() + Number(listings);
  }

  cleanupBatch(kind: "covers" | "auto", after: string, before: number) {
    const sql = kind === "covers"
      ? "SELECT hash AS id FROM thumbs WHERE hash>? AND used_at<=? ORDER BY hash LIMIT 64"
      : "SELECT id FROM entries WHERE id>? AND used_at<=? AND state='auto' ORDER BY id LIMIT 64";
    return this.db.prepare(sql).all(after, before) as { id: string }[];
  }

  thumb(hash: string): Buffer | null {
    const row = this.db.prepare("SELECT data FROM thumbs WHERE hash=?").get(hash) as { data: Uint8Array } | undefined;
    return row ? Buffer.from(row.data) : null;
  }
  putThumb(hash: string, data: Buffer, now: number) {
    const old = this.thumbBytes === undefined ? 0 : Number(this.db.prepare("SELECT bytes FROM thumbs WHERE hash=?").get(hash)?.bytes ?? 0);
    this.db.prepare("INSERT INTO thumbs(hash,data,bytes,used_at) VALUES(?,?,?,?) ON CONFLICT(hash) DO UPDATE SET data=excluded.data, bytes=excluded.bytes, used_at=excluded.used_at").run(hash, data, data.length, now);
    if (this.thumbBytes !== undefined) this.thumbBytes += data.length - old;
  }
  touchThumb(hash: string, now: number) {
    // 同一分钟内滚回、切换视图和看图窗口复用时无需反复改写封面所在的数据页。
    this.db.prepare("UPDATE thumbs SET used_at=? WHERE hash=? AND used_at<=?").run(now, hash, now - 60_000);
  }
  deleteThumb(hash: string) {
    const deleted = this.db.prepare("DELETE FROM thumbs WHERE hash=? RETURNING bytes").get(hash);
    if (this.thumbBytes !== undefined && deleted) this.thumbBytes -= Number(deleted.bytes);
  }
  /** 最久没用的封面（淘汰时在文件之后）。 */
  oldestThumbs(limit: number): { hash: string; used_at: number; bytes: number }[] {
    return this.db.prepare("SELECT hash, used_at, bytes FROM thumbs ORDER BY used_at ASC LIMIT ?").all(limit)
      .map(row => ({ hash: String(row.hash), used_at: Number(row.used_at), bytes: Number(row.bytes) }));
  }

  listing(hash: string): Buffer | null {
    const row = this.db.prepare("SELECT data FROM listings WHERE hash=?").get(hash) as { data: Uint8Array } | undefined;
    return row ? Buffer.from(row.data) : null;
  }
  removeListing(hash: string) { this.db.prepare("DELETE FROM listings WHERE hash=?").run(hash); }
  /** 保存目录记录；最多保留 keep 个，超出时删除最早保存的。 */
  putListing(hash: string, data: Buffer, now: number, keep = 2000) {
    this.db.prepare("INSERT INTO listings(hash,data,bytes,saved_at) VALUES(?,?,?,?) ON CONFLICT(hash) DO UPDATE SET data=excluded.data, bytes=excluded.bytes, saved_at=excluded.saved_at").run(hash, data, data.length, now);
    this.db.prepare("DELETE FROM listings WHERE hash IN (SELECT hash FROM listings ORDER BY saved_at DESC LIMIT -1 OFFSET ?)").run(keep);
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
    state: row.state === "pinned" ? "pinned" : "auto", used_at: Number(row.used_at), rule: row.rule == null ? null : String(row.rule),
  };
}
