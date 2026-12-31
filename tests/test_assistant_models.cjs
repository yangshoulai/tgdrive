// 模型选择器按显示名称排序；复制渠道时的默认名称；各处选择模型的界面都用同一个排序。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require(path.join(__dirname, "../web/node_modules/typescript"));

const read = file => fs.readFileSync(path.join(__dirname, "../web/src", file), "utf8");
const module_ = { exports: {} };
new Function("module", "exports", ts.transpileModule(read("assistant-models.ts"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(module_, module_.exports);
const { sortModels, copyName } = module_.exports;

test("按显示名称排序：没有显示名用模型 ID，不分大小写，数字按大小，同名按渠道", () => {
  const list = [
    { id: 1, model: "z-id", display_name: "qwen 10", channel_name: "甲" }, { id: 2, model: "a-id", display_name: "Qwen 9", channel_name: "甲" },
    { id: 3, model: "deepseek-chat", display_name: null, channel_name: "甲" }, { id: 4, model: "x", display_name: "Claude", channel_name: "B" },
    { id: 5, model: "y", display_name: "claude", channel_name: "A" },
  ];
  const before = list.map(item => item.id);
  assert.deepEqual(sortModels(list).map(item => item.id), [5, 4, 3, 2, 1]);
  assert.deepEqual(list.map(item => item.id), before, "不改动原来的列表：没有默认模型时仍取服务端排在最前的");
});

test("副本名称不重复、不超过长度", () => {
  assert.equal(copyName("DeepSeek", ["DeepSeek"]), "DeepSeek 副本");
  assert.equal(copyName("DeepSeek", ["DeepSeek", "DeepSeek 副本"]), "DeepSeek 副本 2");
  assert.equal(copyName("DeepSeek 副本", ["DeepSeek", "DeepSeek 副本"]), "DeepSeek 副本 2");
  const long = copyName("长".repeat(40), []);
  assert.equal(long.length, 40);
  assert.ok(long.endsWith(" 副本"));
});

test("选择模型的界面都按显示名称排序", () => {
  assert.match(read("user/assistant.tsx"), /sortModels\(config\.models\)\.map/);
  assert.match(read("user/subtitle-translate.tsx"), /sortModels\(options\.models\)\.map/);
  assert.match(read("admin/assistant/tools.tsx"), /sortModels\(tool\.image_models!\)/);
});
