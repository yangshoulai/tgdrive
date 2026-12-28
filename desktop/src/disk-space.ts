// 设置页的占用统计。所有路径均由主进程构造；仅允许清理能确认归属的普通文件。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { directoryUnder, fileIdentity } from "./local-paths.js";
import { compareVersions } from "./update.js";
import { CLIP, MEANING, OCR, RERANK, SPEECH } from "./indexing/models.js";
import type { LocalStore } from "./store.js";

const DAY = 86_400_000;
const ID = /^[A-Za-z0-9_-]{12}$/;
const KINDS = ["logs", "browser", "temporary", "updates", "covers", "auto"] as const;
type Kind = typeof KINDS[number];
type Options = {
  root: string; account: string; version: string; updaterRoot?: string;
  current: () => boolean; updating: () => boolean;
  task: (id: string) => string; // busy、orphan 或已完成任务精确的 out/文件名
  protectedTasks: () => Promise<Set<string>>;
  cache: { getCacheSize(): Promise<number>; clearCache(): Promise<void> };
  log: { drain(): Promise<void>; clear(current: () => boolean): Promise<void> };
  store: Pick<LocalStore, "diskUsage" | "reclaim" | "privateAvailable">;
};

type File = { file: string; id: string; size: number; mtime: number };
async function stat(file: string) {
  try { return await fs.promises.lstat(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
async function* entries(root: string, dir: string) {
  directoryUnder(root, dir);
  let handle;
  try { handle = await fs.promises.opendir(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for await (const entry of handle) {
    if (!entry.isSymbolicLink()) yield entry;
  }
}
async function* files(root: string, dir: string, depth = 0): AsyncGenerator<File> {
  for await (const entry of entries(root, dir)) {
    const file = path.join(dir, entry.name);
    if (depth && entry.isDirectory()) yield* files(root, file, depth - 1);
    if (!entry.isFile()) continue;
    const info = await stat(file);
    if (info?.isFile() && info.nlink === 1n)
      yield { file, size: Number(info.size), mtime: Number(info.mtimeMs), id: fileIdentity(info) };
  }
}

function remove(root: string, item: File) {
  directoryUnder(root, path.dirname(item.file));
  const now = fs.lstatSync(item.file, { bigint: true, throwIfNoEntry: false });
  if (!now || fileIdentity(now) !== item.id || Number(now.size) !== item.size || Number(now.mtimeMs) !== item.mtime) return;
  fs.unlinkSync(item.file);
}

// 未关联任务的成品可能是唯一副本。只认下载器自己命名的分片，成品需有已完成的任务记录。
function generated(relative: string, state: string) {
  return relative === "data.part" || /^media\/media\.[\w.-]+$/.test(relative)
    || /^[av]\/(?:(?:s\d{6,}|i-[0-9a-f]{16})\.bin|k-[0-9a-f]{16}\.key)(?:\.[a-f0-9-]{36}\.part)?$/.test(relative)
    || /^[av]\/[a-f0-9-]{36}\.joined$/.test(relative) || (state.startsWith("out/") && relative === state);
}

export async function inspectDisk(options: Options, clean?: "temporary" | "updates" | "maintenance") {
  const { root, account, current } = options;
  const check = () => { if (!current()) throw new Error("账号已切换，请重新打开设置"); };
  check();
  if (!/^[a-f0-9]{64}$/.test(account)) throw new Error("无法确认账号目录");
  const profile = path.join(root, "profiles", "default"), owner = path.join(profile, "accounts", account);
  const sizes = { transfers: 0, temporary: 0, drafts: 0, working: 0, logs: 0, offline: 0, updates: 0, index: 0, models: 0, other: 0 };
  const cutoff = Date.now() - DAY;
  const fetching = path.join(owner, "fetch");
  if (clean !== "updates") {
    let protectedIds: Set<string> | undefined;
    for await (const entry of entries(root, fetching)) {
      check();
      // 磁力任务共用的种子分片与元数据（fetch/torrents/<摘要>/pieces）：由下载队列在没有未完成任务时删除。
      if (entry.isDirectory() && entry.name === "torrents") {
        for await (const item of files(root, path.join(fetching, entry.name), 2)) { check(); sizes.transfers += item.size; }
        continue;
      }
      if (!entry.isDirectory() || !ID.test(entry.name)) continue;
      const dir = path.join(fetching, entry.name);
      const task = options.task(entry.name);
      if (task !== "busy") protectedIds ??= await options.protectedTasks();
      check();
      const state = protectedIds?.has(entry.name) ? "busy" : task;
      const eligible = state.startsWith("out/") || (state === "orphan" && Number((await stat(dir))?.mtimeMs) < cutoff);
      if (clean && !eligible) continue;
      for await (const item of files(root, dir, 1)) {
        check();
        const relative = path.relative(dir, item.file).split(path.sep).join("/");
        if (eligible && (state.startsWith("out/") || item.mtime < cutoff) && generated(relative, state)) {
          sizes.temporary += item.size;
          if (clean && options.task(entry.name) === state) remove(root, item);
        } else sizes.transfers += item.size;
      }
      if (clean && current() && options.task(entry.name) === state) {
        for (const sub of ["v", "a", "media", "out", ""]) {
          check();
          const target = path.join(dir, sub);
          try {
            directoryUnder(root, target);
            await fs.promises.rmdir(target);
          } catch { /* 只移除空的任务目录，保留不明文件和链接 */ }
        }
      }
    }
  }
  if (options.updaterRoot && clean !== "temporary") {
    // 仅已安装版本及之前的发布包。保留差分基线、下载中的文件、待安装版本及更新器元数据。
    const base = options.updaterRoot;
    for await (const item of files(base, path.join(base, "tessera-desktop-updater"), 1)) {
      check();
      const match = /^Tessera-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(?:mac|win)-(?:x64|arm64|ia32|universal)\.(?:zip|exe)$/.exec(path.basename(item.file));
      if (match && path.basename(path.dirname(item.file)) === "pending" && !options.updating() && compareVersions(match[1], options.version) <= 0) {
        sizes.updates += item.size;
        if (clean) remove(base, item);
      } else sizes.other += item.size;
    }
  }
  if (clean !== "updates") {
    // 原子保存崩溃可能留下未提交的加密暂存文件。正式索引、密钥和 .edit 永远不进入清理集合。
    for await (const item of files(root, owner)) {
      check();
      const name = path.basename(item.file);
      if (/^opens\.(?:json|key)\.[A-Za-z0-9_-]{12}\.tmp$/.test(name) && item.mtime < cutoff) {
        sizes.temporary += item.size;
        if (clean) remove(root, item);
      } else if (/^[A-Za-z0-9_-]{12}\.edit$/.test(name)) sizes.drafts += item.size;
      // 智能索引与知识库共用一个数据库，关闭后保留的数据也计入。
      else if (/^smart-index\.sqlite(?:-wal|-shm)?$/.test(name)) sizes.index += item.size;
      else sizes.other += item.size;
    }
  }
  if (clean) return sizes;
  for await (const item of files(root, path.join(root, "open", account), 1)) sizes.working += item.size;
  for await (const item of files(root, path.join(root, "logs")))
    if (/^main\.log(?:\.1|\.fatal)?$/.test(path.basename(item.file))) sizes.logs += item.size;
  for await (const item of files(root, path.join(profile, "offline"))) sizes.offline += item.size;
  for await (const item of files(root, path.join(root, "tools"))) sizes.other += item.size;
  // 本机模型各有一个文件夹，没下完的部分也计入。
  for (const { folder } of [CLIP, MEANING, OCR, RERANK, SPEECH])
    for await (const item of files(root, path.join(root, "tools", folder))) sizes.models += item.size;
  check();
  return sizes;
}

async function measure(options: Options) {
  await options.log.drain();
  const [disk, browser] = await Promise.all([inspectDisk(options), options.cache.getCacheSize()]);
  if (!options.current()) throw new Error("账号已切换");
  return { ...disk, ...await options.store.diskUsage(), browser: Math.max(0, browser), sampledAt: Date.now(), token: randomUUID() };
}

/** 每次绑定账号创建独立实例。缓存仅存放数字，过期的确认不能用于下一次扫描或另一个账号。 */
export class DiskSpace {
  private last?: Awaited<ReturnType<typeof measure>>;
  private running?: Promise<Awaited<ReturnType<typeof measure>>>;
  private timer?: NodeJS.Timeout;
  private maintenance?: Promise<void>;
  constructor(private readonly options: Options) {}
  start() {
    const run = () => {
      if (!this.options.current()) return;
      if (!this.running) this.maintenance = inspectDisk(this.options, "maintenance")
        .then(() => undefined, () => undefined)
        .finally(() => { this.maintenance = undefined; });
      this.timer = setTimeout(run, DAY);
      this.timer.unref();
    };
    this.timer = setTimeout(run, 60_000);
    this.timer.unref();
  }
  stop() { clearTimeout(this.timer); }
  cached() {
    if (!this.last || !this.options.current() || this.last.privateUnlocked !== this.options.store.privateAvailable) return null;
    return this.last;
  }
  scan(action?: unknown) {
    if (this.running) {
      if (action) throw new Error("正在统计或清理空间，请稍后重试");
      return this.running;
    }
    this.running = this.run(action).finally(() => { this.running = undefined; });
    return this.running;
  }
  private async run(action: unknown) {
    const o = this.options;
    await this.maintenance;
    if (!o.current()) throw new Error("账号已切换");
    if (action !== undefined) {
      const { token, kinds } = (action ?? {}) as { token?: unknown; kinds?: unknown };
      const last = this.cached();
      if (!last || last.token !== token || !Array.isArray(kinds) || !kinds.length || kinds.length > KINDS.length
          || kinds.some(kind => !KINDS.includes(kind))) throw new Error("清理范围已变化，请刷新后重试");
      this.last = undefined;
      for (const kind of new Set<Kind>(kinds)) {
        if (!o.current()) throw new Error("账号已切换");
        if (kind === "browser") await o.cache.clearCache();
        else if (kind === "logs") await o.log.clear(o.current);
        else if (kind === "temporary" || kind === "updates") await inspectDisk(o, kind);
        else await o.store.reclaim(kind, last.sampledAt, last.privateUnlocked, o.current);
      }
    }
    return this.last = await measure(o);
  }
}
