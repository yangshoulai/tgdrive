import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkFile, directoryUnder, removeFile } from "../local-paths.js";
import { cause, type IndexLog } from "./log.js";
import { replace, replaceSync } from "../replace.js";

const encoder = "https://huggingface.co/felixdu/chinese-clip-vit-base-patch16-onnx/resolve/47080d16c631d8416d2e6b155c59f8fd2c322e98/cn_clip_";
export const models = {
  "vision.onnx": { url: encoder + "vision.onnx", size: 345839119, digest: "980020bf226e528a202de26c6a6186df125b74c612b09cfcd797a082e046b628" },
  "text.onnx": { url: encoder + "text.onnx", size: 409585120, digest: "5ddc2d8971b09acda8063048003d18cca9b587f089a1c0a4df7d35624bd0fcea" },
  "vocab.txt": { url: "https://huggingface.co/OFA-Sys/chinese-clip-vit-base-patch16/resolve/36e679e65c2a2fead755ae21162091293ad37834/vocab.txt", size: 109540, digest: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
};
type Spec = { url: string; size: number; digest: string };
/** 一组一起下载、校验和删除的权重。folder 随版本变化，换模型时不会混用旧文件。 */
export type ModelSet = { folder: string; files: Record<string, Spec> };
export const CLIP: ModelSet = { folder: "chinese-clip-b16-v1", files: models };
const bge = "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/";
/** 知识库按意思查找：BAAI/bge-small-zh-v1.5（MIT）的 int8 量化 ONNX，输出 512 维。 */
export const MEANING: ModelSet = { folder: "bge-small-zh-v1.5-q8", files: {
  "meaning.onnx": { url: bge + "onnx/model_quantized.onnx", size: 24010842, digest: "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc" },
  "vocab.txt": { url: bge + "vocab.txt", size: 109540, digest: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
} };
const reranker = "https://huggingface.co/Xenova/bge-reranker-base/resolve/280bcc27a84e0b898c251e06fddb25171bd9b101/";
/** 知识库查找的精排：BAAI/bge-reranker-base（MIT）的 int8 量化 ONNX，逐段判断与问题是否真的相关。 */
export const RERANK: ModelSet = { folder: "bge-reranker-base-q8", files: {
  "rerank.onnx": { url: reranker + "onnx/model_quantized.onnx", size: 279301077, digest: "dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244" },
  "tokenizer.json": { url: reranker + "tokenizer.json", size: 17098079, digest: "48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c" },
} };

const paddle = (name: string, revision: string) => `https://huggingface.co/PaddlePaddle/PP-OCRv6_small_${name}_onnx/resolve/${revision}/`;
const DET = paddle("det", "28fe5895c24fd108c19eb3e8479f4ab385fbfc62"), REC = paddle("rec", "b8f84f0b80c529de40b4fbb3544b84fa7233a513");
/** 图片文字识别：PP-OCRv6 small（Apache-2.0），找文字与逐行识别两个模型，字表在识别模型的说明里。 */
export const OCR: ModelSet = { folder: "pp-ocr-v6-small", files: {
  "det.onnx": { url: DET + "inference.onnx", size: 9880512, digest: "d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e" },
  "rec.onnx": { url: REC + "inference.onnx", size: 21159378, digest: "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634" },
  "words.yml": { url: REC + "inference.yml", size: 150579, digest: "ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1" },
} };
const sense = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/";
/** 语音识别：SenseVoice Small 的 int8 量化（FunASR 模型许可，须注明来源）与断句用的 Silero VAD（MIT）。 */
export const SPEECH: ModelSet = { folder: "sense-voice-small-q8", files: {
  "speech.onnx": { url: sense + "model.int8.onnx", size: 239233841, digest: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
  "tokens.txt": { url: sense + "tokens.txt", size: 315894, digest: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
  "vad.onnx": { url: "https://huggingface.co/onnx-community/silero-vad/resolve/e71cae966052b992a7eca6b17738916ce0eca4ec/onnx/model.onnx", size: 2243022, digest: "a4a068cd6cf1ea8355b84327595838ca748ec29a25bc91fc82e6c299ccdc5808" },
} };

/** 已完整校验过的权重按文件身份（大小、修改时间、inode）记下，之后加载不再整份重算 SHA-256。 */
const STAMP = "verified.json";
type Stamp = Record<string, { size: number; mtimeMs: number; ino: number; digest: string }>;
function readStamp(dir: string): Stamp {
  try { const file = path.join(dir, STAMP); checkFile(file); return JSON.parse(fs.readFileSync(file, "utf8")) as Stamp; } catch { return {}; }
}
export async function verifyModel(dir: string, name: string, signal?: AbortSignal, set: ModelSet = CLIP) {
  const spec = set.files[name];
  const file = path.join(dir, name);
  checkFile(file);
  const stat = fs.statSync(file);
  if (stat.size !== spec.size) throw new Error("模型大小不符");
  const stamp = readStamp(dir)[name];
  if (stamp && stamp.size === stat.size && stamp.mtimeMs === stat.mtimeMs && stamp.ino === stat.ino && stamp.digest === spec.digest) return file;
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file,{signal})) hash.update(chunk);
  if (hash.digest("hex") !== spec.digest) throw new Error("模型校验失败，请重新下载");
  try {
    const next = { ...readStamp(dir), [name]: { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, digest: spec.digest } };
    const tmp = path.join(dir, STAMP + "." + randomUUID());
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    replaceSync(tmp, path.join(dir, STAMP));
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
  log: IndexLog = () => undefined;
  readonly dir: string;
  private names: string[];
  private total: number;
  /** 测试会缩短。 */
  idleMs = 60_000;
  retryMs = 2000;
  constructor(private root: string, private fetcher: (url: string, signal: AbortSignal, headers?: Record<string, string>) => Promise<Response>, private set: ModelSet = CLIP) {
    this.dir = path.join(root, "tools", set.folder);
    this.names = Object.keys(set.files);
    this.total = this.names.reduce((n, name) => n + set.files[name].size, 0);
  }
  status() {
    return { ready: this.verified, busy: !!this.controller, bytes: this.bytes, total: this.total, error: this.error };
  }
  stop() { this.controller?.abort(); }
  async prepare(download: boolean) {
    if (this.controller) return;
    const control = this.controller = new AbortController();
    this.checked = true;
    this.error = ""; this.verified = false; this.bytes = 0;
    const started = performance.now(), model = this.set.folder;
    if (download) this.log("info", "开始下载模型", { model });
    try {
      directoryUnder(this.root, this.dir, download);
      // 上次下载中途退出留下的临时文件不能续用。
      if (download) for (const name of this.leftovers()) { const file = path.join(this.dir, name); checkFile(file); await fs.promises.unlink(file); }
      for (const name of this.names) {
        control.signal.throwIfAborted();
        const file = path.join(this.dir, name);
        const spec = this.set.files[name];
        const exists = fs.existsSync(file);
        if (exists) {
          checkFile(file);
          try { await verifyModel(this.dir, name, control.signal, this.set); this.bytes += spec.size; continue; }
          catch { if (!download) throw new Error("模型校验失败，请重新下载"); }
        }
        if (!download) return;
        control.signal.throwIfAborted();
        if (fs.statfsSync(this.dir).bavail * fs.statfsSync(this.dir).bsize < spec.size + 2 * 1024 ** 3)
          throw new Error("请至少预留 2 GB 可用磁盘空间");
        const tmp = file + "." + randomUUID() + ".part";
        const out = await fs.promises.open(tmp, "wx", 0o600);
        try {
          let written = 0;
          const hash = createHash("sha256");
          // 不限总时长：一分钟没有新数据才算断开。断开后从已写入的位置接着下载，有进展就重新计次。
          for (let attempt = 0; written < spec.size;) {
            const idle = new AbortController(), from = written;
            let timer = setTimeout(() => idle.abort(), this.idleMs);
            try {
              const res = await this.fetcher(spec.url, AbortSignal.any([control.signal, idle.signal]), written ? { range: `bytes=${written}-` } : undefined);
              if (!res.ok || !res.body || (res.url && !res.url.startsWith("https://"))) {
                await res.body?.cancel();
                // 地址失效或被拒绝时重试没有意义。
                throw new Error(res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status) ? `模型服务器拒绝下载（${res.status}），请检查网络代理` : "下载失败");
              }
              const length = res.headers.get("content-encoding") ? 0 : Number(res.headers.get("content-length"));
              if (length && length !== spec.size - written) { await res.body.cancel(); throw new Error("模型大小不符"); }
              if (written && (res.status !== 206 || !res.headers.get("content-range")?.startsWith(`bytes ${written}-`))) { await res.body.cancel(); throw new Error("模型服务器不支持续传"); }
              for await (const piece of res.body) {
                control.signal.throwIfAborted(); idle.signal.throwIfAborted();
                if (written + piece.length > spec.size) throw new Error("模型大小不符");
                clearTimeout(timer); timer = setTimeout(() => idle.abort(), this.idleMs);
                hash.update(piece);
                await out.writeFile(piece);
                written += piece.length; this.bytes += piece.length;
              }
              if (written < spec.size) throw new Error("连接中断");
            } catch (error) {
              if (control.signal.aborted || error instanceof Error && /^模型/.test(error.message)) throw error;
              if (written > from) attempt = 0;
              if (++attempt > 5) throw error;
              this.log("info", "模型下载中断，稍后续传", { model, attempt, bytes: this.bytes, reason: idle.signal.aborted ? "一分钟没有新数据" : cause(error) });
              await new Promise<void>(resolve => {
                const wait = setTimeout(done, this.retryMs * 2 ** (attempt - 1));
                function done() { clearTimeout(wait); control.signal.removeEventListener("abort", done); resolve(); }
                control.signal.addEventListener("abort", done);
              });
              control.signal.throwIfAborted();
            } finally { clearTimeout(timer); }
          }
          await out.close();
          if (written !== spec.size || hash.digest("hex") !== spec.digest) throw new Error("模型校验失败");
          control.signal.throwIfAborted();
          await replace(tmp, file);
        } finally {
          await out.close();
          await fs.promises.unlink(tmp).catch(() => undefined);
        }
      }
      control.signal.throwIfAborted();
      this.verified = true;
      if (download) this.log("info", "模型已就绪", { model, bytes: this.total, ms: Math.round(performance.now() - started) });
    } catch (err) {
      if (control.signal.aborted) { if (download) this.log("info", "模型下载已停止", { model, bytes: this.bytes }); }
      else this.log("warn", download ? "模型下载失败" : "模型不可用", { model, bytes: this.bytes, ms: Math.round(performance.now() - started), reason: cause(err) });
      if (!download && control.signal.aborted) this.checked = false;
      this.error = control.signal.aborted ? "下载已停止" : err instanceof Error && /^(模型|请至少)/.test(err.message)
        ? err.message : "模型下载失败，请检查代理和磁盘空间";
    } finally { this.controller = undefined; }
  }
  /** 下载中途退出会留下「文件名.<uuid>.part」：只认这个格式。 */
  private leftovers() {
    const part = /^(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;
    return fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter(name => this.names.includes(part.exec(name)?.[1] ?? "")) : [];
  }
  async remove() {
    if (this.controller) throw new Error("请先停止下载");
    this.verified = false; this.bytes = 0; this.error = "";
    directoryUnder(this.root, this.dir);
    // 目录空了才删除，其他文件不碰。
    for (const name of [...this.names, STAMP, ...this.leftovers()]) {
      const file = path.join(this.dir, name);
      if (fs.existsSync(file)) { checkFile(file); await removeFile(file); }
    }
    await fs.promises.rmdir(this.dir).catch(() => undefined);
    this.log("info", "模型已卸载", { model: this.set.folder });
  }
}
