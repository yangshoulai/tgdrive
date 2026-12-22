import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkFile, directoryUnder } from "../local-paths.js";

const encoder = "https://huggingface.co/felixdu/chinese-clip-vit-base-patch16-onnx/resolve/47080d16c631d8416d2e6b155c59f8fd2c322e98/cn_clip_";
export const models = {
  "vision.onnx": { url: encoder + "vision.onnx", size: 345839119, digest: "980020bf226e528a202de26c6a6186df125b74c612b09cfcd797a082e046b628" },
  "text.onnx": { url: encoder + "text.onnx", size: 409585120, digest: "5ddc2d8971b09acda8063048003d18cca9b587f089a1c0a4df7d35624bd0fcea" },
  "vocab.txt": { url: "https://huggingface.co/OFA-Sys/chinese-clip-vit-base-patch16/resolve/36e679e65c2a2fead755ae21162091293ad37834/vocab.txt", size: 109540, digest: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
};
export type ModelFile = keyof typeof models;
const names = Object.keys(models) as ModelFile[];
export const modelBytes = names.reduce((n, file) => n + models[file].size, 0);

/** 已完整校验过的权重按文件身份（大小、修改时间、inode）记下，之后加载不再整份重算 SHA-256。 */
const STAMP = "verified.json";
type Stamp = Record<string, { size: number; mtimeMs: number; ino: number; digest: string }>;
function readStamp(dir: string): Stamp {
  try { const file = path.join(dir, STAMP); checkFile(file); return JSON.parse(fs.readFileSync(file, "utf8")) as Stamp; } catch { return {}; }
}
export async function verifyModel(dir: string, name: ModelFile, signal?: AbortSignal) {
  const file = path.join(dir, name);
  checkFile(file);
  const stat = fs.statSync(file);
  if (stat.size !== models[name].size) throw new Error("模型大小不符");
  const stamp = readStamp(dir)[name];
  if (stamp && stamp.size === stat.size && stamp.mtimeMs === stat.mtimeMs && stamp.ino === stat.ino && stamp.digest === models[name].digest) return file;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file,{signal})) hash.update(chunk);
  if (hash.digest("hex") !== models[name].digest) throw new Error("模型校验失败，请重新下载");
  try {
    const next = { ...readStamp(dir), [name]: { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, digest: models[name].digest } };
    const tmp = path.join(dir, STAMP + "." + randomUUID());
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, STAMP));
  } catch { /* 记录失败只影响下次的加载速度 */ }
  return file;
}

export class ModelFiles {
  private controller?: AbortController;
  private bytes = 0;
  private error = "";
  private verified = false;
  private checked = false;
  private checking?: Promise<void>;
  check() {
    if (!this.checked && !this.controller)
      this.checking = this.prepare(false).finally(()=>{this.checking = undefined;});
  }
  async available() {
    // 启动时等待已有权重完成验证，用户主动下载时不阻塞其他类型的任务。
    await this.checking;
    return this.verified;
  }
  readonly dir: string;
  constructor(private root: string, private fetcher: (url: string, signal: AbortSignal) => Promise<Response>) {
    this.dir = path.join(root, "tools", "chinese-clip-b16-v1");
  }
  status() {
    return { ready: this.verified, busy: !!this.controller, bytes: this.bytes, total: modelBytes, error: this.error };
  }
  stop() { this.controller?.abort(); }
  async prepare(download: boolean) {
    if (this.controller) return;
    const control = this.controller = new AbortController();
    this.checked = true;
    this.error = ""; this.verified = false; this.bytes = 0;
    try {
      directoryUnder(this.root, this.dir, download);
      for (const name of names) {
        control.signal.throwIfAborted();
        const file = path.join(this.dir, name);
        const spec = models[name];
        const exists = fs.existsSync(file);
        if (exists) {
          checkFile(file);
          try { await verifyModel(this.dir, name, control.signal); this.bytes += spec.size; continue; }
          catch { if (!download) throw new Error("模型校验失败，请重新下载"); }
        }
        if (!download) return;
        control.signal.throwIfAborted();
        if (fs.statfsSync(this.dir).bavail * fs.statfsSync(this.dir).bsize < spec.size + 2 * 1024 ** 3)
          throw new Error("请至少预留 2 GiB 可用磁盘空间");
        const tmp = file + "." + randomUUID() + ".part";
        const out = await fs.promises.open(tmp, "wx", 0o600);
        try {
          const res = await this.fetcher(spec.url, AbortSignal.any([control.signal, AbortSignal.timeout(900_000)]));
          if (!res.ok || !res.body || (res.url && !res.url.startsWith("https://"))) {
            await res.body?.cancel();
            throw new Error("下载失败");
          }
          let written = 0;
          const hash = createHash("sha256");
          for await (const piece of res.body) {
            control.signal.throwIfAborted();
            written += piece.length;
            if (written > spec.size) throw new Error("模型大小不符");
            hash.update(piece);
            await out.writeFile(piece);
            this.bytes += piece.length;
          }
          await out.close();
          if (written !== spec.size || hash.digest("hex") !== spec.digest) throw new Error("模型校验失败");
          control.signal.throwIfAborted();
          await fs.promises.rename(tmp, file);
        } finally {
          await out.close();
          await fs.promises.unlink(tmp).catch(() => undefined);
        }
      }
      control.signal.throwIfAborted();
      this.verified = true;
    } catch (err) {
      if (!download && control.signal.aborted) this.checked = false;
      this.error = control.signal.aborted ? "下载已停止" : err instanceof Error && /^(模型|请至少)/.test(err.message)
        ? err.message : "模型下载失败，请检查代理和磁盘空间";
    } finally { this.controller = undefined; }
  }
  async remove() {
    if (this.controller) throw new Error("请先停止下载");
    this.verified = false; this.bytes = 0; this.error = "";
    directoryUnder(this.root, this.dir);
    // 下载中途退出会留下「文件名.<uuid>.part」：只认这个格式，其他文件不碰；目录空了才删除。
    const part = /^(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;
    const leftovers = fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter(name => (names as string[]).includes(part.exec(name)?.[1] ?? "")) : [];
    for (const name of [...names, STAMP, ...leftovers]) {
      const file = path.join(this.dir, name);
      if (fs.existsSync(file)) { checkFile(file); await fs.promises.unlink(file); }
    }
    await fs.promises.rmdir(this.dir).catch(() => undefined);
  }
}
