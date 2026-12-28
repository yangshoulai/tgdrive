import fs from "node:fs";
import { CLIP, MEANING, OCR, RERANK, SPEECH, verifyModel, type ModelSet } from "./models.js";
import { cause } from "./log.js";
import { Unigram } from "./unigram.js";
import { characters, recognize, type Pixels } from "./ocr.js";
import { FEATURES, RATE, Transcriber, VAD_FRAME, norm, vocabulary, type Listen } from "./speech.js";
import type { InferenceSession } from "onnxruntime-node";

// 中文 BERT 基础分词与 WordPiece。保留首尾特殊标记。图文编码器固定 52 个标记（不足补零），含义模型按实际长度，最多 512。
export function tokenize(input: string, vocab: Map<string, number>, max = 52, pad = true) {
  const text = input.normalize("NFD").toLowerCase().replace(/\p{Mn}/gu, "")
    .replace(/[\p{Script=Han}\p{P}\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/gu, " $& ");
  const words: number[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const pieces: number[] = [];
    let begin = 0;
    while (begin < word.length) {
      let end = word.length, id: number | undefined;
      while (begin < end) {
        id = vocab.get((begin ? "##" : "") + word.slice(begin, end));
        if (id !== undefined) break;
        end--;
      }
      if (id === undefined) { pieces.length = 0; break; }
      pieces.push(id); begin = end;
    }
    words.push(...(pieces.length ? pieces : [vocab.get("[UNK]")!]));
    if (words.length >= max - 2) break;
  }
  const tokens = [vocab.get("[CLS]")!, ...words.slice(0, max - 2), vocab.get("[SEP]")!];
  const ids = new BigInt64Array(pad ? max : tokens.length), mask = new BigInt64Array(ids.length);
  ids.set(tokens.map(BigInt)); mask.fill(1n, 0, tokens.length);
  return { ids, mask };
}

/** 各套模型的目录。 */
export type ModelDirs = { clip: string; meaning?: string; ocr?: string; speech?: string; rerank?: string };

/** 每个模型各自常驻，闲置一段时间后释放；分析图片时搜索文字不会互相卸载模型。 */
export class Encoder {
  private sessions = new Map<string, { session: Promise<InferenceSession>; timer?: NodeJS.Timeout }>();
  private vocab?: Map<string, number>;
  constructor(private dirs: ModelDirs, private threads: number, private idleMs = 90_000) {}
  private async session(set: ModelSet, dir = "", name: string, threads = this.threads) {
    const ort = await import("onnxruntime-node"), key = set.folder + "/" + name;
    let entry = this.sessions.get(key);
    if (!entry) {
      // 日志只留错误：文字识别模型每种新尺寸都会打印一条内存规划提示。
      entry = { session: verifyModel(dir, name, undefined, set).then(file => ort.InferenceSession.create(file,
        // 图片和语音每次的尺寸都不同，留着用过的内存块只会越积越多。
        { executionProviders: ["cpu"], intraOpNumThreads: threads, interOpNumThreads: 1, logSeverityLevel: 3, ...(set === OCR || set === SPEECH ? { enableCpuMemArena: false, enableMemPattern: false } : {}) })) };
      entry.session.catch(() => { if (this.sessions.get(key) === entry) this.sessions.delete(key); });
      this.sessions.set(key, entry);
    }
    clearTimeout(entry.timer);
    const held = entry;
    held.timer = setTimeout(() => {
      if (this.sessions.get(key) !== held) return;
      this.sessions.delete(key);
      void held.session.then(s => s.release()).catch(() => undefined);
    }, this.idleMs);
    held.timer.unref?.();
    return { ort, session: await entry.session };
  }
  /** 两套模型用同一份 BERT 中文词表，各自目录里都有一份。 */
  private async words(dir: string, set: typeof CLIP) {
    return this.vocab ??= new Map(fs.readFileSync(await verifyModel(dir, "vocab.txt", undefined, set), "utf8").split(/\r?\n/).map((t, i) => [t, i]));
  }
  /** 一段文字的含义向量：取 [CLS] 位置的输出再归一化（模型说明的用法），查询与正文用同样的方式。 */
  async meaning(input: string) {
    const { ort, session } = await this.session(MEANING, this.dirs.meaning, "meaning.onnx");
    const { ids, mask } = tokenize(input, await this.words(this.dirs.meaning ?? "", MEANING), 512, false), shape = [1, ids.length];
    const result = await session.run({ input_ids: new ort.Tensor("int64", ids, shape), attention_mask: new ort.Tensor("int64", mask, shape),
      token_type_ids: new ort.Tensor("int64", new BigInt64Array(ids.length), shape) });
    return unit((result.last_hidden_state.data as Float32Array).slice(0, 512));
  }
  private pairs?: Promise<Unigram>;
  /** 每段文字与问题的相关程度，0–1。逐段计算，不补齐长度，短片段更快。 */
  async rerank(query: string, texts: string[]) {
    const dir = this.dirs.rerank ?? "", { ort, session } = await this.session(RERANK, dir, "rerank.onnx");
    const words = await (this.pairs ??= verifyModel(dir, "tokenizer.json", undefined, RERANK).then(file => new Unigram(fs.readFileSync(file, "utf8"))));
    const out: number[] = [];
    for (const text of texts) {
      const ids = words.pair(query, text, 512), shape = [1, ids.length];
      const result = await session.run({ input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), shape), attention_mask: new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape) });
      const value = (result[session.outputNames[0]].data as Float32Array)[0];
      if (!Number.isFinite(value)) throw new Error("特征无效");
      out.push(1 / (1 + Math.exp(-value)));
    }
    return out;
  }
  async run(input: string | Uint8Array) {
    let result: InferenceSession.OnnxValueMapType, outputs: readonly string[];
    if (typeof input === "string") {
      const { ort, session } = await this.session(CLIP, this.dirs.clip, "text.onnx");
      const { ids, mask } = tokenize(input, await this.words(this.dirs.clip, CLIP));
      result = await session.run({ input_ids: new ort.Tensor("int64", ids, [1, 52]), attention_mask: new ort.Tensor("int64", mask, [1, 52]) });
      outputs = session.outputNames;
    } else {
      const n = 224 * 224;
      if (input.length !== n * 4) throw new Error("像素尺寸不符");
      const { ort, session } = await this.session(CLIP, this.dirs.clip, "vision.onnx");
      const data = new Float32Array(n * 3);
      const mean = [.48145466, .4578275, .40821073], std = [.26862954, .26130258, .27577711];
      for (let k = 0; k < 3; k++) for (let i = 0; i < n; i++) data[k*n+i] = (input[i*4+k]/255 - mean[k])/std[k];
      result = await session.run({ pixel_values: new ort.Tensor("float32", data, [1, 3, 224, 224]) });
      outputs = session.outputNames;
    }
    return unit(result[outputs[0]].data as Float32Array);
  }
  private letters?: string[];
  /** 识别一张图里的文字。 */
  async text(image: Pixels) {
    if (image.data.length !== image.width * image.height * 4) throw new Error("像素尺寸不符");
    const dir = this.dirs.ocr ?? "", words = this.letters ??= characters(fs.readFileSync(await verifyModel(dir, "words.yml", undefined, OCR), "utf8"));
    const use = (name: string) => async (data: Float32Array, dims: number[]) => {
      const { ort, session } = await this.session(OCR, dir, name);
      const out = (await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", data, dims) }))[session.outputNames[0]];
      return { data: out.data as Float32Array, dims: out.dims };
    };
    return recognize(image, use("det.onnx"), use("rec.onnx"), words);
  }
  private spoken?: Pick<Listen, "norm" | "words">;
  /** 开始识别一路音频。断句模型逐帧带着状态运行，每路各有一份。 */
  async listener() {
    const dir = this.dirs.speech ?? "";
    if (!this.spoken) {
      const file = await verifyModel(dir, "speech.onnx", undefined, SPEECH), tail = Buffer.alloc(64 * 1024), fd = fs.openSync(file, "r");
      try { fs.readSync(fd, tail, 0, tail.length, fs.fstatSync(fd).size - tail.length); } finally { fs.closeSync(fd); }
      this.spoken = { norm: norm(tail), words: vocabulary(fs.readFileSync(await verifyModel(dir, "tokens.txt", undefined, SPEECH), "utf8")) };
    }
    const { ort } = await this.session(SPEECH, dir, "vad.onnx", 1);
    const context = 64, input = new Float32Array(context + VAD_FRAME), rate = new ort.Tensor("int64", BigInt64Array.of(BigInt(RATE)), []);
    let state: InferenceSession.OnnxValueMapType[string] = new ort.Tensor("float32", new Float32Array(256), [2, 1, 128]);
    const voice: Listen["voice"] = async frame => {
      const { session } = await this.session(SPEECH, dir, "vad.onnx", 1);
      input.copyWithin(0, VAD_FRAME); input.set(frame, context);
      const out = await session.run({ input: new ort.Tensor("float32", input, [1, input.length]), state, sr: rate });
      state = out.stateN;
      return (out.output.data as Float32Array)[0];
    };
    const read: Listen["read"] = async (data, steps) => {
      const { session } = await this.session(SPEECH, dir, "speech.onnx"), one = (value: number) => new ort.Tensor("int32", Int32Array.of(value), [1]);
      // 语种 0 表示自动判断；14 表示输出数字与标点。
      const out = (await session.run({ x: new ort.Tensor("float32", data, [1, steps, FEATURES]), x_length: one(steps), language: one(0), text_norm: one(14) }))[session.outputNames[0]];
      return { data: out.data as Float32Array, steps: out.dims[1], classes: out.dims[2] };
    };
    return new Transcriber({ voice, read, ...this.spoken });
  }
}
function unit(vec: Float32Array) {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const norm = Math.sqrt(sum);
  if (vec.length !== 512 || !Number.isFinite(norm) || norm <= 0) throw new Error("特征无效");
  return vec.map(v => v / norm);
}

/** 一个问题和要打分的几段文字。 */
export type Rerank = { query: string; texts: string[] };
export type Ask = { kind: "clip"; input: string | Uint8Array } | { kind: "meaning"; input: string } | { kind: "ocr"; input: Pixels } | { kind: "rerank"; input: Rerank }
  /** 一路音频：先送采样，最后一条不带采样，返回全部句子。 */
  | { kind: "speech"; stream: number; samples?: Float32Array };

// 请求带编号：搜索的文字编码与后台的分析可以同时进行，回复按编号对应。
if (process.parentPort) {
  const encoder = new Encoder(JSON.parse(process.argv[2]) as ModelDirs, Number(process.argv[3]));
  let listening: { stream: number; work: Promise<Transcriber> } | undefined;
  const answer = async (ask: Ask) => {
    switch (ask.kind) {
      case "clip": return encoder.run(ask.input);
      case "meaning": return encoder.meaning(ask.input);
      case "ocr": return encoder.text(ask.input);
      case "rerank": return encoder.rerank(ask.input.query, ask.input.texts);
      case "speech": {
        // 后台分析逐个文件进行，同时只有一路；换了编号说明上一路已经放弃。
        if (listening?.stream !== ask.stream) listening = { stream: ask.stream, work: encoder.listener() };
        const work = await listening.work;
        if (ask.samples) return work.push(ask.samples);
        listening = undefined;
        return work.end();
      }
    }
  };
  process.parentPort.on("message", async ({ data }) => {
    const { id, ask } = data as { id: number; ask: Ask };
    try { process.parentPort.postMessage({ id, ok: true, value: await answer(ask) }); }
    catch (error) { process.parentPort.postMessage({ id, ok: false, reason: cause(error) }); }
  });
}
