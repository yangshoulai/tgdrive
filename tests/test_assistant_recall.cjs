// 助手输入框用上下方向键取回发过的消息（web/src/user/assistant-recall.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname, "..");
const { buildSync } = require(path.join(root, "web/node_modules/esbuild"));
const bundle = buildSync({ entryPoints: [path.join(root, "web/src/user/assistant-recall.ts")], bundle: true, write: false, format: "cjs" });
const loaded = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(loaded, loaded.exports);
const { recall, recallEntries } = loaded.exports;
const walk = (entries, draft) => { let state = null, text = draft; return { get text() { return text; }, type(value) { text = value; }, go(direction) { const next = recall(entries, state, text, direction); if (!next) return false; ({ state, text } = next); return true; } }; };

test("向上逐条往前，向下回到正在写的内容", () => {
  const box = walk(["一", "二", "三"], "草稿");
  assert.equal(box.go("down"), false); for (const value of ["三", "二", "一"]) { assert.ok(box.go("up")); assert.equal(box.text, value); }
  assert.equal(box.go("up"), false); assert.equal(box.text, "一");
  for (const value of ["二", "三", "草稿"]) { assert.ok(box.go("down")); assert.equal(box.text, value); } assert.equal(box.go("down"), false);
});

test("改过取回的内容后按新草稿处理，不会丢", () => {
  const box = walk(["一", "二"], ""); box.go("up"); box.type("二，改过"); assert.equal(box.go("down"), false);
  box.go("up"); assert.equal(box.text, "二"); box.go("down"); assert.equal(box.text, "二，改过");
});

test("没有历史时不接管；跳过空白、连续重复和与当前相同的", () => {
  assert.equal(recall([], null, "", "up"), null);
  assert.deepEqual(recallEntries(["一", "一", " ", null, "二", "一"]), ["一", "二", "一"]);
  assert.equal(recall(["一", "二"], null, "二", "up").text, "一");
});
