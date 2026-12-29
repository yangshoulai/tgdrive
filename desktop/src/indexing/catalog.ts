// 本机智能索引的加密目录（docs/smart-index-design.md §13.5）。
//
// - files：一行对应一个路径。路径只以 HMAC 出现，文件元信息与人工标签加密保存。
// - contents：一份内容（来源 Blob + ETag + 大小 + 类型）。改名、复制只多一行 files，不重复分析。
// - parked：已移到回收站的文件。不参与检索，只留住分析结果和标签，还原后直接续用；永久删除后清掉。
// - results：每份内容每个分析器一行（正文、OCR、图像特征、视频画面、语音、字幕歌词），各自记录版本、状态和重试时间。
//   选项或分析器版本变化时只重算对应的一项，其他结果保留。
// - volumes：很长的文档（见 Long）分卷保存的文字，每卷各自压缩、加密，并带一个二元组过滤表。读一批存一批，中断后接着读；查找时只解密可能命中的几卷。
// - grams：正文的二元组倒排表。键是带密钥的 48 位散列，用来缩小候选，命中后再解密原文逐字核对。
// - vectors：图像与视频画面的 int8 量化向量，查询时整体常驻在工作线程内存里。
import { ALIKE, CLEAR, LIKELY, MAYBE, TYPICAL, direction, likeness } from "./picture-match.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, createHmac, createSecretKey, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { TierKeys } from "../engine/crypto.js";
import { PictureGroups } from "./collections.js";
import { normalPath } from "../assistant-access.js";
import { NEAR, NEAR_GAP, RELATED, RELATED_GAP, blend, blocks, chunks, expand, fetchLimit, fuse, inside, mergePages, normalize, plain, rank, refine, RERANK_EXTRA, RERANK_POOL, withColumns, withHeaders, withSections, position, SPAN, type Base, type Block, type Carry, type Passage, type Range, type Volumes } from "./knowledge.js";

export type Kind = "image" | "text" | "pdf" | "epub" | "snapshot" | "archive" | "document" | "spreadsheet" | "presentation" | "audio" | "video";
export type Source = { key: string; etag: string; size: number; kind: Kind; source: string; grid?: string | null;
  media: Record<string, string | number>; assets: { id: string; kind: "lyrics" | "subtitle"; size: number; etag: string }[];
  /** 视频内置的文字字幕轨序号；parsing 表示服务器还没读完标签，稍后再核对。 */
  tracks?: number[]; parsing?: boolean;
  /** 修改时间（秒），只用于排序和按时间筛选，不参与版本判断。旧服务器没有。 */
  modified?: number };
export type Part = { text: string; chapter?:number; entry?:string; rect?:{x:number;y:number;w:number;h:number;confidence?:number}; page?: number; line?: number; second?: number; track?: string };
export type Policy = { roots: string[]; exclude: string[]; kinds: Kind[]; threads: number; assets: boolean;
  playback?:boolean; localVideo?:boolean; ocr?:boolean; speech?:boolean; offline: boolean; battery: boolean; cap: number };
export type State = "ready" | "partial" | "waiting" | "failed" | "unsupported" | "large" | "model";
export type Analyzer = "text" | "ocr" | "clip" | "frames" | "speech" | "assets" | "tracks";
export type Hit = Part & { labels?:string[]; group?:number; sampled?:number; slots?:number; via?:Analyzer|"path"|"tag"|"label";
  key: string; kind: Kind; etag: string; size: number; score: number; ref: string; revision: string; state: State;
  /** 按文字找图片时把握不大的结果，排在后面。 */
  maybe?: boolean; modified?: number };
/** sort 不填时按相关程度，没有查询词时最近修改的在前。since 是修改时间的起点（秒）。 */
export type MatchSource = "path" | "label" | "tag" | "text" | "ocr" | "speech" | "subtitle" | "content";
export type Query = { source?: MatchSource; sort?: "time" | "size" | "name"; desc?: boolean; since?: number; groups?:boolean; tag?:string; q?: string; similar?: string; root?: string; kind?: string; offset?: number; filter?: State };
/** 正文超过其中任何一项时分卷保存。不超过的照旧整份存一行。 */
export const WHOLE = { pages: 500, chars: 2_000_000, parts: 50_000 };
/** 一卷的大小。先满足其中一项，再在下一页开头断开；同一页（工作表）太长时在行之间断开。 */
const VOLUME = { pages: 100, chars: 200_000, parts: 5000 };
export type Volume = { parts: Part[]; range: Range };
/**
 * 分卷结果的一次写入：从第 from 卷起追加 items。open 为真表示还没读完，下次从这里继续。
 * read、total 是已读和全部的页数；style 是解析器判断标题用的字号，续读时要沿用。
 */
export type Long = { from: number; items: Volume[]; open: boolean; read?: number; total?: number; style?: unknown };
type LongMeta = { dir: Range[]; carry?: Carry; open: boolean; layout: string; read?: number; total?: number; style?: unknown };
/** 一次分析的结果。没有数据的结果（等待、失败）不会覆盖同版本已有的结果。 */
export type Outcome = { state: State; parts?: Part[]; blank?: number[]; vec?: Float32Array;
  /** PDF 的空白页中已经识别完成的页（包括无字页）。 */
  done?: number[]; more?: boolean; reason?: "network"|"changed"|"access"|"limit"|"recognition"|"analysis";
  frames?: { slots: number; items: { slot: number; second: number; vec: Float32Array }[] };
  /** 读不出来的页，从 1 开始。 */
  bad?: number[];
  long?: Long;
  /** 由哪个本机模型识别；系统自带的识别不填。 */
  engine?: string };
type Stored = { parts?: Part[]; blank?: number[]; bad?: number[]; slots?: number; done?: number[]; reason?: Outcome["reason"]; long?: LongMeta };

export const kinds: Kind[] = ["image", "text", "pdf", "epub", "snapshot", "archive", "document", "spreadsheet", "presentation", "audio", "video"];
export const ANALYZERS: Analyzer[] = ["text", "ocr", "clip", "frames", "speech", "assets", "tracks"];
/** 知识库检索的一段。named 只有文件名匹配，near 只按含义匹配（没有出现查询的词）。 */
type Coverage = { readable:number; partial:number; nameOnly:number; semantic:number };
type Found = Passage & { file: Source; revision: string; state: State; named?: boolean; near?: boolean };
/** 分析器版本：提取逻辑变化时加一，下次扫描只重算这一项。 */
export const VERSIONS: Record<Analyzer, number> = { text: 4, ocr: 2, clip: 1, frames: 4, speech: 2, assets: 2, tracks: 1 };
const TEXTUAL = new Set<Analyzer>(["text", "ocr", "speech", "assets", "tracks"]);
const OFFICE = new Set<Kind>(["document", "spreadsheet", "presentation"]);
const OFFICE_NAMES: [RegExp, Kind][] = [[/\.(?:docx?|docm|dotx?|rtf|odt|wps)$/i, "document"], [/\.(?:xls[xm]?|xltx?|ods|et)$/i, "spreadsheet"], [/\.(?:pp[ts][xm]?|potx?|odp|dps)$/i, "presentation"]];
/**
 * 服务器按类型和扩展名归类，RTF 会归到纯文本、.wps 归到其他、.xls 归到文档。这里按扩展名细分，决定按页还是按段落定位；
 * 实际格式仍由解析器看内容判断。读取清单时统一处理，旧服务器也能用。
 */
export function officeKind(key: string, kind: string): Kind {
  const found = OFFICE_NAMES.find(([name]) => name.test(key))?.[1];
  return found && (OFFICE.has(kind as Kind) || kind === "other" || kind === "text" && found === "document") ? found : kind as Kind;
}
const DOCUMENTS = new Set<Kind>(["text", "pdf", "epub", "snapshot", "archive", "document", "spreadsheet", "presentation"]);
/** 解析器支持的范围扩大时加一。 */
const PARSER = 5;
/** 能读的 Office 格式变多时加一（旧版 Office、WPS、RTF、OpenDocument），只重试以前读不了的这三类，已有结果不动。 */
const FORMATS = 1;
/** 表格的提取方式（行号、日期、空单元格）变化时加一，只重读表格。 */
const SHEETS = 1;
/** Word、PDF、演示文稿与电子书的提取方式（标题层级、自动编号、分列）变化时加一，只重读这几类。 */
const LAYOUT = 2;
/** 分卷的提取方式：变了就不能接着旧的读，要从头来。 */
const EDITION = [PARSER, SHEETS, LAYOUT, VERSIONS.text].join(".");
/** 单个文件里查找时细看几卷，先看命中的词最多的。候选更多时先核对原文，最多核对 CHECK 卷（约 8000 万字，一两秒）。 */
const WITHIN = 40, CHECK = 400;
/** 整库查找时每个文件细看几卷，全部文件合计最多核对多少卷。 */
const EACH = 8, VOLUMES = 400;
export const FRAME_SLOTS = 480;
// 不分页的旧调用仍有结果上限。分页调用保存排序后的行号与位置，翻到该页再还原摘要。
const RESULT_LIMIT = 2000;
/** 分页引用里的命中位置：卷号乘以它再加卷内序号，只在内存里用。 */
const PLACE = 2 ** 32;
export type PageRef = { id:number; hash:string; rev:string; score:number; via?:Hit["via"]; at?:number };
type Ranked = Sortable & PageRef;
const NEVER = Number.MAX_SAFE_INTEGER;
const folder = (value: string) => normalPath(value) && (!value || value.endsWith("/"));
// 建索引、查询与逐字核对都用 knowledge.ts 的 normalize（NFKC＋小写）：PDF 字体常把「二」映射成康熙部首「⼆」，全角字母数字也要与半角一致。
const overlaps = (a: Range, b: Range) => !!a.page && !!b.page && a.page[0] <= b.page[1] && b.page[0] <= a.page[1];
/** 建倒排表的文字：另加同一页里相邻两行首尾相接的字对，PDF 按版面断行的词才能成为候选。 */
const indexed = (parts: Part[]) => [...parts.map(x => x.text), ...parts.slice(1).flatMap((x, i) => {
  const pair = x.page !== undefined && x.page === parts[i].page ? parts[i].text.trimEnd().slice(-1) + x.text.trimStart().slice(0, 1) : "";
  return /^\p{Script=Han}{2}$/u.test(pair) ? [pair] : [];
})];
/** 倒排表的切分与规范化方案；变化时从已保存的结果重建倒排表，不重新分析文件。 */
const GRAM_SCHEME = 3;
/** 含义向量的模型与分段方案；变化时丢弃旧向量，由下一次更新补算。 */
const MEANING_SCHEME = "bge-small-zh-v1.5-q8/2";

export function policy(input: Policy): Policy {
  if (!input || !Array.isArray(input.roots) || !input.roots.length || input.roots.length > 32 ||
      !input.roots.every(folder) || !Array.isArray(input.exclude) || input.exclude.length > 32 ||
      !input.exclude.every(v => v && folder(v)) || !Array.isArray(input.kinds) || !input.kinds.length ||
      !input.kinds.every(k => kinds.includes(k)) || ![2,4,6].includes(input.threads) || ![512,2048,4096].includes(input.cap))
    throw new Error("请选择普通目录、分析类型和有效的资源预算");
  const roots = [...new Set(input.roots)].filter(r => !input.roots.some(other => other !== r && r.startsWith(other)));
  if (roots.some(r => input.exclude.some(x => r.startsWith(x)))) throw new Error("分析目录已被排除");
  return { roots, exclude: [...new Set(input.exclude)], kinds: [...new Set(input.kinds)], threads: input.threads, cap: input.cap,
    playback:input.playback===true, localVideo:input.localVideo===true, ocr:input.ocr===true, speech:input.speech===true,
    assets: input.assets === true, offline: input.offline === true, battery: input.battery === true };
}
export function allowed(p: Policy, file: Source) {
  return normalPath(file.key) && !file.key.endsWith("/") && p.roots.some(r => file.key.startsWith(r))
    && !p.exclude.some(x => file.key.startsWith(x)) && p.kinds.includes(file.kind)
    && !!file.etag && !!file.source && Number.isSafeInteger(file.size) && file.size >= 0;
}
export function revision(f: Source) {
  // 只改变展示封面不重算原件。字幕、歌词可以在原件 ETag 不变时独立更新。
  return JSON.stringify([f.source, f.etag, f.size, f.kind, f.media, f.assets, ...(f.tracks ? [f.tracks] : [])]);
}
/** 扫描时要完成的分析。视频画面只在「分析完整本机视频」时由扫描采样，播放采样随时补充。 */
export function scanAnalyzers(p: Policy, file: Source): Analyzer[] {
  if (file.kind === "image") return p.ocr ? ["clip", "ocr"] : ["clip"];
  if (DOCUMENTS.has(file.kind)) return p.ocr && file.kind === "pdf" ? ["text", "ocr"] : ["text"];
  const out: Analyzer[] = [];
  if (p.assets && file.assets.length) out.push("assets");
  if (p.assets && file.kind === "video" && file.tracks?.length) out.push("tracks");
  // 已经有歌词或字幕的，文字比识别的准确，不再花时间转写。
  if (p.speech && !out.length) out.push("speech");
  if (file.kind === "video" && p.localVideo) out.push("frames");
  return out;
}
/** 检索时可见的分析结果：关闭某项分析后，它以前的结果不再出现。 */
export function visibleAnalyzers(p: Policy) {
  const out = new Set<Analyzer>(["text", "clip"]);
  if (p.ocr) out.add("ocr");
  if (p.speech) out.add("speech");
  if (p.assets) { out.add("assets"); out.add("tracks"); }
  if (p.localVideo || p.playback) out.add("frames");
  return out;
}
/** 可以由系统识别或本机模型完成的分析：结果记着用的是哪个引擎，装上模型后按新引擎重做，期间旧结果照常可用。 */
const ENGINED = new Set<Analyzer>(["ocr", "speech"]);

export function decode(bytes: Uint8Array) {
  const enc = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try { return new TextDecoder(enc, { fatal:true }).decode(bytes); }
  catch { return new TextDecoder("gb18030", { fatal:true }).decode(bytes); }
}

// PDF 字体常把常用字映射成部首区的字形。NFKC 只覆盖康熙部首，部首补充区的简体字要单独对应。
const RADICALS: Record<string, string> = Object.fromEntries(["⺟母","⻄西","⻅见","⻆角","⻉贝","⻋车","⻓长","⻔门","⻘青","⻙韦","⻚页","⻛风","⻜飞","⻝食","⻢马","⻣骨","⻤鬼","⻥鱼","⻦鸟","⻨麦","⻩黄","⻬齐","⻮齿","⻰龙","⻳龟"]
  .map(pair => Array.from(pair) as [string, string]));
const readable = (text: string) => text.replace(/[\u2e80-\u2fdf\uf900-\ufaff]/g, c => RADICALS[c] ?? c.normalize("NFKC"));

/** ASS／SSA 字幕只取对白的时间和文字，去掉样式。其他格式原样返回。 */
export function plainCues(text: string) {
  if (!/^\s*\ufeff?\[Script Info\]/i.test(text)) return text;
  return [...text.matchAll(/^Dialogue:\s*[^,]*,\s*(\d+:\d{2}:\d{2}[.:]\d+),(?:[^,]*,){7}(.*)$/gm)]
    .map(([, at, words]) => `[${at.replace(/:(\d+)$/, (all, tail) => at.includes(".") ? all : "." + tail)}]` + words.replace(/\{[^}]*\}/g, "").replace(/\\[Nnh]/g, " ").trim()).join("\n");
}

/** from 是这段文字之前已有的行数，分批读取时行号要接上。 */
export function splitText(text: string, track?: string, page?: number, from = 0): Part[] {
  if (text.includes("\0")) throw new Error("文件包含二进制数据");
  const parts: Part[] = [];
  let line = from, second: number | undefined;
  for (const [raw] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    line++;
    let value = readable(raw.trim());
    if (!value) continue;
    if (track) {
      const cue = /^(?:\[)?(?:(\d+):)?(\d+):(\d{2})(?:[.,](\d+))?(?:\]|\s+-->)/.exec(value);
      if (cue) {
        second = (+cue[1] || 0)*3600 + Number(cue[2])*60 + Number(cue[3]) + Number("0." + (cue[4] ?? 0));
        if (value.includes("-->")) continue;
        // 一行可以带几个时间（重复的副歌），逐字歌词的词间也有时间，都不是正文。
        value = value.slice(cue[0].length).replace(/^(?:\[\d+:\d{2}(?:[.:]\d+)?\])+/, "").replace(/<\d+:\d{2}(?:[.:]\d+)?>/g, "").trim();
        if (!value) continue;
      } else if (/^\d+$/.test(value) || value === "WEBVTT") continue;
    }
    for (let pos = 0; pos < value.length; pos += 768) {
      parts.push({ text:value.slice(pos,pos+1024), line:page || track ? undefined : line, page, track, second });
    }
  }
  return parts;
}

/** 把依次读出的片段分成卷。断开的位置只取决于内容，重新读取时每一卷都相同，才能接着上次的位置继续。 */
export class Splitter {
  /** 已经完整的卷。 */
  readonly ready: Volume[] = [];
  private parts: Part[] = [];
  private chars = 0;
  private first?: number;
  private last?: number;
  /** solid：不在一页中间断开。能从指定页续读的格式要按整页保存。 */
  constructor(private readonly unit?: "page" | "chapter", private readonly solid = false) {}
  /** place 是页（章、工作表）号，没有页的不填。没有文字的页也要登记，页码范围才完整。 */
  add(parts: Part[], place?: number) {
    if (this.unit && place !== undefined && place !== this.last) {
      if (this.full()) this.cut();
      this.first ??= place; this.last = place;
    }
    let from = 0;
    for (let i = 0; i < parts.length; i++) {
      // 一行切成的几段要放在一起。
      if (!this.solid && this.full(this.unit ? 1.5 : 1) && (parts[i].line === undefined || parts[i].line !== (parts[i - 1] ?? this.parts.at(-1))?.line)) {
        this.parts.push(...parts.slice(from, i)); from = i; this.cut();
        if (place !== undefined) this.first = this.last = place;
      }
      this.chars += parts[i].text.length; this.count++;
    }
    for (let i = from; i < parts.length; i++) this.parts.push(parts[i]);
  }
  private count = 0;
  private full(scale = 1) {
    return this.chars >= VOLUME.chars * scale || this.count >= VOLUME.parts * scale || this.unit === "page" && scale === 1 && this.first !== undefined && this.last! - this.first + 1 >= VOLUME.pages;
  }
  private cut() {
    if (!this.parts.length && this.first === undefined) return;
    const range: Range = { chars: this.chars }, lines = this.parts.filter(p => p.line !== undefined);
    if (this.unit && this.first !== undefined) range[this.unit] = [this.first, this.last!];
    if (lines.length) range.line = [lines[0].line!, lines.at(-1)!.line!];
    this.ready.push({ parts: this.parts, range });
    this.parts = []; this.chars = this.count = 0; this.first = this.last = undefined;
  }
  /** 全部读完，剩下的成为最后一卷。 */
  end() { this.cut(); return this.ready; }
}

/**
 * 过滤表另外记下连续四位和六位的字母和数字。编号、日期拆成两位后几乎每一卷都有，只靠二元组分不出来。
 * 过滤表整份加密保存，这里不需要带密钥的散列。
 */
function quads(texts: string[], out = new Set<number>()) {
  for (const text of texts) for (const [run] of normalize(text).matchAll(/[a-z0-9]{4,}/g)) for (const size of [4, 6]) for (let i = 0; i + size <= run.length; i++) {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let j = i; j < i + size; j++) { a = Math.imul(a ^ run.charCodeAt(j), 0x01000193) >>> 0; b = Math.imul(b ^ run.charCodeAt(j), 0x5bd1e995) >>> 0; b = (b ^ b >>> 13) >>> 0; }
    out.add((a & 0xffffff) * 0x1000000 + (b >>> 8));
  }
  return out;
}
/** 一卷文字的二元组过滤表：说没有就一定没有，说有时约 1% 是误判，解密后还会核对。每个二元组约 10 位。 */
class Sieve {
  static of(grams: Set<number>) {
    const sieve = new Sieve(Buffer.alloc(Math.ceil(Math.max(64, grams.size * 10) / 8)));
    for (const g of grams) for (const bit of sieve.bits(g)) sieve.data[bit >> 3] |= 1 << (bit & 7);
    return sieve;
  }
  constructor(readonly data: Buffer) {}
  private bits(g: number) {
    const size = this.data.length * 8, a = g % 0x1000000, b = Math.floor(g / 0x1000000) | 1;
    return [0, 1, 2, 3, 4].map(i => (a + i * b) % size);
  }
  has(grams: number[]) { return grams.every(g => this.bits(g).every(bit => this.data[bit >> 3] & 1 << (bit & 7))); }
}

/** AES-256-GCM，附加数据绑定所在的行：把一行的密文挪到另一行会校验失败。密钥只准备一次。 */
class Box {
  private key: KeyObject;
  constructor(raw: Buffer) { this.key = createSecretKey(raw); raw.fill(0); }
  seal(plain: Uint8Array, bind: string) {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(bind));
    return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  }
  open(data: Uint8Array, bind: string) {
    try {
      const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
      d.setAAD(Buffer.from(bind)); d.setAuthTag(b.subarray(b.length - 16));
      return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]);
    } catch { return null; }
  }
}

type Header = { file: Source; labels?: string[]; gt?: string };
type FileRow = { id: number; h: string; record: Uint8Array; cid: number; rev: string; state: State; seen: string; pending: number };
type ResultRow = { version: number; input: string; state: State; attempts: number; retry: number; more: number; data: Uint8Array | null };
/** dead 是已经作废的行数：对应的 cid 置为 -1，攒多了再整体重读。 */
type Matrix = { n: number; dead: number; data: Int8Array; scale: Float32Array; cid: Int32Array; second: Float64Array; frame: Uint8Array };
// 每个常驻矩阵最多约 33 MiB。超出后按主键分批遍历，仍搜索全部向量。
const MATRIX_LIMIT = 65_536, MATRIX_BATCH = 2048;
const emptyMatrix = (): Matrix => ({ n: 0, dead: 0, data: new Int8Array(0), scale: new Float32Array(0), cid: new Int32Array(0), second: new Float64Array(0), frame: new Uint8Array(0) });
export type Lookup = Header & { id: number; cid: number; revision: string; state: State };

/** 引号内精确匹配，负号排除。无引号时维持多个词可在不同位置出现的语义。 */
export function searchTerms(q:string) {
  const words:string[]=[], omit:string[]=[];
  for (const m of normalize(q).trim().matchAll(/(-?)(?:"([^"]+)"|“([^”]+)”|(\S+))/gu)) {
    const word=(m[2] ?? m[3] ?? m[4]).trim(), target=m[1] ? omit : words;
    if (word && !target.includes(word)) target.push(word);
  }
  if (words.length+omit.length>8) throw new Error("最多输入 8 个查找或排除条件");
  return {words,omit};
}

function sourceMatches(source:MatchSource|undefined, via:Hit["via"]) {
  return !source || via===source || source==="content" && via!=="path"
    || source==="subtitle" && (via==="tracks" || via==="assets");
}

/** 只在同一页相邻汉字间补一段短的跨行文本。索引 v3 已有对应字对，沿用已有倒排。 */
function *locations(parts:Part[], words:string[]) {
  const max=Math.max(0,...words.map(w=>w.length))-1;
  for (let i=0;i<parts.length;i++) {
    const part=parts[i];
    yield part;
    if (!part.page || max<1) continue;
    const left=part.text.trimEnd().slice(-max);
    let right="";
    for (let j=i+1;j<parts.length && right.length<max && parts[j].page===part.page;j++) {
      const next=parts[j].text.trimStart();
      if (!/\p{Script=Han}$/u.test(right || left) || !/^\p{Script=Han}/u.test(next)) break;
      right+=next.slice(0,max-right.length);
    }
    const boundary=normalize(left), joined=boundary+normalize(right);
    if (right && words.some(w=> {
      const start=joined.indexOf(w,Math.max(0,boundary.length-w.length+1));
      return start>=0 && start<boundary.length && start+w.length>boundary.length;
    })) yield {...part,text:part.text.trimEnd()+right,rect:undefined};
  }
}
type Sortable = { key: string; size: number; modified?: number };
const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const byKey = (a: Pick<Sortable,"key">, b: Pick<Sortable,"key">) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
const newest = (a: Sortable, b: Sortable) => (b.modified ?? 0) - (a.modified ?? 0) || byKey(a, b);
/** 用户指定的排序；不指定时返回 undefined。 */
function by({ sort, desc }: Query) {
  if (!sort) return undefined;
  const sign = desc ? -1 : 1, base = (key: string) => key.slice(key.lastIndexOf("/") + 1);
  return (a: Sortable, b: Sortable) => sign * (sort === "name" ? names.compare(base(a.key), base(b.key))
    : sort === "size" ? a.size - b.size : (a.modified ?? 0) - (b.modified ?? 0)) || byKey(a, b);
}
/** 第一个命中的词前后的文字。 */
function around(text: string, words: string[]) {
  const plain = normalize(text), [at, size] = words.map(w => [plain.indexOf(w), w.length]).filter(([i]) => i >= 0).sort((a, b) => a[0] - b[0])[0] ?? [0, 0];
  return text.slice(Math.max(0, at - 45), at + size + 80);
}

export class Catalog {
  private db: DatabaseSync;
  private keys: TierKeys;
  private gramKey: KeyObject;
  private hashKey: KeyObject;
  private records: Box;
  private data: Box;
  private vecBox: Box;
  // 仅在工作线程内保留有界的已验证目录，避免热查询重复解密每一条路径。
  private headers = new Map<number, Header>();
  private headerBytes = 0;
  private gramCache = new Map<string, number>();
  private matrix?: Matrix;
  /** 知识库片段的含义向量，second 存片段序号。 */
  private meanings?: Matrix;
  /** 超过常驻上限时留出两批工作空间，复用最前面的已校验批次，余下的流式遍历。 */
  private meaningBlocks:Matrix[] = [];
  private writes = 0;
  private resultWrites = 0;
  /** 仅记分析器是否有可读文字。结果替换、撤下和事务回滚时撤销，不持有明文。 */
  private readonly readable = new Map<number,boolean>();
  private readonly session = randomUUID();
  get revision() { return this.session + ":" + this.writes + ":" + this.resultWrites; }
  private listing?: { key:string; ids:Float64Array };
  private scope?: { key: string; total: number; covered: number };
  private statements = new Map<string, StatementSync>();

  constructor(file: string, key: Uint8Array) {
    this.keys = new TierKeys(Buffer.from(key));
    // 每类派生数据各用一把子密钥：路径散列、倒排表散列、路径记录、分析结果、向量。
    this.gramKey = createSecretKey(this.keys.entryKey("smart-index grams"));
    this.hashKey = createSecretKey(this.keys.entryKey("smart-index paths"));
    this.records = new Box(this.keys.entryKey("smart-index records"));
    this.data = new Box(this.keys.entryKey("smart-index data"));
    this.vecBox = new Box(this.keys.entryKey("smart-index vectors"));
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA cache_size=-8192;");
    this.db.exec("CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v BLOB);");
    if (Number(this.db.prepare("PRAGMA user_version").get()!.user_version) !== 2) {
      // 旧格式（一行混合多种结果）无法逐项迁移：派生数据丢弃后重建，保留分析设置、标签以外的检索条件，进度从头开始。
      this.db.exec(`BEGIN; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS content; DROP TABLE IF EXISTS contents; DROP TABLE IF EXISTS results;
        DROP TABLE IF EXISTS volumes; DROP TABLE IF EXISTS grams; DROP TABLE IF EXISTS vectors; DROP TABLE IF EXISTS parked; DELETE FROM settings WHERE k='progress'; PRAGMA user_version=2; COMMIT;`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, h TEXT NOT NULL UNIQUE, record BLOB NOT NULL, cid INTEGER NOT NULL,
        rev TEXT NOT NULL, state TEXT NOT NULL, seen TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS files_cid ON files(cid);
      CREATE INDEX IF NOT EXISTS files_state ON files(state);
      CREATE INDEX IF NOT EXISTS files_pending ON files(pending) WHERE pending=1;
      CREATE TABLE IF NOT EXISTS parked(id INTEGER PRIMARY KEY, h TEXT NOT NULL, record BLOB NOT NULL, cid INTEGER NOT NULL,
        checked INTEGER NOT NULL DEFAULT 0, UNIQUE(h,cid));
      CREATE INDEX IF NOT EXISTS parked_cid ON parked(cid);
      CREATE INDEX IF NOT EXISTS parked_checked ON parked(checked);
      CREATE TABLE IF NOT EXISTS contents(id INTEGER PRIMARY KEY, k TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS results(cid INTEGER NOT NULL, analyzer TEXT NOT NULL, version INTEGER NOT NULL, input TEXT NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL, retry INTEGER NOT NULL, more INTEGER NOT NULL, data BLOB,
        PRIMARY KEY(cid, analyzer)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS volumes(id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, analyzer TEXT NOT NULL, vol INTEGER NOT NULL,
        sieve BLOB NOT NULL, data BLOB NOT NULL, UNIQUE(cid, analyzer, vol));
      CREATE TABLE IF NOT EXISTS grams(g INTEGER NOT NULL, doc INTEGER NOT NULL, PRIMARY KEY(g, doc)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS grams_doc ON grams(doc);
      CREATE TABLE IF NOT EXISTS vectors(id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, analyzer TEXT NOT NULL, second REAL, v BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS vectors_cid ON vectors(cid, analyzer);
      CREATE TABLE IF NOT EXISTS meanings(cid INTEGER NOT NULL, seq INTEGER NOT NULL, v BLOB NOT NULL, PRIMARY KEY(cid, seq)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meant(cid INTEGER PRIMARY KEY);`);
    const previous = this.db.prepare("SELECT v FROM settings WHERE k='identity'").get();
    if (previous && previous.v !== this.keys.fingerprint) this.clear(true);
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES('identity',?)").run(this.keys.fingerprint);
    this.protectAssetInputs();
    if (!this.get("ocr-checkpoints")) this.batch(() => {
      // 旧版只识别前 100 个空白页。保留已有文字，下一轮核对只处理尚未得到结果的页。
      if (this.sql("UPDATE results SET more=1 WHERE analyzer='ocr' AND state='partial' AND more=0").run().changes)
        this.set("dirty-all",true);
      this.set("ocr-checkpoints",true);
    });
    this.db.exec("CREATE INDEX IF NOT EXISTS results_retry ON results(retry,cid) WHERE retry>0");
    if (this.get<number>("grams") !== GRAM_SCHEME) this.rebuildGrams();
    if (this.get<number>("parser") !== PARSER) this.batch(() => {
      // 解析器能读的文件变多了：只重试以前读不了、过大和没读完的。没读完的留着已有文字，用 more 标记待重读。清掉版本记录会触发一次全量核对。
      this.db.exec("DELETE FROM results WHERE analyzer IN ('text','ocr') AND state='unsupported' OR state='large'; UPDATE results SET more=1,retry=0 WHERE analyzer IN ('text','ocr') AND state='partial'"); this.set("versions", ""); this.set("parser", PARSER);
    });
    if (this.get<number>("formats") !== FORMATS) this.batch(() => {
      const office = new Set<number>(), coded = new Set<number>();
      let any = false;
      for (const row of this.sql("SELECT id,h,record,cid FROM files").iterate() as Iterable<FileRow>) {
        const { key, kind } = this.header(row).file;
        any = true;
        if (OFFICE.has(kind)) office.add(row.cid);
        // 以前按纯文本读，存下来的是 RTF 代码。
        else if (kind === "text" && officeKind(key, kind) !== kind) coded.add(row.cid);
      }
      for (const cid of office) this.sql("DELETE FROM results WHERE cid=? AND analyzer='text' AND state='unsupported'").run(cid);
      for (const cid of coded) { this.dropArtifacts(cid, "text"); this.sql("DELETE FROM results WHERE cid=? AND analyzer='text'").run(cid); this.dropMeaning(cid); }
      // 以前归到其他类型的（.wps）不在记录里，要重新核对清单才会收进来。
      if (any) this.set("versions", "");
      this.set("formats", FORMATS);
    });
    // 提取方式变了：只重读受影响的类型，读完之前照常使用已有文字；分段变了，含义重新计算。
    // 表格：旧版读出的日期是数字、空单元格后面的列会错位。文档：旧版没有标题层级、自动编号和 PDF 的分列。
    this.reread("sheets", SHEETS, ["spreadsheet"]);
    this.reread("layout", LAYOUT, ["document", "pdf", "presentation", "epub"]);
    if (this.get<string>("meaning") !== MEANING_SCHEME) this.batch(() => {
      this.db.exec("DELETE FROM meanings; DELETE FROM meant;"); this.set("meaning", MEANING_SCHEME);
    });
  }
  /** 按当前方案重建倒排表：解密已保存的文字结果和路径记录重新切分。 */
  private rebuildGrams() {
    this.batch(() => {
      this.db.exec("DELETE FROM grams");
      for (const row of this.sql("SELECT r.cid AS cid, r.analyzer AS a, r.data AS data, c.k AS k FROM results r JOIN contents c ON c.id=r.cid WHERE r.data IS NOT NULL").all()) {
        const a = row.a as Analyzer;
        if (!TEXTUAL.has(a)) continue;
        const { parts = [], long } = this.open<Stored>(String(row.k), a, row.data as Uint8Array) ?? {}, doc = Number(row.cid) * 8 + ANALYZERS.indexOf(a);
        this.indexText(doc, indexed(parts));
        for (let v = 0; v < (long?.dir.length ?? 0); v++) {
          const texts = indexed(this.volume(Number(row.cid), String(row.k), a, v)), grams = this.grams(texts);
          this.indexGrams(doc, grams); quads(texts, grams);
          this.sql("UPDATE volumes SET sieve=? WHERE cid=? AND analyzer=? AND vol=?").run(this.data.seal(Sieve.of(grams).data, `f|${row.k}|${a}|${v}`), row.cid, a, v);
        }
      }
      for (const row of this.sql("SELECT id,h,record FROM files").iterate() as Iterable<FileRow>) {
        const head = this.header(row);
        this.indexText(-row.id, [head.file.key, ...Object.values(head.file.media).map(String), ...(head.labels ?? [])]);
      }
      this.set("grams", GRAM_SCHEME);
    });
  }
  private sql(text: string) {
    let st = this.statements.get(text);
    if (!st) { st = this.db.prepare(text); this.statements.set(text, st); }
    return st;
  }
  private resetMemory() {
    this.meaningBlocks=[]; this.readable.clear(); this.headers.clear(); this.headerBytes = 0; this.matrix = undefined; this.meanings = undefined; this.scope = undefined;
    this.vectorStats={total:0,compared:0,loadMs:0,streamed:false};
    this.listing = this.within = this.baseCache = undefined; this.writes++;
  }
  close() { this.resetMemory(); this.statements.clear(); this.db.close(); }
  /**
   * 数据格式的标记也留着：清空后新写入的都是当前格式，删掉标记会让下次启动把它们当成旧数据，全部重读一遍。
   * 知识库的定义是用户建立的，不随索引清除；账号密钥变化时（all）旧数据都解不开，一并删除。
   */
  clear(all = false) {
    this.resetMemory();
    this.db.exec(`BEGIN; DELETE FROM files; DELETE FROM parked; DELETE FROM contents; DELETE FROM results; DELETE FROM volumes; DELETE FROM grams; DELETE FROM vectors; DELETE FROM meanings; DELETE FROM meant;
      DELETE FROM settings WHERE k!='identity'${all ? "" : " AND k NOT IN ('knowledge','grams','parser','sheets','layout','meaning','ocr-checkpoints')"}; COMMIT; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;`);
  }
  get<T>(k: string): T | undefined {
    const row = this.sql("SELECT v FROM settings WHERE k=?").get(k);
    return row && JSON.parse(this.keys.open(row.v as Uint8Array));
  }
  set(k: string, value: unknown) {
    this.sql("INSERT OR REPLACE INTO settings VALUES(?,?)").run(k, this.keys.seal(JSON.stringify(value)));
  }
  stats() {
    const counts: Record<string,number> = {};
    for (const row of this.sql("SELECT state,count(*) AS n FROM files GROUP BY state").all()) counts[String(row.state)] = Number(row.n);
    const pending = Number(this.sql("SELECT count(*) AS n FROM files WHERE pending=1").get()!.n);
    return { counts, pending, bytes:this.bytes(), saved:this.savedSearches() };
  }
  bytes() {
    return Number(this.sql("SELECT (page_count-freelist_count)*page_size AS n FROM pragma_page_count, pragma_freelist_count, pragma_page_size").get()!.n);
  }
  batch<T>(write: () => T): T {
    if (this.db.isTransaction) return write();
    this.db.exec("BEGIN");
    try { const value = write(); this.db.exec("COMMIT"); return value; }
    catch (error) { this.db.exec("ROLLBACK"); this.resetMemory(); throw error; }
  }

  // ---------- 内容与结果 ----------

  private hash(text: string) { return createHmac("sha256", this.hashKey).update(text).digest("base64url"); }
  private assetInput(json: string) { return "a1." + this.hash("assets|" + json); }
  private inputFor(a: Analyzer, f: Source) {
    return a === "assets" ? this.assetInput(JSON.stringify(f.assets)) : a === "tracks" ? JSON.stringify(f.tracks) : "";
  }
  /** 旧版把含同名文件路径的资源列表直接存入 input。只换比较标识，不改密文、标签和知识库。
   * 检查旧格式而非单次版本标记，兼容中途退出和旧客户端再次写入。 */
  private protectAssetInputs() {
    const old = this.sql("SELECT cid,input FROM results WHERE cid>? AND analyzer='assets' AND input NOT LIKE 'a1.%' ORDER BY cid LIMIT 256");
    const update = this.sql("UPDATE results SET input=? WHERE cid=? AND analyzer='assets'");
    let cursor = 0;
    for (;;) {
      const rows = old.all(cursor);
      if (!rows.length) break;
      cursor = Number(rows.at(-1)!.cid);
      this.batch(() => {
        for (const row of rows) update.run(this.assetInput(String(row.input)), row.cid);
        this.set("asset-checkpoint", true);
        this.set("dirty-all", true);
      });
    }
    // secure_delete 已启用。提交后再截断旧 WAL，忙或异常退出时下次启动继续。
    if (this.get("asset-checkpoint") && !this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy)
      this.set("asset-checkpoint", false);
  }
  private contentKey(file: Source) { return this.hash(JSON.stringify(["c1", file.source, file.etag, file.size, file.kind])); }
  private mediaKey(file: Source, k: string) { return this.hash("media|" + k + "|" + JSON.stringify([file.assets, file.tracks])); }
  private content(file: Source, create: boolean): { id: number; k: string; source?: number } | undefined {
    const k = this.contentKey(file);
    const find = this.sql("SELECT id FROM contents WHERE k=?");
    const row = find.get(k);
    if (file.kind === "audio" || file.kind === "video") {
      // 单个文件换字幕仍沿用原编号和画面。不同目录的副本拥有不同附件时才分开。
      const variant = this.mediaKey(file, k);
      const other = find.get(variant);
      if (other) return { id: Number(other.id), k: variant };
      // 分离后的副本再换字幕时，原编号可能已被清理，优先从当前路径复用画面。
      const previous = this.lookup(file.key);
      if (previous && previous.cid !== row?.id && this.contentKey(previous.file) === k) {
        const source = {id:previous.cid, k:this.contentK(previous.cid)};
        if (!create) return source;
        return this.forkMedia(source.id, source.k, variant, file);
      }
      if (row && create) {
        const sibling = this.sql("SELECT id,h,record FROM files WHERE cid=? AND h<>? LIMIT 1").get(row.id, this.hash("p|" + file.key)) as FileRow | undefined;
        if (sibling && this.mediaKey(this.header(sibling).file, k) !== variant) {
          return this.forkMedia(Number(row.id), k, variant, file);
        }
      }
    }
    if (row) return { id: Number(row.id), k };
    if (!create) return undefined;
    return { id: Number(this.sql("INSERT INTO contents(k) VALUES(?) RETURNING id").get(k)!.id), k };
  }
  /** 分开共用原件的副本时保留仍匹配的步骤，尤其是只能在播放时得到的画面。
   * 密文绑定内容键，必须用新键重封；含义向量则等待该副本的全部文字就绪后再算。 */
  private forkMedia(source: number, oldKey: string, k: string, file: Source) {
    const id = Number(this.sql("INSERT INTO contents(k) VALUES(?) RETURNING id").get(k)!.id);
    for (const a of ["frames", "speech", "assets", "tracks"] as const) {
      const r = this.result(source, a);
      if (!r || !(this.same(r, a, file) || this.older(r, a))) continue;
      const result = this.open<{ parts?: Part[] }>(oldKey, a, r.data);
      const data = result ? this.data.seal(Buffer.from(JSON.stringify(result)), "d|" + k + "|" + a) : null;
      this.sql("INSERT INTO results VALUES(?,?,?,?,?,?,?,?,?)").run(id, a, r.version, r.input, r.state, r.attempts, r.retry, r.more, data);
      if (result?.parts) this.indexText(id * 8 + ANALYZERS.indexOf(a), indexed(result.parts));
      if (a !== "frames") continue;
      for (const row of this.sql("SELECT second,v FROM vectors WHERE cid=? AND analyzer='frames'").all(source)) {
        const payload = this.vecBox.open(row.v as Uint8Array, "v|" + oldKey);
        if (!payload) throw new Error("索引校验失败");
        this.sql("INSERT INTO vectors(cid,analyzer,second,v) VALUES(?,'frames',?,?)").run(id, row.second, this.vecBox.seal(payload, "v|" + k));
        if (this.matrix?.n === MATRIX_LIMIT) this.matrix = undefined;
        if (this.matrix) this.push(this.matrix, id, true, Number(row.second), payload);
      }
    }
    return { id, k, source };
  }
  private contentK(cid: number) { return String(this.sql("SELECT k FROM contents WHERE id=?").get(cid)?.k ?? ""); }
  private result(cid: number, a: Analyzer, includeData = true) {
    return this.sql("SELECT version,input,state,attempts,retry,more," + (includeData ? "data" : "NULL AS data") +
      " FROM results WHERE cid=? AND analyzer=?").get(cid, a) as ResultRow | undefined;
  }
  private open<T>(k: string, a: Analyzer, data: Uint8Array | null): T | undefined {
    if (!data) return undefined;
    const plain = this.data.open(data, "d|" + k + "|" + a);
    if (!plain) throw new Error("索引校验失败");
    return JSON.parse(plain.toString()) as T;
  }
  /** 已经安装的识别模型。卸载后，用它识别的结果仍然有效。 */
  engines: Partial<Record<Analyzer, string>> = {};
  private same(row: ResultRow | undefined, a: Analyzer, file: Source) {
    if (!row || row.version !== VERSIONS[a]) return false;
    return ENGINED.has(a) ? !this.engines[a] || row.input === this.engines[a] : row.input === this.inputFor(a, file);
  }
  /** 引擎换了、还没重做的结果。 */
  private older(row: ResultRow | undefined, a: Analyzer) {
    return !!row && ENGINED.has(a) && row.version === VERSIONS[a] && (row.state === "ready" || row.state === "partial");
  }

  /** 这一份内容在当前设置下还需要做哪些分析。只看结果表，不解密。 */
  plan(p: Policy, file: Source, model: boolean, now = Date.now()) {
    const c = this.content(file, false);
    const needed: Analyzer[] = [];
    for (const a of scanAnalyzers(p, file)) {
      const r = c && this.result(c.id, a, false);
      if (!r || !this.same(r, a, file) || r.state === "waiting" || r.state === "model" && (ENGINED.has(a) ? !!this.engines[a] : model) ||
          (r.state === "failed" || r.more === 1) && r.retry <= now) needed.push(a);
    }
    return needed;
  }

  private aggregate(p: Policy, file: Source, cid: number): { state: State; pending: number } {
    const states: State[] = [];
    let pending = 0;
    for (const a of scanAnalyzers(p, file)) {
      const r = this.result(cid, a, false);
      const same = this.same(r, a, file);
      const s: State = r && (same || this.older(r, a)) ? r.state : "waiting";
      if (!same || s === "waiting" || s === "model" || r?.more === 1 && r.retry === 0) pending = 1;
      states.push(s === "ready" && a === "frames" && r?.more === 1 ? "partial" : s);
    }
    if (!states.length || states.every(s => s === "ready")) return { state: "ready", pending };
    if (states.some(s => s === "ready" || s === "partial")) return { state: "partial", pending };
    for (const s of ["waiting", "model", "failed", "large"] as const) if (states.includes(s)) return { state: s, pending };
    return { state: "unsupported", pending };
  }

  private dropArtifacts(cid: number, a: Analyzer) {
    if (TEXTUAL.has(a)) {
      this.sql("DELETE FROM volumes WHERE cid=? AND analyzer=?").run(cid, a);
      this.readable.delete(cid * 8 + ANALYZERS.indexOf(a));
      this.sql("DELETE FROM grams WHERE doc=?").run(cid * 8 + ANALYZERS.indexOf(a));
    }
    if ((a === "clip" || a === "frames") && this.sql("DELETE FROM vectors WHERE cid=? AND analyzer=?").run(cid, a).changes) this.matrix = this.bury(this.matrix, cid);
  }

  private dropMeaning(cid: number) {
    this.sql("DELETE FROM meant WHERE cid=?").run(cid);
    this.dropVectors(cid, 0, Infinity);
  }
  /** 只去掉其中几卷的向量，其余不用重算。 */
  private dropVectors(cid: number, from: number, to: number) {
    const [low, high] = [from * SPAN, Math.min(to * SPAN, Number.MAX_SAFE_INTEGER)];
    if (this.sql("DELETE FROM meanings WHERE cid=? AND seq>=? AND seq<?").run(cid, low, high).changes) {
      this.meaningBlocks=[];
      this.meanings=this.bury(this.meanings,cid,low,high);
    }
  }
  /** 从内存里去掉一份内容的向量。删一个文件不必重新解密全部向量；作废的太多时才放弃，由下次检索重读。 */
  private bury(m: Matrix | undefined, cid: number, low = -Infinity, high = Infinity) {
    if (!m) return undefined;
    for (let i = 0; i < m.n; i++) if (m.cid[i] === cid && m.second[i] >= low && m.second[i] < high) { m.cid[i] = -1; m.dead++; }
    return m.dead > Math.max(1024, m.n / 4) ? undefined : m;
  }

  // ---------- 分卷保存的长文档 ----------

  private volume(cid: number, k: string, a: Analyzer, v: number): Part[] {
    const row = this.sql("SELECT data FROM volumes WHERE cid=? AND analyzer=? AND vol=?").get(cid, a, v);
    const plain = row && this.data.open(row.data as Uint8Array, `s|${k}|${a}|${v}`);
    if (!plain) throw new Error("索引校验失败");
    return (JSON.parse(inflateRawSync(plain).toString()) as { parts: Part[] }).parts;
  }
  /** 一个词在过滤表里要全部出现的键；单字没有。 */
  private sieveKeys(word: string) { return [...quads([word], this.grams([word]))]; }
  /** 各卷的过滤表，按卷号排列。 */
  private sieves(cid: number, k: string, a: Analyzer) {
    return this.sql("SELECT vol,sieve FROM volumes WHERE cid=? AND analyzer=? ORDER BY vol").all(cid, a).map(row => {
      const data = this.data.open(row.sieve as Uint8Array, `f|${k}|${a}|${row.vol}`);
      if (!data) throw new Error("索引校验失败");
      return new Sieve(data);
    });
  }
  /** 追加几卷。from 为 0 时从头开始，替换以前的结果。 */
  private writeLong(c: { id: number; k: string }, a: Analyzer, file: Source, o: Outcome, old: ResultRow | undefined, now: number) {
    const long = o.long!, input = ENGINED.has(a) ? o.engine ?? this.engines[a] ?? "" : this.inputFor(a, file);
    const saved = long.from ? this.open<Stored>(c.k, a, old?.data ?? null)?.long : undefined;
    if (long.from !== (saved?.dir.length ?? 0)) throw new Error("索引校验失败");
    if (!saved) { this.dropArtifacts(c.id, a); if (a === "text" || old?.data) this.dropMeaning(c.id); }
    const dir = saved?.dir ?? [], carry = saved?.carry ?? {}, doc = c.id * 8 + ANALYZERS.indexOf(a);
    let readable = this.readable.get(doc) === true;
    for (const { parts, range } of long.items) {
      const v = dir.length, texts = indexed(parts), grams = this.grams(texts), before = structuredClone(carry);
      this.indexGrams(doc, grams); quads(texts, grams);
      // 开头所在的章节与表头随这一卷保存，单独读它时才知道说的是哪一章、哪一列。
      if (a === "text") this.arrange(file, blocks(parts), [], carry);
      const data = deflateRawSync(JSON.stringify({ parts, carry: before }), { level: 3 });
      this.sql("INSERT INTO volumes(cid,analyzer,vol,sieve,data) VALUES(?,?,?,?,?)").run(c.id, a, v,
        this.data.seal(Sieve.of(grams).data, `f|${c.k}|${a}|${v}`), this.data.seal(data, `s|${c.k}|${a}|${v}`));
      dir.push(range);
      readable ||= parts.some(x => x.text.trim());
      // 扫描页的文字并进正文的对应几卷，那几卷的含义要重算。
      if (a === "ocr" && range.page) this.textRanges(c).forEach((r, i) => { if (overlaps(r, range)) this.dropVectors(c.id, i, i + 1); });
    }
    if (long.items.length) this.sql("DELETE FROM meant WHERE cid=?").run(c.id);
    const failed = !!o.more && !!o.reason, attempts = failed ? (old?.attempts ?? 0) + 1 : 0;
    const meta: LongMeta = { dir, carry, open: long.open, layout: EDITION, read: long.read, total: long.total, style: long.style };
    this.sql("INSERT OR REPLACE INTO results VALUES(?,?,?,?,?,?,?,?,?)").run(c.id, a, VERSIONS[a], input, o.state, attempts,
      failed ? this.backoff(o, attempts, now) : 0, o.more ? 1 : 0,
      this.data.seal(Buffer.from(JSON.stringify({ blank: o.blank, bad: o.bad, done: o.done, reason: o.reason, long: meta } satisfies Stored)), "d|" + c.k + "|" + a));
    this.readable.set(doc, readable);
    this.resultWrites++;
  }
  private textRanges(c: { id: number; k: string }) { return this.open<Stored>(c.k, "text", this.result(c.id, "text")?.data ?? null)?.long?.dir ?? []; }
  private backoff(o: Outcome, attempts: number, now: number) {
    const delay = o.reason === "network" || o.reason==="changed" ? 60_000 : 3_600_000;
    return attempts >= 4 || o.reason==="access" ? NEVER : now + delay * 4 ** (attempts - 1);
  }
  /** 上次没读完、可以接着读的位置。提取方式变过、已经读完要重读的都从头来。 */
  resume(file: Source) {
    const { long, blank, bad } = this.stored(file, "text") ?? {};
    return long?.open && long.layout === EDITION && long.dir.length ? { volumes: long.dir.length, read: long.read ?? 0, style: long.style, blank: blank ?? [], bad: bad ?? [] } : undefined;
  }

  private writeResult(c: { id: number; k: string }, a: Analyzer, file: Source, o: Outcome, now: number) {
    const old = this.result(c.id, a);
    if (o.long) return this.writeLong(c, a, file, o, old, now);
    const kept = old && TEXTUAL.has(a) && !o.parts && this.same(old, a, file) ? this.open<Stored>(c.k, a, old.data) : undefined;
    if (kept?.long && old) {
      // 已经保存的几卷继续可用；等待本机内容、模型时不动，失败时按次数推迟重试，从断开处继续。
      if (o.state === "waiting" || o.state === "model" || !old.more) return;
      const attempts = old.attempts + 1, reason = o.reason ?? "analysis", stopped = o.state !== "failed";
      this.sql("UPDATE results SET attempts=?,retry=?,more=?,data=? WHERE cid=? AND analyzer=?").run(attempts, stopped ? 0 : this.backoff({ ...o, reason }, attempts, now), stopped ? 0 : 1,
        this.data.seal(Buffer.from(JSON.stringify({ ...kept, reason })), "d|" + c.k + "|" + a), c.id, a);
      this.resultWrites++;
      return;
    }
    // PDF 断点之后的取回或识别异常也要退避，同时保留已经完成的页面和可检索文字。
    if (TEXTUAL.has(a) && o.state==="failed" && old?.more && this.same(old,a,file)) {
      const saved = this.open<Pick<Outcome,"parts"|"done">>(c.k,a,old.data);
      if (saved?.parts) o={...o,...saved,state:"partial",more:true,reason:o.reason ?? (a==="ocr" ? "recognition" : "analysis")};
    }
    const same = this.same(old, a, file), input = ENGINED.has(a) ? o.engine ?? this.engines[a] ?? "" : this.inputFor(a, file);
    const hasData = !!(o.parts || o.vec || o.frames?.items.length);
    // 文字变了，按旧文字分段的向量不再对应。前后都没有文字（如等待识别）时不必重算。
    if (TEXTUAL.has(a) && (old?.data || o.parts) && !(!hasData && same)) this.dropMeaning(c.id);
    // 副本被清理或模型暂不可用时，保留同版本已经完成的结果。
    if (!hasData && same && (old!.state === "ready" || old!.state === "partial") && !(a === "text" && old!.more === 1 && o.state === "unsupported")) {
      if (o.state === "failed" && a === "frames") this.sql("UPDATE results SET more=0 WHERE cid=? AND analyzer=?").run(c.id, a);
      return;
    }
    // 新引擎处理不了时留着旧引擎的结果，并记下已经试过；只是在等本机内容时下次再试。
    if (!hasData && this.older(old, a)) {
      if (o.state === "failed" || o.state === "unsupported" || o.state === "large") this.sql("UPDATE results SET input=? WHERE cid=? AND analyzer=?").run(input, c.id, a);
      return;
    }
    const failed = o.state === "failed" || !!o.more && !!o.reason;
    const attempts = failed ? (same ? old!.attempts + 1 : 1) : 0;
    const retry = failed ? this.backoff(o, attempts, now) : 0;
    let state = o.state, more = o.more ? 1 : 0, data: Buffer | null = null;
    if (a === "frames" && o.frames) {
      const prev = same ? this.open<{ slots: number; done: number[] }>(c.k, a, old!.data) : undefined;
      if (!same) this.dropArtifacts(c.id, a);
      const done = new Set(prev?.done ?? []);
      for (const item of o.frames.items) {
        if (done.has(item.slot) || done.size >= FRAME_SLOTS) continue;
        done.add(item.slot);
        this.insertVector(c.id, c.k, "frames", item.second, item.vec);
      }
      const slots = Math.max(prev?.slots ?? 0, o.frames.slots);
      const target = Math.min(slots, FRAME_SLOTS);
      more = !slots || done.size < target ? 1 : 0;
      state = done.size ? (more ? "partial" : "ready") : o.state;
      data = this.data.seal(Buffer.from(JSON.stringify({ slots, done: [...done].sort((x, y) => x - y) })), "d|" + c.k + "|" + a);
    } else {
      this.dropArtifacts(c.id, a);
      if (o.vec) this.insertVector(c.id, c.k, "clip", null, o.vec);
      if (o.parts || o.reason) {
        data = this.data.seal(Buffer.from(JSON.stringify({ parts:o.parts, blank:o.blank, bad:o.bad, done:o.done, reason:o.reason } satisfies Stored)), "d|" + c.k + "|" + a);
        if (o.parts) this.indexText(c.id * 8 + ANALYZERS.indexOf(a), indexed(o.parts));
      }
    }
    this.sql("INSERT OR REPLACE INTO results VALUES(?,?,?,?,?,?,?,?,?)").run(c.id, a, VERSIONS[a], input, state, attempts, retry, more, data);
    if (TEXTUAL.has(a)) this.readable.set(c.id*8+ANALYZERS.indexOf(a),!!o.parts?.some(x=>x.text.trim()));
    this.resultWrites++;
  }

  /** 保存一个文件的分析结果并更新路径记录。outcomes 为空时只确认路径仍在（续用已有结果）。 */
  record(p: Policy, file: Source, seen: string, outcomes: Partial<Record<Analyzer, Outcome>> = {}, now = Date.now()) {
    return this.batch(() => {
      const c = this.content(file, true)!;
      if (file.kind === "audio" || file.kind === "video") {
        // 删除最后一个来源时不会再调分析器，必须在登记新版本时主动撤下旧文字及向量。
        for (const a of ["assets", "tracks"] as const) {
          const previous = this.result(c.id, a);
          if (previous && !this.same(previous, a, file)) {
            this.dropArtifacts(c.id, a);
            this.dropMeaning(c.id);
            this.sql("DELETE FROM results WHERE cid=? AND analyzer=?").run(c.id, a);
          }
        }
      }
      for (const [a, o] of Object.entries(outcomes) as [Analyzer, Outcome][]) this.writeResult(c, a, file, o, now);
      const { state, pending } = this.aggregate(p, file, c.id);
      const h = this.hash("p|" + file.key), rev = this.hash("r|" + revision(file));
      const row = this.sql("SELECT * FROM files WHERE h=?").get(h) as FileRow | undefined;
      if (row && row.rev === rev && row.cid === c.id) {
        if (row.state !== state || row.seen !== seen || row.pending !== pending) {
          this.sql("UPDATE files SET state=?, seen=?, pending=? WHERE id=?").run(state, seen, pending, row.id);
          if (row.state !== state) { this.writes++; this.scope = undefined; }
        }
        // 重新上传相同内容、或以前的记录还没有修改时间：只更新记录，不影响分析结果。
        const known = file.modified === undefined ? undefined : this.header(row);
        if (known && known.file.modified !== file.modified) { this.baseCache = undefined; this.writeFile(row.id, h, { file, labels: known.labels }, c.id, rev, state, seen, pending, known.gt); }
        return state;
      }
      const prev = row && this.header(row);
      // 人工标签属于文件：编辑后保留；移动、改名后内容相同，从原来的路径带过来。
      const labels = prev ? prev.labels : this.siblingLabels(c.source ?? c.id, file);
      this.writeFile(row?.id, h, { file, labels }, c.id, rev, state, seen, pending, prev?.gt);
      // 副本换字幕后原编号可能已经无人引用，不让旧台词及向量留到下一轮全量。
      if (row && row.cid !== c.id && (file.kind === "audio" || file.kind === "video")
          && !this.referenced(row.cid)) this.dropContent(row.cid);
      // 内容又有现存的文件了（还原，或重新上传了同一份），不必再单独留着。
      this.sql("DELETE FROM parked WHERE cid=?").run(c.id);
      return state;
    });
  }
  private siblingLabels(cid: number, file: Source) {
    for (const row of this.sql("SELECT * FROM files WHERE cid=? LIMIT 20").all(cid) as FileRow[]) {
      const { labels } = this.header(row);
      if (labels?.length) return labels;
    }
    for (const row of this.sql("SELECT h,record FROM parked WHERE cid=? ORDER BY h=? DESC LIMIT 20").all(cid, this.hash("p|" + file.key))) {
      const head = this.parkedHeader(row);
      if (head.labels?.length && head.file.source === file.source && head.file.etag === file.etag) return head.labels;
    }
    return undefined;
  }
  private writeFile(id: number | undefined, h: string, head: Header, cid: number, rev: string, state: State, seen: string, pending: number, oldGt?: string) {
    const text = [head.file.key, ...Object.values(head.file.media).map(String), ...(head.labels ?? [])].join("\n");
    head.gt = this.hash("g|" + text);
    const record = this.records.seal(Buffer.from(JSON.stringify(head)), h);
    if (id === undefined) id = Number(this.sql("INSERT INTO files(h,record,cid,rev,state,seen,pending) VALUES(?,?,?,?,?,?,?) RETURNING id")
      .get(h, record, cid, rev, state, seen, pending)!.id);
    else this.sql("UPDATE files SET record=?, cid=?, rev=?, state=?, seen=?, pending=? WHERE id=?").run(record, cid, rev, state, seen, pending, id);
    if (head.gt !== oldGt) {
      this.sql("DELETE FROM grams WHERE doc=?").run(-id);
      this.indexText(-id, text.split("\n"));
    }
    this.uncache(id); this.writes++; this.scope = undefined;
  }
  private uncache(id: number) {
    // 只有总量上限要用到这个数，按平均大小扣除即可。
    if (this.headers.has(id)) this.headerBytes -= this.headerBytes / this.headers.size;
    this.headers.delete(id);
  }

  // ---------- 倒排表 ----------

  private gram(value: string) {
    let g = this.gramCache.get(value);
    if (g === undefined) {
      g = createHmac("sha256", this.gramKey).update(value).digest().readUIntBE(0, 6);
      if (this.gramCache.size >= 200_000) this.gramCache.clear();
      this.gramCache.set(value, g);
    }
    return g;
  }
  /** 正文与查询使用同一套二元组：任何长度不少于 2 的子串，其二元组都在原文的集合里。 */
  private grams(texts: string[]) {
    const out = new Set<number>();
    for (const text of texts) {
      const chars = Array.from(normalize(text));
      for (let i = 0; i + 1 < chars.length; i++) {
        const pair = chars[i] + chars[i + 1];
        if (/^\s\s$/.test(pair)) continue;
        out.add(this.gram(pair));
      }
    }
    return out;
  }
  private indexText(doc: number, texts: string[]) { this.indexGrams(doc, this.grams(texts)); }
  private indexGrams(doc: number, grams: Set<number>) {
    const insert = this.sql("INSERT OR IGNORE INTO grams VALUES(?,?)");
    for (const g of grams) insert.run(g, doc);
  }
  /** 返回包含查询全部二元组的文档；查询少于 2 个字符时返回 undefined（需要逐项核对）。 */
  private candidates(q: string): Set<number> | undefined {
    const gs = [...this.grams([q])];
    if (!gs.length) return undefined;
    const count = this.sql("SELECT count(*) AS n FROM grams WHERE g=?"), posting = this.sql("SELECT doc FROM grams WHERE g=?");
    const has = this.sql("SELECT 1 FROM grams WHERE g=? AND doc=?");
    const ordered = gs.map(g => ({ g, n: Number(count.get(g)!.n) })).sort((a, b) => a.n - b.n);
    let set = new Set<number>(posting.all(ordered[0].g).map(r => Number(r.doc)));
    for (const { g, n } of ordered.slice(1)) {
      if (!set.size) break;
      if (n <= set.size * 8) {
        const other = new Set(posting.all(g).map(r => Number(r.doc)));
        set = new Set([...set].filter(doc => other.has(doc)));
      } else set = new Set([...set].filter(doc => has.get(g, doc)));
    }
    return set;
  }

  // ---------- 向量 ----------

  private quantize(vec: Float32Array) {
    let max = 0;
    for (const v of vec) max = Math.max(max, Math.abs(v));
    const scale = max / 127 || 1, payload = Buffer.alloc(4 + vec.length);
    payload.writeFloatLE(scale, 0);
    for (let i = 0; i < vec.length; i++) payload.writeInt8(Math.round(vec[i] / scale), 4 + i);
    return payload;
  }
  private insertVector(cid: number, k: string, a: "clip" | "frames", second: number | null, vec: Float32Array) {
    const payload = this.quantize(vec);
    this.sql("INSERT INTO vectors(cid,analyzer,second,v) VALUES(?,?,?,?)").run(cid, a, second, this.vecBox.seal(payload, "v|" + k));
    if (this.matrix?.n === MATRIX_LIMIT) this.matrix = undefined;
    if (this.matrix) this.push(this.matrix, cid, a === "frames", second ?? 0, payload);
  }
  private push(m: Matrix, cid: number, frame: boolean, second: number, payload: Buffer) {
    if (payload.length !== 516) throw new Error("索引校验失败");
    if (m.n === m.cid.length) {
      const cap = Math.max(1024, m.n * 2), grow = <T extends Int8Array | Float32Array | Float64Array | Int32Array | Uint8Array>(a: T, size: number) => {
        const next = new (a.constructor as new (n: number) => T)(size); next.set(a); return next;
      };
      m.data = grow(m.data, cap * 512); m.scale = grow(m.scale, cap); m.cid = grow(m.cid, cap); m.second = grow(m.second, cap); m.frame = grow(m.frame, cap);
    }
    m.data.set(new Int8Array(payload.buffer, payload.byteOffset + 4, 512), m.n * 512);
    m.scale[m.n] = payload.readFloatLE(0); m.cid[m.n] = cid; m.second[m.n] = second; m.frame[m.n] = frame ? 1 : 0;
    m.n++;
  }
  releaseVectors() {
    this.meanings=undefined;
    this.matrix=undefined;
    this.meaningBlocks=[];
  }
  vectorStats = {total:0,compared:0,loadMs:0,streamed:false};
  private *matrices(meaning:boolean): Generator<Matrix> {
    const cached = meaning ? this.meanings : this.matrix;
    if (cached) { yield cached; return; }
    const count = Number(this.sql(meaning ? "SELECT count(*) AS n FROM meanings" : "SELECT count(*) AS n FROM vectors").get()!.n);
    const stream = count > MATRIX_LIMIT;
    const query = meaning
      ? this.sql("SELECT m.cid,m.seq,m.v,c.k FROM meanings m JOIN contents c ON c.id=m.cid WHERE (m.cid,m.seq)>(?,?) ORDER BY m.cid,m.seq LIMIT ?")
      : this.sql("SELECT v.id,v.cid,v.analyzer,v.second,v.v,c.k FROM vectors v JOIN contents c ON c.id=v.cid WHERE v.id>? ORDER BY v.id LIMIT ?");
    let last = 0, seq = -1;
    const blocks=stream && meaning ? this.meaningBlocks : undefined;
    let block=0, m=emptyMatrix();
    for (;;) {
      // 改写、清理或释放内存后不能再把旧遍历生成的批次放回当前缓存。
      if (blocks && blocks===this.meaningBlocks && block<blocks.length) {
        const cached=blocks[block++];
        last=cached.cid[cached.n-1]; seq=cached.second[cached.n-1];
        yield cached;
        continue;
      }
      const rows = meaning ? query.all(last,seq,MATRIX_BATCH) : query.all(last,MATRIX_BATCH);
      if (!rows.length) break;
      if (stream) m.n = 0;
      for (const r of rows) {
        const payload = this.vecBox.open(r.v as Uint8Array, meaning ? "m|"+r.k+"|"+r.seq : "v|"+r.k);
        if (!payload) throw new Error("索引校验失败");
        this.push(m,Number(r.cid),r.analyzer==="frames",Number(meaning ? r.seq : r.second ?? 0),payload);
        last = Number(meaning ? r.cid : r.id);
        if (meaning) seq = Number(r.seq);
      }
      if (blocks && blocks===this.meaningBlocks && block===blocks.length && (block+2)*MATRIX_BATCH<MATRIX_LIMIT) {
        blocks.push(m); block++;
        yield m;
        m=emptyMatrix();
      } else if (stream) yield m;
      if (rows.length < MATRIX_BATCH) break;
    }
    if (!stream) {
      if (meaning) this.meanings = m; else this.matrix = m;
      yield m;
    }
  }
  private clipVector(cid:number) {
    const row = this.sql("SELECT v.v,c.k FROM vectors v JOIN contents c ON c.id=v.cid WHERE v.cid=? AND v.analyzer='clip' LIMIT 1").get(cid);
    if (!row) return;
    const data = this.vecBox.open(row.v as Uint8Array, "v|" + row.k);
    if (!data || data.length!==516) throw new Error("索引校验失败");
    const scale = data.readFloatLE(0);
    return Float32Array.from(new Int8Array(data.buffer,data.byteOffset+4,512), x => x*scale);
  }
  // ---------- 路径记录 ----------

  private header(row: { id: number; h: string; record: Uint8Array }): Header {
    const cached = this.headers.get(row.id);
    if (cached) return cached;
    const plain = this.records.open(row.record, row.h);
    if (!plain) throw new Error("索引校验失败");
    const h = JSON.parse(plain.toString()) as Header;
    if (this.hash("p|" + h.file.key) !== row.h) throw new Error("索引校验失败");
    if (this.headers.size < 65_536 && this.headerBytes < 48 * 1024 ** 2) {
      this.headers.set(row.id, h);
      this.headerBytes += row.record.byteLength;
    }
    return h;
  }
  lookup(key: string): Lookup | undefined {
    const row = this.sql("SELECT * FROM files WHERE h=?").get(this.hash("p|" + key)) as FileRow | undefined;
    return row && { ...this.header(row), id: row.id, cid: row.cid, revision: row.rev, state: row.state };
  }
  valid(hit: Hit, file: Source) {
    if (file.key !== hit.key || this.hash("r|" + revision(file)) !== hit.revision) return false;
    if (hit.via !== "assets" && hit.via !== "tracks") return true;
    const entry = this.lookup(file.key);
    return !!entry && entry.revision === hit.revision && this.same(this.result(entry.cid, hit.via), hit.via, file);
  }
  /** 文本结果（PDF 的无文字页用于决定 OCR 范围）。 */
  stored(file: Source, a: Analyzer) {
    const c = this.content(file, false);
    const r = c && this.result(c.id, a);
    if (!c || !r || !this.same(r, a, file)) return undefined;
    return this.open<Stored>(c.k, a, r.data);
  }
  framesDone(file: Source) { return this.stored(file, "frames")?.done ?? []; }
  /** 等待本机内容或模型的文件，供增量处理逐批取用。 */
  pendingFiles(after: number, limit = 200) {
    return (this.sql(`SELECT id,h,record,EXISTS(SELECT 1 FROM results r WHERE r.cid=f.cid AND r.state='model' AND r.analyzer NOT IN ('ocr','speech')) AS model
        FROM files f WHERE pending=1 AND id>? ORDER BY id LIMIT ?`).all(after, limit) as (FileRow & { model: number })[])
      .map(row => ({ id: row.id, file: this.header(row).file, model: row.model === 1 }));
  }
  /** 只在主动查看或导出诊断时统计，不随进度轮询扫描结果表。 */
  retryStats(now=Date.now()) {
    const row = this.sql(`SELECT count(*) AS total, count(*) FILTER (WHERE retry<=?) AS due,
      count(*) FILTER (WHERE retry=?) AS stopped, min(retry) FILTER (WHERE retry<?) AS next
      FROM results WHERE retry>0 AND EXISTS(SELECT 1 FROM files WHERE files.cid=results.cid)`).get(now,NEVER,NEVER)!;
    return {scheduled:Number(row.total)-Number(row.stopped),due:Number(row.due),stopped:Number(row.stopped),
      nextMs:row.next===null ? undefined : Math.max(0,Number(row.next)-now)};
  }
  /** 按重试时间取一小批，不必等下一次全量核对。每个内容只取一个路径。 */
  due(now = Date.now()) {
    const rows = this.sql(`SELECT f.id,f.h,f.record FROM results r JOIN files f ON f.id=(
      SELECT id FROM files WHERE cid=r.cid LIMIT 1) WHERE r.retry>0 AND r.retry<=? ORDER BY r.retry LIMIT 200`).all(now);
    return [...new Set(rows.map(row=>this.header(row as FileRow).file.key))];
  }
  /** 让超过重试次数的失败项在下次扫描时重新分析。 */
  retryFailed() {
    const changed = this.sql("UPDATE results SET attempts=0, retry=0 WHERE state='failed' OR (more=1 AND attempts>0)").run().changes;
    return Number(changed);
  }

  /** 让一个文件里失败、读不了的分析重新做一次；已经有结果的部分不动。 */
  redo(key: string) {
    const entry = this.lookup(key);
    if (!entry) return 0;
    return this.batch(()=>{
      const restarted = this.sql("UPDATE results SET attempts=0,retry=0 WHERE cid=? AND more=1").run(entry.cid).changes;
      const removed = this.sql("DELETE FROM results WHERE cid=? AND state IN ('failed','unsupported','large')").run(entry.cid).changes;
      return Number(restarted)+Number(removed);
    });
  }

  /** sweep：顺带清掉编辑后没有路径指向的旧内容，要扫描整张表，只在全量核对结束和改范围时做。
   *  park：文件可能在回收站，先留住有结果或标签的，由 parkedDue 逐批向服务器核对。 */
  private removeFiles(rows: { id: number }[], sweep = false, park = false) {
    const del = this.sql("DELETE FROM files WHERE id=? RETURNING h,record,cid"), grams = this.sql("DELETE FROM grams WHERE doc=?");
    const keep = this.sql("INSERT OR REPLACE INTO parked(h,record,cid) VALUES(?,?,?)"), analyzed = this.sql("SELECT 1 FROM results WHERE cid=? AND data IS NOT NULL LIMIT 1");
    const cids = new Set<number>();
    for (const { id } of rows) {
      grams.run(-id);
      const row = del.get(id) as { h: string; record: Uint8Array; cid: number } | undefined;
      if (row) {
        cids.add(Number(row.cid));
        if (park && (analyzed.get(row.cid) || this.parkedHeader(row).labels?.length)) keep.run(row.h, row.record, row.cid);
      }
      this.uncache(id);
    }
    // 改名、移动和仍有副本的内容照常使用，不需要留。
    const live = this.sql("SELECT 1 FROM files WHERE cid=? LIMIT 1"), unpark = this.sql("DELETE FROM parked WHERE cid=?");
    for (const cid of cids) if (live.get(cid)) unpark.run(cid);
    this.dropOrphans(cids, sweep);
    if (rows.length) { this.scope = undefined; this.writes++; }
  }
  private referenced(cid: number) {
    return !!this.sql("SELECT 1 FROM files WHERE cid=? LIMIT 1").get(cid) || !!this.sql("SELECT 1 FROM parked WHERE cid=? LIMIT 1").get(cid);
  }
  private dropOrphans(cids: Iterable<number>, sweep = false) {
    const orphans = sweep ? this.sql("SELECT id FROM contents c WHERE NOT EXISTS(SELECT 1 FROM files f WHERE f.cid=c.id) AND NOT EXISTS(SELECT 1 FROM parked p WHERE p.cid=c.id)").all().map(r => Number(r.id))
      : [...cids].filter(cid => !this.referenced(cid));
    // 一次删除很多时，逐份作废不如下次检索整体重读。
    if (orphans.length > 200) { this.matrix = undefined; this.meanings = undefined; }
    for (const cid of orphans) this.dropContent(cid);
    if (orphans.length) { this.scope = undefined; this.writes++; }
  }

  // ---------- 回收站里的文件 ----------

  private parkedHeader(row: { h?: unknown; record?: unknown }): Header {
    const plain = this.records.open(row.record as Uint8Array, String(row.h));
    if (!plain) throw new Error("索引校验失败");
    return JSON.parse(plain.toString()) as Header;
  }
  /** 上次核对早于 before 的，每批最多 200 个。刚移走的还没核对过，总会包括在内。 */
  parkedDue(before: number) {
    return this.sql("SELECT id,h,record FROM parked WHERE checked<? ORDER BY checked,id LIMIT 200").all(before)
      .map(row => { const { source, etag, size } = this.parkedHeader(row).file; return { id: Number(row.id), source, etag, size }; });
  }
  /** kept 仍在回收站；gone 已永久删除，或只是移出了范围，结果一并清掉。 */
  settleParked(kept: number[], gone: number[], now = Date.now()) {
    this.batch(() => {
      const mark = this.sql("UPDATE parked SET checked=? WHERE id=?"), del = this.sql("DELETE FROM parked WHERE id=? RETURNING cid");
      for (const id of kept) mark.run(now, id);
      this.dropOrphans(new Set(gone.flatMap(id => { const row = del.get(id); return row ? [Number(row.cid)] : []; })));
    });
  }
  /** 回收站有变化：下次更新时全部重新核对。 */
  recheckParked() { this.sql("UPDATE parked SET checked=0 WHERE checked>0").run(); }
  /** 是否达到空间额度。先放弃回收站里文件的结果，不让它们挡住现有文件的分析。 */
  over(limit: number) {
    if (this.bytes() < limit) return false;
    if (!this.sql("SELECT 1 FROM parked LIMIT 1").get()) return true;
    this.batch(() => this.dropOrphans(this.sql("DELETE FROM parked RETURNING cid").all().map(row => Number(row.cid))));
    return this.bytes() >= limit;
  }

  private dropContent(cid: number) {
    for (const a of ANALYZERS) this.dropArtifacts(cid, a);
    this.dropMeaning(cid);
    this.sql("DELETE FROM results WHERE cid=?").run(cid);
    this.sql("DELETE FROM contents WHERE id=?").run(cid);
  }
  finish(seen: string) {
    this.batch(() => this.removeFiles(this.sql("SELECT id FROM files WHERE seen<>?").all(seen).map(r => ({ id: Number(r.id) })), true, true));
  }
  /** 按路径移除记录：文件已被删除、移走或移出范围。内容仍有其他路径、或文件还在回收站时保留分析结果。 */
  forget(keys: string[]) {
    if (!keys.length) return;
    this.batch(() => {
      const find = this.sql("SELECT id FROM files WHERE h=?");
      const rows = keys.flatMap(key => { const row = find.get(this.hash("p|" + key)); return row ? [{ id: Number(row.id) }] : []; });
      if (rows.length) this.removeFiles(rows, false, true);
    });
  }
  /** 只留本轮已见的数字行号，避免在大目录核对期间持有完整路径和清单。 */
  rememberPresent(files:Source[], present:Set<number>) {
    const find = this.sql("SELECT id FROM files WHERE h=?");
    for (const file of files) {
      const row = find.get(this.hash("p|"+file.key));
      if (row) present.add(Number(row.id));
    }
  }
  async absentUnder(root:string,present:Set<number>,cancelled:()=>boolean) {
    const absent:number[] = [];
    let n=0;
    for (const row of this.fileRows()) {
      if (!present.has(row.id) && this.header(row).file.key.startsWith(root)) absent.push(row.id);
      if (++n%1024===0) { await yieldTurn(); if (cancelled()) throw new Error("已停止"); }
    }
    return absent;
  }
  forgetRows(ids:number[]) {
    if (ids.length) this.batch(()=>this.removeFiles(ids.map(id=>({id})),false,true));
  }
  /** 设置变化后立即撤下范围外的文件和已关闭分析的结果，不等下一次全量扫描。 */
  prune(p: Policy) {
    const visible = visibleAnalyzers(p);
    this.batch(() => {
      this.matrix = undefined; this.meanings = undefined;
      for (const a of ANALYZERS) {
        if (visible.has(a)) continue;
        const cids = this.sql("SELECT cid FROM results WHERE analyzer=?").all(a).map(r => Number(r.cid));
        for (const cid of cids) { this.dropArtifacts(cid, a); if (TEXTUAL.has(a)) this.dropMeaning(cid); }
        this.sql("DELETE FROM results WHERE analyzer=?").run(a);
      }
      const gone: { id: number }[] = [];
      for (const row of this.sql("SELECT id,h,record FROM files").iterate() as Iterable<FileRow>)
        if (!allowed(p, this.header(row).file)) gone.push({ id: row.id });
      const out = this.sql("SELECT id,h,record FROM parked").all().filter(row => !allowed(p, this.parkedHeader(row).file));
      for (const row of out) this.sql("DELETE FROM parked WHERE id=?").run(row.id);
      this.removeFiles(gone, true);
      this.resetMemory();
    });
  }

  tag(hit: Hit, values: unknown) {
    const head = this.lookup(hit.key);
    if (!head || hit.revision !== head.revision) throw Error("索引已变更");
    if (!Array.isArray(values) || values.length > 16 || values.some(v => typeof v !== "string" || v.length > 32)) throw Error("标签无效");
    const next = [...new Set(values.map(v => (v as string).trim().normalize("NFKC")).filter(Boolean))];
    const row = this.sql("SELECT * FROM files WHERE id=?").get(head.id) as FileRow;
    this.batch(() => this.writeFile(row.id, row.h, { file: head.file, labels: next }, row.cid, row.rev, row.state, row.seen, row.pending, head.gt));
    return next;
  }
  /** 播放时采集的画面。只补充尚未采样的 30 秒时间格。 */
  addFrame(p: Policy, file: Source, seen: string, second: number, vec: Float32Array) {
    if (!p.playback || file.kind !== "video" || !allowed(p, file)) throw new Error("未开启播放采样");
    const slot = Math.floor(second / 30);
    if (!Number.isFinite(second) || second < 0 || slot >= FRAME_SLOTS || this.framesDone(file).includes(slot)) return false;
    this.record(p, file, seen, { frames: { state: "partial", frames: { slots: 0, items: [{ slot, second, vec }] } } });
    return true;
  }
  savedSearches() { return this.get<any[]>("saved_searches") ?? []; }
  saveSearch(value:unknown) {
    const list=this.savedSearches();
    if (!value || typeof value!=="object") throw Error("智能文件夹条件无效");
    const item=value as {name?:unknown;query?:unknown};
    if (typeof item.name!=="string" || !item.name.trim() || item.name.length>48 || !item.query || typeof item.query!=="object") throw Error("智能文件夹名称或条件无效");
    const name=item.name.trim();
    if (list.length>=64 || list.some(x=>x.name===name)) throw Error("智能文件夹已满或名称重复");
    const saved={id:randomUUID(),name,query:item.query}; this.set("saved_searches",[...list,saved]); return saved;
  }
  deleteSearch(id:unknown) { const list=this.savedSearches().filter(x=>x.id!==id); this.set("saved_searches",list); return list; }

  // ---------- 知识库（knowledge.ts，§18） ----------

  bases() { return this.get<Base[]>("knowledge") ?? []; }
  setBases(list: Base[], moving = false) {
    this.batch(() => {
      this.set("knowledge", list);
      if (!moving) this.pruneMeanings(list);
    });
  }
  /** 与下载模型和后台分析解耦，暂停、未安装模型时也要撤下已移出所有库的向量。 */
  pruneMeanings(list:Base[]) {
    if (!this.sql("SELECT 1 FROM meant LIMIT 1").get()) return;
    if (!list.length) {
      this.db.exec("DELETE FROM meanings; DELETE FROM meant");
      this.meaningBlocks=[]; this.meanings = undefined; this.resultWrites++;
      return;
    }
    const gone = new Set(this.sql("SELECT cid FROM meant").all().map(row=>Number(row.cid)));
    for (const row of this.sql("SELECT id,h,record,cid FROM files WHERE cid IN (SELECT cid FROM meant)").iterate() as Iterable<FileRow>) {
      if (gone.has(row.cid) && list.some(b=>inside(b,this.header(row).file.key))) gone.delete(row.cid);
    }
    if (gone.size > 200) this.meanings = undefined;
    for (const cid of gone) this.dropMeaning(cid);
    if (gone.size) this.resultWrites++;
  }
  hasText(visible:Set<Analyzer>,cid:number,file:Source) {
    const hasWord=this.sql("SELECT 1 FROM grams WHERE doc=? LIMIT 1");
    for (const a of TEXTUAL) {
      if (!visible.has(a)) continue;
      const doc=cid*8+ANALYZERS.indexOf(a);
      if (!this.readable.has(doc)) {
        const result=this.result(cid,a,false);
        const ready=result && (result.state==="ready" || result.state==="partial");
        const has=ready && (!!hasWord.get(doc) || [...this.readyVolumes(cid,a,file)].some(v=>v.parts.some(x=>x.text.trim())));
        this.readable.set(doc,!!has);
      }
      if (this.readable.get(doc) && (a!=="assets" && a!=="tracks" || this.same(this.result(cid,a,false),a,file))) return true;
    }
    return false;
  }
  /** 各知识库的文件数与状态。每个文件只算一次路径判断，结果随写入次数缓存。 */
  private baseCache?: { key: string; value: Record<string, Record<string, number>>; samples: Record<string, Source[]>; coverage:Record<string,Coverage>; over:Record<string,number> };
  baseCounts(p: Policy, list: Base[]) {
    const key = JSON.stringify([this.revision, p, list.map(b => [b.id, b.folders, b.exclude, b.limit])]);
    if (this.baseCache?.key === key) return this.baseCache.value;
    const value: Record<string, Record<string, number>> = Object.fromEntries(list.map(b => [b.id, {}]));
    const samples: Record<string, Source[]> = Object.fromEntries(list.map(b => [b.id, []]));
    // 旧索引的加密结果没有正文计数字段。有倒排字对就有文字，单字/空白再读原结果判定。
    const coverage:Record<string,Coverage> = Object.fromEntries(list.map(b=>[b.id,{readable:0,partial:0,nameOnly:0,semantic:0}]));
    const over:Record<string,number> = Object.fromEntries(list.map(b=>[b.id,0]));
    const visible=visibleAnalyzers(p), semantic=new Set<number>();
    if (list.length) for(const r of this.sql("SELECT DISTINCT cid FROM meanings").iterate()) semantic.add(Number(r.cid));
    const newest = (top: Source[], file: Source) => {
      const at = top.findIndex(x => (x.modified ?? 0) < (file.modified ?? 0));
      if (at >= 0 || top.length < 4) { top.splice(at < 0 ? top.length : at, 0, file); top.length = Math.min(4, top.length); }
    };
    for (const row of list.length ? this.sql("SELECT id,h,record,cid,state FROM files").iterate() as Iterable<FileRow> : []) {
      const { file } = this.header(row);
      if (!allowed(p, file)) continue;
      let has:boolean|undefined;
      for (const b of list) if (inside(b, file.key)) {
        value[b.id][row.state] = (value[b.id][row.state] ?? 0) + 1;
        if (row.state === "waiting" && file.kind !== "video" && file.size > fetchLimit(b)) over[b.id]++;
        const c=coverage[b.id];
        has ??= this.hasText(visible,row.cid,file);
        if (!has) c.nameOnly++;
        else {
          if (row.state==="ready") c.readable++; else c.partial++;
          if (semantic.has(row.cid)) c.semantic++;
        }
        newest(samples[b.id], file);
      }
    }
    this.baseCache = { key, value, samples, coverage, over };
    return value;
  }
  /** 等待本机内容、又超过自动下载上限的文件数。 */
  baseOver(p:Policy,list:Base[]) { this.baseCounts(p,list); return this.baseCache!.over; }
  baseCoverage(p:Policy,list:Base[]) { this.baseCounts(p,list); return this.baseCache!.coverage; }
  /** 每个知识库最近更新的几个文件，与数量同一次统计。 */
  baseSamples(p: Policy, list: Base[]) { this.baseCounts(p, list); return this.baseCache!.samples; }
  /** 知识库里的内容编号与文件编号。查找只在这个范围里算，不受其余文件数量影响。 */
  private within?: { key: string; newest:Float64Array; cids:Map<number,number>; byFile:Map<number,number> };
  private baseScope(p: Policy, list: Base[]) {
    const key = JSON.stringify([this.writes, p.roots, p.exclude, p.kinds, list.map(b => [b.folders, b.exclude])]);
    if (this.within?.key === key) return this.within;
    const cids = new Map<number,number>(), byFile = new Map<number,number>();
    // 与粗排同分时的顺序一致。只缓存行号，避免每次常见词查询都读取所有候选的密文和文件头。
    const ordered: (Sortable & {id:number})[] = [];
    for (const row of this.sql("SELECT id,h,record,cid FROM files").iterate() as Iterable<FileRow>) {
      const {file} = this.header(row);
      if (!allowed(p,file) || !list.some(b=>inside(b,file.key))) continue;
      byFile.set(row.id,row.cid);
      if (!cids.has(row.cid)) cids.set(row.cid,row.id);
      ordered.push({id:row.id,key:file.key,modified:file.modified,size:file.size});
    }
    ordered.sort(newest);
    return this.within = {key,cids,byFile,newest:Float64Array.from(ordered,row=>row.id)};
  }
  /** 知识库里的文件，按路径排列。 */
  baseFiles(p: Policy, list: Base[], query: string, offset: number, limit: number, state?: string) {
    const q = normalize(query).trim();
    const key = JSON.stringify([this.writes, p.roots, p.exclude, p.kinds, list.map(b => [b.folders, b.exclude]), q, state]);
    if (this.listing?.key !== key) {
      // 仅保留最近一组条件的有序行号，不在数据库保存明文路径。翻页只读取本页。
      const found: { id:number; key:string }[] = [];
      const rows = state ? this.sql("SELECT id,h,record FROM files WHERE state=?").iterate(state)
        : this.sql("SELECT id,h,record FROM files").iterate();
      for (const row of rows as Iterable<FileRow>) {
        const { file } = this.header(row);
        if (allowed(p,file) && list.some(b => inside(b,file.key)) && (!q || normalize(file.key).includes(q)))
          found.push({id:row.id,key:file.key});
      }
      found.sort(byKey);
      this.listing = {key, ids:Float64Array.from(found, row=>row.id)};
    }
    const ids = this.listing.ids, byId = this.sql("SELECT id,h,record,state FROM files WHERE id=?");
    const items = Array.from(ids.subarray(offset,offset+limit),id=>{
      const row = byId.get(id) as FileRow;
      return {file:this.header(row).file,state:row.state};
    });
    return {total:ids.length,items};
  }
  /**
   * 还没有含义向量的知识库内容，每份一个代表文件。只属于知识库的文件才计算；不再属于任何知识库的向量在这里清掉。
   * 正文还没提取出来的不算，等有了结果再处理。
   */
  meaningQueue(p: Policy, list: Base[]) {
    const wanted = new Map<number, Source>();
    for (const row of this.sql("SELECT id,h,record,cid,state FROM files").iterate() as Iterable<FileRow>) {
      const { file } = this.header(row);
      if ((row.state === "ready" || row.state === "partial") && allowed(p, file) && list.some(b => inside(b, file.key))) wanted.set(row.cid, file);
    }
    const done = this.sql("SELECT cid FROM meant").all().map(r => Number(r.cid)), gone = done.filter(cid => !wanted.has(cid));
    if (gone.length) this.batch(() => gone.forEach(cid => this.dropMeaning(cid)));
    done.forEach(cid => wanted.delete(cid));
    return [...wanted].map(([cid, file]) => ({ cid, file }));
  }
  private reread(name: string, version: number, kinds: Kind[]) {
    if (this.get<number>(name) !== version) this.batch(() => {
      const old = new Set<number>();
      for (const row of this.sql("SELECT id,h,record,cid FROM files").iterate() as Iterable<FileRow>)
        if (kinds.includes(this.header(row).file.kind)) old.add(row.cid);
      for (const row of this.sql("SELECT h,record,cid FROM parked").iterate())
        if (kinds.includes(this.parkedHeader(row).file.kind)) old.add(Number(row.cid));
      for (const cid of old) {
        this.sql("UPDATE results SET more=1,retry=0 WHERE cid=? AND analyzer='text' AND state IN ('ready','partial')").run(cid);
        this.dropMeaning(cid);
      }
      if (old.size) this.set("versions", "");
      this.set(name, version);
    });
  }
  meaningTexts(p: Policy, file: Source, volume = 0) { return chunks(this.volumes(p, file).load(volume)).map(c => c.text); }
  /** 还没有向量的卷。很长的文档一卷一卷地算，算完一卷保存一卷。 */
  meaningVolumes(p: Policy, file: Source, cid: number) {
    const has = this.sql("SELECT 1 FROM meanings WHERE cid=? AND seq>=? AND seq<? LIMIT 1"), { count } = this.volumes(p, file);
    return Array.from({ length: count }, (_, v) => v).filter(v => count === 1 || !has.get(cid, v * SPAN, (v + 1) * SPAN));
  }
  /** 保存一份内容的全部向量。写入前正文有变化（revision 以外的重新分析）时由调用方重新取文字，这里只按编号整份替换。 */
  saveMeaning(cid: number, vecs: Float32Array[], volume = 0, last = true) {
    this.batch(() => {
      const k = this.contentK(cid);
      if (!k) return;
      if (this.sql("SELECT 1 FROM volumes WHERE cid=? AND analyzer='text' LIMIT 1").get(cid)) this.dropVectors(cid, volume, volume + 1); else this.dropMeaning(cid);
      if (vecs.length) this.meaningBlocks=[];
      const insert = this.sql("INSERT INTO meanings VALUES(?,?,?)");
      vecs.forEach((vec, i) => {
        const seq = volume * SPAN + i, payload = this.quantize(vec);
        insert.run(cid, seq, this.vecBox.seal(payload, `m|${k}|${seq}`));
        if (this.meanings?.n === MATRIX_LIMIT) this.meanings = undefined;
        if (this.meanings) this.push(this.meanings, cid, false, seq, payload);
      });
      if (last) this.sql("INSERT OR REPLACE INTO meant VALUES(?)").run(cid);
      this.resultWrites++;
    });
  }
  /** 按类型整理一段正文：合并扫描页，补上章节、表头。carry 是前一卷末尾的状态，处理后更新。 */
  private arrange(file: Source, text: Block[], ocr: Block[], carry: Carry = {}): Block[] {
    if (file.kind === "spreadsheet") return withHeaders(text, carry);
    if (/\.(?:csv|tsv)$/i.test(file.key)) return withColumns(text, carry);
    // 代码与配置里 # 开头的行不是标题。
    const parsed = file.kind !== "text", marked = parsed || /\.(?:md|markdown|mdx)$/i.test(file.key), body = mergePages(text, ocr);
    return marked || /\.txt$/i.test(file.key) ? withSections(body, marked, parsed, carry) : body;
  }
  finishMeaning(cid: number) { this.sql("INSERT OR REPLACE INTO meant VALUES(?)").run(cid); }
  /** 一份文件的全部可见文字，按阅读顺序排列。很长的文档分成多卷，用到哪一卷才解密哪一卷。 */
  volumes(p: Policy, file: Source): Volumes {
    const visible = visibleAnalyzers(p), text = visible.has("text") ? this.stored(file, "text") : undefined;
    const get = (a: Analyzer) => visible.has(a) ? blocks(this.stored(file, a)?.parts ?? []) : [];
    if (!text?.long) return { count: 1, load: () => [...this.arrange(file, blocks(text?.parts ?? []), get("ocr")), ...get("speech"), ...get("assets"), ...get("tracks")] };
    const c = this.content(file, false)!, { dir } = text.long, scanned = visible.has("ocr") ? this.stored(file, "ocr") : undefined;
    return { count: dir.length, ranges: dir, load: v => {
      const plain = this.data.open(this.sql("SELECT data FROM volumes WHERE cid=? AND analyzer='text' AND vol=?").get(c.id, v)?.data as Uint8Array ?? new Uint8Array(0), `s|${c.k}|text|${v}`);
      if (!plain) throw new Error("索引校验失败");
      const { parts, carry } = JSON.parse(inflateRawSync(plain).toString()) as { parts: Part[]; carry?: Carry }, [from, to] = dir[v].page ?? [0, -1];
      const ocr = [...scanned?.parts ?? [], ...(scanned?.long?.dir ?? []).flatMap((r, i) => overlaps(r, dir[v]) ? this.volume(c.id, c.k, "ocr", i) : [])];
      return this.arrange(file, blocks(parts), blocks(ocr.filter(x => x.page! >= from && x.page! <= to)), carry);
    } };
  }
  /** 整份正文。很长的文档会全部解密，只用于确定不长的内容和测试。 */
  document(p: Policy, file: Source): Block[] { const { count, load } = this.volumes(p, file); return Array.from({ length: count }, (_, v) => load(v)).flat(); }
  /**
   * 分卷的文档里最可能命中的几卷。过滤表只能说明两个字在这一卷里都出现过，常见的字几乎每卷都有；
   * 候选比要看的多时，再核对原文里是不是真有这些词，否则真正写着它的一卷可能排不进来。最多核对 budget 卷。
   */
  private async likely(p: Policy, file: Source, cid: number, { count, ranges }: Volumes, units: { text: string; weight: number }[], limit: number, budget: number, cancelled: () => boolean) {
    if (count === 1) return { picked: [0], checked: 0 };
    const k = this.contentK(cid), text = this.sieves(cid, k, "text"), ocr = visibleAnalyzers(p).has("ocr") ? this.sieves(cid, k, "ocr") : [];
    const pages = ocr.length ? this.stored(file, "ocr")?.long?.dir ?? [] : [], keys = units.map(u => this.sieveKeys(u.text));
    const near = (v: number) => pages.flatMap((r, i) => overlaps(r, ranges![v]) ? [i] : []);
    // 到处都有的词不用来分辨是哪一卷。
    const order = (found: { v: number; has: boolean[] }[]) => {
      const values = units.map((u, i) => { const n = found.reduce((t, x) => t + Number(x.has[i]), 0); return u.weight * Math.log(1 + (found.length - n + 0.5) / (n + 0.5)); });
      return found.map(({ v, has }) => ({ v, score: values.reduce((t, value, i) => t + (has[i] ? value : 0), 0) })).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.v - b.v).map(x => x.v);
    };
    const maybe = order(text.map((sieve, v) => { const all = [sieve, ...near(v).map(i => ocr[i])]; return { v, has: keys.map(key => all.some(s => s.has(key))) }; }));
    if (maybe.length <= limit) return { picked: maybe, checked: 0 };
    const checked = maybe.slice(0, Math.max(limit, budget)), real: { v: number; has: boolean[] }[] = [];
    for (const [i, v] of checked.entries()) {
      const words = plain([...this.volume(cid, k, "text", v), ...near(v).flatMap(n => this.volume(cid, k, "ocr", n))].map(x => x.text).join("\n"));
      real.push({ v, has: units.map(u => words.includes(u.text)) });
      if (i % 8 === 7) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
    }
    return { picked: order(real).slice(0, limit), checked: checked.length };
  }
  /** 片段序号对应的片段。 */
  chunkAt(source: Volumes, index: number) { const [v, i] = position(source, index); return v < source.count ? chunks(source.load(v))[i] : undefined; }
  /**
   * 多个关键词的片段检索。倒排表给出每个词的候选文件与出现范围，先按文件粗排，再解密前 120 个文件逐段打分。
   */
  async passages(p: Policy, list: Base[], terms: string[], cancelled: () => boolean, vector?: Float32Array, exactOnly=false,
    judge?: (texts: string[]) => Promise<number[] | undefined>) {
    const visible = visibleAnalyzers(p);
    const units: { text: string; weight: number; idf: number }[] = [], scores = new Map<number, number>(), scope = this.baseScope(p, list);
    // 全部查询词的分量，一处都没出现的词按最稀有计：用来判断关键词结果覆盖了多少。
    let whole = 0;
    const rarity = (n: number) => Math.log(1 + (Math.max(1,scope.cids.size) - n + 0.5) / (n + 0.5));
    for (const unit of exactOnly ? terms.map(t=>({text:normalize(t).trim(),weight:2})) : expand(terms)) {
      const docs = this.candidates(unit.text), matching = new Set<number>();
      for (const doc of docs ?? []) {
        if (doc<0 && scope.byFile.has(-doc)) matching.add(scope.byFile.get(-doc)!);
        if (doc>0 && scope.cids.has(Math.floor(doc/8)) && visible.has(ANALYZERS[doc%8])) matching.add(Math.floor(doc/8));
      }
      const n=matching.size, idf = rarity(n);
      whole += unit.weight * idf;
      if (!docs || !n) continue;
      units.push({ ...unit, idf });
      for (const doc of docs) {
        const key = doc<0 ? doc : Math.floor(doc/8);
        if (doc<0 ? !scope.byFile.has(-doc) : !scope.cids.has(key) || !visible.has(ANALYZERS[doc%8])) continue;
        scores.set(key,(scores.get(key) ?? 0)+unit.weight*idf*(doc<0 ? 0.5 : 1));
      }
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
    }
    if (!units.length && !vector) return [];
    const out:(Found & {cover:number})[] = [];
    const byId = this.sql("SELECT * FROM files WHERE id=?");
    // 同内容的副本共享正文得分，文件名加分只算到命中的那条路径。先去重再取 120 份。
    const best = new Map<number,{id:number;score:number;order:number}>();
    for (let i=0; scores.size && i<scope.newest.length; i++) {
      if (i && i%8192===0) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
      const id=scope.newest[i],cid=scope.byFile.get(id)!;
      const score=(scores.get(cid) ?? 0)+(scores.get(-id) ?? 0);
      if (score>(best.get(cid)?.score ?? 0)) best.set(cid,{id,score,order:i});
    }
    const top = [...best.values()].sort((a,b)=>b.score-a.score || a.order-b.order).slice(0,120);
    let budget = VOLUMES;
    for (const {id} of top) {
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
      const row = byId.get(id) as FileRow|undefined;
      if (!row || row.cid!==scope.byFile.get(id)) continue;
      const head=this.header(row);
      if (!allowed(p,head.file) || !list.some(b=>inside(b,head.file.key))) continue;
      const name = normalize(head.file.key), bonus = units.reduce((v, u) => v + (name.includes(u.text) ? u.weight * u.idf * 0.5 : 0), 0);
      const source = this.volumes(p, head.file), found: Passage[] = [];
      const { picked, checked } = await this.likely(p, head.file, row.cid, source, units, EACH, budget, cancelled);
      budget -= checked;
      for (const v of picked) {
        for (const item of rank(source.load(v), units)) found.push({ ...item, index: v * SPAN + item.index });
        if (source.count > 1) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
      }
      if (source.count > 1) { found.sort((a, b) => b.score - a.score); found.length = Math.min(3, found.length); }
      const cover = (text: string) => units.reduce((v, u) => v + (name.includes(u.text) || text.includes(u.text) ? u.weight * u.idf : 0), 0) / whole;
      for (const item of found) out.push({ ...item, score: item.score + bonus, cover: cover(plain(item.text)), file: head.file, revision: row.rev, state: row.state });
      if (!found.length && bonus) out.push({ text: "", index: -1, score: bonus, cover: cover(""), named: true, file: head.file, revision: row.rev, state: row.state });
    }
    out.sort((a, b) => Number(!!a.named)-Number(!!b.named) || b.score-a.score);
    // 只沾到一两个常见词的片段没有参考价值。
    const exact = out.filter(x => x.score >= out[0].score * 0.15).slice(0, 60);
    const bare = ({cover:_cover,...item}: Found & {cover:number}): Found => item;
    // 重排：判断不了（模型没装、超时）时按原来的顺序返回。
    const settle = async (merged: (Found & {cover:number})[], extra: (Found & {cover:number})[]) => {
      if (!judge || !merged.length && !extra.length) return merged.map(bare);
      const id = (x: Found) => x.file.key+"\n"+x.index, have = new Set(merged.map(id)), more = extra.filter(x => x.text && !have.has(id(x)) && have.add(id(x)));
      const first = merged.slice(0,RERANK_POOL), asked = [...first,...more].filter(x => x.text);
      const scores = asked.length ? await judge(asked.map(x => x.file.key.slice(x.file.key.lastIndexOf("/")+1).replace(/\.[^.]+$/,"")+"\n"+x.text)) : [];
      if (cancelled()) throw new Error("搜索已取消");
      if (scores?.length !== asked.length) return merged.map(bare);
      const score = new Map(asked.map((x,i) => [x,scores[i]]));
      return [...refine(first.map(item => ({item, score:score.get(item)})), more.map(item => ({item, score:score.get(item)!}))), ...merged.slice(RERANK_POOL)].map(bare);
    };
    if (!vector) return settle(exact,[]);
    const semantic = (await this.near(p,list,vector,cancelled,undefined,judge ? RERANK_EXTRA : 0)).map(x => ({...x, cover:0}));
    // 同一份资料有真实原文时不再另给一个空的文件名引用。
    const identity=(file:Source)=>{
      const key=this.contentKey(file);
      return file.kind==="audio" || file.kind==="video" ? this.mediaKey(file,key) : key;
    };
    const content = new Set(semantic.map(x=>identity(x.file)));
    const words = exact.filter(x=>!x.named || !content.has(identity(x.file)));
    // near 多给的几段（差距超过门槛）只作重排的候选，不参与合并。
    const close = semantic.filter(x=>x.score >= semantic[0].score - NEAR_GAP);
    return settle(blend(words,close,x=>identity(x.file)).slice(0,60), judge ? [...words.slice(0,RERANK_EXTRA),...semantic.slice(0,RERANK_EXTRA)] : []);
  }
  /** 只在一个文件里查找：稀有度按这个文件的片段计数（书里到处出现的人名不占分），不限制每个文件的段数。 */
  async passagesIn(p: Policy, file: Source, terms: string[], cancelled: () => boolean, vector?: Float32Array, limit = 15): Promise<Found[]> {
    const row = this.sql("SELECT * FROM files WHERE h=?").get(this.hash("p|" + file.key)) as FileRow | undefined;
    if (!row) return [];
    const head = this.header(row), source = this.volumes(p, head.file), words = expand(terms);
    const { picked } = await this.likely(p, head.file, row.cid, source, words, WITHIN, CHECK, cancelled);
    const seen = new Map<string, number>();
    let total = 0;
    for (const v of picked) {
      for (const c of chunks(source.load(v))) {
        const text = normalize(c.text).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
        total++;
        for (const { text: word } of words) if (text.includes(word)) seen.set(word, (seen.get(word) ?? 0) + 1);
      }
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
    }
    const units = words.flatMap(unit => { const n = seen.get(unit.text); return n ? [{ ...unit, idf: Math.log(1 + (total - n + 0.5) / (n + 0.5)) }] : []; });
    const exact: Found[] = [];
    for (const v of units.length ? picked : []) {
      for (const item of rank(source.load(v), units, limit * 2)) exact.push({ ...item, index: v * SPAN + item.index, file: head.file, revision: row.rev, state: row.state });
      if (source.count > 1) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
    }
    exact.sort((a, b) => b.score - a.score);
    exact.length = Math.min(exact.length, limit * 2);
    if (!vector) return exact.slice(0, limit);
    const semantic = await this.near(p, [], vector, cancelled, { cids: new Map([[row.cid, row.id]]), limit: limit * 2 });
    return fuse([exact, semantic], () => "", limit);
  }
  /** 含义最相近的片段，只看所选知识库；指定 only 时只看这一份内容。 */
  private async near(p: Policy, list: Base[], vector: Float32Array, cancelled: () => boolean, only?: { cids: Map<number,number>; limit: number }, wide = 0) {
    const scope = only?.cids ?? this.baseScope(p, list).cids, each = only?.limit ?? 3, byId = this.sql("SELECT * FROM files WHERE id=?");
    const best: { cid: number; index: number; score: number }[] = [];
    const trim = () => {
      // 合并排序每份内容最多三段，长文档重复段落不能占满语义候选。
      const seen = new Map<number,number>();
      best.sort((a,b)=>b.score-a.score);
      let n=0;
      for (const entry of best) {
        const used=seen.get(entry.cid) ?? 0;
        if (used>=each) continue;
        seen.set(entry.cid,used+1);
        best[n++]=entry;
        if (n===40) break;
      }
      best.length=n;
    };
    const metrics = {total:0,compared:0,loadMs:0,streamed:false};
    let loading=performance.now();
    for (const m of this.matrices(true)) {
      metrics.loadMs+=performance.now()-loading;
      metrics.total+=m.n;
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
      for (let i = 0; i < m.n; i++) {
        if (!scope.has(m.cid[i])) continue;
        metrics.compared++;
        let dot = 0;
        for (let j = 0, base = i * 512; j < 512; j++) dot += m.data[base + j] * vector[j];
        const score = dot * m.scale[i];
        if (score >= NEAR) best.push({ cid: m.cid[i], index: m.second[i], score });
        if (best.length >= 512) trim();
      }
      loading=performance.now();
    }
    metrics.loadMs=Math.round(metrics.loadMs);
    metrics.streamed=metrics.total>MATRIX_LIMIT;
    this.vectorStats=metrics;
    trim();
    const out: Found[] = [];
    const top = best.slice(0,40).filter((item,i)=>i<wide || item.score >= best[0].score - NEAR_GAP);
    // 同一份文档只解密一次，拣出命中的段落后立即释放其余文字。
    for (const cid of new Set(top.map(item=>item.cid))) {
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
      const row = byId.get(scope.get(cid)!) as FileRow | undefined;
      if (!row || row.cid!==cid) continue;
      const { file } = this.header(row), source=this.volumes(p,file), loaded=new Map<number,ReturnType<typeof chunks>>();
      const part=(index:number)=>{
        const [v,i]=position(source,index);
        if (v<source.count && !loaded.has(v)) loaded.set(v,chunks(source.load(v)));
        return loaded.get(v)?.[i];
      };
      for (const item of top) if (item.cid===cid && part(item.index))
        out.push({ ...part(item.index)!, index:item.index, score:item.score, near:true, file, revision:row.rev, state:row.state });
    }
    out.sort((a,b)=>b.score-a.score);
    if (cancelled()) throw new Error("搜索已取消");
    return out;
  }

  /**
   * 知识库里内容相近的文件：把这份文件的片段向量平均成一个方向，与其他文件的平均方向比较，再取最相近的一段作说明。
   * 长文件按平均比较，不会因为片段多而占便宜。还没有计算含义的返回 undefined。
   */
  async related(p: Policy, list: Base[], entry: Lookup, cancelled: () => boolean, limit = 12) {
    const scope = this.baseScope(p, list).cids;
    // 按内容编号逐份计算，避免给整个知识库的每个文件常驻一份 512 维浮点累加器。
    const rows = this.sql("SELECT seq,v FROM meanings WHERE cid=? ORDER BY seq");
    const sumOf = (cid:number, reference?:Float32Array) => {
      const k = this.contentK(cid), sum = new Float32Array(512);
      let best = -Infinity, index = -1, n = 0;
      for (const row of rows.iterate(cid)) {
        const v = this.vecBox.open(row.v as Uint8Array, "m|"+k+"|"+row.seq);
        if (!v || v.length!==516) throw new Error("索引校验失败");
        const scale=v.readFloatLE(0);
        let dot=0;
        for (let j=0;j<512;j++) {
          const x=v.readInt8(4+j)*scale;
          sum[j]+=x;
          if (reference) dot+=x*reference[j];
        }
        if (dot>best) { best=dot; index=Number(row.seq); }
        n++;
      }
      return n ? {sum,index} : undefined;
    };
    const own = sumOf(entry.cid)?.sum;
    if (!own) return undefined;
    const length = (v: Float32Array) => Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1, size = length(own);
    const near: {cid:number;score:number;index:number}[] = [];
    let tick=performance.now();
    for (const cid of scope.keys()) {
      if (performance.now()-tick>15) {
        await yieldTurn(); tick=performance.now();
        if (cancelled()) throw new Error("搜索已取消");
      }
      if (cid===entry.cid) continue;
      const other=sumOf(cid,own);
      if (!other) continue;
      let dot=0;
      for(let j=0;j<512;j++) dot+=own[j]*other.sum[j];
      const score=dot/size/length(other.sum);
      if (score >= RELATED) {
        near.push({cid,score,index:other.index});
        near.sort((a,b)=>b.score-a.score);
        if (near.length>limit) near.pop();
      }
    }
    const out: Found[] = [], byId = this.sql("SELECT * FROM files WHERE id=?");
    for (const { cid, score, index } of near) {
      if (score < near[0].score-RELATED_GAP) break;
      const row = byId.get(scope.get(cid)!) as FileRow | undefined;
      if (!row || row.cid!==cid) continue;
      const { file } = this.header(row);
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
      const chunk = this.chunkAt(this.volumes(p, file), index);
      if (chunk) out.push({ ...chunk, index, score, near: true, file, revision: row.rev, state: row.state });
    }
    return out;
  }

  // ---------- 检索 ----------

  private matches(p: Policy, query: Query, head: Header, root: string) {
    const file = head.file;
    return allowed(p, file) && file.key.startsWith(root) && (!query.kind || file.kind === query.kind) && (!query.since || (file.modified ?? 0) >= query.since) &&
      (!query.tag || !!head.labels?.some(t => normalize(t) === normalize(query.tag!)));
  }
  /** 当前条件下的覆盖数（已完成或部分完成 / 全部）。没有目录、类型和标签条件时直接按状态计数。 */
  private coverage(p: Policy, query: Query, root: string, imagesOnly: boolean) {
    if (!root && !query.kind && !query.tag && !query.since && !imagesOnly) {
      let total = 0, covered = 0;
      for (const row of this.sql("SELECT state,count(*) AS n FROM files GROUP BY state").all()) {
        total += Number(row.n);
        if (row.state === "ready" || row.state === "partial") covered += Number(row.n);
      }
      return { total, covered };
    }
    const key = JSON.stringify([this.writes, p, root, query.kind, query.tag, query.since, imagesOnly]);
    if (this.scope?.key === key) return this.scope;
    let total = 0, covered = 0;
    for (const row of this.sql("SELECT id,h,record,state FROM files").iterate() as Iterable<FileRow>) {
      const head = this.header(row);
      if (!this.matches(p, query, head, root) || imagesOnly && head.file.kind !== "image") continue;
      total++;
      if (row.state === "ready" || row.state === "partial") covered++;
    }
    this.scope = { key, total, covered };
    return this.scope;
  }
  /** 一个文件逐项分析到了哪一步，文件信息里说明原因用。 */
  steps(p: Policy, file: Source, cid: number) {
    return scanAnalyzers(p, file).map(a => {
      const r = this.result(cid, a,false), state: State = r && (this.same(r, a, file) || this.older(r, a)) ? r.state : "waiting";
      const detail = state==="failed" || state==="partial" ? this.stored(file,a) : undefined;
      return { analyzer: a, state: state === "ready" && a === "frames" && r?.more === 1 ? "partial" as State : state,
        ...(detail?.reason ? {reason:detail.reason} : {}),
        ...(r?.attempts ? {attempts:r.attempts, retryAt:r.retry===NEVER ? null : r.retry} : {}),
        ...(a==="text" && detail?.long?.open && detail.long.total ? {read:detail.long.read ?? 0,pages:detail.long.total} : {}),
        ...(detail?.bad?.length ? {bad:detail.bad.slice(0,20),badCount:detail.bad.length} : {}),
        ...(a==="ocr" && file.kind==="pdf" && detail?.done ? {completed:detail.done.length,total:this.stored(file,"text")?.blank?.length} : {}) };
    });
  }
  /** 一个文件夹（含子文件夹）里各状态的文件数。 */
  folderCounts(p: Policy, root: string) {
    const counts: Partial<Record<State, number>> = {};
    for (const row of this.sql("SELECT id,h,record,state FROM files").iterate() as Iterable<FileRow>) {
      const { file } = this.header(row);
      if (file.key.startsWith(root) && allowed(p, file)) counts[row.state] = (counts[row.state] ?? 0) + 1;
    }
    return counts;
  }
  count(p: Policy, root: string) { return this.coverage(p, {}, root, false); }
  private hit(row: FileRow, head: Header, part: Part, score: number, via: Hit["via"], extra: Partial<Hit> = {}): Hit {
    const f = head.file;
    // 解析时写在标题前的 # 只用来分段，不显示。
    const text = f.kind === "text" ? part.text : part.text.replace(/^#{1,6}\s+/, "");
    return { ...part, text, labels: head.labels, key: f.key, etag: f.etag, size: f.size, kind: f.kind, revision: row.rev, state: row.state, modified: f.modified,
      score, via, ref: randomUUID(), ...extra };
  }

  /** 分批取出候选，跨异步让步点不保留活动 SQLite 语句。 */
  private *fileRows() {
    const page = this.sql("SELECT * FROM files WHERE id>? ORDER BY id LIMIT 2048");
    let id = 0;
    for (;;) {
      const rows = page.all(id) as FileRow[];
      if (!rows.length) return;
      yield* rows;
      id = rows.at(-1)!.id;
    }
  }

  /** 分页快照不保留解密的正文，旧行被复用或版本变化时该位置留空。 */
  resolvePage(refs:PageRef[], q:string) {
    const stmt=this.sql("SELECT * FROM files WHERE id=?"), hits:Hit[]=[];
    const {words,omit}=searchTerms(q);
    for (const ref of refs) {
      const row=stmt.get(ref.id) as FileRow|undefined;
      if (!row || row.h!==ref.hash || row.rev!==ref.rev) continue;
      const head=this.header(row);
      let part:Part={text:row.state};
      if (ref.at!==undefined && ref.via) {
        const volume=Math.floor(ref.at/PLACE), index=ref.at%PLACE;
        let at=0, found:Part|undefined;
        for (const {parts} of this.readyVolumes(row.cid,ref.via as Analyzer,head.file,undefined,volume)) for (const x of locations(parts,[...words,...omit])) {
          if (at++===index) { found=x; break; }
        }
        if (!found || words.length && !words.some(w=>normalize(found.text).includes(w))) continue;
        part={...found,text:around(found.text,words)};
      } else if (ref.via==="path") part={text:"文件名或路径"};
      else if (ref.via==="label") part={text:"人工标签 · "+(head.labels??[]).join("、")};
      else if (ref.via==="tag") part={text:Object.values(head.file.media).join(" ").slice(0,180)};
      hits.push(this.hit(row,head,part,ref.score,ref.via));
    }
    return hits;
  }

  async search(p: Policy, query: Query, vector: Float32Array | undefined, cancelled: () => boolean, pageRefs?: PageRef[]) {
    const root = query.root ?? "", q = normalize(query.q ?? "").trim();
    if (!folder(root) || q.length > 256) throw new Error("搜索条件无效");
    if (query.source && !["path","label","tag","text","ocr","speech","subtitle","content"].includes(query.source))
      throw new Error("匹配来源无效");
    const visible = visibleAnalyzers(p);
    const imagesOnly = !!(query.groups || query.similar);
    const { total, covered } = this.coverage(p, query, root, imagesOnly);
    const check = async (i: number) => { if (i % 200 === 199) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); } };
    const accept = (row: FileRow) => !query.filter || row.state === query.filter;
    const results: Hit[] = [], ranked:Ranked[]=[];
    const collect = (row:FileRow,head:Header,score=0,via?:Hit["via"],at?:number) => {
      const {key,size,modified}=head.file;
      ranked.push({id:row.id,hash:row.h,rev:row.rev,score,via,at,key,size,modified});
    };
    const finish = () => {
      if (!pageRefs) return;
      ranked.sort(by(query) ?? ((a,b)=>b.score-a.score || newest(a,b)));
      for (const {id,hash,rev,score,via,at} of ranked) pageRefs.push({id,hash,rev,score,via,at});
    };
    const byCid = this.sql("SELECT * FROM files WHERE cid=?");

    if (query.groups) {
      const groups = new PictureGroups();
      let n = 0;
      for (const row of this.fileRows()) {
        await check(n++);
        const head = this.header(row);
        if (head.file.kind !== "image" || !this.matches(p, query, head, root) || !accept(row)) continue;
        const clip = this.clipVector(row.cid);
        if (!clip) continue;
        if (groups.size >= 20_000) throw new Error("图片太多，请选择较小的目录分组");
        groups.add(this.hit(row, head, { text: "画面相似" }, 1, "clip"), String(row.cid), clip);
      }
      return { results: groups.results().slice(0, pageRefs ? undefined : RESULT_LIMIT), total, covered };
    }

    if (query.similar) {
      const ref = this.lookup(query.similar);
      if (!ref || !allowed(p, ref.file) || !ref.file.key.startsWith(root) || ref.file.kind !== "image") throw new Error("参考图片不可用");
      vector = this.clipVector(ref.cid);
      if (!vector) throw new Error("请先分析参考图片");
    }

    if (vector) {
      const best = new Map<number, { score: number; second?: number }>();
      // 按文字找和按图片找都要判断是否相关：明显不像的不返回，把握不大的标成「可能相关」。
      const aim = query.similar ? undefined : direction(vector), towards = aim?.vector ?? vector, offset = aim?.offset ?? 0;
      const alike = query.similar ? likeness(vector) : undefined, floor = alike ? LIKELY : MAYBE, sure = alike ? ALIKE : CLEAR;
      for (const m of this.matrices(false)) {
        await yieldTurn();
        if (cancelled()) throw new Error("搜索已取消");
        for (let i = 0; i < m.n; i++) {
          if (m.cid[i] < 0 || m.frame[i] && (query.similar || !visible.has("frames"))) continue;
          let dot = 0, typical = 0;
          const base = i * 512;
          for (let j = 0; j < 512; j++) dot += m.data[base + j] * towards[j];
          if (alike) for (let j = 0; j < 512; j++) typical += m.data[base + j] * TYPICAL[j];
          const score = alike ? alike(dot * m.scale[i], typical * m.scale[i]) : dot * m.scale[i] - offset, prev = best.get(m.cid[i]);
          if (score < floor) continue;
          if (!prev || score > prev.score) best.set(m.cid[i], { score, second: m.frame[i] ? m.second[i] : undefined });
          if (i % 20_000 === 19_999) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
        }
      }
      const ranked = [...best].sort((a, b) => b[1].score - a[1].score);
      let n = 0;
      for (const [cid, match] of ranked) {
        if (!pageRefs && results.length >= RESULT_LIMIT) break;
        await check(n++);
        for (const row of byCid.all(cid) as FileRow[]) {
          const head = this.header(row);
          if (!this.matches(p, query, head, root) || !accept(row) || head.file.key === query.similar) continue;
          if (query.similar ? head.file.kind !== "image" : head.file.kind !== "image" && head.file.kind !== "video") continue;
          const text = match.second !== undefined ? "画面采样匹配" : query.similar ? "画面相似" : "画面匹配";
          results.push(this.hit(row, head, { text, second: match.second }, match.score, match.second !== undefined ? "frames" : "clip", match.score < sure ? { maybe: true } : {}));
        }
      }
      return { results, total, covered };
    }

    if (!q && !query.source) {
      // 分批保留排序最靠前的候选，不为全量目录同时保留密文与解密后的文件头。
      const found: { row: FileRow; head: Header }[] = [];
      const order = by(query) ?? newest;
      const trim = () => {
        found.sort((a,b)=>order(a.head.file,b.head.file));
        if (found.length>RESULT_LIMIT) found.length=RESULT_LIMIT;
      };
      let n = 0;
      for (const row of this.fileRows()) {
        const head = this.header(row);
        if (this.matches(p, query, head, root) && accept(row)) {
          if (pageRefs) collect(row,head); else found.push({row,head});
        }
        if (found.length>=RESULT_LIMIT*2) trim();
        if (++n % 1000 === 0) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
      }
      trim(); finish();
      for (const { row, head } of found) results.push(this.hit(row, head, { text: row.state }, 0, undefined));
      return { results, total, covered };
    }

    // 正文检索：倒排表给出候选，再解密逐字核对。空格隔开的几个词都要出现在同一个文件里，可以分别在文件名、标签和正文的不同位置。
    const {words,omit}=searchTerms(q);
    const terms=[...words,...omit];
    const texts = new Map<string, { volume:number; parts:Part[] }[]>();
    const textBudget = 12 * 1024 ** 2;
    let textBytes = 0;
    let n = 0;
    const order = by(query);
    // 全是单字或仅有排除条件时没有倒排候选，逐批核对，不为每行分配一份分析器集合。
    const candidates = words.some(w=>Array.from(w).length>1) ? await this.wordFiles(words,visible,cancelled) : this.allCandidates(visible);
    const queue = pageRefs ? candidates : [...candidates];
    if (Array.isArray(queue) && queue.length>RESULT_LIMIT) queue.sort((a,b)=>
      (order ? 0 : Number(b.path)-Number(a.path)) || (order ?? newest)(this.header(a.row).file,this.header(b.row).file));
    for (const { row, analyzers, path } of queue) {
      if (!pageRefs && results.length >= RESULT_LIMIT && (order || !path)) break;
      await check(n++);
      if (!accept(row)) continue;
      const head=this.header(row);
      if (!this.matches(p,query,head,root)) continue;
      let score = 0, part: Part = { text: row.state }, via: Hit["via"], position:number|undefined, excluded=false;
      const missing = new Set(words);
      const take = (weight:number,text:string,value:()=>Part,how:Hit["via"],at?:number) => {
        if (omit.some(w=>text.includes(w))) { excluded=true; return; }
        if (!text || !sourceMatches(query.source,how)) return;
        const found=words.filter(w=>text.includes(w));
        if (words.length && !found.length) return;
        for (const w of found) missing.delete(w);
        const s=found.length*10+weight+(words.length>1 && text.includes(words.join(" ")) ? .5 : 0);
        if (s>score) { score=s; if (!pageRefs) part=value(); via=how; position=at; }
      };
      if (path || omit.length || !words.length) {
        take(3,normalize(head.file.key),()=>({text:"文件名或路径"}),"path");
        const tags=Object.values(head.file.media).join(" ");
        take(2,normalize(tags),()=>({text:tags.slice(0,180)}),"tag");
        if (head.labels) take(5,normalize(head.labels.join("\n")),()=>({text:"人工标签 · "+head.labels!.join("、")}),"label");
      }
      const sources=omit.length || !words.length ? TEXTUAL : analyzers;
      for (const a of sources) {
        if (excluded || !visible.has(a) || !omit.length && !sourceMatches(query.source,a)) continue;
        const id=row.cid+"|"+a+"|"+this.inputFor(a,head.file);
        let volumes:Iterable<{volume:number;parts:Part[]}>|undefined=texts.get(id);
        if (!volumes) {
          volumes=this.readyVolumes(row.cid,a,head.file,terms);
          // 分卷的长文档不整份留在内存里。
          if (Array.isArray(volumes)) {
            const list=volumes as {volume:number;parts:Part[]}[], bytes=list.reduce((n,v)=>n+v.parts.reduce((sum,x)=>sum+192+2*x.text.length,0),0);
            if (textBytes+bytes>textBudget || texts.size>=256) { texts.clear(); textBytes=0; }
            if (bytes<=textBudget) { texts.set(id,list); textBytes+=bytes; }
          }
        }
        for (const {volume,parts} of volumes) {
          let at=volume*PLACE;
          for (const x of locations(parts,terms)) {
            take(4,normalize(x.text),()=>({...x,text:around(x.text,words)}),a,at++);
            if (excluded || !omit.length && score>=words.length*10+4) break;
          }
          if (excluded || !omit.length && score>=words.length*10+4) break;
          if (volume%8===7) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
        }
        if (excluded || !omit.length && score>=words.length*10+4) break;
      }
      if (!excluded && score && !missing.size) {
        if (pageRefs) collect(row,head,score,via,position);
        else results.push(this.hit(row,head,part,score,via));
      }
    }
    finish();
    results.sort(order ?? ((a, b) => b.score - a.score || newest(a, b)));
    return { results: results.slice(0, RESULT_LIMIT), total, covered };
  }
  /** 一项结果里的文字。words 用来跳过一个词也不可能有的卷；only 只取一卷。短的整份返回一个数组，长的逐卷解密。 */
  private readyVolumes(cid: number, a: Analyzer, file: Source, words?: string[], only?: number): Iterable<{ volume: number; parts: Part[] }> {
    const r = this.result(cid, a);
    if (!r || !(this.same(r, a, file) || this.older(r, a)) || r.state !== "ready" && r.state !== "partial") return [];
    const k = this.contentK(cid), { parts, long } = this.open<Stored>(k, a, r.data) ?? {};
    return long ? this.eachVolume(cid, k, a, long.dir.length, words, only) : only ? [] : [{ volume: 0, parts: parts ?? [] }];
  }
  private *eachVolume(cid: number, k: string, a: Analyzer, count: number, words?: string[], only?: number) {
    if (only !== undefined) { if (only < count) yield { volume: only, parts: this.volume(cid, k, a, only) }; return; }
    // 单字没有二元组，只能逐卷核对。
    const wanted = words?.map(w => this.sieveKeys(w)), sieves = wanted?.length && wanted.every(g => g.length) ? this.sieves(cid, k, a) : undefined;
    for (let volume = 0; volume < count; volume++) if (!sieves || wanted!.some(g => sieves[volume]?.has(g))) yield { volume, parts: this.volume(cid, k, a, volume) };
  }
  private *allCandidates(visible:Set<Analyzer>) {
    const analyzers = new Set([...TEXTUAL].filter(a=>visible.has(a)));
    for (const row of this.fileRows()) yield {row,analyzers,path:true};
  }
  /** 可能包含全部词的文件，以及要核对的结果。单字没有二元组：有其他词时在它们的候选里核对，全是单字才逐项核对全部记录。 */
  private *frequent(docs:Set<number>,visible:Set<Analyzer>) {
    const sources=[...TEXTUAL].filter(a=>visible.has(a)).map(a=>({a,slot:ANALYZERS.indexOf(a)}));
    for (const row of this.fileRows()) {
      const path=docs.has(-row.id), analyzers:Analyzer[]=[];
      for (const {a,slot} of sources) if (docs.has(row.cid*8+slot)) analyzers.push(a);
      if (path || analyzers.length) yield {row,analyzers,path};
    }
  }
  private async wordFiles(words:string[],visible:Set<Analyzer>,cancelled:()=>boolean) {
    // 每行仅保留分析器位图。高频词不在 Map 中滞留整批密文，也不为每条路径分配 Set。
    const pathBit=1<<ANALYZERS.length;
    const all=ANALYZERS.reduce((bits,a,i)=>visible.has(a) && TEXTUAL.has(a) ? bits | (1<<i) : bits, pathBit);
    const byCid = this.sql("SELECT id FROM files WHERE cid=?");
    let files:Map<number,number>|undefined, single=false;
    for (const word of words) {
      const docs = this.candidates(word);
      if (!docs) { single=true; continue; }
      // 一个高频词覆盖大半个目录时，顺序读比每份内容再查两次索引更快。
      if (words.length===1 && docs.size>4096 && docs.size*3>Number(this.sql("SELECT max(id) AS last FROM files").get()!.last)) {
        return this.frequent(docs,visible);
      }
      const found = new Map<number,number>();
      const add=(id:number,bit:number)=>{
        if (!files || files.has(id)) found.set(id,(found.get(id) ?? files?.get(id) ?? 0) | bit);
      };
      let n=0;
      for (const doc of docs) {
        if (++n%2048===0) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
        if (doc<0) add(-doc,pathBit);
        else if (visible.has(ANALYZERS[doc%8])) {
          for (const row of byCid.iterate(Math.floor(doc/8))) add(Number(row.id),1<<(doc%8));
        }
      }
      files=found;
      if (!files.size) break;
    }
    const byId=this.sql("SELECT * FROM files WHERE id=?"), masks=new Map<number,Analyzer[]>();
    function *entries() {
      if (!files) return;
      for (const [id,bits] of files) {
        const row=byId.get(id) as FileRow|undefined;
        if (!row) continue;
        const mask=single ? all : bits;
        if (!masks.has(mask)) masks.set(mask,ANALYZERS.filter((_,i)=>mask & (1<<i)));
        yield {row,analyzers:masks.get(mask)!,path:!!(mask & pathBit)};
      }
    }
    return entries();
  }
  /** 一个文件里全部匹配的位置，按阅读顺序排列，最多返回 limit 处。 */
  places(p: Policy, entry: Lookup, query: string, limit = 50, source?:MatchSource) {
    const {words} = searchTerms(query), visible = visibleAnalyzers(p), items: (Part & { via: Analyzer })[] = [];
    let total = 0;
    for (const a of TEXTUAL) if (words.length && visible.has(a) && sourceMatches(source,a)) for (const {parts} of this.readyVolumes(entry.cid, a, entry.file, words)) for (const x of locations(parts,words)) {
      const text = normalize(x.text);
      if (!words.some(w => text.includes(w))) continue;
      if (++total <= limit) items.push({ ...x, text: around(x.text, words), via: a });
    }
    return { total, items };
  }
}
