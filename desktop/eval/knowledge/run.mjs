/**
 * 知识库检索评测：用固定的虚构资料与问题，直接运行应用里的解析、切分、关键词检索和含义模型，不调用大模型，不产生费用。
 * 用于改动切分、排序、门槛或换模型前后的对比，不属于单元测试。用法（先在 desktop/ 运行 npm run build）：
 *   node eval/knowledge/run.mjs --models <目录> --label 改动后 [--dist <另一份 dist>] [--miss]
 *   node eval/knowledge/run.mjs --compare 改动前 改动后
 * --holdout 改用留出的问题（holdout.txt），只在改动定下来以后跑，不要据此调参数。
 * --rerank 另外评测重排（模型约 296 MB）。--structure 改用结构资料（structure.mjs：Word 的标题、自动编号与表格）。
 * 含义模型（约 23 MB）不存在时下载到 --models；省略 --models 时只测关键词。结果在 output/knowledge-eval/<label>.json。
 * 只衡量「资料有没有找到」，不衡量大模型最后答得对不对。
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DOMParser } from "@xmldom/xmldom";

const here = path.dirname(fileURLToPath(import.meta.url)), out = path.resolve(here, "../../../output/knowledge-eval");
const args = process.argv.slice(2), option = name => { const i = args.indexOf("--" + name); return i < 0 ? undefined : args[i + 1]; };
const structure = args.includes("--structure"), { VERSION, sheets, texts, docs = {}, questions } = await import(structure ? "./structure.mjs" : "./corpus.mjs");
const percent = v => (v * 100).toFixed(0).padStart(4) + "%";
/** 助手默认取 8 段；界面查找先显示 10 段。这里统一看前 8 段。 */
const TOP = 8;

if (args.includes("--compare")) {
  const [a, b] = args.slice(args.indexOf("--compare") + 1).map(name => JSON.parse(fs.readFileSync(path.join(out, name + ".json"), "utf8")));
  if (a.version !== b.version) throw new Error("两次评测用的资料或问题不同，不能比较");
  for (const mode of Object.keys(b.modes)) {
    if (!a.modes[mode]) continue;
    const before = new Map(a.modes[mode].map(r => [r.question, r])), changed = b.modes[mode].filter(r => before.has(r.question) && before.get(r.question).found !== r.found);
    console.log(`\n${mode}`); table(a.modes[mode], b.modes[mode]);
    for (const r of changed) console.log(`  ${r.found ? "＋ 新找到" : "－ 找不到了"} [${r.group}] ${r.question}`);
  }
  process.exit();
}

// ---------- 资料 ----------
const dist = path.resolve(option("dist") ?? path.join(here, "../../dist")), load = name => import(pathToFileURL(path.join(dist, "indexing", name)));
globalThis.DOMParser = DOMParser;
const [{ Catalog, policy, splitText }, { saveBase }, { documentText }] = await Promise.all(["catalog.js", "knowledge.js", "documents.js"].map(load));

const crc = bytes => { let c = ~0; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c >>> 1 ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; };
function zip(files) {
  const local = [], central = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text), l = Buffer.alloc(30), c = Buffer.alloc(46), sum = crc(d);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(sum, 14); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(d.length, 22); l.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(sum, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    local.push(l, n, d); central.push(c, n); offset += 30 + n.length + d.length;
  }
  const directory = Buffer.concat(central), e = Buffer.alloc(22), count = Object.keys(files).length;
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(count, 8); e.writeUInt16LE(count, 10); e.writeUInt32LE(directory.length, 12); e.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, directory, e]));
}
const letter = i => String.fromCharCode(65 + i);
/** 与 Excel 写出的结构一致：共享文字、日期和百分比存数字加样式、空单元格省略。 */
function xlsx(list) {
  const strings = [], files = {};
  const cell = (v, r, c) => {
    const at = `r="${letter(c)}${r + 1}"`;
    if (v === null || v === undefined) return "";
    if (typeof v === "object") return `<c ${at} s="${"date" in v ? 1 : 2}"><v>${v.date ?? v.pct}</v></c>`;
    if (typeof v === "number") return `<c ${at}><v>${v}</v></c>`;
    return `<c ${at} t="s"><v>${strings.push(v) - 1}</v></c>`;
  };
  list.forEach(([, rows], i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData>${rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join("")}</row>`).join("")}</sheetData></worksheet>`; });
  files["xl/workbook.xml"] = `<workbook xmlns:r="r"><sheets>${list.map(([name], i) => `<sheet name="${name}" r:id="r${i + 1}"/>`).join("")}</sheets></workbook>`;
  files["xl/_rels/workbook.xml.rels"] = `<Relationships>${list.map((_, i) => `<Relationship Id="r${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`;
  files["xl/styles.xml"] = '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/></cellXfs></styleSheet>';
  files["xl/sharedStrings.xml"] = `<sst>${strings.map(s => `<si><t>${s}</t></si>`).join("")}</sst>`;
  return zip(files);
}

// ---------- 问题 ----------
const keys = [texts, sheets, docs].flatMap(Object.keys);
const only = part => { const found = keys.filter(k => k.includes(part)); if (found.length !== 1) throw new Error(`「${part}」对应 ${found.length} 个文件`); return found[0]; };
const shown = v => typeof v !== "object" ? String(v) : "date" in v ? new Date((v.date - 25569) * 86400_000).toISOString().slice(0, 10) : Math.round(v.pct * 100) + "%";
function evidence(raw) {
  if (raw.includes("#")) {
    const [file, rest] = raw.split("#").map(s => s.trim()), [word, column] = rest.split("@").map(s => s.trim()), key = only(file);
    const rows = sheets[key][0][1], at = rows.findIndex(r => r.includes(column)), col = rows[at]?.indexOf(column), row = rows.slice(at + 1).find(r => r.some(v => typeof v === "string" && v.includes(word)));
    if (!row || row[col] === null || row[col] === undefined) throw new Error("表格里没有这个值：" + raw);
    const value = shown(row[col]);
    // 要在同一段里看到列名，并且这一行同一列正好是这个值，才算能回答。
    return { key, test: text => {
      const lines = text.split("\n").map(l => l.split("\t")), head = lines.find(l => l.includes(column)), index = head?.indexOf(column), line = lines.find(l => l !== head && l.some(v => v.includes(word)));
      return !!head && !!line && line[index] === value;
    } };
  }
  const [file, text] = raw.split("=>").map(s => s.trim()), key = only(file);
  if (!texts[key].includes(text)) throw new Error("资料里没有这段原文：" + raw);
  return { key, test: value => value.includes(text) };
}
const cases = questions ?? fs.readFileSync(path.join(here, args.includes("--holdout") ? "holdout.txt" : "cases.txt"), "utf8").split("\n").filter(l => l.trim() && !l.startsWith("#")).map(line => {
  const [group, question, terms, proof = ""] = line.split("|").map(s => s.trim());
  return { group, question, terms: terms.split(","), proof: proof ? proof.split(" ; ").map(evidence) : [] };
});

// ---------- 建索引 ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-eval-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
const db = new Catalog(path.join(dir, "kb.db"), randomBytes(32));
const p = policy({ roots: ["库/"], exclude: [], kinds: ["text", "spreadsheet", "document"], cap: 512, threads: 4 });
const { list } = saveBase([], { name: "评测", folders: ["库/"], exclude: [], access: "always", origin: "local" });
const source = (key, kind) => ({ key: "库/" + key, kind, etag: "v-" + key, size: 9, source: key, media: {}, assets: [] });
for (const [key, text] of Object.entries(texts)) db.record(p, source(key, "text"), "s", { text: { state: "ready", parts: splitText(text) } });
for (const [key, book] of Object.entries(sheets)) {
  const { pages } = await documentText("spreadsheet", xlsx(book));
  db.record(p, source(key, "spreadsheet"), "s", { text: { state: "ready", parts: pages.flatMap((text, i) => splitText(text, undefined, i + 1)) } });
}
for (const [key, files] of Object.entries(docs)) {
  const { pages } = await documentText("document", zip(files));
  db.record(p, source(key, "document"), "s", { text: { state: "ready", parts: splitText(pages[0]) } });
}
let encode, judge;
if (option("models")) {
  const { MEANING, RERANK, ModelFiles } = await load("models.js"), { Encoder } = await load("inference.js");
  fs.mkdirSync(option("models"), { recursive: true });
  const model = new ModelFiles(fs.realpathSync.native(option("models")), (url, signal, headers) => fetch(url, { signal, headers }), MEANING);
  await model.prepare(true);
  if (!model.status().ready) throw new Error("含义模型没有就绪：" + model.status().error);
  let rerank;
  if (args.includes("--rerank")) {
    rerank = new ModelFiles(fs.realpathSync.native(option("models")), (url, signal, headers) => fetch(url, { signal, headers }), RERANK);
    await rerank.prepare(true);
    if (!rerank.status().ready) throw new Error("重排模型没有就绪：" + rerank.status().error);
  }
  const encoder = new Encoder({ clip: model.dir, meaning: model.dir, rerank: rerank?.dir }, 4);
  if (rerank) judge = query => texts => encoder.rerank(query, texts);
  encode = text => encoder.meaning(text);
  for (const { cid, file } of db.meaningQueue(p, list)) { const vecs = []; for (const text of db.meaningTexts(p, file)) vecs.push(await encode(text)); db.saveMeaning(cid, vecs); }
}

// ---------- 检索 ----------
/** 「助手」用整理过的关键词加完整问题；「直接查找」是用户把整句话输进知识库的搜索框。 */
const modes = { "助手（关键词）": [c => c.terms, false], "直接查找（关键词）": [c => [c.question], false], ...(encode ? { "助手（关键词＋含义）": [c => c.terms, true], "直接查找（关键词＋含义）": [c => [c.question], true] } : {}),
  ...(judge ? { "助手（重排）": [c => c.terms, true, true], "直接查找（重排）": [c => [c.question], true, true] } : {}) };
const results = {};
for (const [mode, [terms, semantic, ranked]] of Object.entries(modes)) {
  results[mode] = [];
  for (const c of cases) {
    const started = performance.now(), rows = (await db.passages(p, list, terms(c), () => false, semantic ? await encode(c.question) : undefined, false, ranked ? judge(c.question) : undefined)).slice(0, TOP), ms = performance.now() - started;
    const ranks = c.proof.map(e => rows.findIndex(r => r.file.key === "库/" + e.key && e.test(r.text)) + 1);
    results[mode].push({ group: c.group, question: c.question, found: c.proof.length ? ranks.every(Boolean) : !rows.length, first: ranks.length ? Math.min(...ranks.map(r => r || Infinity)) : 0,
      returned: rows.length, ms, top: rows.slice(0, 3).map(r => r.file.key.slice(2)) });
  }
}
db.close();

/** 找到率：需要的证据全部出现在前 8 段。首位：第一段就是证据。 */
function summary(rows) {
  const groups = Map.groupBy(rows.filter(r => r.group !== "没有"), r => r.group), answerable = rows.filter(r => r.group !== "没有"), none = rows.filter(r => r.group === "没有");
  const mean = list => list.reduce((n, r) => n + r.returned, 0) / (list.length || 1);
  const rate = list => [list.filter(r => r.found).length / list.length, list.filter(r => r.first === 1).length / list.length];
  return { groups: [...groups].map(([name, list]) => [name, list.length, ...rate(list)]), all: [answerable.length, ...rate(answerable)], some: mean(answerable), none: mean(none) };
}
function table(before, after) {
  const now = summary(after ?? before), old = after && summary(before), delta = (a, b) => old ? percent(a) + " →" + percent(b) : percent(b);
  now.groups.forEach(([name, n, found, first], i) => console.log(`  ${name.padEnd(4, "　")}${String(n).padStart(3)} 题  找到 ${delta(old?.groups[i][2], found)}  首位 ${delta(old?.groups[i][3], first)}`));
  console.log(`  ${"合计".padEnd(4, "　")}${String(now.all[0]).padStart(3)} 题  找到 ${delta(old?.all[1], now.all[1])}  首位 ${delta(old?.all[2], now.all[2])}`);
  const noise = key => `${old ? old[key].toFixed(1) + " → " : ""}${now[key].toFixed(1)} 段`;
  console.log(`  平均返回：有答案的 ${noise("some")}，没有答案的 ${noise("none")}`);
}
for (const [mode, rows] of Object.entries(results)) {
  console.log(`\n${mode}`); table(rows);
  if (args.includes("--miss")) for (const r of rows.filter(r => r.group !== "没有" && !r.found)) console.log(`  ✗ [${r.group}] ${r.question}  →  ${r.top.join("、") || "（空）"}`);
}
const label = option("label") ?? "latest";
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, label + ".json"), JSON.stringify({ version: VERSION + (args.includes("--holdout") ? "h" : ""), label, modes: results }, null, 1));
console.log(`\n${keys.length} 份资料，${cases.length} 个问题，结果保存在 ${path.join(out, label + ".json")}`);
