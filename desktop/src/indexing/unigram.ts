// XLM-RoBERTa 系模型（重排、多语言含义）用的 SentencePiece Unigram 分词（docs/smart-index-design.md §39）。
// 读模型自带的 tokenizer.json，不依赖其他分词库；与官方分词对照过 2,689 段中文：13 段不同，
// 都只差行尾空白或控制字符处的一个空格标记。
type Json = { model: { type: string; vocab: [string, number][]; unk_id: number } };
const BOS = 0, EOS = 2, SPACE = "▁";

export class Unigram {
  private readonly ids = new Map<string, number>();
  private readonly scores: Float32Array;
  private readonly unknown: number;
  private readonly longest: number;
  private readonly floor: number;
  constructor(json: string) {
    const { model } = JSON.parse(json) as Json;
    if (model?.type !== "Unigram" || !Array.isArray(model.vocab)) throw new Error("分词表格式不正确");
    this.unknown = model.unk_id;
    this.scores = new Float32Array(model.vocab.length);
    let longest = 0, floor = 0;
    model.vocab.forEach(([piece, score], id) => {
      // 前几个是控制符号，正文里出现同样的写法时不能当成控制符号。
      if (id > 3) { this.ids.set(piece, id); longest = Math.max(longest, piece.length); }
      this.scores[id] = score; floor = Math.min(floor, score);
    });
    this.longest = Math.min(longest, 64); this.floor = floor - 10;
  }
  /** 一段文字的编号，不含首尾标记。 */
  pieces(input: string): number[] {
    // 换行、制表符按空格处理，去掉其余控制字符与零宽字符。
    // 全角波浪号「～」在原实现里不转成半角。
    const text = input.split("～").map(part => part.normalize("NFKC")).join("～").replace(/[\t\n\r\u2028\u2029]/g, " ").replace(/[\p{Cc}\u200b-\u200f\u2060\ufeff\u00ad]/gu, "").replace(/ {2,}/g, " ").trim();
    if (!text) return [];
    const out: number[] = [];
    for (const word of text.split(" ")) this.word(SPACE + word, out);
    return out;
  }
  /** 维特比：取总分最高的切法。不认识的字各算一个未知标记，相邻的合并成一个。 */
  private word(text: string, out: number[]) {
    const n = text.length, best = new Float64Array(n + 1).fill(-Infinity), from = new Int32Array(n + 1), id = new Int32Array(n + 1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      const wide = text.codePointAt(i)! > 0xffff ? 2 : 1;
      let single = false;
      for (let end = i + 1; end <= Math.min(n, i + this.longest); end++) {
        const found = this.ids.get(text.slice(i, end));
        if (found === undefined) continue;
        if (end === i + wide) single = true;
        const score = best[i] + this.scores[found];
        if (score > best[end]) { best[end] = score; from[end] = i; id[end] = found; }
      }
      if (!single && best[i] + this.floor > best[i + wide]) { best[i + wide] = best[i] + this.floor; from[i + wide] = i; id[i + wide] = this.unknown; }
    }
    const word: number[] = [];
    for (let i = n; i > 0; i = from[i]) if (!(id[i] === this.unknown && word.at(-1) === this.unknown)) word.push(id[i]);
    out.push(...word.reverse());
  }
  single(text: string, max: number) { return [BOS, ...this.pieces(text).slice(0, max - 2), EOS]; }
  /** 问题与片段成对输入：<s> 问题 </s></s> 片段 </s>。超长时只截片段。 */
  pair(query: string, text: string, max: number) {
    const a = this.pieces(query).slice(0, max >> 1), b = this.pieces(text).slice(0, max - a.length - 4);
    return [BOS, ...a, EOS, EOS, ...b, EOS];
  }
}
