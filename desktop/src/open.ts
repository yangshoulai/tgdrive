// 用本机应用打开与回传（docs/desktop-client-design.md §4.4）。
// 1. 把文件下载（本机有完整副本时直接解密写出）到 <数据目录>/open/<账号>/<随机编号>/<原文件名>，用系统默认程序打开。
// 2. 记录打开时的 ETag 并监视文件；保存后 2 秒内不再变化时询问：上传为新版本／另存为副本／暂不上传。
// 3. 上传为新版本带 If-Match：云端已被别人改过（409）时，再询问「覆盖」还是「另存为副本」（文件名 (本机修改).ext）。
// 4. 编辑期间保留工作文件，未上传的修改按账号加密保存。退出或切换账号时回读校验后清除明文。
// 询问与确认由主进程弹出原生对话框：路径与操作不经过页面，页面只能发起「打开」与查看列表。
// 对话框、通知与系统打开由外壳注入（OpenUi），本模块不依赖 Electron，便于在 Node 中测试（desktop/test/open.test.mjs）。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { Upstream } from "./engine/keys.js";
import { OpenStorage, type Protection, type WorkingCopy } from "./open-storage.js";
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
type Options = { protection: Protection; root: string; state: string; upstream: Upstream; downloads: () => DownloadQueue | null; ui: OpenUi; changed: () => void };

const SETTLE_MS = 2000;
const WATCH_READY_MS = 2000;

export class OpenManager {
  private closed = false;
  private readonly store?: OpenStorage;
  private get storage() {
    if (!this.store) throw new Error("无法读取本机编辑记录，请检查系统安全存储后重新启动");
    return this.store;
  }
  private readonly records: WorkingCopy[];
  private readonly writes = new Map<string, Promise<void>>();
  private readonly uploads = new Map<string, AbortController>();
  private cleaning: Promise<void> | null = null;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly asking = new Set<string>();

  constructor(private readonly options: Options) {
    try { this.store = new OpenStorage(options.root, options.state, options.protection); }
    catch {
      // 不覆盖损坏或不能解密的索引，其余传输功能仍可使用。
      this.records = [];
      return;
    }
    this.records = this.storage.records;
    for (const record of this.records) {
      if (record.file && fs.existsSync(record.file)) {
        try {
          if (this.storage.changed(record) || record.status === "uploading") record.status = "modified";
          this.watch(record);
        } catch { record.error = "无法确认工作文件，请检查临时文件目录"; }
      }
    }
  }

  // 不把草稿密钥、工作文件绝对路径或下载队列内部编号传给页面和助手。
  list() {
    return this.records.map(({ id, path, name, etag, status, error, openedAt, draft, file }) =>
      ({ id, path, name, etag, status, error, openedAt, encrypted: Boolean(draft && !file) }));
  }
  pendingChanges() { return this.records.filter(record => record.status === "modified" || record.status === "uploading").length; }

  private async write(record: WorkingCopy, action: () => Promise<void>) {
    const last = this.writes.get(record.id);
    const work = (last ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (!this.closed && this.records.includes(record)) await action();
    });
    this.writes.set(record.id, work);
    try { await work; }
    finally { if (this.writes.get(record.id) === work) this.writes.delete(record.id); }
  }

  private async materialize(record: WorkingCopy) {
    if (this.uploads.has(record.id)) throw new Error("正在上传修改，请稍后再打开");
    if (!record.file && record.draft) await this.write(record, () => this.storage.restore(record));
    if (this.closed || !this.records.includes(record) || !record.file) throw new Error("无法恢复本机修改");
    this.storage.inspect(record);
    this.watch(record);
    this.options.changed();
    return record.file;
  }

  /** 打开文件：同一版本已经打开过时直接再次打开，否则先下载到临时目录。 */
  async open(item: { path: string; etag: string; size: number; contentType?: string }) {
    if (this.closed) throw new Error("当前账号正在退出");
    const existing = this.records.find(record => record.path === item.path && (record.draft || record.file && fs.existsSync(record.file))
      && (record.etag === item.etag || record.status === "modified"));
    if (existing) {
      const file = await this.materialize(existing);
      if (!this.closed) await this.launch(file);
      return existing.id;
    }
    const downloads = this.options.downloads();
    if (!downloads) throw new Error("暂时无法打开");
    const id = randomBytes(9).toString("base64url");
    const dir = path.join(this.storage.root, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    const record: WorkingCopy = { id, path: item.path, name: safeName(path.basename(item.path)), etag: item.etag, contentType: item.contentType || "application/octet-stream",
      job: null, file: null, status: "opening", mtimeMs: 0, size: item.size, error: null, openedAt: Date.now() };
    this.records.push(record);
    try {
      // 先持久化归属和预期文件名。异常中断时即使尚未写回任务编号，也能找到 .part。
      this.save();
      [record.job] = downloads.add([{ path: item.path, etag: item.etag, size: item.size }], dir, "open");
      this.save();
    } catch {
      if (record.job) await downloads.cancel(record.job);
      this.storage.remove(record);
      throw new Error("无法安全保存临时文件记录，请检查系统安全存储和磁盘空间");
    }
    return id;
  }

  /** 下载队列完成了「打开」用的任务。 */
  downloaded(job: DownloadJob) {
    const record = this.records.find(item => item.job === job.id);
    if (this.closed || !record || !job.target) return;
    const { stamp, size, mtimeMs } = this.storage.inspect({ ...record, file: job.target });
    Object.assign(record, { file: job.target, status: "open", stamp, mtimeMs, size, etag: job.etag ?? record.etag, job: null, error: null });
    this.options.downloads()?.remove(job.id);
    try { this.save(); }
    catch {
      // 索引可能仍处于「准备中」，禁止把尚未登记的工作文件交给外部编辑器。
      record.file = null;
      record.status = "opening";
      record.error = "无法安全记录工作文件，请检查磁盘空间和系统安全存储";
      this.options.changed();
      return;
    }
    this.watch(record);
    void this.launch(job.target).catch(error => { record.error = error instanceof Error ? error.message : String(error); this.save(); });
  }

  /** 传输页的「上传修改」：重新询问。 */
  async upload(id: string) {
    const record = this.records.find(item => item.id === id);
    if (record && (record.file || record.draft)) await this.ask(record, true);
  }

  /** 放弃修改：删除临时文件。 */
  async discard(id: string) {
    const record = this.records.find(item => item.id === id);
    if (!record || this.closed || record.status === "uploading") return;
    await this.writes.get(id)?.catch(() => undefined);
    if (this.closed || !this.records.includes(record) || this.uploads.has(id)) return;
    const version = record.file ? this.storage.inspect(record).stamp : record.draft?.id;
    if (record.status === "modified" || record.draft || (record.file && this.storage.changed(record))) {
      const response = await this.options.ui.ask({ type: "warning", message: `放弃对「${record.name}」的本机修改？`, detail: "临时文件和加密草稿会被删除，云端的文件不受影响。", buttons: ["放弃修改", "取消"], defaultId: 1, cancelId: 1 });
      if (response !== 0 || this.closed || !this.records.includes(record) || this.uploads.has(id)) return;
    }
    if (record.job) await this.options.downloads()?.cancel(record.job);
    if (this.closed || !this.records.includes(record) || this.uploads.has(id)) return;
    if (this.writes.has(id) || version !== (record.file ? this.storage.inspect(record).stamp : record.draft?.id))
      throw new Error("文件刚刚被修改，请确认最新内容后再操作");
    this.storage.remove(record);
    this.stopWatching(id);
    this.save();
  }

  async reveal(id: string) {
    const record = this.records.find(item => item.id === id);
    if (!record || this.closed || !record.file && !record.draft) return;
    const file = await this.materialize(record);
    if (!this.closed) this.options.ui.reveal(file);
  }

  /** 退出前不等监视器的两秒防抖，直接检查磁盘上的版本。 */
  async beforeQuit(): Promise<boolean> {
    for (const record of this.records) {
      if (record.status !== "open" || !record.file) continue;
      try { if (this.storage.changed(record)) record.status = "modified"; }
      catch { /* 清理时再次核对，失败保留原件并提示 */ }
    }
    const pending = this.pendingChanges();
    if (pending) {
      const response = await this.options.ui.ask({ type: "warning", message: `有 ${pending} 个文件的本机修改还没有上传`, detail: "已保存的修改会加密保留，下次登录同一账号后可在「传输 → 本机打开」中处理。",
        buttons: ["仍然退出", "取消"], defaultId: 1, cancelId: 1 });
      if (response !== 0) return false;
    }
    try { await this.secure(); return true; }
    catch {
      this.resumeAfterCancelledQuit();
      await this.options.ui.ask({ type: "warning", message: "有临时文件未能安全保存或清理", detail: "请关闭正在编辑的文件，检查磁盘空间及系统安全存储后重试。未确认保存的原件已保留。" });
      return false;
    }
  }

  resumeAfterCancelledQuit() {
    this.closed = false;
    this.cleaning = null;
    for (const record of this.records) if (record.file) this.watch(record);
    this.options.changed();
  }

  private stopWatching(id: string) {
    this.watchers.get(id)?.close(); this.watchers.delete(id);
    clearTimeout(this.timers.get(id)); this.timers.delete(id);
  }

  close() {
    this.closed = true;
    for (const record of this.records) this.stopWatching(record.id);
    for (const controller of this.uploads.values()) controller.abort();
  }

  /** 停止接收旧账号的操作，等待正在写出的工作副本与快照，再清理。 */
  secure() {
    if (this.cleaning) return this.cleaning;
    this.close();
    const downloads = this.options.downloads();
    const stopped = downloads?.stopOpening();
    this.cleaning = (async () => {
      await stopped;
      await Promise.allSettled(this.writes.values());
      await this.store?.clean();
    })();
    return this.cleaning;
  }

  private async launch(file: string) {
    const error = await this.options.ui.openPath(file);
    if (error) throw new Error(`没有可以打开这个文件的应用：${error}`);
  }

  private watch(record: WorkingCopy) {
    if (!record.file || this.watchers.has(record.id)) return;
    try {
      // 监视所在目录：很多编辑器保存时先写临时文件再改名，监视文件本身会丢失之后的变化。
      const watcher = fs.watch(path.dirname(record.file), () => this.settle(record));
      watcher.on("error", () => undefined);
      this.watchers.set(record.id, watcher);
      // 系统的监视要过一会儿才真正生效（macOS 的 FSEvents 在负载高时更久），这段时间内的保存不会有通知：补查一次。
      setTimeout(() => { if (this.watchers.get(record.id) === watcher && record.status === "open") this.settle(record); }, WATCH_READY_MS);
    } catch { /* 无法监视时，传输页里仍可手动上传 */ }
  }

  private settle(record: WorkingCopy) {
    clearTimeout(this.timers.get(record.id));
    this.timers.set(record.id, setTimeout(() => {
      this.timers.delete(record.id);
      if (this.closed || record.status === "uploading" || !record.file || !fs.existsSync(record.file)) return;
      try { if (!this.storage.changed(record)) return; }
      catch { return; }
      record.status = "modified";
      this.options.changed();
      void this.write(record, () => this.storage.backup(record)).then(() => {
        if (!this.closed && this.records.includes(record)) return this.ask(record, false);
      }).catch(() => {
        record.error = "修改尚未加密，请保留工作文件并检查磁盘或系统安全存储";
        this.options.changed();
      });
    }, SETTLE_MS));
  }

  /** 询问是否回传。窗口隐藏时先发系统通知，点击后再弹出询问，不打断用户。 */
  private async ask(record: WorkingCopy, direct: boolean) {
    if (this.closed || !this.records.includes(record) || this.asking.has(record.id)) return;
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

  private async send(record: WorkingCopy, mode: "replace" | "overwrite" | "copy") {
    if (this.closed || !this.records.includes(record)) return;
    const controller = new AbortController();
    this.uploads.set(record.id, controller);
    try {
      // 回传固定版本的快照。即使外部应用同时保存，也不会把半个旧版本与半个新版本拼在一起。
      await this.write(record, () => record.file ? this.storage.backup(record) : this.storage.verify(record.draft!));
      if (this.closed || !this.records.includes(record)) return;
      const draft = record.draft!;
      record.status = "uploading"; record.error = null; this.save();
      const target = mode === "copy" ? await this.copyName(record.path) : record.path;
      const csrf = await this.csrf();
      if (this.closed) return;
      const body = Readable.from(this.storage.read(draft), { objectMode: false, signal: controller.signal });
      const response = await this.options.upstream(`/api/user/v1/files?path=${encodeURIComponent(target)}`, {
        method: "PUT", body: Readable.toWeb(body) as ReadableStream<Uint8Array>, signal: controller.signal,
        headers: { "content-type": record.contentType, "x-csrf-token": csrf, ...(mode === "replace" ? { "if-match": `"${record.etag}"` } : {}) },
      }).finally(() => body.destroy());
      if (this.closed) return;
      if (response.status === 409 && mode === "replace") {
        await response.body?.cancel();
        if (this.closed) return;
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
      if (this.closed) return;
      record.etag = result.etag ?? record.etag;
      record.path = result.key ?? target;
      if (!record.file) {
        this.storage.remove(record);
      } else {
        const latest = this.storage.inspect(record);
        if (latest.stamp !== draft.stamp) {
          record.status = "modified";
          this.save();
          await this.write(record, () => this.storage.backup(record));
          if (this.closed) return;
          this.settle(record);
          return;
        }
        Object.assign(record, { status: "open", stamp: latest.stamp, mtimeMs: latest.mtimeMs, size: latest.size, error: null });
        this.storage.dropDraft(record);
      }
      this.save();
      this.options.ui.notify("已上传修改", mode === "copy" ? `已另存为「${path.basename(target)}」` : `「${record.name}」已更新为新版本`);
    } catch (error) {
      if (this.closed) return;
      record.status = "modified";
      record.error = error instanceof Error ? error.message : String(error);
      try { this.save(); } catch { this.options.changed(); }
      await this.options.ui.ask({ type: "error", message: `无法上传「${record.name}」`, detail: `${record.error}\n修改已保留，可以稍后在「传输」中重新上传。` });
    } finally {
      if (this.uploads.get(record.id) === controller) this.uploads.delete(record.id);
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

  private save() {
    if (this.closed) return;
    this.storage.save();
    this.options.changed();
  }
}
