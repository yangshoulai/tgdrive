// 本机存储（docs/desktop-client-design.md §7.3.5、§6「本机存储」）：包装本机文件引擎，供网关与桌面界面（IPC）使用。
// 页面传来的参数都在这里校验；更换存储位置时关闭引擎、搬移数据、在新位置重新打开，搬移期间读取直接回源。
import fs from "node:fs";
import path from "node:path";
import type { StoreConfig } from "./config.js";
import type { EngineOptions, EngineUsage, StoreChange } from "./engine/engine.js";
import type { StorageQuery } from "./engine/catalog.js";
import { EngineClient } from "./engine/client.js";
import type { Upstream, Vault } from "./engine/keys.js";

type Options = {
  metric?: EngineOptions["metric"];
  defaultRoot: string; device: string; vault: Vault; upstream: Upstream;
  original?: EngineOptions["original"];
  config: () => StoreConfig; save: (next: StoreConfig) => void; changed: (kind?: StoreChange) => void;
};
export type StoreUsage = (EngineUsage | { signedOut: true }) & { settings: StoreConfig; location: string; moving: boolean };

/** 选择的文件夹里实际存放数据的子目录，避免把数据直接散落在用户选的目录里。 */
const FOLDER = "Tessera Storage";
const MAX_ITEMS = 5000;

export class LocalStore {
  private engine: EngineClient | null = null;
  private moving = false;
  private binding?: { bucket: number; namespace: string; current: () => boolean };
  private restarting?: Promise<void>;
  private recoveryAbort?: AbortController;
  private failures: number[] = [];

  // 只重建当前账号的工作线程。初始化期间不发布候选实例，锁定的私密层不会跟随恢复。
  private recover() {
    const old = this.engine;
    if (!old?.unavailable || this.moving || this.restarting) return;
    const controller = this.recoveryAbort = new AbortController();
    const active = () => this.engine === old && !this.moving && !controller.signal.aborted;
    this.restarting = (async () => {
      while (active()) {
        this.failures = this.failures.filter(time => Date.now() - time < 60_000);
        if (this.failures.length >= 3) {
          this.options.metric?.("worker-unavailable", 0, 0, 0);
          break;
        }
        const started = Date.now();
        this.failures.push(started);
        if (this.failures.length > 1) await new Promise(resolve => setTimeout(resolve, 500 * 2 ** (this.failures.length - 2)));
        if (!active()) break;
        let candidate: EngineClient | undefined;
        try {
          candidate = await this.open(this.root(), controller.signal);
          if (!active() || candidate.unavailable) break;
          const binding = this.binding;
          if (binding) {
            const current = () => active() && this.binding === binding && binding.current();
            if (!current()) break;
            const account = await candidate.verifiedAccount(binding.bucket, current, true, binding.namespace);
            if (!account.current() || account.namespace !== binding.namespace) break;
          }
          if (!active() || candidate.unavailable) break;
          this.engine = candidate;
          candidate.background();
          this.options.metric?.("worker-recovered", Date.now() - started, this.failures.length, 0);
          this.options.changed("scope");
          return;
        } catch { this.options.metric?.("worker-retry", Date.now() - started, this.failures.length, 0); }
        finally { if (candidate && candidate !== this.engine) await candidate.close().catch(() => undefined); }
      }
    })().finally(() => { this.restarting = undefined; this.recoveryAbort = undefined; });
  }

  constructor(private readonly options: Options) {}

  counters() { return this.engine?.counters() ?? [0, 0]; }

  root() { return this.options.config().location ?? this.options.defaultRoot; }

  private open(root: string, recovery?: AbortSignal) {
    return EngineClient.open({
      metric: (phase, ms, items, changed) => {
        this.options.metric?.(phase, ms, items, changed);
        if (phase === "worker-exit") this.recover();
      },
      root, device: this.options.device, vault: this.options.vault, original: this.options.original,
      upstream: (path, init) => recovery && this.recoveryAbort?.signal === recovery
        ? this.options.upstream(path, { ...init, signal: AbortSignal.any([recovery, AbortSignal.timeout(8000), ...(init?.signal ? [init.signal] : [])]) })
        : this.options.upstream(path, init),
      settings: () => {
        const value = this.options.config();
        return { autoSave: value.autoSave, capBytes: value.capGiB * 1024 ** 3, connections: value.connections, privateCopies: value.privateCopies };
      },
    }, this.options.changed);
  }

  async start(signedIn: boolean) {
    const engine = await this.open(this.root());
    this.engine = engine;
    if (signedIn) await engine.run("refreshKeys");
    engine.background();
  }

  async close() {
    const engine = this.engine;
    this.engine = null;
    this.recoveryAbort?.abort();
    await this.restarting;
    await engine?.close();
  }

  // ---------- 网关 ----------

  handle(request: Request, url: URL, forward: () => Promise<Response>) {
    return this.engine ? this.engine.handle(request, url, forward) : Promise.resolve(null);
  }
  async logout() {
    this.binding = undefined;
    this.recoveryAbort?.abort();
    await this.restarting;
    await this.engine?.logout();
    this.options.changed();
  }
  syncRules() { return this.require().run("syncRules"); }
  async refreshKeys() { await this.engine?.run("refreshKeys"); }
  revokeActions() {
    this.binding = undefined;
    this.recoveryAbort?.abort();
    this.engine?.revokeActions();
  }
  normalProgress() { return this.require().run("normalProgress"); }
  async verifiedAccount(bucket: number, current: () => boolean, bind = false) {
    if (bind && this.engine?.unavailable) {
      await this.restarting;
      this.recover();
      await this.restarting;
    }
    const result = await this.require().verifiedAccount(bucket, current, bind);
    if (bind && result.current()) this.binding = { bucket, current, namespace: result.namespace };
    return result;
  }

  async assistantCache(action: string, items: { path: string; etag: string; size: number }[], current: () => boolean) {
    const engine = this.require();
    if (!current()) throw new Error("账号已切换");
    if (action === "keep") return engine.mutate("keep", [items], current);
    if (action === "remove") return engine.mutate("removeLocal", [items], current);
    if (action !== "states") throw new Error("不支持的操作");
    const states = await engine.run("states", items);
    if (!current()) throw new Error("账号已切换");
    const device = await engine.run("normalUsage");
    if (!current()) throw new Error("账号已切换");
    return { states, device };
  }

  /** 私密空间锁定、锁屏、睡眠：丢弃私密层密钥。 */
  async lockPrivate() { await this.engine?.lockPrivate(); }

  // ---------- 桌面界面（IPC） ----------

  async states(value: unknown) {
    const items = list(value).map(item => ({ path: filePath(item?.path, true), etag: typeof item?.etag === "string" ? item.etag : null }));
    return this.engine ? this.engine.run("states", items) : Object.fromEntries(items.map(item => [item.path, { state: "cloud" as const }]));
  }

  async keep(value: unknown) {
    const engine = this.require();
    const items = list(value);
    const folders = items.map(item => filePath(item?.path, true)).filter(target => target.endsWith("/"));
    const files = items.filter(item => !String(item?.path).endsWith("/")).map(item => {
      if (typeof item?.etag !== "string" || !item.etag) throw new Error("文件信息不完整");
      const size = Number(item?.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("文件信息不完整");
      return { path: filePath(item.path, false), etag: item.etag, size };
    });
    if (files.length) await engine.mutate("keep", [files]);
    for (const folder of folders) await engine.run("keepFolder", folder);
  }

  async release(value: unknown) { await this.require().run("release", list(value).map(item => filePath(typeof item === "string" ? item : item?.path, true))); }

  async remove(value: unknown) {
    await this.require().mutate("removeLocal", [list(value).map(item => ({ path: filePath(item?.path, true), etag: typeof item?.etag === "string" ? item.etag : null }))]);
  }

  get privateAvailable() { return this.engine?.privateAvailable ?? false; }
  diskUsage() { return this.require().run("diskUsage"); }
  reclaim(kind: "auto" | "covers", before: number, includePrivate: boolean, current: () => boolean) {
    return this.require().mutate("reclaim", [kind, before, includePrivate], current);
  }

  async clear(value: unknown) {
    if (value !== "auto" && value !== "all") throw new Error("清理方式不正确");
    await this.require().run("clear", value);
  }

  async entries() { return this.engine ? this.engine.run("entries") : []; }

  page(value: unknown) {
    const q = value as StorageQuery;
    if (!q || !Number.isSafeInteger(q.page) || q.page < 1 || ![50, 100, 200].includes(q.size)
        || !["all", "available", "saving", "pinned"].includes(q.filter)
        || typeof q.type !== "string" || typeof q.query !== "string" || q.query.length > 4096
        || typeof q.includePrivate !== "boolean" || (q.sort !== null &&
          (!q.sort || !["name", "status", "size", "time"].includes(q.sort.key) || typeof q.sort.desc !== "boolean")))
      throw new Error("本机列表参数不正确");
    return this.require().run("page", q);
  }

  /** 刚上传的文件保存为本机副本。 */
  importFile(remotePath: string, etag: string, size: number, contentType: string, localFile: string) {
    return this.engine ? this.engine.run("importFile", remotePath, etag, size, contentType, localFile) : Promise.resolve(false);
  }

  indexIdentity() { return this.require().run("indexIdentity"); }
  indexInput(namespace: string, file: { key: string; size: number; etag: string; kind?: string; grid?: string | null }, probe = false, original = false) {
    return this.require().run("indexInput", namespace, file, probe, original);
  }
  indexProbe(namespace: string, files: { key: string; size: number; etag: string; kind?: string; grid?: string | null; original?: boolean }[]) {
    return this.require().run("indexProbe", namespace, files) as Promise<boolean[]>;
  }
  /** 下载到文件夹、用本机应用打开：本机有完整副本时直接写出。 */
  localCopy(etag: string) { return this.engine ? this.engine.localCopy(etag) : Promise.resolve(null); }

  /** 目录记录：打开文件夹时先显示（value = { prefix, private }）。 */
  async listing(value: unknown) {
    const raw = (value && typeof value === "object" ? value : {}) as { prefix?: unknown; private?: unknown };
    const prefix = typeof raw.prefix === "string" && raw.prefix.length <= 4096 && !raw.prefix.startsWith("/") ? raw.prefix : null;
    if (prefix === null || (prefix && !prefix.endsWith("/"))) throw new Error("路径不正确");
    return this.engine ? this.engine.run("listing", prefix, raw.private === true) : null;
  }

  /** 快速查看时预读相邻文件的开头。 */
  async prefetch(value: unknown) {
    const items = list(value).slice(0, 8).flatMap(item => {
      const size = Number(item?.size);
      return typeof item?.etag === "string" && item.etag && Number.isSafeInteger(size) && size > 0 ? [{ path: filePath(item.path, false), etag: item.etag, size }] : [];
    });
    void this.engine?.run("prefetch", items).catch(() => undefined);
  }

  async usage(summary = false): Promise<StoreUsage> {
    const usage = this.engine ? await this.engine.run("usage", summary) : null;
    return { ...(usage ?? { signedOut: true as const }), settings: this.options.config(), location: this.root(), moving: this.moving };
  }

  /** 修改「预览时自动保存」「最多占用」「下载连接数」；存储位置用 move。 */
  async updateSettings(value: unknown) {
    const patch = (value && typeof value === "object" ? value : {}) as Partial<StoreConfig>;
    const current = this.options.config();
    const next: StoreConfig = { ...current };
    if (typeof patch.autoSave === "boolean") next.autoSave = patch.autoSave;
    if (typeof patch.privateCopies === "boolean") next.privateCopies = patch.privateCopies;
    if (patch.capGiB !== undefined) {
      const cap = Math.round(Number(patch.capGiB));
      if (!Number.isFinite(cap) || cap < 1 || cap > 100_000) throw new Error("最多占用需要在 1 GB 到 100000 GB 之间");
      next.capGiB = cap;
    }
    if (patch.connections !== undefined) {
      const connections = Math.round(Number(patch.connections));
      if (!Number.isFinite(connections) || connections < 1 || connections > 16) throw new Error("下载连接数需要在 1 到 16 之间");
      next.connections = connections;
    }
    this.options.save(next);
    this.engine?.configure();
    // 调小上限后按新上限淘汰「本机可用」的文件；关闭私密副本时删除已有的私密副本。
    if (next.capGiB < current.capGiB) void this.engine?.run("scheduleEvict").catch(() => undefined);
    if (current.privateCopies && !next.privateCopies) await this.engine?.lockPrivate(true);
    this.options.changed();
    return this.usage();
  }

  /**
   * 更换存储位置：target 是用户选的文件夹（数据放在其中的「Tessera Storage」里），null 表示回到默认位置。
   * 先完整复制再删除旧数据；复制失败时在原位置重新打开，旧数据不受影响。
   */
  async move(target: string | null) {
    if (this.moving) throw new Error("正在更换存储位置");
    const from = this.root();
    const to = target === null ? this.options.defaultRoot : path.join(target, FOLDER);
    if (path.resolve(to) === path.resolve(from)) return this.usage();
    if ((target !== null && !path.isAbsolute(target)) || isInside(to, from)) throw new Error("不能把存储位置放在当前存储位置里面");
    if (fs.existsSync(to) && (await fs.promises.readdir(to)).length) throw new Error(`「${to}」已有内容，请选择其他文件夹`);
    this.moving = true;
    this.options.changed();
    let candidate: EngineClient | undefined;
    try {
      await this.close();
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      if (fs.existsSync(from)) await fs.promises.cp(from, to, { recursive: true, errorOnExist: true, force: false });
      else await fs.promises.mkdir(to, { recursive: true });
      // 在新线程真正打开副本索引且设置成功落盘之前，旧目录始终是可回退的权威副本。
      candidate = await this.open(to);
      await candidate.run("usage", true);
      this.options.save({ ...this.options.config(), location: target === null ? null : to });
      this.engine = candidate;
      candidate.background();
    } catch (error) {
      await candidate?.close().catch(() => undefined);
      // 无法确定目标是否被其他应用写入，失败时不递归删除目标。
      this.moving = false;
      await this.start(false);
      throw new Error(`无法把本机存储搬到新位置：${error instanceof Error ? error.message : String(error)}`);
    }
    await fs.promises.rm(from, { recursive: true, force: true }).catch(() => undefined);
    this.moving = false;
    this.options.changed();
    return this.usage();
  }

  private require() {
    if (!this.engine) throw new Error(this.moving ? "正在更换存储位置，请稍候" : "本机存储暂时不可用");
    return this.engine;
  }
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("参数不正确");
  if (value.length > MAX_ITEMS) throw new Error("一次最多处理 5000 项");
  return value.map(item => (typeof item === "string" ? { path: item } : item) as Record<string, unknown>);
}

function filePath(value: unknown, allowFolder: boolean): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.startsWith("/") || value.includes("\0")) throw new Error("路径不正确");
  if (!allowFolder && value.endsWith("/")) throw new Error("路径不正确");
  return value;
}

const isInside = (child: string, parent: string) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};
