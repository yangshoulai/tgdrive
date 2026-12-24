// 播放位置、阅读位置等本机记录按账号分开（web/src/local-records.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/local-records.ts")], bundle: true, write: false, format: "cjs", platform: "node" });
const loaded = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(loaded, loaded.exports);
const { claimRecords, recordKey } = loaded.exports;
const memory = data => ({ data, getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value; } });
const KEY = "tessera:media-position";

test("旧记录归给第一个登录的账号，之后的账号看不到", () => {
  const storage = memory({ [KEY]: JSON.stringify({ aa: 1, "3:bb": 2 }) });
  claimRecords(3, storage); claimRecords(4, storage);
  assert.deepEqual(JSON.parse(storage.data[KEY]), { "3:aa": 1, "3:bb": 2 });
  assert.notEqual(recordKey(3, "aa"), recordKey(4, "aa"));
});

test("已有带账号的记录时以它为准；内容损坏时不报错", () => {
  const storage = memory({ [KEY]: JSON.stringify({ "3:aa": 9, aa: 1 }), "tessera:epub-position": "{坏" });
  claimRecords(3, storage);
  assert.deepEqual(JSON.parse(storage.data[KEY]), { "3:aa": 9 });
});
