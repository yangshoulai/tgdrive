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
  // GPT 自带的引用标记：更新前保存的对话里还有，不能显示成乱码。
  assert.equal(kit.citationSource("两年\ue200cite\ue202kb:1a2b3c4d\ue202kb:deadbeef\ue201。"), "两年`kb:1a2b3c4d` `kb:deadbeef`。");
  assert.equal(kit.citationSource("见\ue200cite\ue202turn0search1\ue201此处"), "见此处");
  assert(!kit.isCitation("kb:1a2b3c4d5")); assert(!kit.isCitation("kb:XYZ")); assert(kit.isCitation(a));
});

test("复制时换成文件名与位置，没有保存过的编号去掉", () => {
  const known = new Map([["kb:1a2b3c4d", { id: "kb:1a2b3c4d", path: "工作/合同.pdf", etag: "e", page: 3 }]]);
  assert.equal(kit.citationPlain("两个月租金 `kb:1a2b3c4d`。", known), "两个月租金 （合同.pdf 第 3 页）。");
  assert.equal(kit.citationPlain("没有依据`kb:deadbeef`。", known), "没有依据。");
});

test("知识库按发送时的运行绑定，换库、撤销、修改范围和重放不会扩大授权", () => {
  const { KnowledgeRuns } = load("desktop/knowledge-runs.ts", {});
  const runs = new KnowledgeRuns();
  const a = { id: "a", folders: ["甲/"], exclude: ["甲/历史/"], access: "always" };
  const b = { ...a, id: "b", folders: ["乙/"], exclude: [] };
  runs.update([a]);
  const bind = runs.capture();
  runs.update([a, b]); bind("one");
  assert.deepEqual(runs.forRun("one").ids, ["a"]);
  runs.capture()("one");
  assert.deepEqual(runs.forRun("one").ids, ["a"], "补充消息不能扩大原运行");
  const pending = runs.forRun("one");
  runs.capture()("two");
  runs.update([b]); runs.update([a, { ...b }]);
  assert.throws(pending.check, /撤销/);
  assert.throws(() => runs.forRun("one"), /失效/);
  assert.deepEqual(runs.forRun("two").ids, ["b"]);
  runs.capture()("three"); runs.update([{ ...a, exclude: [] }, { ...b, access: "off" }]);
  assert.throws(() => runs.forRun("three"), /失效/);
  assert.throws(() => runs.forRun("unknown"), /失效/);
});

test("知识库过期版本不打开，识别进度和重试终止原因可见", async () => {
  const source = load("user/source-link.tsx", { "../api": { fileInfo: async () => ({ key:"合同.pdf", etag:"new" }) } });
  await assert.rejects(source.openSource({ open:()=>assert.fail("旧位置不应打开新文件") }, {path:"合同.pdf",etag:"old",page:7},true), /版本已变化/);
  const { unfinished } = load("desktop/index-info.tsx",{});
  const hint=unfinished([{analyzer:"ocr",state:"partial",completed:120,total:121,reason:"recognition",attempts:4,retryAt:null}]);
  assert.match(hint,/120 \/ 121/);assert.match(hint,/停止自动重试/);
  assert.match(unfinished([{analyzer:"text",state:"failed",reason:"network",attempts:1,retryAt:Date.now()+60000}]),/下载失败.*后重试/);
});

test("高亮保留全角字形与数字单位，排除词不标为命中",()=>{
  const {ranges,lead}=load("desktop/index-files.tsx",{});
  assert.deepEqual(ranges("编号ＡＢＣ１２，草稿","abc12 -草稿"),[{start:2,end:7}]);
  assert.deepEqual(ranges("支付违约\n金。","违约金"),[{start:2,end:6}]);
  assert.match(lead("资料目录第一章 付款约定\n第六条 逾期付款按日万分之五计算违约金。","违约金",9),/^….{0,12}违约金/u);
  assert.equal(lead("提前退租需支付两个月租金作为违约金，押金另行结算。","违约金"),"提前退租需支付两个月租金作为违约金，押金另行结算。");
});

test("片段只随发送时的运行传递，另一轮不能重用已撤销的授权",()=>{
  const {KnowledgeRuns}=load("desktop/knowledge-runs.ts",{});
  const runs=new KnowledgeRuns(),kb={id:"k",folders:["docs/"],exclude:[],access:"ask"};
  runs.update([kb]);
  const focus=[{key:"docs/a.txt",etag:"v",revision:"r",index:1,text:"合同条款"}];
  runs.capture(focus)("one");runs.capture()("two");
  assert.deepEqual(runs.forRun("one").focus,focus);
  assert.equal(runs.forRun("two").focus,undefined);
  runs.update([]);assert.throws(()=>runs.forRun("one"),/失效/);
});

test("回答依据只认本轮成功的工具引用，按版本去重，文件名和伪造编号不算正文", () => {
  const hit = { id:"kb:1234abcd",path:"资料/合同.pdf",etag:"a",page:3,libraries:["合同"] };
  const message = (...items)=>({role:"tool",status:"ok",event:{type:"citations",items}});
  const files=kit.turnSources([
    message(hit,{...hit,id:"kb:44444444",page:4},{...hit,id:"kb:55555555",etag:"b",nameOnly:true}),
    message({...hit,partial:true,libraries:undefined}),
    {...message({...hit,id:"kb:77777777",path:"无权限"}),status:"error"},
  ],"见 kb:1234abcd、kb:444444440、kb:55555555、kb:77777777");
  assert.equal(files.length,2);
  assert.deepEqual(files[0].cited.map(x=>x.page),[3]);
  assert.equal(files[0].all.length,2);
  assert.equal(files[1].cited.length,0);
  assert.deepEqual(files[0].libraries,["合同"]);
});

test("引用卡片：标出与结论最接近的一句，对不上时从头显示", () => {
  const { quoteFocus } = load("user/citation-quote.ts", {});
  const quote = "第三条 押金。乙方退租并结清费用后，甲方在七日内无息返还押金。\n第四条 违约。逾期支付租金的，按每日千分之三支付滞纳金；超过三十日的，甲方可以解除合同。";
  const found = quoteFocus(quote, "逾期付租金每天要付千分之三的滞纳金");
  assert.equal(found.hit, "逾期支付租金的，按每日千分之三支付滞纳金；");
  assert.ok(found.before.endsWith("第四条 违约。")); assert.ok(found.after.startsWith("超过三十日的"));
  assert.equal(quoteFocus(quote, "押金 7 天内退").hit, "", "只对上一个词时不标，免得标错");
  assert.deepEqual(quoteFocus(quote, "wholly unrelated").hit, "");
  const long = quoteFocus("开头。" + "无关内容".repeat(400) + "。保修期为三年。" + "结尾".repeat(300), "保修期是三年");
  assert.equal(long.hit, "保修期为三年。"); assert.ok(long.before.startsWith("…") && long.after.endsWith("…"));
  assert.ok((long.before + long.hit + long.after).length < 275);
  assert.deepEqual(quoteFocus("", "任意"), { before: "", hit: "", after: "" });
});

test("记住选用的知识库：范围或授权方式变过、已删除、改为不允许的都不恢复", () => {
  const { restoreChoice, choiceText } = load("desktop/knowledge.tsx", { react: {} });
  const a = { id: "a", folders: ["甲/"], exclude: [], access: "always" }, b = { id: "b", folders: ["乙/"], exclude: [], access: "ask" };
  const raw = choiceText(["a", "b", "没有这个"], true, [a, b]);
  assert.deepEqual(restoreChoice(raw, [a, b]), { ids: ["a", "b"], only: true });
  assert.deepEqual(restoreChoice(raw, [{ ...a, folders: ["甲/", "丙/"] }, b]), { ids: ["b"], only: true });
  assert.deepEqual(restoreChoice(raw, [{ ...a, access: "ask" }, { ...b, access: "off" }]), { ids: [], only: false });
  assert.deepEqual(restoreChoice(raw, []), { ids: [], only: false });
  for (const bad of [null, "", "x", "[]", "{\"items\":1}"]) assert.deepEqual(restoreChoice(bad, [a]), { ids: [], only: false });
});
