import { app, BrowserWindow, session, utilityProcess, type UtilityProcess } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VideoSource } from "./video-source.js";
import { ModelFiles } from "./models.js";
const asset = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const UNSUPPORTED = { unsupported: true } as const;
/** 正在采样的视频。协议处理器随解析分区常驻、只注册一次（重复注册会抛错），解析窗口和 Runtime 重建后继续从这里取。 */
let playing: VideoSource | undefined;
type Input = Uint8Array | string | { source: VideoSource; done: number[] } | { bytes: Uint8Array; pages: number[] };

/**
 * 推理和非可信文件解码各自隔离。
 * - 后台队列：解析、OCR、语音、视频采样和图像编码串行执行，一次只有一个请求持有临时像素。
 * - 交互通道：检索的文字编码直接交给推理进程，不排在后台分析之后。
 */
export class Runtime {
  private reader?: BrowserWindow;
  private video?: VideoSource;
  private children = new Set<ChildProcess>();
  private child?: UtilityProcess;
  private threads = 0;
  private requests = new Map<number, (vec: Float32Array | null) => void>();
  private nextId = 0;
  private idle?: NodeJS.Timeout;
  private pending = Promise.resolve();
  private epoch = 0;
  constructor(readonly models: ModelFiles, readonly meaning?: ModelFiles) {}
  close() {
    this.epoch++;
    this.video?.close(); this.video = undefined;
    for (const child of this.children) child.kill();
    this.children.clear();
    clearTimeout(this.idle);
    this.child?.kill(); this.child = undefined;
    for (const done of this.requests.values()) done(null);
    this.requests.clear();
    this.reader?.destroy(); this.reader = undefined;
  }
  /** 正在执行的后台任务数：长语音识别期间即使有检索重新计时，也不会被当作空闲关掉。 */
  private active = 0;
  private touch() {
    clearTimeout(this.idle);
    const epoch = this.epoch;
    this.idle = setTimeout(() => { if (epoch !== this.epoch) return;
      if (this.requests.size || this.active) this.touch(); else this.close();
    }, 300_000);
  }

  run(kind: string, input: Input, threads: number) {
    const epoch = this.epoch;
    // 含义向量每段只要几毫秒到几十毫秒，由索引线程逐段等待，不占后台队列。
    if (kind === "text" || kind === "meaning") {
      this.touch();
      return this.embed(input as string, threads, epoch, kind === "meaning");
    }
    const task = this.pending.then(async () => {
      if (epoch !== this.epoch) throw new Error("已停止");
      clearTimeout(this.idle);
      this.active++;
      try {
        if (kind === "ocr") return await this.helper("tessera-ocr", input as Uint8Array, 30_000);
        if (kind === "speech") return await this.helper("tessera-speech", input as Uint8Array, 15 * 60_000);
        if (typeof input === "object" && "source" in input) {
          this.video = playing = input.source;
          try { return await this.decode(kind, { url: this.video.url, done: input.done }); }
          finally { input.source.close(); this.video = undefined; if (playing === input.source) playing = undefined; }
        }
        const value = await this.decode(kind, input as Uint8Array | { bytes: Uint8Array; pages: number[] }, kind === "pdf-pages" ? 180_000 : 45_000);
        if (epoch !== this.epoch || !value) throw new Error("无法解码");
        if (kind === "image-cover" && (value as { unsupported?: boolean }).unsupported && input instanceof Uint8Array &&
            String.fromCharCode(...input.subarray(4,8)) === "ftyp") {
          return await this.helper("tessera-ocr",input,10_000,true);
        }
        if (kind !== "image" || (value as { unsupported?: boolean }).unsupported) return value;
        return await this.embed(value as Uint8Array, threads, epoch);
      } finally {
        this.active--;
        if (this.epoch === epoch) this.touch();
      }
    });
    this.pending = task.then(() => undefined, () => undefined);
    return task;
  }

  private embed(value: string | Uint8Array, threads: number, epoch: number, meaning = false) {
    if (!(meaning ? this.meaning : this.models)?.status().ready) return Promise.reject(new Error("请下载并校验模型"));
    // threads 为 0 时沿用正在运行的进程（播放采样），避免来回重启、重新载入几百兆的模型。
    if (!this.child || threads && this.threads !== threads && !this.requests.size) {
      this.child?.kill();
      this.threads = threads ||= 2;
      const child = this.child = utilityProcess.fork(asset("inference.js"), [this.models.dir, String(threads), this.meaning?.dir ?? ""],
        { serviceName: "Tessera 图片分析", stdio: "ignore" });
      child.on("message", (message: { id: number; vec: Float32Array | null }) => {
        const done = this.requests.get(message?.id);
        this.requests.delete(message?.id);
        done?.(message.vec);
      });
      child.once("exit", () => {
        if (this.child === child) this.child = undefined;
        for (const done of this.requests.values()) done(null);
        this.requests.clear();
      });
    }
    const child = this.child, id = ++this.nextId;
    return new Promise<Float32Array>((resolve, reject) => {
      const timer = setTimeout(() => { this.requests.delete(id); reject(new Error("本机模型暂不可用")); }, 60_000);
      this.requests.set(id, vec => {
        clearTimeout(timer);
        if (epoch === this.epoch && vec instanceof Float32Array && vec.length === 512 && vec.every(Number.isFinite)) resolve(vec);
        else reject(new Error("本机模型暂不可用"));
      });
      child.postMessage({ id, input: value, meaning });
    });
  }

  /** macOS 本机 OCR 与语音识别小程序。其他平台或未打包时返回不支持，不算失败。 */
  private async helper(name: string, input: Uint8Array, timeout: number, thumbnail = false): Promise<unknown> {
    const development = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../vendor/ocr", `mac-${process.arch}`, name);
    const binary = app.isPackaged ? path.join(process.resourcesPath, "ocr", name) : development;
    if (process.platform !== "darwin" || !fs.existsSync(binary)) return UNSUPPORTED;
    const child = spawn(binary, thumbnail ? ["--thumbnail"] : [], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, TESSERA_SPEECH_ASK: "1" } });
    this.children.add(child);
    return await new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error("本机识别超时")); }, timeout);
      child.stdout.on("data", d => {
        size += d.length;
        if (size > (thumbnail ? 128 * 1024 : 32 * 1024 ** 2)) { child.kill(); return; }
        chunks.push(Buffer.from(d));
      });
      child.on("error", e => { clearTimeout(timer); this.children.delete(child); reject(e); });
      child.on("close", code => {
        clearTimeout(timer); this.children.delete(child);
        if (code !== 0) return reject(new Error("本机识别失败"));
        if (thumbnail) { resolve(Buffer.concat(chunks)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { reject(new Error("本机识别返回无效")); }
      });
      child.stdin.on("error", () => undefined);
      // 只包一层视图交给管道，不复制原件。
      child.stdin.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
    });
  }

  private async decode(kind: string, bytes: Uint8Array | { url: string; done: number[] } | { bytes: Uint8Array; pages: number[] }, timeout = 45_000) {
    if (!this.reader || this.reader.isDestroyed()) {
      const ses = session.fromPartition("index-parser", { cache: false });
      ses.setPermissionRequestHandler((_w,_p,cb) => cb(false));
      const base = new URL("./", import.meta.url).href;
      if (!ses.protocol.isProtocolHandled("tessera-index"))
        ses.protocol.handle("tessera-index",req=>playing?.response(req)??new Response(null,{status:403}));
      ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !details.url.startsWith(base) && !details.url.startsWith("tessera-index://") }));
      const win = this.reader = new BrowserWindow({ show:false, webPreferences: { session:ses, sandbox:true,
        nodeIntegration:false, contextIsolation:true, backgroundThrottling:false, preload:asset("reader-preload.cjs") } });
      win.webContents.setWindowOpenHandler(() => ({ action:"deny" }));
      win.webContents.on("will-navigate", e => e.preventDefault());
      win.webContents.once("render-process-gone", () => { if (!win.isDestroyed()) win.destroy(); });
      try { await win.loadFile(asset("reader.html")); }
      catch { win.destroy(); throw new Error("本机提取器加载失败"); }
    }
    const win = this.reader;
    return new Promise<unknown>((resolve,reject) => {
      const timer = setTimeout(() => win.destroy(), timeout);
      const fail = () => { clearTimeout(timer); reject(new Error("解析超时或进程已退出")); };
      win.once("closed", fail);
      win.webContents.ipc.once("extracted", (event, data) => {
        clearTimeout(timer); win.off("closed", fail);
        if (event.senderFrame !== win.webContents.mainFrame || !data) fail();
        else resolve(data);
      });
      win.webContents.send("extract", { kind, bytes });
    });
  }
}
