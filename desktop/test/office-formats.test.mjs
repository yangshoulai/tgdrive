/** 旧版 Office、WPS、RTF、OpenDocument 与 2003 XML 的正文提取。support/office 里是 LibreOffice 与 xlwt 生成的真实文件。 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { DOMParser } from "@xmldom/xmldom";
import { Catalog, officeKind, policy, splitText } from "../dist/indexing/catalog.js";
globalThis.DOMParser = DOMParser;
const { documentText } = await import("../dist/indexing/documents.js");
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
