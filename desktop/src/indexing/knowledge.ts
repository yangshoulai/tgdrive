// 个人知识库（docs/smart-index-design.md §18）：一组普通文件夹加上助手授权。
// 不另外保存正文：全部知识库共用同一份智能索引，这里只有知识库的定义、正文还原和片段打分，不依赖数据库与 Electron。
import { randomUUID } from "node:crypto";
import { normalPath } from "../assistant-access.js";
import type { Part } from "./catalog.js";
import { FETCH_DEFAULT, FETCH_MAX } from "./originals.js";

/** always 选中后直接查；ask 每个对话先确认一次；off 只能自己搜索。 */
export type Access = "always" | "ask" | "off";
/** local 只分析本机已有的内容；fetch 逐个下载到内存里分析，不保留原件；keep 由页面设为「始终保留」。 */
export type Origin = "local" | "fetch" | "keep";
export type Base = { id: string; name: string; folders: string[]; exclude: string[]; access: Access; origin: Origin; created: number;
  /** 自动下载的单个文件上限（MiB），只在 origin 为 fetch 时使用。以前保存的没有这一项，用 fetchLimit() 读取。 */
  limit?: number;
  /** 选择目录前已发生的移动不能套用到同名新目录。旧定义沿用当前同步游标。 */
  boundAfter?: number };
export type Block = { rect?: Part["rect"]; text: string; page?: number; chapter?: number; line?: number; second?: number;
  /** 单独看这一行时要带上的说明：工作表名与表头，或所在章节。只由 withHeaders()、withSections() 设置，不返回给调用方。 */
  head?: string;
  /** 标题的级别，从 1 开始。同样只在内部使用。 */
  level?: number };
/** lead 是片段开头补上的说明长度，这部分不是命中处的原文。 */
export type Chunk = Omit<Block, "head" | "level"> & { lead?: number };
/** index 是 chunks() 里的序号，含义向量按它对应到同一段文字。 */
export type Passage = Chunk & { score: number; index: number };
export type Unit = { text: string; weight: number };

export const BASE_LIMIT = 32;
const folder = (value: unknown): value is string => normalPath(value) && (!value || value.endsWith("/"));
export const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
export const inside = (base: Pick<Base, "folders" | "exclude">, key: string) =>
  base.folders.some(f => key.startsWith(f)) && !base.exclude.some(f => key.startsWith(f));

export function folders(value: unknown, exclude: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 16 || !value.every(folder)) throw new Error("请为知识库选择普通文件夹");
  if (!Array.isArray(exclude) || exclude.length > 32 || !exclude.every(v => folder(v) && v)) throw new Error("排除的文件夹不正确");
  const list = [...new Set(value as string[])].filter(f => !(value as string[]).some(other => other !== f && f.startsWith(other)));
  if (list.some(f => (exclude as string[]).some(x => f.startsWith(x)))) throw new Error("知识库的文件夹已被排除");
  // 不在所选文件夹里的排除项没有意义，移除文件夹后随之去掉。
  return { folders: list, exclude: [...new Set(exclude as string[])].filter(x => list.some(f => x.startsWith(f))) };
}

/** 这个知识库自动下载的单个文件上限，单位字节。 */
export const fetchLimit = (base: Pick<Base, "limit">) => (base.limit ?? FETCH_DEFAULT) * 1024 ** 2;
/** 校验并合并一份知识库，返回新列表和保存后的条目。 */
export function saveBase(list: Base[], value: unknown): { list: Base[]; base: Base } {
  const input = (value && typeof value === "object" ? value : {}) as Partial<Base>;
  const name = typeof input.name === "string" ? input.name.trim().normalize("NFC") : "";
  if (!name || name.length > 48 || /[\0-\x1f]/.test(name)) throw new Error("知识库名称需要 1–48 个字符");
  const old = input.id === undefined ? undefined : list.find(b => b.id === input.id);
  if (input.id !== undefined && !old) throw new Error("知识库已被删除");
  if (list.some(b => b !== old && normalize(b.name) === normalize(name))) throw new Error("已有同名的知识库");
  if (!old && list.length >= BASE_LIMIT) throw new Error(`最多创建 ${BASE_LIMIT} 个知识库`);
  if (!["always", "ask", "off"].includes(input.access as string) || !["local", "fetch", "keep"].includes(input.origin as string))
    throw new Error("知识库设置不正确");
  // 旧界面不带这一项，编辑时保留原来的。
  const limit = input.limit ?? old?.limit ?? FETCH_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > FETCH_MAX) throw new Error("自动下载的文件上限无效");
  const base: Base = { id: old?.id ?? randomUUID(), name, ...folders(input.folders, input.exclude ?? []),
    access: input.access!, origin: input.origin!, limit, created: old?.created ?? Date.now() };
  return { list: old ? list.map(b => b === old ? base : b) : [...list, base], base };
}

/**
 * 把索引片段还原成按行（或字幕条目、识别出的文字行）排列的正文。
 * 过长的行在索引里按 1024 字切开、相邻两段重叠 256 字（catalog.ts 的 splitText），这里去掉重叠部分。
 */
export function blocks(parts: Part[]): Block[] {
  const out: Block[] = [];
  let last: Part | undefined;
  for (const part of parts) {
    const tail = last && last.text.length > 768 ? last.text.slice(768) : "";
    if (tail && !part.rect && last!.page === part.page && last!.chapter === part.chapter && last!.line === part.line &&
        last!.second === part.second && last!.track === part.track && part.text.startsWith(tail)) out[out.length - 1].text += part.text.slice(tail.length);
    else out.push({ ...(part.rect ? {rect:part.rect} : {}), text: part.text, page: part.page, chapter: part.chapter, line: part.line, second: part.second });
    last = part;
  }
  return out;
}

/** 扫描版 PDF 的识别结果只有无文字的页，与正文按页码合并。 */
export function mergePages(text: Block[], ocr: Block[]) {
  if (!ocr.length || !text.length) return text.length ? text : ocr;
  return [...text, ...ocr].map((b, i) => ({ b, i })).sort((x, y) => (x.b.page ?? 0) - (y.b.page ?? 0) || x.i - y.i).map(x => x.b);
}

const samePlace = (a: Chunk, b: Chunk) => a.page === b.page && a.chapter === b.chapter;

/** 表头最多带这么多字，列很多的表只带前面的列。 */
const HEAD = 240;
const cells = (row: string) => row.split("\t").slice(1).filter(Boolean);
const figure = (text: string) => /^[-+]?[\d.,:/\s%-]+$/.test(text);
/**
 * 表格切成片段后，只有第一段带表头，后面的数字不知道是哪一列。这里给表头之后的每一行记下工作表名与表头，切分和续读时补在开头。
 * 前几行可能是标题或说明，取第一个列数接近整张表、并且主要是文字的行；认不出来就不补。
 * 升级前读出的文字没有行号，空单元格后面的列是错位的，补上列名反而会误导，等重新读取后再补。
 */
export function withHeaders(list: Block[], carry: Carry = {}): Block[] {
  const out: Block[] = [];
  for (let from = 0, to = 0; from < list.length; from = to) {
    while (to < list.length && list[to].page === list[from].page) to++;
    const sheet = list.slice(from, to), known = carry.sheet;
    // 一张很长的表分在几卷里：表头在前一卷。
    if (known && known.page === list[from].page) { for (const block of sheet) out.push(known.head ? { ...block, head: known.head } : block); continue; }
    const title = sheet[0].text.startsWith("工作表：") ? sheet[0].text.slice(0, 80) : "";
    const rows = sheet.slice(0, 20).map(b => cells(b.text)), widest = Math.max(...rows.map(r => r.length));
    const at = rows.slice(0, 10).findIndex(r => r.length > 1 && r.length >= widest * 0.6);
    let head = "";
    if (at >= 0 && /^\d+\t/.test(sheet[at].text) && rows[at].filter(figure).length * 2 < rows[at].length) {
      const line = sheet[at].text, cut = line.length > HEAD ? line.lastIndexOf("\t", HEAD) : line.length;
      head = [title, line.slice(0, cut > 0 ? cut : HEAD)].filter(Boolean).join("\n");
    }
    sheet.forEach((block, i) => out.push(head && i > at ? { ...block, head } : block));
    carry.sheet = { page: list[from].page, head };
  }
  return out;
}

/** 分卷保存的长资料：上一卷末尾所在的章节、表头等，读下一卷时接着用。 */
export type Carry = { path?: { level: number; title: string }[]; fence?: boolean; table?: string; sheet?: { page?: number; head: string }; columns?: string };
const MARK = /^(#{1,6})\s+(?=\S)/;
/** 没有样式的文字里，按写法认出的分部与章节。 */
const levelOf = (text: string) => !HEADING.test(text) ? 0 : /^(?:第\s*\S+?\s*[卷部集篇幕]|part\b)/i.test(text) ? 1 : /^第\s*\S+?\s*节/.test(text) ? 3 : 2;
/** 章节路径与正文里的表格行最多带这么多字。 */
const PATH = 80;
/**
 * 给每一行记下所在的章节，切分和续读时补在开头：「违约责任」一章的第三段单独看时，不知道说的是哪件事。
 * marked 表示 # 开头的行是标题（解析 Word、PDF、演示文稿、电子书时写入的，或 Markdown 原文）；strip 去掉解析时写入的 #。
 * 正文里的表格同样给后面的行带上第一行。
 */
export function withSections(list: Block[], marked: boolean, strip: boolean, carry: Carry = {}): Block[] {
  const path = [...carry.path ?? []], out: Block[] = [];
  let fence = carry.fence === true, table = carry.table;
  // 连着三行以上都是标题的是目录。
  const plain = list.map(b => b.text.length <= 60 ? levelOf(b.text.trim()) : 0);
  for (let i = 0, to = 0; i < plain.length; i = to + 1) { for (to = i; plain[to]; to++); if (to - i > 2) plain.fill(0, i, to); }
  list.forEach((block, i) => {
    if (marked && !strip && /^(?:```|~~~)/.test(block.text)) fence = !fence;
    const mark = marked && !fence ? MARK.exec(block.text) : null, level = mark ? mark[1].length : fence ? 0 : plain[i];
    const text = mark && strip ? block.text.slice(mark[0].length) : block.text;
    if (level) while (path.length && path.at(-1)!.level >= level) path.pop();
    const above = path.map(p => p.title).join(" › "), section = above && `【${above.length > PATH ? "…" + above.slice(1 - PATH) : above}】`;
    if (level) path.push({ level, title: (mark ? block.text.slice(mark[0].length) : text).trim().slice(0, 40) });
    const row = strip && text.includes("\t");
    if (!row) table = undefined;
    const head = [section, row && table].filter(Boolean).join("\n");
    if (row && table === undefined) { const columns = text.split("\t").filter(Boolean); table = columns.length > 1 && columns.filter(figure).length * 2 < columns.length ? text.slice(0, HEAD) : ""; }
    out.push({ ...block, text, ...(head ? { head } : {}), ...(level ? { level } : {}) });
  });
  Object.assign(carry, { path, fence, table });
  return out;
}
/** CSV 的第一行是列名，后面的行单独看时要带上。 */
export function withColumns(list: Block[], carry: Carry = {}): Block[] {
  if (carry.columns !== undefined) return carry.columns ? list.map(block => ({ ...block, head: carry.columns })) : list;
  const first = list[0]?.text ?? "", columns = first.split(/[,;\t]/);
  if (!list.length) return list;
  carry.columns = "";
  if (columns.length < 2 || columns.filter(figure).length * 2 >= columns.length) return list;
  carry.columns = first.slice(0, HEAD);
  return list.map((block, i) => i ? { ...block, head: first.slice(0, HEAD) } : block);
}

/** 检索用的片段：同一页（章）里连续的行凑到约 size 字，过长的一行再切开；已经有一定篇幅时在标题处另起一段。位置取第一行。 */
/** 前一章不足这么多字时与下一章放在同一段，避免只有标题的碎片。 */
const SPLIT = 300;
export function chunks(list: Block[], size = 480): Chunk[] {
  const out: Chunk[] = [];
  let open: Chunk | undefined, last = 0;
  const start = ({ head, level, ...block }: Block): Chunk => head ? { ...block, text: head + "\n" + block.text, lead: head.length + 1 } : block;
  for (const block of list) {
    // 回到上级标题说明前一章已经结束：两款产品、两份合同的内容不放在同一段。
    const split = block.level && (block.level < last || open && open.text.length >= SPLIT);
    if (open && (!samePlace(open, block) || open.text.length + block.text.length > size || split)) open = undefined;
    if (block.level) last = block.level;
    if (block.text.length > size * 1.5) {
      open = undefined;
      for (let at = 0; at < block.text.length; at += size) out.push(start({ ...block, text: block.text.slice(Math.max(0, at - 60), at + size) }));
      continue;
    }
    if (open) open.text += "\n" + block.text;
    else out.push(open = start({ ...block }));
  }
  return out;
}

/**
 * 查询词展开：原词优先，另加其中的单词和中文二元组。没有分词，二元组让「年假有几天」也能找到「年假天数」。
 * 常见的二元组靠逆文档频率压低，不需要停用词表。
 */
export function expand(terms: string[]): Unit[] {
  const units = new Map<string, number>();
  const add = (text: string, weight: number) => { if (Array.from(text).length > 1) units.set(text, Math.max(units.get(text) ?? 0, weight)); };
  for (const raw of terms) {
    const term = normalize(raw).replace(/\s+/g, " ").trim();
    add(term, 2);
    for (const word of term.match(/[\p{L}\p{N}_.+#-]+/gu) ?? []) {
      for (const run of word.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? []) {
        const chars = Array.from(run);
        if (!/\p{Script=Han}/u.test(run)) { add(run.replace(/^[.+#-]+|[.-]+$/g, ""), 1); continue; }
        if (chars.length < 5) add(run, 1);
        if (chars.length > 2) for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1], 1 / Math.sqrt(chars.length - 1));
      }
    }
  }
  return [...units].map(([text, weight]) => ({ text, weight })).sort((a, b) => b.weight - a.weight).slice(0, 64);
}

function count(text: string, word: string) {
  let n = 0;
  for (let at = text.indexOf(word); at >= 0 && n < 8; at = text.indexOf(word, at + word.length)) n++;
  return n;
}
/** 汉字之间的换行与空格不算，PDF 按版面换行时词可能断开。 */
const join = (text: string) => text.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
export const plain = (text: string) => join(normalize(text));
/** 一个文件里最相关的片段。idf 只按当前检索范围内的独立内容计数。 */
export function rank(list: Block[], units: (Unit & { idf: number })[], limit = 3): Passage[] {
  const found: Passage[] = [];
  for (const [index, chunk] of chunks(list).entries()) {
    // PDF 按版面换行，词可能断在两行：汉字之间的空白不算。
    const original = normalize(chunk.text);
    const text = join(original);
    // 补上的表头与章节每段都有，只作为辅助：正文没有命中的片段不算；命中时才加分，用来分清说的是哪一章、哪一列。
    const own = chunk.lead ? normalize(chunk.text.slice(chunk.lead)) : original, body = chunk.lead ? join(own) : text;
    let score = 0, extra = 0;
    for (const unit of units) {
      const spaced = unit.text.includes(" "), n = count(spaced ? own : body, unit.text);
      if (n) score += unit.weight * unit.idf * (n * 2.2 / (n + 1.2));
      else if (chunk.lead && (spaced ? original : text).includes(unit.text)) extra += unit.weight * unit.idf;
    }
    if (score) score += extra;
    if (score) {
      // 向量仍指向原分段，只校准具体命中行、识别框或时间，不改变分段顺序。
      found.push({ ...chunk, score, index });
    }
  }
  const top=found.sort((a,b)=>b.score-a.score).slice(0,limit);
  for (const hit of top) {
    const strongest=units.filter(u=>normalize(hit.text).includes(u.text)).sort((a,b)=>b.weight*b.idf-a.weight*a.idf)[0];
    if (!strongest) continue;
    const match=list.find(b=>samePlace(hit,b) && (hit.line===undefined || (b.line??0)>=hit.line) &&
      (hit.second===undefined || (b.second??0)>=hit.second) && hit.text.includes(b.text) && normalize(b.text).includes(strongest.text));
    if (match) { hit.line=match.line; hit.second=match.second; hit.rect=match.rect; }
  }
  return top;
}

/** 含义相近的门槛：bge-small-zh-v1.5 实测无关内容多在 0.40 以下，相关的在 0.5 以上。与最相近的一段相差太多的也不要。 */
export const NEAR = 0.45, NEAR_GAP = 0.08;
/** 两份文件整体内容相近的门槛，平均后的方向更集中，要比单段高；实测见 docs/smart-index-design.md §25。比最相近的一份差太多的不要。 */
export const RELATED = 0.6, RELATED_GAP = 0.15;
/**
 * 合并两份各自排好序的结果：两种分数不能直接比较，按名次折算（倒数排名融合），两边都靠前的排在最前。
 * 每个文件最多 limit 段。
 */
export function fuse<T extends { index: number; named?:boolean }>(lists: T[][], file: (item: T) => string, limit = 3): T[] {
  const merged = new Map<string, { item: T; score: number }>();
  for (const list of lists) list.forEach((item, rank) => {
    const key = file(item) + "\n" + item.index, entry = merged.get(key) ?? { item, score: 0 };
    entry.score += (item.named ? 0.25 : 1) / (10 + rank);
    merged.set(key, entry);
  });
  return capped([...merged.values()].sort((a, b) => b.score - a.score).map(x => x.item), file, limit);
}

/**
 * 在整个知识库里合并关键词与含义两份结果。先看关键词第一段的覆盖率（命中的词占全部查询词的分量，含文件名）：
 * 词几乎都对上时以关键词为准，含义只补充非常接近的；只沾到零星几个字时以含义为准。
 * 关键词按得分比例、含义按名次折算，保留「第一段远好于第二段」的差别。参数取自 desktop/eval/knowledge 上一大片得分相同的区域中间，见设计文档 §37。
 */
export function blend<T extends { index: number; score: number; cover: number; named?: boolean }>(exact: T[], near: T[], file: (item: T) => string, limit = 3): T[] {
  const best = exact[0], trust = Math.min(1, (best?.cover ?? 0) / 0.3), weight = 0.5 + 2 * trust, gap = NEAR_GAP - (NEAR_GAP - 0.03) * trust;
  const id = (item: T) => file(item) + "\n" + item.index, merged = new Map<string, { item: T; score: number }>();
  for (const item of exact) if (item.cover >= 0.05) merged.set(id(item), { item, score: (item.named ? 0.25 : 1) * weight * item.score / best.score });
  near.forEach((item, rank) => {
    const entry = merged.get(id(item)), score = 1 / (1 + rank / 10);
    if (entry) entry.score += score / 2;
    else if (item.score >= near[0].score - gap) merged.set(id(item), { item, score });
  });
  return capped([...merged.values()].sort((a, b) => b.score - a.score).map(x => x.item), file, limit);
}
/** 重排时最多打分的已有结果，与两路各补充的候选数。候选越多越慢，每段约 20–100 毫秒。 */
export const RERANK_POOL = 12, RERANK_EXTRA = 4;
/**
 * 用重排模型的分数（0–1）调整 blend 的结果。两种判断都参考：重排认得出意思，原来的名次保留了关键词、编号这类准确命中。
 * 明显无关的去掉，资料里没有答案时就少返回一些；词几乎都对上的不去掉，按原词查找时不会漏。
 * extra 是两路各自靠前、但没有进入合并结果的候选，分数够高才补进来。参数取自评测（设计文档 §39）。
 */
export function refine<T extends { cover: number }>(merged: { item: T; score?: number }[], extra: { item: T; score: number }[]): T[] {
  const out = merged.flatMap(({ item, score }, rank) => score !== undefined && score < 0.005 && item.cover < 0.5 ? [] : [{ item, value: 2 * (score ?? 0) + 1 / (1 + rank / 3) }]);
  for (const { item, score } of extra) if (score >= 0.1) out.push({ item, value: 2 * score });
  return out.sort((a, b) => b.value - a.value).map(x => x.item);
}
/** 每个文件最多 limit 段。 */
function capped<T>(items: T[], file: (item: T) => string, limit: number) {
  const used = new Map<string, number>();
  return items.filter(item => {
    const n = (used.get(file(item)) ?? 0) + 1;
    used.set(file(item), n);
    return n <= limit;
  });
}

export type Place = { page?: number; chapter?: number; line?: number; second?: number };
/** 一卷里各种位置的范围与字数。 */
export type Range = { page?: [number, number]; chapter?: [number, number]; line?: [number, number]; chars: number };
/** 一份资料的正文。普通资料只有一卷；很长的分成多卷，用到哪一卷才解密哪一卷。 */
export type Volumes = { count: number; load(volume: number): Block[]; ranges?: Range[] };
/**
 * 跨卷的序号：卷号乘以 SPAN 再加卷内序号。只有一卷时就是原来的序号。
 * 服务器的助手工具（client_tools.py）旧版只接受小于 1 亿的读取位置，跨度取大了，靠后的卷会读不到。
 */
export const SPAN = 2 ** 16;
export const position = ({ count }: Pick<Volumes, "count">, index: number): [number, number] => count === 1 ? [0, index] : [Math.floor(index / SPAN), index % SPAN];
const single = (source: Block[] | Volumes): Volumes => Array.isArray(source) ? { count: 1, load: () => source } : source;
export type Reading = { segments: Block[]; start: number; next: number | null; total: number; pages?: number; chapters?: number; lines?: number };
/** 很长的一行（压缩过的 JSON、没有换行的小说）拆开，读取时才能从中间继续。more 表示与上一段是同一行。 */
function pieces(list: Block[], size = 2000) {
  return list.flatMap(block => block.text.length <= size ? [block as Block & { more?: boolean }]
    : Array.from({ length: Math.ceil(block.text.length / size) }, (_, i) => ({ ...block, text: block.text.slice(i * size, (i + 1) * size), more: i > 0 })));
}
/** 从指定位置（或上次返回的 next）起读取一段正文，按页、章或若干行分段，每段都带位置。 */
export function read(input: Block[] | Volumes, from: Place & { offset?: number }, limit = 10_000): Reading {
  const source = single(input), { count, ranges } = source, long = count > 1;
  const seek = (["page", "chapter", "line", "second"] as const).find(k => from[k] !== undefined);
  let [volume, at] = position(source, from.offset ?? 0);
  // 从包含这个位置的一卷开始找。没有位置信息的（如 Word 的脚注）排在后面，不影响。
  if (seek && long) volume = Math.max(0, ranges?.findIndex(r => seek !== "second" && (r[seek]?.[1] ?? -1) >= from[seek]!) ?? 0);
  if (!Number.isSafeInteger(from.offset ?? 0) || volume < 0 || volume > count) throw new Error("读取位置不正确");
  let list = volume < count ? pieces(source.load(volume)) : [];
  if (seek) {
    // 指定的页可能没有文字，从其后第一段开始。时间取包含它的那一句。
    at = list.findIndex(b => (b[seek] ?? -1) >= from[seek]!);
    while (at < 0 && volume + 1 < count && ranges?.[volume]?.[seek as "page"] && ranges[volume]![seek as "page"]![1] >= from[seek]!) {
      list = pieces(source.load(++volume)); at = list.length ? 0 : -1;
    }
    // 没有时间的资料（文本、PDF）不能按秒定位，否则会落到最后一行。
    if (seek === "second" && list.some(b => b.second !== undefined)) { const next = list.findIndex(b => (b.second ?? 0) > from.second!); at = next < 0 ? list.length - 1 : Math.max(0, next - 1); }
    if (at < 0) throw new Error("没有这个位置，请核对页码或章节");
  }
  if (at < 0 || at > list.length) throw new Error("读取位置不正确");
  const start = volume * SPAN + at, segments: Block[] = [];
  let used = 0, i = at, full = false;
  for (;;) {
    for (; i < list.length; i++) {
      // 从表格中间接着读时补上表头。
      const { more, head, level, ...block } = list[i], text = (!segments.length && !more && head ? head + "\n" : "") + block.text;
      if (used && used + text.length > limit) { full = true; break; }
      const open = segments.at(-1);
      if (open && samePlace(open, block) && (block.page || block.chapter || open.text.length + text.length < 1200)) open.text += (more ? "" : "\n") + text;
      else segments.push({ ...block, text });
      used += text.length + 1;
    }
    if (full || volume + 1 >= count) break;
    list = pieces(source.load(++volume)); i = 0;
  }
  const last = (k: "page" | "chapter" | "line") => (long ? ranges!.reduce((v, r) => Math.max(v, r[k]?.[1] ?? 0), 0) : list.reduce((v, b) => Math.max(v, b[k] ?? 0), 0)) || undefined;
  return { segments, start, next: full ? volume * SPAN + i : null, total: long ? count * SPAN : list.length, pages: last("page"), chapters: last("chapter"), lines: last("line") };
}

export type Section = Place & { offset: number; title: string; chars: number };
/** contents 是目录（offset 可直接交给 read），segments 是抽取的开头与结尾；篇幅不长时 segments 就是全文，whole 为真。 */
export type Overview = Reading & { overview: true; whole?: boolean; sections: number; contents: Section[] };
const HEADING = /^(?:第\s*[0-9零〇○一二三四五六七八九十百千两]+\s*[章回节卷部集篇幕](?:[\s：:.、·]|$|(?![中里的是又就已分时末前后内至到])[^，。．；！？“”]*$)|(?:序章|楔子|引子|序言|前言|尾声|终章|大结局|后记|番外)(?:[\s：:]|$)|(?:chapter|part)\s+[0-9ivxlc]+\b)/i;
/** 位置、引用编号等字段也占长度，按每项折合的字数预留。 */
const SAMPLES = 24, TITLE = 40, LINE = 12, FIELDS = 20;
/** 从头到尾均匀取 n 个序号，首尾必定在内。 */
const spread = (total: number, n: number) => total <= n ? Array.from({ length: total }, (_, i) => i)
  : [...new Set(Array.from({ length: n }, (_, i) => Math.round(i * (total - 1) / (n - 1))))];
/**
 * 一份长资料的概览：目录，加上从头到尾均匀抽取的各部分开头与结尾，最后三部分必定在内（结局多在那里）。
 * 分段依次按章节标题、电子书章节、页，都没有时按篇幅平分。抽样只用于了解全貌，不能代替正文。
 * 分卷的资料逐卷读两遍（先判断按什么分段，再记下各段位置），任何时候只放得下一卷。
 */
export function overview(input: Block[] | Volumes, limit = 10_000): Overview {
  const source = single(input), { count, ranges } = source;
  let total = ranges?.reduce((n, r) => n + r.chars, 0) ?? 0, kept: { volume: number; list: ReturnType<typeof pieces> } | undefined;
  const open = (volume: number) => { if (kept?.volume !== volume) kept = { volume, list: pieces(source.load(volume)) }; return kept.list; };
  if (count === 1) {
    total = open(0).reduce((n, b) => n + b.text.length, 0);
    if (total <= limit) return { ...read(source, {}, limit * 2), overview: true, whole: true, sections: 0, contents: [] };
  }
  const headings = (list: ReturnType<typeof pieces>) => {
    const heading = list.map(b => !b.more && (!!b.level || b.text.length <= 60 && HEADING.test(b.text.trim())));
    // 连着三行以上都是标题的是书前的目录，不是章节开始。
    for (let i = 0, to = 0; i < heading.length; i = to + 1) {
      for (to = i; heading[to]; to++);
      if (to - i > 2) heading.fill(false, i, to);
    }
    return heading;
  };
  let titled = 0, chapters = false, paged = false;
  for (let v = 0; v < count && titled <= 2; v++) {
    const list = open(v);
    titled += headings(list).filter(Boolean).length;
    chapters ||= list.some(b => b.chapter); paged ||= list.some(b => b.page);
  }
  const by = titled > 2 ? "heading" : chapters ? "chapter" : paged ? "page" : "size";
  const place = ({ page, chapter, line, second }: Block): Place => ({ page, chapter, line, second });
  // 一部分从 from 开始，到 end 卷的 to 为止（不含），可能跨卷。
  const parts: { volume: number; from: number; end: number; to: number; chars: number; title: string; place: Place }[] = [];
  let before: Block | undefined, since = 0;
  for (let v = 0; v < count; v++) {
    const list = open(v), heading = by === "heading" ? headings(list) : [];
    list.forEach((b, i) => {
      if (!before || by !== "size" && b.chapter !== before.chapter || by === "heading" && heading[i] || by === "page" && b.page !== before.page ||
          by === "size" && since >= total / SAMPLES) {
        parts.push({ volume: v, from: i, end: v, to: i, chars: 0, title: by === "size" ? "" : mask(b.text).trim().slice(0, TITLE), place: place(b) }); since = 0;
      }
      const part = parts.at(-1)!;
      part.end = v; part.to = i + 1; part.chars += b.text.length; since += b.text.length; before = b;
    });
  }
  const titles = by === "size" ? [] : parts.map(({ volume, from, chars, title, place }) => ({ ...place, offset: volume * SPAN + from, title, chars }));
  // 目录最多占四成篇幅，放不下时均匀省略一部分。
  const room = limit * 0.4 / (titles.reduce((n, t) => n + t.title.length + LINE, 0) || 1);
  const contents = spread(titles.length, room >= 1 ? titles.length : Math.max(2, Math.floor(titles.length * room))).map(i => titles[i]);
  const left = limit - contents.reduce((n, t) => n + t.title.length + LINE, 0);
  // 目录页、分卷标题、插图页没有正文，不占抽样名额。
  const full = parts.filter(p => p.chars >= 100), pool = full.length ? full : parts;
  const picked = [...new Set([...spread(pool.length, Math.max(2, Math.min(SAMPLES, Math.floor(left / 2 / (80 + FIELDS))) - 2)), pool.length - 3, pool.length - 2, pool.length - 1])].filter(i => i >= 0).sort((a, b) => a - b);
  const each = Math.min(600, Math.floor(left / picked.length / 2) - FIELDS);
  const segments: Block[] = [];
  for (const i of picked) {
    const { volume, from, end, to, chars } = pool[i];
    // 先遮蔽再裁剪，避免从密钥中间切开后认不出来。
    const take = (v: number, first: number, step: 1 | -1) => {
      const list = open(v), low = v === volume ? from : 0, high = v === end ? to : list.length, texts: string[] = [];
      let at = first, used = 0;
      for (; at >= low && at < high && used < each; at += step) { texts.push(list[at].text); used += list[at].text.length; }
      return { block: list[at - step], text: mask((step > 0 ? texts : texts.reverse()).join("\n")) };
    };
    const head = take(volume, from, 1);
    segments.push({ ...pool[i].place, text: head.text.slice(0, each) });
    if (chars <= each) continue;
    const tail = take(end, to - 1, -1);
    segments.push({ ...place(tail.block), text: tail.text.slice(-Math.min(each, chars - each)) });
  }
  const { total: length, pages, chapters: last, lines } = read(source, { offset: (count - 1) * SPAN + open(count - 1).length });
  return { segments, start: 0, next: null, total: length, pages, chapters: last, lines, overview: true, sections: by === "size" ? 0 : parts.length, contents };
}

/** 交给模型的文字先遮蔽疑似密码与密钥，保留前面的名称，模型才知道是哪个参数。前几项与服务端 assistant/guard.py 一致；片段可能从私钥中间切开，只有一半也要遮住。 */
const TOKENS = new RegExp([
  String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?![\s\S]))`,
  String.raw`(?:^|\n)[A-Za-z0-9+/=\s]*-----END [A-Z0-9 ]*PRIVATE KEY-----`,
  String.raw`(?:^[A-Za-z0-9+/]{64}\s*?\n?){3,}`,
  String.raw`\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}`,
  String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  String.raw`\bgh[pousr]_[A-Za-z0-9]{36,}\b`,
  String.raw`\bgithub_pat_[A-Za-z0-9_]{40,}\b`,
  String.raw`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`,
  String.raw`\bAIza[0-9A-Za-z_-]{35}`,
  String.raw`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
].join("|"), "gm");
/** 中文资料多用全角冒号或「密码是」；JSON 与 Markdown 里名称后面还有引号或星号。 */
const NAMED = /(\bbearer\s+|(?:password|passwd|passcode|token|secret|(?:api|access|secret|private)[ _-]?key|密码|口令|密钥)["'`*]*\s*(?:[:=：＝]|是|为)\s*["'`*]*)(<[^<>\n]{1,60}>(?![^\s，。；、,;"'`])|[^\s，。；、,;"'`]+)/gi;
/** 文档里的占位符：<LOGIN_TOKEN>、<你的密码>、${token}、{{token}}。数字开头的不算，可能是真的口令。 */
const PLACEHOLDER = /^(?:<[\p{L}_][\p{L}\d_.\- ]*>|\$\{[A-Za-z_][\w.]*\}|\{\{\s*[A-Za-z_][\w.]*\s*\}\})$/u;
const PLAIN = /^(?:string|str|number|int|integer|bool|boolean|char|varchar|text|bytes?|object|any|none|null|nil|undefined|true|false|required|optional|empty|yes|no|of|and|or|the|token|auth\w*)\b[^\da-z]*$/i;
/** 说明文字不是密码：「密码为空」「token: string」「密码：见附件」「密码是 8 位以上」。拿不准时遮蔽。 */
function secretLike(value: string) {
  if (PLAIN.test(value) || PLACEHOLDER.test(value) || /^[A-Za-z_][\w.]*\(/.test(value) || /^[\d\-~～至到]+[个位]/.test(value)) return false;
  return /[^\x00-\x7f]/.test(value) ? /[\x21-\x7e]{4,}/.test(value) : /[A-Za-z0-9]/.test(value);
}
export const mask = (text: string) => text.replace(TOKENS, "[已遮蔽]").replace(NAMED, (all, name: string, value: string) => secretLike(value) ? name + "[已遮蔽]" : all);
