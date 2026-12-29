// 管理一个账号的全部同步文件夹（docs/folder-sync-design.md §6、§10）：保存列表、决定什么时候同步、汇总状态。
// 在工作线程里运行（worker.ts），不依赖 Electron，测试直接使用。
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Upstream } from "../engine/keys.js";
import { SyncEngine, type Comparison, type ConflictView, type EngineOptions, type Outcome, type Preview, type Progress, type Side } from "./engine.js";
import { DEFAULT_RULES } from "./ignore.js";
import { Disk } from "./disk.js";
import { checkPair, overlaps, type Pair } from "./pairs.js";
import type { Activity } from "./state.js";
import { sameStamp, type Issue, type Mode, type PauseReason, type Stamp } from "./types.js";
import { Watcher } from "./watcher.js";
import { replaceSync } from "../replace.js";

export type Draft = Pick<Pair, "local" | "remote" | "mode"> & Partial<Pick<Pair, "propagateDeletes" | "rules" | "gitignore">> & { /** 改由当前账号同步：从其他账号的列表里移除与它重叠的文件夹。 */ takeover?: boolean };
export type Patch = Partial<Pick<Pair, "mode" | "propagateDeletes" | "rules" | "gitignore">>;
type Saved = Pair & { paused: boolean; createdAt: number };
export type Status = "paused" | "stopped" | "checking" | "syncing" | "attention" | "waiting" | "synced";
export type PairView = Saved & {
  status: Status;
  /** 停下的原因（status 为 stopped）。 */ reason: PauseReason | "error" | null; message: string | null;
  progress: Progress | null; /** 字节/秒。 */ speed: number;
  files: number; ignored: number; issues: number; conflicts: number; held: Record<Side, number>;
  /** 已知还没传到云端的文件数，退出前据此提醒。 */ pending: number;
  /** 上次两边一致的时间。 */ syncedAt: number | null;
  /** 变大说明刚刚写过文件，界面据此刷新文件列表。 */ changes: number;
};
export type Held = { paths: string[]; count: number; /** 界面确认时带回，列表变了就不生效。 */ token: string };
export type PairDetail = { issues: Issue[]; conflicts: ConflictView[]; held: Record<Side, Held | null>; activity: Activity[]; defaults: string[]; totals: { issues: number; conflicts: number; activity: number } };
/** 这台电脑上另一个账号正在同步的重叠文件夹；account 为邮箱，不知道时为 null。 */
export type Taken = { account: string | null; local: string };
/** 要在同步文件夹里找的云端文件：路径、大小与版本。 */
/** size 可以省略：etag 相同就是同一份内容，给出时再多核对一项。 */
export type Wanted = { key: string; size?: number; etag: string };
/** 与要找的版本一致的本机文件。读取后要再核对一次大小与时间。 */
export type Located = Stamp & { file: string };
export type HostOptions = {
  /** 各账号数据目录的上级（<root>/<账号>/sync）与账号的邮箱：同一个本机文件夹只能属于一个账号。 */ accounts?: { root: string; names: Record<string, string> };
  dir: string; upstream: Upstream; trash: (file: string) => Promise<void>;
  /** 本机存储里同一版本的完整副本，有时不必下载。 */ localCopy?: EngineOptions["localCopy"];
  protectedPaths: string[]; home: string;
  /** 字节/秒，0 不限；yielding 表示正在手动传输，同步只用一路。 */ limits?: () => { upload: number; download: number; yielding?: boolean };
  changed?: (views: PairView[]) => void;
  /** 只记数量与类别，不记文件名和路径。 */ log?: (level: "info" | "warn", event: string, detail?: Record<string, unknown>) => void;
  poll?: number; /** 事件流连着时隔多久才主动查询。 */ pollLive?: number; /** 事件流断开后多久重连（服务器不支持时更久）。 */ reconnect?: (unsupported: boolean) => number; recheck?: number; /** 停下后隔多久再试。 */ retry?: (reason: string) => number;
  watch?: { delay?: number; maxDelay?: number };
  engine?: Partial<EngineOptions>;
};

const RETRY = (reason: string) => ["offline", "root", "disk", "server", "error"].includes(reason) ? 60_000 : 300_000;
/** 只影响一时、会自己恢复的情况不算「需要处理」。 */
const PASSING = new Set<Issue["kind"]>(["changing", "busy", "not-empty"]);
const heldToken = (paths: string[]) => createHash("sha256").update([...paths].sort().join("\n")).digest("hex").slice(0, 16);

class Runner {
  outcome: Outcome | null = null;
  progress: Progress | null = null;
  failed: string | null = null;
  syncedAt: number | null;
  conflicts = 0;
  changes = 0;
  /** 传输的字节，用来计算速度。 */
  private samples: { at: number; bytes: number }[] = [];
  private readonly engine: SyncEngine;
  private readonly watcher: Watcher;
  private readonly stop = new AbortController();
  /** 只打断这一轮：处理冲突不必等很久的传输，打断后会接着传。 */
  private turn = new AbortController();
  private running: Promise<void> | null = null;
  private again = false;
  private peek = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checked = 0;
  private errors = 0;

  constructor(readonly pair: Saved, private readonly host: HostOptions, db: string, private readonly notify: () => void, sharing: () => number, private readonly live: () => boolean) {
    this.engine = new SyncEngine({
      id: pair.id, local: pair.local, remote: pair.remote, mode: pair.mode, propagateDeletes: pair.propagateDeletes, rules: pair.rules, gitignore: pair.gitignore,
      db, upstream: host.upstream, trash: host.trash, localCopy: host.localCopy,
      progress: value => { this.progress = value; this.sample(value); this.notify(); },
      ...host.engine,
      // 限速由正在同步的文件夹平分。
      cloud: { limits: () => { const all = host.limits?.() ?? { upload: 0, download: 0 }, n = Math.max(1, sharing()); return { upload: all.upload / n, download: all.download / n }; }, yielding: () => host.limits?.().yielding === true, ...host.engine?.cloud },
    });
    this.syncedAt = Number(this.engine.state.get("synced-at")) || null;
    this.conflicts = this.engine.state.conflicts().length;
    this.changes = this.engine.state.lastActivity();
    this.watcher = new Watcher({ root: pair.local, ignores: key => this.engine.ignores(key), changed: () => this.sync(), ...host.watch });
  }
  confirmed(key: string) { return this.engine.confirmed(key); }
  get busy() { return this.running !== null; }
  get active() { return this.busy && this.progress !== null && this.progress.phase !== "checking"; }
  get speed() {
    const now = Date.now(), recent = this.samples.filter(item => now - item.at < 5000);
    return recent.length > 1 ? Math.max(0, (recent[recent.length - 1].bytes - recent[0].bytes) / Math.max(1, now - recent[0].at) * 1000) : 0;
  }
  private sample(value: Progress) {
    const now = Date.now(), last = this.samples[this.samples.length - 1];
    if (last && value.bytes < last.bytes) this.samples = [];
    if (!last || now - last.at >= 200) this.samples.push({ at: now, bytes: value.bytes });
    if (this.samples.length > 60) this.samples.splice(0, 30);
  }

  /** 尽快同步一次；正在同步时，结束后再来一次。 */
  sync() { this.again = true; this.go(); }
  /** 只看云端有没有变化。正在同步时，结束后再看一次。 */
  poll() { if (this.running) this.peek = true; else this.go(); }
  retry() { this.engine.retry(); this.sync(); }

  private go() {
    if (this.stop.signal.aborted || this.running) return;
    clearTimeout(this.timer);
    this.running = this.round().finally(() => {
      this.running = null; this.progress = null; this.samples = [];
      if (this.stop.signal.aborted) return;
      this.notify();
      if (this.again || this.peek) this.go(); else this.schedule();
    });
  }
  private async round() {
    this.turn = new AbortController(); this.peek = false;
    const signal = AbortSignal.any([this.stop.signal, this.turn.signal]), full = this.host.recheck ?? 6 * 3600_000, now = Date.now();
    try {
      const due = this.again || !this.outcome || this.failed !== null || this.outcome.status === "paused" || now - this.checked >= full || (this.outcome.next !== null && this.outcome.next <= now);
      this.again = false;
      if (!due && !await this.engine.poll(signal)) return;
      const before = this.outcome;
      this.outcome = await this.engine.sync(signal);
      this.checked = Date.now(); this.errors = 0; this.failed = null;
      this.conflicts = this.engine.state.conflicts().length;
      this.changes = this.engine.state.lastActivity();
      // 磁盘重新接上、文件夹放回原处后，旧的监听已经失效。
      if (before?.pause?.reason === "root" && !this.outcome.pause) this.watcher.open();
      if (this.outcome.status === "synced") { this.syncedAt = Date.now(); this.engine.state.set("synced-at", String(this.syncedAt)); }
      if (before?.status !== this.outcome.status || before?.pause?.reason !== this.outcome.pause?.reason)
        this.host.log?.(this.outcome.status === "paused" ? "warn" : "info", "状态变化", { status: this.outcome.status, reason: this.outcome.pause?.reason ?? "", files: this.outcome.counts.files, issues: this.outcome.issues.length, conflicts: this.conflicts });
    } catch (error) {
      if (signal.aborted) return;
      // poll 遇到断网、登录失效等情况时直接抛出：再同步一次，由引擎给出停下的原因。
      if ((error as Error)?.name === "Pause") {
        const { reason, message } = error as Error & { reason: PauseReason };
        this.outcome = { status: "paused", pause: { reason, message }, issues: this.outcome?.issues ?? [], held: this.outcome?.held ?? { local: [], remote: [] }, next: null, counts: this.outcome?.counts ?? { files: 0, ignored: 0 } };
        return;
      }
      this.errors++; this.failed = "同步出错，稍后会自动重试";
      this.host.log?.("warn", "同步出错", { error: (error as Error)?.name ?? "", code: String((error as NodeJS.ErrnoException)?.code ?? ""), count: this.errors });
    }
  }
  private schedule() {
    const retry = this.host.retry ?? RETRY;
    let wait = this.live() ? this.host.pollLive ?? 300_000 : this.host.poll ?? 45_000;
    if (this.failed !== null) wait = Math.min(600_000, retry("error") * 2 ** Math.min(4, this.errors - 1));
    else if (this.outcome?.pause) wait = retry(this.outcome.pause.reason);
    else if (this.outcome?.next) wait = Math.min(wait, Math.max(200, this.outcome.next - Date.now()));
    this.timer = setTimeout(() => this.go(), wait);
  }

  view(): PairView {
    const { outcome } = this, issues = outcome?.issues ?? [];
    const status: Status = this.failed !== null || outcome?.pause ? "stopped" : this.active ? "syncing" : !outcome ? "checking" : outcome.status === "paused" ? "stopped"
      : outcome.held.local.length || outcome.held.remote.length || this.conflicts || issues.some(item => !PASSING.has(item.kind)) ? "attention" : outcome.status === "synced" ? "synced" : "waiting";
    return { ...this.pair, status, reason: this.failed !== null ? "error" : outcome?.pause?.reason ?? null, message: this.failed ?? outcome?.pause?.message ?? null,
      progress: this.active ? this.progress : null, speed: this.active ? this.speed : 0,
      files: outcome?.counts.files ?? 0, ignored: outcome?.counts.ignored ?? 0, issues: issues.filter(item => !PASSING.has(item.kind)).length, conflicts: this.conflicts,
      held: { local: outcome?.held.local.length ?? 0, remote: outcome?.held.remote.length ?? 0 },
      pending: Math.max(this.progress?.uploads ?? 0, issues.filter(item => item.kind === "changing").length, this.watcher.pending ? 1 : 0), syncedAt: this.syncedAt, changes: this.changes };
  }
  async detail(): Promise<PairDetail> {
    const held = (side: Side): Held | null => { const paths = this.outcome?.held[side] ?? []; return paths.length ? { paths: paths.slice(0, 500), count: paths.length, token: heldToken(paths) } : null; };
    const issues = this.outcome?.issues ?? [];
    return { issues: issues.slice(0, 500), conflicts: await this.engine.conflicts(), held: { local: held("local"), remote: held("remote") }, activity: this.engine.activity(), defaults: DEFAULT_RULES,
      totals: { issues: issues.filter(item => !PASSING.has(item.kind)).length, conflicts: this.conflicts, activity: this.engine.state.activityCount() } };
  }
  decide(side: Side, token: string, remove: boolean) {
    const paths = this.outcome?.held[side] ?? [];
    if (!paths.length || heldToken(paths) !== token) throw new Error("待删除的文件刚刚有变化，请重新查看");
    if (remove) this.engine.approve(side, paths); else this.engine.restore(paths);
    this.sync();
  }
  async resolve(id: number, keep: "original" | "copy" | "both") {
    this.turn.abort();
    try { await this.engine.resolve(id, keep); } finally {
      this.conflicts = this.engine.state.conflicts().length;
      this.notify(); this.sync();
    }
  }
  compare(id: number): Promise<Comparison> { return this.engine.compare(id); }
  async close(forget = false) {
    clearTimeout(this.timer); this.watcher.close(); this.stop.abort();
    await this.running;
    if (forget) await this.engine.forget().catch(() => undefined);
    this.engine.close();
  }
}

export class SyncHost {
  private pairs: Saved[];
  private readonly runners = new Map<string, Runner>();
  private tail: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private live = false;
  private readonly stop = new AbortController();
  /** 立即重连，不等间隔。 */ private hurry: () => void = () => undefined;
  private readonly file: string;

  constructor(private readonly options: HostOptions) {
    fs.mkdirSync(options.dir, { recursive: true });
    this.file = path.join(options.dir, "pairs.json");
    this.pairs = this.load();
    // 上次预览中途退出留下的临时记录。
    for (const name of fs.readdirSync(options.dir)) if (name.startsWith("preview-")) fs.rmSync(path.join(options.dir, name), { force: true });
    for (const pair of this.pairs) if (!pair.paused) this.start(pair);
    this.changed();
    void this.listen();
  }

  /** 云端变化的通知。只说明「有变化」，内容仍由各文件夹自己查询；连不上时退回定时查询。 */
  private async listen() {
    const { signal } = this.stop;
    const pause = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(done, ms); function done() { clearTimeout(timer); resolve(); } this.hurry = done; signal.addEventListener("abort", done, { once: true }); });
    for (let failures = 0; !signal.aborted;) {
      if (!this.runners.size) { await pause(60_000); continue; }
      let unsupported = false;
      const link = new AbortController();
      let silence: ReturnType<typeof setTimeout> | undefined;
      try {
        // 服务器每 25 秒至少发一次心跳；太久没有动静说明连接已经断了（睡眠、切换网络）。
        const alive = () => { clearTimeout(silence); silence = setTimeout(() => link.abort(), 70_000); };
        alive();
        const response = await this.options.upstream("/api/user/v1/sync/events", { headers: { accept: "text/event-stream" }, signal: AbortSignal.any([signal, link.signal]) });
        unsupported = response.status === 404;
        if (!response.ok || !response.body) await response.body?.cancel();
        else {
          const decoder = new TextDecoder();
          let text = "";
          const reader = response.body.getReader(), end = () => void reader.cancel().catch(() => undefined);
          signal.addEventListener("abort", end, { once: true }); link.signal.addEventListener("abort", end, { once: true });
          if (signal.aborted) end();
          for (let chunk; !(chunk = await reader.read()).done;) {
            alive(); failures = 0; this.live = true;
            const blocks = (text + decoder.decode(chunk.value, { stream: true })).split("\n\n"); text = blocks.pop()!;
            // ready：连上之前可能漏掉了变化。
            if (blocks.some(block => /"type":\s*"(?:change|ready)"/.test(block))) for (const runner of this.runners.values()) runner.poll();
          }
        }
      } catch { /* 断网、服务器重启：稍后重连 */ } finally { clearTimeout(silence); link.abort(); }
      this.live = false;
      if (!signal.aborted) await pause(this.options.reconnect?.(unsupported) ?? (unsupported ? 600_000 : Math.min(60_000, 2000 * 2 ** Math.min(failures++, 5))));
    }
  }

  /** 其他账号的同步列表。同一时间只有当前账号在同步，读取和修改这些文件不会与别人冲突。 */
  private *foreign(local: string) {
    const { accounts, dir } = this.options;
    if (!accounts) return;
    for (const owner of fs.existsSync(accounts.root) ? fs.readdirSync(accounts.root) : []) {
      const folder = path.join(accounts.root, owner, "sync"), file = path.join(folder, "pairs.json");
      if (path.resolve(folder) === path.resolve(dir)) continue;
      let pairs: Saved[];
      try { pairs = JSON.parse(fs.readFileSync(file, "utf8")) as Saved[]; } catch { continue; }
      if (!Array.isArray(pairs)) continue;
      const hit = pairs.filter(item => /^[a-f0-9]{16}$/.test(item?.id) && typeof item.local === "string" && overlaps(item.local, local));
      if (hit.length) yield { account: accounts.names[owner] ?? null, folder, file, pairs, hit };
    }
  }
  taken(local: string): Taken[] { return [...this.foreign(local)].flatMap(({ account, hit }) => hit.map(item => ({ account, local: item.local }))); }
  /** 两边的文件都不动，只去掉原账号的同步记录与文件夹里的标记。 */
  private async takeOver(local: string) {
    for (const { folder, file, pairs, hit } of [...this.foreign(local)]) {
      fs.writeFileSync(file + ".tmp", JSON.stringify(pairs.filter(item => !hit.includes(item)), null, 2)); replaceSync(file + ".tmp", file);
      for (const item of hit) {
        await new Disk(item.local, item.id, this.options.trash).forget().catch(() => undefined);
        for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(path.join(folder, item.id + ".sqlite" + suffix), { force: true });
      }
      this.options.log?.("info", "已改由当前账号同步", { count: hit.length });
    }
  }

  private load(): Saved[] {
    let text: string;
    try { text = fs.readFileSync(this.file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const valid = (item: Saved) => item && /^[a-f0-9]{16}$/.test(item.id) && typeof item.local === "string" && path.isAbsolute(item.local) && typeof item.remote === "string" && item.remote.endsWith("/") && ["two-way", "upload-only"].includes(item.mode);
    try { return (JSON.parse(text) as Saved[]).filter(valid); } catch {
      // 列表损坏：留一份备查，从空列表开始。两边的文件都不受影响。
      fs.renameSync(this.file, this.file + ".broken"); this.options.log?.("warn", "同步列表损坏，已重新建立"); return [];
    }
  }
  private save() { fs.writeFileSync(this.file + ".tmp", JSON.stringify(this.pairs, null, 2)); replaceSync(this.file + ".tmp", this.file); }
  private db(id: string) { return path.join(this.options.dir, id + ".sqlite"); }
  private wipe(id: string) { for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(this.db(id) + suffix, { force: true }); }
  private start(pair: Saved) {
    if (this.closed || this.runners.has(pair.id)) return;
    const runner = new Runner(pair, this.options, this.db(pair.id), () => this.changed(), () => [...this.runners.values()].filter(item => item.active).length, () => this.live);
    this.runners.set(pair.id, runner); runner.sync(); this.hurry();
  }
  private async halt(id: string, forget = false) { const runner = this.runners.get(id); this.runners.delete(id); await runner?.close(forget); }
  private find(id: string) { const pair = this.pairs.find(item => item.id === id); if (!pair) throw new Error("这个同步文件夹已经移除"); return pair; }
  private runner(id: string) { this.find(id); const runner = this.runners.get(id); if (!runner) throw new Error("同步已暂停，请先继续"); return runner; }
  /** 改动列表的操作依次进行，避免同一个文件夹同时有两个引擎。 */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => { if (this.closed) throw new Error("同步已停止"); return run(); });
    this.tail = next.catch(() => undefined);
    return next;
  }
  private changed() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.options.changed?.(this.list()); }, 250);
  }
  private check(draft: Draft): Omit<Pair, "id"> {
    if (!["two-way", "upload-only"].includes(draft.mode)) throw new Error("请选择同步方式");
    const pair = { local: draft.local, remote: draft.remote.endsWith("/") ? draft.remote : draft.remote + "/", mode: draft.mode as Mode, propagateDeletes: draft.propagateDeletes === true, rules: rules(draft.rules), gitignore: draft.gitignore !== false };
    const reason = checkPair(this.pairs, pair, this.options.protectedPaths, this.options.home);
    if (reason) throw new Error(reason);
    const other = draft.takeover ? undefined : this.taken(pair.local)[0];
    if (other) throw new Error(`这个文件夹正由这台电脑上的${other.account ? `账号 ${other.account} ` : "另一个账号"}同步`);
    return pair;
  }

  list(): PairView[] {
    return this.pairs.map(pair => this.runners.get(pair.id)?.view() ?? { ...pair, status: "paused", reason: null, message: null, progress: null, speed: 0, files: 0, ignored: 0, issues: 0, conflicts: 0, held: { local: 0, remote: 0 }, pending: 0, syncedAt: null, changes: 0 });
  }
  /**
   * 智能索引用：哪些云端文件在同步文件夹里就有同一个版本。只认已经确认两边一致、之后没有动过的文件：
   * 正在编辑、等待上传或云端有新版本时返回 null。只读，不影响同步；暂停的文件夹同样可用。
   */
  async locate(files: Wanted[]): Promise<(Located | null)[]> {
    if (!Array.isArray(files) || files.length > 500) throw new Error("一次最多核对 500 个文件");
    const out: (Located | null)[] = files.map(() => null);
    for (const pair of this.pairs) {
      const hits = files.flatMap((item, n) => !out[n] && item.key.startsWith(pair.remote) ? [n] : []);
      if (!hits.length) continue;
      const runner = this.runners.get(pair.id);
      let db: DatabaseSync | undefined;
      try {
        // 暂停的文件夹没有引擎，临时打开它的记录。
        const row = runner ? null : (db = new DatabaseSync(this.db(pair.id), { readOnly: true })).prepare("SELECT size,mtime,ctime,etag FROM base WHERE path=?");
        for (const n of hits) {
          const { key, size, etag } = files[n]!, name = key.slice(pair.remote.length);
          const base = name && !name.endsWith("/") ? runner ? runner.confirmed(name) : row!.get(name) as (Stamp & { etag: string }) | undefined : undefined;
          if (!base || base.etag !== etag || size !== undefined && base.size !== size) continue;
          const file = path.join(pair.local, ...name.split("/")), stat = await fs.promises.lstat(file).catch(() => null);
          const now = stat?.isFile() ? { size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs } : null;
          if (now && sameStamp(now, base)) out[n] = { ...now, file };
        }
      } catch { /* 记录读不出来时当作没有 */ } finally { db?.close(); }
    }
    return out;
  }
  async preview(draft: Draft, signal?: AbortSignal): Promise<Preview> {
    const pair = this.check(draft), id = "preview-" + randomBytes(6).toString("hex");
    const engine = new SyncEngine({ ...pair, id, db: this.db(id), upstream: this.options.upstream, trash: this.options.trash, ...this.options.engine });
    try { const result = await engine.preview(signal); return { ...result, issues: result.issues.slice(0, 200) }; } finally { engine.close(); this.wipe(id); }
  }
  add(draft: Draft): Promise<string> {
    return this.exclusive(async () => {
      const pair: Saved = { id: randomBytes(8).toString("hex"), ...this.check(draft), paused: false, createdAt: Date.now() };
      if (draft.takeover) await this.takeOver(pair.local);
      this.pairs = [...this.pairs, pair]; this.save(); this.start(pair); this.changed();
      this.options.log?.("info", "已添加", { mode: pair.mode, count: this.pairs.length });
      return pair.id;
    });
  }
  update(id: string, patch: Patch): Promise<void> {
    return this.exclusive(async () => {
      const old = this.find(id), next: Saved = { ...old };
      if (patch.mode !== undefined) { if (!["two-way", "upload-only"].includes(patch.mode)) throw new Error("请选择同步方式"); next.mode = patch.mode; }
      if (patch.propagateDeletes !== undefined) next.propagateDeletes = patch.propagateDeletes === true;
      if (patch.gitignore !== undefined) next.gitignore = patch.gitignore === true;
      if (patch.rules !== undefined) next.rules = rules(patch.rules);
      await this.halt(id);
      this.pairs = this.pairs.map(item => item.id === id ? next : item); this.save();
      if (!next.paused) this.start(next);
      this.changed();
    });
  }
  /** id 为 null 时作用于全部文件夹。 */
  pause(id: string | null, paused: boolean): Promise<void> {
    return this.exclusive(async () => {
      if (id !== null) this.find(id);
      const hit = (pair: Saved) => (id === null || pair.id === id) && pair.paused !== paused, targets = this.pairs.filter(hit).map(pair => pair.id);
      this.pairs = this.pairs.map(pair => hit(pair) ? { ...pair, paused } : pair); this.save();
      if (paused) await Promise.all(targets.map(target => this.halt(target)));
      else for (const pair of this.pairs) if (targets.includes(pair.id)) this.start(pair);
      this.changed();
    });
  }
  /** 不再同步：两边的文件都保留，只删除同步记录与本机标记。 */
  remove(id: string): Promise<void> {
    return this.exclusive(async () => {
      const pair = this.find(id);
      // 暂停中的没有引擎，临时建一个来清理标记。
      if (this.runners.has(id)) await this.halt(id, true);
      else { const engine = new SyncEngine({ ...pair, db: this.db(id), upstream: this.options.upstream, trash: this.options.trash }); await engine.forget().catch(() => undefined); engine.close(); }
      this.pairs = this.pairs.filter(item => item.id !== id); this.save(); this.wipe(id); this.changed();
      this.options.log?.("info", "已移除", { count: this.pairs.length });
    });
  }
  now(id: string | null) { if (id === null) for (const runner of this.runners.values()) runner.retry(); else this.runner(id).retry(); }
  /** 联网、唤醒后完整核对一次；cloud 只看云端变化。 */
  wake(cloud = false) { if (!cloud && !this.live) this.hurry(); for (const runner of this.runners.values()) if (cloud) runner.poll(); else runner.sync(); }
  async detail(id: string): Promise<PairDetail> { this.find(id); return this.runners.get(id)?.detail() ?? { issues: [], conflicts: [], held: { local: null, remote: null }, activity: [], defaults: DEFAULT_RULES, totals: { issues: 0, conflicts: 0, activity: 0 } }; }
  decide(id: string, side: Side, token: string, remove: boolean) { this.runner(id).decide(side === "local" ? "local" : "remote", token, remove === true); }
  async resolve(id: string, conflict: number, keep: string) {
    if (keep !== "original" && keep !== "copy" && keep !== "both") throw new Error("请选择保留哪一份");
    await this.runner(id).resolve(conflict, keep);
  }
  compare(id: string, conflict: number) { return this.runner(id).compare(conflict); }
  async close() {
    if (this.closed) return;
    this.stop.abort(); await this.tail; this.closed = true; clearTimeout(this.timer);
    await Promise.all([...this.runners.keys()].map(id => this.halt(id)));
  }
}

function rules(value: string[] | null | undefined): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 1000 || value.some(item => typeof item !== "string" || item.length > 500)) throw new Error("忽略规则不正确");
  const lines = value.map(item => item.trimEnd());
  return lines.join("\n") === DEFAULT_RULES.join("\n") ? null : lines;
}
