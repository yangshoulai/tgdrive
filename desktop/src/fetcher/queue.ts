// 本机下载任务队列（docs/desktop-client-design.md §7.9）：直链与 M3U8 在本机下载（M3U8 再用自带的 FFmpeg 封装为 MP4），
// 完成后交给上传队列存入 Tessera，封面由页面在上传完成后生成。任务持久保存，退出重开后继续。
// 不依赖 Electron（网络、上传与 FFmpeg 路径由外壳注入），便于在 Node 中测试（desktop/test/fetcher.test.mjs）。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkFile, directoryUnder } from "../local-paths.js";
import { safeName } from "../transfer/downloads.js";
import { fileType } from "../engine/catalog.js";
import { infoHashOf, type MagnetManager, type MagnetSource } from "./magnet.js";
import { normalPath } from "../assistant-access.js";
import { TokenBucket } from "../transfer/throttle.js";
import { blockCount, downloadDirect, sizeOfCompletedBlocks } from "./direct.js";
import { downloadTrack, inspectTrack, mux, type Track } from "./hls.js";
import { defragment, fileIsFragmented, remoteVerdict } from "./mp4.js";
import { Cancelled, type Fetcher } from "./http.js";
import { Tickets, loadPlaylist, parseInput, type DownloadType, type Logins, type ParseResult, type PlatformSource } from "./probe.js";
import type { YtDlp } from "./ytdlp.js";
import { filename, requestAt, type FetchRequest } from "./request.js";
import { replace } from "../replace.js";

export const PRIVATE_PREFIX = ".tgdrive/private/";
const MARGIN = 64 * 1024 * 1024;

export type FetchStatus = "queued" | "running" | "uploading" | "paused" | "done" | "failed";
/** unchanged：优化视频时发现结构正常、不需要转换，任务直接完成（只用于 remux 任务的完成状态）。 */
export type FetchPhase = "downloading" | "muxing" | "preparing" | "uploading" | "unchanged" | null;
/** 优化视频（remux）任务的来源：云端文件的路径与开始时的版本。 */
export type CloudVideo = { path: string; etag: string; size: number; type?: string | null };
export type FetchSettings = { /** 字节/秒，0 不限。 */ limit: number; tasks: number; connections: number };
export type UploadState = { status: string; bytes: number; size: number; error: string | null; waitingAccess?: boolean } | null;
export type FetchOptions = {
  db: string; root: string; fetcher: Fetcher;
  ffmpeg: () => string | null;
  /** 平台视频（YouTube、X）的下载器；没有时平台链接交给服务器。 */
  platform?: YtDlp | null;
  magnets?: MagnetManager;
  settings: () => FetchSettings;
  /** 云端路径是否已有文件（重名时自动加序号）。 */
  exists: (remote: string) => Promise<boolean>;
  upload: (item: { local: string; path: string; size: number; mtime: number; type: string; ifMatch?: string }, destination: string) => string;
  /** 读取云端文件（优化视频）：start 起的内容，length 省略时读到末尾。没有时不能优化视频。 */
  cloud?: (remote: string, start: number, length: number | null, signal: AbortSignal) => Promise<Response>;
  uploadState: (batch: string) => UploadState;
  uploadControl: (batch: string, action: "pause" | "resume" | "cancel") => void | Promise<void>;
  privateAccess: () => string | null;
  onFinished?: (task: FetchSummary) => void;
  onChange?: () => void;
  /** 加密保存请求参数（来源请求头里的 Cookie、平台登录 Cookie）：应用里是 safeStorage（钥匙串／DPAPI）。没有时明文保存。 */
  protect?: { seal: (text: string) => string; open: (text: string) => string } | null;
  /** 保存的平台账号（设置 →「平台账号」）。 */
  logins?: Logins | null;
  /** 写入主进程日志（不含地址与文件名）。 */
  log?: (level: "warn" | "error", detail: string) => void;
};
export type FetchSummary = {
  id: string; kind: "http" | "hls" | "platform" | "magnet" | "remux"; site: "x" | "youtube" | null; name: string; destination: string; target: string | null; private: boolean; status: FetchStatus; phase: FetchPhase;
  bytes: number; size: number | null; percent: number | null; speed: number; error: string | null; source_host: string; waitingAccess: boolean;
  /** 运行中的状态说明（磁力任务：正在连接节点、等待重连等）。 */
  detail: string | null;
  created_at: number; finished_at: number | null;
};
type Row = {
  id: string; kind: "http" | "hls" | "platform" | "magnet" | "remux"; name: string; destination: string; target: string | null; source: string; audio: string | null; platform: string | null; size: number | null; type: string | null;
  ranged: number; status: FetchStatus; phase: FetchPhase; bytes: number; units: number; units_done: number; blocks: Uint8Array | null; error: string | null;
  upload: string | null; output: number; waiting: number; created_at: number; updated_at: number; finished_at: number | null;
};

const newId = () => randomBytes(9).toString("base64url");
/** 加密保存的列以这个前缀开头；没有前缀的是旧版本留下的明文。 */
const SEALED = "sealed1:";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class FetchQueue {
  private readonly db: DatabaseSync;
  private readonly tickets = new Tickets();
  private readonly bucket: TokenBucket;
  private readonly running = new Map<string, AbortController>();
  private readonly importing = new Set<string>();
  private readonly live = new Map<string, { bytes: number; mux: number }>();
  /** 磁力任务的状态说明（正在连接节点、等待重连等），只在运行时有。 */
  private readonly details = new Map<string, string>();
  /** 因网络设置更改而暂停的磁力任务。 */
  private readonly networkPaused = new Set<string>();
  private readonly speeds = new Map<string, { bytes: number; since: number; value: number }>();
  /** 正在执行的任务类型：磁力和平台视频（yt-dlp 子进程）不经过 net.request，状态栏的速度要另外加上它们。 */
  private readonly runningKinds = new Map<string, string>();
  /** 列表刷新不反复调用钥匙串或 DPAPI。只保留普通任务的展示字段，绝不保留解密后的请求。 */
  private searchVersion = 0;
  private searchRequest = 0;
  private matchCache?: { scope: string; ids: string[] };
  private readonly origins = new Map<string, Pick<FetchSummary, "site" | "source_host">>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly options: FetchOptions) {
    fs.mkdirSync(path.dirname(options.db), { recursive: true });
    fs.mkdirSync(options.root, { recursive: true });
    this.db = new DatabaseSync(options.db);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS fetches (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, destination TEXT NOT NULL, target TEXT, source TEXT NOT NULL, audio TEXT,
        size INTEGER, type TEXT, ranged INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, phase TEXT, bytes INTEGER NOT NULL DEFAULT 0,
        units INTEGER NOT NULL DEFAULT 0, units_done INTEGER NOT NULL DEFAULT 0, blocks BLOB, error TEXT, upload TEXT, output INTEGER NOT NULL DEFAULT 0,
        waiting INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER);
      CREATE INDEX IF NOT EXISTS fetches_status ON fetches(status, created_at);
    `);
    // 平台视频的格式与 Cookie（JSON，只在本机）；早期创建的表没有这一列。
    if (!(this.db.prepare("PRAGMA table_info(fetches)").all() as { name: string }[]).some(column => column.name === "platform")) this.db.exec("ALTER TABLE fetches ADD COLUMN platform TEXT");
    this.bucket = new TokenBucket(() => this.options.settings().limit);
    // 旧版本明文保存的未完成任务：启动时改为加密保存（完成的任务已去掉请求参数）。
    if (options.protect) {
      const reseal = this.db.prepare("UPDATE fetches SET source=?, audio=?, platform=? WHERE id=?");
      for (const row of this.rows("SELECT * FROM fetches WHERE status!='done'")) {
        const plain = [row.source, row.audio, row.platform].some(value => value !== null && !value.startsWith(SEALED));
        if (plain) try { reseal.run(this.seal(this.open(row.source)), this.sealOptional(row.audio), this.sealOptional(row.platform), row.id); } catch { /* 下次启动再试 */ }
      }
    }
    // 上次退出时正在进行的任务重新排队，从已下载的部分继续。
    this.db.exec("UPDATE fetches SET status='queued', phase=NULL WHERE status='running'");
  }

  start() {
    // 旧版本从传输页重试成功后，关联的下载任务可能仍停在失败状态。
    for (const row of this.rows("SELECT * FROM fetches WHERE status IN ('failed','uploading','paused') AND upload IS NOT NULL")) {
      const upload = this.options.uploadState(row.upload!);
      if (!upload && row.status === "uploading") this.uploadRemoved(row.upload!);
      else if (upload?.status === "done") this.completeUpload(row, row.target, Promise.resolve(), false);
      else if (row.status !== "uploading" && (upload?.status === "running" || upload?.status === "queued" || upload?.waitingAccess))
        this.update(row.id, { status: "uploading", phase: "uploading", error: null, waiting: 0 });
      else if (upload?.status === "failed" && row.status === "uploading") this.uploadFinished(row.upload!, "failed", upload.error);
    }
    this.pump();
    void this.magnetGc();
  }

  close() {
    this.closed = true;
    this.options.magnets?.cancelParse();
    this.matchCache = undefined; this.searchVersion++;
    this.origins.clear();
    if (this.changeTimer) clearTimeout(this.changeTimer);
    for (const controller of this.running.values()) controller.abort();
    this.db.close();
  }

  // ---------- 解析与新建 ----------

  parse(input: string, type: DownloadType, cookies = "", signal = new AbortController().signal): Promise<ParseResult> {
    return parseInput({ fetcher: this.options.fetcher, tickets: this.tickets, input, type, ffmpeg: Boolean(this.options.ffmpeg()), signal, platform: this.options.platform, cookies, logins: this.options.logins });
  }

  /** 按解析票据新建任务；destination 是云端文件夹（"" 或以 / 结尾）。 */
  add(items: { ticket: string; name?: string }[], destination: string): string[] {
    if (!items.length) throw new Error("请选择要下载的文件");
    const tasks = items.map(item => {
      const ticket = this.tickets.take(item.ticket);
      return { id: newId(), destination, name: filename(item.name || ticket.name), kind: ticket.kind,
        source: JSON.stringify(ticket.request), audio: ticket.audio ? JSON.stringify(ticket.audio) : null,
        platform: ticket.platform ? JSON.stringify(ticket.platform) : null, size: ticket.size, type: ticket.type, ranged: Number(ticket.ranged) };
    });
    return this.enqueue(tasks);
  }

  addMagnet(files: MagnetSource[], destination: string) {
    if (!this.options.protect) throw new Error("系统安全存储不可用，无法保存磁力任务");
    const secret = destination.startsWith(PRIVATE_PREFIX);
    if (!normalPath(secret ? destination.slice(PRIVATE_PREFIX.length) : destination) || (destination && !destination.endsWith("/")))
      throw new Error("磁力目标目录无效");
    if (secret && !this.options.privateAccess()) throw new Error("请先解锁私密空间");
    return this.enqueue(files.map(source => {
      const { path: key, size, type } = source.file;
      if (!normalPath(key) || !key || key.endsWith("/") || Buffer.byteLength(destination + key) > 1024)
        throw new Error("磁力文件路径无效或过长");
      const split = key.lastIndexOf("/") + 1;
      return { id: newId(), kind: "magnet", destination: destination + key.slice(0, split), name: filename(key.slice(split)),
        size, type, source: JSON.stringify(source), audio: null, platform: null, ranged: 0 };
    }));
  }

  /** 优化视频：下载云端的视频，是分段或分块 MP4 时转成普通 MP4，再以新版本覆盖原文件（带 If-Match，旧版本进回收站）。
   *  不需要转换的直接完成。不处理私密空间与系统区的文件。 */
  addRemux(files: CloudVideo[]) {
    if (!this.options.cloud) throw new Error("这个版本不能优化视频");
    if (!this.options.ffmpeg()) throw new Error("没有找到 FFmpeg，无法优化视频");
    if (!files.length || files.length > 200) throw new Error("请选择 1 到 200 个视频");
    return this.enqueue(files.map(file => {
      if (!normalPath(file.path) || !file.path || file.path.endsWith("/") || file.path.startsWith(".tgdrive/") || !/^[0-9a-f-]{8,80}$/i.test(file.etag)
          || !Number.isSafeInteger(file.size) || file.size <= 0)
        throw new Error("视频信息不正确");
      const split = file.path.lastIndexOf("/") + 1;
      return { id: newId(), kind: "remux" as const, destination: file.path.slice(0, split), name: filename(file.path.slice(split)),
        size: file.size, type: file.type || "video/mp4", source: JSON.stringify({ url: "", cloud: file.path, etag: file.etag }), audio: null, platform: null, ranged: 0 };
    }));
  }

  private enqueue(tasks: Pick<Row, "id" | "kind" | "name" | "destination" | "source" | "audio" | "platform" | "size" | "type" | "ranged">[]) {
    const now = Date.now();
    const insert = this.db.prepare(`INSERT INTO fetches(id,kind,name,destination,source,audio,platform,size,type,ranged,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.db.exec("BEGIN");
    try {
      for (const [index, task] of tasks.entries()) {
        insert.run(task.id, task.kind, task.name, task.destination, this.seal(task.source),
          task.audio ? this.seal(task.audio) : null, task.platform ? this.seal(task.platform) : null,
          task.size, task.type, task.ranged, "queued", now + index, now + index);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.changed();
    this.pump();
    this.searchVersion++;
    return tasks.map(task => task.id);
  }

  // ---------- 操作 ----------

  pause(id: string) {
    this.preferred.delete(id);
    const row = this.row(id);
    if (!row || !["queued", "running", "uploading"].includes(row.status)) return;
    if (row.kind === "magnet" && this.live.has(id)) this.update(id, { bytes: this.live.get(id)!.bytes });
    this.running.get(id)?.abort();
    if (row.status === "uploading" && row.upload) void this.options.uploadControl(row.upload, "pause");
    this.update(id, { status: "paused", phase: row.status === "uploading" ? "uploading" : null });
    this.changed();
  }

  /** 继续暂停的任务、重试失败的任务。 */
  resume(id: string) {
    const row = this.row(id);
    if (!row || (row.status !== "paused" && row.status !== "failed")) return;
    if (row.kind === "magnet" && row.destination.startsWith(PRIVATE_PREFIX) && !this.options.privateAccess())
      throw new Error("请先解锁私密空间");
    if (row.upload && this.options.uploadState(row.upload)) {
      void this.options.uploadControl(row.upload, "resume");
      this.update(id, { status: "uploading", phase: "uploading", error: null, waiting: 0 });
    } else this.update(id, { status: "queued", phase: null, error: null, waiting: 0, upload: null });
    this.changed();
    this.pump();
  }

  /** 取消并移除任务：停止下载、放弃未完成的上传，删除本机的临时文件。已存入 Tessera 的文件不受影响。 */
  async cancel(id: string) {
    this.preferred.delete(id);
    const row = this.row(id);
    if (!row) return;
    this.running.get(id)?.abort();
    if (row.upload && row.status !== "done") await this.options.uploadControl(row.upload, "cancel");
    if (this.closed) return;
    this.db.prepare("DELETE FROM fetches WHERE id=?").run(id);
    this.searchVersion++;
    this.origins.delete(id);
    await this.cleanup(id);
    if (row.kind === "magnet") void this.magnetGc();
    this.changed();
    this.pump();
  }

  remove(id: string) { void this.cancel(id); }

  clearFinished() {
    this.matchCache = undefined; this.searchVersion++;
    this.origins.clear();
    this.db.prepare("DELETE FROM fetches WHERE status='done'").run();
    this.changed();
  }

  // 代理切换前终止当前所有 Torrent 连接。排队项也暂停，避免自动降级为直连。
  // 网络设置应用后 resumeMagnets 继续这些任务：仍不满足任务的代理要求时，任务会失败并说明原因。
  pauseMagnets() {
    this.options.magnets?.closeAll();
    for (const row of this.rows("SELECT id FROM fetches WHERE kind='magnet' AND status IN ('queued','running')")) {
      this.pause(row.id);
      this.networkPaused.add(row.id);
    }
  }

  resumeMagnets() {
    const ids = [...this.networkPaused];
    this.networkPaused.clear();
    for (const id of ids) {
      const row = this.row(id);
      if (!row || row.status !== "paused") continue;
      if (row.destination.startsWith(PRIVATE_PREFIX) && !this.options.privateAccess()) { this.update(id, { waiting: 1 }); continue; }
      this.resume(id);
    }
    this.changed();
  }

  /** 页面交来新的私密空间凭据：等待解锁的任务继续。 */
  privateAccessChanged() {
    this.matchCache = undefined; this.searchVersion++; this.searchRequest++;
    if (!this.options.privateAccess()) {
      for (const row of this.rows("SELECT id FROM fetches WHERE kind='magnet' AND status IN ('queued','running') AND destination LIKE ?", PRIVATE_PREFIX + "%")) {
        this.pause(row.id);
        this.update(row.id, { waiting: 1 });
      }
      return;
    }
    this.db.exec("UPDATE fetches SET status='queued', waiting=0, error=NULL WHERE waiting=1 AND status='paused'");
    this.changed();
    this.pump();
  }

  /** 上传队列完成了一个文件：local 是本机路径；imported 结束（成品已保存为本机副本）后删除任务目录。 */
  uploaded(local: string, result: Record<string, unknown>, imported: Promise<unknown>) {
    // 成品路径为 <root>/<任务>/out/<文件名>。普通上传无需遍历全部失败任务。
    const [id, dir] = path.relative(this.options.root, local).split(path.sep);
    if (!id || dir !== "out") return;
    const row = this.row(id);
    if (!row?.upload || row.status === "done" || this.outputPath(row) !== local) return;
    this.completeUpload(row, typeof result.key === "string" ? result.key : row.target, imported, true);
  }

  /** 从「传输」页重试也要恢复下载任务，避免随后再次失败时仍显示上一次的原因。 */
  uploadResumed(batch: string) {
    const row = this.rows("SELECT * FROM fetches WHERE upload=? AND status IN ('failed','paused')", batch)[0];
    if (!row) return;
    this.update(row.id, { status: "uploading", phase: "uploading", error: null, waiting: 0 });
    this.changed();
  }

  private completeUpload(row: Row, target: string | null, imported: Promise<unknown>, notify: boolean) {
    let origin = "";
    if (row.kind !== "magnet") {
      try { origin = new URL(this.peek<FetchRequest>(row.source)!.url).origin; } catch { /* 来源已无法解密也不影响上传结果 */ }
    }
    this.update(row.id, { status: "done", phase: null, error: null, waiting: 0, finished_at: notify ? Date.now() : row.updated_at, target,
      source: JSON.stringify({ url: origin }), audio: null });
    this.importing.add(row.id);
    void imported.catch(() => undefined).then(() => this.cleanup(row.id)).finally(() => this.importing.delete(row.id));
    this.changed();
    if (!notify) return;
    const done = this.row(row.id);
    if (done) this.options.onFinished?.(this.summary(done));
  }

  /** 一批上传结束：失败时保留成品以便重试，关联任务自行发通知。 */
  uploadFinished(batch: string, status: string, error: string | null): boolean {
    const row = this.rows("SELECT * FROM fetches WHERE upload=?", batch)[0];
    if (!row) return false;
    if (status === "failed" && row.status === "uploading") {
      this.update(row.id, { status: "failed", phase: null, error: `上传失败：${error ?? "请重试"}` });
      this.changed();
      const failed = this.row(row.id);
      if (failed) this.options.onFinished?.(this.summary(failed));
    }
    return true;
  }

  /** 不再依赖打开完整历史列表来发现被取消的上传。 */
  uploadRemoved(batch: string) {
    const row = this.db.prepare("SELECT id FROM fetches WHERE status='uploading' AND upload=?").get(batch);
    if (!row) return;
    this.update(String(row.id), { status: "failed", phase: null, error: "上传已取消，重试会重新上传", upload: null });
    this.changed();
  }

  list(limit = 300): FetchSummary[] {
    // 上传任务被用户在传输页移除：任务记为失败，保留成品以便重新上传。
    for (const row of this.rows("SELECT * FROM fetches WHERE status='uploading' AND upload IS NOT NULL"))
      if (!this.options.uploadState(row.upload!)) this.update(row.id, { status: "failed", phase: null, error: "上传已取消，重试会重新上传", upload: null });
    return this.rows("SELECT * FROM fetches ORDER BY created_at DESC LIMIT ?", limit).map(row => this.summary(row));
  }

  private counts() {
    const counts = { active: 0, failed: 0, stopped: 0, completed: 0 };
    const groups = this.db.prepare("SELECT status, COUNT(*) AS n FROM fetches GROUP BY status").all();
    for (const { status, n } of groups) {
      const key = status === "paused" ? "stopped" : status === "done" ? "completed" : status === "failed" ? "failed" : "active";
      counts[key] += Number(n);
    }
    return counts;
  }

  private statusClause(filter: string) {
    return filter === "active" ? "WHERE status IN ('queued','running','uploading')" : filter === "completed" ? "WHERE status='done'"
      : filter === "stopped" ? "WHERE status='paused'" : filter === "failed" ? "WHERE status='failed'" : "";
  }

  /** 仅在内存复用最近一次匹配的编号。搜索不新增持久化索引或保存解密后的请求。 */
  async search(offset: number, limit: number, sort: string, filter: string, query: string, type: string, unlocked: boolean) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500 ||
        typeof query !== "string" || typeof type !== "string" || query.length > 4096) throw new Error("下载任务筛选参数不正确");
    const ticket = ++this.searchRequest, version = this.searchVersion;
    const access = this.options.privateAccess();
    const showPrivate = Boolean(access && unlocked);
    const text = query.trim().toLowerCase();
    const scope = JSON.stringify([version, sort, filter, text, type, showPrivate]);
    let ids = this.matchCache?.scope === scope ? this.matchCache.ids : undefined;
    if (!ids) {
      const where = this.statusClause(filter);
      const scan = this.db.prepare(`SELECT id,kind,name,destination,size,created_at${text ? ",source" : ""}
        FROM fetches ${where} ${where ? "AND" : "WHERE"} id>? ORDER BY id LIMIT 128`);
      const hits: { id: string; value: number }[] = [];
      let after = "", slice = performance.now();
      const check = () => {
        if (this.closed || ticket !== this.searchRequest || access !== this.options.privateAccess()) throw new Error("筛选已取消");
      };
      while (true) {
        const rows = scan.all(after) as Pick<Row,"id"|"kind"|"name"|"destination"|"size"|"created_at"|"source">[];
        for (const row of rows) {
          if (performance.now() - slice > 5) {
            await new Promise<void>(resolve => setImmediate(resolve));
            check(); slice = performance.now();
          }
          const secret = row.destination.startsWith(PRIVATE_PREFIX), locked = secret && !showPrivate;
          if (type && (locked || (row.kind === "http" || row.kind === "magnet" ? fileType(row.name.toLowerCase()) : "video") !== type)) continue;
          if (text && !(locked ? "私密下载任务" : row.name).toLowerCase().includes(text)
            && !(locked ? PRIVATE_PREFIX : row.destination).toLowerCase().includes(text)) {
            if (locked) continue;
            let host = row.kind === "magnet" ? "磁力链接" : this.origins.get(row.id)?.source_host;
            if (!host) {
              try { host = new URL(this.peek<FetchRequest>(row.source)!.url).hostname; } catch { continue; }
            }
            if (!host.toLowerCase().includes(text)) continue;
          }
          hits.push({ id: row.id, value: sort === "large" || sort === "small" ? row.size ?? -1 : row.created_at });
        }
        if (rows.length < 128) break;
        after = rows[rows.length - 1].id;
      }
      check();
      const direction = sort === "large" || sort === "new" ? -1 : 1;
      hits.sort((a,b) => direction * (a.value - b.value) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      ids = hits.map(hit => hit.id);
      if (this.searchVersion === version) this.matchCache = { scope, ids };
    }
    const selected = ids.slice(offset, offset + limit);
    const byId = new Map(selected.length ? this.rows(`SELECT id, kind, name, destination, target, source, platform, size, status, phase, bytes, units,
      units_done, error, upload, waiting, created_at, finished_at FROM fetches WHERE id IN (${selected.map(() => "?").join(",")})`, ...selected).map(row => [row.id, row]) : []);
    return { total: ids.length, counts: this.counts(), tasks: selected.flatMap(id => {
      const row = byId.get(id);
      return row ? [this.summary(row, showPrivate)] : [];
    }) };
  }

  /** 工作区管理页只读取一页，避免历史记录被旧版 list 的 300 条上限截断。 */
  page(offset: number, limit: number, sort: string, filter: string, after?: string) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error("下载任务分页参数不正确");
    this.searchRequest++;
    const counts = this.counts();
    const where = this.statusClause(filter);
    const order = sort === "large" ? "COALESCE(size,-1) DESC" : sort === "small" ? "COALESCE(size,-1)" : sort === "old" ? "created_at" : "created_at DESC";
    const total = where ? counts[filter as keyof typeof counts] : Object.values(counts).reduce((a, b) => a + b, 0);
    // 条件搜索按主键向后扫描，避免每一批重排完整历史。只读取列表所需列。
    if (typeof after === "string") {
      const rows = this.rows(`SELECT id, kind, name, destination, target, source, platform, size, status, phase, bytes, units,
        units_done, error, upload, waiting, created_at, finished_at FROM fetches ${where} ${where ? "AND" : "WHERE"} id>? ORDER BY id LIMIT ?`, after, limit);
      return { total, counts, tasks: rows.map(row => this.summary(row)) };
    }
    // 先定位编号再读取详情，不参与排序的请求参数和分片位图不进入排序缓冲区。
    const rows = this.rows(`WITH page AS MATERIALIZED (SELECT id FROM fetches ${where} ORDER BY ${order}, id LIMIT ? OFFSET ?)
      SELECT f.* FROM page JOIN fetches f ON f.id=page.id ORDER BY ${order}, f.id`, limit, offset);
    return { total, counts, tasks: rows.map(row => this.summary(row)) };
  }

  active() { return Number((this.db.prepare("SELECT COUNT(*) AS n FROM fetches WHERE status IN ('queued','running')").get() as { n: number }).n); }
  activeTasks() { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM fetches WHERE status IN ('queued','running','uploading') AND waiting=0").get()?.n ?? 0); }

  hasUnfinished() { return Boolean(this.db.prepare("SELECT 1 FROM fetches WHERE status!='done' LIMIT 1").get()); }

  // ---------- 调度 ----------

  currentSpeed() {
    let total = 0;
    const now = Date.now();
    for (const [id, sample] of this.speeds) if (this.running.has(id) && now - sample.since < 3000) total += sample.value;
    return Math.round(total);
  }

  /** 不经过 net.request 的下载速度（磁力、平台视频），与流量计数相加时不重复。 */
  unmeteredSpeed() {
    let total = 0;
    const now = Date.now();
    for (const [id, sample] of this.speeds) {
      const kind = this.runningKinds.get(id);
      if ((kind === "magnet" || kind === "platform") && now - sample.since < 3000) total += sample.value;
    }
    return Math.round(total);
  }

  // 临时调整调度顺序，保留原始添加时间，不抢占已在执行的任务。
  private readonly preferred = new Set<string>();
  prioritize(id: string) {
    const task = this.row(id);
    if (!task || task.status !== "queued" || task.destination.startsWith(PRIVATE_PREFIX) && !this.options.privateAccess())
      throw new Error("这项下载任务已不在排队");
    this.preferred.delete(id);
    this.preferred.add(id);
    this.pump();
  }

  private nextPriority() {
    while (this.preferred.size) {
      const id = [...this.preferred].at(-1)!;
      const next = this.rows("SELECT * FROM fetches WHERE status='queued' AND id=? ORDER BY created_at, rowid LIMIT ?", id, this.running.size + 1).find(job => !this.running.has(job.id));
      if (next) return next;
      this.preferred.delete(id);
    }
  }

  private pump() {
    if (this.closed) return;
    const limit = Math.max(1, this.options.settings().tasks);
    while (this.running.size < limit) {
      const next = this.nextPriority() ?? this.rows("SELECT * FROM fetches WHERE status='queued' ORDER BY created_at LIMIT ?", this.running.size + 1).find(row => !this.running.has(row.id));
      if (!next) break;
      if (next.kind === "magnet" && next.destination.startsWith(PRIVATE_PREFIX) && !this.options.privateAccess()) {
        this.update(next.id, { status: "paused", waiting: 1, phase: null });
        this.changed();
        continue;
      }
      const controller = new AbortController();
      this.running.set(next.id, controller);
      this.runningKinds.set(next.id, next.kind);
      this.update(next.id, { status: "running", error: null });
      void this.run(next, controller.signal).finally(async () => {
        // 取消可能发生在磁盘操作中，等写入实际结束后再兜底清理。
        if (!this.closed && !this.row(next.id)) await this.cleanup(next.id);
        this.running.delete(next.id);
        this.runningKinds.delete(next.id);
        this.live.delete(next.id);
        this.speeds.delete(next.id);
        this.changed();
        this.pump();
      });
    }
  }

  private async run(task: Row, signal: AbortSignal) {
    try {
      if (!task.output || !fs.existsSync(this.outputPath(task))) {
        this.update(task.id, { output: 0 });
        if (task.kind === "magnet") await this.runMagnet(task, signal);
        else if (task.kind === "hls") await this.runHls(task, signal);
        else if (task.kind === "platform") await this.runPlatform(task, signal);
        else if (task.kind === "remux") { if (!await this.runRemux(task, signal)) return; }
        else await this.runHttp(task, signal);
        if (signal.aborted) return;
        this.update(task.id, { output: 1 });
      }
      await this.handoff(task.id, signal);
    } catch (error) {
      if (signal.aborted || error instanceof Cancelled || !this.row(task.id)) return;
      this.update(task.id, { status: "failed", phase: null, error: message(error) });
      const failed = this.row(task.id);
      if (failed) this.options.onFinished?.(this.summary(failed));
    }
  }

  private dir(id: string) {
    if (!/^[A-Za-z0-9_-]{12}$/.test(id)) throw new Error("下载任务编号不正确");
    const dir = path.join(this.options.root, id);
    directoryUnder(path.dirname(this.options.root), dir);
    return dir;
  }
  private outputPath(row: Pick<Row, "id" | "name">) {
    const dir = path.join(this.dir(row.id), "out");
    directoryUnder(this.options.root, dir);
    const file = path.join(dir, safeName(row.name));
    if (fs.lstatSync(file, { throwIfNoEntry: false })) checkFile(file);
    return file;
  }

  /** 只对磁盘上确实存在的任务目录查询，不拉取历史任务列表或来源。 */
  directoryState(id: string) {
    if (this.closed || this.running.has(id) || this.importing.has(id)) return "busy";
    const row = this.db.prepare("SELECT status,name FROM fetches WHERE id=?").get(id);
    return !row ? "orphan" : row.status === "done" ? "out/" + safeName(String(row.name)) : "busy";
  }

  private async cleanup(id: string) {
    try { await fs.promises.rm(this.dir(id), { recursive: true, force: true }); } catch { /* 不跟随被替换的目录。 */ }
  }

  private async freeSpace() {
    try { const stat = await fs.promises.statfs(this.options.root); return stat.bavail * stat.bsize; } catch { return Infinity; }
  }

  private progress(id: string, bytes: number) {
    const live = this.live.get(id) ?? { bytes: 0, mux: 0 };
    live.bytes += bytes;
    this.live.set(id, live);
    if (bytes > 0) {
      const now = Date.now(), speed = this.speeds.get(id) ?? { bytes: 0, since: now, value: 0 };
      speed.bytes += bytes;
      if (now - speed.since >= 1000) { speed.value = speed.bytes * 1000 / (now - speed.since); speed.bytes = 0; speed.since = now; }
      this.speeds.set(id, speed);
    }
    this.changed();
  }

  private async runMagnet(task: Row, signal: AbortSignal) {
    const manager = this.options.magnets;
    if (!manager) throw new Error("当前版本不支持磁力下载");
    const source = JSON.parse(this.open(task.source)) as MagnetSource;
    const dir = this.dir(task.id);
    directoryUnder(this.options.root, path.join(dir, "out"), true);
    const free = await this.freeSpace();
    signal.throwIfAborted();
    if (free < source.file.size * 2 + MARGIN) throw new Error("磁盘空间不足，请清理后重试");
    this.update(task.id, { phase: "downloading" });
    this.live.set(task.id, { bytes: task.bytes, mux: 0 });
    let last = 0;
    const save = () => { last = Date.now(); this.update(task.id, { bytes: this.live.get(task.id)?.bytes ?? 0 }); };
    try {
      await manager.download(source, {
        output: this.outputPath(task), signal,
        // 与直链任务共用同一个限速额度，作用在节点连接的读取上。
        take: bytes => this.bucket.take(bytes),
        progress: bytes => {
          if (signal.aborted) return;
          this.progress(task.id, bytes);
          if (Date.now() - last > 1000) save();
        },
        base: bytes => {
          if (signal.aborted) return;
          this.live.set(task.id, { bytes, mux: 0 });
          this.speeds.delete(task.id);
          save();
          this.changed();
        },
        detail: text => {
          if (signal.aborted || this.details.get(task.id) === (text ?? undefined)) return;
          if (text) this.details.set(task.id, text); else this.details.delete(task.id);
          this.changed();
        },
      });
    } finally {
      this.details.delete(task.id);
      if (!signal.aborted) save();
    }
    void this.magnetGc();
  }

  /** 删除已不需要的种子分片和元数据：只保留还有文件没下载完的种子。 */
  async magnetGc() {
    const manager = this.options.magnets;
    if (!manager || this.closed) return;
    const keep = new Set<string>();
    for (const row of this.rows("SELECT source FROM fetches WHERE kind='magnet' AND status!='done' AND output=0")) {
      const source = this.peek<MagnetSource>(row.source);
      if (!source) continue;
      try { keep.add(source.infoHash ?? infoHashOf(source.magnet)); } catch { /* 来源无效 */ }
    }
    await manager.gc(keep).catch(() => undefined);
  }

  private async runHttp(task: Row, signal: AbortSignal) {
    const dir = this.dir(task.id);
    directoryUnder(this.options.root, path.join(dir, "out"), true);
    const file = path.join(dir, "data.part");
    const request = JSON.parse(this.open(task.source)) as FetchRequest;
    if (task.size && (await this.freeSpace()) < task.size - (fs.existsSync(file) ? task.bytes : 0) + MARGIN) throw new Error("磁盘空间不足，请清理后重试");
    // statfs 等待期间可能已关闭队列并在同一位置恢复，旧任务不能再抢先创建 data.part。
    if (signal.aborted || this.closed) throw new Cancelled();
    const ranged = Boolean(task.ranged && task.size);
    const done = ranged && task.blocks?.length === blockCount(task.size!) && fs.existsSync(file) ? new Uint8Array(task.blocks) : null;
    const resumed = done ? sizeOfCompletedBlocks(done, task.size!) : 0;
    this.update(task.id, { phase: "downloading", bytes: resumed });
    this.live.set(task.id, { bytes: resumed, mux: 0 });
    let lastSave = 0, pending: Uint8Array | null = null;
    const saveBlocks = (blocks: Uint8Array) => {
      this.update(task.id, { blocks: Buffer.from(blocks), bytes: sizeOfCompletedBlocks(blocks, task.size!) });
      pending = null;
      lastSave = Date.now();
    };
    const size = await downloadDirect({
      fetcher: this.options.fetcher, request, file, size: task.size, ranged, connections: Math.max(1, this.options.settings().connections), done, signal,
      take: bytes => this.bucket.take(bytes), onBytes: bytes => this.progress(task.id, bytes),
      onBlock: blocks => {
        if (Date.now() - lastSave < 500 && blocks.some(value => !value)) pending = blocks;
        else saveBlocks(blocks);
      },
      onRestart: () => { pending = null; this.live.set(task.id, { bytes: 0, mux: 0 }); this.update(task.id, { blocks: null, bytes: 0, ranged: 0 }); },
    }).finally(() => {
      // 失败或暂停时补记节流窗口内已写完的块，不把其他连接的未完成字节算进去。
      if (pending) saveBlocks(pending);
    });
    const converted = await this.defragmentDownload(task, file, size, signal);
    await replace(converted ?? file, this.outputPath(task));
    if (converted) await fs.promises.rm(file, { force: true });
    const final = converted ? (await fs.promises.stat(this.outputPath(task))).size : size;
    this.update(task.id, { size: final, bytes: final, blocks: null });
  }

  /** 分段 MP4 转成普通 MP4（mp4.ts），返回转换后的文件；不是分段 MP4、没有 FFmpeg、磁盘不够或转换失败时返回 null，按原文件上传。 */
  private async defragmentDownload(task: Row, file: string, size: number, signal: AbortSignal): Promise<string | null> {
    const ffmpeg = this.options.ffmpeg();
    if (!ffmpeg || !await fileIsFragmented(file).catch(() => false)) return null;
    if ((await this.freeSpace()) < size + MARGIN) { this.options.log?.("warn", "分段 MP4 未转换：磁盘空间不足"); return null; }
    const output = path.join(this.dir(task.id), "data.mp4");
    this.update(task.id, { phase: "muxing", ...(task.type?.startsWith("video/") ? {} : { type: "video/mp4" }) });
    this.live.set(task.id, { bytes: size, mux: 0 });
    this.changed();
    try {
      await defragment({ ffmpeg, input: file, output, signal, onProgress: fraction => {
        const live = this.live.get(task.id); if (live) live.mux = fraction; this.changed();
      } });
      return output;
    } catch (error) {
      if (signal.aborted || error instanceof Cancelled) throw new Cancelled();
      this.options.log?.("warn", "分段 MP4 转换失败，按原文件上传 " + message(error));
      return null;
    }
  }

  /** 优化视频：先只读文件头判断，要转换时下载整个文件（可续传）、本机复核、用 FFmpeg 转换。返回 false 表示不需要转换（任务已完成）。 */
  private async runRemux(task: Row, signal: AbortSignal): Promise<boolean> {
    const cloud = this.options.cloud, ffmpeg = this.options.ffmpeg();
    if (!cloud) throw new Error("这个版本不能优化视频");
    if (!ffmpeg) throw new Error("没有找到 FFmpeg，无法优化视频");
    const source = JSON.parse(this.open(task.source)) as { cloud: string; etag: string };
    const size = task.size ?? 0;
    const dir = this.dir(task.id);
    directoryUnder(this.options.root, path.join(dir, "out"), true);
    const file = path.join(dir, "data.part");
    this.update(task.id, { phase: "downloading" });
    // 云端版本已变（别处改过）时停下，不拿旧内容覆盖。
    const fetchRange = async (start: number, length: number | null) => {
      const response = await cloud(source.cloud, start, length, signal);
      if (response.status === 404) { await response.body?.cancel(); throw new Error("云端文件已被移动或删除"); }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`读取云端文件失败：HTTP ${response.status}`); }
      if (response.headers.get("etag")?.replace(/^W\//, "").replace(/"/g, "") !== source.etag) { await response.body?.cancel(); throw new Error("云端文件已在别处修改，没有优化"); }
      if (start && response.status !== 206) { await response.body?.cancel(); throw new Error("服务器不支持按范围读取"); }
      return response;
    };
    if (!fs.existsSync(file)) {
      const verdict = await remoteVerdict(async (offset, length) => Buffer.from(await (await fetchRange(offset, length)).arrayBuffer()), size).catch(error => {
        if (signal.aborted) throw new Cancelled();
        if (/已在别处修改|已被移动或删除/.test(message(error))) throw error;
        return null;
      });
      if (verdict === false) { this.finishUnchanged(task); return false; }
    }
    if ((await this.freeSpace()) < size * 2 + MARGIN) throw new Error("磁盘空间不足，请清理后重试");
    let received = fs.existsSync(file) ? (await fs.promises.stat(file)).size : 0;
    if (received > size) { await fs.promises.rm(file, { force: true }); received = 0; }
    this.live.set(task.id, { bytes: received, mux: 0 });
    this.update(task.id, { bytes: received });
    if (received < size) {
      const response = await fetchRange(received, null);
      const handle = await fs.promises.open(file, received ? "a" : "w", 0o600);
      try {
        const reader = response.body!.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (signal.aborted) { await reader.cancel(); throw new Cancelled(); }
          await this.bucket.take(value.byteLength);
          await handle.write(value);
          received += value.byteLength;
          this.progress(task.id, value.byteLength);
        }
      } finally { await handle.close(); }
      if (signal.aborted) throw new Cancelled();
      if (received !== size) throw new Error("下载的大小与云端文件不一致，请重试");
    }
    if (!await fileIsFragmented(file)) { await fs.promises.rm(file, { force: true }); this.finishUnchanged(task); return false; }
    this.update(task.id, { phase: "muxing" });
    this.live.set(task.id, { bytes: size, mux: 0 });
    await defragment({ ffmpeg, input: file, output: this.outputPath(task), signal, onProgress: fraction => {
      const live = this.live.get(task.id); if (live) live.mux = fraction; this.changed();
    } });
    await fs.promises.rm(file, { force: true });
    const final = (await fs.promises.stat(this.outputPath(task))).size;
    this.update(task.id, { size: final, bytes: final, target: source.cloud });
    return true;
  }

  /** 视频结构正常，不需要转换：任务完成，云端文件不动。 */
  private finishUnchanged(task: Row) {
    this.update(task.id, { status: "done", phase: "unchanged", error: null, finished_at: Date.now(), target: JSON.parse(this.open(task.source)).cloud, source: JSON.stringify({ url: "" }) });
    void this.cleanup(task.id);
    this.changed();
    const done = this.row(task.id);
    if (done) this.options.onFinished?.(this.summary(done));
  }

  private async runHls(task: Row, signal: AbortSignal) {
    const ffmpeg = this.options.ffmpeg();
    if (!ffmpeg) throw new Error("没有找到 FFmpeg，无法在本机封装 M3U8");
    const dir = this.dir(task.id);
    const request = JSON.parse(this.open(task.source)) as FetchRequest;
    const audioRequest = task.audio ? JSON.parse(this.open(task.audio)) as FetchRequest : null;
    this.update(task.id, { phase: "downloading" });
    // 每次开始时重新读取播放列表（签名地址可能已更新）；主播放列表取码率最高的清晰度。
    let playlist = await loadPlaylist(this.options.fetcher, request, signal);
    let videoRequest = request, audio = audioRequest;
    if (playlist.variants.length) {
      const best = playlist.variants[0];
      videoRequest = requestAt(request, best.url);
      if (!audio && best.audio) audio = requestAt(request, best.audio);
      playlist = await loadPlaylist(this.options.fetcher, videoRequest, signal);
    }
    const video: Track = { playlist, dir: path.join(dir, "v") };
    const audioTrack: Track | null = audio ? { playlist: await loadPlaylist(this.options.fetcher, audio, signal), dir: path.join(dir, "a") } : null;
    const units = video.playlist.segments.length + (audioTrack?.playlist.segments.length ?? 0);
    directoryUnder(this.options.root, video.dir, true);
    if (audioTrack) directoryUnder(this.options.root, audioTrack.dir, true);
    const videoSaved = await inspectTrack(video, signal);
    const audioSaved = audioTrack ? await inspectTrack(audioTrack, signal) : null;
    if (signal.aborted) throw new Cancelled();
    let done = videoSaved.segments + (audioSaved?.segments ?? 0);
    this.update(task.id, { units, units_done: done });
    this.live.set(task.id, { bytes: videoSaved.bytes + (audioSaved?.bytes ?? 0), mux: 0 });
    const concurrency = Math.max(2, this.options.settings().connections * 2);
    const onSegment = () => { done++; if (done % 5 === 0 || done === units) this.update(task.id, { units_done: done, bytes: this.live.get(task.id)?.bytes ?? 0 }); this.changed(); };
    const common = { fetcher: this.options.fetcher, concurrency, signal, take: (n: number) => this.bucket.take(n), onBytes: (n: number) => this.progress(task.id, n), onSegment };
    await downloadTrack({ ...common, request: videoRequest, track: video, saved: videoSaved.files });
    if (audioTrack && audio) await downloadTrack({ ...common, request: audio, track: audioTrack, saved: audioSaved?.files });
    if (signal.aborted) throw new Cancelled();
    this.update(task.id, { units_done: units, phase: "muxing" });
    const downloaded = this.live.get(task.id)?.bytes ?? 0;
    if ((await this.freeSpace()) < downloaded + MARGIN) throw new Error("磁盘空间不足，无法封装 MP4，请清理后重试");
    directoryUnder(this.options.root, path.join(dir, "out"), true);
    await mux({ ffmpeg, video, audio: audioTrack, output: this.outputPath(task), signal, onProgress: fraction => {
      const live = this.live.get(task.id); if (live) live.mux = fraction; this.changed();
    } });
    const size = (await fs.promises.stat(this.outputPath(task))).size;
    this.update(task.id, { size, bytes: size });
    await fs.promises.rm(video.dir, { recursive: true, force: true });
    if (audioTrack) await fs.promises.rm(audioTrack.dir, { recursive: true, force: true });
  }

  /** 平台视频：yt-dlp 下载（音视频分开时用自带的 FFmpeg 合并），已下载的部分由 yt-dlp 续传。 */
  private async runPlatform(task: Row, signal: AbortSignal) {
    const ytdlp = this.options.platform;
    if (!ytdlp) throw new Error("这个版本不能在本机下载平台视频");
    const source = JSON.parse(task.platform ? this.open(task.platform) : "{}") as PlatformSource;
    const request = JSON.parse(this.open(task.source)) as FetchRequest;
    const dir = this.dir(task.id), media = path.join(dir, "media");
    directoryUnder(this.options.root, media, true);
    directoryUnder(this.options.root, path.join(dir, "out"), true);
    this.update(task.id, { phase: "downloading" });
    let last = 0;
    const file = await ytdlp.download(request, source.format, media, source.cookies ? { text: source.cookies, site: source.site } : null, signal, progress => {
      const live = this.live.get(task.id) ?? { bytes: 0, mux: 0 };
      const delta = progress.downloaded - live.bytes;
      this.progress(task.id, delta);
      if (progress.total && Date.now() - last > 1000) { last = Date.now(); this.update(task.id, { size: progress.total, bytes: progress.downloaded }); }
    }, source.publicApi);
    await replace(file, this.outputPath(task));
    const size = (await fs.promises.stat(this.outputPath(task))).size;
    // 下载完成后不再保留 Cookie。
    this.update(task.id, { size, bytes: size, platform: this.seal(JSON.stringify({ ...source, cookies: null })) });
    await fs.promises.rm(media, { recursive: true, force: true });
  }

  /** 成品交给上传队列：私密空间锁定时等待解锁；重名时按服务端规则加序号。 */
  private async handoff(id: string, signal: AbortSignal) {
    if (signal.aborted) throw new Cancelled();
    const row = this.row(id);
    if (!row) return;
    const isPrivate = row.destination.startsWith(PRIVATE_PREFIX);
    if (isPrivate && !this.options.privateAccess()) {
      this.update(id, { status: "paused", phase: null, waiting: 1, error: "解锁私密空间后继续上传" });
      return;
    }
    this.update(id, { phase: "preparing" });
    const local = this.outputPath(row);
    checkFile(local);
    const stat = await fs.promises.stat(local);
    if (signal.aborted) throw new Cancelled();
    // 优化视频覆盖原文件：只在云端仍是开始时的版本时覆盖（旧版本进回收站），不另起新名字。
    const remux = row.kind === "remux" ? JSON.parse(this.open(row.source)) as { cloud: string; etag: string } : null;
    const target = remux ? remux.cloud : await this.reserveTarget(id, row.destination, row.name, signal);
    if (signal.aborted) throw new Cancelled();
    const batch = this.options.upload({ local, path: target, size: stat.size, mtime: stat.mtimeMs, type: row.type || "application/octet-stream",
      ...(remux ? { ifMatch: remux.etag } : {}) }, row.destination);
    this.update(id, { status: "uploading", phase: "uploading", upload: batch });
  }

  private async reserveTarget(id: string, destination: string, name: string, signal: AbortSignal) {
    const reserved = this.db.prepare("SELECT 1 FROM fetches WHERE target=? AND id!=? AND status!='done' LIMIT 1");
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 0; n < 1000; n++) {
      const candidate = destination + (n ? `${base} (${n})${ext}` : name);
      if (signal.aborted) throw new Cancelled();
      if (reserved.get(candidate, id) || await this.options.exists(candidate)) continue;
      if (signal.aborted) throw new Cancelled();
      // 云端查询期间另一个本机任务可能已选了同一条路径，返回前同步保留。
      if (reserved.get(candidate, id)) continue;
      this.update(id, { target: candidate });
      return candidate;
    }
    throw new Error("同名文件过多，请更换名称");
  }

  // ---------- 汇总 ----------

  private displayOrigin(row: Row, privateSpace: boolean) {
    if (row.kind === "magnet") return { site: null, source_host: "磁力链接" };
    if (row.kind === "remux") return { site: null, source_host: "云端文件" };
    const cached = this.origins.get(row.id);
    if (cached && !privateSpace) return cached;
    const site = row.platform ? this.peek<PlatformSource>(row.platform)?.site ?? null : null;
    let source_host = "";
    try { source_host = new URL(this.peek<FetchRequest>(row.source)!.url).hostname; } catch { /* 来源不可读取 */ }
    const origin = { site, source_host };
    if (!privateSpace && source_host && (!row.platform || site)) {
      if (this.origins.size >= 600) this.origins.delete(this.origins.keys().next().value!);
      this.origins.set(row.id, origin);
    }
    return origin;
  }

  private summary(row: Row, unlocked = true): FetchSummary {
    const live = this.live.get(row.id);
    const bytes = live?.bytes ?? row.bytes;
    const upload = row.upload && (row.status === "uploading" || row.phase === "uploading") ? this.options.uploadState(row.upload) : null;
    let percent: number | null = null, size = row.size;
    if (row.status === "done") percent = 100;
    else if (row.upload && (row.status === "uploading" || row.phase === "uploading")) {
      percent = upload?.size ? Math.min(99.9, upload.bytes / upload.size * 100) : null;
    } else if ((row.kind === "http" || row.kind === "remux") && row.phase === "muxing") {
      percent = 95 + (live?.mux ?? 0) * 4.9;
    } else if (row.kind === "hls") {
      if (row.phase === "muxing") percent = 90 + (live?.mux ?? 0) * 9;
      else if (row.units) percent = Math.min(90, row.units_done / row.units * 90);
    } else if (size) percent = Math.min(99.9, bytes / size * 100);
    const waitingAccess = row.waiting === 1 || Boolean(upload?.waitingAccess && row.status === "uploading");
    const privateSpace = row.destination.startsWith(PRIVATE_PREFIX);
    const locked = privateSpace && (!unlocked || !this.options.privateAccess());
    return {
      id: row.id, kind: locked ? "http" : row.kind,
      ...(locked ? { site: null, source_host: "" } : this.displayOrigin(row, privateSpace)),
      name: locked ? "私密下载任务" : row.name, destination: locked ? PRIVATE_PREFIX : row.destination, target: locked ? null : row.target, private: privateSpace,
      status: waitingAccess ? "paused" : row.status, phase: row.phase, bytes: row.status === "uploading" && upload ? upload.bytes : bytes, size: row.status === "uploading" && upload ? upload.size : size,
      percent, speed: row.status === "running" ? this.speeds.get(row.id)?.value ?? 0 : 0, error: locked ? null : row.error,
      detail: row.status === "running" && !locked ? this.details.get(row.id) ?? null : null,
      waitingAccess, created_at: row.created_at, finished_at: row.finished_at,
    };
  }

  // ---------- 数据库 ----------

  private row(id: string): Row | null { return (this.db.prepare("SELECT * FROM fetches WHERE id=?").get(id) as Row | undefined) ?? null; }
  private rows(sql: string, ...params: (string | number)[]): Row[] { return this.db.prepare(sql).all(...params) as Row[]; }

  private seal(text: string) { return this.options.protect ? SEALED + this.options.protect.seal(text) : text; }
  private sealOptional(value: string | null) { return value === null ? null : this.seal(this.open(value)); }
  private open(value: string) {
    if (!value.startsWith(SEALED)) return value;
    if (!this.options.protect) throw new Error("无法读取加密保存的下载参数，请重新添加任务");
    try { return this.options.protect.open(value.slice(SEALED.length)); }
    catch { throw new Error("无法读取加密保存的下载参数（系统钥匙串可能已更改），请重新添加任务"); }
  }
  /** 列表展示用：读不出时返回 null，不影响其他任务。 */
  private peek<T>(value: string): T | null { try { return JSON.parse(this.open(value)) as T; } catch { return null; } }

  private update(id: string, patch: Partial<Row>) {
    if (this.closed) return;
    const keys = Object.keys(patch) as (keyof Row)[];
    if (!keys.length) return;
    if (keys.some(k => ["name","status","size","destination","source","platform","waiting"].includes(k))) this.searchVersion++;
    this.db.prepare(`UPDATE fetches SET ${keys.map(key => `${key}=?`).join(",")}, updated_at=? WHERE id=?`)
      .run(...keys.map(key => (patch[key] ?? null) as string | number | null | Uint8Array), Date.now(), id);
  }

  private changed() {
    if (this.changeTimer || this.closed) return;
    this.changeTimer = setTimeout(() => { this.changeTimer = null; this.options.onChange?.(); }, 300);
  }
}

