import { clipboard, dialog, type MenuItemConstructorOptions } from "electron";
import { ImageFeedback } from "./windows/image-feedback.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileType } from "./engine/catalog.js";
import { normalPath } from "./assistant-access.js";
import { checkFile, directoryUnder } from "./local-paths.js";
import { ClipHistory, fileClip, inspectFile, prepareImage, readClips, type Clip } from "./image-clipboard.js";
import { normalizeImageHost, type ImageHostConfig } from "./config.js";
import type { Upstream } from "./engine/keys.js";
import type { UploadQueue } from "./transfer/uploads.js";
import { replaceSync } from "./replace.js";

type RecordItem = { source?: string; batch: string; label: string; relative: string; folder: string; token: string; temp?: string; done: boolean };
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
  private readonly feedback = new ImageFeedback();
  private readonly pending = new Map<string, RecordItem>();
  private readonly preparing = new Set<string>();
  private readonly stopped = new Map<string, "failed" | "paused">();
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
        /^(?:\d{8}|\d{4}-\d{2}-\d{2})\/[a-f0-9-]{36}\.[a-z0-9]{1,16}$/i.test(r.relative) && /^[\w-]+$/.test(r.token));
    } catch { /* 首次使用 */ }
    for (const item of [...this.records]) {
      if (item.done) {
        if (item.temp) this.clean(item);
        continue;
      }
      this.pending.set(item.batch, item);
      const status = options.uploads.batchState(item.batch)?.status;
      if (status === "paused" || status === "failed") this.stopped.set(item.batch, status);
      if (!status || status === "done") this.result(item.batch, status ? "done" : "cancelled", undefined, false);
    }
    this.monitor(options.suspended);
  }

  setOrigin(origin: string) { this.options.origin = origin; }
  private live() { return !this.closed && this.options.current(); }
  close() { this.closed = true; this.feedback.clear(); this.history.configure(false); }
  monitor(suspended: boolean) {
    this.suspended = suspended;
    if (suspended) this.feedback.clear();
    this.history.configure(!suspended && this.live() && this.config.monitor, this.config.types);
  }

  configure(next: ImageHostConfig) {
    if (!this.live()) throw new Error("请重新登录");
    const previous = this.config;
    this.config = next;
    try { this.save(); } catch { this.config = previous; throw new Error("文件外链设置保存失败"); }
    this.monitor(this.suspended);
    this.options.changed();
  }

  private save() {
    let count = 0;
    const records = this.records.filter(item => !item.done || ++count <= this.config.maxItems);
    const tmp = this.state + "." + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ config: this.config, records }), { mode: 0o600, flag: "wx" });
    replaceSync(tmp, this.state);
    this.records = records;
    this.options.changed();
  }

  private async verify(folder: string, token: string) {
    if (!this.live() || this.suspended || !normalPath(folder) || !folder.endsWith("/")) throw new Error("请重新选择外链目录");
    const response = await this.options.upstream("/api/user/v1/files/info?path=" + encodeURIComponent(folder), { signal: AbortSignal.timeout(12000) });
    const info = response.ok ? await response.json() : null;
    if (!response.ok) await response.body?.cancel();
    if (!this.live() || this.suspended || info?.key !== folder || info.public_token !== token || info.public_has_password !== false ||
        (info.public_expires_at != null && info.public_expires_at <= Date.now() / 1000))
      throw new Error("目录分享已更改或失效，请重新设置文件外链");
  }

  async copyFile(key: unknown, format: unknown) {
    const { folder, shareToken } = this.config;
    if (!folder || !shareToken || !normalPath(key, folder) || key.endsWith("/") ||
        (format !== "direct" && format !== "markdown")) throw new Error("请选择外链目录中的文件");
    await this.verify(folder, shareToken);
    if (this.config.folder !== folder || this.config.shareToken !== shareToken) throw new Error("外链目录已更改，请重新选择文件");
    await this.writeLink(shareToken, key.slice(folder.length), format);
  }

  private async copy(item: RecordItem) {
    await this.verify(item.folder, item.token);
    await this.writeLink(item.token, item.relative, this.config.linkFormat);
  }

  private async writeLink(token: string, relative: string, format: "direct" | "markdown") {
    const encoded = relative.split("/").map(part => encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
    const url = this.options.origin.replace(/\/$/, "") + "/p/" + token + "/" + encoded;
    const name = path.posix.basename(relative);
    const label = name.replace(/[\\[\]]/g, "\\$&");
    await clipboard.writeText(format === "direct" ? url : fileType(name.toLowerCase()) === "image" ? `![](${url})` : `[${label}](${url})`);
  }

  private show(id: string, label: string, message: string, tone: "busy" | "success" | "error" | "idle" = "busy", percent?: number) {
    if (!this.live() || this.suspended) return;
    // 提示窗口故障不能让已完成的上传变成失败。
    try { this.feedback.show(id, { label, message, tone, percent }); }
    catch { this.feedback.clear(); }
  }

  private run(action: (id: string) => Promise<void>) {
    if (!this.live() || this.suspended) return;
    const id = randomUUID();
    void action(id).catch(error => {
      this.show(id, error instanceof Error && !("code" in error) ? error.message : "请检查文件和服务器连接", "文件外链操作未完成", "error");
    });
  }

  private async copyWithFeedback(item: RecordItem, id: string, uploaded: boolean) {
    this.show(id, item.label, uploaded ? "上传成功，正在复制外链" : "正在复制外链");
    try {
      await this.copy(item);
      this.show(id, item.label, uploaded ? "上传成功，外链已复制" : "外链已复制", "success");
    } catch {
      this.show(id, "请检查目录分享后在「已上传」中重试", uploaded ? "上传成功，外链复制失败" : "外链复制失败", "error");
    }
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

  progress(batch: string, phase: "hashing" | "uploading" | "completing" | "paused", bytes: number, size: number) {
    const item = this.pending.get(batch);
    if (!item) return;
    const id = path.basename(item.relative, path.extname(item.relative));
    if (phase === "paused") {
      this.stopped.set(batch, "paused");
      this.options.changed();
      return this.show(id, item.label, "外链上传已暂停", "idle");
    }
    if (this.stopped.delete(batch)) this.options.changed();
    if (phase === "hashing") return this.show(id, item.label, "正在检查秒传");
    if (phase === "completing" || bytes >= size) return this.show(id, item.label, "等待服务器确认");
    this.show(id, item.label, "正在上传到外链目录", "busy", Math.floor(bytes / size * 100));
  }

  result(batch: string, status: "done" | "failed" | "cancelled", imported?: Promise<boolean>, notify = true) {
    const item = this.pending.get(batch);
    if (!item || !this.live()) return false;
    const id = path.basename(item.relative, path.extname(item.relative));
    if (status === "failed") {
      // 保留原文件和批次，用户可从传输页重试。
      this.stopped.set(batch, "failed");
      this.options.changed();
      this.show(id, item.label, "上传失败，请在「传输 → 上传」重试", "error");
      return true;
    }
    this.stopped.delete(batch);
    this.pending.delete(batch);
    if (status === "done") item.done = true;
    else this.records = this.records.filter(r => r !== item);
    // 本机导入还需要暂存文件，但不应阻塞结果反馈或复制。
    if (imported && item.temp) void imported.catch(() => false).then(() => this.clean(item));
    else this.clean(item);
    try { this.save(); } catch { this.options.changed(); }
    if (notify && !this.suspended) {
      if (item.done) void this.copyWithFeedback(item, id, true);
      else this.show(id, item.label, "外链上传已取消", "idle");
    }
    return true;
  }

  private matches(item: RecordItem) {
    return item.folder === this.config.folder && item.token === this.config.shareToken;
  }

  private mark(item?: RecordItem) {
    if (!item) return "";
    if (item.done) return "✓ 已上传 · ";
    const status = this.stopped.get(item.batch);
    return status === "failed" ? "上传失败 · " : status === "paused" ? "已暂停 · " : "上传中 · ";
  }

  private async selectClip(clip: Clip, id: string) {
    // 原生菜单展开后任务也可能完成，点击时重新判断，避免旧菜单重复提交。
    const existing = this.records.find(item => item.source === clip.key && this.matches(item));
    if (existing?.done) return this.copyWithFeedback(existing, id, false);
    if (existing && this.stopped.has(existing.batch)) {
      return this.show(id, clip.label, this.stopped.get(existing.batch) === "paused" ? "请在「传输 → 上传」继续" : "请在「传输 → 上传」重试", "idle");
    }
    if (existing || this.preparing.has(clip.key)) return this.show(id, clip.label, "正在上传，请稍候", "idle");
    this.preparing.add(clip.key);
    try { await this.upload(clip, id); }
    finally { this.preparing.delete(clip.key); }
  }

  private async upload(clip: Clip, id: string, picked = false) {
    const { folder, shareToken } = this.config;
    if (!folder || !shareToken) throw new Error("请先选择外链目录");
    if (clip.file && !picked) {
      const result = await dialog.showMessageBox({ message: "上传到公开外链目录？", detail: clip.file.local + "\n→ 我的文件 / " + folder,
        buttons: ["上传", "取消"], defaultId: 1, cancelId: 1 });
      if (result.response !== 0) { this.show(id, clip.label, "已取消上传", "idle"); return; }
    }
    this.show(id, clip.label, "正在检查外链目录");
    await this.verify(folder, shareToken);
    const now = new Date();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, "0")).join("");
    const suffix = clip.file ? path.extname(clip.file.local).slice(1) : "png";
    const ext = /^[a-z0-9]{1,16}$/i.test(suffix) ? suffix : "bin";
    const name = id + "." + ext;
    const local = clip.file?.local ?? path.join(this.tempDir, name);
    const item: RecordItem = { source: clip.key, batch: "", label: clip.label, relative: day + "/" + name, folder, token: shareToken, done: false };
    try {
      if (clip.png) {
        directoryUnder(this.options.root, this.tempDir, true);
        await fs.promises.writeFile(local, clip.png, { flag: "wx", mode: 0o600 });
        item.temp = checkFile(local);
      }
      const stat = await inspectFile(local);
      if (clip.file && clip.file.stamp !== stat.stamp) throw new Error("文件已改变，请重新复制");
      if (!this.live() || this.suspended || this.config.folder !== folder || this.config.shareToken !== shareToken) throw new Error("外链目录已切换");
      const type = Object.hasOwn(images, ext.toLowerCase()) ? images[ext.toLowerCase()] : undefined;
      item.batch = this.options.uploads.add([{ local, path: folder + item.relative, size: stat.size, mtime: stat.mtime,
        type: type ? "image/" + type : "application/octet-stream" }], folder + day + "/");
    } catch (error) { this.clean(item); throw error; }
    this.records.unshift(item);
    this.pending.set(item.batch, item);
    this.show(id, item.label, "等待上传");
    try { this.save(); } catch { this.options.changed(); }
  }

  menu(): MenuItem[] {
    const enabled = Boolean(this.config.folder && this.config.shareToken && !this.suspended);
    const bySource = new Map<string, RecordItem>();
    for (const item of this.records) {
      if (item.source && this.matches(item) && !bySource.has(item.source)) bySource.set(item.source, item);
    }
    const recent = this.history.menu(clip => this.run(id => this.selectClip(clip, id)), key => this.mark(bySource.get(key)));
    const uploaded = this.records.filter(r => r.done && !this.suspended).map(item => ({
      label: item.label.replaceAll("&", "&&") + " · " + item.relative.split("/")[0], click: () => this.run(id => this.copyWithFeedback(item, id, false)),
    }));
    return [
      ...(!this.config.folder ? [{ label: "请先在设置中选择外链目录", enabled: false }] : []),
      { label: "上传或复制当前剪贴板外链…", enabled, click: () => this.run(async id => {
        this.show(id, "文件外链", "正在读取剪贴板");
        const clips = await readClips(2);
        if (!clips.length) throw new Error("请复制图片或本机文件，图片最大 16 MB");
        if (clips.length > 1) throw new Error("请从最近复制中选择一个文件，或单独复制");
        const clip = clips[0];
        if (clip.png) { prepareImage(clip); }
        await this.selectClip(clip, id);
      }) },
      { label: "选择文件上传…", enabled, click: () => this.run(async id => {
        const { filePaths, canceled } = await dialog.showOpenDialog({ title: "上传到公开外链目录", buttonLabel: "公开上传", properties: ["openFile"] });
        if (!canceled && filePaths[0] && this.live()) {
          const local = filePaths[0];
          await this.upload(fileClip(local, (await inspectFile(local)).stamp), id, true);
        }
      }) },
      { type: "separator" }, { label: "最近复制 · 已上传项可复制外链", enabled: false },
      ...pages(recent).map(item => ({ ...item, enabled })),
      ...(!recent.length ? [{ label: this.config.monitor ? this.config.types.length ? "暂无图片或文件" : "未选择记录类型" : "未开启剪贴板记录", enabled: false }] : []),
      ...(recent.length ? [{ label: "清空剪贴板记录", click: () => this.history.clear() }] : []),
      { type: "separator" },
      { label: "已上传 · 复制外链", enabled: !!uploaded.length, submenu: pages(uploaded) },
    ];
  }
}
