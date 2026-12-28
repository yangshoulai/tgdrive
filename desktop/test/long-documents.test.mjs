// 很长的文档：分卷保存、分批读取、中断后接着读，结果与整份保存时一致（docs/smart-index-design.md §40）。
import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { setTimeout as wait } from "node:timers/promises";
import { DOMParser } from "@xmldom/xmldom";
import { Channel } from "../dist/engine/channel.js";
import { Catalog, Splitter, policy, splitText } from "../dist/indexing/catalog.js";
import { SPAN, chunks, overview, read } from "../dist/indexing/knowledge.js";

globalThis.DOMParser = DOMParser;
const { documentBatches, documentText, inBytes, pdfStyle, pdfText, sections, zip } = await import("../dist/indexing/documents.js");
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
