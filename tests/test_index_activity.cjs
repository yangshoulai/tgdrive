// 状态栏的索引与知识库进度（web/src/desktop/index-activity.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/desktop/index-activity.ts")], bundle: true, write: false, format: "cjs", platform: "node" });
const loaded = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(loaded, loaded.exports);
const { indexActivity } = loaded.exports;
const show = value => indexActivity({ policy: {}, busy: true, ...value })?.label;

test("按阶段说明正在做什么，知识库阶段打开知识库", () => {
  assert.equal(show({ mode: "full", built: false, progress: { scanned: 1234 } }), "建立索引 1,234 项");
  assert.equal(show({ mode: "full", built: true, work: { done: 45, total: 100 } }), "核对索引 45%");
  assert.equal(show({ mode: "full", progress: { scanned: 20, trial: true } }), "试跑索引 20 项");
  assert.equal(show({ mode: "delta", progress: { scanned: 500 } }), "更新索引");
  assert.equal(show({ mode: "delta", reading: { done: 1200, total: 3800 } }), "读取长文档 1,200 / 3,800 页");
  assert.deepEqual(indexActivity({ policy: {}, busy: true, mode: "meaning", work: { done: 3, total: 12 } }), { label: "更新知识库 25%", section: "knowledge" });
});

test("旧外壳没有进度字段时只写阶段，做完之前不显示 100%", () => {
  assert.equal(show({ mode: "meaning" }), "更新知识库");
  assert.equal(show({ mode: "full" }), "核对索引");
  assert.equal(show({ mode: "full", built: true, work: { done: 130, total: 100 } }), "核对索引 99%");
});

test("没有运行时不占位置，只有空间不足需要提醒", () => {
  assert.equal(indexActivity({}), null);
  for (const message of ["", "扫描完成", "已暂停", "等待联网"]) assert.equal(show({ busy: false, message }), undefined);
  assert.deepEqual(indexActivity({ policy: {}, busy: false, message: "空间不足，已暂停" }), { label: "索引空间不足", section: "index", warning: true });
});
