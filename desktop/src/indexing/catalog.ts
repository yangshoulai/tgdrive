// 本机智能索引的加密目录（docs/smart-index-design.md §13.5）。
//
// - files：一行对应一个路径。路径只以 HMAC 出现，文件元信息与人工标签加密保存。
// - contents：一份内容（来源 Blob + ETag + 大小 + 类型）。改名、复制只多一行 files，不重复分析。
// - results：每份内容每个分析器一行（正文、OCR、图像特征、视频画面、语音、字幕歌词），各自记录版本、状态和重试时间。
//   选项或分析器版本变化时只重算对应的一项，其他结果保留。
// - grams：正文的二元组倒排表。键是带密钥的 48 位散列，用来缩小候选，命中后再解密原文逐字核对。
// - vectors：图像与视频画面的 int8 量化向量，查询时整体常驻在工作线程内存里。
import { CLEAR, MAYBE, direction } from "./picture-match.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createCipheriv, createDecipheriv, createHmac, createSecretKey, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { TierKeys } from "../engine/crypto.js";
import { PictureGroups } from "./collections.js";
import { normalPath } from "../assistant-access.js";
import { NEAR, NEAR_GAP, blocks, chunks, expand, fuse, inside, mergePages, normalize, rank, type Base, type Block, type Passage } from "./knowledge.js";

export type Kind = "image" | "text" | "pdf" | "epub" | "snapshot" | "archive" | "document" | "spreadsheet" | "presentation" | "audio" | "video";
export type Source = { key: string; etag: string; size: number; kind: Kind; source: string; grid?: string | null;
  media: Record<string, string | number>; assets: { id: string; kind: "lyrics" | "subtitle"; size: number; etag: string }[];
  /** 视频内置的文字字幕轨序号；parsing 表示服务器还没读完标签，稍后再核对。 */
  tracks?: number[]; parsing?: boolean };
export type Part = { text: string; chapter?:number; entry?:string; rect?:{x:number;y:number;w:number;h:number;confidence?:number}; page?: number; line?: number; second?: number; track?: string };
export type Policy = { roots: string[]; exclude: string[]; kinds: Kind[]; threads: number; assets: boolean;
  playback?:boolean; localVideo?:boolean; ocr?:boolean; speech?:boolean; offline: boolean; battery: boolean; cap: number };
export type State = "ready" | "partial" | "waiting" | "failed" | "unsupported" | "model";
export type Analyzer = "text" | "ocr" | "clip" | "frames" | "speech" | "assets" | "tracks";
export type Hit = Part & { labels?:string[]; group?:number; sampled?:number; slots?:number; via?:Analyzer|"path"|"tag"|"label";
  key: string; kind: Kind; etag: string; size: number; score: number; ref: string; revision: string; state: State;
  /** 按文字找图片时把握不大的结果，排在后面。 */
  maybe?: boolean };
export type Query = { groups?:boolean; tag?:string; q?: string; similar?: string; root?: string; kind?: string; offset?: number; filter?: State };
/** 一次分析的结果。没有数据的结果（等待、失败）不会覆盖同版本已有的结果。 */
export type Outcome = { state: State; parts?: Part[]; blank?: number[]; vec?: Float32Array;
  frames?: { slots: number; items: { slot: number; second: number; vec: Float32Array }[] };
  /** 由哪个本机模型识别；系统自带的识别不填。 */
  engine?: string };

export const kinds: Kind[] = ["image", "text", "pdf", "epub", "snapshot", "archive", "document", "spreadsheet", "presentation", "audio", "video"];
export const ANALYZERS: Analyzer[] = ["text", "ocr", "clip", "frames", "speech", "assets", "tracks"];
/** 知识库检索的一段。named 只有文件名匹配，near 只按含义匹配（没有出现查询的词）。 */
type Found = Passage & { file: Source; revision: string; state: State; named?: boolean; near?: boolean };
/** 分析器版本：提取逻辑变化时加一，下次扫描只重算这一项。 */
export const VERSIONS: Record<Analyzer, number> = { text: 4, ocr: 2, clip: 1, frames: 4, speech: 2, assets: 2, tracks: 1 };
const TEXTUAL = new Set<Analyzer>(["text", "ocr", "speech", "assets", "tracks"]);
const DOCUMENTS = new Set<Kind>(["text", "pdf", "epub", "snapshot", "archive", "document", "spreadsheet", "presentation"]);
/** 解析器支持的范围扩大时加一。 */
const PARSER = 2;
export const FRAME_SLOTS = 480;
const RESULT_LIMIT = 2000;
const NEVER = Number.MAX_SAFE_INTEGER;
const folder = (value: string) => normalPath(value) && (!value || value.endsWith("/"));
// 建索引、查询与逐字核对都用 knowledge.ts 的 normalize（NFKC＋小写）：PDF 字体常把「二」映射成康熙部首「⼆」，全角字母数字也要与半角一致。
/** 建倒排表的文字：另加同一页里相邻两行首尾相接的字对，PDF 按版面断行的词才能成为候选。 */
const indexed = (parts: Part[]) => [...parts.map(x => x.text), ...parts.slice(1).flatMap((x, i) => {
  const pair = x.page !== undefined && x.page === parts[i].page ? parts[i].text.trimEnd().slice(-1) + x.text.trimStart().slice(0, 1) : "";
  return /^\p{Script=Han}{2}$/u.test(pair) ? [pair] : [];
})];
/** 倒排表的切分与规范化方案；变化时从已保存的结果重建倒排表，不重新分析文件。 */
const GRAM_SCHEME = 3;
/** 含义向量的模型与分段方案；变化时丢弃旧向量，由下一次更新补算。 */
const MEANING_SCHEME = "bge-small-zh-v1.5-q8/1";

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
const inputFor = (a: Analyzer, f: Source) => a === "assets" ? JSON.stringify(f.assets) : a === "tracks" ? JSON.stringify(f.tracks) : "";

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

export function splitText(text: string, track?: string, page?: number): Part[] {
  if (text.includes("\0")) throw new Error("文件包含二进制数据");
  const parts: Part[] = [];
  let line = 0, second: number | undefined;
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
      if (parts.length >= 50_000) throw new Error("文件片段过多");
      parts.push({ text:value.slice(pos,pos+1024), line:page || track ? undefined : line, page, track, second });
    }
  }
  return parts;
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
type Matrix = { n: number; data: Int8Array; scale: Float32Array; cid: Int32Array; second: Float32Array; frame: Uint8Array };
const emptyMatrix = (): Matrix => ({ n: 0, data: new Int8Array(0), scale: new Float32Array(0), cid: new Int32Array(0), second: new Float32Array(0), frame: new Uint8Array(0) });
export type Lookup = Header & { id: number; cid: number; revision: string; state: State };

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
  private writes = 0;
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
        DROP TABLE IF EXISTS grams; DROP TABLE IF EXISTS vectors; DELETE FROM settings WHERE k='progress'; PRAGMA user_version=2; COMMIT;`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, h TEXT NOT NULL UNIQUE, record BLOB NOT NULL, cid INTEGER NOT NULL,
        rev TEXT NOT NULL, state TEXT NOT NULL, seen TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS files_cid ON files(cid);
      CREATE INDEX IF NOT EXISTS files_state ON files(state);
      CREATE INDEX IF NOT EXISTS files_pending ON files(pending) WHERE pending=1;
      CREATE TABLE IF NOT EXISTS contents(id INTEGER PRIMARY KEY, k TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS results(cid INTEGER NOT NULL, analyzer TEXT NOT NULL, version INTEGER NOT NULL, input TEXT NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL, retry INTEGER NOT NULL, more INTEGER NOT NULL, data BLOB,
        PRIMARY KEY(cid, analyzer)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS grams(g INTEGER NOT NULL, doc INTEGER NOT NULL, PRIMARY KEY(g, doc)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS grams_doc ON grams(doc);
      CREATE TABLE IF NOT EXISTS vectors(id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, analyzer TEXT NOT NULL, second REAL, v BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS vectors_cid ON vectors(cid, analyzer);
      CREATE TABLE IF NOT EXISTS meanings(cid INTEGER NOT NULL, seq INTEGER NOT NULL, v BLOB NOT NULL, PRIMARY KEY(cid, seq)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meant(cid INTEGER PRIMARY KEY);`);
    const previous = this.db.prepare("SELECT v FROM settings WHERE k='identity'").get();
    if (previous && previous.v !== this.keys.fingerprint) this.clear(true);
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES('identity',?)").run(this.keys.fingerprint);
    if (this.get<number>("grams") !== GRAM_SCHEME) this.rebuildGrams();
    if (this.get<number>("parser") !== PARSER) this.batch(() => {
      // 解析器能读的文件变多了：只重试以前读不了的，已有结果不动。清掉版本记录会触发一次全量核对。
      this.db.exec("DELETE FROM results WHERE analyzer='text' AND state='unsupported'"); this.set("versions", ""); this.set("parser", PARSER);
    });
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
        const parts = this.open<{ parts?: Part[] }>(String(row.k), a, row.data as Uint8Array)?.parts ?? [];
        this.indexText(Number(row.cid) * 8 + ANALYZERS.indexOf(a), indexed(parts));
      }
      for (const row of this.sql("SELECT id,h,record FROM files").all() as FileRow[]) {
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
    this.headers.clear(); this.headerBytes = 0; this.matrix = undefined; this.meanings = undefined; this.scope = undefined; this.writes++;
  }
  close() { this.resetMemory(); this.statements.clear(); this.db.close(); }
  /** 知识库的定义是用户建立的，不随索引清除；账号密钥变化时（all）旧数据都解不开，一并删除。 */
  clear(all = false) {
    this.resetMemory();
    this.db.exec(`BEGIN; DELETE FROM files; DELETE FROM contents; DELETE FROM results; DELETE FROM grams; DELETE FROM vectors; DELETE FROM meanings; DELETE FROM meant;
      DELETE FROM settings WHERE k!='identity'${all ? "" : " AND k!='knowledge'"}; COMMIT; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;`);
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
  private contentKey(file: Source) { return this.hash(JSON.stringify(["c1", file.source, file.etag, file.size, file.kind])); }
  private content(file: Source, create: boolean) {
    const k = this.contentKey(file);
    const row = this.sql("SELECT id FROM contents WHERE k=?").get(k);
    if (row) return { id: Number(row.id), k };
    if (!create) return undefined;
    return { id: Number(this.sql("INSERT INTO contents(k) VALUES(?) RETURNING id").get(k)!.id), k };
  }
  private contentK(cid: number) { return String(this.sql("SELECT k FROM contents WHERE id=?").get(cid)?.k ?? ""); }
  private result(cid: number, a: Analyzer) {
    return this.sql("SELECT version,input,state,attempts,retry,more,data FROM results WHERE cid=? AND analyzer=?").get(cid, a) as ResultRow | undefined;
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
    return ENGINED.has(a) ? !this.engines[a] || row.input === this.engines[a] : row.input === inputFor(a, file);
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
      const r = c && this.result(c.id, a);
      if (!r || !this.same(r, a, file) || r.state === "waiting" || r.state === "model" && (ENGINED.has(a) ? !!this.engines[a] : model) ||
          r.state === "failed" && r.retry <= now || a === "frames" && r.more === 1) needed.push(a);
    }
    return needed;
  }

  private aggregate(p: Policy, file: Source, cid: number): { state: State; pending: number } {
    const states: State[] = [];
    let pending = 0;
    for (const a of scanAnalyzers(p, file)) {
      const r = this.result(cid, a);
      const same = this.same(r, a, file);
      const s: State = r && (same || this.older(r, a)) ? r.state : "waiting";
      if (!same || s === "waiting" || s === "model" || a === "frames" && r?.more === 1) pending = 1;
      states.push(s === "ready" && a === "frames" && r?.more === 1 ? "partial" : s);
    }
    if (!states.length || states.every(s => s === "ready")) return { state: "ready", pending };
    if (states.some(s => s === "ready" || s === "partial")) return { state: "partial", pending };
    for (const s of ["waiting", "model", "failed"] as const) if (states.includes(s)) return { state: s, pending };
    return { state: "unsupported", pending };
  }

  private dropArtifacts(cid: number, a: Analyzer) {
    if (TEXTUAL.has(a)) {
      this.sql("DELETE FROM grams WHERE doc=?").run(cid * 8 + ANALYZERS.indexOf(a));
    }
    if ((a === "clip" || a === "frames") && this.sql("DELETE FROM vectors WHERE cid=? AND analyzer=?").run(cid, a).changes) this.matrix = undefined;
  }

  private dropMeaning(cid: number) {
    this.sql("DELETE FROM meant WHERE cid=?").run(cid);
    if (this.sql("DELETE FROM meanings WHERE cid=?").run(cid).changes) this.meanings = undefined;
  }

  private writeResult(c: { id: number; k: string }, a: Analyzer, file: Source, o: Outcome, now: number) {
    const old = this.result(c.id, a);
    const same = this.same(old, a, file), input = ENGINED.has(a) ? o.engine ?? this.engines[a] ?? "" : inputFor(a, file);
    const hasData = !!(o.parts || o.vec || o.frames?.items.length);
    // 文字变了，按旧文字分段的向量不再对应。前后都没有文字（如等待识别）时不必重算。
    if (TEXTUAL.has(a) && (old?.data || o.parts) && !(!hasData && same)) this.dropMeaning(c.id);
    // 副本被清理或模型暂不可用时，保留同版本已经完成的结果。
    if (!hasData && same && (old!.state === "ready" || old!.state === "partial")) {
      if (o.state === "failed" && a === "frames") this.sql("UPDATE results SET more=0 WHERE cid=? AND analyzer=?").run(c.id, a);
      return;
    }
    // 新引擎处理不了时留着旧引擎的结果，并记下已经试过；只是在等本机内容时下次再试。
    if (!hasData && this.older(old, a)) {
      if (o.state === "failed" || o.state === "unsupported") this.sql("UPDATE results SET input=? WHERE cid=? AND analyzer=?").run(input, c.id, a);
      return;
    }
    const failed = o.state === "failed";
    const attempts = failed ? (same ? old!.attempts + 1 : 1) : 0;
    const retry = failed ? (attempts >= 4 ? NEVER : now + 3_600_000 * 4 ** (attempts - 1)) : 0;
    let state = o.state, more = 0, data: Buffer | null = null;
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
      if (o.parts) {
        data = this.data.seal(Buffer.from(JSON.stringify({ parts: o.parts, blank: o.blank })), "d|" + c.k + "|" + a);
        this.indexText(c.id * 8 + ANALYZERS.indexOf(a), indexed(o.parts));
      }
    }
    this.sql("INSERT OR REPLACE INTO results VALUES(?,?,?,?,?,?,?,?,?)").run(c.id, a, VERSIONS[a], input, state, attempts, retry, more, data);
  }

  /** 保存一个文件的分析结果并更新路径记录。outcomes 为空时只确认路径仍在（续用已有结果）。 */
  record(p: Policy, file: Source, seen: string, outcomes: Partial<Record<Analyzer, Outcome>> = {}, now = Date.now()) {
    return this.batch(() => {
      const c = this.content(file, true)!;
      for (const [a, o] of Object.entries(outcomes) as [Analyzer, Outcome][]) this.writeResult(c, a, file, o, now);
      const { state, pending } = this.aggregate(p, file, c.id);
      const h = this.hash("p|" + file.key), rev = this.hash("r|" + revision(file));
      const row = this.sql("SELECT * FROM files WHERE h=?").get(h) as FileRow | undefined;
      if (row && row.rev === rev && row.cid === c.id) {
        if (row.state !== state || row.seen !== seen || row.pending !== pending) {
          this.sql("UPDATE files SET state=?, seen=?, pending=? WHERE id=?").run(state, seen, pending, row.id);
          if (row.state !== state) { this.writes++; this.scope = undefined; }
        }
        return state;
      }
      const prev = row && this.header(row);
      // 人工标签属于文件：编辑后保留；移动、改名后内容相同，从原来的路径带过来。
      const labels = prev ? prev.labels : this.siblingLabels(c.id);
      this.writeFile(row?.id, h, { file, labels }, c.id, rev, state, seen, pending, prev?.gt);
      return state;
    });
  }
  private siblingLabels(cid: number) {
    for (const row of this.sql("SELECT * FROM files WHERE cid=? LIMIT 20").all(cid) as FileRow[]) {
      const { labels } = this.header(row);
      if (labels?.length) return labels;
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
    // 只有总量上限要用到这个数，按平均大小扣除即可。
    if (this.headers.has(id)) this.headerBytes -= this.headerBytes/this.headers.size;
    this.headers.delete(id); this.writes++; this.scope = undefined;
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
  private indexText(doc: number, texts: string[]) {
    const insert = this.sql("INSERT OR IGNORE INTO grams VALUES(?,?)");
    for (const g of this.grams(texts)) insert.run(g, doc);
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
    if (this.matrix) this.push(this.matrix, cid, a === "frames", second ?? 0, payload);
  }
  private push(m: Matrix, cid: number, frame: boolean, second: number, payload: Buffer) {
    if (payload.length !== 516) throw new Error("索引校验失败");
    if (m.n === m.cid.length) {
      const cap = Math.max(1024, m.n * 2), grow = <T extends Int8Array | Float32Array | Int32Array | Uint8Array>(a: T, size: number) => {
        const next = new (a.constructor as new (n: number) => T)(size); next.set(a); return next;
      };
      m.data = grow(m.data, cap * 512); m.scale = grow(m.scale, cap); m.cid = grow(m.cid, cap); m.second = grow(m.second, cap); m.frame = grow(m.frame, cap);
    }
    m.data.set(new Int8Array(payload.buffer, payload.byteOffset + 4, 512), m.n * 512);
    m.scale[m.n] = payload.readFloatLE(0); m.cid[m.n] = cid; m.second[m.n] = second; m.frame[m.n] = frame ? 1 : 0;
    m.n++;
  }
  private vectors(): Matrix {
    if (this.matrix) return this.matrix;
    const m = emptyMatrix();
    for (const row of this.sql("SELECT v.cid AS cid, v.analyzer AS a, v.second AS second, v.v AS v, c.k AS k FROM vectors v JOIN contents c ON c.id=v.cid ORDER BY v.id").iterate()) {
      const cid = Number(row.cid);
      const payload = this.vecBox.open(row.v as Uint8Array, "v|" + String(row.k));
      if (!payload) throw new Error("索引校验失败");
      this.push(m, cid, row.a === "frames", Number(row.second ?? 0), payload);
    }
    return this.matrix = m;
  }
  private row(m: Matrix, i: number) {
    const out = new Float32Array(512), s = m.scale[i];
    for (let j = 0; j < 512; j++) out[j] = m.data[i * 512 + j] * s;
    return out;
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
    return file.key === hit.key && this.hash("r|" + revision(file)) === hit.revision;
  }
  /** 文本结果（PDF 的无文字页用于决定 OCR 范围）。 */
  stored(file: Source, a: Analyzer) {
    const c = this.content(file, false);
    const r = c && this.result(c.id, a);
    if (!c || !r || !this.same(r, a, file)) return undefined;
    return this.open<{ parts?: Part[]; blank?: number[]; slots?: number; done?: number[] }>(c.k, a, r.data);
  }
  framesDone(file: Source) { return this.stored(file, "frames")?.done ?? []; }
  /** 等待本机内容或模型的文件，供增量处理逐批取用。 */
  pendingFiles(after: number, limit = 200) {
    return (this.sql(`SELECT id,h,record,EXISTS(SELECT 1 FROM results r WHERE r.cid=f.cid AND r.state='model' AND r.analyzer NOT IN ('ocr','speech')) AS model
        FROM files f WHERE pending=1 AND id>? ORDER BY id LIMIT ?`).all(after, limit) as (FileRow & { model: number })[])
      .map(row => ({ id: row.id, file: this.header(row).file, model: row.model === 1 }));
  }
  /** 让超过重试次数的失败项在下次扫描时重新分析。 */
  retryFailed() {
    const changed = this.sql("UPDATE results SET attempts=0, retry=0 WHERE state='failed'").run().changes;
    return Number(changed);
  }

  private removeFiles(rows: { id: number }[]) {
    const del = this.sql("DELETE FROM files WHERE id=?"), grams = this.sql("DELETE FROM grams WHERE doc=?");
    for (const { id } of rows) { grams.run(-id); del.run(id); }
    const orphans = this.sql("SELECT id FROM contents c WHERE NOT EXISTS(SELECT 1 FROM files f WHERE f.cid=c.id)").all().map(r => Number(r.id));
    for (const cid of orphans) {
      for (const a of ANALYZERS) this.dropArtifacts(cid, a);
      this.dropMeaning(cid);
      this.sql("DELETE FROM results WHERE cid=?").run(cid);
      this.sql("DELETE FROM contents WHERE id=?").run(cid);
    }
    if (rows.length || orphans.length) this.resetMemory();
  }
  finish(seen: string) {
    this.batch(() => this.removeFiles(this.sql("SELECT id FROM files WHERE seen<>?").all(seen).map(r => ({ id: Number(r.id) }))));
  }
  /** 按路径移除记录：文件已被删除、移走或移出范围。内容仍有其他路径时保留分析结果。 */
  forget(keys: string[]) {
    if (!keys.length) return;
    this.batch(() => {
      const find = this.sql("SELECT id FROM files WHERE h=?");
      const rows = keys.flatMap(key => { const row = find.get(this.hash("p|" + key)); return row ? [{ id: Number(row.id) }] : []; });
      if (rows.length) this.removeFiles(rows);
    });
  }
  /** 索引里某个文件夹下的全部路径。 */
  under(root: string) {
    return (this.sql("SELECT id,h,record FROM files").all() as FileRow[]).map(row => this.header(row).file.key).filter(key => key.startsWith(root));
  }
  /** 设置变化后立即撤下范围外的文件和已关闭分析的结果，不等下一次全量扫描。 */
  prune(p: Policy) {
    const visible = visibleAnalyzers(p);
    this.batch(() => {
      for (const a of ANALYZERS) {
        if (visible.has(a)) continue;
        const cids = this.sql("SELECT cid FROM results WHERE analyzer=?").all(a).map(r => Number(r.cid));
        for (const cid of cids) { this.dropArtifacts(cid, a); if (TEXTUAL.has(a)) this.dropMeaning(cid); }
        this.sql("DELETE FROM results WHERE analyzer=?").run(a);
      }
      const gone: { id: number }[] = [];
      for (const row of this.sql("SELECT id,h,record FROM files").all() as FileRow[])
        if (!allowed(p, this.header(row).file)) gone.push({ id: row.id });
      this.removeFiles(gone);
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
  setBases(list: Base[]) { this.set("knowledge", list); }
  /** 各知识库的文件数与状态。每个文件只算一次路径判断，结果随写入次数缓存。 */
  private baseCache?: { key: string; value: Record<string, Record<string, number>> };
  baseCounts(p: Policy, list: Base[]) {
    const key = JSON.stringify([this.writes, p.roots, p.exclude, p.kinds, list.map(b => [b.id, b.folders, b.exclude])]);
    if (this.baseCache?.key === key) return this.baseCache.value;
    const value: Record<string, Record<string, number>> = Object.fromEntries(list.map(b => [b.id, {}]));
    for (const row of list.length ? this.sql("SELECT id,h,record,state FROM files").all() as FileRow[] : []) {
      const { file } = this.header(row);
      if (!allowed(p, file)) continue;
      for (const b of list) if (inside(b, file.key)) value[b.id][row.state] = (value[b.id][row.state] ?? 0) + 1;
    }
    this.baseCache = { key, value };
    return value;
  }
  /** 知识库里的文件，按路径排列。 */
  baseFiles(p: Policy, list: Base[], query: string, offset: number, limit: number, state?: string) {
    const q = normalize(query).trim();
    const found: { file: Source; state: State }[] = [];
    for (const row of this.sql("SELECT id,h,record,state FROM files").all() as FileRow[]) {
      if (state && row.state !== state) continue;
      const { file } = this.header(row);
      if (allowed(p, file) && list.some(b => inside(b, file.key)) && (!q || normalize(file.key).includes(q))) found.push({ file, state: row.state });
    }
    found.sort((a, b) => a.file.key < b.file.key ? -1 : 1);
    return { total: found.length, items: found.slice(offset, offset + limit) };
  }
  /**
   * 还没有含义向量的知识库内容，每份一个代表文件。只属于知识库的文件才计算；不再属于任何知识库的向量在这里清掉。
   * 正文还没提取出来的不算，等有了结果再处理。
   */
  meaningQueue(p: Policy, list: Base[]) {
    const wanted = new Map<number, Source>();
    for (const row of this.sql("SELECT id,h,record,cid,state FROM files").all() as FileRow[]) {
      const { file } = this.header(row);
      if ((row.state === "ready" || row.state === "partial") && allowed(p, file) && list.some(b => inside(b, file.key))) wanted.set(row.cid, file);
    }
    const done = this.sql("SELECT cid FROM meant").all().map(r => Number(r.cid)), gone = done.filter(cid => !wanted.has(cid));
    if (gone.length) this.batch(() => gone.forEach(cid => this.dropMeaning(cid)));
    done.forEach(cid => wanted.delete(cid));
    return [...wanted].map(([cid, file]) => ({ cid, file }));
  }
  meaningTexts(p: Policy, file: Source) { return chunks(this.document(p, file)).map(c => c.text); }
  /** 保存一份内容的全部向量。写入前正文有变化（revision 以外的重新分析）时由调用方重新取文字，这里只按编号整份替换。 */
  saveMeaning(cid: number, vecs: Float32Array[]) {
    this.batch(() => {
      const k = this.contentK(cid);
      if (!k) return;
      this.dropMeaning(cid);
      const insert = this.sql("INSERT INTO meanings VALUES(?,?,?)");
      vecs.forEach((vec, seq) => {
        const payload = this.quantize(vec);
        insert.run(cid, seq, this.vecBox.seal(payload, `m|${k}|${seq}`));
        if (this.meanings) this.push(this.meanings, cid, false, seq, payload);
      });
      this.sql("INSERT OR REPLACE INTO meant VALUES(?)").run(cid);
    });
  }
  private meaningMatrix() {
    if (this.meanings) return this.meanings;
    const m = emptyMatrix();
    for (const row of this.sql("SELECT m.cid AS cid, m.seq AS seq, m.v AS v, c.k AS k FROM meanings m JOIN contents c ON c.id=m.cid").iterate()) {
      const payload = this.vecBox.open(row.v as Uint8Array, `m|${String(row.k)}|${row.seq}`);
      if (!payload) throw new Error("索引校验失败");
      this.push(m, Number(row.cid), false, Number(row.seq), payload);
    }
    return this.meanings = m;
  }
  /** 一份文件的全部可见文字，按阅读顺序排列。 */
  document(p: Policy, file: Source): Block[] {
    const visible = visibleAnalyzers(p);
    const get = (a: Analyzer) => visible.has(a) ? blocks(this.stored(file, a)?.parts ?? []) : [];
    return [...mergePages(get("text"), get("ocr")), ...get("speech"), ...get("assets"), ...get("tracks")];
  }
  /**
   * 多个关键词的片段检索。倒排表给出每个词的候选文件与出现范围，先按文件粗排，再解密前 120 个文件逐段打分。
   */
  async passages(p: Policy, list: Base[], terms: string[], cancelled: () => boolean, vector?: Float32Array) {
    const visible = visibleAnalyzers(p), total = Math.max(1, Number(this.sql("SELECT count(*) AS n FROM files").get()!.n));
    const units: { text: string; weight: number; idf: number }[] = [], scores = new Map<number, number>();
    for (const unit of expand(terms)) {
      const docs = this.candidates(unit.text);
      if (!docs?.size) continue;
      const n = Math.min(docs.size, total), idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
      units.push({ ...unit, idf });
      for (const doc of docs) scores.set(doc, (scores.get(doc) ?? 0) + unit.weight * idf);
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
    }
    if (!units.length && !vector) return [];
    const files = new Map<number, { row: FileRow; head: Header; score: number }>();
    const byCid = this.sql("SELECT * FROM files WHERE cid=?"), byId = this.sql("SELECT * FROM files WHERE id=?");
    for (const [doc, score] of scores) {
      const a = doc > 0 ? ANALYZERS[doc % 8] : undefined;
      if (doc > 0 && (!a || !visible.has(a))) continue;
      for (const row of (doc > 0 ? byCid.all(Math.floor(doc / 8)) : byId.all(-doc)) as FileRow[]) {
        const head = files.get(row.id)?.head ?? this.header(row);
        if (!allowed(p, head.file) || !list.some(b => inside(b, head.file.key))) continue;
        const entry = files.get(row.id) ?? { row, head, score: 0 };
        // 文件名命中只作加分，正文没有相关内容时也会列出（只有文件名）。
        entry.score += doc > 0 ? score : score * 0.5;
        files.set(row.id, entry);
      }
    }
    const out: Found[] = [], seen = new Set<string>();
    for (const { row, head } of [...files.values()].sort((a, b) => b.score - a.score).slice(0, 120)) {
      await yieldTurn();
      if (cancelled()) throw new Error("搜索已取消");
      const name = normalize(head.file.key), bonus = units.reduce((v, u) => v + (name.includes(u.text) ? u.weight * u.idf * 0.5 : 0), 0);
      // 同一内容的副本只列一次。
      const same = seen.has(String(row.cid));
      seen.add(String(row.cid));
      const found = same ? [] : rank(this.document(p, head.file), units);
      for (const item of found) out.push({ ...item, score: item.score + bonus, file: head.file, revision: row.rev, state: row.state });
      if (!found.length && !same && bonus) out.push({ text: "", index: -1, score: bonus, named: true, file: head.file, revision: row.rev, state: row.state });
    }
    out.sort((a, b) => b.score - a.score);
    // 只沾到一两个常见词的片段没有参考价值。
    const exact = out.filter(x => x.score >= out[0].score * 0.15).slice(0, 60);
    if (!vector) return exact;
    return fuse([exact, await this.near(p, list, vector, cancelled)], x => this.contentKey(x.file)).slice(0, 60);
  }
  /** 含义最相近的片段，只看所选知识库。 */
  private async near(p: Policy, list: Base[], vector: Float32Array, cancelled: () => boolean) {
    const m = this.meaningMatrix(), scope = new Map<number, FileRow>();
    for (const row of this.sql("SELECT * FROM files").all() as FileRow[]) {
      if (scope.has(row.cid)) continue;
      const { file } = this.header(row);
      if (allowed(p, file) && list.some(b => inside(b, file.key))) scope.set(row.cid, row);
    }
    const best: { cid: number; index: number; score: number }[] = [];
    for (let i = 0; i < m.n; i++) {
      if (i % 20_000 === 19_999) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
      if (!scope.has(m.cid[i])) continue;
      let dot = 0;
      for (let j = 0, base = i * 512; j < 512; j++) dot += m.data[base + j] * vector[j];
      const score = dot * m.scale[i];
      if (score >= NEAR) best.push({ cid: m.cid[i], index: m.second[i], score });
    }
    best.sort((a, b) => b.score - a.score);
    const out: Found[] = [], texts = new Map<number, Block[]>();
    for (const item of best.slice(0, 40)) {
      if (item.score < best[0].score - NEAR_GAP) break;
      const row = scope.get(item.cid)!, { file } = this.header(row);
      if (!texts.has(item.cid)) { await yieldTurn(); texts.set(item.cid, chunks(this.document(p, file))); }
      const chunk = texts.get(item.cid)![item.index];
      if (chunk) out.push({ ...chunk, index: item.index, score: item.score, near: true, file, revision: row.rev, state: row.state });
    }
    if (cancelled()) throw new Error("搜索已取消");
    return out;
  }

  // ---------- 检索 ----------

  private matches(p: Policy, query: Query, head: Header, root: string) {
    const file = head.file;
    return allowed(p, file) && file.key.startsWith(root) && (!query.kind || file.kind === query.kind) &&
      (!query.tag || !!head.labels?.some(t => normalize(t) === normalize(query.tag!)));
  }
  /** 当前条件下的覆盖数（已完成或部分完成 / 全部）。没有目录、类型和标签条件时直接按状态计数。 */
  private coverage(p: Policy, query: Query, root: string, imagesOnly: boolean) {
    if (!root && !query.kind && !query.tag && !imagesOnly) {
      let total = 0, covered = 0;
      for (const row of this.sql("SELECT state,count(*) AS n FROM files GROUP BY state").all()) {
        total += Number(row.n);
        if (row.state === "ready" || row.state === "partial") covered += Number(row.n);
      }
      return { total, covered };
    }
    const key = JSON.stringify([this.writes, p, root, query.kind, query.tag, imagesOnly]);
    if (this.scope?.key === key) return this.scope;
    let total = 0, covered = 0;
    for (const row of this.sql("SELECT id,h,record,state FROM files").all() as FileRow[]) {
      const head = this.header(row);
      if (!this.matches(p, query, head, root) || imagesOnly && head.file.kind !== "image") continue;
      total++;
      if (row.state === "ready" || row.state === "partial") covered++;
    }
    this.scope = { key, total, covered };
    return this.scope;
  }
  count(p: Policy, root: string) { return this.coverage(p, {}, root, false); }
  private hit(row: FileRow, head: Header, part: Part, score: number, via: Hit["via"], extra: Partial<Hit> = {}): Hit {
    const f = head.file;
    return { ...part, labels: head.labels, key: f.key, etag: f.etag, size: f.size, kind: f.kind, revision: row.rev, state: row.state,
      score, via, ref: randomUUID(), ...extra };
  }

  async search(p: Policy, query: Query, vector: Float32Array | undefined, cancelled: () => boolean) {
    const root = query.root ?? "", q = normalize(query.q ?? "").trim();
    if (!folder(root) || q.length > 256) throw new Error("搜索条件无效");
    const visible = visibleAnalyzers(p);
    const imagesOnly = !!(query.groups || query.similar);
    const { total, covered } = this.coverage(p, query, root, imagesOnly);
    const check = async (i: number) => { if (i % 200 === 199) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); } };
    const accept = (row: FileRow) => !query.filter || row.state === query.filter;
    const results: Hit[] = [];
    const byCid = this.sql("SELECT * FROM files WHERE cid=?");

    if (query.groups) {
      const m = this.vectors(), groups = new PictureGroups();
      const clip = new Map<number, number>();
      for (let i = 0; i < m.n; i++) if (!m.frame[i]) clip.set(m.cid[i], i);
      let n = 0;
      for (const row of this.sql("SELECT * FROM files").all() as FileRow[]) {
        await check(n++);
        const head = this.header(row), index = clip.get(row.cid);
        if (index === undefined || head.file.kind !== "image" || !this.matches(p, query, head, root) || !accept(row)) continue;
        if (groups.size >= 20_000) throw new Error("图片太多，请选择较小的目录分组");
        groups.add(this.hit(row, head, { text: "画面相似" }, 1, "clip"), String(row.cid), this.row(m, index));
      }
      return { results: groups.results().slice(0, RESULT_LIMIT), total, covered };
    }

    if (query.similar) {
      const ref = this.lookup(query.similar);
      if (!ref || !allowed(p, ref.file) || !ref.file.key.startsWith(root) || ref.file.kind !== "image") throw new Error("参考图片不可用");
      const m = this.vectors();
      let index = -1;
      for (let i = 0; i < m.n; i++) if (m.cid[i] === ref.cid && !m.frame[i]) { index = i; break; }
      if (index < 0) throw new Error("请先分析参考图片");
      vector = this.row(m, index);
    }

    if (vector) {
      const m = this.vectors(), best = new Map<number, { score: number; second?: number }>();
      // 按文字找图片要判断是否相关；找相似图片只排序。
      const aim = query.similar ? undefined : direction(vector), towards = aim?.vector ?? vector, offset = aim?.offset ?? 0;
      for (let i = 0; i < m.n; i++) {
        if (m.frame[i] && (query.similar || !visible.has("frames"))) continue;
        let dot = 0;
        const base = i * 512;
        for (let j = 0; j < 512; j++) dot += m.data[base + j] * towards[j];
        const score = dot * m.scale[i] - offset, prev = best.get(m.cid[i]);
        if (aim && score < MAYBE) continue;
        if (!prev || score > prev.score) best.set(m.cid[i], { score, second: m.frame[i] ? m.second[i] : undefined });
        if (i % 20_000 === 19_999) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
      }
      const ranked = [...best].sort((a, b) => b[1].score - a[1].score);
      let n = 0;
      for (const [cid, match] of ranked) {
        if (results.length >= RESULT_LIMIT) break;
        await check(n++);
        for (const row of byCid.all(cid) as FileRow[]) {
          const head = this.header(row);
          if (!this.matches(p, query, head, root) || !accept(row) || head.file.key === query.similar) continue;
          if (query.similar ? head.file.kind !== "image" : head.file.kind !== "image" && head.file.kind !== "video") continue;
          const text = match.second !== undefined ? "画面采样匹配" : query.similar ? "画面相似" : "画面匹配";
          results.push(this.hit(row, head, { text, second: match.second }, match.score, match.second !== undefined ? "frames" : "clip", aim && match.score < CLEAR ? { maybe: true } : {}));
        }
      }
      return { results, total, covered };
    }

    if (!q) {
      // 无查询词：按条件列出（状态筛选、标签浏览），结果有上限。
      let n = 0;
      for (const row of this.db.prepare("SELECT * FROM files ORDER BY id").iterate() as Iterable<FileRow>) {
        if (results.length >= RESULT_LIMIT) break;
        const head = this.header(row);
        if (this.matches(p, query, head, root) && accept(row)) results.push(this.hit(row, head, { text: row.state }, 0, undefined));
        if (++n % 500 === 0) { await yieldTurn(); if (cancelled()) throw new Error("搜索已取消"); }
      }
      results.sort((a, b) => a.key.localeCompare(b.key));
      return { results, total, covered };
    }

    // 正文检索：倒排表给出候选，再解密逐字核对。少于 2 个字符时逐项核对全部记录。
    const docs = this.candidates(q);
    const files = new Map<number, { row: FileRow; analyzers: Set<Analyzer>; path: boolean }>();
    const add = (row: FileRow, a?: Analyzer) => {
      const entry = files.get(row.id) ?? { row, analyzers: new Set<Analyzer>(), path: false };
      if (a) entry.analyzers.add(a); else entry.path = true;
      files.set(row.id, entry);
    };
    if (docs) {
      for (const doc of docs) {
        if (doc < 0) { const row = this.sql("SELECT * FROM files WHERE id=?").get(-doc) as FileRow | undefined; if (row) add(row); continue; }
        const a = ANALYZERS[doc % 8];
        if (!a || !visible.has(a)) continue;
        for (const row of byCid.all(Math.floor(doc / 8)) as FileRow[]) add(row, a);
      }
    } else {
      for (const row of this.sql("SELECT * FROM files").all() as FileRow[]) {
        add(row);
        for (const a of TEXTUAL) if (visible.has(a)) add(row, a);
      }
    }
    const texts = new Map<string, Part[]>();
    let n = 0;
    for (const { row, analyzers, path } of files.values()) {
      await check(n++);
      const head = this.header(row);
      if (!this.matches(p, query, head, root) || !accept(row)) continue;
      let score = 0, part: Part = { text: row.state }, via: Hit["via"];
      const take = (s: number, value: Part, how: Hit["via"]) => { if (s > score) { score = s; part = value; via = how; } };
      if (path) {
        if (normalize(head.file.key).includes(q)) take(3, { text: "文件名或路径" }, "path");
        const tags = Object.values(head.file.media).join(" ");
        if (normalize(tags).includes(q)) take(2, { text: tags.slice(0, 180) }, "tag");
        if (head.labels?.some(t => normalize(t).includes(q))) take(5, { text: "人工标签 · " + head.labels.join("、") }, "label");
      }
      if (score < 4) for (const a of analyzers) {
        const id = row.cid + "|" + a;
        let parts = texts.get(id);
        if (!parts) {
          const r = this.result(row.cid, a);
          parts = r && (r.state === "ready" || r.state === "partial")
            ? this.open<{ parts: Part[] }>(this.contentK(row.cid), a, r.data)?.parts ?? [] : [];
          texts.set(id, parts);
          if (texts.size > 256) texts.delete(texts.keys().next().value!);
        }
        const found = parts.find(x => normalize(x.text).includes(q));
        if (!found) continue;
        const at = normalize(found.text).indexOf(q);
        take(4, { ...found, text: found.text.slice(Math.max(0, at - 45), at + q.length + 80) }, a);
        break;
      }
      if (score) results.push(this.hit(row, head, part, score, via));
    }
    results.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
    return { results: results.slice(0, RESULT_LIMIT), total, covered };
  }
}
