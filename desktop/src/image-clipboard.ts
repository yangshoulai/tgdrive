import { clipboard, nativeImage, type MenuItemConstructorOptions } from "electron";
import { createHash } from "node:crypto";
import { fileType } from "./engine/catalog.js";
import type { ClipType } from "./config.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs/promises";

type FileRef = { local: string; stamp: string };
export type Clip = { key: string; label: string; icon?: Electron.NativeImage; file?: FileRef; png?: Buffer };
const MAX_BYTES = 48 * 1024 * 1024;
const MAX_IMAGE = 16 * 1024 * 1024;

// 文件只按同一路径的同一版本匹配，上传记录不保存原始本机路径。
export function fileClip(local: string, stamp: string): Clip {
  const key = createHash("sha256").update(local + "\0" + stamp).digest("hex");
  return { key, label: path.basename(local), file: { local, stamp } };
}

export async function inspectFile(local: string) {
  if (!path.isAbsolute(local) || /^[/\\]{2}/.test(local)) throw new Error("请选择本机文件");
  const stat = await fs.lstat(local);
  if (!stat.isFile()) throw new Error("仅支持普通文件");
  return { size: stat.size, mtime: stat.mtimeMs, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") };
}

// 只处理文件列表格式。普通文本即使看起来像绝对路径，也不能作为上传授权。
function filePaths(type: string, data: Buffer) {
  if (/cf_hdrop/i.test(type)) {
    if (data.length < 20 || !data.readUInt32LE(16)) return [];
    const offset = data.readUInt32LE(0);
    return offset < 20 ? [] : data.toString("utf16le", offset).split("\0").filter(Boolean);
  }
  if (/filenamew/i.test(type)) return data.toString("utf16le").split("\0").filter(Boolean);
  return data.toString().split(/[\r\n\0]+/).flatMap(line => {
    try { return /^file:\/\/\//i.test(line) ? [fileURLToPath(line)] : []; } catch { return []; }
  });
}

export async function readClips(limit: number, types?: readonly ClipType[]): Promise<Clip[]> {
  if (types?.length === 0) return [];
  const files = new Set<string>();
  const items = await clipboard.read();
  let hasFiles = false;
  for (const item of items) {
    const type = item.types.find(t => /^(text\/uri-list|public\.file-url)$|^electron application\/osclipboard;.*(public\.file-url|cf_hdrop|filenamew)/i.test(t));
    if (!type) continue;
    const blob = await item.getType(type);
    if (!(blob instanceof Blob) || blob.size > 1024 * 1024) continue;
    for (const file of filePaths(type, Buffer.from(await blob.arrayBuffer()))) {
      hasFiles = true;
      if (!types || types.includes(fileType(path.basename(file).toLowerCase()))) files.add(file);
      if (files.size >= limit) break;
    }
    if (files.size >= limit) break;
  }
  const clips: Clip[] = [];
  for (const local of files) {
    const stat = await inspectFile(local).catch(() => null);
    if (stat) clips.push(fileClip(local, stat.stamp));
  }
  // 文件对象可能同时携带预览图，不能把被过滤的文件重新当图片记录。
  if (hasFiles || (types && !types.includes("image"))) return clips;
  for (const item of items) {
    const type = item.types.find(t => t === "image/png") ?? item.types.find(t => t === "image/jpeg");
    if (!type) continue;
    const blob = await item.getType(type);
    if (!(blob instanceof Blob) || !blob.size || blob.size > MAX_IMAGE) continue;
    const bytes = Buffer.from(await blob.arrayBuffer());
    const key = createHash("sha256").update(bytes).digest("hex");
    return [{ key, label: "", png: bytes }];
  }
  return clips;
}

export function prepareImage(clip: Clip) {
  if (!clip.png || clip.icon) return;
  const image = nativeImage.createFromBuffer(clip.png);
  const { width, height } = image.getSize();
  if (!width || !height) throw new Error("无法读取图片");
  clip.icon = image.resize(width > height ? { width: 24 } : { height: 24 });
  clip.label = `图片 ${width} × ${height} · ${new Date().toTimeString().slice(0, 8)}`;
  if (clip.png[0] !== 137) clip.png = image.toPNG();
  if (clip.png.length > MAX_IMAGE) throw new Error("图片过大，请选择文件上传");
}

/** 历史仅保存在主进程内存。关闭、锁屏或换号后，正在读取的旧结果也不能重新进入菜单。 */
export class ClipHistory {
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private last = "";
  private baseline = true;
  private items: Clip[] = [];
  private reading = false;
  private types?: ClipType[];
  constructor(private changed: () => void, private limit: () => number) {}

  configure(enabled: boolean, types?: ClipType[]) {
    if (JSON.stringify(types) !== JSON.stringify(this.types)) {
      this.generation++;
      this.types = types;
      this.last = "";
      this.items = this.items.filter(c => !types || types.includes(c.file ? fileType(c.label.toLowerCase()) : "image"));
      this.changed();
    }
    if (types?.length === 0) enabled = false;
    if (!enabled) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.clear();
    } else {
      this.trim();
      if (!this.timer) {
        this.timer = setInterval(() => void this.scan(), 1500);
        void this.scan();
      }
    }
  }

  clear() {
    this.generation++;
    this.items = [];
    this.last = "";
    this.baseline = true;
    this.changed();
  }

  private trim() {
    let size = 0;
    this.items = this.items.slice(0, this.limit()).filter(item => (size += item.png?.length ?? 0) <= MAX_BYTES);
  }

  private async scan() {
    if (this.reading) return;
    this.reading = true;
    const generation = this.generation;
    try {
      const clips = await readClips(this.limit(), this.types);
      const key = createHash("sha256").update(JSON.stringify(clips.map(c => c.key))).digest("hex");
      if (generation !== this.generation) return;
      // 启动、换号或解锁时不把此前复制的内容加入新会话。
      if (this.baseline) { this.baseline = false; this.last = key; return; }
      if (key === this.last) return;
      this.last = key;
      if (!clips.length) return;
      const keys = new Set(clips.map(c => c.key));
      const next = clips.map(c => {
        const item = this.items.find(i => i.key === c.key) ?? c;
        prepareImage(item);
        return item;
      });
      this.items = next.concat(this.items.filter(c => !keys.has(c.key)));
      this.trim();
      this.changed();
    } catch { /* 剪贴板可能正被其他应用占用 */ }
    finally { this.reading = false; }
  }

  menu(select: (item: Clip) => void, status: (key: string) => string = () => ""): MenuItemConstructorOptions[] {
    return this.items.map(({ key, label, icon }) => ({
      label: status(key) + label.replaceAll("&", "&&"), icon, click: () => {
        const current = this.items.find(c => c.key === key);
        if (current) select(current);
      },
    }));
  }
}
