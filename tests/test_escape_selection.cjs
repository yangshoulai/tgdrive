// Esc 取消列表选择的让行规则（web/src/escape-selection.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/escape-selection.ts")], bundle: true, write: false, format: "cjs", platform: "node", external: ["react"] });
const loaded = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(loaded, loaded.exports, () => ({}));
const { escapeClears } = loaded.exports;
const clears = (event = {}, layer = null) => escapeClears({ key: "Escape", defaultPrevented: false, isComposing: false, repeat: false, target: null, ...event }, { querySelector: () => layer });

test("焦点在页面或行上时，Esc 取消选择", () => {
  assert.equal(clears(), true);
  assert.equal(clears({ target: { closest: () => null } }), true);
  assert.equal(clears({ key: "Enter" }), false);
});

test("输入框、组字、已被处理和长按时不取消", () => {
  assert.equal(clears({ target: { closest: () => ({}) } }), false);
  for (const state of ["defaultPrevented", "isComposing", "repeat"]) assert.equal(clears({ [state]: true }), false, state);
});

test("弹窗、菜单或命令面板打开时由它们先关闭", () => assert.equal(clears({}, {}), false));
