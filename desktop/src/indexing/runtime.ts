import { app, BrowserWindow, session, utilityProcess, type UtilityProcess } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VideoSource } from "./video-source.js";
import { cause, type IndexLog } from "./log.js";
import { ModelFiles, OCR, SPEECH } from "./models.js";
import type { Ask, ModelDirs, Rerank } from "./inference.js";
import type { Pixels } from "./ocr.js";
import type { Speech } from "./speech.js";
import { RECOGNIZER } from "../resource-usage.js";
const asset = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const UNSUPPORTED = { unsupported: true } as const;
/** 正在读取的来源，按地址查找。协议处理器随解析分区常驻、只注册一次（重复注册会抛错），解析窗口和 Runtime 重建后继续从这里取。 */
const sources = new Map<string, VideoSource>();
/** 本机的几套模型。没有安装文字识别模型时，macOS 改用系统自带的识别。 */
export type Models = { clip: ModelFiles; meaning?: ModelFiles; ocr?: ModelFiles; speech?: ModelFiles; rerank?: ModelFiles };
/** 识别结果是哪个引擎给出的：装上模型后，系统识别过的文件会重新识别。 */
export const ENGINES = { ocr: OCR.folder, speech: SPEECH.folder };
type Input = Uint8Array | string | Rerank | number | { source: VideoSource; done?: number[]; pages?: number[]; resume?: unknown } | { bytes: Uint8Array; pages?: number[]; resume?: unknown };
/** 分批交回文字的文档格式：结果带 next 时用 more 接着取。 */
export const DOCUMENTS = new Set<string>(["pdf", "document", "spreadsheet", "presentation", "epub", "snapshot", "archive"]);

/**
 * 推理和非可信文件解码各自隔离。
 * - 后台队列：解析、OCR、语音、视频采样和图像编码串行执行，一次只有一个请求持有临时像素。
 * - 交互通道：检索的文字编码直接交给推理进程，不排在后台分析之后。
 */
export class Runtime {
  private reader?: BrowserWindow;
  /** 正在分批读取的文档，读完或换下一份时关闭来源。 */
  private reading?: { id: number; source?: VideoSource };
  private children = new Set<ChildProcess>();
  private child?: UtilityProcess;
  private threads = 0;
  private requests = new Map<number, (answer: { ok: boolean; value?: unknown }) => void>();
  /** 正在执行的后台步骤，进程意外退出时用来说明停在哪里。 */
  private step = "";
  private nextId = 0;
  private idle?: NodeJS.Timeout;
  private pending = Promise.resolve();
  private epoch = 0;
  constructor(readonly models: Models, private log: IndexLog = () => undefined) {}
  close() {
    this.epoch++;
    this.finishReading();
    for (const child of this.children) child.kill();
    this.children.clear();
    clearTimeout(this.idle);
    this.child?.kill(); this.child = undefined;
    for (const done of this.requests.values()) done({ ok: false });
    this.requests.clear();
    this.reader?.destroy(); this.reader = undefined;
  }
  private finishReading() {
    const source = this.reading?.source;
    this.reading = undefined;
    if (source) { sources.delete(source.url); source.close(); }
  }
  /** 接着读下一批。解析窗口已经换过时按中断处理，由调用方从保存的位置重新开始。 */
  more(id: number) { return this.run("next", id, 0); }
  /** 不再读下去。 */
  leave(id: number) {
    if (this.reading?.id !== id) return;
    this.finishReading();
    this.reader?.webContents.send("extract", { kind: "close" });
  }
  /** 手动释放内存：没有任务时关掉识别进程和解析窗口，下次用到再启动。返回是否关掉了什么。 */
  release() {
    if (this.requests.size || this.active || this.speaking || !this.child && !this.reader) return false;
    this.close();
    return true;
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
    // 查找时等着用，同样不排在后台分析后面。
    if (kind === "rerank") {
      this.touch();
      return this.ask({ kind, input: input as Rerank }, threads, epoch, 20_000);
    }
    const task = this.pending.then(async () => {
      if (epoch !== this.epoch) throw new Error("已停止");
      clearTimeout(this.idle);
      this.active++; this.step = kind;
      try {
        if (kind === "ocr") return await this.ocr(input as Uint8Array | { source: VideoSource }, threads, epoch);
        if (kind === "next") {
          if (this.reading?.id !== input) throw new Error("解析中断");
          const value = await this.decode(kind, input, 180_000);
          if (epoch !== this.epoch) throw new Error("已停止");
          return this.batch(value, this.reading?.source);
        }
        if (typeof input === "object" && "source" in input) {
          const { source } = input;
          sources.set(source.url, source);
          let kept = false;
          try {
            if (DOCUMENTS.has(kind)) this.finishReading();
            const value = await this.decode(kind, { url: source.url, size: source.size, done: input.done ?? [], pages: input.pages, resume: input.resume }, kind.startsWith("video") ? 45_000 : 180_000);
            if (DOCUMENTS.has(kind)) { const result = this.batch(value, source); kept = this.reading?.source === source; return result; }
            // 副本读到一半被清理不是文件的问题，按失败重试，不记成不支持。
            if ((value as { unread?: boolean })?.unread) throw new Error("本机副本已变化");
            return kind === "image" && value instanceof Uint8Array ? await this.embed(value, threads, epoch) : value;
          }
          finally { if (!kept) { sources.delete(source.url); source.close(); } }
        }
        if (DOCUMENTS.has(kind)) this.finishReading();
        const value = await this.decode(kind, input as Uint8Array | { bytes: Uint8Array; pages?: number[] }, kind === "pdf-pages" ? 180_000 : 60_000);
        if (epoch !== this.epoch || !value) throw new Error("无法解码");
        if (DOCUMENTS.has(kind)) return this.batch(value);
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

  /** 记下还没读完的文档；来源要留到最后一批。 */
  private batch(value: unknown, source?: VideoSource) {
    const next = (value as { next?: number })?.next;
    if (!next) this.finishReading(); else if (this.reading?.id !== next) this.reading = { id: next, source };
    if ((value as { unread?: boolean })?.unread) throw new Error("本机副本已变化");
    return value;
  }
  private async embed(input: string | Uint8Array, threads: number, epoch: number, meaning = false) {
    const vec = await this.ask(meaning ? { kind: "meaning", input: input as string } : { kind: "clip", input }, threads, epoch);
    if (vec instanceof Float32Array && vec.length === 512 && vec.every(Number.isFinite)) return vec;
    throw new Error("本机模型暂不可用");
  }

  /** 图片文字识别。装了模型就用模型；浏览器解不了的格式（HEIC）和没装模型时，macOS 用系统识别。 */
  private async ocr(input: Uint8Array | { source: VideoSource }, threads: number, epoch: number) {
    const engine = this.models.ocr?.status().ready ? ENGINES.ocr : undefined, source = "source" in input ? input.source : undefined;
    if (source) sources.set(source.url, source);
    try {
      if (engine) {
        const image = await this.decode("pixels", source ? { url: source.url, size: source.size } : input as Uint8Array) as Pixels & { unsupported?: boolean; unread?: boolean };
        if (epoch !== this.epoch) throw new Error("已停止");
        if (image.unread) throw new Error("本机副本已变化");
        if (!image.unsupported) return { items: await this.ask({ kind: "ocr", input: image }, threads, epoch, 300_000), engine, megapixels: Math.round(image.width * image.height / 1e5) / 10 };
      }
      if (process.platform !== "darwin") return { ...UNSUPPORTED, engine };
      const bytes = source ? await source.bytes() : input as Uint8Array;
      if (!bytes) throw new Error("本机副本已变化");
      return { ...await this.helper("tessera-ocr", bytes, 30_000) as object, engine };
    } finally { if (source) { sources.delete(source.url); source.close(); } }
  }

  /** 识别一路音频，与其他后台分析排在同一个队列里。feed 逐批送入采样，返回 null 表示中途让路。 */
  listen<T>(threads: number, feed: (listen: (samples: Float32Array) => Promise<void>) => Promise<T | null>): Promise<{ items: Speech[]; fed: T } | null> {
    const epoch = this.epoch, stream = ++this.nextId;
    const task = this.pending.then(async () => {
      if (epoch !== this.epoch) throw new Error("已停止");
      clearTimeout(this.idle);
      this.active++; this.speaking = true; this.step = "speech";
      try {
        const fed = await feed(async samples => { await this.ask({ kind: "speech", stream, samples }, threads, epoch, 180_000); });
        return fed === null ? null : { items: await this.ask({ kind: "speech", stream }, threads, epoch, 180_000) as Speech[], fed };
      } finally {
        this.active--; this.speaking = false;
        if (this.epoch === epoch) this.touch();
      }
    });
    this.pending = task.then(() => undefined, () => undefined);
    return task;
  }
  /** 音频正在分批送入：两批之间没有请求，也不能因为线程数不同重启推理进程。 */
  private speaking = false;

  /** 向推理进程发一个请求。 */
  private ask(ask: Ask, threads: number, epoch: number, timeout = 60_000) {
    if (!this.models[ask.kind]?.status().ready) return Promise.reject(new Error("请下载并校验模型"));
    if (epoch !== this.epoch) return Promise.reject(new Error("已停止"));
    // threads 为 0 时沿用正在运行的进程（播放采样），避免来回重启、重新载入几百兆的模型。
    if (!this.child || threads && this.threads !== threads && !this.requests.size && !this.speaking) {
      this.child?.kill();
      this.threads = threads ||= 2;
      const { clip, meaning, ocr, speech, rerank } = this.models;
      const dirs: ModelDirs = { clip: clip.dir, meaning: meaning?.dir, ocr: ocr?.dir, speech: speech?.dir, rerank: rerank?.dir };
      const child = this.child = utilityProcess.fork(asset("inference.js"), [JSON.stringify(dirs), String(threads)],
        { serviceName: RECOGNIZER, stdio: "ignore" });
      child.on("message", (message: { id: number; ok: boolean; value?: unknown; reason?: string }) => {
        const done = this.requests.get(message?.id);
        this.requests.delete(message?.id);
        if (message && !message.ok) this.log("warn", "识别出错", { step: this.step, reason: message.reason });
        done?.(message);
      });
      child.once("exit", code => {
        // 自己关闭的进程已经不是当前进程，这里只会是意外退出。
        if (this.child !== child) return;
        this.log("warn", "识别进程意外退出", { code, step: this.active ? this.step : "空闲或查询", waiting: this.requests.size });
        this.child = undefined;
        for (const done of this.requests.values()) done({ ok: false });
        this.requests.clear();
      });
    }
    const child = this.child, id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { this.requests.delete(id); this.log("warn", "识别超时", { step: ask.kind, ms: timeout }); reject(new Error("本机模型暂不可用")); }, timeout);
      this.requests.set(id, ({ ok, value }) => {
        clearTimeout(timer);
        if (epoch !== this.epoch) reject(new Error("已停止"));
        else if (ok) resolve(value);
        else reject(new Error("本机模型暂不可用"));
      });
      child.postMessage({ id, ask });
    });
  }

  /** macOS 本机文字识别小程序。其他平台或未打包时返回不支持，不算失败。 */
  private async helper(name: string, input: Uint8Array, timeout: number, thumbnail = false): Promise<unknown> {
    const development = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../vendor/ocr", `mac-${process.arch}`, name);
    const binary = app.isPackaged ? path.join(process.resourcesPath, "ocr", name) : development;
    if (process.platform !== "darwin" || !fs.existsSync(binary)) return UNSUPPORTED;
    const child = spawn(binary, thumbnail ? ["--thumbnail"] : [], { stdio: ["pipe", "pipe", "ignore"] });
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
        if (code !== 0) { if (child.signalCode !== "SIGTERM") this.log("warn", "系统识别程序出错", { code, signal: child.signalCode }); return reject(new Error("本机识别失败")); }
        if (thumbnail) { resolve(Buffer.concat(chunks)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { reject(new Error("本机识别返回无效")); }
      });
      child.stdin.on("error", () => undefined);
      // 只包一层视图交给管道，不复制原件。
      child.stdin.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
    });
  }

  private async decode(kind: string, bytes: number | Uint8Array | { url: string; size: number; done?: number[]; pages?: number[]; resume?: unknown } | { bytes: Uint8Array; pages?: number[]; resume?: unknown }, timeout = 45_000) {
    if (!this.reader || this.reader.isDestroyed()) {
      const ses = session.fromPartition("index-parser", { cache: false });
      ses.setPermissionRequestHandler((_w,_p,cb) => cb(false));
      const base = new URL("./", import.meta.url).href;
      if (!ses.protocol.isProtocolHandled("tessera-index"))
        ses.protocol.handle("tessera-index",req=>sources.get(req.url)?.response(req)??new Response(null,{status:403}));
      ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !details.url.startsWith(base) && !details.url.startsWith("tessera-index://") }));
      const win = this.reader = new BrowserWindow({ show:false, webPreferences: { session:ses, sandbox:true,
        nodeIntegration:false, contextIsolation:true, backgroundThrottling:false, preload:asset("reader-preload.cjs") } });
      win.webContents.setWindowOpenHandler(() => ({ action:"deny" }));
      win.webContents.on("will-navigate", e => e.preventDefault());
      win.once("closed", () => { if (this.reader === win) { this.reader = undefined; this.finishReading(); } });
      win.webContents.once("render-process-gone", (_event, details) => { this.log("warn", "解析窗口意外退出", { reason: details.reason, code: details.exitCode, step: this.step }); if (!win.isDestroyed()) win.destroy(); });
      try { await win.loadFile(asset("reader.html")); }
      catch (error) { win.destroy(); this.log("warn", "解析窗口打不开", { reason: cause(error) }); throw new Error("本机提取器加载失败"); }
    }
    const win = this.reader;
    return new Promise<unknown>((resolve,reject) => {
      const timer = setTimeout(() => { this.log("warn", "解析超时", { step: kind, ms: timeout }); win.destroy(); }, timeout);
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
