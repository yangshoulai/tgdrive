// 待同步队列（docs/desktop-client-design.md §4.9 [2]「断网使用」）：不依赖 Electron，测试见 desktop/test/pending.test.mjs。
//
// 离线时（或队列里还有没提交的操作时），网关把普通空间的改名／移动、移到回收站、新建文件夹写进这里，
// 立即返回预期的结果（带 x-tessera-pending: 1）；之后的文件夹列表叠加这些操作，界面按预期结果显示。
// 联网后按顺序提交：成功的移除；同名冲突、找不到等服务器拒绝的操作停在队首，等用户「重试」或「放弃」；
// 登录过期或又断网时停下，下次再试。私密空间、分享、公开、助手不排队（路由不同，这里不接）。
import fs from "node:fs";
import path from "node:path";
import { replaceSync } from "./replace.js";

export const PENDING_ROUTES = new Set(["/api/user/v1/move", "/api/user/v1/trash", "/api/user/v1/folders"]);

/** 列表里的文件对象（只用到 key，其余原样保留）。 */
type FileObject = { key: string; [field: string]: unknown };
type Listing = { objects?: FileObject[]; common_prefixes?: string[]; [field: string]: unknown };

type Change =
  | { kind: "move"; items: { from: string; to: string }[]; single: boolean }
  | { kind: "trash"; paths: string[] }
  | { kind: "folder"; path: string };
export type PendingOp = {
  id: string; route: string; body: string; change: Change; created_at: number;
  status: "queued" | "failed"; error: string | null;
  /** 排队时从目录记录里找到的被移动文件，叠加到目标文件夹的列表里用。 */
  snapshots: Record<string, FileObject>;
};
/** 给界面看的条目。 */
export type PendingView = { id: string; label: string; status: "queued" | "failed"; error: string | null; created_at: number };

type Upstream = (route: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Response>;
export type PendingOptions = {
  file: string;
  upstream: Upstream;
  /** 从本机的目录记录里找一个文件对象（找不到为 null）。 */
  lookup?: (path: string) => Promise<FileObject | null>;
  changed?: () => void;
  /** 一批操作提交完（含部分成功）：界面据此刷新列表。 */
  applied?: () => void;
  now?: () => number;
};

const parentOf = (key: string) => {
  const trimmed = key.endsWith("/") ? key.slice(0, -1) : key;
  const index = trimmed.lastIndexOf("/");
  return index < 0 ? "" : trimmed.slice(0, index + 1);
};
const nameOf = (key: string) => key.slice(parentOf(key).length).replace(/\/$/, "");
const errorText = async (response: Response, fallback: string) => {
  try { return ((await response.json()) as { error?: { message?: string } }).error?.message || fallback; } catch { return fallback; }
};

class Stop extends Error {}

export class PendingQueue {
  private ops: PendingOp[] = [];
  private flushing: Promise<void> | null = null;
  private seq = 0;
  private readonly now: () => number;

  constructor(private readonly options: PendingOptions) {
    this.now = options.now ?? Date.now;
    try {
      const saved = JSON.parse(fs.readFileSync(options.file, "utf8")) as PendingOp[];
      if (Array.isArray(saved)) this.ops = saved.filter(op => op && PENDING_ROUTES.has(op.route) && op.change);
    } catch { /* 没有或损坏：空队列 */ }
  }

  get size() { return this.ops.length; }

  list(): PendingView[] {
    return this.ops.map(op => ({ id: op.id, label: describe(op.change), status: op.status, error: op.error, created_at: op.created_at }));
  }

  /** 网关调用：能排队的写请求解析后入队，返回给页面的预期结果；不认识的请求体返回 null（照常转发）。 */
  async capture(route: string, body: string, stillCurrent?: () => boolean): Promise<Response | null> {
    const change = parse(route, body);
    if (!change) return null;
    const snapshots: Record<string, FileObject> = {};
    if (change.kind === "move" && this.options.lookup)
      for (const item of change.items) if (!item.from.endsWith("/")) {
        const found = await this.options.lookup(item.from).catch(() => null);
        if (found) snapshots[item.from] = found;
      }
    // 查本机目录可等待异步 I/O，此时旧服务器的请求可能已失效。
    if (stillCurrent && !stillCurrent()) return null;
    const op: PendingOp = { id: `${this.now().toString(36)}-${(++this.seq).toString(36)}`, route, body, change, created_at: this.now(), status: "queued", error: null, snapshots };
    this.ops.push(op);
    this.save();
    this.options.changed?.();
    return new Response(JSON.stringify(expected(change, this.now())), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", "x-tessera-pending": "1" } });
  }

  /** 同一条目录流使用固定的待同步操作。新增项目只在最后一批补入，删除与改名按原项目所在批次生效。 */
  directoryOverlay(prefix: string) {
    const ops = this.ops.slice();
    return (listing: Listing) => this.overlay(prefix, listing, ops);
  }

  overlay(prefix: string, listing: Listing, ops = this.ops): Listing {
    if (!ops.length) return listing;
    const includeNew = listing.done !== false;
    let objects = [...(listing.objects ?? [])];
    let prefixes = [...(listing.common_prefixes ?? [])];
    const remove = (key: string) => {
      if (key.endsWith("/")) prefixes = prefixes.filter(item => item !== key);
      else objects = objects.filter(item => item.key !== key);
    };
    const add = (key: string, source: FileObject | undefined) => {
      if (parentOf(key) !== prefix) return;
      if (key.endsWith("/")) { if (!prefixes.includes(key)) prefixes.push(key); return; }
      if (source && !objects.some(item => item.key === key)) objects.push({ ...source, key });
    };
    for (const op of ops) {
      const change = op.change;
      if (change.kind === "trash") for (const key of change.paths) { if (parentOf(key) === prefix) remove(key); }
      else if (change.kind === "folder") {
        if (includeNew) add(change.path.endsWith("/") ? change.path : change.path + "/", undefined);
      }
      else for (const item of change.items) {
        // 先在本页找被移动的文件（同一文件夹里改名），再用排队时的快照。
        const here = objects.find(object => object.key === item.from);
        if (parentOf(item.from) === prefix) remove(item.from);
        if (here || includeNew) add(item.to, here ?? op.snapshots[item.from]);
      }
    }
    return { ...listing, objects, common_prefixes: prefixes };
  }

  /** 按顺序提交；同时只有一次。停在第一个被拒绝的操作上。 */
  flush(): Promise<void> {
    if (!this.flushing) this.flushing = this.run().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /** 重新提交停住的操作（及其后的全部）。 */
  retry(id: string) {
    const op = this.ops.find(item => item.id === id);
    if (!op) return Promise.resolve();
    op.status = "queued"; op.error = null;
    this.save(); this.options.changed?.();
    return this.flush();
  }

  /** 放弃一个操作：从队列删除，继续提交后面的。 */
  discard(id: string) {
    const before = this.ops.length;
    this.ops = this.ops.filter(item => item.id !== id);
    if (this.ops.length === before) return Promise.resolve();
    this.save(); this.options.changed?.(); this.options.applied?.();
    return this.flush();
  }

  /** 退出登录或重置时清空。更换服务器前由外壳检查是否还有待同步操作。 */
  clear() {
    if (!this.ops.length) return;
    this.ops = [];
    this.save(); this.options.changed?.();
  }

  private async run() {
    if (!this.ops.length || this.ops[0].status === "failed") return;
    let applied = 0;
    try {
      const me = await this.options.upstream("/api/auth/v1/me");
      if (!me.ok) { await me.body?.cancel(); return; }
      const csrf = ((await me.json()) as { csrf_token?: string }).csrf_token ?? "";
      while (this.ops.length && this.ops[0].status === "queued") {
        const op = this.ops[0];
        const response = await this.options.upstream(op.route, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: op.body });
        if (response.status === 401 || response.status === 502 || response.status === 503 || response.status === 504) { await response.body?.cancel(); throw new Stop(); }
        const problem = response.ok ? await rejected(op.change, response) : await errorText(response, `服务器拒绝了这个操作（HTTP ${response.status}）`);
        if (problem) {
          op.status = "failed"; op.error = problem;
          break;
        }
        this.ops.shift();
        applied++;
      }
    } catch {
      /* 又断网或登录过期：保留队列，下次再试 */
    } finally {
      this.save();
      this.options.changed?.();
      if (applied) this.options.applied?.();
    }
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.options.file), { recursive: true });
      const temp = this.options.file + ".tmp";
      fs.writeFileSync(temp, JSON.stringify(this.ops));
      replaceSync(temp, this.options.file);
    } catch { /* 下次再写 */ }
  }
}

function parse(route: string, body: string): Change | null {
  if (!PENDING_ROUTES.has(route)) return null;
  let value: Record<string, unknown>;
  try { value = JSON.parse(body) as Record<string, unknown>; } catch { return null; }
  const isPath = (item: unknown): item is string => typeof item === "string" && item.length > 0;
  if (route === "/api/user/v1/folders") return isPath(value.path) ? { kind: "folder", path: value.path } : null;
  if (route === "/api/user/v1/trash") return Array.isArray(value.paths) && value.paths.length && value.paths.every(isPath) ? { kind: "trash", paths: value.paths } : null;
  // 移动只排队默认的「跳过同名」：覆盖、保留两者要由服务器决定结果，离线时不替用户做。
  if ((value.conflict ?? "skip") !== "skip") return null;
  if (isPath(value.from) && isPath(value.to)) return { kind: "move", items: [{ from: value.from, to: value.to }], single: true };
  const items = value.items as { from?: unknown; to?: unknown }[] | undefined;
  if (Array.isArray(items) && items.length && items.every(item => isPath(item?.from) && isPath(item?.to)))
    return { kind: "move", items: items.map(item => ({ from: item.from as string, to: item.to as string })), single: false };
  return null;
}

/** 页面拿到的预期结果，形状与服务器的成功响应一致。 */
function expected(change: Change, now: number) {
  if (change.kind === "folder") return { key: change.path.endsWith("/") ? change.path : change.path + "/", size: 0, etag: "", content_type: null, modified_at: now / 1000 };
  // 回收站编号要服务器分配：离线时没有，「撤销」不可用。
  if (change.kind === "trash") return { items: [] };
  if (change.single) return { moved: 1, skipped: 0 };
  return { moved: change.items.length, skipped: 0, results: change.items.map(item => ({ from: item.from, moved: 1, skipped: 0, to: item.to })) };
}

/** 2xx 里也可能有没做成的：移动时同名被跳过、单项出错。返回给用户看的原因，做成了返回 null。 */
async function rejected(change: Change, response: Response): Promise<string | null> {
  if (change.kind !== "move") { await response.body?.cancel(); return null; }
  try {
    const result = (await response.json()) as { skipped?: number; results?: { error?: string }[] };
    const error = result.results?.find(item => item.error)?.error;
    if (error) return error;
    if (result.skipped) return "目标位置已有同名项目";
  } catch { /* 读不出结果按成功处理 */ }
  return null;
}

function describe(change: Change) {
  if (change.kind === "folder") return `新建文件夹「${nameOf(change.path.endsWith("/") ? change.path : change.path + "/")}」`;
  if (change.kind === "trash") return change.paths.length === 1 ? `把「${nameOf(change.paths[0])}」移到回收站` : `把 ${change.paths.length} 项移到回收站`;
  if (change.items.length === 1) {
    const { from, to } = change.items[0];
    return parentOf(from) === parentOf(to) ? `把「${nameOf(from)}」重命名为「${nameOf(to)}」` : `把「${nameOf(from)}」移到「${parentOf(to) ? nameOf(parentOf(to)) : "全部文件"}」`;
  }
  return `移动 ${change.items.length} 项到「${parentOf(change.items[0].to) ? nameOf(parentOf(change.items[0].to)) : "全部文件"}」`;
}
