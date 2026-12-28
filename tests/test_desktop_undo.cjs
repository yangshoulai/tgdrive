// 桌面端文件操作的撤销（web/src/desktop/undo.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
globalThis.window ??= { setTimeout, clearTimeout, dispatchEvent: () => true, addEventListener: () => undefined };
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/desktop/undo.ts")], bundle: true, write: false, format: "cjs", platform: "node", loader: { ".png": "dataurl", ".svg": "dataurl" } });
const loaded = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(loaded, loaded.exports);
const { changeCount, movedChange, undoChange } = loaded.exports;
const entry = value => ({ title: "移动", time: 0, items: [], ...value });

/** 记录请求并按路径给出回应。 */
function server(t, reply) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push([String(url), body]);
    return new Response(JSON.stringify(reply(String(url), body)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}
const moved = (_, body) => ({ moved: body.items.length, skipped: 0, results: body.items.map(item => ({ from: item.from, to: item.to, moved: true })) });

test("只记录真正移动了的项目；并入已有同名文件夹的不能撤销", () => {
  const change = movedChange("移动", [{ key: "a.txt", etag: "1" }, { key: "b.txt", etag: "2" }, { key: "夹/" }, { key: "并入/" }], [
    { from: "a.txt", to: "目标/a.txt", moved: true }, { from: "b.txt", to: null, moved: false, skipped: true },
    { from: "夹/", to: "目标/夹/", moved: true }, { from: "并入/", to: "目标/并入/", moved: true, merged: true }]);
  assert.deepEqual(change.items, [{ from: "a.txt", to: "目标/a.txt", etag: "1" }]);
  assert.deepEqual(change.folders, [{ from: "夹/", to: "目标/夹/" }]);
  assert.equal(changeCount(change), 2);
  assert.equal(movedChange("移动", [{ key: "a" }], []), null);
});

test("普通文件按版本移回；没能移回的留在记录里", async t => {
  const calls = server(t, (_, body) => ({ moved: 1, skipped: 0, results: body.items.map((item, index) => index ? { from: item.from, to: null, moved: false, error: "已变化" } : { from: item.from, to: item.to, moved: true }) }));
  const { message, rest } = await undoChange(entry({ items: [{ from: "a", to: "夹/a", etag: "1" }, { from: "b", to: "夹/b", etag: "2" }] }));
  assert.deepEqual(calls[0][1].items, [{ from: "夹/a", to: "a", etag: "1" }, { from: "夹/b", to: "b", etag: "2" }]);
  assert.match(message, /1 项，跳过 1 项/);
  assert.deepEqual(rest.items, [{ from: "b", to: "夹/b", etag: "2" }]);
});

test("文件夹与私密空间移回时遇到同名就跳过，不覆盖", async t => {
  const calls = server(t, moved);
  await undoChange(entry({ folders: [{ from: "夹/", to: "目标/夹/" }] }));
  await undoChange(entry({ items: [{ from: ".tgdrive/private/a", to: ".tgdrive/private/夹/a", etag: "1" }] }));
  assert.deepEqual(calls.map(call => call[1].conflict), ["skip", "skip"]);
});

test("全部没能移回时报错并说明没有覆盖", async t => {
  server(t, (_, body) => ({ moved: 0, skipped: 1, results: body.items.map(item => ({ from: item.from, to: null, moved: false, skipped: true })) }));
  await assert.rejects(undoChange(entry({ items: [{ from: "a", to: "b", etag: "1" }] })), /未覆盖同名文件/);
});

test("私密空间的删除从私密回收站还原；同一次操作只撤销一次", async t => {
  const calls = server(t, () => ({ restored: 1 }));
  const change = entry({ trash: ["7"], root: ".tgdrive/private/" });
  assert.match((await undoChange(change)).message, /还原 1 项/);
  assert.match(calls[0][0], /private/);
  assert.match((await undoChange(change)).message, /已经撤销/);
  assert.equal(calls.length, 1);
});
