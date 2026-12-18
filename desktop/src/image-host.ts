import { clipboard, dialog, Notification, type MenuItemConstructorOptions } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalPath } from "./assistant-access.js";
import { checkFile, directoryUnder } from "./local-paths.js";
import { ClipHistory, inspectFile, prepareImage, readClips, type Clip } from "./image-clipboard.js";
import { normalizeImageHost, type ImageHostConfig } from "./config.js";
import type { Upstream } from "./engine/keys.js";
import type { UploadQueue } from "./transfer/uploads.js";

type RecordItem = { batch: string; label: string; relative: string; folder: string; token: string; temp?: string; done: boolean };
type HostOptions = { suspended: boolean; root: string; origin: string; current: () => boolean; uploads: UploadQueue; upstream: Upstream; changed: () => void };
type MenuItem = MenuItemConstructorOptions;

function pages(items: MenuItem[]): MenuItem[] {
  if (items.length <= 10) return items;
  const rest: MenuItem[] = [];
  for (let i = 10; i < items.length; i += 20)
    rest.push({ label: `第 ${i + 1}–${Math.min(i + 20, items.length)} 条`, submenu: items.slice(i, i + 20) });
  return [...items.slice(0, 10), { label: "更多记录", submenu: rest }];
}

const images: Record<string, string> = { png: "png", jpeg: "jpeg", jpg: "jpeg", gif: "gif", webp: "webp", avif: "avif", bmp: "bmp" };

export class ImageHost {
  config = normalizeImageHost(null);
  private readonly state: string;
  private readonly tempDir: string;
  private records: RecordItem[] = [];
  private closed = false;
  private suspended = false;
  private history: ClipHistory;
  constructor(private options: HostOptions) {
    this.state = path.join(options.root, "image-host-v2.json");
    this.tempDir = path.join(options.root, "image-host");
    this.history = new ClipHistory(options.changed, () => this.config.maxItems);
    try {
      checkFile(this.state);
      const saved = JSON.parse(fs.readFileSync(this.state, "utf8"));
      this.config = normalizeImageHost(saved.config);
      if (Array.isArray(saved.records)) this.records = saved.records.filter((r: RecordItem) =>
        typeof r?.batch === "string" && typeof r.label === "string" && normalPath(r.folder) && r.folder.endsWith("/") &&
        /^[\d-]{10}\/[a-f0-9-]{36}\.[a-z0-9]{1,16}$/i.test(r.relative) && /^[\w-]+$/.test(r.token));
    } catch { /* 首次使用 */ }
    for (const item of [...this.records]) {
      if (item.done) continue;
      const status = options.uploads.batchState(item.batch)?.status;
      if (!status || status === "done") this.finish(item.batch, Boolean(status), false);
    }
    this.monitor(options.suspended);
  }

  setOrigin(origin: string) { this.options.origin = origin; }
  private live() { return !this.closed && this.options.current(); }
  close() { this.closed = true; this.history.configure(false); }
  monitor(suspended: boolean) {
    this.suspended = suspended;
    this.history.configure(!suspended && this.live() && this.config.monitor);
  }

  configure(next: ImageHostConfig) {
    if (!this.live()) throw new Error("请重新登录");
    const previous = this.config;
    this.config = next;
    try { this.save(); } catch { this.config = previous; throw new Error("图床设置保存失败"); }
    this.monitor(this.suspended);
    this.options.changed();
  }

  private save() {
    let count = 0;
    const records = this.records.filter(item => !item.done || ++count <= this.config.maxItems);
    const tmp = this.state + "." + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ config: this.config, records }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, this.state);
    this.records = records;
    this.options.changed();
  }

  private async verify(folder: string, token: string) {
    if (!this.live() || this.suspended || !normalPath(folder) || !folder.endsWith("/")) throw new Error("请重新选择图床目录");
    const response = await this.options.upstream("/api/user/v1/files/info?path=" + encodeURIComponent(folder), { signal: AbortSignal.timeout(12000) });
    const info = response.ok ? await response.json() : null;
    if (!response.ok) await response.body?.cancel();
    if (!this.live() || this.suspended || info?.key !== folder || info.public_token !== token || info.public_has_password !== false ||
        (info.public_expires_at != null && info.public_expires_at <= Date.now() / 1000))
      throw new Error("目录分享已更改或失效，请重新设置图床");
  }

  private async copy(item: RecordItem) {
    await this.verify(item.folder, item.token);
    const url = this.options.origin.replace(/\/$/, "") + "/p/" + item.token + "/" + item.relative;
    const name = path.basename(item.relative);
    const image = Object.hasOwn(images, path.extname(name).slice(1).toLowerCase());
    await clipboard.writeText(this.config.linkFormat === "direct" ? url : image ? `![](${url})` : `[${name}](${url})`);
    if (this.live() && Notification.isSupported()) new Notification({ title: "图床", body: "外链已复制" }).show();
  }

  private run(action: () => Promise<void>) {
    if (!this.live() || this.suspended) return;
    void action().catch(error => {
      if (this.live()) void dialog.showMessageBox({ type: "warning", message: "图床操作未完成",
        detail: error instanceof Error && !("code" in error) ? error.message : "请检查文件和服务器连接" });
    });
  }

  private clean(item: RecordItem) {
    if (!item.temp) return;
    try {
      directoryUnder(this.options.root, this.tempDir);
      const file = path.join(this.tempDir, path.basename(item.relative));
      checkFile(file, item.temp);
      fs.unlinkSync(file);
      delete item.temp;
    } catch { /* 文件已移动或被替换，不能删除 */ }
  }

  finish(batch: string, done: boolean, notify = true) {
    const item = this.records.find(record => !record.done && record.batch === batch);
    if (!item || !this.live()) return;
    this.clean(item);
    if (done) item.done = true;
    else this.records = this.records.filter(r => r !== item);
    try { this.save(); } catch { this.options.changed(); }
    if (notify && done && !this.suspended) this.run(() => this.copy(item));
  }

  private async upload(clip: Clip, picked = false) {
    const { folder, shareToken } = this.config;
    if (!folder || !shareToken) throw new Error("请先选择图床目录");
    if (clip.file && !picked) {
      const result = await dialog.showMessageBox({ message: "上传到公开图床？", detail: clip.file.local + "\n→ 我的文件 / " + folder,
        buttons: ["上传", "取消"], defaultId: 1, cancelId: 1 });
      if (result.response !== 0) return;
    }
    await this.verify(folder, shareToken);
    const now = new Date();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, "0")).join("-");
    const suffix = clip.file ? path.extname(clip.file.local).slice(1) : "png";
    const ext = /^[a-z0-9]{1,16}$/i.test(suffix) ? suffix : "bin";
    const name = randomUUID() + "." + ext;
    const local = clip.file?.local ?? path.join(this.tempDir, name);
    const item: RecordItem = { batch: "", label: clip.label, relative: day + "/" + name, folder, token: shareToken, done: false };
    try {
      if (clip.png) {
        directoryUnder(this.options.root, this.tempDir, true);
        await fs.promises.writeFile(local, clip.png, { flag: "wx", mode: 0o600 });
        item.temp = checkFile(local);
      }
      const stat = await inspectFile(local);
      if (clip.file && clip.file.stamp !== stat.stamp) throw new Error("文件已改变，请重新复制");
      if (!this.live() || this.suspended || this.config.folder !== folder || this.config.shareToken !== shareToken) throw new Error("图床已切换");
      const type = Object.hasOwn(images, ext.toLowerCase()) ? images[ext.toLowerCase()] : undefined;
      item.batch = this.options.uploads.add([{ local, path: folder + item.relative, size: stat.size, mtime: stat.mtime,
        type: type ? "image/" + type : "application/octet-stream" }], folder + day + "/");
    } catch (error) { this.clean(item); throw error; }
    this.records.unshift(item);
    this.save();
  }

  menu(): MenuItem[] {
    const enabled = Boolean(this.config.folder && this.config.shareToken && !this.suspended);
    const recent = this.history.menu(clip => this.run(() => this.upload(clip)));
    const uploaded = this.records.filter(r => r.done && !this.suspended).map(item => ({
      label: item.label.replaceAll("&", "&&") + " · " + item.relative.slice(0, 10), click: () => this.run(() => this.copy(item)),
    }));
    return [
      ...(!this.config.folder ? [{ label: "请先在设置中选择图床目录", enabled: false }] : []),
      { label: "上传当前剪贴板…", enabled, click: () => this.run(async () => {
        const clips = await readClips(2);
        if (!clips.length) throw new Error("请复制图片或本机文件，图片最大 16 MB");
        if (clips.length > 1) throw new Error("请从最近复制中选择一个文件，或单独复制");
        const clip = clips[0];
        if (clip.png) { prepareImage(clip); }
        await this.upload(clip);
      }) },
      { label: "选择文件上传…", enabled, click: () => this.run(async () => {
        const { filePaths, canceled } = await dialog.showOpenDialog({ title: "上传到公开图床", buttonLabel: "公开上传", properties: ["openFile"] });
        if (!canceled && filePaths[0] && this.live()) {
          const local = filePaths[0];
          await this.upload({ key: local, label: path.basename(local), file: { local, stamp: (await inspectFile(local)).stamp } }, true);
        }
      }) },
      { type: "separator" }, { label: "最近复制 · 点击上传", enabled: false },
      ...pages(recent).map(item => ({ ...item, enabled })),
      ...(!recent.length ? [{ label: this.config.monitor ? "暂无图片或文件" : "未开启剪贴板记录", enabled: false }] : []),
      ...(recent.length ? [{ label: "清空剪贴板记录", click: () => this.history.clear() }] : []),
      { type: "separator" },
      { label: "已上传 · 复制外链", enabled: !!uploaded.length, submenu: pages(uploaded) },
    ];
  }
}
