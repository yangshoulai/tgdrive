// 同步引擎（docs/folder-sync-design.md）：读取两边 → 对比 → 执行 → 写基线。
//
// 任何一步都可能被打断。正确性只依赖两点：基线在操作确认后才写；所有写入都先核对版本。
// 所以重新启动后不需要「恢复」，重新对比一次即可。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fingerprintFile } from "../transfer/uploads.js";
import type { Upstream } from "../engine/keys.js";
import type { LocalCopy } from "../transfer/downloads.js";
import { Cloud, isDiskFull, yieldTurn, type CloudOptions, type RawEntry } from "./cloud.js";
import { Disk } from "./disk.js";
import { Ignore, WORK } from "./ignore.js";
import { caseClashes, conflictName, isConflictCopy, unsupportedName } from "./names.js";
import { isDelete, planDir, planFile, tooManyDeletes, type Action, type LocalState } from "./plan.js";
import { scan, type Scan } from "./scanner.js";
import { State, type Activity } from "./state.js";
import { Blocked, Pause, Stale, ancestors, isDir, sameContent, sameStamp, type BaseEntry, type Issue, type LocalEntry, type Mode, type PauseReason, type RemoteEntry } from "./types.js";

export type Side = "local" | "remote";
export type EngineOptions = {
  id: string;
  /** 本机文件夹的完整路径与云端文件夹（以 / 结尾）。 */ local: string; remote: string;
  mode: Mode; db: string;
  upstream: Upstream;
  /** 本机存储里同一版本的完整副本，有时不必下载。 */ localCopy?: (etag: string) => Promise<LocalCopy | null>;
  /** 移到系统废纸篓。 */ trash: (file: string) => Promise<void>;
  /** 仅上传：本地删除时云端也移到回收站。 */ propagateDeletes?: boolean;
  /** null 为默认规则。 */ rules?: string[] | null;
  gitignore?: boolean; maxFiles?: number; platform?: NodeJS.Platform; parallel?: number;
  /** 文件停止变化多久后才处理。 */ quiet?: (size: number) => number;
  /** 第 n 次失败后隔多久重试。 */ backoff?: (failures: number) => number;
  cloud?: Partial<CloudOptions>;
  progress?: (value: Progress) => void;
  /** 每个有副作用的步骤前后调用；中断测试在这里结束进程。 */ step?: (name: string) => void | Promise<void>;
};
export type Outcome = {
  status: "synced" | "waiting" | "attention" | "paused";
  pause: { reason: PauseReason; message: string } | null;
  issues: Issue[];
  /** 等待确认的大量删除：side 是会被删除的一边。 */
  held: Record<Side, string[]>;
  /** 最早什么时候需要再看一次（文件还在变化、等待重试），毫秒时间戳。 */ next: number | null;
  counts: { files: number; ignored: number };
};
/** uploads：还没传到云端的文件数，退出应用前据此提醒。 */
export type Progress = { phase: "checking" | "transferring" | "deleting"; done: number; total: number; bytes: number; totalBytes: number; uploads: number };
export type ConflictView = { id: number; path: string; copy: string; at: number; original: { size: number; modified: number } | null; other: { size: number; modified: number } | null };
/** 冲突两份的文本；不是文本、太大或已不在时为 null。 */
export type Comparison = { original: string | null; other: string | null };
export type Preview = { upload: number; uploadBytes: number; download: number; downloadBytes: number; conflicts: number; deletes: number; ignored: number; ignoredPaths: string[]; issues: Issue[] };

type Plan = { actions: Action[]; scan: Scan; ignore: Ignore; states: Map<string, LocalState>; issues: Issue[]; next: number | null; held: Record<Side, string[]> };

const COMPARE_LIMIT = 1024 * 1024;
const QUIET = (size: number) => size > 100 * 1024 * 1024 ? 60_000 : 2000;
const BACKOFF = (failures: number) => Math.min(600_000, 5000 * 2 ** (failures - 1));

export class SyncEngine {
  readonly state: State;
  private readonly cloud: Cloud;
  private readonly disk: Disk;
  private readonly hashes = new Map<string, { entry: LocalEntry; value: string }>();
  /** 第一次看到这个样子的时间，用来判断文件是否还在变化。 */
  private readonly seen = new Map<string, { mark: string; at: number }>();
  private readonly failures = new Map<string, { count: number; at: number; issue: Issue }>();
  private readonly approved: Record<Side, Set<string>> = { local: new Set(), remote: new Set() };
  /** 按移动处理没成功的目标：改走上传或下载，不反复尝试。 */
  private readonly unmovable = new Set<string>();
  private running: Promise<Outcome> | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private ignore: Ignore | null = null;
  private progress: Progress = { phase: "checking", done: 0, total: 0, bytes: 0, totalBytes: 0, uploads: 0 };
  private prepared = false;
  /** 连续被判为「又有变化」、但两边其实都没变的文件：次数到了就列为没能同步，不再当作普通重试。 */
  private readonly stuck = new Map<string, { mark: string; count: number }>();

  constructor(private readonly options: EngineOptions) {
    this.state = new State(options.db);
    this.cloud = new Cloud({ onBytes: bytes => this.report({ bytes: this.progress.bytes + bytes }), ...options.cloud, upstream: options.upstream });
    this.disk = new Disk(options.local, options.id, options.trash);
  }

  close() { this.disk.release(); this.state.close(); }

  /** 同步到没有事情可做为止。同一时间只运行一次。 */
  sync(signal?: AbortSignal): Promise<Outcome> {
    return this.running ??= this.exclusive(() => this.run(signal)).finally(() => { this.running = null; });
  }
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => undefined);
    return next;
  }
  private report(patch: Partial<Progress>) {
    this.progress = { ...this.progress, ...patch };
    this.progress.bytes = Math.min(this.progress.bytes, this.progress.totalBytes);
    this.options.progress?.(this.progress);
  }

  /** 只问云端有没有变化，不扫描本机。返回 true 时需要同步一次。 */
  poll(signal?: AbortSignal): Promise<boolean> {
    return this.exclusive(async () => !this.state.get("started") || await this.pull(signal));
  }
  /** 监听到的路径是否不必理会。规则还没读到时都算需要。 */
  ignores(key: string) { return key === WORK || key.startsWith(WORK + "/") || Boolean(this.ignore && (this.ignore.ignored(key) || this.ignore.ignored(key + "/"))); }
  /** 立即重试失败的文件。 */
  retry() { this.failures.clear(); }
  /** 不再同步：清理本机目录里的标记。 */
  forget() { return this.disk.forget(); }
  activity(): Activity[] { return this.state.activity(); }

  async conflicts(): Promise<ConflictView[]> {
    const look = async (key: string, cloud: boolean) => {
      const remote = this.state.remote.get(key);
      if (cloud) return remote ? { size: remote.size, modified: remote.modified * 1000 } : null;
      const stamp = await this.disk.stamp(key).catch(() => null);
      return stamp ? { size: stamp.size, modified: stamp.mtime } : null;
    };
    const up = this.options.mode === "upload-only";
    return Promise.all(this.state.conflicts().slice(0, 500).map(async item => ({ ...item, original: await look(item.path, false), other: await look(item.copy, up) })));
  }

  /** 处理一条冲突。original 保留原名那份，copy 保留另存的那份，both 两份都留。被去掉的一份进回收站或废纸篓。 */
  resolve(id: number, keep: "original" | "copy" | "both"): Promise<void> {
    return this.exclusive(async () => {
      const item = this.state.conflicts().find(entry => entry.id === id);
      if (!item) return;
      if (keep !== "both") {
        if (this.options.mode === "upload-only") {
          // 仅上传不改动本机：另存的那份在云端，只能选择删掉它。
          if (keep === "copy") throw new Error("仅上传模式不改动本机文件，请在云端处理");
          const remote = this.state.remote.get(item.copy);
          if (remote) {
            const { results } = await this.cloud.trash([{ path: this.key(item.copy), etag: remote.etag }], null);
            if (results[0]?.status === "conflict") throw new Error("云端这份刚刚又有变化，请重新查看");
            this.state.dropRemote(item.copy);
          }
        } else {
          await this.disk.check();
          const [original, copy] = [await this.disk.stamp(item.path), await this.disk.stamp(item.copy)];
          if (keep === "original") { if (!original) throw new Error("原文件已不在，请选择保留另一份"); if (copy) await this.disk.trash(item.copy, copy); }
          else {
            if (!copy) throw new Error("另存的那份已不在");
            // 先移走原文件再改名：中断时另一份仍在，不会丢内容。
            if (original) await this.disk.trash(item.path, original);
            await this.disk.rename(item.copy, item.path);
          }
        }
      }
      this.state.resolveConflict(id);
    });
  }

  async compare(id: number): Promise<Comparison> {
    const item = this.state.conflicts().find(entry => entry.id === id);
    if (!item) return { original: null, other: null };
    const original = await this.disk.text(this.disk.at(item.path), COMPARE_LIMIT);
    if (this.options.mode !== "upload-only") return { original, other: await this.disk.text(this.disk.at(item.copy), COMPARE_LIMIT) };
    const remote = this.state.remote.get(item.copy);
    if (original === null || !remote || remote.size > COMPARE_LIMIT) return { original, other: null };
    const file = this.disk.temp("cmp");
    try { await this.cloud.download(this.key(item.copy), remote, file); return { original, other: await this.disk.text(file, COMPARE_LIMIT) }; } finally { await fs.promises.rm(file, { force: true }); }
  }

  /** 首次同步前的预览：只读取，不改动两边。 */
  preview(signal?: AbortSignal): Promise<Preview> { return this.exclusive(() => this.look(signal)); }
  private async look(signal?: AbortSignal): Promise<Preview> {
    await this.pull(signal, true);
    const plan = await this.plan(signal, true), of = (...names: Action["do"][]) => plan.actions.filter(action => names.includes(action.do) && !isDir(action.path));
    const up = of("upload"), down = of("download"), sum = (list: Action[], size: (key: string) => number) => list.reduce((total, action) => total + size(action.path), 0);
    return { upload: up.length, uploadBytes: sum(up, key => plan.scan.files.get(key)?.size ?? 0), download: down.length,
      downloadBytes: sum(down, key => this.state.remote.get(key)?.size ?? 0), conflicts: of("conflict").length,
      deletes: of("trash-local", "trash-remote").length + plan.held.local.length + plan.held.remote.length,
      ignored: plan.scan.ignored, ignoredPaths: plan.scan.ignoredPaths, issues: plan.issues };
  }

  /** 确认删除界面上列出的这些文件。 */
  approve(side: Side, paths: string[]) { for (const key of paths) this.approved[side].add(key); }
  /** 不删除：忘掉这些文件的基线，还在的那一边会把它们补回来。 */
  restore(paths: string[]) { this.state.tx(() => { for (const key of paths) this.state.dropBase(key); }); }

  // ---------- 一轮 ----------

  private async run(signal?: AbortSignal): Promise<Outcome> {
    let plan: Plan | null = null;
    try {
      this.bind();
      for (let round = 0, stale = 0; ; round++) {
        await this.pull(signal);
        plan = await this.plan(signal);
        if (!plan.actions.length) break;
        const result = await this.apply(plan, signal);
        // 一直有人在改同一个文件时不要空转，过几秒再来。
        if (!result.done && !result.stale) { plan = await this.plan(signal); break; }
        stale = result.done ? 0 : stale + 1;
        if (stale >= 3 || round >= 50) { plan.next = Math.min(plan.next ?? Infinity, Date.now() + (this.options.quiet ?? QUIET)(0)); break; }
      }
      const issues = [...plan.issues, ...[...this.failures.values()].map(item => item.issue)].filter((item, index, all) => all.findIndex(other => other.path === item.path) === index);
      const held = plan.held, quiet = (kind: Issue["kind"]) => kind === "not-empty",
        retry = Math.min(plan.next ?? Infinity, ...[...this.failures.values()].filter(item => !quiet(item.issue.kind)).map(item => item.at));
      const attention = held.local.length || held.remote.length || issues.some(item => !["changing", "busy"].includes(item.kind) && !quiet(item.kind)) || this.state.conflicts().length;
      return { status: attention ? "attention" : Number.isFinite(retry) || issues.some(item => !quiet(item.kind)) ? "waiting" : "synced", pause: null, issues, held,
        next: Number.isFinite(retry) ? retry : null, counts: { files: plan.scan.files.size, ignored: plan.scan.ignored } };
    } catch (error) {
      if (!(error instanceof Pause)) throw error;
      return { status: "paused", pause: { reason: error.reason, message: error.message }, issues: plan?.issues ?? [], held: plan?.held ?? { local: [], remote: [] },
        next: null, counts: { files: plan?.scan.files.size ?? 0, ignored: plan?.scan.ignored ?? 0 } };
    }
  }

  private step(name: string) { return this.options.step?.(name); }
  private key(path: string) { return this.options.remote + path; }
  /** 上次确认两边一致时的记录；key 相对同步根目录。 */
  confirmed(key: string): BaseEntry | undefined { return this.state.base.get(key); }

  /** 换了模式就重新合并：旧基线记录的是另一种含义，不能用来推断删除。 */
  private bind() {
    const mode = this.state.get("mode");
    if (mode === this.options.mode) return;
    this.state.tx(() => { if (mode) this.state.clearBase(); this.state.set("mode", this.options.mode); });
  }

  // ---------- 云端 ----------

  /** 更新云端视图，返回是否有这台电脑还不知道的变化。 */
  private async pull(signal?: AbortSignal, preview = false): Promise<boolean> {
    let changed = false;
    try {
      if (!this.state.get("started") && !preview) {
        await this.disk.create();
        await this.step("mkdir-root");
        await this.cloud.mkdir(this.options.remote, signal);
        await this.reload(signal);
        this.state.set("started", "1"); changed = true;
      } else if (!this.state.get("journal")) { await this.reload(signal); changed = true; }
      else {
        for (;;) {
          const page = await this.cloud.changes(this.options.remote, this.state.get("journal")!, signal);
          this.account(page.bucket);
          if (page.reset) {
            // 服务器从备份恢复：云端变旧不代表有人改过，按首次同步合并，两份都留。
            if (page.rewound) this.state.clearBase();
            await this.reload(signal); changed = true; break;
          }
          this.state.tx(() => {
            for (const key of page.gone) { const name = key.slice(this.options.remote.length); if (this.state.remote.has(name) || this.state.remoteDirs.has(name)) { this.state.dropRemote(name); changed = true; } }
            for (const entry of page.entries) if (this.keep(entry)) changed = true;
            this.state.set("journal", page.journal);
          });
          if (!page.more) break;
        }
      }
    } catch (error) {
      if (error instanceof Stale) throw new Pause("server", "请先更新服务器以支持文件夹同步");
      if (error instanceof Blocked) throw new Pause("server", error.message);
      throw error;
    }
    // 云端文件夹被删除或移走：不能当成里面的文件都删了。
    if (this.state.get("started") && !this.state.remoteDirs.has("") && !this.state.remote.size) throw new Pause("remote-root", "云端文件夹已被删除或移走");
    return changed;
  }

  /** 完整读取清单；全部读完才替换旧视图，中途失败不会被当成文件消失。 */
  private async reload(signal?: AbortSignal) {
    const entries: RawEntry[] = [];
    let cursor = "", journal = "0";
    for (;;) {
      const page = await this.cloud.list(this.options.remote, cursor, signal);
      this.account(page.bucket);
      if (page.journal !== undefined) journal = page.journal;
      entries.push(...page.entries);
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    this.state.tx(() => {
      this.state.clearRemote();
      for (const entry of entries) this.keep(entry);
      this.state.set("journal", journal);
    });
  }

  private account(bucket: number) {
    const saved = this.state.get("bucket");
    if (saved === null) this.state.set("bucket", String(bucket));
    else if (saved !== String(bucket)) throw new Pause("account", "这个文件夹属于另一个账号");
  }

  /** 自己刚写入的内容也会出现在变更里：与已知的相同就不算变化。 */
  private keep(entry: RawEntry): boolean {
    const key = entry.key.slice(this.options.remote.length);
    if (isDir(entry.key) || !key ? this.state.remoteDirs.has(key) : this.state.remote.get(key)?.etag === String(entry.etag)) return false;
    this.state.setRemote(key, isDir(entry.key) ? null
      : { size: Number(entry.size), etag: String(entry.etag), fingerprint: entry.fingerprint ?? null, modified: Number(entry.modified) });
    return true;
  }

  // ---------- 对比 ----------

  private async plan(signal?: AbortSignal, preview = false): Promise<Plan> {
    const { state, options } = this, started = !preview;
    // 目录被整个换掉：少了的文件不代表删除，按首次同步合并。
    if (started) { await this.disk.check(() => state.clearBase()); if (!this.prepared) { await this.disk.prepare(); this.prepared = true; } }
    if (started) this.report({ phase: "checking", done: 0, total: 0, bytes: 0, totalBytes: 0 });
    const ignore = new Ignore(options.rules ?? null);
    const scanned = await scan({ root: options.local, ignore, gitignore: options.gitignore ?? true, maxFiles: options.maxFiles ?? 100_000, signal });
    this.ignore = ignore;
    // 扫描途中磁盘被拔出时，读到的内容不完整。
    if (started) await this.disk.check();
    const issues: Issue[] = [...scanned.blocked.values()], states = new Map<string, LocalState>(), actions: Action[] = [];
    let next: number | null = null;
    const later = (at: number) => { next = Math.min(next ?? Infinity, at); };
    const blocked = (key: string) => scanned.blocked.has(key) || (isDir(key) ? false : scanned.blocked.has(key + "/")) || (isDir(key) && scanned.blocked.has(key.slice(0, -1)))
      || ancestors(key).some(folder => scanned.blocked.has(folder) || scanned.blocked.has(folder.slice(0, -1)));
    // 新忽略的文件：两边都留着，只是不再跟踪。
    const unfollow = [...state.base.keys(), ...state.baseDirs].filter(key => ignore.ignored(key));
    if (unfollow.length && started) state.tx(() => { for (const key of unfollow) state.dropBase(key); });

    const implied = new Set<string>();
    for (const key of state.remote.keys()) for (const folder of ancestors(key)) { if (implied.has(folder)) break; implied.add(folder); }
    for (const key of state.remoteDirs) if (key) for (const folder of ancestors(key)) implied.add(folder);

    // 刚消失的文件的样子：新文件与它一致时多半是改名，内容早已写完，不必按大文件等很久，但要和旧位置一起等。
    const vanished = new Set<string>();
    for (const [key, base] of state.base) if (!scanned.files.has(key)) vanished.add(`${base.size}/${base.mtime}`);
    const fileKeys = new Set(state.base.keys());
    for (const map of [scanned.files, state.remote]) for (const key of map.keys()) fileKeys.add(key);
    const folderKeys = new Set([...scanned.dirs.keys(), ...state.baseDirs, ...state.remoteDirs, ...implied]);
    folderKeys.delete("");
    // 对象存储可以同时保存 a 与 a/，本机文件系统无法表达这两个键。
    // 两边都跳过，避免把 Stale 当成普通变化反复重试却不给用户原因。
    // 本机刚把文件换成同名文件夹（或反过来）时不算：旧的那个接下来会从云端删掉。仅上传不写本机，也不受影响。
    const swapped = (key: string) => state.base.has(key) && !scanned.files.has(key) || state.baseDirs.has(key + "/") && !scanned.dirs.has(key + "/");
    const pathCollisions = new Set(options.mode === "upload-only" ? [] : [...state.remote.keys()].filter(key => (state.remoteDirs.has(key + "/") || implied.has(key + "/")) && !swapped(key)));
    for (const key of pathCollisions) issues.push({ path: key, kind: "name", message: "云端同时存在同名文件和文件夹，这台电脑无法同时保存" });
    for (const key of this.failures.keys()) if (!fileKeys.has(key) && !folderKeys.has(key)) this.failures.delete(key);
    for (const key of this.stuck.keys()) if (!fileKeys.has(key) && !folderKeys.has(key)) this.stuck.delete(key);
    const usable = (key: string) => {
      if (ignore.ignored(key) || blocked(key) || pathCollisions.has(key.replace(/\/$/, ""))) return false;
      const failed = this.failures.get(key);
      if (failed && failed.at > Date.now()) { if (failed.issue.kind !== "not-empty") later(failed.at); return false; }
      return true;
    };

    // 这一轮共用一个时刻：改名的旧位置和新位置才会一起到时间。逐个取当前时间时，旧位置可能先到，被单独当成删除。
    const now = Date.now();
    for (const key of fileKeys) {
      if (!usable(key)) continue;
      signal?.throwIfAborted();
      const entry = scanned.files.get(key), base = state.base.get(key), remote = state.remote.get(key);
      const same = Boolean(entry && base && sameStamp(entry, base));
      if (!same && (entry || base) && started) {
        const wait = this.settling(key, now, entry, Boolean(entry && vanished.has(`${entry.size}/${entry.mtime}`)));
        if (wait) { later(wait); issues.push({ path: key, kind: "changing", message: "文件还在变化" }); continue; }
      }
      let local: LocalState;
      try { local = !entry ? { state: "absent" } : same ? { state: "same" } : await this.inspect(key, entry, base, remote, signal, started); } catch (error) {
        if (error instanceof Stale) { later(Date.now() + (options.quiet ?? QUIET)(0)); continue; }
        if (error instanceof Blocked) { this.fail(key, error); continue; }
        throw error;
      }
      const action = planFile(options.mode, key, local, base, remote, options.propagateDeletes);
      if (action) { actions.push(action); states.set(key, local); }
    }
    for (const key of folderKeys) {
      if (!usable(key)) continue;
      const local = scanned.dirs.has(key), base = state.baseDirs.has(key);
      if (!local && base && started) { const wait = this.settling(key, now); if (wait) { later(wait); continue; } }
      const action = planDir(options.mode, key, local, base, state.remoteDirs.has(key) ? "marker" : implied.has(key) ? "implied" : undefined, options.propagateDeletes);
      if (action) actions.push(action);
    }
    const writes = this.writable(started ? await this.moved(actions, scanned, signal) : actions, scanned, issues);
    return { ...this.guard(writes, issues), scan: scanned, ignore, states, issues, next };
  }

  /**
   * 从「一个消失、一个出现」里认出改名和移动。要求大小、修改时间（本机改名）与内容指纹都相同，
   * 认不出时按删除加新增处理，结果一样。移动不是删除，所以整个文件夹改名不会触发大量删除的确认。
   */
  private async moved(actions: Action[], scanned: Scan, signal?: AbortSignal): Promise<Action[]> {
    const { state } = this, consumed = new Set<string>(), out = new Map<string, Action>();
    const index = (kind: "trash-remote" | "trash-local", mark: (base: BaseEntry) => string) => {
      const found = new Map<string, string[]>();
      for (const action of actions) {
        if (action.do !== kind || isDir(action.path)) continue;
        const base = state.base.get(action.path);
        if (!base?.size) continue;
        const list = found.get(mark(base)); if (list) list.push(action.path); else found.set(mark(base), [action.path]);
      }
      return found;
    };
    // 内容相同的有好几个时，优先同名的（文件夹改名），其次任意一个。
    const take = (list: string[] | undefined, key: string, fits: (from: string) => boolean) => {
      const name = path.posix.basename(key), fit = (list ?? []).filter(from => !consumed.has(from) && fits(from)), from = fit.find(item => path.posix.basename(item) === name) ?? fit[0];
      if (from !== undefined) consumed.add(from);
      return from;
    };
    const lost = index("trash-remote", base => `${base.size}/${base.mtime}`);
    if (lost.size) for (const { do: kind, path: key } of actions) {
      if (kind !== "upload" || state.remote.has(key) || state.base.has(key) || this.unmovable.has(key)) continue;
      const entry = scanned.files.get(key)!, list = lost.get(`${entry.size}/${entry.mtime}`);
      if (!list?.length) continue;
      let fingerprint: string;
      try { fingerprint = await this.fingerprint(key, entry, signal); } catch (error) { if (error instanceof Stale || error instanceof Blocked) continue; throw error; }
      const from = take(list, key, item => state.base.get(item)!.fingerprint === fingerprint);
      if (from !== undefined) out.set(key, { do: "move-remote", path: key, from });
    }
    const dropped = index("trash-local", base => base.fingerprint);
    if (dropped.size) for (const { do: kind, path: key } of actions) {
      const remote = state.remote.get(key);
      if (kind !== "download" || !remote?.fingerprint || scanned.files.has(key) || state.base.has(key) || this.unmovable.has(key)) continue;
      const from = take(dropped.get(remote.fingerprint), key, item => state.base.get(item)!.size === remote.size && scanned.files.has(item));
      if (from !== undefined) out.set(key, { do: "move-local", path: key, from });
    }
    if (!out.size) return actions;
    return actions.filter(action => !consumed.has(action.path)).map(action => out.get(action.path) ?? action);
  }

  /** 还要等到什么时候；0 表示已经稳定。消失也要稳定一会儿：很多程序保存时先删除再改名。 */
  private settling(key: string, now: number, entry?: LocalEntry, moved = false): number {
    const wait = (this.options.quiet ?? QUIET)(moved ? 0 : entry?.size ?? 0);
    if (!wait) return 0;
    // 改名：文件夹改名不更新里面文件的时间。新旧位置从同一轮开始等，才能一起处理成移动，而不是先上传再删除。
    if (entry && !moved) { const touched = Math.max(entry.mtime, entry.ctime); if (touched <= now && touched + wait <= now) return 0; }
    const mark = entry ? `${entry.size}/${entry.mtime}/${entry.ctime}` : "", seen = this.seen.get(key);
    if (seen?.mark === mark) return seen.at + wait <= now ? 0 : seen.at + wait;
    this.seen.set(key, { mark, at: now });
    return now + wait;
  }

  /** 时间或大小变了：读内容确认。只是被碰过、内容没变时更新基线，不上传。 */
  private async inspect(key: string, entry: LocalEntry, base: BaseEntry | undefined, remote: RemoteEntry | undefined, signal: AbortSignal | undefined, started: boolean): Promise<LocalState> {
    // 新文件没有可比的对象，上传时再计算。
    if (!base && !remote) return { state: "changed", size: entry.size, fingerprint: null };
    const fingerprint = await this.fingerprint(key, entry, signal);
    if (base && base.size === entry.size && base.fingerprint === fingerprint) {
      if (started) this.state.setBase(key, { ...base, size: entry.size, mtime: entry.mtime, ctime: entry.ctime });
      return { state: "same" };
    }
    return { state: "changed", size: entry.size, fingerprint };
  }

  private async fingerprint(key: string, entry: LocalEntry, signal?: AbortSignal): Promise<string> {
    const known = this.hashes.get(key);
    if (known && sameStamp(known.entry, entry)) return known.value;
    const value = await this.disk.hash(entry, signal);
    this.hashes.set(key, { entry, value });
    return value;
  }

  /** 去掉不能写到这台电脑上的名称，列为需要处理。 */
  private writable(actions: Action[], scanned: Scan, issues: Issue[]): Action[] {
    const writes = actions.filter(action => ["download", "mkdir-local", "conflict", "move-local"].includes(action.do));
    if (!writes.length) return actions;
    const platform = this.options.platform ?? process.platform, bad = new Map<string, Issue>();
    for (const { path: key } of writes) { const reason = key === key.normalize("NFC") ? unsupportedName(key, platform) : "文件名的写法这台电脑不支持"; if (reason) bad.set(key, { path: key, kind: "name", message: reason }); }
    if (this.disk.caseless) {
      const leaving = new Set(actions.flatMap(action => action.do === "move-local" ? [action.from] : []));
      const mine = [...scanned.files.keys(), ...scanned.dirs.keys()].filter(key => !leaving.has(key)), own = new Set(mine);
      for (const [key, other] of caseClashes(mine, writes.map(action => action.path).filter(key => !own.has(key))))
        if (!bad.has(key)) bad.set(key, { path: key, kind: "case", message: `与「${other}」只有大小写不同` });
    }
    issues.push(...bad.values());
    // 移动的目标写不下时退回「一删一增」：旧位置照常处理，新位置列为需要处理。
    return actions.flatMap((action): Action[] => !writes.includes(action) || ![action.path, ...ancestors(action.path)].some(key => bad.has(key)) ? [action]
      : action.do === "move-local" ? [{ do: "trash-local", path: action.from }] : []);
  }

  private guard(actions: Action[], _issues: Issue[]): { actions: Action[]; held: Record<Side, string[]> } {
    const held: Record<Side, string[]> = { local: [], remote: [] };
    const removed = new Set<Action>();
    for (const side of ["local", "remote"] as const) {
      const deletes = actions.filter(action => action.do === `trash-${side}`), pending = deletes.filter(action => !isDir(action.path) && !this.approved[side].has(action.path));
      if (!tooManyDeletes(pending.length, this.state.base.size, this.state.recentDeletes(side))) continue;
      held[side] = pending.map(action => action.path);
      const holding = new Set(held[side]);
      // 里面还有等待确认的文件，文件夹也先不动。
      const folders = new Set(held[side].flatMap(ancestors));
      for (const action of deletes) if (holding.has(action.path) || folders.has(action.path)) removed.add(action);
    }
    return { actions: actions.filter(action => !removed.has(action)), held };
  }

  // ---------- 执行 ----------

  private fail(key: string, error: Blocked) {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    this.failures.set(key, { count, at: Date.now() + (this.options.backoff ?? BACKOFF)(count), issue: { path: key, kind: error.kind, message: error.message } });
  }

  /** 同一个文件连续三次失败，而本机和云端都还是原来的样子：说明原因并隔一会儿再试。 */
  private repeated(key: string, plan: Plan, error: Stale): boolean {
    const entry = plan.scan.files.get(key), mark = `${entry ? `${entry.size}/${entry.mtime}/${entry.ctime}` : ""}|${this.state.remote.get(key)?.etag ?? ""}`, seen = this.stuck.get(key);
    const count = seen?.mark === mark ? seen.count + 1 : 1;
    this.stuck.set(key, { mark, count });
    if (count < 3) return false;
    this.fail(key, new Blocked("failed", error.message === new Stale().message ? "多次尝试都没能同步，稍后重试" : error.message));
    return true;
  }

  private async apply(plan: Plan, signal?: AbortSignal): Promise<{ done: number; stale: number }> {
    let done = 0, stale = 0, stop: unknown = null;
    const attempt = async (key: string, run: () => Promise<unknown>) => {
      if (stop) return;
      try { signal?.throwIfAborted(); await run(); done++; this.failures.delete(key); this.stuck.delete(key); } catch (error) {
        if (error instanceof Stale) { if (!this.repeated(key, plan, error)) stale++; return; }
        const code = signal?.aborted ? undefined : (error as NodeJS.ErrnoException)?.code;
        if (error instanceof Blocked) this.fail(key, error);
        // 单个文件的磁盘错误不影响其他文件；空间不足已经在 disk.ts 里转为暂停。
        else if (typeof code === "string" && /^E[A-Z]+$/.test(code)) this.fail(key, new Blocked("failed", `没能处理这个文件：${code}`));
        else stop ??= error;
      }
    };
    const each = async (list: Action[], parallel: number, run: (action: Action) => Promise<unknown>) => {
      const queue = [...list];
      await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async (_, lane) => { while (!stop) { await yieldTurn(lane, () => queue.length > 0 && !stop, this.options.cloud?.yielding, signal); const item = queue.shift(); if (!item) break; await attempt(item.path, () => run(item)); } }));
      if (stop) throw stop;
    };
    const pick = (...names: Action["do"][]) => plan.actions.filter(action => names.includes(action.do));
    const size = (key: string) => plan.scan.files.get(key)?.size ?? this.state.remote.get(key)?.size ?? 0, parallel = this.options.parallel ?? 3;
    const depth = (a: Action, b: Action) => a.path.split("/").length - b.path.split("/").length;

    const moves = pick("upload", "download", "conflict"), uploading = new Set(pick("upload").map(action => action.path));
    if (moves.length) this.report({ phase: "transferring", done: 0, total: moves.length, bytes: 0, totalBytes: moves.reduce((sum, action) => sum + size(action.path), 0), uploads: uploading.size });
    for (const action of pick("settle", "forget")) await attempt(action.path, async () => this.settle(action, plan));
    if (stop) throw stop;
    await each(pick("mkdir-local").sort(depth), 1, action => this.mkdirLocal(action.path));
    await each(pick("mkdir-remote").sort(depth), 1, action => this.mkdirRemote(action.path));
    for (const action of plan.actions) if (action.do === "move-local") await attempt(action.path, () => this.moveLocal(action.from, action.path, plan));
    if (stop) throw stop;
    await this.moveRemote(plan, attempt, signal);
    if (stop) throw stop;
    await each(moves.sort((a, b) => size(a.path) - size(b.path)), parallel, async action => {
      await (action.do === "upload" ? this.upload(action.path, plan, signal) : action.do === "download" ? this.download(action.path, plan, signal) : this.conflict(action.path, plan, signal));
      uploading.delete(action.path);
      this.report({ done: this.progress.done + 1, uploads: uploading.size });
    });
    // 删除放在最后：改名后的新位置已经上传，仍能秒传；也不会先删掉还要用的内容。
    if (plan.actions.some(isDelete)) {
      this.report({ phase: "deleting" });
      await this.disk.check();
      done += await this.trashRemote(plan, attempt, signal);
      if (stop) throw stop;
      done += await this.trashLocal(plan, attempt);
      if (stop) throw stop;
    }
    return { done, stale };
  }

  private settle(action: Action, plan: Plan) {
    const { path: key } = action, { state } = this;
    if (action.do === "forget") return void state.dropBase(key);
    if (isDir(key)) return void state.setBase(key, null);
    const entry = plan.scan.files.get(key)!, remote = state.remote.get(key)!, local = plan.states.get(key)!;
    const fingerprint = (local.state === "changed" ? local.fingerprint : null) ?? remote.fingerprint ?? state.base.get(key)?.fingerprint;
    if (fingerprint === null || fingerprint === undefined) throw new Stale();
    state.setBase(key, { size: entry.size, mtime: entry.mtime, ctime: entry.ctime, etag: remote.etag, fingerprint, origin: "down" });
  }

  private async mkdirLocal(key: string) { await this.step("mkdir-local"); await this.disk.mkdir(key); await this.step("mkdir-local:done"); this.state.setBase(key, null); }
  private async mkdirRemote(key: string) {
    await this.step("mkdir-remote");
    await this.cloud.mkdir(this.key(key));
    await this.step("mkdir-remote:done");
    this.state.tx(() => { this.state.setRemote(key, null); this.state.setBase(key, null); });
  }

  private async moveLocal(from: string, key: string, plan: Plan) {
    const entry = plan.scan.files.get(from)!, base = this.state.base.get(from)!, remote = this.state.remote.get(key)!;
    // 本机这份必须仍是上次同步的样子。
    if (!sameStamp(entry, base)) throw new Stale();
    await this.step("rename-local");
    let moved: LocalEntry;
    try { moved = await this.disk.move(entry, key, this.disk.caseless && from.toLowerCase() === key.toLowerCase()); } catch (error) { if (!(error instanceof Pause)) this.unmovable.add(key); throw error; }
    await this.step("rename-local:done");
    this.state.tx(() => {
      this.state.dropBase(from);
      this.state.setBase(key, { size: moved.size, mtime: moved.mtime, ctime: moved.ctime, etag: remote.etag, fingerprint: base.fingerprint, origin: "down" });
      this.state.note("move", key, from);
    });
  }

  private async moveRemote(plan: Plan, attempt: (key: string, run: () => Promise<unknown>) => Promise<void>, signal?: AbortSignal) {
    const list = plan.actions.filter(action => action.do === "move-remote"), { state } = this;
    if (!list.length) return;
    const gone = this.missing(plan);
    for (let i = 0; i < list.length; i += 200) {
      const batch: typeof list = [];
      for (const action of list.slice(i, i + 200)) await attempt(action.path, async () => {
        await gone(action.from);
        const entry = plan.scan.files.get(action.path)!, now = await this.disk.stamp(entry.real);
        if (!now || !sameStamp(now, entry)) throw new Stale();
        batch.push(action);
      });
      if (batch.length) await attempt(batch[0].path, async () => {
        await this.disk.check();
        await this.step("rename-remote");
        const done = await this.cloud.moves(batch.map(action => ({ from: this.key(action.from), to: this.key(action.path), etag: state.remote.get(action.from)!.etag })), signal);
        await this.step("rename-remote:done");
        state.tx(() => {
          for (const { path: key, from } of batch) {
            if (!done.has(this.key(from))) { this.unmovable.add(key); continue; }
            const entry = plan.scan.files.get(key)!, base = state.base.get(from)!, remote = state.remote.get(from)!;
            state.dropRemote(from); state.dropBase(from); state.setRemote(key, remote);
            state.setBase(key, { ...base, size: entry.size, mtime: entry.mtime, ctime: entry.ctime, etag: remote.etag });
            state.note("move", key, from); this.hashes.delete(key);
          }
        });
        if (done.size < batch.length) throw new Stale();
      });
    }
  }
  /** 确认本机确实没有这个文件了；不区分大小写时，只改了大小写的旧名称仍能找到，以扫描结果为准。 */
  private missing(plan: Plan) {
    const variants = this.disk.caseless ? new Set([...plan.scan.files.keys(), ...plan.scan.dirs.keys()].map(key => key.toLowerCase())) : null;
    return async (key: string) => { if (!variants?.has(key.toLowerCase()) && !await this.disk.vanished(key)) throw new Stale(); };
  }

  private async upload(key: string, plan: Plan, signal?: AbortSignal) {
    const entry = plan.scan.files.get(key)!, remote = this.state.remote.get(key), base = this.state.base.get(key);
    const snapshot = await this.disk.snapshot(entry);
    try {
      const known = this.hashes.get(key);
      const fingerprint = known && sameStamp(known.entry, entry) ? known.value : await fingerprintFile(snapshot.file, entry.size, undefined, signal);
      await snapshot.verify();
      await this.step("upload");
      const saved = await this.cloud.put({ key: this.key(key), file: snapshot.file, size: entry.size, fingerprint, signal, verify: snapshot.verify,
        // 云端这份来自别的电脑：覆盖时必须留下它，不受「10 分钟内只留一份」限制。
        condition: remote ? { ifMatch: remote.etag, keep: base?.origin !== "up" } : { ifAbsent: true },
        resume: { get: () => this.state.upload(key, fingerprint), set: value => this.state.setUpload(key, fingerprint, value) } });
      await this.step("upload:done");
      this.state.tx(() => {
        this.state.setRemote(key, saved);
        this.state.setBase(key, { size: entry.size, mtime: entry.mtime, ctime: entry.ctime, etag: saved.etag, fingerprint, origin: "up" });
        this.state.note("upload", key);
      });
      this.hashes.delete(key);
    } finally { await snapshot.release(); }
  }

  private async fetch(key: string, remote: RemoteEntry, signal?: AbortSignal): Promise<{ file: string; fingerprint: string }> {
    await this.disk.room(remote.size);
    const file = path.join(this.disk.tmp, "dl-" + createHash("sha256").update(`${key}\n${remote.etag}`).digest("hex").slice(0, 24));
    await this.step("download");
    const local = await this.fromLocal(remote, file, signal);
    if (!local) await this.cloud.download(this.key(key), remote, file, signal);
    let fingerprint = await fingerprintFile(file, remote.size, undefined, signal);
    if (local && fingerprint !== remote.fingerprint) {
      // 本机副本与云端的指纹对不上：不用它，重新下载。
      await fs.promises.rm(file, { force: true });
      await this.cloud.download(this.key(key), remote, file, signal);
      fingerprint = await fingerprintFile(file, remote.size, undefined, signal);
    }
    if (remote.size && remote.fingerprint && remote.fingerprint !== fingerprint) {
      await fs.promises.rm(file, { force: true });
      throw new Blocked("failed", "下载的内容校验不通过，稍后重试");
    }
    await this.step("download:done");
    return { file, fingerprint };
  }

  /** 本机存储里有同一版本的完整副本时写到 file，不联网。中途读不到时返回 false，已经写好的部分由下载接着补完。 */
  private async fromLocal(remote: RemoteEntry, file: string, signal?: AbortSignal): Promise<boolean> {
    // 云端没有指纹就核对不了内容，照常下载。
    if (!remote.size || !remote.fingerprint) return false;
    const copy = await this.options.localCopy?.(remote.etag).catch(() => null);
    if (!copy) return false;
    try {
      if (copy.size !== remote.size) return false;
      const out = await fs.promises.open(file, "w");
      try {
        for (let index = 0; index < copy.blocks; index++) {
          signal?.throwIfAborted();
          const data = await copy.read(index).catch(() => null);
          if (!data) return false;
          await out.writeFile(data);
          this.report({ bytes: this.progress.bytes + data.length });
        }
      } finally { await out.close(); }
      return (await fs.promises.stat(file)).size === remote.size;
    } catch (error) {
      if (isDiskFull(error)) throw new Pause("disk", "这台电脑的空间不足");
      throw error;
    } finally { copy.release(); }
  }

  private async download(key: string, plan: Plan, signal?: AbortSignal) {
    const remote = this.state.remote.get(key)!, { file, fingerprint } = await this.fetch(key, remote, signal);
    await this.replace(key, file, plan.scan.files.get(key) ?? null, remote, fingerprint);
    this.state.note("download", key);
  }

  private async replace(key: string, file: string, expected: LocalEntry | null, remote: RemoteEntry, fingerprint: string) {
    if (remote.modified > 0) await fs.promises.utimes(file, remote.modified, remote.modified).catch(() => undefined);
    await this.step("replace");
    const entry = await this.disk.place(file, key, expected);
    await this.step("replace:done");
    this.state.setBase(key, { size: entry.size, mtime: entry.mtime, ctime: entry.ctime, etag: remote.etag, fingerprint, origin: "down" });
  }

  private async conflict(key: string, plan: Plan, signal?: AbortSignal) {
    const entry = plan.scan.files.get(key)!, remote = this.state.remote.get(key)!;
    const mine = await this.fingerprint(key, entry, signal), theirs = { size: remote.size, fingerprint: remote.fingerprint };
    let file: string | null = null;
    if (sameContent({ size: entry.size, fingerprint: mine }, theirs) === null || this.options.mode === "two-way") {
      const got = await this.fetch(key, remote, signal);
      file = got.file; theirs.fingerprint = got.fingerprint;
    }
    if (sameContent({ size: entry.size, fingerprint: mine }, theirs)) {
      // 服务器没有指纹，下载后才发现内容相同。
      if (file) await fs.promises.rm(file, { force: true });
      this.state.setBase(key, { size: entry.size, mtime: entry.mtime, ctime: entry.ctime, etag: remote.etag, fingerprint: mine, origin: "down" });
      return;
    }
    const taken = (name: string) => plan.scan.files.has(name) || plan.scan.blocked.has(name) || this.state.remote.has(name) || this.state.base.has(name) || fs.existsSync(this.disk.at(name));
    if (this.options.mode === "upload-only") {
      if (file) await fs.promises.rm(file, { force: true });
      const copy = conflictName(key, remote.modified * 1000, taken);
      await this.step("move-remote");
      await this.cloud.move(this.key(key), this.key(copy), remote.etag, signal);
      await this.step("move-remote:done");
      this.state.tx(() => { this.state.dropRemote(key); this.state.setRemote(copy, remote); this.state.dropBase(key); this.state.addConflict(key, copy); this.state.note("conflict", key, copy); });
      return;
    }
    // 先存好本机这份，再换成云端的。顺序反过来时，中断后原位置为空，会被当成删除。
    let copy: string | null = null;
    for (const [other, item] of plan.scan.files) if (item.size === entry.size && isConflictCopy(key, other) && await this.fingerprint(other, item, signal).catch(() => "") === mine) { copy = other; break; }
    if (!copy) {
      const snapshot = await this.disk.snapshot(entry);
      try {
        copy = conflictName(key, entry.mtime, taken);
        let source = snapshot.file;
        if (source === this.disk.at(entry.real)) { source = this.disk.temp("snap"); await fs.promises.copyFile(this.disk.at(entry.real), source); await snapshot.verify(); }
        await this.step("copy");
        await this.disk.place(source, copy, null);
        await this.step("copy:done");
      } finally { await snapshot.release(); }
    }
    const name = copy;
    if (!this.state.conflicts().some(item => item.path === key && item.copy === name)) { this.state.addConflict(key, name); this.state.note("conflict", key, name); }
    await this.replace(key, file!, entry, remote, theirs.fingerprint!);
  }

  // ---------- 删除 ----------

  /** 被删文件夹里最上层的那些：整个移走，回收站里是一个条目。 */
  private tops(actions: Action[]): string[] {
    const folders = new Set(actions.filter(action => isDir(action.path)).map(action => action.path));
    return [...folders].filter(key => !ancestors(key).some(parent => folders.has(parent)));
  }

  private async trashRemote(plan: Plan, attempt: (key: string, run: () => Promise<unknown>) => Promise<void>, signal?: AbortSignal): Promise<number> {
    const actions = plan.actions.filter(action => action.do === "trash-remote"), pending = new Set(actions.map(action => action.path)), { state } = this;
    if (!pending.size) return 0;
    let done = 0;
    const gone = this.missing(plan);
    const finish = (results: { path: string; status: string }[]) => state.tx(() => {
      const removed = results.filter(item => item.status !== "conflict").map(item => item.path.slice(this.options.remote.length));
      for (const key of removed) { state.dropRemote(key); state.dropBase(key); pending.delete(key); state.note("trash-remote", key); }
      state.noteDeletes("remote", removed.filter(key => !this.approved.remote.delete(key)).length);
      done += removed.length;
    });
    const send = async (keys: string[], folder: string | null) => {
      const items = keys.map(key => ({ path: this.key(key), etag: state.remote.get(key)!.etag }));
      await this.disk.check();
      await this.step("trash-remote");
      const result = await this.cloud.trash(items, folder === null ? null : this.key(folder), signal);
      await this.step("trash-remote:done");
      finish(result.results);
      return result;
    };
    for (const folder of this.tops(actions)) {
      const inside = [...state.remote.keys()].filter(key => key.startsWith(folder));
      if (inside.length > 1000 || !inside.every(key => pending.has(key))) continue;
      await attempt(folder, async () => {
        await gone(folder);
        const result = await send(inside, folder);
        if (result.folder === "kept") throw new Stale();
        state.tx(() => { for (const key of [...state.remoteDirs, ...state.baseDirs]) if (key.startsWith(folder)) { state.dropRemote(key); state.dropBase(key); pending.delete(key); } });
        done++;
      });
    }
    const rest = [...pending].filter(key => !isDir(key));
    for (let i = 0; i < rest.length; i += 200) {
      const batch: string[] = [];
      for (const key of rest.slice(i, i + 200)) await attempt(key, async () => { await gone(key); batch.push(key); });
      if (batch.length) await attempt(batch[0], async () => { if ((await send(batch, null)).results.some(item => item.status === "conflict")) throw new Stale(); });
    }
    for (const folder of [...pending].filter(isDir).sort((a, b) => b.length - a.length)) {
      if ([...state.remote.keys()].some(key => key.startsWith(folder))) {
        // 里面有别处新增的内容：保留文件夹，下一轮在本地补回来。
        if (![...pending].some(key => key.startsWith(folder) && !isDir(key))) state.dropBase(folder);
        continue;
      }
      await attempt(folder, async () => { await gone(folder); if ((await send([], folder)).folder === "kept") throw new Stale(); state.tx(() => { state.dropRemote(folder); state.dropBase(folder); }); done++; });
    }
    return done;
  }

  private async trashLocal(plan: Plan, attempt: (key: string, run: () => Promise<unknown>) => Promise<void>): Promise<number> {
    const actions = plan.actions.filter(action => action.do === "trash-local"), pending = new Set(actions.map(action => action.path)), { state } = this;
    if (!pending.size) return 0;
    let done = 0;
    const byReal = new Map([...plan.scan.files].map(([key, entry]) => [entry.real, key]));
    const dirReal = new Map([...plan.scan.dirs].map(([key, real]) => [real, key]));
    const finish = (keys: string[]) => state.tx(() => {
      for (const key of keys) { state.dropBase(key); pending.delete(key); if (!isDir(key)) state.note("trash-local", key); }
      state.noteDeletes("local", keys.filter(key => !isDir(key) && !this.approved.local.delete(key)).length);
      done += keys.length;
    });
    for (const folder of this.tops(actions)) await attempt(folder, async () => {
      const real = plan.scan.dirs.get(folder)!, inside = [...pending].filter(key => key.startsWith(folder));
      // 里面必须全是要删除、并且没有改动过的文件，才整个移走。
      const clean = await this.disk.contains(real, async (child, directory) => {
        const key = directory ? dirReal.get(child) : byReal.get(child);
        if (key === undefined || !pending.has(key)) return false;
        if (directory) return true;
        const stamp = await this.disk.stamp(child);
        return Boolean(stamp && sameStamp(stamp, state.base.get(key)!));
      });
      if (!clean) return;
      await this.step("trash-local");
      await this.disk.trash(real, null);
      await this.step("trash-local:done");
      finish(inside);
    });
    for (const key of [...pending].filter(item => !isDir(item))) await attempt(key, async () => {
      await this.step("trash-local");
      await this.disk.trash(plan.scan.files.get(key)!.real, state.base.get(key)!);
      await this.step("trash-local:done");
      finish([key]);
    });
    for (const folder of [...pending].filter(isDir).sort((a, b) => b.length - a.length)) await attempt(folder, async () => {
      const real = plan.scan.dirs.get(folder)!;
      if (!await this.disk.contains(real, async () => false)) throw new Blocked("not-empty", "云端已删除这个文件夹，本机还有没同步的文件，所以保留");
      await this.step("trash-local");
      await this.disk.trash(real, null);
      await this.step("trash-local:done");
      finish([folder]);
    });
    return done;
  }
}
