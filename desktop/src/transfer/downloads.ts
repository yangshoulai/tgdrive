// 下载到文件夹（docs/desktop-client-design.md §4.3、§7.4）：主进程的持久下载队列，退出重开后继续。
// - 文件：先写 <文件名>.part，完成后改为正式文件名；重名时在文件名后加序号。
// - 本机有完整副本时直接解密写出，不走网络；否则按区间多连接下载，每个区间带 If-Range，版本变化时整体重新开始。
// - 文件夹：先分页列出目录，再逐个排入队列，下载为真实的目录结构（空文件夹也会建立）。
// - 区间完成情况记在任务里，断点续传；令牌桶限速作用于全部下载。
// 不依赖 Electron（回源与本机副本由外壳注入），便于在 Node 中测试（desktop/test/transfer.test.mjs）。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Upstream } from "../engine/keys.js";
import { checkFile, directoryUnder, fileIdentity, openExisting } from "../local-paths.js";
import { TokenBucket } from "./throttle.js";

/** 下载的区间大小：完成一个区间记一次进度，续传时从缺的区间继续。 */
export const CHUNK = 8 * 1024 * 1024;
const RETRIES = 4;

export type DownloadSettings = { connections: number; /** 字节/秒，0 不限。 */ limit: number; filesAtOnce: number };
export type LocalCopy = { size: number; blocks: number; read(index: number): Promise<Buffer | null>; release(): void };
export type DownloadOptions = {
  db: string;
  upstream: Upstream;
  settings: () => DownloadSettings;
  /** 本机文件引擎的完整副本（没有时返回 null）。 */
  localCopy?: (etag: string, key: string) => Promise<LocalCopy | null>;
  /** 文件下载完成（purpose 为 open 的任务交给「用本机应用打开」）。 */
  onDone?: (job: DownloadJob) => void;
  /** 一次下载（单个文件或整个文件夹）全部完成，用于系统通知。 */
  onFinished?: (summary: DownloadSummary) => void;
  onChange?: () => void;
};

export type Status = "listing" | "queued" | "running" | "paused" | "done" | "failed";
export type DownloadJob = {
  id: string; kind: "file" | "folder"; parent: string | null; purpose: "save" | "open"; path: string; name: string;
  etag: string | null; size: number; dir: string; target: string | null; partId: string | null; status: Status; bytes: number; error: string | null;
  created_at: number; updated_at: number; local: boolean;
};
/** 给界面的任务：文件夹汇总子任务的进度。 */
export type DownloadSummary = {
  id: string; kind: "file" | "folder"; purpose: "save" | "open"; path: string; name: string; status: Status; target: string | null;
  bytes: number; size: number; files: number; doneFiles: number; failedFiles: number; error: string | null; speed: number; local: boolean;
  created_at: number; updated_at: number;
};

class Fatal extends Error {}
class VersionChanged extends Error {}

export class DownloadQueue {
  private readonly db: DatabaseSync;
  private readonly bucket: TokenBucket;
  private readonly running = new Map<string, AbortController>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly progress = new Map<string, number>();
  private readonly speeds = new Map<string, { bytes: number; since: number; value: number }>();
  private readLimit: number | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly options: DownloadOptions) {
    fs.mkdirSync(path.dirname(options.db), { recursive: true });
    this.db = new DatabaseSync(options.db);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, parent TEXT, purpose TEXT NOT NULL DEFAULT 'save', path TEXT NOT NULL, name TEXT NOT NULL,
        etag TEXT, size INTEGER NOT NULL DEFAULT 0, dir TEXT NOT NULL, target TEXT, status TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
        part_id TEXT, chunks BLOB, error TEXT, local INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS downloads_parent ON downloads(parent);
      CREATE INDEX IF NOT EXISTS downloads_status ON downloads(status, created_at);
    `);
    this.bucket = new TokenBucket(() => this.options.settings().limit);
    // 上次退出时正在进行的任务：重新排队，从已完成的区间继续。
    this.db.exec("UPDATE downloads SET status='queued' WHERE status='running'");
  }

  /** 启动：继续未完成的任务（列目录中的文件夹重新列出）。 */
  start() {
    // 上次异常退出的打开请求不能自动重放。工作文件由打开记录恢复，普通下载继续续传。
    this.db.prepare("DELETE FROM downloads WHERE purpose='open'").run();
    for (const row of this.rows("SELECT * FROM downloads WHERE status='listing'")) void this.listFolder(row);
    this.pump();
  }

  async stopOpening() {
    if (this.closed) return;
    for (const id of this.opening.keys()) this.running.get(id)?.abort();
    this.db.prepare("DELETE FROM downloads WHERE purpose='open'").run();
    await Promise.allSettled(this.opening.values());
  }

  close() {
    this.closed = true;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    for (const controller of this.running.values()) controller.abort();
    this.db.close();
  }

  // ---------- 操作 ----------

  /** 加入下载：文件需要 etag 与大小；文件夹路径以 / 结尾。dir 是保存到的本机文件夹。返回顶层任务编号。 */
  add(items: { path: string; etag?: string | null; size?: number }[], dir: string, purpose: "save" | "open" = "save"): string[] {
    fs.mkdirSync(dir, { recursive: true });
    dir = fs.realpathSync.native(dir);
    const ids: string[] = [];
    for (const item of items) {
      const now = Date.now(), id = newId();
      if (item.path.endsWith("/")) {
        const name = path.basename(item.path.slice(0, -1)) || "全部文件";
        this.db.prepare("INSERT INTO downloads(id,kind,purpose,path,name,dir,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(id, "folder", purpose, item.path, safeName(name), dir, "listing", now, now);
        void this.listFolder(this.job(id)!);
      } else {
        this.db.prepare("INSERT INTO downloads(id,kind,purpose,path,name,etag,size,dir,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .run(id, "file", purpose, item.path, safeName(path.basename(item.path)), item.etag ?? null, Math.max(0, item.size ?? 0), dir, "queued", now, now);
      }
      ids.push(id);
    }
    this.changed();
    this.pump();
    return ids;
  }

  pause(id: string) {
    this.preferred.delete(id);
    for (const job of this.family(id)) {
      if (job.status === "queued" || job.status === "running" || job.status === "listing") {
        this.running.get(job.id)?.abort();
        this.update(job.id, { status: "paused" });
      }
    }
    this.changed();
  }

  resume(id: string) {
    for (const job of this.family(id)) {
      if (job.status === "paused" || job.status === "failed") this.update(job.id, { status: job.kind === "folder" && !this.children(job.id).length ? "listing" : "queued", error: null });
    }
    const top = this.job(id);
    if (top?.kind === "folder" && top.status === "listing") void this.listFolder(top);
    this.changed();
    this.pump();
  }

  /** 取消：停止并删除没下载完的 .part 文件；已完成的文件保留。任务从列表中移除。 */
  async cancel(id: string) {
    const opening = this.opening.get(id);
    for (const job of this.family(id)) {
      this.running.get(job.id)?.abort();
      if (!opening && job.kind === "file" && job.status !== "done") discardPart(job);
    }
    this.remove(id);
    // 工作文件由 OpenStorage 在写入句柄关闭后统一清理。
    if (opening) await opening;
  }

  /** 从列表中移除（不删除已下载的文件）。 */
  remove(id: string) {
    this.preferred.delete(id);
    for (const job of this.family(id)) { this.running.get(job.id)?.abort(); this.db.prepare("DELETE FROM downloads WHERE id=?").run(job.id); }
    this.changed();
    this.pump();
  }

  /** 顶层任务（文件夹汇总子任务）；最新的在前。 */
  list(limit = 500): DownloadSummary[] {
    const tops = this.rows("SELECT * FROM downloads WHERE parent IS NULL ORDER BY created_at DESC LIMIT ?", limit);
    const running = this.runningChildren();
    return tops.map(job => this.summary(job, running));
  }

  /** 每次刷新只读一次进行中子任务的进度，避免为每个历史文件夹重复读取同一批任务。 */
  private runningChildren() {
    const totals = new Map<string, { delta: number; speed: number }>();
    for (const id of this.running.keys()) {
      const child = this.job(id);
      if (!child?.parent) continue;
      const current = totals.get(child.parent) ?? { delta: 0, speed: 0 };
      current.delta += (this.progress.get(id) ?? child.bytes) - child.bytes;
      current.speed += this.speed(id);
      totals.set(child.parent, current);
    }
    return totals;
  }

  summary(job: DownloadJob, running?: ReadonlyMap<string, { delta: number; speed: number }>): DownloadSummary {
    const base = { id: job.id, kind: job.kind, purpose: job.purpose, path: job.path, name: job.name, target: job.target, created_at: job.created_at, updated_at: job.updated_at, local: job.local };
    if (job.kind === "file") {
      return { ...base, status: job.status, bytes: this.progress.get(job.id) ?? job.bytes, size: job.size, files: 1, doneFiles: job.status === "done" ? 1 : 0,
        failedFiles: job.status === "failed" ? 1 : 0, error: job.error, speed: this.speed(job.id) };
    }
    const rows = this.db.prepare("SELECT status, COUNT(*) AS n, SUM(size) AS size, SUM(bytes) AS bytes FROM downloads WHERE parent=? GROUP BY status").all(job.id) as { status: Status; n: number; size: number; bytes: number }[];
    const count = (status: Status) => Number(rows.find(row => row.status === status)?.n ?? 0);
    const files = rows.reduce((sum, row) => sum + Number(row.n), 0);
    const live = (running ?? this.runningChildren()).get(job.id);
    const bytes = rows.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0) + (live?.delta ?? 0);
    const status: Status = job.status === "listing" || job.status === "paused" && files === 0 ? job.status
      : count("running") ? "running" : count("queued") ? "queued" : count("paused") ? "paused" : count("failed") ? "failed" : job.status === "failed" ? "failed" : "done";
    const speed = live?.speed ?? 0;
    const firstError = count("failed") ? (this.db.prepare("SELECT error FROM downloads WHERE parent=? AND status='failed' LIMIT 1").get(job.id) as { error: string } | undefined)?.error ?? null : job.error;
    return { ...base, status, bytes, size: rows.reduce((sum, row) => sum + Number(row.size ?? 0), 0), files, doneFiles: count("done"), failedFiles: count("failed"), error: firstError, speed };
  }

  job(id: string): DownloadJob | null { return this.closed ? null : this.rows("SELECT * FROM downloads WHERE id=?", id)[0] ?? null; }
  active() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM downloads WHERE status='listing' OR (kind='file' AND status IN ('queued','running'))").get();
    return Number(row?.n ?? 0);
  }

  activeTransfers() {
    // 文件夹含多个正在传输的子文件时只占一个侧栏计数。
    return Number(this.db.prepare("SELECT COUNT(DISTINCT COALESCE(parent,id)) AS n FROM downloads WHERE status IN ('listing','queued','running') AND purpose='save' AND (kind='file' OR status='listing')").get()?.n ?? 0);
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
    if (!this.db.prepare("SELECT 1 FROM downloads WHERE status='queued' AND (id=? OR parent=?) AND kind='file' AND purpose='save' LIMIT 1").get(id, id))
      throw new Error("这项下载已不在排队");
    this.preferred.delete(id);
    this.preferred.add(id);
    this.pump();
  }

  private nextPriority() {
    while (this.preferred.size) {
      const id = [...this.preferred].at(-1)!;
      const next = this.rows("SELECT * FROM downloads WHERE status='queued' AND (id=? OR parent=?) AND kind='file' AND purpose='save' ORDER BY created_at, rowid LIMIT ?", id, id, this.running.size + 1).find(job => !this.running.has(job.id));
      if (next) return next;
      this.preferred.delete(id);
    }
  }

  private pump() {
    if (this.closed) return;
    const limit = Math.max(1, this.options.settings().filesAtOnce);
    while (this.running.size < limit) {
      const next = this.nextPriority() ?? this.rows("SELECT * FROM downloads WHERE kind='file' AND status='queued' ORDER BY created_at, rowid LIMIT ?", this.running.size + 1).find(job => !this.running.has(job.id));
      if (!next) break;
      const controller = new AbortController();
      this.running.set(next.id, controller);
      this.update(next.id, { status: "running", error: null });
      const work = this.runFile(next, controller.signal).finally(() => {
        this.opening.delete(next.id);
        this.running.delete(next.id);
        this.progress.delete(next.id);
        this.speeds.delete(next.id);
        this.changed();
        this.pump();
      });
      if (next.purpose === "open") this.opening.set(next.id, work);
    }
  }

  private async listFolder(folder: DownloadJob) {
    try {
      // 根目录名重名时加序号；之后的子任务都放在这个目录下。
      const root = folder.target ?? uniquePath(folder.dir, folder.name, true);
      checkDirectory(folder.dir);
      directoryUnder(folder.dir, root, true);
      this.update(folder.id, { target: root });
      const known = new Set((this.db.prepare("SELECT path FROM downloads WHERE parent=?").all(folder.id) as { path: string }[]).map(row => row.path));
      const queue = [folder.path];
      while (queue.length) {
        const prefix = queue.shift()!;
        let cursor: string | null = null;
        do {
          if (this.job(folder.id)?.status !== "listing") return;
          const response = await this.options.upstream(`/api/user/v1/list?prefix=${encodeURIComponent(prefix)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
          if (!response.ok) { await response.body?.cancel(); throw new Error(response.status === 404 ? "文件夹已不存在" : `无法列出文件夹（HTTP ${response.status}）`); }
          const page = await response.json() as { objects: { key: string; etag: string; size: number }[]; common_prefixes: string[]; next_cursor: string | null };
          const dir = path.join(root, ...relativeParts(folder.path, prefix));
          checkDirectory(folder.dir);
          directoryUnder(folder.dir, dir, true);
          if (this.job(folder.id)?.status !== "listing") return;
          const now = Date.now();
          for (const file of page.objects) {
            if (!file.key.startsWith(prefix) || file.key.endsWith("/") || known.has(file.key)) continue;
            known.add(file.key);
            this.db.prepare("INSERT INTO downloads(id,kind,parent,purpose,path,name,etag,size,dir,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
              .run(newId(), "file", folder.id, folder.purpose, file.key, safeName(path.basename(file.key)), file.etag, file.size, dir, "queued", now, now);
          }
          queue.push(...page.common_prefixes.filter(key => key.startsWith(prefix) && key.length > prefix.length && key.endsWith("/")));
          cursor = page.next_cursor;
          this.changed();
          this.pump();
        } while (cursor);
      }
      this.update(folder.id, { status: "queued" });
      this.checkFinished(folder.id);
    } catch (error) {
      if (this.job(folder.id)?.status === "listing") this.update(folder.id, { status: "failed", error: message(error) });
    }
    this.changed();
    this.pump();
  }

  private async runFile(job: DownloadJob, signal: AbortSignal) {
    try {
      checkDirectory(job.dir);
      let target = job.target;
      if (!target || !job.partId || !fs.lstatSync(target + ".part", { throwIfNoEntry: false })) {
        // 每个外部编辑任务有自己的目录。临时文件必须与预先登记的名称完全一致。
        target = job.purpose === "open" ? path.join(job.dir, job.name) : uniquePath(job.dir, job.name, false);
        const fd = fs.openSync(target + ".part", "wx", 0o600);
        try {
          const partId = fileIdentity(fs.fstatSync(fd, { bigint: true }));
          this.update(job.id, { target, part_id: partId, bytes: 0, chunks: null });
          job = { ...job, target, partId };
        } finally { fs.closeSync(fd); }
      }
      const part = ownedPart(job);
      const file = await openExisting(part, fs.constants.O_RDWR, job.partId!);
      try {
        if (signal.aborted) return;
        const done = job.etag && await this.fromLocal(job, file, signal);
        if (!done) await this.fromServer(job, file, signal);
      } finally { await file.close(); }
      if (signal.aborted) return;
      // 不用可能替换已有目标的 rename。优先硬链接发布，不支持硬链接的磁盘用独占复制。
      const final = job.purpose !== "open" && fs.lstatSync(target, { throwIfNoEntry: false }) ? uniquePath(job.dir, job.name, false) : target;
      await publishPart(job, final);
      if (this.closed || signal.aborted) return;
      this.update(job.id, { status: "done", target: final, bytes: this.job(job.id)?.size ?? job.size, error: null });
      const finished = this.job(job.id);
      if (finished) this.options.onDone?.(finished);
      this.checkFinished(job.parent ?? job.id);
    } catch (error) {
      if (signal.aborted || !this.job(job.id)) return;
      // 文件已不存在、没有权限：重试也没有用，删除下载了一半的 .part。
      if (error instanceof Fatal) discardPart(job);
      this.update(job.id, { status: "failed", error: message(error) });
      this.checkFinished(job.parent ?? job.id);
    }
  }

  /** 本机有同一版本（加密副本，或同步文件夹里的原件）：逐块写出，不走网络。 */
  private async fromLocal(job: DownloadJob, file: fs.promises.FileHandle, signal: AbortSignal) {
    const copy = await this.options.localCopy?.(job.etag!, job.path);
    if (!copy) return false;
    try {
      if (signal.aborted) return true;
      await file.truncate(0);
      this.update(job.id, { bytes: 0, chunks: null });
      let written = 0;
      for (let index = 0; index < copy.blocks; index++) {
        if (signal.aborted) return true;
        const data = await copy.read(index);
        if (!data) return false;
        await file.write(data, 0, data.length, written);
        written += data.length;
        this.progress.set(job.id, written);
      }
      if (written !== copy.size) return false;
      this.update(job.id, { local: 1, size: copy.size });
      return true;
    } finally {
      copy.release();
    }
  }

  /** 按区间多连接下载；区间完成情况保存在任务里，断点续传。 */
  private async fromServer(job: DownloadJob, file: fs.promises.FileHandle, signal: AbortSignal) {
    if (signal.aborted) return;
    let current = this.job(job.id)!;
    if (!current.etag) current = await this.refreshVersion(current, file, signal);
    for (let restart = 0; ; restart++) {
      if (signal.aborted) return;
      const chunks = Math.max(1, Math.ceil(current.size / CHUNK));
      const bitmap = this.bitmap(current.id, chunks);
      try {
        if (current.size === 0) return;
        const workers = Math.min(chunks, await this.connections());
        let cursor = 0;
        const next = () => { while (cursor < chunks && hasBit(bitmap, cursor)) cursor++; return cursor < chunks ? cursor++ : -1; };
        // 等本轮所有写入退出后再截断或关闭句柄，防止旧版本的并发分块写进新版本。
        const stop = new AbortController();
        const active = AbortSignal.any([signal, stop.signal]);
        const results = await Promise.allSettled(Array.from({ length: workers }, async () => {
          for (let index = next(); index >= 0 && !active.aborted; index = next()) {
            try { await this.fetchChunk(current, file, index, active); }
            catch (error) { stop.abort(error); throw error; }
            bitmap[index >> 3] |= 1 << (index & 7);
            this.saveChunks(current.id, bitmap);
          }
        }));
        const failed = results.find(result => result.status === "rejected");
        if (failed) throw stop.signal.reason ?? failed.reason;
        return;
      } catch (error) {
        if (!(error instanceof VersionChanged) || restart >= 2) throw error;
        // 文件在别处被修改：取得新版本，从头下载。
        current = await this.refreshVersion(current, file, signal);
      }
    }
  }

  private async fetchChunk(job: DownloadJob, file: fs.promises.FileHandle, index: number, signal: AbortSignal) {
    const start = index * CHUNK, end = Math.min(job.size, start + CHUNK) - 1;
    for (let attempt = 0; ; attempt++) {
      let position = start;
      try {
        const response = await this.options.upstream(contentUrl(job.path), { signal,
          headers: { range: `bytes=${start}-${end}`, "if-range": `"${job.etag}"`, "x-tessera-background": "cache" } });
        if (response.status === 200 || (response.status === 206 && unquote(response.headers.get("etag")) !== job.etag)) { await response.body?.cancel(); throw new VersionChanged(); }
        if (response.status !== 206) { await response.body?.cancel(); throw statusError(response.status); }
        for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
          await this.bucket.take(piece.length);
          await file.write(piece, 0, piece.length, position);
          position += piece.length;
          this.count(job.id, piece.length);
        }
        if (position !== end + 1) throw new Error("连接提前结束");
        return;
      } catch (error) {
        this.count(job.id, start - position);
        if (signal.aborted || error instanceof VersionChanged || error instanceof Fatal || attempt >= RETRIES) throw error;
        await sleep(Math.min(15_000, 1000 * 2 ** attempt), signal);
      }
    }
  }

  /** 不带 If-Range 请求第一个字节，取得当前版本与大小；清空已下载的区间。 */
  private async refreshVersion(job: DownloadJob, file: fs.promises.FileHandle, signal: AbortSignal): Promise<DownloadJob> {
    const response = await this.options.upstream(contentUrl(job.path), { headers: { range: "bytes=0-0" }, signal });
    await response.body?.cancel();
    if (response.status !== 206 && response.status !== 200) throw statusError(response.status);
    const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
    const size = total !== undefined ? Number(total) : Number(response.headers.get("content-length") ?? 0);
    this.update(job.id, { etag: unquote(response.headers.get("etag")), size, bytes: 0, chunks: null });
    this.progress.set(job.id, 0);
    await file.truncate(0);
    return this.job(job.id)!;
  }

  private async connections() {
    const wanted = Math.max(1, Math.min(16, Math.round(this.options.settings().connections)));
    if (this.readLimit === null) {
      try {
        const response = await this.options.upstream("/api/user/v1/upload-config");
        const value = response.ok ? await response.json() as { read_concurrency?: unknown; cache_concurrency?: unknown } : {};
        const limit = typeof value.cache_concurrency === "number" ? value.cache_concurrency : value.read_concurrency;
        this.readLimit = typeof limit === "number" && limit > 0 ? limit : 16;
      } catch { return Math.min(wanted, 2); }
    }
    return Math.min(wanted, this.readLimit);
  }

  /** 一次下载全部结束（成功或有失败）时通知一次。 */
  private checkFinished(id: string) {
    const top = this.job(id);
    if (!top) return;
    const summary = this.summary(top);
    if (summary.status === "done" || summary.status === "failed") this.options.onFinished?.(summary);
    this.changed();
  }

  // ---------- 进度与存取 ----------

  private count(id: string, bytes: number) {
    this.progress.set(id, (this.progress.get(id) ?? this.job(id)?.bytes ?? 0) + bytes);
    const now = Date.now();
    const speed = this.speeds.get(id) ?? { bytes: 0, since: now, value: 0 };
    speed.bytes += bytes;
    if (now - speed.since >= 1000) { speed.value = speed.bytes * 1000 / (now - speed.since); speed.bytes = 0; speed.since = now; }
    this.speeds.set(id, speed);
    this.changed();
  }
  private speed(id: string) { const value = this.speeds.get(id); return value && Date.now() - value.since < 3000 ? value.value : 0; }

  private bitmap(id: string, chunks: number): Buffer {
    const row = this.db.prepare("SELECT chunks FROM downloads WHERE id=?").get(id) as { chunks: Uint8Array | null } | undefined;
    const value = row?.chunks ? Buffer.from(row.chunks) : null;
    return value && value.length === Math.ceil(chunks / 8) ? value : Buffer.alloc(Math.ceil(chunks / 8));
  }
  private saveChunks(id: string, bitmap: Buffer) {
    const job = this.job(id);
    if (!job) return;
    let bytes = 0;
    for (let i = 0; i < Math.ceil(job.size / CHUNK); i++) if (hasBit(bitmap, i)) bytes += Math.min(CHUNK, job.size - i * CHUNK);
    this.db.prepare("UPDATE downloads SET chunks=?, bytes=?, updated_at=? WHERE id=?").run(bitmap, bytes, Date.now(), id);
  }

  private update(id: string, patch: Partial<Record<"status" | "error" | "target" | "part_id" | "etag" | "size" | "bytes" | "local", unknown>> & { chunks?: Buffer | null }) {
    if (this.closed) return;
    const keys = Object.keys(patch);
    if (!keys.length) return;
    this.db.prepare(`UPDATE downloads SET ${keys.map(key => `${key}=?`).join(", ")}, updated_at=? WHERE id=?`)
      .run(...keys.map(key => (patch as Record<string, unknown>)[key] as string | number | null | Buffer), Date.now(), id);
    this.changed();
  }

  private family(id: string): DownloadJob[] {
    const top = this.job(id);
    return top ? [top, ...this.children(id)] : [];
  }
  private children(id: string) { return this.rows("SELECT * FROM downloads WHERE parent=?", id); }

  private rows(sql: string, ...params: (string | number)[]): DownloadJob[] {
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(row => ({
      id: String(row.id), kind: row.kind === "folder" ? "folder" : "file", parent: row.parent == null ? null : String(row.parent), purpose: row.purpose === "open" ? "open" : "save",
      path: String(row.path), name: String(row.name), etag: row.etag == null ? null : String(row.etag), size: Number(row.size), dir: String(row.dir),
      partId: row.part_id == null ? null : String(row.part_id), target: row.target == null ? null : String(row.target), status: String(row.status) as Status, bytes: Number(row.bytes), error: row.error == null ? null : String(row.error),
      created_at: Number(row.created_at), updated_at: Number(row.updated_at), local: Number(row.local) === 1,
    }));
  }

  private changed() {
    if (this.changeTimer || this.closed) return;
    this.changeTimer = setTimeout(() => { this.changeTimer = null; this.options.onChange?.(); }, 300);
    this.changeTimer.unref?.();
  }
}

// ---------- 工具函数 ----------

function checkDirectory(dir: string) {
  if (path.relative(dir, fs.realpathSync.native(dir))) throw new Error("下载位置已改变，请重新选择");
}

function ownedPart(job: DownloadJob) {
  if (!job.target || !job.partId || path.dirname(job.target) !== job.dir) throw new Error("无法确认下载临时文件");
  checkDirectory(job.dir);
  const part = job.target + ".part";
  checkFile(part, job.partId);
  return part;
}

function discardPart(job: DownloadJob) {
  try { fs.unlinkSync(ownedPart(job)); } catch { /* 不存在或已被替换时不得触碰同名文件。 */ }
}

async function publishPart(job: DownloadJob, final: string) {
  const part = ownedPart(job);
  try {
    fs.linkSync(part, final);
  } catch (error) {
    if (!["EPERM", "ENOTSUP", "EXDEV", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    await fs.promises.copyFile(part, final, fs.constants.COPYFILE_EXCL);
    discardPart(job);
    return;
  }
  fs.unlinkSync(part);
}

const newId = () => randomBytes(9).toString("base64url");
const hasBit = (bitmap: Uint8Array, index: number) => (bitmap[index >> 3] & (1 << (index & 7))) !== 0;
const contentUrl = (filePath: string) => `/api/user/v1/content?path=${encodeURIComponent(filePath)}`;
const unquote = (value: string | null) => value ? value.replace(/^W\//, "").replace(/^"|"$/g, "") : "";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

function statusError(status: number) {
  if (status === 404) return new Fatal("文件已不存在或已被移走");
  if (status === 401) return new Fatal("登录已过期，请重新登录后重试");
  if (status === 403 || status === 423) return new Fatal("没有权限读取这个文件");
  return new Error(`服务器暂时无法提供文件（HTTP ${status}）`);
}

const reservedName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** 本机文件名：去掉路径分隔符与 Windows 不允许的字符。 */
export function safeName(name: string) {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().replace(/[. ]+$/, "");
  return reservedName.test(cleaned) ? "_" + cleaned : cleaned || "未命名";
}

/** 文件夹前缀之下的相对目录（逐段清理为本机可用的名称）。 */
function relativeParts(root: string, prefix: string) {
  return prefix.slice(root.length).split("/").filter(Boolean).map(safeName);
}

/** 目录里不重名的路径：「名称 (1).ext」「名称 (2).ext」……下载中的 .part 也算占用。 */
export function uniquePath(dir: string, name: string, folder: boolean) {
  const ext = folder ? "" : path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 0; ; n++) {
    const candidate = path.join(dir, n ? `${stem} (${n})${ext}` : name);
    if (!fs.lstatSync(candidate, { throwIfNoEntry: false }) && (folder || !fs.lstatSync(candidate + ".part", { throwIfNoEntry: false }))) return candidate;
  }
}

/** 下载位置下的子文件夹：逐段核对，拒绝 ..、盘符、绝对路径与保留字符，结果必须仍在下载位置之内。 */
export function subfolderOf(root: string, value: unknown): string {
  if (typeof value !== "string" || value.length > 300) throw new Error("子文件夹不正确");
  const parts = value.replace(/\\/g, "/").replace(/\/+$/, "").split("/").map(part => part.trim());
  if (!parts.length || parts.length > 8 || parts.some(part => !part || reservedName.test(part) || part === "." || part === ".." || part.endsWith(".") || part.length > 120 || /[<>:"|?*\u0000-\u001f]/.test(part))) {
    throw new Error("子文件夹只能是下载位置下的相对路径");
  }
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  if (!target.startsWith(base + path.sep)) throw new Error("子文件夹只能是下载位置下的相对路径");
  directoryUnder(base, target);
  return target;
}
