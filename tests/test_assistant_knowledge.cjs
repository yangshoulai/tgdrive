// 知识库引用：编号统一成逐个的行内代码，复制时换成文件名与位置，位置按格式区分说法。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require(path.join(__dirname, "../web/node_modules/typescript"));

function load(file, imports) {
  const source = fs.readFileSync(path.join(__dirname, "../web/src", file), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } });
  const module = { exports: {} };
  new Function("module", "exports", "require", "React", outputText)(module, module.exports, name => imports[name] ?? {}, {});
  return module.exports;
}
const link = load("user/source-link.tsx", {});
const kit = load("user/assistant-knowledge.tsx", { react: { createContext: value => value }, "./source-link": link });

test("位置的说法按格式区分", () => {
  assert.equal(link.placeLabel("a/合同.pdf", { page: 3 }), "第 3 页");
  assert.equal(link.placeLabel("a/手册.docx", { line: 4 }), "第 4 段");
  assert.equal(link.placeLabel("a/台账.xlsx", { page: 2 }), "第 2 个工作表");
  assert.equal(link.placeLabel("a/书.epub", { chapter: 5 }), "第 5 章");
  assert.equal(link.placeLabel("a/课.mp4", { second: 0 }), "0:00");
  assert.equal(link.placeLabel("a/图.png", {}), "");
});

test("漏写反引号、加括号或连写的编号都拆成单个", () => {
  const a = "kb:1a2b3c4d", b = "kb:0000ffff";
  for (const text of [`见 \`${a}\` \`${b}\`。`, `见 [${a}, ${b}]。`, `见 ${a}、${b}。`, `见 \`${a}, ${b}\`。`, `见 【${a}】 ${b}。`])
    assert.equal(kit.citationSource(text), `见 \`${a}\` \`${b}\`。`, text);
  assert.equal(kit.citationSource("没有引用 `code`"), "没有引用 `code`");
  assert(!kit.isCitation("kb:1a2b3c4d5")); assert(!kit.isCitation("kb:XYZ")); assert(kit.isCitation(a));
});

test("复制时换成文件名与位置，没有保存过的编号去掉", () => {
  const known = new Map([["kb:1a2b3c4d", { id: "kb:1a2b3c4d", path: "工作/合同.pdf", etag: "e", page: 3 }]]);
  assert.equal(kit.citationPlain("两个月租金 `kb:1a2b3c4d`。", known), "两个月租金 （合同.pdf 第 3 页）。");
  assert.equal(kit.citationPlain("没有依据`kb:deadbeef`。", known), "没有依据。");
});
