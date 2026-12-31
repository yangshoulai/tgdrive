// 上传（docs/desktop-client-design.md §4.2、§7.4）：主进程按本机路径上传，任务持久保存，退出重开后继续。
// 协议与网页端相同（web/src/user/uploads.tsx）：
// - 秒传：≥ 64 KiB 的文件先算内容指纹（与 src/tgdrive/fingerprint.py 一致），≥ 8 MiB 的先按大小预检；命中时不传输数据。
// - ≤ 64 MiB 单次 PUT /files；更大的分段上传（/uploads），已完成的分段记在任务里，续传有效期 7 天（与服务端清理一致）。
// - 同名文件默认替换原文件（服务端保留已有的公开链接）；带 ifAbsent 的任务（助手发起的上传）从开始到提交都只新建，不替换；文件夹上传后公开时，全部成功后再公开顶层文件夹。
// 源文件在排队后被移动、删除或修改时任务失败并说明原因。本机路径只来自 preload（用户选择或拖入的文件），不接受页面传来的路径字符串。
// 不依赖 Electron（回源由外壳注入），便于在 Node 中测试（desktop/test/transfer.test.mjs）。
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import type { Upstream } from "../engine/keys.js";
import { TokenBucket } from "./throttle.js";

export const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
const INSTANT_MIN_SIZE = 64 * 1024;
const PROBE_MIN_SIZE = 8 * 1024 * 1024;
const FINGERPRINT_BLOCK = 16 * 1024 * 1024;
const RESUME_DAYS = 7;
const RETRIES = 4;
export const PRIVATE_PREFIX = ".tgdrive/private/";

export type UploadSettings = { /** 字节/秒，0 不限。 */ limit: number };
export type UploadOptions = {
  db: string;
  upstream: Upstream;
  settings: () => UploadSettings;
  onProgress?: (batch: string, phase: "hashing" | "uploading" | "paused" | "completing", bytes: number, size: number) => void;
  /** 一个文件上传成功：result 是服务端返回的文件信息（含 etag）。 */
  onDone?: (job: UploadJob, result: Record<string, unknown>) => void;
  /** 一批上传全部结束（成功或有失败），用于系统通知。 */
  onFinished?: (summary: UploadSummary) => void;
  onChange?: () => void;
  /** 分段上传的阈值（测试用，默认 64 MiB）。 */
  multipartThreshold?: number;
};

export type UploadStatus = "queued" | "running" | "paused" | "done" | "failed";
export type UploadJob = {
  id: string; batch: string; local: string; path: string; size: number; mtime: number; type: string; public: boolean | null;
  status: UploadStatus; phase: string | null; bytes: number; error: string | null; upload_id: string | null; upload_at: number; part_size: number;
  parts: [number, string][]; instant: boolean; waiting: boolean; created_at: number; updated_at: number;
  /** 只在云端当前版本是这个 ETag 时覆盖（优化视频后作为新版本传回）；不符时失败，不覆盖。 */ if_match: string | null;
  /** 只新建，绝不替换云端已有的文件：skip 重名时失败，suffix 自动改名为「名称 (1)」。随任务保存，重试与重启后仍然有效。 */ if_absent: IfAbsent | null;
};
export type UploadSummary = {
  id: string; name: string; destination: string; private: boolean; status: UploadStatus; files: number; doneFiles: number; failedFiles: number; instantFiles: number;
  bytes: number; size: number; speed: number; error: string | null; waitingAccess: boolean; created_at: number; phase: string | null;
};
export type UploadItem = { local: string; path: string; size: number; mtime: number; type?: string; public?: boolean; ifMatch?: string; ifAbsent?: IfAbsent };
export type IfAbsent = "skip" | "suffix";

class Fatal extends Error {}
/** 云端的文件与写入条件不符。 */
class Conflict extends Fatal {}
class Cancelled extends Error {}

export class UploadQueue {
  private readonly db: DatabaseSync;
  private readonly bucket: TokenBucket;
  private readonly running = new Map<string, AbortController>();
  private readonly progress = new Map<string, number>();
  private readonly speeds = new Map<string, { bytes: number; since: number; value: number }>();
  private limits: { requests: number; files: number; loadedAt: number } = { requests: 4, files: 4, loadedAt: 0 };
  private slots = 0;
  private readonly slotWaiters: (() => void)[] = [];
  private csrfToken: string | null = null;
  private privateAccess: string | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly options: UploadOptions) {
    fs.mkdirSync(path.dirname(options.db), { recursive: true });
    this.db = new DatabaseSync(options.db);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS upload_batches (id TEXT PRIMARY KEY, name TEXT NOT NULL, destination TEXT NOT NULL, share TEXT, status TEXT, error TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY, batch TEXT NOT NULL, local TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, type TEXT NOT NULL,
        public INTEGER, status TEXT NOT NULL, phase TEXT, bytes INTEGER NOT NULL DEFAULT 0, error TEXT, upload_id TEXT, upload_at INTEGER NOT NULL DEFAULT 0,
        part_size INTEGER NOT NULL DEFAULT 0, parts TEXT NOT NULL DEFAULT '[]', instant INTEGER NOT NULL DEFAULT 0, waiting INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS uploads_batch ON uploads(batch);
      CREATE INDEX IF NOT EXISTS uploads_status ON uploads(status, created_at);
    `);
    // 旧版数据库补上 if_match 列。
    if (!(this.db.prepare("PRAGMA table_info(uploads)").all() as { name: string }[]).some(column => column.name === "if_match"))
      this.db.exec("ALTER TABLE uploads ADD COLUMN if_match TEXT");
    if (!(this.db.prepare("PRAGMA table_info(uploads)").all() as { name: string }[]).some(column => column.name === "if_absent"))
      this.db.exec("ALTER TABLE uploads ADD COLUMN if_absent TEXT");
    this.bucket = new TokenBucket(() => this.options.settings().limit);
    this.db.exec("UPDATE uploads SET status='queued', phase=NULL WHERE status='running'");
    // 私密空间的上传需要页面带来的访问凭据（只在内存中）：重启后先暂停，解锁私密空间后继续。
    this.db.prepare("UPDATE uploads SET status='paused', waiting=1 WHERE status='queued' AND path LIKE ?").run(PRIVATE_PREFIX + "%");
  }

  start() { this.pump(); }

  close() {
    this.closed = true;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    for (const controller of this.running.values()) controller.abort();
    this.db.close();
  }

  // ---------- 操作 ----------

  /** 加入一批上传。share 是全部成功后要公开的顶层文件夹（以 / 结尾）。access 是私密空间的访问凭据。 */
  add(items: UploadItem[], destination: string, options: { share?: string[]; access?: string | null } = {}): string {
    if (!items.length) throw new Error("请选择要上传的文件");
    if (options.access) this.privateAccess = options.access;
    const batch = newId(), now = Date.now();
    const tops = new Set(items.map(item => item.path.slice(destination.length).split("/")[0]));
    const name = items.length === 1 ? path.basename(items[0].path) : tops.size === 1 && items[0].path.slice(destination.length).includes("/") ? [...tops][0] : `${items.length} 个文件`;
    this.db.prepare("INSERT INTO upload_batches(id,name,destination,share,created_at) VALUES(?,?,?,?,?)")
      .run(batch, name, destination, options.share?.length ? JSON.stringify(options.share) : null, now);
    const insert = this.db.prepare("INSERT INTO uploads(id,batch,local,path,size,mtime,type,public,status,waiting,created_at,updated_at,if_match,if_absent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const item of items) {
      const isPrivate = item.path.startsWith(PRIVATE_PREFIX);
      const waiting = isPrivate && !this.privateAccess;
      insert.run(newId(), batch, item.local, item.path, item.size, item.mtime, item.type || "application/octet-stream",
        isPrivate || item.public === undefined ? null : item.public ? 1 : 0, waiting ? "paused" : "queued", waiting ? 1 : 0, now, now, item.ifMatch ?? null, item.ifAbsent ?? null);
    }
    this.changed();
    this.pump();
    return batch;
  }

  /** 当前的私密空间凭据（本机下载任务判断能否上传到私密空间）。 */
  privateAccessToken() { return this.privateAccess; }

  /** 云端路径是否已有文件（本机下载任务重名时加序号）。私密空间锁定时抛出错误。 */
  async exists(remote: string): Promise<boolean> {
    return Boolean(await this.info({ path: remote } as UploadJob));
  }

  private async info(job: UploadJob, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    const response = await this.request(job, `/files/info?path=${encodeURIComponent(job.path)}`, { method: "GET" }, signal);
    if (response.status === 404) { await response.body?.cancel(); return null; }
    return this.result(response);
  }

  batchSummary(id: string) {
    const row = this.db.prepare("SELECT * FROM upload_batches WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? this.summary(id, row) : null;
  }

  /** 一批上传的进度（本机下载任务显示上传进度）；批次不存在时为 null。 */
  batchState(batch: string): Pick<UploadSummary, "status" | "bytes" | "size" | "error" | "waitingAccess"> | null {
    const summary = this.batchSummary(batch);
    if (!summary) return null;
    return { status: summary.status, bytes: summary.bytes, size: summary.size, error: summary.error, waitingAccess: summary.waitingAccess };
  }

  /** 页面解锁私密空间后交来新的访问凭据：等待凭据的私密上传继续。null 表示已锁定，进行中的私密上传暂停。 */
  setPrivateAccess(access: string | null) {
    this.privateAccess = access;
    if (access) {
      this.db.exec("UPDATE uploads SET status='queued', waiting=0, error=NULL WHERE waiting=1 AND status='paused'");
      this.pump();
    } else {
      for (const job of this.rows("SELECT * FROM uploads WHERE status IN ('queued','running') AND path LIKE ?", PRIVATE_PREFIX + "%")) {
        this.running.get(job.id)?.abort();
        this.update(job.id, { status: "paused", waiting: 1, phase: null });
      }
    }
    this.changed();
  }

  pause(batch: string) {
    this.preferred.delete(batch);
    for (const job of this.rows("SELECT * FROM uploads WHERE batch=? AND status IN ('queued','running')", batch)) {
      this.running.get(job.id)?.abort();
      this.update(job.id, { status: "paused", phase: null });
      this.options.onProgress?.(batch, "paused", job.bytes, job.size);
    }
    this.changed();
  }

  resume(batch: string) {
    for (const job of this.rows("SELECT * FROM uploads WHERE batch=? AND status IN ('paused','failed')", batch)) {
      const needsAccess = job.path.startsWith(PRIVATE_PREFIX) && !this.privateAccess;
      this.update(job.id, { status: needsAccess ? "paused" : "queued", waiting: needsAccess ? 1 : 0, error: needsAccess ? "解锁私密空间后继续" : null });
    }
    this.db.prepare("UPDATE upload_batches SET status=NULL, error=NULL WHERE id=? AND status='failed'").run(batch);
    this.changed();
    this.pump();
    void this.publishIfReady(batch);
  }

  /** 取消：停止进行中的上传，放弃服务端没有完成的分段上传；已完成的文件保留。批次从列表中移除。 */
  async cancel(batch: string) {
    for (const job of this.rows("SELECT * FROM uploads WHERE batch=?", batch)) {
      this.running.get(job.id)?.abort();
      if (job.status !== "done" && job.upload_id) void this.request(job, `/uploads/${job.upload_id}`, { method: "DELETE" }).then(response => response.body?.cancel()).catch(() => undefined);
    }
    this.remove(batch);
  }

  remove(batch: string) {
    this.preferred.delete(batch);
    for (const job of this.rows("SELECT * FROM uploads WHERE batch=?", batch)) this.running.get(job.id)?.abort();
    this.db.prepare("DELETE FROM uploads WHERE batch=?").run(batch);
    this.db.prepare("DELETE FROM upload_batches WHERE id=?").run(batch);
    this.changed();
    this.pump();
  }

  /** 给磁盘清理提供仍被上传引用的任务编号，不把源路径发给页面。 */
  async protectedFetches(root: string) {
    const ids = new Set<string>();
    const query = this.db.prepare("SELECT rowid, local FROM uploads WHERE rowid>? AND status!='done' ORDER BY rowid LIMIT 256");
    let after = 0;
    while (!this.closed) {
      const rows = query.all(after);
      for (const row of rows) {
        after = Number(row.rowid);
        const [id] = path.relative(root, String(row.local)).split(path.sep);
        if (/^[A-Za-z0-9_-]{12}$/.test(id)) ids.add(id);
      }
      if (rows.length < 256) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return ids;
  }

  list(limit = 300): UploadSummary[] {
    const batches = this.db.prepare("SELECT * FROM upload_batches ORDER BY created_at DESC LIMIT ?").all(limit) as Record<string, unknown>[];
    return batches.map(batch => this.summary(String(batch.id), batch));
  }

  active() { return Number((this.db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE status IN ('queued','running')").get() as { n: number }).n); }
  activeBatches() { return Number(this.db.prepare("SELECT COUNT(DISTINCT batch) AS n FROM uploads WHERE status IN ('queued','running')").get()?.n ?? 0); }
  jobs(batch: string) { return this.rows("SELECT * FROM uploads WHERE batch=? ORDER BY created_at, rowid", batch); }

  private summary(id: string, batch: Record<string, unknown>): UploadSummary {
    const rows = this.db.prepare("SELECT status, COUNT(*) AS n, SUM(size) AS size, SUM(bytes) AS bytes, SUM(instant) AS instant, MAX(waiting) AS waiting FROM uploads WHERE batch=? GROUP BY status").all(id) as Record<string, number | string>[];
    const count = (status: UploadStatus) => Number(rows.find(row => row.status === status)?.n ?? 0);
    const files = rows.reduce((sum, row) => sum + Number(row.n), 0);
    let bytes = rows.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0);
    const live = count("running") ? this.rows("SELECT * FROM uploads WHERE batch=? AND status='running'", id) : [];
    for (const job of live) bytes += (this.progress.get(job.id) ?? job.bytes) - job.bytes;
    const status: UploadStatus = count("running") ? "running" : count("queued") ? "queued" : count("paused") ? "paused" : count("failed") || batch.status === "failed" ? "failed" : "done";
    const failed = count("failed") ? (this.db.prepare("SELECT error FROM uploads WHERE batch=? AND status='failed' LIMIT 1").get(id) as { error: string } | undefined)?.error ?? null : null;
    const destination = String(batch.destination);
    return {
      id, name: String(batch.name), destination, private: destination.startsWith(PRIVATE_PREFIX), status, files, doneFiles: count("done"), failedFiles: count("failed"),
      instantFiles: rows.reduce((sum, row) => sum + Number(row.instant ?? 0), 0), bytes, size: rows.reduce((sum, row) => sum + Number(row.size ?? 0), 0),
      speed: live.reduce((sum, job) => sum + this.speed(job.id), 0), error: failed ?? (batch.error == null ? null : String(batch.error)),
      waitingAccess: rows.some(row => Number(row.waiting) === 1), created_at: Number(batch.created_at), phase: live[0]?.phase ?? null,
    };
  }

  // ---------- 调度 ----------

  currentSpeed() {
    let total = 0;
    const now = Date.now();
    for (const [id, sample] of this.speeds) if (this.running.has(id) && now - sample.since < 3000) total += sample.value;
    return Math.round(total);
  }

  // 临时调整调度顺序，保留原始添加时间，不抢占已在执行的任务。
  private readonly preferred = new Set<string>();
  prioritize(id: string) {
    if (!this.db.prepare("SELECT 1 FROM uploads WHERE status='queued' AND batch=? LIMIT 1").get(id))
      throw new Error("这项上传已不在排队");
    this.preferred.delete(id);
    this.preferred.add(id);
    this.pump();
  }

  private nextPriority() {
    while (this.preferred.size) {
      const id = [...this.preferred].at(-1)!;
      const next = this.rows("SELECT * FROM uploads WHERE status='queued' AND batch=? ORDER BY created_at, rowid LIMIT ?", id, this.running.size + 1).find(job => !this.running.has(job.id));
      if (next) return next;
      this.preferred.delete(id);
    }
  }

  private pump() {
    if (this.closed) return;
    void this.loadLimits().then(() => {
      while (!this.closed && this.running.size < this.limits.files) {
        const next = this.nextPriority() ?? this.rows("SELECT * FROM uploads WHERE status='queued' ORDER BY created_at, rowid LIMIT ?", this.running.size + 1).find(job => !this.running.has(job.id));
        if (!next) break;
        const controller = new AbortController();
        this.running.set(next.id, controller);
        this.update(next.id, { status: "running", error: null });
        void this.runJob(next, controller.signal).finally(() => {
          this.running.delete(next.id);
          this.progress.delete(next.id);
          this.speeds.delete(next.id);
          this.changed();
          this.pump();
        });
      }
    });
  }

  private async loadLimits() {
    if (Date.now() - this.limits.loadedAt < 60_000) return;
    this.limits.loadedAt = Date.now();
    try {
      const response = await this.options.upstream("/api/user/v1/upload-config");
      if (!response.ok) { await response.body?.cancel(); return; }
      const value = await response.json() as { part_concurrency?: number };
      const requests = Math.max(1, Math.min(16, Number(value.part_concurrency) || 4));
      this.limits = { requests, files: Math.min(8, requests), loadedAt: this.limits.loadedAt };
    } catch { /* 使用默认值 */ }
  }

  private async runJob(job: UploadJob, signal: AbortSignal) {
    try {
      await this.checkSource(job);
      let result: Record<string, unknown> | null = null;
      for (let attempt = 0; !result; attempt++) {
        if (job.if_absent) result = await this.claim(job, signal);
        if (result) break;
        try { result = await this.send(job, signal); }
        catch (error) {
          // 传输期间别处写入了同名文件，或者上一次其实已经成功、只是没有收到回应：重新核对一次云端。
          if (!job.if_absent || !(error instanceof Conflict) || attempt >= 3) throw error;
          Object.assign(job, this.job(job.id));
        }
      }
      if (signal.aborted) return;
      this.update(job.id, { status: "done", phase: null, bytes: job.size, error: null, upload_id: null, parts: "[]" });
      this.options.onDone?.(this.job(job.id) ?? job, result);
      await this.publishIfReady(job.batch);
      this.checkFinished(job.batch);
    } catch (error) {
      if (signal.aborted || error instanceof Cancelled || !this.job(job.id)) return;
      if (error instanceof Fatal && /私密空间/.test(error.message)) { this.update(job.id, { status: "paused", waiting: 1, phase: null, error: error.message }); return; }
      this.update(job.id, { status: "failed", phase: null, error: message(error) });
      this.checkFinished(job.batch);
    }
  }

  private async send(job: UploadJob, signal: AbortSignal) {
    // 有条件覆盖时不走秒传。
    const instant = job.size >= INSTANT_MIN_SIZE && !job.upload_id && !job.if_match ? await this.tryInstant(job, signal) : null;
    return instant ?? (job.size > (this.options.multipartThreshold ?? MULTIPART_THRESHOLD) ? await this.multipart(job, signal) : await this.single(job, signal));
  }

  /** 只新建的任务：云端没有同名文件时返回 null，可以上传；已有的正是这个文件时返回它的信息，不必再传；
   *  是别的文件时按设置改名后重新核对，或者失败。 */
  private async claim(job: UploadJob, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const wanted = job.path;
    for (let number = 1; ; number++) {
      const found = await this.info(job, signal);
      if (!found) return null;
      if (await sameContent(job, found, signal)) return found;
      // 分段上传绑定了保存位置，不能改到别处继续。
      if (job.upload_id) await this.request(job, `/uploads/${job.upload_id}`, { method: "DELETE" }).then(response => response.body?.cancel(), () => undefined);
      Object.assign(job, { upload_id: null, parts: [] });
      this.update(job.id, { upload_id: null, parts: "[]", bytes: 0 });
      if (job.if_absent !== "suffix" || number >= 1000) throw new Conflict("云端已有同名文件，没有覆盖");
      const dot = wanted.lastIndexOf("."), split = dot > wanted.lastIndexOf("/") + 1 ? dot : wanted.length;
      job.path = `${wanted.slice(0, split)} (${number})${wanted.slice(split)}`;
      this.update(job.id, { path: job.path });
    }
  }

  /** 源文件在排队后被移动、删除或修改：不上传，说明原因。 */
  private async checkSource(job: UploadJob) {
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(job.local); } catch { throw new Fatal("本机文件已被移动或删除"); }
    if (!stat.isFile()) throw new Fatal("本机文件已被移动或删除");
    if (stat.size !== job.size || Math.abs(stat.mtimeMs - job.mtime) > 1) throw new Fatal("本机文件在排队后被修改，请重新上传");
  }

  /** 秒传：大文件先按大小预检，再算内容指纹；命中时返回文件信息。预检、指纹失败时按普通方式上传。 */
  private async tryInstant(job: UploadJob, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    try {
      if (job.size >= PROBE_MIN_SIZE) {
        const probe = await this.json(job, "/files/instant/probe", { path: job.path, size: job.size }, signal);
        if (!probe.candidates) return null;
      }
      this.update(job.id, { phase: "hashing" });
      const fingerprint = await fingerprintFile(job.local, job.size, done => this.setProgress(job, done, true), signal);
      this.setProgress(job, 0, true);
      const result = await this.json(job, "/files/instant", { path: job.path, size: job.size, fingerprint, content_type: job.type,
        ...(job.public === null ? {} : { public: job.public }), ...(job.if_absent ? { if_absent: true } : {}) }, signal);
      if (!result.hit) return null;
      this.update(job.id, { instant: 1 });
      return result;
    } catch (error) {
      if (signal.aborted) throw new Cancelled();
      if (error instanceof Fatal) throw error;
      return null;
    } finally {
      this.update(job.id, { phase: null });
    }
  }

  private async single(job: UploadJob, signal: AbortSignal) {
    this.update(job.id, { phase: "uploading" });
    const query = `?path=${encodeURIComponent(job.path)}${job.public === null ? "" : `&public=${job.public ? "1" : "0"}`}`;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.slot(signal, async () => {
          this.setProgress(job, 0);
          const response = await this.request(job, `/files${query}`, { method: "PUT", headers: { "content-type": job.type, ...(job.if_match ? { "if-match": `"${job.if_match}"` } : {}), ...(job.if_absent ? { "if-none-match": "*" } : {}) },
            body: this.fileBody(job, 0, job.size, signal) }, signal);
          return await this.result(response);
        });
      } catch (error) {
        if (signal.aborted) throw new Cancelled();
        if (error instanceof Fatal || attempt >= RETRIES) throw error;
        await sleep(1000 * 2 ** attempt, signal);
      }
    }
  }

  private async multipart(job: UploadJob, signal: AbortSignal) {
    this.update(job.id, { phase: "uploading" });
    let current = this.job(job.id)!;
    const done = new Map<number, string>(current.parts);
    // 续传：服务端的分段记录仍有效时，以服务端为准核对已完成的分段。
    if (current.upload_id && Date.now() - current.upload_at < RESUME_DAYS * 86400_000) {
      try {
        const state = await this.json(current, `/uploads/${current.upload_id}`, null, signal);
        if (state.completed || state.path !== current.path) throw new Error("stale");
        const count = Math.ceil(current.size / current.part_size);
        done.clear();
        for (const part of state.parts as { part_no: number; size: number; etag: string }[]) {
          const expected = part.part_no < count ? current.part_size : current.size - current.part_size * (count - 1);
          if (part.size === expected) done.set(part.part_no, part.etag);
        }
      } catch (error) {
        if (signal.aborted) throw new Cancelled();
        if (error instanceof Fatal) throw error;
        this.update(job.id, { upload_id: null, parts: "[]" });
        done.clear();
        current = this.job(job.id)!;
      }
    } else if (current.upload_id) { this.update(job.id, { upload_id: null, parts: "[]" }); current = this.job(job.id)!; done.clear(); }
    if (!current.upload_id) {
      const created = await this.json(current, "/uploads", { path: current.path, content_type: current.type }, signal);
      this.update(job.id, { upload_id: String(created.upload_id), part_size: Number(created.part_size), upload_at: Date.now(), parts: "[]" });
      current = this.job(job.id)!;
    }
    const partSize = current.part_size, uploadId = current.upload_id!;
    const count = Math.max(1, Math.ceil(current.size / partSize));
    const sizeOf = (number: number) => Math.min(partSize, current.size - (number - 1) * partSize);
    let finished = [...done.keys()].reduce((sum, number) => sum + sizeOf(number), 0);
    const inflight = new Map<number, number>();
    const report = () => this.setProgress(job, finished + [...inflight.values()].reduce((sum, value) => sum + value, 0));
    report();
    const todo: number[] = [];
    for (let number = 1; number <= count; number++) if (!done.has(number)) todo.push(number);
    let failure: unknown = null;
    const local = new AbortController();
    const abort = () => local.abort();
    signal.addEventListener("abort", abort, { once: true });
    const uploadPart = async (number: number) => {
      for (let attempt = 0; ; attempt++) {
        if (local.signal.aborted) throw new Cancelled();
        try {
          const etag = await this.slot(local.signal, async () => {
            inflight.set(number, 0);
            const start = (number - 1) * partSize;
            const response = await this.request(current, `/uploads/${uploadId}/parts/${number}`, { method: "PUT", headers: { "content-type": "application/octet-stream" },
              body: this.fileBody(current, start, sizeOf(number), local.signal, sent => { inflight.set(number, sent); report(); }) }, local.signal);
            return String((await this.result(response)).etag);
          });
          done.set(number, etag);
          inflight.delete(number);
          finished += sizeOf(number);
          this.update(job.id, { parts: JSON.stringify([...done.entries()]), bytes: finished });
          report();
          return;
        } catch (error) {
          inflight.delete(number);
          if (local.signal.aborted || error instanceof Fatal || attempt >= RETRIES || failure) throw error;
          await sleep(1000 * 2 ** attempt, local.signal);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.limits.requests, todo.length) }, async () => {
      while (todo.length && !failure) {
        try { await uploadPart(todo.shift()!); }
        catch (error) { failure ??= error; local.abort(); }
      }
    }));
    signal.removeEventListener("abort", abort);
    if (signal.aborted) throw new Cancelled();
    if (failure) throw failure instanceof Cancelled ? new Error("上传中断") : failure;
    this.update(job.id, { phase: "completing" });
    this.options.onProgress?.(job.batch, "completing", job.size, job.size);
    const parts = [...done.entries()].sort((a, b) => a[0] - b[0]);
    return this.json(current, `/uploads/${uploadId}/complete`, { parts, ...(current.public === null ? {} : { public: current.public }),
      ...(current.if_match ? { if_match: current.if_match } : {}), ...(current.if_absent ? { if_absent: true } : {}) }, signal);
  }

  /** 一批全部成功后公开顶层文件夹（网页端「上传后公开文件夹」）。 */
  private async publishIfReady(batch: string) {
    const row = this.db.prepare("SELECT share, status FROM upload_batches WHERE id=?").get(batch) as { share: string | null; status: string | null } | undefined;
    if (!row?.share || row.status === "shared") return;
    const pending = Number((this.db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE batch=? AND status!='done'").get(batch) as { n: number }).n);
    if (pending) return;
    const folders = JSON.parse(row.share) as string[];
    try {
      const response = await this.withCsrf(csrf => this.options.upstream("/api/user/v1/public", { method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ paths: folders, public: true }) }));
      await this.result(response);
      if (this.closed) return;
      this.db.prepare("UPDATE upload_batches SET status='shared', error=NULL WHERE id=?").run(batch);
    } catch (error) {
      if (this.closed) return;
      this.db.prepare("UPDATE upload_batches SET status='failed', error=? WHERE id=?").run(`文件已上传，但文件夹公开失败：${message(error)}`, batch);
    }
    this.changed();
  }

  private checkFinished(batch: string) {
    if (this.closed) return;
    const row = this.db.prepare("SELECT * FROM upload_batches WHERE id=?").get(batch) as Record<string, unknown> | undefined;
    if (!row) return;
    const summary = this.summary(batch, row);
    if (summary.status === "done" || summary.status === "failed") this.options.onFinished?.(summary);
    this.changed();
  }

  // ---------- 请求 ----------

  /** 文件区间的请求体：读取时计入进度并按限速取得额度。 */
  private fileBody(job: UploadJob, start: number, length: number, signal: AbortSignal, onSent?: (sent: number) => void): ReadableStream<Uint8Array> {
    const stream = fs.createReadStream(job.local, { start, end: start + length - 1, highWaterMark: 256 * 1024 });
    let sent = 0;
    const counted = Readable.from((async function* (queue: UploadQueue) {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        if (signal.aborted) { stream.destroy(); return; }
        await queue.bucket.take(chunk.length);
        sent += chunk.length;
        queue.count(job.id, chunk.length);
        if (onSent) onSent(sent); else queue.setProgress(job, sent);
        yield chunk;
      }
    })(this));
    return Readable.toWeb(counted) as unknown as ReadableStream<Uint8Array>;
  }

  private base(job: UploadJob) { return job.path.startsWith(PRIVATE_PREFIX) ? "/api/user/v1/private" : "/api/user/v1"; }

  private async request(job: UploadJob, route: string, init: { method: string; headers?: Record<string, string>; body?: string | ReadableStream<Uint8Array> }, signal?: AbortSignal) {
    const isPrivate = job.path.startsWith(PRIVATE_PREFIX);
    if (isPrivate && !this.privateAccess) throw new Fatal("私密空间已锁定，解锁后继续上传");
    return this.withCsrf(csrf => this.options.upstream(this.base(job) + route, { method: init.method, body: init.body, signal,
      headers: { ...init.headers, "x-csrf-token": csrf, ...(isPrivate ? { "x-private-access": this.privateAccess! } : {}) } }));
  }

  private async json(job: UploadJob, route: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.request(job, route, body === null ? { method: "GET" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, signal);
    return this.result(response);
  }

  private async result(response: Response): Promise<Record<string, unknown>> {
    const text = await response.text();
    let value: Record<string, unknown> = {};
    try { value = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* 非 JSON */ }
    if (response.ok) return value;
    const error = (value.error ?? {}) as { code?: string; message?: string };
    const detail = error.message ?? `HTTP ${response.status}`;
    if (error.code === "private_locked" || response.status === 423) throw new Fatal("私密空间已锁定，解锁后继续上传");
    if (response.status === 401) throw new Fatal("登录已过期，请重新登录后重试");
    if (response.status === 409 && error.code === "version_conflict") throw new Conflict("云端文件已在别处修改，没有覆盖");
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) throw new Fatal(detail);
    throw new Error(detail);
  }

  /** CSRF 令牌从登录会话读取；令牌失效（403）时重新读取一次。 */
  private async withCsrf(send: (csrf: string) => Promise<Response>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      if (!this.csrfToken) {
        const me = await this.options.upstream("/api/auth/v1/me");
        if (!me.ok) { await me.body?.cancel(); throw new Fatal("登录已过期，请重新登录后重试"); }
        this.csrfToken = String((await me.json() as { csrf_token?: string }).csrf_token ?? "");
      }
      const response = await send(this.csrfToken);
      if (response.status !== 403 || attempt > 0) return response;
      const text = await response.clone().text().catch(() => "");
      if (!/csrf/i.test(text)) return response;
      await response.body?.cancel();
      this.csrfToken = null;
    }
  }

  /** 同时在途的请求数不超过服务端 part_concurrency（分段与单文件共用）。 */
  private async slot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    while (this.slots >= this.limits.requests) {
      await new Promise<void>(resolve => this.slotWaiters.push(resolve));
      // 被唤醒时已取消：把名额让给下一个等待者，避免名额空着没人用。
      if (signal.aborted) { this.slotWaiters.shift()?.(); throw new Cancelled(); }
    }
    this.slots++;
    try { return await run(); }
    finally { this.slots--; this.slotWaiters.shift()?.(); }
  }

  // ---------- 进度与存取 ----------

  private setProgress(job: UploadJob, bytes: number, hashing = false) {
    if (this.closed || this.running.get(job.id)?.signal.aborted) return;
    this.progress.set(job.id, bytes);
    this.options.onProgress?.(job.batch, hashing ? "hashing" : "uploading", bytes, job.size);
    this.changed();
  }
  private count(id: string, bytes: number) {
    const now = Date.now();
    const speed = this.speeds.get(id) ?? { bytes: 0, since: now, value: 0 };
    speed.bytes += bytes;
    if (now - speed.since >= 1000) { speed.value = speed.bytes * 1000 / (now - speed.since); speed.bytes = 0; speed.since = now; }
    this.speeds.set(id, speed);
  }
  private speed(id: string) { const value = this.speeds.get(id); return value && Date.now() - value.since < 3000 ? value.value : 0; }

  job(id: string): UploadJob | null { return this.closed ? null : this.rows("SELECT * FROM uploads WHERE id=?", id)[0] ?? null; }

  private update(id: string, patch: Record<string, string | number | null>) {
    if (this.closed) return;
    const keys = Object.keys(patch);
    if (!keys.length) return;
    this.db.prepare(`UPDATE uploads SET ${keys.map(key => `${key}=?`).join(", ")}, updated_at=? WHERE id=?`).run(...keys.map(key => patch[key]), Date.now(), id);
    this.changed();
  }

  private rows(sql: string, ...params: (string | number)[]): UploadJob[] {
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(row => ({
      id: String(row.id), batch: String(row.batch), local: String(row.local), path: String(row.path), size: Number(row.size), mtime: Number(row.mtime), type: String(row.type),
      public: row.public == null ? null : Number(row.public) === 1, status: String(row.status) as UploadStatus, phase: row.phase == null ? null : String(row.phase),
      bytes: Number(row.bytes), error: row.error == null ? null : String(row.error), upload_id: row.upload_id == null ? null : String(row.upload_id), upload_at: Number(row.upload_at),
      part_size: Number(row.part_size), parts: JSON.parse(String(row.parts ?? "[]")) as [number, string][], instant: Number(row.instant) === 1, waiting: Number(row.waiting) === 1,
      created_at: Number(row.created_at), updated_at: Number(row.updated_at), if_match: row.if_match == null ? null : String(row.if_match),
      if_absent: row.if_absent === "skip" || row.if_absent === "suffix" ? row.if_absent : null,
    }));
  }

  private changed() {
    if (this.changeTimer || this.closed) return;
    this.changeTimer = setTimeout(() => { this.changeTimer = null; this.options.onChange?.(); }, 300);
    this.changeTimer.unref?.();
  }
}

/** 云端的文件是不是就是这个本机文件：大小相同，且 ETag 与内容相符（单次上传为 MD5，分段上传为「各段 MD5 的 MD5-段数」）。 */
async function sameContent(job: UploadJob, found: Record<string, unknown>, signal: AbortSignal) {
  if (Number(found.size) !== job.size) return false;
  const [, digest, count] = /^"?([0-9a-f]{32})(?:-(\d+))?"?$/.exec(String(found.etag ?? "")) ?? [];
  if (!digest || count && (!job.part_size || Math.ceil(job.size / job.part_size) !== Number(count))) return false;
  const size = count ? job.part_size : Math.max(1, job.size), all = createHash("md5");
  for (let start = 0; start < Math.max(1, job.size); start += size) {
    const hash = count ? createHash("md5") : all;
    if (job.size) for await (const chunk of fs.createReadStream(job.local, { start, end: Math.min(start + size, job.size) - 1, signal })) hash.update(chunk as Buffer);
    if (count) all.update(hash.digest());
  }
  return all.digest("hex") === digest;
}

/** 内容指纹：按 16 MiB 分块分别计算 SHA-256，再哈希「tgdrive-fp-v1\n + 文件大小(8 字节大端) + 全部块哈希」（与服务端一致）。 */
export async function fingerprintFile(file: string, size: number, onProgress?: (done: number) => void, signal?: AbortSignal): Promise<string> {
  const leaves: Buffer[] = [];
  let hash = createHash("sha256"), filled = 0, done = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    if (signal?.aborted) throw new Cancelled();
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(FINGERPRINT_BLOCK - filled, chunk.length - offset);
      hash.update(chunk.subarray(offset, offset + take));
      filled += take; offset += take; done += take;
      if (filled === FINGERPRINT_BLOCK) { leaves.push(hash.digest()); hash = createHash("sha256"); filled = 0; }
    }
    onProgress?.(done);
  }
  if (filled) leaves.push(hash.digest());
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(size));
  return createHash("sha256").update(Buffer.from("tgdrive-fp-v1\n")).update(length).update(Buffer.concat(leaves)).digest("hex");
}

const newId = () => randomBytes(9).toString("base64url");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
