// 每个同步目录一个 SQLite：基线、云端视图与游标、未完成的分段上传、冲突与最近删除。
// 基线只在一次操作得到确认后写入；丢了基线也不会误删，只会重新合并一次。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDir, type BaseEntry, type RemoteEntry } from "./types.js";

type Row = Record<string, unknown>;
const SCHEMA_VERSION = 1;
export type Upload = { id: string; part_size: number };
export type ActivityKind = "upload" | "download" | "trash-local" | "trash-remote" | "conflict" | "move";
export type Activity = { id: number; at: number; kind: ActivityKind; path: string; copy: string | null };
export type Conflict = { id: number; path: string; copy: string; at: number };

export class State {
  private readonly db: DatabaseSync;
  readonly base = new Map<string, BaseEntry>();
  readonly baseDirs = new Set<string>();
  readonly remote = new Map<string, RemoteEntry>();
  /** 云端有标记的文件夹；"" 是同步根目录自己。 */
  readonly remoteDirs = new Set<string>();

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = State.open(file);
    // 逐行读取，不先在内存里攒出全部行；相同的路径与版本共用字符串。
    for (const row of this.db.prepare("SELECT * FROM base").iterate() as Iterable<Row>) {
      const key = String(row.path);
      if (isDir(key)) this.baseDirs.add(key);
      else this.base.set(key, { size: Number(row.size), mtime: Number(row.mtime), ctime: Number(row.ctime), etag: String(row.etag),
        fingerprint: String(row.fingerprint), origin: row.origin === "down" ? "down" : "up" });
    }
    const names = new Map<string, string>();
    for (const key of this.base.keys()) names.set(key, key);
    for (const row of this.db.prepare("SELECT * FROM remote").iterate() as Iterable<Row>) {
      const raw = String(row.path), key = names.get(raw) ?? raw, base = this.base.get(key);
      const shared = (value: unknown, known: string | undefined) => { const text = String(value); return known === text ? known : text; };
      this.keepRemote(key, row.etag == null ? null : { size: Number(row.size), etag: shared(row.etag, base?.etag),
        fingerprint: row.fingerprint == null ? null : shared(row.fingerprint, base?.fingerprint), modified: Number(row.modified) });
    }
  }

  private static open(file: string): DatabaseSync {
    const connect = () => {
      const db = new DatabaseSync(file);
      try {
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
          CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS base(path TEXT PRIMARY KEY, size INTEGER, mtime REAL, ctime REAL, etag TEXT, fingerprint TEXT, origin TEXT) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS remote(path TEXT PRIMARY KEY, size INTEGER, etag TEXT, fingerprint TEXT, modified REAL) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS uploads(path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, upload_id TEXT NOT NULL, part_size INTEGER NOT NULL, at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS conflicts(id INTEGER PRIMARY KEY, path TEXT NOT NULL, copy TEXT NOT NULL, at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, copy TEXT);
          CREATE TABLE IF NOT EXISTS deletes(side TEXT NOT NULL, at INTEGER NOT NULL)`);
        const row = db.prepare("SELECT value FROM meta WHERE key=?").get("schema-version") as { value?: unknown } | undefined;
        const version = row ? Number(row.value) : 0;
        if (!Number.isInteger(version) || version > SCHEMA_VERSION) throw new Error("同步状态需要更新桌面端");
        if (version === 0) db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run("schema-version", String(SCHEMA_VERSION));
        return db;
      } catch (error) { db.close(); throw error; }
    };
    try { return connect(); } catch (error) {
      // 文件损坏：留一份备查，从空基线重新合并（只合并、不删除）。其他错误（占用、磁盘满）照常抛出。
      if (!/malformed|not a database|corrupt/i.test(String(error))) throw error;
      fs.renameSync(file, `${file}.damaged`);
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
      return connect();
    }
  }

  close() { this.db.close(); }

  tx<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = run(); this.db.exec("COMMIT"); return value; } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  get(key: string): string | null { return (this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined)?.value ?? null; }
  set(key: string, value: string | null) {
    if (value === null) this.db.prepare("DELETE FROM meta WHERE key=?").run(key);
    else this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  // ---------- 基线 ----------

  setBase(key: string, entry: BaseEntry | null) {
    this.db.prepare("INSERT OR REPLACE INTO base(path,size,mtime,ctime,etag,fingerprint,origin) VALUES(?,?,?,?,?,?,?)")
      .run(key, entry?.size ?? null, entry?.mtime ?? null, entry?.ctime ?? null, entry?.etag ?? null, entry?.fingerprint ?? null, entry?.origin ?? null);
    if (entry) this.base.set(key, entry); else this.baseDirs.add(key);
  }
  dropBase(key: string) {
    this.db.prepare("DELETE FROM base WHERE path=?").run(key);
    this.base.delete(key); this.baseDirs.delete(key);
  }
  /** 重新按首次同步合并：换模式、服务器从备份恢复。 */
  clearBase() { this.db.exec("DELETE FROM base"); this.base.clear(); this.baseDirs.clear(); }

  // ---------- 云端视图 ----------

  private keepRemote(key: string, entry: RemoteEntry | null) { if (entry) this.remote.set(key, entry); else this.remoteDirs.add(key); }
  setRemote(key: string, entry: RemoteEntry | null) {
    this.db.prepare("INSERT OR REPLACE INTO remote(path,size,etag,fingerprint,modified) VALUES(?,?,?,?,?)")
      .run(key, entry?.size ?? null, entry?.etag ?? null, entry?.fingerprint ?? null, entry?.modified ?? null);
    this.keepRemote(key, entry);
  }
  dropRemote(key: string) {
    this.db.prepare("DELETE FROM remote WHERE path=?").run(key);
    this.remote.delete(key); this.remoteDirs.delete(key);
  }
  clearRemote() { this.db.exec("DELETE FROM remote"); this.remote.clear(); this.remoteDirs.clear(); }

  // ---------- 其他 ----------

  upload(key: string, fingerprint: string): Upload | null {
    const row = this.db.prepare("SELECT * FROM uploads WHERE path=? AND fingerprint=? AND at>?").get(key, fingerprint, Date.now() - 6 * 86400_000) as Row | undefined;
    return row ? { id: String(row.upload_id), part_size: Number(row.part_size) } : null;
  }
  setUpload(key: string, fingerprint: string, upload: Upload | null) {
    if (!upload) this.db.prepare("DELETE FROM uploads WHERE path=?").run(key);
    else this.db.prepare("INSERT OR REPLACE INTO uploads(path,fingerprint,upload_id,part_size,at) VALUES(?,?,?,?,?)").run(key, fingerprint, upload.id, upload.part_size, Date.now());
  }

  addConflict(key: string, copy: string) { this.db.prepare("INSERT INTO conflicts(path,copy,at) VALUES(?,?,?)").run(key, copy, Date.now()); }
  conflicts(): Conflict[] { return (this.db.prepare("SELECT * FROM conflicts ORDER BY id").all() as Row[]).map(row => ({ id: Number(row.id), path: String(row.path), copy: String(row.copy), at: Number(row.at) })); }
  resolveConflict(id: number) { this.db.prepare("DELETE FROM conflicts WHERE id=?").run(id); }

  /** 最近活动，只留最新 500 条。 */
  note(kind: ActivityKind, key: string, copy: string | null = null) {
    const id = Number(this.db.prepare("INSERT INTO activity(at,kind,path,copy) VALUES(?,?,?,?)").run(Date.now(), kind, key, copy).lastInsertRowid);
    if (id % 50 === 0) this.db.prepare("DELETE FROM activity WHERE id<=?").run(id - 500);
  }
  /** 最近一条活动的编号，变大说明两边的文件有改动。 */
  lastActivity(): number { return Number((this.db.prepare("SELECT max(id) AS id FROM activity").get() as Row | undefined)?.id ?? 0); }
  activity(limit = 200): Activity[] {
    return (this.db.prepare("SELECT * FROM activity ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map(row => ({ id: Number(row.id), at: Number(row.at),
      kind: String(row.kind) as ActivityKind, path: String(row.path), copy: row.copy == null ? null : String(row.copy) }));
  }
  activityCount(): number { return Number((this.db.prepare("SELECT COUNT(*) AS n FROM activity").get() as { n: number }).n); }

  noteDeletes(side: "local" | "remote", count: number) {
    this.db.prepare("DELETE FROM deletes WHERE at<?").run(Date.now() - 600_000);
    const insert = this.db.prepare("INSERT INTO deletes(side,at) VALUES(?,?)");
    for (let i = 0; i < count; i++) insert.run(side, Date.now());
  }
  recentDeletes(side: "local" | "remote"): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM deletes WHERE side=? AND at>?").get(side, Date.now() - 600_000) as { n: number }).n);
  }
}
