// 本机语音识别（SenseVoice＋Silero VAD，docs/smart-index-design.md §20）：断句、声学特征、解码与时间戳。
// 只有数组运算，模型由调用方运行；不依赖 Electron 与 onnxruntime。输入都是 16 kHz 单声道、-1–1 的采样。

export const RATE = 16_000;
const WINDOW = 400, SHIFT = 160, FFT = 512, MELS = 80;
/** 低帧率拼接：每 6 帧取一次、每次连着 7 帧，所以输出的每一步是 60 毫秒。 */
const STACK = 7, STRIDE = 6;
export const STEP = STRIDE * SHIFT / RATE;
export const FEATURES = MELS * STACK;

const hamming = Float64Array.from({ length: WINDOW }, (_, i) => 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (WINDOW - 1)));
/** 每个梅尔滤波器的起始频点与权重（Kaldi 的算法，20 Hz 到 8 kHz）。 */
const bank = (() => {
  const mel = (hz: number) => 1127 * Math.log(1 + hz / 700), low = mel(20), gap = (mel(RATE / 2) - low) / (MELS + 1);
  return Array.from({ length: MELS }, (_, m) => {
    const left = low + m * gap, weights: number[] = [];
    let start = 0;
    for (let k = 0; k < FFT / 2; k++) {
      const at = mel(k * RATE / FFT);
      if (at <= left || at >= left + 2 * gap) continue;
      if (!weights.length) start = k;
      weights.push(at <= left + gap ? (at - left) / gap : (left + 2 * gap - at) / gap);
    }
    return { start, weights: Float64Array.from(weights) };
  });
})();
const cos = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos(2 * Math.PI * i / FFT));
const sin = Float64Array.from({ length: FFT / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / FFT));
const swap = Uint16Array.from({ length: FFT }, (_, i) => { let r = 0; for (let b = 1, v = i; b < FFT; b <<= 1, v >>= 1) r = r << 1 | v & 1; return r; });
function fft(re: Float64Array, im: Float64Array) {
  for (let size = 2; size <= FFT; size <<= 1) {
    const half = size >> 1, step = FFT / size;
    for (let i = 0; i < FFT; i += size) for (let j = 0, k = 0; j < half; j++, k += step) {
      const a = i + j, b = a + half, x = re[b] * cos[k] - im[b] * sin[k], y = re[b] * sin[k] + im[b] * cos[k];
      re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
    }
  }
}

/** 均值方差归一化的参数，写在模型文件末尾的说明里。 */
export type Norm = { shift: Float32Array; scale: Float32Array };
/** 从 ONNX 文件末尾读出一项说明：protobuf 的 {1: 名称, 2: 内容}。 */
export function metadata(tail: Buffer, name: string) {
  const key = Buffer.concat([Buffer.from([0x0a, name.length]), Buffer.from(name), Buffer.from([0x12])]);
  let at = tail.indexOf(key);
  if (at < 0) throw new Error("模型说明不正确");
  at += key.length;
  let length = 0;
  for (let shift = 0; ; shift += 7) { const byte = tail[at++]; length |= (byte & 127) << shift; if (!(byte & 128)) break; }
  return tail.subarray(at, at + length).toString();
}
export function norm(tail: Buffer): Norm {
  const read = (name: string) => Float32Array.from(metadata(tail, name).split(","), Number);
  const shift = read("neg_mean"), scale = read("inv_stddev");
  if (shift.length !== FEATURES || scale.length !== FEATURES || ![...shift, ...scale].every(Number.isFinite)) throw new Error("模型说明不正确");
  return { shift, scale };
}

/** 一段采样的声学特征：80 维对数梅尔谱，拼接后归一化。返回 [步数, 560]。 */
export function features(samples: Float32Array, { shift, scale }: Norm) {
  const frames = samples.length < WINDOW ? 0 : 1 + Math.floor((samples.length - WINDOW) / SHIFT);
  const mels = new Float32Array(frames * MELS), re = new Float64Array(FFT), im = new Float64Array(FFT), frame = new Float64Array(WINDOW);
  for (let f = 0; f < frames; f++) {
    let mean = 0;
    // 模型按 16 位整数的幅度训练。
    for (let i = 0; i < WINDOW; i++) mean += frame[i] = samples[f * SHIFT + i] * 32768;
    mean /= WINDOW;
    for (let i = 0; i < WINDOW; i++) frame[i] -= mean;
    for (let i = WINDOW - 1; i > 0; i--) frame[i] -= 0.97 * frame[i - 1];
    frame[0] *= 0.03;
    for (let i = 0; i < FFT; i++) { const s = swap[i]; re[i] = s < WINDOW ? frame[s] * hamming[s] : 0; im[i] = 0; }
    fft(re, im);
    for (let m = 0; m < MELS; m++) {
      const { start, weights } = bank[m];
      let energy = 0;
      for (let i = 0; i < weights.length; i++) { const k = start + i; energy += weights[i] * (re[k] * re[k] + im[k] * im[k]); }
      mels[f * MELS + m] = Math.log(Math.max(energy, 1.1920929e-7));
    }
  }
  const steps = Math.ceil(frames / STRIDE), out = new Float32Array(steps * FEATURES), before = (STACK - 1) / 2;
  for (let t = 0; t < steps; t++) for (let i = 0; i < STACK; i++) {
    const from = Math.min(frames - 1, Math.max(0, t * STRIDE + i - before)) * MELS, to = t * FEATURES + i * MELS;
    for (let m = 0; m < MELS; m++) out[to + m] = (mels[from + m] + shift[i * MELS + m]) * scale[i * MELS + m];
  }
  return { data: out, steps };
}

export type Speech = { text: string; second: number; duration: number };
/** 词表：每行「词 编号」，词里的 ▁ 表示前面有空格。 */
export function vocabulary(text: string) {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const at = line.lastIndexOf(" ");
    if (at > 0) out[Number(line.slice(at + 1))] = line.slice(0, at);
  }
  return out;
}
/**
 * 输出的前四步是语种、情绪、声音类型和格式标记，其余逐步取最可能的词，合并连续重复。
 * 判断为没有人声时返回空，音乐和噪声不会变成乱字。
 */
export function decodeSpeech(logits: Float32Array, steps: number, classes: number, words: string[]) {
  const pick = (t: number) => { let best = 0; for (let c = 1, at = t * classes; c < classes; c++) if (logits[at + c] > logits[at + best]) best = c; return best; };
  const tags = [0, 1, 2].map(t => words[pick(t)] ?? "");
  const items: { text: string; step: number }[] = [];
  if (tags[0] !== "<|nospeech|>") for (let t = 4, last = 0; t < steps; t++) {
    const best = pick(t);
    if (best && best !== last) { const word = words[best] ?? ""; if (word && !/^<.*>$/.test(word)) items.push({ text: word.replace(/▁/g, " "), step: t - 4 }); }
    last = best;
  }
  return { language: tags[0].replace(/[<|>]/g, ""), items };
}
/** 合并成带时间的句子：遇到句末标点、停顿或太长时断开。 */
export function phrases(items: { text: string; step: number }[], start: number): Speech[] {
  const out: (Speech & { end: number })[] = [];
  let open = false;
  for (const { text, step } of items) {
    const second = start + step * STEP, last = out.at(-1);
    const mark = /^[\s。！？.!?，,、；;：:]+$/.test(text);
    if (!open || !mark && last && (second - last.end > 1 || last.text.length >= 80 && (/[，,；;]$/.test(last.text) || text.startsWith(" ")) || last.text.length >= 160)) {
      if (mark) continue;
      out.push({ text: text.trimStart(), second, duration: 0, end: second + STEP }); open = true;
    } else if (last) { last.text += text; if (!mark) last.end = second + STEP; }
    if (/[。！？!?]$/.test(text) || text === ".") open = false;
  }
  return out.map(({ end, ...item }) => ({ ...item, text: item.text.trim(), duration: Math.max(STEP, end - item.second) })).filter(item => /[\p{L}\p{N}]/u.test(item.text));
}

/** VAD 每次看 32 毫秒。 */
export const VAD_FRAME = 512;
const PAD = 0.2, LONGEST = 20, SILENCE = 0.5, SHORTEST = 0.25;
type Clip = { samples: Float32Array; second: number };
/**
 * 断句：依次送入采样和对应的人声概率，得到一段段人声。只保留当前这一段，几小时的录音也不占内存。
 * 停顿半秒算一段结束；超过 20 秒时在最近一次停顿处断开，没有停顿就直接断开。
 */
export class Cutter {
  private kept: Float32Array[] = []; private keptAt = 0; private at = 0;
  private from = -1; private quiet = -1; private pause = -1;
  constructor(private emit: (clip: Clip) => void) {}
  push(frame: Float32Array, voice: number) {
    this.kept.push(frame);
    const now = this.at++, seconds = VAD_FRAME / RATE;
    if (voice >= 0.5) { if (this.from < 0) this.from = now; this.quiet = -1; }
    else if (voice < 0.35 && this.from >= 0) {
      if (this.quiet < 0) this.quiet = now;
      if ((now - this.quiet) * seconds >= 0.1) this.pause = this.quiet;
      if ((now - this.quiet) * seconds >= SILENCE) { this.cut(this.quiet); this.from = this.quiet = this.pause = -1; }
    }
    if (this.from >= 0 && (now - this.from + 1) * seconds >= LONGEST) {
      const end = this.pause > this.from + 2 / seconds ? this.pause : now + 1;
      this.cut(end); this.from = end; this.pause = -1;
      if (this.quiet >= 0) this.quiet = Math.max(this.quiet, end);
    }
    // 没有人声时只留下句首要补的一小段。
    if (this.from < 0) this.drop(this.at - Math.ceil(PAD / seconds));
  }
  end() { if (this.from >= 0) this.cut(this.quiet < 0 ? this.at : this.quiet); this.from = -1; this.kept = []; }
  private cut(end: number) {
    const seconds = VAD_FRAME / RATE, pad = Math.ceil(PAD / seconds);
    if ((end - this.from) * seconds >= SHORTEST) {
      const first = Math.max(this.keptAt, this.from - pad), last = Math.min(this.at, end + pad);
      const samples = new Float32Array((last - first) * VAD_FRAME);
      for (let i = first; i < last; i++) samples.set(this.kept[i - this.keptAt], (i - first) * VAD_FRAME);
      this.emit({ samples, second: first * seconds });
    }
    this.drop(end - pad);
  }
  private drop(to: number) { if (to > this.keptAt) { this.kept.splice(0, to - this.keptAt); this.keptAt = to; } }
}

export type Listen = {
  /** 一帧的人声概率。context 是上一帧末尾的 64 个采样，状态由调用方保存。 */
  voice: (frame: Float32Array) => Promise<number>;
  read: (data: Float32Array, steps: number) => Promise<{ data: Float32Array; steps: number; classes: number }>;
  norm: Norm; words: string[];
};
/** 识别一路音频：采样分批送入，凑够一段人声就识别，最后返回全部句子。 */
export class Transcriber {
  private items: Speech[] = []; private clips: Clip[] = []; private cutter = new Cutter(clip => this.clips.push(clip));
  private rest = new Float32Array(0);
  constructor(private model: Listen) {}
  async push(piece: Float32Array) {
    const data = new Float32Array(this.rest.length + piece.length);
    data.set(this.rest); data.set(piece, this.rest.length);
    let at = 0;
    for (; at + VAD_FRAME <= data.length; at += VAD_FRAME) {
      const frame = data.slice(at, at + VAD_FRAME);
      this.cutter.push(frame, await this.model.voice(frame));
      if (this.clips.length) await this.work();
    }
    this.rest = data.slice(at);
  }
  async end() {
    if (this.rest.length) await this.push(new Float32Array(VAD_FRAME - this.rest.length));
    this.cutter.end();
    await this.work();
    return this.items;
  }
  private async work() {
    const { norm, words, read } = this.model;
    for (const clip of this.clips.splice(0)) {
      const { data, steps } = features(clip.samples, norm);
      if (!steps) continue;
      const out = await read(data, steps);
      if (out.classes !== words.length) throw new Error("模型词表不正确");
      this.items.push(...phrases(decodeSpeech(out.data, out.steps, out.classes, words).items, clip.second));
    }
  }
}
