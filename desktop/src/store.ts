// 本机存储（docs/desktop-client-design.md §7.3.5、§6「本机存储」）：包装本机文件引擎，供网关与桌面界面（IPC）使用。
// 页面传来的参数都在这里校验；更换存储位置时关闭引擎、搬移数据、在新位置重新打开，搬移期间读取直接回源。
import fs from "node:fs";
import path from "node:path";
import type { StoreConfig } from "./config.js";
import { FileEngine, type EngineUsage } from "./engine/engine.js";
import type { Upstream, Vault } from "./engine/keys.js";

type Options = {
  defaultRoot: string; device: string; vault: Vault; upstream: Upstream;
  config: () => StoreConfig; save: (next: StoreConfig) => void; changed: () => void;
};
export type StoreUsage = (EngineUsage | { signedOut: true }) & { settings: StoreConfig; location: string; moving: boolean };

/** 选择的文件夹里实际存放数据的子目录，避免把数据直接散落在用户选的目录里。 */
const FOLDER = "Tessera Storage";
const MAX_ITEMS = 5000;

export class LocalStore {
  private engine: FileEngine | null = null;
  private moving = false;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: Options) {}

  root() { return this.options.config().location ?? this.options.defaultRoot; }

  async start(signedIn: boolean) {
    const engine = await FileEngine.open({
      root: this.root(), device: this.options.device, vault: this.options.vault, upstream: this.options.upstream,
      settings: () => { const value = this.options.config(); return { autoSave: value.autoSave, capBytes: value.capGiB * 1024 ** 3, connections: value.connections, privateCopies: value.privateCopies }; },
    });
    this.unsubscribe = engine.on(this.options.changed);
    this.engine = engine;
    if (signedIn) void engine.refreshKeys();
    engine.startBackground();
  }

  async close() {
    this.unsubscribe?.(); this.unsubscribe = null;
    const engine = this.engine;
    this.engine = null;
    await engine?.close();
  }

  // ---------- 网关 ----------

  handle(request: Request, url: URL, forward: () => Promise<Response>) {
    return this.engine ? this.engine.handle(request, url, forward) : Promise.resolve(null);
  }
  async logout() { await this.engine?.logout(); this.options.changed(); }
  async refreshKeys() { await this.engine?.refreshKeys(); }
  normalProgress() { return this.require().normalProgress(); }
  verifiedAccount(bucket: number, current: () => boolean, bind = false) { return this.require().verifiedAccount(bucket, current, bind); }

  async assistantCache(action: string, items: { path: string; etag: string; size: number }[], current: () => boolean) {
    const engine = this.require();
    if (!current()) throw new Error("账号已切换");
    if (action === "keep") return engine.keep(items, current);
    if (action === "remove") return engine.removeLocal(items, current);
    if (action !== "states") throw new Error("不支持的操作");
    const states = await engine.states(items);
    if (!current()) throw new Error("账号已切换");
    return { states, device: engine.normalUsage() };
  }

  /** 私密空间锁定、锁屏、睡眠：丢弃私密层密钥。 */
  async lockPrivate() { await this.engine?.lockPrivate(); }

  // ---------- 桌面界面（IPC） ----------

  async states(value: unknown) {
    const items = list(value).map(item => ({ path: filePath(item?.path, true), etag: typeof item?.etag === "string" ? item.etag : null }));
    return this.engine ? this.engine.states(items) : Object.fromEntries(items.map(item => [item.path, { state: "cloud" as const }]));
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
    if (files.length) await engine.keep(files);
    for (const folder of folders) await engine.keepFolder(folder);
  }

  async release(value: unknown) { await this.require().release(list(value).map(item => filePath(typeof item === "string" ? item : item?.path, true))); }

  async remove(value: unknown) {
    await this.require().removeLocal(list(value).map(item => ({ path: filePath(item?.path, true), etag: typeof item?.etag === "string" ? item.etag : null })));
  }

  get privateAvailable() { return this.engine?.privateAvailable ?? false; }
  diskUsage() { return this.require().diskUsage(); }
  reclaim(kind: "auto" | "covers", before: number, includePrivate: boolean, current: () => boolean) {
    return this.require().reclaim(kind, before, includePrivate, current);
  }

  async clear(value: unknown) {
    if (value !== "auto" && value !== "all") throw new Error("清理方式不正确");
    await this.require().clear(value);
  }

  async entries() { return this.engine ? this.engine.entries() : []; }

  /** 刚上传的文件保存为本机副本。 */
  importFile(remotePath: string, etag: string, size: number, contentType: string, localFile: string) {
    return this.engine ? this.engine.importFile(remotePath, etag, size, contentType, localFile) : Promise.resolve(false);
  }

  /** 下载到文件夹、用本机应用打开：本机有完整副本时直接写出。 */
  localCopy(etag: string) { return this.engine ? this.engine.localCopy(etag) : Promise.resolve(null); }

  /** 目录记录：打开文件夹时先显示（value = { prefix, private }）。 */
  async listing(value: unknown) {
    const raw = (value && typeof value === "object" ? value : {}) as { prefix?: unknown; private?: unknown };
    const prefix = typeof raw.prefix === "string" && raw.prefix.length <= 4096 && !raw.prefix.startsWith("/") ? raw.prefix : null;
    if (prefix === null || (prefix && !prefix.endsWith("/"))) throw new Error("路径不正确");
    return this.engine ? this.engine.listing(prefix, raw.private === true) : null;
  }

  /** 快速查看时预读相邻文件的开头。 */
  async prefetch(value: unknown) {
    const items = list(value).slice(0, 8).flatMap(item => {
      const size = Number(item?.size);
      return typeof item?.etag === "string" && item.etag && Number.isSafeInteger(size) && size > 0 ? [{ path: filePath(item.path, false), etag: item.etag, size }] : [];
    });
    void this.engine?.prefetch(items);
  }

  async usage(): Promise<StoreUsage> {
    const usage = this.engine ? await this.engine.usage() : null;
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
    // 调小上限后按新上限淘汰「本机可用」的文件；关闭私密副本时删除已有的私密副本。
    if (next.capGiB < current.capGiB) void this.engine?.scheduleEvict();
    if (current.privateCopies && !next.privateCopies) await this.engine?.wipePrivate();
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
    if (target !== null && (!path.isAbsolute(target) || isInside(to, from))) throw new Error("不能把存储位置放在当前存储位置里面");
    if (fs.existsSync(to) && (await fs.promises.readdir(to)).length) throw new Error(`「${to}」已有内容，请选择其他文件夹`);
    this.moving = true;
    this.options.changed();
    await this.close();
    try {
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      if (fs.existsSync(from)) await fs.promises.cp(from, to, { recursive: true, errorOnExist: true, force: false });
      else await fs.promises.mkdir(to, { recursive: true });
    } catch (error) {
      await fs.promises.rm(to, { recursive: true, force: true }).catch(() => undefined);
      this.moving = false;
      await this.start(true);
      throw new Error(`无法把本机存储搬到新位置：${error instanceof Error ? error.message : String(error)}`);
    }
    this.options.save({ ...this.options.config(), location: target === null ? null : to });
    await fs.promises.rm(from, { recursive: true, force: true }).catch(() => undefined);
    this.moving = false;
    await this.start(true);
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
