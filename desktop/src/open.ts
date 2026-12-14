// 用本机应用打开与回传（docs/desktop-client-design.md §4.4）。
// 1. 把文件下载（本机有完整副本时直接解密写出）到应用临时目录 <数据目录>/open/<随机编号>/<原文件名>，用系统默认程序打开。
// 2. 记录打开时的 ETag 并监视文件；保存后 2 秒内不再变化时询问：上传为新版本／另存为副本／暂不上传。
// 3. 上传为新版本带 If-Match：云端已被别人改过（409）时，再询问「覆盖」还是「另存为副本」（文件名 (本机修改).ext）。
// 4. 临时文件在上传完成后保留到退出（可能继续编辑）；放弃修改或退出应用时删除，有未上传的修改时退出前提醒。
// 询问与确认由主进程弹出原生对话框：路径与操作不经过页面，页面只能发起「打开」与查看列表。
// 对话框、通知与系统打开由外壳注入（OpenUi），本模块不依赖 Electron，便于在 Node 中测试（desktop/test/open.test.mjs）。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { Upstream } from "./engine/keys.js";
import { checkFile, directoryUnder, openExisting } from "./local-paths.js";
import { safeName, type DownloadJob, type DownloadQueue } from "./transfer/downloads.js";

export type OpenRecord = {
  id: string; path: string; name: string; etag: string; contentType: string; job: string | null; file: string | null;
  status: "opening" | "open" | "modified" | "uploading"; mtimeMs: number; size: number; error: string | null; openedAt: number;
};
/** 原生界面：ask 返回所选按钮的序号；foreground 表示应用窗口在前台（不在前台时先发通知）。 */
export type OpenUi = {
  ask(options: { type: "question" | "warning" | "error"; message: string; detail?: string; buttons?: string[]; defaultId?: number; cancelId?: number }): Promise<number>;
  notify(title: string, body: string, onClick?: () => void): void;
  foreground(): boolean;
  showWindow(): void;
  openPath(file: string): Promise<string>;
  reveal(file: string): void;
};
type Options = { root: string; state: string; upstream: Upstream; downloads: () => DownloadQueue | null; ui: OpenUi; changed: () => void };

const SETTLE_MS = 2000;

export class OpenManager {
  private closed = false;
  private records: OpenRecord[] = [];
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly asking = new Set<string>();

  constructor(private readonly options: Options) {
    fs.mkdirSync(options.root, { recursive: true });
    options.root = fs.realpathSync.native(options.root);
    if (fs.lstatSync(options.state, { throwIfNoEntry: false })) checkFile(options.state);
    try {
      this.records = (JSON.parse(fs.readFileSync(options.state, "utf8")) as OpenRecord[]).filter(record =>
        record && typeof record.id === "string" && /^[A-Za-z0-9_-]{12}$/.test(record.id) &&
        (!record.file || (typeof record.file === "string" && path.dirname(record.file) === path.join(options.root, record.id))));
    } catch { this.records = []; }
    // 上次退出时：没有修改的临时文件删除，有未上传修改的保留（在传输页里继续处理）。
    for (const record of [...this.records]) {
      if (record.file && fs.existsSync(record.file)) {
        try { this.checkTemporary(record, record.file); } catch { this.records = this.records.filter(item => item !== record); continue; }
      }
      const changed = record.file && fs.existsSync(record.file) && this.isModified(record);
      if (record.status === "modified" || changed) { record.status = "modified"; this.watch(record); }
      else this.forget(record);
    }
    this.save();
  }

  list() { return this.records.map(record => ({ ...record })); }
  pendingChanges() { return this.records.filter(record => record.status === "modified").length; }

  /** 打开文件：同一版本已经打开过时直接再次打开，否则先下载到临时目录。 */
  async open(item: { path: string; etag: string; size: number; contentType?: string }) {
    const existing = this.records.find(record => record.path === item.path && record.file && fs.existsSync(record.file) && (record.etag === item.etag || record.status === "modified"));
    if (existing?.file) { this.checkTemporary(existing, existing.file); await this.launch(existing.file); return existing.id; }
    const downloads = this.options.downloads();
    if (!downloads) throw new Error("暂时无法打开");
    const id = randomBytes(9).toString("base64url");
    const dir = path.join(this.options.root, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    const [job] = downloads.add([{ path: item.path, etag: item.etag, size: item.size }], dir, "open");
    this.records.push({ id, path: item.path, name: safeName(path.basename(item.path)), etag: item.etag, contentType: item.contentType || "application/octet-stream",
      job, file: null, status: "opening", mtimeMs: 0, size: item.size, error: null, openedAt: Date.now() });
    this.save();
    return id;
  }

  /** 下载队列完成了「打开」用的任务。 */
  downloaded(job: DownloadJob) {
    const record = this.records.find(item => item.job === job.id);
    if (this.closed || !record || !job.target) return;
    this.checkTemporary(record, job.target);
    const stat = fs.statSync(job.target);
    Object.assign(record, { file: job.target, status: "open", mtimeMs: stat.mtimeMs, size: stat.size, job: null, error: null });
    this.options.downloads()?.remove(job.id);
    this.save();
    this.watch(record);
    void this.launch(job.target).catch(error => { record.error = error instanceof Error ? error.message : String(error); this.save(); });
  }

  /** 传输页的「上传修改」：重新询问。 */
  async upload(id: string) {
    const record = this.records.find(item => item.id === id);
    if (record?.file) await this.ask(record, true);
  }

  /** 放弃修改：删除临时文件。 */
  async discard(id: string) {
    const record = this.records.find(item => item.id === id);
    if (!record) return;
    if (record.status === "modified") {
      const response = await this.options.ui.ask({ type: "warning", message: `放弃对「${record.name}」的本机修改？`, detail: "临时文件会被删除，云端的文件不受影响。", buttons: ["放弃修改", "取消"], defaultId: 1, cancelId: 1 });
      if (response !== 0) return;
    }
    this.forget(record);
    this.save();
  }

  reveal(id: string) {
    const record = this.records.find(item => item.id === id);
    if (record?.file) this.options.ui.reveal(record.file);
  }

  /** 退出应用：没有修改的临时文件删除。返回是否可以退出（有未上传修改时先询问）。 */
  async beforeQuit(): Promise<boolean> {
    const pending = this.pendingChanges();
    if (pending) {
      const response = await this.options.ui.ask({ type: "warning", message: `有 ${pending} 个文件的本机修改还没有上传`, detail: "修改会保留，下次打开 Tessera 时可以在「传输」中上传或放弃。",
        buttons: ["仍然退出", "取消"], defaultId: 1, cancelId: 1 });
      if (response !== 0) return false;
    }
    for (const record of [...this.records]) if (record.status !== "modified") this.forget(record);
    for (const watcher of this.watchers.values()) watcher.close();
    this.save();
    return true;
  }

  /** 停止监视（应用退出、测试结束）。不删除任何文件。 */
  close() {
    this.closed = true;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  // ---------- 监视与询问 ----------

  private checkTemporary(record: OpenRecord, file: string) {
    const dir = path.join(this.options.root, record.id);
    if (this.closed || path.dirname(file) !== dir) throw new Error("无法确认临时文件的位置");
    directoryUnder(this.options.root, dir);
    return checkFile(file);
  }

  private async launch(file: string) {
    const error = await this.options.ui.openPath(file);
    if (error) throw new Error(`没有可以打开这个文件的应用：${error}`);
  }

  private watch(record: OpenRecord) {
    if (!record.file || this.watchers.has(record.id)) return;
    try {
      // 监视所在目录：很多编辑器保存时先写临时文件再改名，监视文件本身会丢失之后的变化。
      const watcher = fs.watch(path.dirname(record.file), () => this.settle(record));
      watcher.on("error", () => undefined);
      this.watchers.set(record.id, watcher);
    } catch { /* 无法监视时，传输页里仍可手动上传 */ }
  }

  private settle(record: OpenRecord) {
    clearTimeout(this.timers.get(record.id));
    this.timers.set(record.id, setTimeout(() => {
      this.timers.delete(record.id);
      if (record.status === "uploading" || !record.file || !fs.existsSync(record.file) || !this.isModified(record)) return;
      record.status = "modified";
      this.save();
      void this.ask(record, false);
    }, SETTLE_MS));
  }

  private isModified(record: OpenRecord) {
    try { const stat = fs.statSync(record.file!); return stat.mtimeMs !== record.mtimeMs || stat.size !== record.size; } catch { return false; }
  }

  /** 询问是否回传。窗口隐藏时先发系统通知，点击后再弹出询问，不打断用户。 */
  private async ask(record: OpenRecord, direct: boolean) {
    if (this.closed || this.asking.has(record.id)) return;
    if (!direct && !this.options.ui.foreground()) {
      this.options.ui.notify("文件已在本机修改", `「${record.name}」已保存，点击选择是否上传到 Tessera。`, () => { this.options.ui.showWindow(); void this.ask(record, true); });
      return;
    }
    this.asking.add(record.id);
    try {
      const response = await this.options.ui.ask({ type: "question", message: `「${record.name}」已在本机修改`, detail: `是否把修改上传到 Tessera？\n云端位置：/${record.path}`,
        buttons: ["上传为新版本", "另存为副本", "暂不上传"], defaultId: 0, cancelId: 2 });
      if (response === 0) await this.send(record, "replace");
      else if (response === 1) await this.send(record, "copy");
    } finally {
      this.asking.delete(record.id);
    }
  }

  private async send(record: OpenRecord, mode: "replace" | "overwrite" | "copy") {
    if (this.closed) return;
    const file = record.file!;
    record.status = "uploading"; record.error = null; this.save();
    try {
      const identity = this.checkTemporary(record, file);
      const stat = fs.statSync(file);
      const target = mode === "copy" ? await this.copyName(record.path) : record.path;
      const csrf = await this.csrf();
      this.checkTemporary(record, file);
      const handle = await openExisting(file, fs.constants.O_RDONLY, identity);
      const response = await this.options.upstream(`/api/user/v1/files?path=${encodeURIComponent(target)}`, {
        method: "PUT", body: Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>,
        headers: { "content-type": record.contentType, "x-csrf-token": csrf, ...(mode === "replace" ? { "if-match": `"${record.etag}"` } : {}) },
      }).finally(() => handle.close());
      if (this.closed) return;
      if (response.status === 409 && mode === "replace") {
        await response.body?.cancel();
        record.status = "modified"; this.save();
        const choice = await this.options.ui.ask({ type: "warning", message: `「${record.name}」已在别处修改`, detail: "云端的文件在你打开之后被改过。要覆盖云端的版本，还是把你的修改另存为副本？",
          buttons: ["另存为副本", "覆盖", "取消"], defaultId: 0, cancelId: 2 });
        if (choice === 0) await this.send(record, "copy");
        else if (choice === 1) await this.send(record, "overwrite");
        return;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        let detail = `HTTP ${response.status}`;
        try { detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? detail; } catch { /* 使用状态码 */ }
        throw new Error(detail);
      }
      const result = await response.json() as { etag?: string; key?: string };
      // 上传后继续监视：之后再次保存时以新版本为基准。
      Object.assign(record, { status: "open", etag: result.etag ?? record.etag, path: result.key ?? target, mtimeMs: stat.mtimeMs, size: stat.size, error: null });
      this.save();
      this.options.ui.notify("已上传修改", mode === "copy" ? `已另存为「${path.basename(target)}」` : `「${record.name}」已更新为新版本`);
    } catch (error) {
      if (this.closed) return;
      record.status = "modified";
      record.error = error instanceof Error ? error.message : String(error);
      this.save();
      await this.options.ui.ask({ type: "error", message: `无法上传「${record.name}」`, detail: `${record.error}\n修改已保留，可以稍后在「传输」中重新上传。` });
    }
  }

  private async csrf() {
    const response = await this.options.upstream("/api/auth/v1/me");
    if (!response.ok) { await response.body?.cancel(); throw new Error("登录已过期，请重新登录后再上传"); }
    const value = await response.json() as { csrf_token?: string };
    if (!value.csrf_token) throw new Error("登录已过期，请重新登录后再上传");
    return value.csrf_token;
  }

  /** 「文件名 (本机修改).ext」，同目录已有时加序号。 */
  private async copyName(filePath: string) {
    const slash = filePath.lastIndexOf("/");
    const parent = filePath.slice(0, slash + 1), name = filePath.slice(slash + 1);
    const ext = path.extname(name), stem = ext ? name.slice(0, -ext.length) : name;
    const taken = new Set<string>();
    let cursor: string | null = null;
    do {
      const response = await this.options.upstream(`/api/user/v1/list?prefix=${encodeURIComponent(parent)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (!response.ok) { await response.body?.cancel(); break; }
      const page = await response.json() as { objects: { key: string }[]; next_cursor: string | null };
      for (const item of page.objects) taken.add(item.key);
      cursor = page.next_cursor;
    } while (cursor);
    for (let n = 1; ; n++) {
      const candidate = `${parent}${stem} (本机修改${n > 1 ? ` ${n}` : ""})${ext}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  private forget(record: OpenRecord) {
    this.watchers.get(record.id)?.close();
    this.watchers.delete(record.id);
    clearTimeout(this.timers.get(record.id));
    if (record.job) this.options.downloads()?.remove(record.job);
    const dir = path.join(this.options.root, record.id);
    try {
      if (record.file && fs.existsSync(record.file)) {
        this.checkTemporary(record, record.file);
        fs.unlinkSync(record.file);
      }
      fs.rmdirSync(dir);
    } catch { /* 不递归清理其它应用放进目录的文件。 */ }
    this.records = this.records.filter(item => item !== record);
  }

  private save() {
    if (this.closed) return;
    try {
      if (fs.lstatSync(this.options.state, { throwIfNoEntry: false })) checkFile(this.options.state);
      fs.mkdirSync(path.dirname(this.options.state), { recursive: true });
      fs.writeFileSync(this.options.state, JSON.stringify(this.records));
    } catch { /* 下次启动时按临时目录清理 */ }
    this.options.changed();
  }
}
