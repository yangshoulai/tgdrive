import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import zlib, { gunzipSync } from "node:zlib";
import { DOMParser } from "@xmldom/xmldom";
import { Channel } from "../dist/engine/channel.js";
import { Catalog, Splitter, officeKind, policy, splitText, visibleAnalyzers } from "../dist/indexing/catalog.js";
import { SPAN, chunks, overview, read, refine, saveBase } from "../dist/indexing/knowledge.js";
import { inMemory, readAudio } from "../dist/indexing/media.js";
import { characters, decodeText, order, recognize, regions } from "../dist/indexing/ocr.js";
import { Cutter, FEATURES, STEP, VAD_FRAME, decodeSpeech, features, metadata, phrases, vocabulary } from "../dist/indexing/speech.js";
import { Unigram } from "../dist/indexing/unigram.js";
// 文档解析模块在载入时就要用到 DOMParser，所以先设好再导入。
globalThis.DOMParser = DOMParser;
const { documentBatches, documentText, inBytes, pdfStyle, pdfText, sections, zip } = await import("../dist/indexing/documents.js");

describe("很长的文档", () => {
  // 很长的文档：分卷保存、分批读取、中断后接着读，结果与整份保存时一致（docs/smart-index-design.md §40）。
  const dirs = [], temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "index-long-")); dirs.push(dir); return dir; };
  after(() => { for (const dir of dirs) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 系统会清理临时目录 */ } });
  const p = policy({ roots: ["docs/"], exclude: [], kinds: ["text", "pdf", "document", "spreadsheet"], cap: 2048, threads: 2, ocr: true });
  const item = (key, kind = "text", size = 8) => ({ key, kind, etag: "v1", size, source: key, media: {}, assets: [] });
  const signal = () => false;

  /** 一页的正文：每 10 页一章，个别页有独有的词。 */
  const page = n => [...(n % 10 === 1 ? [`# 第${Math.ceil(n / 10)}章 主题${Math.ceil(n / 10)}`] : []), ...Array.from({ length: 12 }, (_, i) => `第${n}页第${i}行说明设备巡检与登记的要求编号${n * 100 + i}`),
    ...(n % 400 === 7 ? [`违约金为月租金的${n}倍`] : [])].join("\n");
  const longOutcome = (pages, extra = {}) => {
    const splitter = new Splitter("page", true);
    pages.forEach((text, i) => splitter.add(splitText(text, undefined, i + 1), i + 1));
    return { state: "ready", blank: [], long: { from: 0, items: [...splitter.end()], open: false, read: pages.length, total: pages.length }, ...extra };
  };

  test("分卷只取决于内容，页码范围连续，没有文字的页也计入；一行切成的几段不分开", () => {
    const pages = Array.from({ length: 1000 }, (_, i) => i % 3 ? page(i + 1) : ""), one = longOutcome(pages).long.items, again = longOutcome(pages).long.items;
    assert.deepEqual(one, again);
    assert.equal(one[0].range.page[0], 1); assert.equal(one.at(-1).range.page[1], 1000);
    one.slice(1).forEach((v, i) => assert.equal(v.range.page[0], one[i].range.page[1] + 1));
    assert.ok(one.every(v => v.range.page[1] - v.range.page[0] < 100 && v.parts.every(x => x.page >= v.range.page[0] && x.page <= v.range.page[1])));
    assert.equal(longOutcome(Array.from({ length: 450 }, () => "")).long.items.length, 5, "整份都是扫描页时按页数分卷");
    const lines = new Splitter(), text = Array.from({ length: 60 }, (_, i) => "字".repeat(i % 2 ? 9000 : 10)).join("\n");
    lines.add(splitText(text));
    const volumes = lines.end();
    assert.ok(volumes.length > 1);
    volumes.slice(1).forEach((v, i) => assert.notEqual(v.parts[0].line, volumes[i].parts.at(-1).line));
    assert.equal(volumes.flatMap(v => v.parts).length, splitText(text).length);
  });

  test("分卷与整份保存的查找、列出全部位置、按页阅读、章节和单个文件内查找一致；磁盘上没有明文", async () => {
    const dir = temp(), key = randomBytes(32), pages = Array.from({ length: 1200 }, (_, i) => page(i + 1));
    const long = new Catalog(path.join(dir, "long.db"), key), whole = new Catalog(path.join(dir, "whole.db"), key), file = item("docs/手册.pdf", "pdf");
    long.record(p, file, "s", { text: longOutcome(pages) });
    whole.record(p, file, "s", { text: { state: "ready", blank: [], parts: pages.flatMap((text, i) => splitText(text, undefined, i + 1)) } });
    assert.ok(long.volumes(p, file).count > 1); assert.equal(whole.volumes(p, file).count, 1);
    assert.deepEqual(long.document(p, file), whole.document(p, file), "章节、标题级别跨卷仍然连着");
    for (const q of ["违约金", "编号80003", "违约金 登记", "巡", "-不存在的词 407倍", "设备 -违约金", "主题99"]) {
      const [a, b] = await Promise.all([long, whole].map(async db => {
        const refs = [], { total } = await db.search(p, { q }, undefined, signal, refs);
        return { total, hits: db.resolvePage(refs, q).map(({ text, page, via }) => ({ text, page, via })) };
      }));
      assert.deepEqual(a, b, q);
    }
    const places = db => db.places(p, db.lookup(file.key), "违约金");
    assert.deepEqual(places(long), places(whole)); assert.equal(places(long).total, 3);
    // 逐段读完整份，一字不丢；指定页从该页开始。
    const all = db => { const out = []; for (let from = 0; from !== null;) { const got = read(db.volumes(p, file), { offset: from }, 9000); out.push(...got.segments.map(s => s.text)); from = got.next; } return out.join("\n"); };
    assert.equal(all(long), all(whole));
    for (const n of [1, 250, 777, 1200]) assert.deepEqual(read(long.volumes(p, file), { page: n }, 2000).segments, read(whole.volumes(p, file), { page: n }, 2000).segments);
    assert.equal(read(long.volumes(p, file), { page: 777 }).pages, 1200);
    assert.throws(() => read(long.volumes(p, file), { page: 1201 }), /没有这个位置/);
    const [a, b] = [long, whole].map(db => overview(db.volumes(p, file)));
    assert.deepEqual(a.contents.map(c => [c.title, c.page, c.chars]), b.contents.map(c => [c.title, c.page, c.chars]));
    assert.deepEqual([a.segments, a.sections, a.pages], [b.segments, b.sections, b.pages]);
    const last = a.contents.at(-1); assert.ok(read(long.volumes(p, file), { offset: last.offset }).segments[0].text.startsWith(last.title));
    // 查找片段：命中页相同，序号能取回同一段。
    for (const only of [true, false]) {
      const base = [{ id: "b", folders: ["docs/"], exclude: [] }];
      const found = await Promise.all([long, whole].map(db => only ? db.passagesIn(p, file, ["违约金", "月租金的807倍"], signal) : db.passages(p, base, ["违约金", "月租金的807倍"], signal)));
      assert.equal(found[0][0].page, 807); assert.equal(found[1][0].page, 807);
      assert.equal(long.chunkAt(long.volumes(p, file), found[0][0].index).text, found[0][0].text);
      assert.ok(found[0][0].index >= SPAN);
    }
    // 编号拆成两位后每一卷都有，仍要找到真正出现的那一卷。
    for (const n of ["80003", "110511", "编号90706"]) {
      const [hit] = await long.passagesIn(p, file, [n], signal), [other] = await long.passages(p, [{ id: "b", folders: ["docs/"], exclude: [] }], [n], signal);
      assert.equal(hit?.page, Math.floor(Number(n.match(/\d+/)[0]) / 100), n); assert.equal(other?.page, hit.page);
    }
    // 每一卷都有「巡检、检与、与登」这些两字组合，完整的词只在一页。
    const words = "设备巡检与登记的要求".split(""), mixed = Array.from({ length: 4000 }, (_, n) => (n === 3210 ? "备登巡记\n" : "") + Array.from({ length: 12 }, (_, i) => `登巡${n}备登${i}巡记` + words.join("一")).join("\n"));
    const odd = item("docs/词组.pdf", "pdf"); long.record(p, { ...odd, source: "w" }, "s", { text: longOutcome(mixed) });
    assert.equal((await long.passagesIn(p, { ...odd, source: "w" }, ["备登巡记"], signal))[0].page, 3211);
    const bytes = () => Buffer.concat(fs.readdirSync(dir).filter(f => f.startsWith("long.db")).map(f => fs.readFileSync(path.join(dir, f))));
    assert.ok(!bytes().includes(Buffer.from("违约金"))); assert.ok(!bytes().includes(Buffer.from("手册")));
    long.close(); whole.close();
  });

  test("分卷追加：没读完时已有的可以查；含义只补新增的卷，扫描页识别后只重算对应的卷；删除时一起清掉", async () => {
    const dir = temp(), db = new Catalog(path.join(dir, "a.db"), randomBytes(32)), file = item("docs/手册.pdf", "pdf");
    const pages = Array.from({ length: 900 }, (_, i) => i % 5 === 4 ? "" : page(i + 1)), { long } = longOutcome(pages), blank = pages.flatMap((t, i) => t ? [] : [i + 1]);
    const some = long.items.slice(0, 2), covered = some.at(-1).range.page[1];
    assert.equal(db.record(p, file, "s", { text: { state: "partial", more: true, blank, long: { ...long, items: some, open: true, read: covered } } }), "partial");
    assert.equal((await db.search(p, { q: "第7页第1行" }, undefined, signal)).results.length, 1);
    assert.deepEqual(db.resume(file), { volumes: 2, read: covered, style: undefined, blank, bad: [] });
    assert.ok(db.plan(p, file, false).includes("text"), "没读完的下次接着读");
    const step = db.steps(p, file, db.lookup(file.key).cid)[0]; assert.deepEqual([step.read, step.pages], [covered, 900]);
    // 失败时按次数推迟，已有的几卷仍可查。
    db.record(p, file, "s", { text: { state: "failed", reason: "network" } });
    assert.equal(db.plan(p, file, false).includes("text"), false); assert.equal(db.resume(file).volumes, 2);
    assert.equal((await db.search(p, { q: "第7页第1行" }, undefined, signal)).results.length, 1);
    const cid = db.lookup(file.key).cid, vec = () => Float32Array.from({ length: 512 }, () => Math.random());
    const compute = () => { const todo = db.meaningVolumes(p, file, cid); todo.forEach((v, i) => db.saveMeaning(cid, db.meaningTexts(p, file, v).map(vec), v, i === todo.length - 1)); return todo; };
    assert.deepEqual(compute(), [0, 1]);
    const base = [{ id: "b", folders: ["docs/"], exclude: [] }];
    assert.equal(db.meaningQueue(p, base).length, 0);
    db.record(p, file, "s", { text: { state: "ready", blank, long: { ...long, from: 2, items: long.items.slice(2) } } });
    assert.equal(db.meaningQueue(p, base).length, 1); assert.deepEqual(compute(), long.items.slice(2).map((_, i) => i + 2));
    // 扫描页的文字并进所在的卷，按页码排列。
    const scan = n => ({ text: `扫描件盖章${n}`, page: n, rect: { x: 0, y: 0, w: 1, h: 1 } });
    db.record(p, file, "s", { ocr: { state: "partial", more: true, done: [5, 10], long: { from: 0, items: [{ parts: [scan(5), scan(10)], range: { page: [5, 10], chars: 12 } }], open: true } } });
    assert.deepEqual(compute(), [0]);
    db.record(p, file, "s", { ocr: { state: "ready", done: blank, long: { from: 1, items: [{ parts: [scan(890)], range: { page: [890, 890], chars: 8 } }], open: false } } });
    assert.deepEqual(compute(), [long.items.length - 1]);
    assert.equal((await db.search(p, { q: "盖章890" }, undefined, signal)).results[0].page, 890);
    assert.match(read(db.volumes(p, file), { page: 5 }, 300).segments[0].text, /扫描件盖章5/);
    assert.equal((await db.passagesIn(p, file, ["盖章890"], signal))[0].page, 890);
    assert.equal((await db.search({ ...p, ocr: false }, { q: "盖章890" }, undefined, signal)).results.length, 0);
    // 相同向量能对回原来的一段。
    const v = long.items.length - 1, texts = db.meaningTexts(p, file, v), mark = new Float32Array(512); mark[3] = 1;
    db.saveMeaning(cid, texts.map((_, i) => i === 2 ? mark : new Float32Array(512).fill(-0.04)), v);
    const near = await db.passages(p, base, ["毫不相干"], signal, mark);
    assert.equal(near[0].text, texts[2]); assert.equal(near[0].index, v * SPAN + 2);
    db.finish("other"); db.settleParked([], db.parkedDue(Date.now() + 1000).map(x => x.id));
    db.close();
    const raw = new DatabaseSync(path.join(dir, "a.db"));
    for (const table of ["volumes", "results", "grams", "meanings", "meant", "contents"]) assert.equal(raw.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
    raw.close();
  });

  test("升级：以前因篇幅没读完、过大的重新读，完整的不动；分卷的提取方式变了从头来", () => {
    const file = path.join(temp(), "u.db"), key = randomBytes(32), db = new Catalog(file, key);
    const kinds = { 完整: { state: "ready", parts: splitText("内容") }, 没读完: { state: "partial", parts: splitText("前半"), reason: "limit" }, 过大: { state: "large" } };
    for (const [name, text] of Object.entries(kinds)) db.record({ ...p, ocr: false }, { ...item(`docs/${name}.pdf`, "pdf"), source: name, etag: name }, "s", { text });
    db.set("parser", 4); db.close();
    const again = new Catalog(file, key), plan = name => again.plan({ ...p, ocr: false }, { ...item(`docs/${name}.pdf`, "pdf"), source: name, etag: name }, false).length;
    assert.deepEqual(Object.keys(kinds).map(plan), [0, 1, 1]);
    again.close();
  });

  test("过滤表和倒排表可以从已保存的分卷重建", async () => {
    const file = path.join(temp(), "g.db"), key = randomBytes(32), pdf = item("docs/手册.pdf", "pdf"), db = new Catalog(file, key);
    db.record(p, pdf, "s", { text: longOutcome(Array.from({ length: 900 }, (_, i) => page(i + 1))) }); db.set("grams", 1); db.close();
    const again = new Catalog(file, key); assert.equal((await again.search(p, { q: "第807页第3行" }, undefined, signal)).results[0].page, 807); again.close();
  });

  const zipOf = files => {
    const local = [], central = []; let offset = 0;
    for (const [name, data] of Object.entries(files)) {
      const n = Buffer.from(name), raw = Buffer.from(data), packed = zlib.deflateRawSync(raw), l = Buffer.alloc(30), c = Buffer.alloc(46);
      l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt32LE(packed.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
      local.push(l, n, packed); central.push(c, n); offset += 30 + n.length + packed.length;
    }
    const dir = Buffer.concat(central), e = Buffer.alloc(22), count = Object.keys(files).length;
    e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(count, 8); e.writeUInt16LE(count, 10); e.writeUInt32LE(dir.length, 12); e.writeUInt32LE(offset, 16);
    return { body: Buffer.concat([...local, dir]), end: e, count, size: dir.length, at: offset, bytes: new Uint8Array(Buffer.concat([...local, dir, e])) };
  };

  test("分段解析：在任意位置断开都与整份解析一致，长表格可在行间断开，标记不完整时报错", async () => {
    const xml = '<?xml version="1.0"?><!-- <a> --><w:document xmlns:w="w"><w:body>' + Array.from({ length: 40 }, (_, i) => i % 7 === 3
      ? `<w:tbl><w:tblPr/>${Array.from({ length: 9 }, (_, r) => `<w:tr a="x>y"><w:tc>行${i}-${r}</w:tc></w:tr>`).join("")}</w:tbl>` : `<w:p><!-- </w:p> --><![CDATA[<b>]]>段${i}<w:br/></w:p>`).join("") + "<w:sectPr/></w:body></w:document>";
    const whole = new DOMParser().parseFromString(xml, "application/xml").documentElement.textContent;
    for (const [step, size] of [[1, 10], [7, 60], [50, 200], [10_000, 1e9]]) {
      const parts = [];
      for await (const doc of sections((async function* () { for (let i = 0; i < xml.length; i += step) yield xml.slice(i, i + step); })(), "body", size)) { assert.equal(doc.documentElement.tagName, "w:document"); parts.push(doc.documentElement.textContent); }
      assert.equal(parts.join(""), whole, `${step}/${size}`); if (size === 10) assert.ok(parts.length > 80);
    }
    const run = async text => { for await (const _ of sections((async function* () { yield text; })(), "body")); };
    await assert.rejects(run(xml.slice(0, -40))); await assert.rejects(run("<!DOCTYPE x [<!ENTITY a 'b'>]>" + xml));
  });

  test("没有字数、章节和条目上限：六万行表格和上万个条目的压缩包都能读完，分批交回", async () => {
    const rows = 60_000, sheet = '<worksheet><sheetData>' + Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>物料编号${i}的规格说明与存放位置登记在册</t></is></c><c r="B${i + 1}"><v>${i}</v></c></row>`).join("") + "</sheetData></worksheet>";
    const book = zipOf({ "xl/workbook.xml": '<workbook xmlns:r="r"><sheet name="库存" r:id="r1"/><sheet name="备注" r:id="r2"/></workbook>', "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Target="worksheets/sheet2.xml"/></Relationships>',
      "xl/worksheets/sheet1.xml": sheet, "xl/worksheets/sheet2.xml": "<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>" });
    const steps = documentBatches("spreadsheet", inBytes(book.bytes)); let batches = 0, step;
    do { step = await steps.next(); batches++; assert.ok(step.value.pages.join("").length < 3_000_000); } while (!step.done);
    assert.ok(batches > 1);
    const { pages } = await documentText("spreadsheet", book.bytes), lines = pages[0].split("\n");
    assert.equal(lines[0], "工作表：库存"); assert.equal(lines.length, rows + 1); assert.equal(lines.at(-1), `${rows}\t物料编号${rows - 1}的规格说明与存放位置登记在册\t${rows - 1}`); assert.equal(pages[1], "工作表：备注\n1\t1");
    const names = Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`目录/文件${i}.txt`, ""]));
    assert.equal((await documentText("archive", zipOf(names).bytes)).pages.length, 12_000);
  });

  test("ZIP64：目录项里的大小和位置在扩展字段里", async () => {
    const { body, end, count, size, at } = zipOf({ "a.txt": "内容甲", "b.txt": "内容乙" }), wide = Buffer.alloc(56), locator = Buffer.alloc(20), mark = Buffer.from(end);
    wide.writeUInt32LE(0x06064b50, 0); wide.writeBigUInt64LE(44n, 4); wide.writeBigUInt64LE(BigInt(count), 24); wide.writeBigUInt64LE(BigInt(count), 32); wide.writeBigUInt64LE(BigInt(size), 40); wide.writeBigUInt64LE(BigInt(at), 48);
    locator.writeUInt32LE(0x07064b50, 0); locator.writeBigUInt64LE(BigInt(body.length), 8); mark.writeUInt32LE(0xffffffff, 16);
    const file = await zip(inBytes(new Uint8Array(Buffer.concat([body, wide, locator, mark]))));
    assert.deepEqual([...file.entries.keys()], ["a.txt", "b.txt"]); assert.equal(await file.read("b.txt"), "内容乙");
    await assert.rejects(file.read("没有")); await assert.rejects(zip(inBytes(new Uint8Array(Buffer.concat([body, end]).subarray(1)))));
  });

  test("损坏的幻灯片和章节只记页码，其余照常；PDF 分批读取时标题级别一致", async () => {
    const slide = t => `<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:t>${t}</a:t></a:p></p:sld>`;
    const deck = await documentText("presentation", zipOf({ "ppt/slides/slide1.xml": slide("一"), "ppt/slides/slide2.xml": '<!DOCTYPE x [<!ENTITY a "b">]><x/>', "ppt/slides/slide3.xml": slide("三") }).bytes);
    assert.deepEqual([deck.pages, deck.bad, deck.partial], [["一", "", "三"], [2], true]);
    const line = (str, size, y) => ({ str, x: 0, y, width: 100, size, eol: true }), body = i => line("这是一段普通的正文内容用来统计字号" + i, 10, 500 - i);
    const book = Array.from({ length: 30 }, (_, n) => [...(n % 10 ? [] : [line("第" + n + "部分", 24, 800)]), ...(n % 5 ? [] : [line("小节" + n, 16, 700)]), ...Array.from({ length: 9 }, (_, i) => body(i))]);
    assert.deepEqual(book.flatMap((_, i) => i % 7 ? [] : [pdfText(book.slice(i, i + 7), pdfStyle(book))]).flat(), pdfText(book));
  });

  /** 模拟主进程一侧：PDF 可以从任意页开始，其他格式每次从头交回。 */
  function harness(file, source, { batch = 100, key = randomBytes(32), db = path.join(temp(), "w.db"), ocr, joined } = {}) {
    const state = { opened: [], batches: 0, stopAfter: Infinity, left: 0, scanned: [] }, sessions = new Map(); let id = 0;
    const step = n => { const s = sessions.get(n); state.batches++; const at = s.at, end = Math.min(source.length, at + batch); s.at = end;
      const pages = source.slice(at, end), out = { pages, at: pages.map((_, i) => joined ? 0 : at + i), blank: file.kind === "pdf" ? pages.flatMap((t, i) => t ? [] : [at + i + 1]) : [], bad: [], ...(file.kind === "pdf" ? { total: source.length, style: { body: 10, large: [] } } : {}) };
      if (end < source.length) return { ...out, next: n }; sessions.delete(n); return { ...out, partial: false }; };
    const w = new Worker(new URL("../dist/indexing/worker.js", import.meta.url), { workerData: { key, file: db } });
    const rpc = new Channel(w, (op, args) => {
      const [arg] = args;
      if (op === "manifest") return arg.since !== undefined ? { files: [], next: null, now: 1000 } : { files: [file], cursor: null };
      if (op === "pressure") return state.batches >= state.stopAfter ? "使用电池" : ""; if (op === "online") return true; if (op === "engines") return ocr ? { ocr: "m" } : {}; if (op === "ready") return false;
      if (op === "probe") return arg.map(() => true); if (["release", "log", "updated"].includes(op)) return;
      if (op === "document") { state.opened.push(args[1]?.from ?? 1); sessions.set(++id, { at: (args[1]?.from ?? 1) - 1 }); return step(id); }
      if (op === "more") return step(arg);
      if (op === "leave") { state.left++; sessions.delete(arg); return; }
      if (op === "ocrPages") { state.scanned.push(...args[1]); return args[1].map(page => ({ page, engine: "m", items: [{ text: `扫描页${page}盖章`, x: 0, y: 0, w: 1, h: 1 }] })); }
      throw Error(op);
    });
    const idle = async () => { for (let i = 0; i < 6000; i++) { const s = await rpc.call("status"); if (!s.busy) return s; await wait(10); } throw Error("超时"); };
    return { rpc, state, idle, key, db, sessions, close: async () => { rpc.close(); await w.terminate(); } };
  }
  const steps = (h, file) => h.rpc.call("indexInfo", [file.key]).then(x => Object.fromEntries(x.steps.map(s => [s.analyzer, s])));

  test("工作线程：读一批存一批，暂停、退出后 PDF 从断开的页继续，扫描页分批补上，结果与一次读完相同", { timeout: 60_000 }, async t => {
    const M = 1024 ** 2, file = item("docs/大手册.pdf", "pdf", 900 * M), pages = Array.from({ length: 1500 }, (_, i) => i % 50 === 49 ? "" : page(i + 1));
    const first = harness(file, pages, { ocr: true }); first.state.stopAfter = 9;
    await first.rpc.call("start", [p, false]); await first.idle();
    const half = await steps(first, file);
    assert.equal(half.text.state, "partial"); assert.equal(half.text.pages, 1500); assert.ok(half.text.read >= 700 && half.text.read < 900, String(half.text.read));
    assert.equal(first.state.left, 1, "停下时放弃解析窗口里的文档"); assert.deepEqual(first.state.scanned, []);
    assert.equal((await first.rpc.call("search", [{ q: "违约金" }])).hits.length, 1);
    await first.close();
    const second = harness(file, pages, { ocr: true, key: first.key, db: first.db }); t.after(second.close);
    await second.rpc.call("resume"); await second.idle();
    assert.deepEqual(second.state.opened, [half.text.read + 1], "从断开的页继续");
    const done = await steps(second, file); assert.equal(done.text.state, "ready"); assert.equal(done.ocr.state, "ready");
    assert.deepEqual(second.state.scanned, Array.from({ length: 30 }, (_, i) => (i + 1) * 50));
    assert.equal((await second.rpc.call("search", [{ q: "扫描页1450" }])).hits[0].page, 1450);
    await second.rpc.call("knowledgeSave", [{ name: "资料", folders: ["docs/"], exclude: [], access: "always", origin: "local" }]); await second.idle();
    const { bases: [base] } = await second.rpc.call("knowledge");
    const once = harness(file, pages, { ocr: true }); t.after(once.close); await once.rpc.call("start", [p, false]); await once.idle();
    await once.rpc.call("knowledgeSave", [{ name: "资料", folders: ["docs/"], exclude: [], access: "always", origin: "local" }]); await once.idle();
    const other = (await once.rpc.call("knowledge")).bases[0], text = async (h, id) => { const out = []; for (let offset = 0; offset !== null;) { const got = await h.rpc.call("knowledgeRead", [{ ids: [id], key: file.key, offset }]); out.push(...got.segments); offset = got.next; } return out; };
    assert.deepEqual(await text(second, base.id), await text(once, other.id));
    // 知识库里引用一段、查看前后文、翻到相邻的一卷。
    const { items: [hit] } = await second.rpc.call("knowledgeSearch", [{ ids: [base.id], terms: ["月租金的1207倍"] }]);
    assert.equal(hit.page, 1207);
    const context = (value = {}) => second.rpc.call("indexContext", [{ key: file.key, etag: "v1", index: hit.segment, ids: [base.id], ...value }]);
    let view = await context(); assert.ok(view.items.some(x => x.text === hit.text)); assert.equal(view.at, hit.segment); assert.ok(view.volume > 1);
    const seen = new Set();
    view = await context({ offset: 0 }); for (let i = 0; i < 2000 && view.start + view.items.length < view.total; i++) { seen.add(view.volume); view = await context({ offset: view.start + view.items.length }); }
    assert.equal(seen.size + (seen.has(view.volume) ? 0 : 1), view.volumes); assert.ok(view.items.at(-1).page >= 1499);
    view = await context({ offset: Math.max(0, SPAN - 6) }); assert.equal(view.volume, 1, "从一卷开头往回翻到上一卷的结尾");
    const back = await second.rpc.call("knowledgeSearch", [{ ids: [base.id], terms: ["x"], focus: [{ key: file.key, etag: "v1", index: hit.segment, revision: hit.revision, text: hit.text }] }, "assistant"]).catch(e => e.message);
    if (typeof back !== "string") assert.equal(back.items[0].text, hit.text);
  });

  test("工作线程：Word 等不能从中间开始的格式重新读时跳过已保存的卷，段落号接得上；文字超过上限也完整", { timeout: 60_000 }, async t => {
    const file = item("docs/长稿.docx", "document", 90 * 1024 ** 2), lines = Array.from({ length: 90_000 }, (_, i) => `第${i + 1}段关于设备巡检登记与归还的要求${i % 30_000 === 5 ? "违约金条款" : ""}`);
    const source = Array.from({ length: 30 }, (_, i) => lines.slice(i * 3000, (i + 1) * 3000).join("\n") + "\n");
    const open = extra => harness(file, source, { batch: 1, joined: true, ...extra });
    const first = open({}); first.state.stopAfter = 14;
    await first.rpc.call("start", [p, false]); await first.idle();
    assert.equal((await steps(first, file)).text.state, "partial"); await first.close();
    const second = open({ key: first.key, db: first.db }); t.after(second.close);
    await second.rpc.call("resume"); await second.idle();
    assert.equal((await steps(second, file)).text.state, "ready"); assert.deepEqual(second.state.opened, [1]);
    for (const n of [1, 2999, 3001, 47_777, 89_999]) assert.deepEqual((await second.rpc.call("search", [{ q: `第${n}段` }])).hits.map(h => h.line), [n]);
    const { hits } = await second.rpc.call("search", [{ q: "违约金条款" }]), all = await second.rpc.call("places", [{ hit: hits[0], q: "违约金条款" }]);
    assert.deepEqual(all.items.map(x => x.line), [6, 30_006, 60_006]);
  });

  test("工作线程：很大的纯文本按块读取，编码、行号和跨块的字都正确，中断后续读", { timeout: 60_000 }, async t => {
    const M = 1024 ** 2, lines = []; let length = 0;
    for (let i = 1; length < 13 * M; i++) { const line = `${i} 号记录：设备巡检与登记归还，负责人张三李四，结果正常无异常`; lines.push(line); length += line.length * 2; }
    lines.push("最后一行写着违约金条款");
    const text = lines.join("\r\n");
    for (const [name, bytes] of Object.entries({ utf8: Buffer.from(text), utf16: Buffer.from("\ufeff" + text, "utf16le") })) {
      const file = { ...item("docs/日志.txt"), size: bytes.length }, key = randomBytes(32), db = path.join(temp(), "t.db"); let slices = 0, stop = 8;
      const open = () => {
        const w = new Worker(new URL("../dist/indexing/worker.js", import.meta.url), { workerData: { key, file: db } });
        const rpc = new Channel(w, (op, args) => {
          const [arg] = args;
          if (op === "manifest") return arg.since !== undefined ? { files: [], next: null, now: 1000 } : { files: [file], cursor: null };
          if (op === "pressure") return slices >= stop ? "使用电池" : ""; if (op === "online") return true; if (op === "engines") return {}; if (op === "ready") return false;
          if (op === "probe") return arg.map(() => true); if (op === "slice") { slices++; return Uint8Array.from(bytes.subarray(args[1] * M, (args[1] + 4) * M)); }
          if (!["release", "log", "updated"].includes(op)) throw Error(op);
        });
        return { rpc, idle: async () => { for (let i = 0; i < 6000; i++) { if (!(await rpc.call("status")).busy) return; await wait(10); } throw Error("超时"); }, close: async () => { rpc.close(); await w.terminate(); } };
      };
      const a = open(); await a.rpc.call("start", [p, false]); await a.idle();
      const before = (await a.rpc.call("indexInfo", [file.key])).steps[0]; assert.equal(before.state, "partial", name); await a.close(); stop = Infinity;
      const b = open(); await b.rpc.call("resume"); await b.idle();
      assert.equal((await b.rpc.call("indexInfo", [file.key])).steps[0].state, "ready", name);
      const find = async q => (await b.rpc.call("search", [{ q }])).hits.map(h => h.line);
      assert.deepEqual(await find("违约金条款"), [lines.length], name);
      const n = Math.floor(lines.length * 0.6); assert.deepEqual(await find(`${n} 号记录`), [n], name);
      await b.close();
    }
  });

  test("清除索引后重新分析的文件，下次启动不会当成旧数据再读一遍", () => {
    const db = path.join(temp(), "i.db"), key = randomBytes(32), files = [item("docs/a.pdf", "pdf"), item("docs/b.xlsx", "spreadsheet")];
    const fill = c => { for (const f of files) c.record(p, f, "s", { text: { state: "ready", blank: [], parts: [{ text: "违约金" }] } }); };
    const first = new Catalog(db, key); fill(first); first.clear(); fill(first);
    assert.ok(files.every(f => !first.plan(p, f, false).includes("text"))); first.close();
    const again = new Catalog(db, key);
    assert.deepEqual(files.map(f => again.plan(p, f, false).includes("text")), [false, false]);
    again.close();
  });
});

describe("旧版 Office 与其他文档格式", () => {
  // 旧版 Office、WPS、RTF、OpenDocument 与 2003 XML 的正文提取。support/office 里是 LibreOffice 与 xlwt 生成的真实文件。
  const sample = name => new Uint8Array(gunzipSync(fs.readFileSync(new URL(`support/office/${name}.gz`, import.meta.url))));
  const dirs = [];
  after(() => { for (const dir of dirs) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 系统会清理临时目录 */ } });

  /** 最小的复合文档：512 字节扇区，数据流都补到 4096 以上，不用小扇区。 */
  function compound(streams) {
    const sector = 512, chunks = [], entries = [], fat = [];
    const add = data => {
      const size = Math.max(4096, data.length), n = Math.ceil(size / sector), start = fat.length, padded = Buffer.alloc(n * sector);
      Buffer.from(data).copy(padded); chunks.push(padded);
      for (let i = 0; i < n; i++) fat.push(i === n - 1 ? 0xfffffffe : start + i + 1);
      return { start, size };
    };
    for (const [name, data] of Object.entries(streams)) entries.push({ name, ...add(data) });
    const dir = Buffer.alloc(sector * Math.ceil((entries.length + 1) / 4)), dirStart = fat.length;
    const put = (at, name, type, right, child, start, size) => {
      dir.write(name, at, "utf16le"); dir.writeUInt16LE((name.length + 1) * 2, at + 64); dir[at + 66] = type;
      dir.writeUInt32LE(0xffffffff, at + 68); dir.writeUInt32LE(right, at + 72); dir.writeUInt32LE(child, at + 76); dir.writeUInt32LE(start, at + 116); dir.writeUInt32LE(size, at + 120);
    };
    put(0, "Root Entry", 5, 0xffffffff, 1, 0xfffffffe, 0);
    entries.forEach((e, i) => put((i + 1) * 128, e.name, 2, i + 2 <= entries.length ? i + 2 : 0xffffffff, 0xffffffff, e.start, e.size));
    chunks.push(dir);
    for (let i = 0, n = dir.length / sector; i < n; i++) fat.push(i === n - 1 ? 0xfffffffe : dirStart + i + 1);
    const fatAt = fat.length; fat.push(0xfffffffd);
    const table = Buffer.alloc(sector, 0xff); fat.forEach((n, i) => table.writeUInt32LE(n, i * 4)); chunks.push(table);
    const head = Buffer.alloc(sector, 0xff);
    Buffer.from("d0cf11e0a1b11ae1", "hex").copy(head); head.fill(0, 8, 76);
    head.writeUInt16LE(3, 26); head.writeUInt16LE(0xfffe, 28); head.writeUInt16LE(9, 30); head.writeUInt16LE(6, 32); head.writeUInt32LE(1, 44);
    head.writeUInt32LE(dirStart, 48); head.writeUInt32LE(4096, 56); head.writeUInt32LE(0xfffffffe, 60); head.writeUInt32LE(0xfffffffe, 68); head.writeUInt32LE(fatAt, 76);
    return new Uint8Array(Buffer.concat([head, ...chunks]));
  }
  const record = (type, body = Buffer.alloc(0)) => { const h = Buffer.alloc(4); h.writeUInt16LE(type, 0); h.writeUInt16LE(body.length, 2); return Buffer.concat([h, body]); };
  const words = (...list) => { const b = Buffer.alloc(list.length * 2); list.forEach((n, i) => b.writeUInt16LE(n, i * 2)); return b; };

  test("旧版 DOC：标题、自动编号、表格与页眉和新版一致", async () => {
    const { pages, partial } = await documentText("document", sample("legacy.doc"));
    assert.deepEqual(pages[0].split("\n"), ["# 物业服务合同", "# 第一章 范围", "违约金每日万分之五，编号 HT-2026-001，café。", "1. 首付三成", "2. 验收后付清", "项目\t单价\t周期", "绿化\t\t每年", "全文最后一段"]);
    assert.deepEqual([pages[1], partial], ["公司内部资料", false]);
    // 按内容识别：WPS 的文件、写错的扩展名归到别的类型时也能读。
    assert.equal((await documentText("spreadsheet", sample("legacy.doc"))).pages[0], pages[0]);
  });

  test("旧版 XLS：日期、百分比、空单元格与空工作表的位置", async () => {
    const { pages } = await documentText("spreadsheet", sample("legacy.xls"));
    assert.deepEqual(pages, ["工作表：汇总\n1\t姓名\t入职\n2\t张三\t2024-01-01\t\t12.50%\n3\t1234567.5", ""]);
  });

  test("旧版 PPT：按放映顺序，标题写成 #", async () => {
    assert.deepEqual((await documentText("presentation", sample("legacy.ppt"))).pages, ["# 年度总结\n市场部", "# 营收\n同比增长 12%"]);
  });

  test("更早的 Excel 95 按系统代码页解码，跨记录的共享文字能接上，加密的说明原因", async () => {
    const gbk = Buffer.from([0xba, 0xcf, 0xcd, 0xac]), bof = (version, type) => record(0x809, words(version, type, 0, 0));
    const build = (version, globals, cells) => {
      const sheet = record(0x85, Buffer.concat([Buffer.alloc(6), version === 0x500 ? Buffer.concat([Buffer.from([4]), gbk]) : Buffer.concat([Buffer.from([2, 1]), Buffer.from("合同", "utf16le")])]));
      const head = Buffer.concat([bof(version, 5), ...globals, sheet, record(10)]);
      head.writeUInt32LE(head.length, head.length - 4 - sheet.length + 4);
      return compound({ [version === 0x500 ? "Book" : "Workbook"]: Buffer.concat([head, bof(version, 16), ...cells, record(10)]) });
    };
    const label = record(0x204, Buffer.concat([words(0, 0, 0, 4), gbk]));
    assert.deepEqual((await documentText("spreadsheet", build(0x500, [record(0x42, words(936))], [label]))).pages, ["工作表：合同\n1\t合同"]);
    // 「违约金」断在第二个字后面，下一条记录开头重新标明是双字节。
    const sst = record(0xfc, Buffer.concat([words(1, 0, 1, 0, 3), Buffer.from([1]), Buffer.from("违约", "utf16le")])), more = record(0x3c, Buffer.concat([Buffer.from([1]), Buffer.from("金", "utf16le")]));
    const shared = record(0xfd, words(4, 2, 0, 0, 0)), rk = record(0x27e, Buffer.concat([words(4, 3, 0), Buffer.from([0x33, 0x01, 0, 0])]));
    assert.deepEqual((await documentText("spreadsheet", build(0x600, [sst, more], [shared, rk]))).pages, ["工作表：合同\n5\t\t\t违约金\t0.76"]);
    await assert.rejects(documentText("spreadsheet", build(0x600, [record(0x2f, words(1))], [])), /文件已加密/);
    await assert.rejects(documentText("document", compound({ EncryptedPackage: Buffer.alloc(8), EncryptionInfo: Buffer.alloc(8) })), /文件已加密/);
    await assert.rejects(documentText("document", compound({ 其他: Buffer.alloc(8) })), /文件结构不支持/);
  });

  test("RTF：中文编码、标题样式、列表与表格，跳过域代码、图片和页眉", async () => {
    const rtf = String.raw`{\rtf1\ansi\ansicpg936\deff0{\fonttbl{\f0\fnil\fcharset134 \'cb\'ce\'cc\'e5;}{\f1\fnil\fcharset0 Arial;}}{\stylesheet{\s0 Normal;}{\s1\outlinelevel0 heading 1;}}
{\header \pard Header\par}{\info{\title Hidden}}\pard\s1 {\f0 \'ba\'cf\'cd\'ac}\par\pard\s0 \u36829?\u32422?\f1 caf\'e9 {\field{\*\fldinst HYPERLINK "x"}{\fldrslt Link}}{\pict\pngblip 89504e47}{\v secret}\par
{\listtext\pard 1.\tab}First\par{\listtext\pard \'b7\tab}Dot\par
\trowd\intbl A\cell \cell C\par D\cell\row\pard End{\footnote Note}\par}`;
    assert.deepEqual((await documentText("document", new TextEncoder().encode(rtf))).pages, ["# 合同\n违约café Link\n1. First\n- Dot\nA\t\tC D\nEnd", "Note"]);
  });

  /** 不压缩的 ZIP，校验值不参与读取。 */
  function zip(entries) {
    const local = [], central = []; let offset = 0;
    for (const [name, text] of Object.entries(entries)) {
      const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
      local.push(h, n, d); central.push(c, n); offset += 30 + n.length + d.length;
    }
    const dir = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(entries).length;
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
    return new Uint8Array(Buffer.concat([...local, dir, end]));
  }
  const open = (type, body) => zip({ mimetype: "x", "content.xml": `<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="b" xmlns:draw="d" xmlns:presentation="p"><office:body><office:${type}>${body}</office:${type}></office:body></office:document-content>` });

  test("OpenDocument：标题、重复的单元格、日期、放映顺序，跳过批注和已删除的修订", async () => {
    assert.deepEqual((await documentText("document", open("text", `<text:tracked-changes><text:p>删掉的</text:p></text:tracked-changes><text:h text:outline-level="2">付款</text:h><text:p>甲<text:s text:c="2"/>乙<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p>脚注</text:p></text:note-body></text:note></text:p>`))).pages, ["## 付款\n甲  乙", "脚注"]);
    const cell = (more, text) => `<table:table-cell ${more}>${text ? `<text:p>${text}</text:p>` : ""}</table:table-cell>`;
    assert.deepEqual((await documentText("spreadsheet", open("spreadsheet", `<table:table table:name="明细"><table:table-row table:number-rows-repeated="3">${cell("")}</table:table-row><table:table-row>${cell("table:number-columns-repeated='2'")}${cell("office:value-type='float' office:value='1234.5'", "1,234.50")}${cell("office:value-type='date' office:date-value='2024-01-02'", "24/1/2")}${cell("table:number-columns-repeated='16000'")}</table:table-row></table:table>`))).pages,
      ["工作表：明细\n4\t\t\t1234.5\t2024-01-02"]);
    assert.deepEqual((await documentText("presentation", open("presentation", `<draw:page><draw:frame presentation:class="title"><draw:text-box><text:p>年度</text:p></draw:text-box></draw:frame><presentation:notes><text:p>备注</text:p></presentation:notes></draw:page><draw:page/>`))).pages, ["# 年度", ""]);
  });

  test("2003 XML 格式的表格按行列读取；模板归错类型时按内容识别", async () => {
    const book = `<?xml version="1.0"?><Workbook xmlns="s" xmlns:ss="s"><Worksheet ss:Name="表"><Table><Row ss:Index="3"><Cell><Data ss:Type="String">甲</Data></Cell><Cell ss:Index="3"><Data ss:Type="DateTime">2024-01-02T00:00:00.000</Data></Cell></Row></Table></Worksheet></Workbook>`;
    assert.deepEqual((await documentText("spreadsheet", new TextEncoder().encode(book))).pages, ["工作表：表\n3\t甲\t\t2024-01-02"]);
    assert.deepEqual((await documentText("document", zip({ "xl/workbook.xml": "<workbook/>", "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c t="str"><v>模板</v></c></row></sheetData></worksheet>' }))).pages, ["1\t模板"]);
  });

  test("升级后只重试以前读不了的 Office 文件", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "office-test-")); dirs.push(dir);
    const file = path.join(dir, "a.db"), key = randomBytes(32), p = policy({ roots: ["docs/"], exclude: [], kinds: ["document", "archive", "text"], cap: 512, threads: 2 });
    const item = (name, kind) => ({ key: "docs/" + name, kind, etag: name, size: 8, source: name, media: {}, assets: [] });
    const old = item("旧.doc", "document"), rar = item("包.rar", "archive"), fine = item("新.docx", "document"), rtf = item("笔记.rtf", "text");
    let db = new Catalog(file, key);
    for (const f of [old, rar]) db.record(p, f, "s", { text: { state: "unsupported" } });
    db.record(p, fine, "s", { text: { state: "ready", parts: splitText("正文") } });
    db.record(p, rtf, "s", { text: { state: "ready", parts: splitText("{\\rtf1 \\u21512?}") } });
    assert.deepEqual([old, rar, fine].map(f => db.plan(p, f, false)), [[], [], []]);
    db.set("versions", "x"); db.set("formats", 0); db.close();
    db = new Catalog(file, key);
    assert.deepEqual([old, rar, fine].map(f => db.plan(p, f, false)), [["text"], [], []]);
    assert.deepEqual(db.plan(p, { ...rtf, kind: officeKind(rtf.key, rtf.kind) }, false), ["text"], "以前存的是 RTF 代码，要重新读");
    assert.equal(db.get("versions"), "", "触发一次全量核对"); db.close();
  });

  test("清单里的类型按扩展名细分，不影响其他文件", () => {
    const kinds = { "a.xls": "document", "a.ET": "other", "a.wps": "other", "a.rtf": "text", "a.ppsx": "other", "a.docx": "document", "a.txt": "text", "a.xls.txt": "text", "a.key": "document", "a.zip": "archive", "a.doc": "image" };
    assert.deepEqual(Object.entries(kinds).map(([name, kind]) => officeKind(name, kind)), ["spreadsheet", "spreadsheet", "document", "document", "presentation", "document", "text", "text", "document", "archive", "image"]);
  });
});

describe("文字与语音识别", () => {
  // 图片文字识别（PP-OCR）与语音识别（SenseVoice）：断句、解码、换引擎的规则，以及装有模型时的真实识别。
  const desktop = path.resolve(import.meta.dirname, "..");
  const ffmpeg = [path.join(desktop, "vendor/ffmpeg", `${process.platform === "darwin" ? "mac" : "win"}-${process.arch}`, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg")].find(f => fs.existsSync(f));

  test("字表：引号、转义与首尾的空白、空格", () => {
    assert.deepEqual(characters("PostProcess:\n  character_dict:\n  - 一\n  - '0'\n  - ''''\n  - \"\\U0001F600\"\n  - \\\nOther: 1\n"), ["", "一", "0", "'", "😀", "\\", " "]);
    assert.throws(() => characters("nothing"));
  });

  test("从概率图找出横排、竖排和倾斜的文字，忽略噪点", () => {
    const w = 200, h = 160, map = new Float32Array(w * h);
    const fill = (test, v = 0.9) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (test(x, y)) map[y * w + x] = v; };
    fill((x, y) => x >= 20 && x < 120 && y >= 10 && y < 20);
    fill((x, y) => x >= 160 && x < 170 && y >= 20 && y < 120);
    fill((x, y) => { const p = (x - 70) * Math.cos(.3) + (y - 90) * Math.sin(.3), q = -(x - 70) * Math.sin(.3) + (y - 90) * Math.cos(.3); return Math.abs(p) < 40 && Math.abs(q) < 5; });
    fill((x, y) => x === 5 && y === 150);
    fill((x, y) => x > 20 && x < 60 && y > 140 && y < 150, 0.4); // 把握不够
    const found = regions(map, w, h);
    assert.equal(found.length, 3);
    const [flat, tall, slanted] = found;
    assert.ok(flat.ux > 0.99 && flat.w > 100 && flat.w < 130 && flat.h > 15 && flat.h < 30);
    assert.ok(tall.h > 100 && tall.w < 30 && tall.ux > 0.99, "竖长的区域方向仍朝右，由高宽比判断");
    assert.ok(Math.abs(Math.atan2(slanted.uy, slanted.ux) - .3) < .05);
  });

  test("CTC 解码：合并重复，空白隔开的重复保留", () => {
    const words = ["", "a", "b", " "], path = [1, 1, 0, 1, 2, 2, 0], data = new Float32Array(path.length * 4);
    path.forEach((c, t) => data[t * 4 + c] = .9);
    const out = decodeText(data, 0, path.length, 4, words);
    assert.equal(out.text, "aab"); assert.ok(Math.abs(out.confidence - .9) < 1e-6);
  });

  test("阅读顺序：同一行从左到右；倒着的图反过来", () => {
    const line = (text, x, y) => ({ text, x, y, w: .2, h: .05, confidence: 1 });
    const lines = [line("d", .6, .3), line("b", .5, .11), line("c", .1, .3), line("a", .1, .1)];
    assert.equal(order(lines).map(l => l.text).join(""), "abcd");
    assert.equal(order(lines, true).map(l => l.text).join(""), "dcba");
  });

  test("倒着拍的行转 180° 再读，只重读把握不大的", async () => {
    const image = { width: 640, height: 320, data: new Uint8Array(640 * 320 * 4).fill(255) };
    // 上半部分左侧涂黑：正着读时黑在左，倒过来在右。
    for (let y = 40; y < 80; y++) for (let x = 100; x < 200; x++) image.data.fill(0, (y * 640 + x) * 4, (y * 640 + x) * 4 + 3);
    const detect = async (_d, [, , h, w]) => { const map = new Float32Array(w * h); for (let y = 48; y < 72; y++) for (let x = 100; x < 500; x++) map[y * w + x] = .9; return { data: map, dims: [1, 1, h, w] }; };
    let reads = 0;
    const read = async (data, [n, , h, w]) => {
      reads++;
      const upsideDown = data[(h / 2 | 0) * w + 60] > 0; // 左侧是白的
      const out = new Float32Array(n * 2 * 3); out[upsideDown ? 1 : 2] = upsideDown ? .95 : .55; out[3] = 1;
      return { data: out, dims: [n, 2, 3] };
    };
    const [line] = await recognize(image, detect, read, ["", "正", "倒"]);
    assert.equal(line.text, "正"); assert.equal(reads, 2);
    assert.ok(line.x > .1 && line.x < .2 && line.y > .05 && line.w > .6 && line.w < .75);
  });

  test("长截图分段找文字：每行恰好一次，坐标对应整张图；很长的行单独识别", async () => {
    const W = 300, H = 3000, image = { width: W, height: H, data: new Uint8Array(W * H * 4).fill(255) }, rows = [];
    // 每行一条黑带，亮度编码行号，由假的检测和识别还原。
    for (let i = 0, y = 20; y + 20 < H; y += 47, i++) { rows.push(y); for (let k = y; k < y + 20; k++) image.data.fill(i * 3, (k * W + 30) * 4, (k * W + 270) * 4); }
    let tiles = 0;
    const detect = async (data, [, , h, w]) => { tiles++; const map = new Float32Array(w * h); for (let i = 0; i < w * h; i++) if (data[i] < 1.9) map[i] = .9; return { data: map, dims: [1, 1, h, w] }; };
    const seen = [], read = async (data, [n, , h, w]) => { for (let i = 0; i < n; i++) seen.push(Math.round((data[i * 3 * h * w + (h / 2 | 0) * w + 40] + 1) * 127.5 / 3)); const out = new Float32Array(n * 2); for (let i = 0; i < n; i++) out[i * 2 + 1] = .9; return { data: out, dims: [n, 1, 2] }; };
    const lines = await recognize(image, detect, read, ["", "字"]);
    assert.ok(tiles > 3); assert.equal(lines.length, rows.length);
    assert.deepEqual([...seen].sort((a, b) => a - b), rows.map((_, i) => i));
    lines.forEach((l, i) => assert.ok(Math.abs((l.y + l.h / 2) * H - rows[i] - 10) < 6, "第 " + i + " 行"));
  });

  test("断句：半秒停顿分段，过长时在停顿处断开，静音不产生片段", () => {
    const clips = [], cutter = new Cutter(c => clips.push(c)), seconds = VAD_FRAME / 16000;
    const say = (n, voice) => { for (let t = 0; t < n; t += seconds) cutter.push(new Float32Array(VAD_FRAME), voice); };
    say(3, 0); say(2, .9); say(.3, .1); say(2, .9); say(1, 0); say(15, .9); say(.3, 0); say(30, .9); say(5, 0); cutter.end();
    assert.ok(Math.abs(clips[0].second - 2.8) < .1 && Math.abs(clips[0].samples.length / 16000 - 4.7) < .2, "短停顿不断开，前后各留一点");
    assert.ok(clips.every(c => c.samples.length / 16000 <= 20.5));
    assert.ok(Math.abs(clips[1].samples.length / 16000 - 15.4) < .3, "超过 20 秒时在最近的停顿断开");
    const total = clips.slice(1).reduce((n, c) => n + c.samples.length / 16000, 0);
    assert.ok(total > 45 && total < 47.5, "没有漏掉或重复：" + total);
  });

  test("语音解码：句子按标点和停顿分开，时间对应；没有人声时为空", () => {
    const words = vocabulary("<unk> 0\n<|zh|> 1\n<|nospeech|> 2\n<|x|> 3\n你好 4\n。 5\n▁the 6\ns 7\n▁cat 8\n");
    const run = path => { const data = new Float32Array(path.length * 9); path.forEach((c, t) => data[t * 9 + c] = 1); return decodeSpeech(data, path.length, 9, words); };
    const out = run([1, 3, 3, 3, 0, 4, 4, 0, 5, 0, 6, 7, 8, ...Array(30).fill(0), 4]);
    assert.equal(out.language, "zh");
    const lines = phrases(out.items, 10);
    assert.deepEqual(lines.map(l => l.text), ["你好。", "thes cat", "你好"]);
    assert.ok(Math.abs(lines[0].second - (10 + STEP)) < 1e-9 && lines[2].second > lines[1].second + 1.5);
    assert.deepEqual(run([2, 3, 3, 3, 4]).items, []);
  });

  test("声学特征：长度与频率位置", () => {
    const one = { shift: new Float32Array(FEATURES), scale: new Float32Array(FEATURES).fill(1) };
    const tone = hz => features(Float32Array.from({ length: 16000 }, (_, i) => .5 * Math.sin(2 * Math.PI * hz * i / 16000)), one);
    const peak = ({ data }) => { const at = FEATURES * 5; let best = 0; for (let i = 0; i < 80; i++) if (data[at + i] > data[at + best]) best = i; return best; };
    assert.equal(tone(1000).steps, 17);
    assert.ok(peak(tone(300)) < peak(tone(1000)) && peak(tone(1000)) < peak(tone(4000)));
    assert.equal(features(new Float32Array(100), one).steps, 0);
    const field = (k, v) => Buffer.concat([Buffer.from([10, k.length]), Buffer.from(k), Buffer.from([18, v.length & 127 | 128, v.length >> 7]), Buffer.from(v)]);
    assert.equal(metadata(Buffer.concat([Buffer.from("xx"), field("neg_mean", "1,2" + " ".repeat(200))]), "neg_mean").trim(), "1,2");
  });

  test("音频解码：时长准确，按块读取；没有音轨、播放让路和取消", async t => {
    if (!ffmpeg) return t.skip("没有随附的 FFmpeg");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-audio-"));
    try {
      const make = (name, ...args) => { execFileSync(ffmpeg, ["-v", "error", ...args, path.join(dir, name)]); return inMemory(fs.readFileSync(path.join(dir, name))); };
      const signal = new AbortController().signal, tone = make("a.m4a", "-f", "lavfi", "-i", "sine=440:duration=12", "-ac", "2", "-ar", "44100");
      let n = 0;
      const done = await readAudio({ ffmpeg, copy: tone, signal }, async s => { n += s.length; });
      assert.ok(done && done.complete && done.heard === n && Math.abs(n / 16000 - 12) < .2);
      const mute = await readAudio({ ffmpeg, copy: make("v.mp4", "-f", "lavfi", "-i", "color=red:s=64x64:d=1"), signal }, async () => assert.fail());
      assert.equal(mute.heard, 0); assert.equal(mute.complete, false); assert.equal(typeof mute.code, "number");
      let busy = false;
      assert.equal(await readAudio({ ffmpeg, copy: tone, signal, busy: () => busy }, async () => { busy = true; }), false);
      const stop = new AbortController();
      await assert.rejects(readAudio({ ffmpeg, copy: tone, signal: stop.signal }, async () => stop.abort()));
      await assert.rejects(readAudio({ ffmpeg, copy: tone, signal }, async () => { throw new Error("模型出错"); }), /模型出错/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("装上识别模型后重做系统识别的结果，期间旧结果可用；卸载后保留新结果", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-engine-")), db = new Catalog(path.join(dir, "i.sqlite"), randomBytes(32));
    try {
      const p = { roots: ["a/"], exclude: [], kinds: ["image", "audio", "video"], threads: 2, cap: 512, assets: true, ocr: true, speech: true, offline: false, battery: false };
      const file = (key, kind, more) => ({ key, etag: "e", size: 9, kind, source: "s:" + key, media: {}, assets: [], ...more });
      const talk = file("a/会议.mp3", "audio"), find = async q => (await db.search(p, { q }, null, () => false)).results.length;
      db.record(p, talk, "1", { speech: { state: "ready", parts: [{ text: "旧引擎听写", second: 1 }] } });
      assert.deepEqual(db.plan(p, talk, false), []);
      db.engines = { speech: "new" };
      assert.deepEqual(db.plan(p, talk, false), ["speech"]);
      // 等本机内容：旧结果继续可搜，状态仍是已完成，但会继续等待。
      db.record(p, talk, "1", { speech: { state: "waiting" } });
      assert.equal(await find("旧引擎"), 1); assert.equal(db.lookup(talk.key).state, "ready");
      assert.equal(db.pendingFiles(0).length, 1);
      // 新引擎处理不了：保留旧结果，不再重复尝试。
      db.record(p, talk, "1", { speech: { state: "unsupported", engine: "new" } });
      assert.equal(await find("旧引擎"), 1); assert.deepEqual(db.plan(p, talk, false), []); assert.equal(db.pendingFiles(0).length, 0);
      db.engines = { speech: "newer" };
      db.record(p, talk, "1", { speech: { state: "ready", engine: "newer", parts: [{ text: "新引擎转写", second: 1 }] } });
      assert.equal(await find("旧引擎"), 0); assert.equal(await find("新引擎"), 1);
      db.engines = {};
      assert.deepEqual(db.plan(p, talk, false), [], "卸载模型不重做");
      // Windows 没装模型：标为待安装，装上后补做。
      const shot = file("a/图.png", "image"), only = { ...p, kinds: ["image"] };
      db.record(only, shot, "1", { clip: { state: "model" }, ocr: { state: "model" } });
      assert.equal(db.lookup(shot.key).state, "model");
      assert.deepEqual(db.plan(only, shot, false), []); assert.deepEqual(db.plan(only, shot, true), ["clip"]);
      db.engines = { ocr: "x" };
      assert.deepEqual(db.plan(only, shot, false), ["ocr"]);
      // 卸载时正在识别：记着旧引擎但标为待安装，重新安装后要补做。
      db.engines = { ocr: "x" }; db.record(only, shot, "1", { ocr: { state: "model", engine: "x" } });
      assert.deepEqual(db.plan(only, shot, false), ["ocr"]);
      // 有字幕或歌词的不再转写，没有的影片要转写。
      db.engines = { speech: "x" };
      assert.deepEqual(db.plan(p, file("a/片.mp4", "video"), false), ["speech"]);
      assert.deepEqual(db.plan(p, file("a/片.mkv", "video", { tracks: [0] }), false), ["tracks"]);
      assert.deepEqual(db.plan(p, file("a/歌.mp3", "audio", { assets: [{ id: "embedded", kind: "lyrics", size: 0, etag: "e" }] }), false), ["assets"]);
      assert.ok(visibleAnalyzers(p).has("speech"));
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // 真实模型约 270 MB，日常测试不下载：先运行 node scripts/fetch-models.mjs <目录>，再把 TESSERA_MODELS 指向含有 pp-ocr-v6-small 与 sense-voice-small-q8 的目录后运行。
  // 构建流程设置 TESSERA_MODELS_REQUIRED：这时缺少模型算失败，不能悄悄跳过。
  const models = process.env.TESSERA_MODELS ?? "";
  const missing = (t, why) => { assert.ok(!process.env.TESSERA_MODELS_REQUIRED, why); t.skip(why); };
  test("真实模型：识别界面截图，倒过来也能读", async t => {
    if (!ffmpeg || !fs.existsSync(path.join(models, "pp-ocr-v6-small", "det.onnx"))) return missing(t, "没有指定模型目录");
    const { Encoder } = await import("../dist/indexing/inference.js"), encoder = new Encoder({ clip: "", ocr: path.join(models, "pp-ocr-v6-small") }, 4);
    const load = (name, filter = "null") => {
      const file = path.join(desktop, "..", "docs", "screenshots", name), head = fs.readFileSync(file).subarray(16, 24);
      const data = execFileSync(ffmpeg, ["-v", "error", "-i", file, "-vf", filter, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 2 ** 28 });
      return { data: new Uint8Array(data), width: head.readUInt32BE(0), height: head.readUInt32BE(4) };
    };
    for (const [name, expected] of [["files.png", ["Tessera", "我的空间"]], ["login.png", ["登录", "密码"]], ["music.png", ["音乐", "晨间漫步"]], ["mobile-grid.png", ["摄影", "搜索"]]])
      for (const filter of ["null", "hflip,vflip"]) {
        const items = await encoder.text(load(name, filter)), text = items.map(i => i.text).join("\n");
        // 倒着的图里两个字的小标签可能漏掉，只要求认出长一些的。
        for (const word of filter === "null" ? expected : expected.filter(w => w.length > 2)) assert.match(text, new RegExp(word), `${name} ${filter}`);
        for (const i of items) assert.ok(i.x >= 0 && i.y >= 0 && i.w > 0 && i.h > 0 && i.x + i.w <= 1.0001 && i.y + i.h <= 1.0001);
      }
  });
  test("真实模型：转写录音，静音没有文字", async t => {
    const dir = path.join(models, "sense-voice-small-q8"), sample = process.env.TESSERA_SPEECH_SAMPLE;
    if (!ffmpeg || !sample || !fs.existsSync(path.join(dir, "speech.onnx"))) return missing(t, "没有指定模型目录和录音");
    const { Encoder } = await import("../dist/indexing/inference.js"), encoder = new Encoder({ clip: "", speech: dir }, 4);
    const work = await encoder.listener();
    await readAudio({ ffmpeg, copy: inMemory(fs.readFileSync(sample)), signal: new AbortController().signal }, s => work.push(s));
    const items = await work.end();
    assert.match(items.map(i => i.text).join(""), /开[放饭]时间早上9点至下午5点/); assert.ok(items[0].second > .4 && items[0].second < 1.2);
    const quiet = await encoder.listener();
    await quiet.push(new Float32Array(16000 * 10));
    assert.deepEqual(await quiet.end(), []);
  });
});

describe("重排", () => {
  // 重排（docs/smart-index-design.md §39）：分词、合并规则，以及模型没装、出错、太慢时都按原来的顺序返回。
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rerank-test-"));
  after(()=>{ try { fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}); } catch { /* 系统会清理临时目录 */ } });
  const vocab=[["<s>",0],["<pad>",0],["</s>",0],["<unk>",0],["▁",-2],["租",-6],["金",-6],["租金",-5],["▁租金",-4],["押",-6],["▁a",-3],["ab",-4],["b",-5],["～",-5],["~",-5]];
  const tokens=new Unigram(JSON.stringify({model:{type:"Unigram",unk_id:3,vocab}}));

  test("分词取总分最高的切法，不认识的字合并成一个未知标记，控制符号的写法不当控制符号", ()=>{
    assert.deepEqual(tokens.pieces("租金"),[8]); assert.deepEqual(tokens.pieces("押租金"),[4,9,7]);
    assert.deepEqual(tokens.pieces("ab 租金\n\t押"),[4,11,8,4,9]);
    assert.deepEqual(tokens.pieces("甲乙丙租金"),[4,3,7]); assert.deepEqual(tokens.pieces("　\u200b "),[]);
    assert.deepEqual(tokens.pieces("～"),[4,13],"全角波浪号保持原样"); assert(!tokens.pieces("<s></s>").some(id=>id<3));
    assert.throws(()=>new Unigram('{"model":{"type":"WordPiece"}}'),/格式不正确/);
  });
  test("问题与片段成对输入，超长时只截片段", ()=>{
    assert.deepEqual(tokens.pair("租金","押",99),[0,8,2,2,4,9,2]);
    const long=tokens.pair("租金","租金 ".repeat(500),64); assert.equal(long.length,64); assert.deepEqual([long[1],long.at(-1)],[8,2]);
  });
  test("合并：明显无关的去掉，词几乎都对上的保留，没进结果的候选分数够高才补进来", ()=>{
    const item=(name,cover=0)=>({name,cover}), names=list=>list.map(x=>x.name);
    assert.deepEqual(names(refine([{item:item("a"),score:0.1},{item:item("b"),score:0.9},{item:item("c"),score:0.001},{item:item("d",0.8),score:0.001}],[{item:item("e"),score:0.95},{item:item("f"),score:0.05}])),["b","e","a","d"]);
    assert.deepEqual(names(refine([{item:item("只有文件名")},{item:item("x"),score:0}],[])),["只有文件名"]);
  });
  test("知识库检索：按重排调整顺序；判断不了时与没装模型一样；只把靠前的候选交给模型", async t=>{
    const db=new Catalog(path.join(dir,"r.db"),randomBytes(32)), p=policy({roots:["docs/"],exclude:[],kinds:["text"],cap:512,threads:2}); t.after(()=>db.close());
    const {list}=saveBase([],{name:"合同",folders:["docs/"],exclude:[],access:"always",origin:"local"});
    for (let i=0;i<30;i++) db.record(p,{key:`docs/合同${i}.txt`,kind:"text",etag:"e"+i,size:9,source:"s"+i,media:{},assets:[]},"s",{text:{state:"ready",parts:splitText(`第 ${i} 份合同的押金为${i}个月租金。`)}});
    const find=judge=>db.passages(p,list,["押金","租金"],()=>false,undefined,false,judge), keys=rows=>rows.map(x=>x.file.key), plain=keys(await find());
    assert(plain.length>12); let asked;
    const best=plain[5], sorted=keys(await find(async texts=>{ asked=texts; return texts.map(t=>best.includes(t.split("\n")[0]+".txt") ? 0.99 : 0.02); }));
    assert.equal(sorted[0],best); assert.equal(asked.length,12); assert.match(asked[0],/^合同\d+\n第/); assert.deepEqual([...sorted].sort(),[...plain].sort(),"有把握的词命中一条不丢");
    assert.deepEqual(keys(await find(async()=>undefined)),plain); assert.deepEqual(keys(await find(async()=>[0.5])),plain,"分数个数不对时不采用");
  });
});

describe("真实识别", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const binary = path.join(root, "vendor", "ocr", `mac-${process.arch}`, "tessera-ocr");
  const samples = [
    ["files.png", ["Tessera", "我的空间"]],
    ["login.png", ["登录", "密码"]],
    ["music.png", ["音乐", "晨间漫步"]],
    ["mobile-grid.png", ["摄影", "搜索"]],
  ];

  test("macOS Vision OCR 真实界面截图回归", t => {
    if (process.platform !== "darwin" || !fs.existsSync(binary)) return t.skip("当前平台没有 Vision helper");
    for (const [name, expected] of samples) {
      const file = path.join(root, "..", "docs", "screenshots", name);
      const result = spawnSync(binary, { input: fs.readFileSync(file), encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
      const items = result.stdout?.trim() ? JSON.parse(result.stdout).items ?? [] : [];
      const text = items.map(item => item.text).join("\n");
      for (const item of items) { assert.ok(item.x>=0 && item.x<=1 && item.y>=0 && item.y<=1 && item.w>0 && item.h>0, `${name} OCR 区域无效`); }
      if (!text && /nilError|pixel|Vision/i.test(result.stderr ?? "")) return t.skip("当前运行环境的 Vision 服务不可用");
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      for (const value of expected) assert.match(text, new RegExp(value), `${name} 未识别 ${value}`);
    }
  });
});
