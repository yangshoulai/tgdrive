import fs from "node:fs";
import { CLIP, MEANING, verifyModel } from "./models.js";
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

/** 图文两个编码器各自常驻，闲置一段时间后释放；分析图片时搜索文字不会互相卸载模型。 */
export class Encoder {
  private sessions = new Map<string, { session: Promise<InferenceSession>; timer?: NodeJS.Timeout }>();
  private vocab?: Map<string, number>;
  constructor(private dir: string, private threads: number, private idleMs = 90_000, private meaningDir = "") {}
  private async session(name: "text.onnx" | "vision.onnx" | "meaning.onnx") {
    const ort = await import("onnxruntime-node");
    let entry = this.sessions.get(name);
    if (!entry) {
      entry = { session: (name === "meaning.onnx" ? verifyModel(this.meaningDir, name, undefined, MEANING) : verifyModel(this.dir, name, undefined, CLIP)).then(file => ort.InferenceSession.create(file,
        { executionProviders: ["cpu"], intraOpNumThreads: this.threads, interOpNumThreads: 1 })) };
      entry.session.catch(() => { if (this.sessions.get(name) === entry) this.sessions.delete(name); });
      this.sessions.set(name, entry);
    }
    clearTimeout(entry.timer);
    const held = entry;
    held.timer = setTimeout(() => {
      if (this.sessions.get(name) !== held) return;
      this.sessions.delete(name);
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
    const { ort, session } = await this.session("meaning.onnx");
    const { ids, mask } = tokenize(input, await this.words(this.meaningDir, MEANING), 512, false), shape = [1, ids.length];
    const result = await session.run({ input_ids: new ort.Tensor("int64", ids, shape), attention_mask: new ort.Tensor("int64", mask, shape),
      token_type_ids: new ort.Tensor("int64", new BigInt64Array(ids.length), shape) });
    return unit((result.last_hidden_state.data as Float32Array).slice(0, 512));
  }
  async run(input: string | Uint8Array) {
    let result: InferenceSession.OnnxValueMapType, outputs: readonly string[];
    if (typeof input === "string") {
      const { ort, session } = await this.session("text.onnx");
      const { ids, mask } = tokenize(input, await this.words(this.dir, CLIP));
      result = await session.run({ input_ids: new ort.Tensor("int64", ids, [1, 52]), attention_mask: new ort.Tensor("int64", mask, [1, 52]) });
      outputs = session.outputNames;
    } else {
      const n = 224 * 224;
      if (input.length !== n * 4) throw new Error("像素尺寸不符");
      const { ort, session } = await this.session("vision.onnx");
      const data = new Float32Array(n * 3);
      const mean = [.48145466, .4578275, .40821073], std = [.26862954, .26130258, .27577711];
      for (let k = 0; k < 3; k++) for (let i = 0; i < n; i++) data[k*n+i] = (input[i*4+k]/255 - mean[k])/std[k];
      result = await session.run({ pixel_values: new ort.Tensor("float32", data, [1, 3, 224, 224]) });
      outputs = session.outputNames;
    }
    return unit(result[outputs[0]].data as Float32Array);
  }
}
function unit(vec: Float32Array) {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const norm = Math.sqrt(sum);
  if (vec.length !== 512 || !Number.isFinite(norm) || norm <= 0) throw new Error("特征无效");
  return vec.map(v => v / norm);
}

// 请求带编号：搜索的文字编码与后台的图像编码可以同时进行，回复按编号对应。
if (process.parentPort) {
  const encoder = new Encoder(process.argv[2], Number(process.argv[3]), undefined, process.argv[4]);
  process.parentPort.on("message", async ({ data }) => {
    const { id, input, meaning } = data as { id: number; input: string | Uint8Array; meaning?: boolean };
    try { process.parentPort.postMessage({ id, vec: await (meaning ? encoder.meaning(input as string) : encoder.run(input)) }); }
    catch { process.parentPort.postMessage({ id, vec: null }); }
  });
}
