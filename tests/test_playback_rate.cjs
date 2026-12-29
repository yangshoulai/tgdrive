// 视频播放速度的记忆（web/src/playback-rate.ts）。运行：node --test tests/test_playback_rate.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/playback-rate.ts")], bundle: true, write: false, format: "cjs" });
const loaded = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(loaded, loaded.exports);
const { readRate, writeRate } = loaded.exports;
const memory = (data = {}) => ({ data, getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value; } });

test("记住上次的倍速，没有记录时为原速", () => {
  const store = memory();
  assert.equal(readRate(store), 1);
  for (const rate of [1.5, 0.25, 3, 1]) { writeRate(rate, store); assert.equal(readRate(store), rate); }
});

test("超出范围、损坏的记录与不可用的存储按原速处理", () => {
  const store = memory();
  writeRate(1.25, store);
  for (const rate of [0, 0.1, 16, NaN]) { writeRate(rate, store); assert.equal(readRate(store), 1.25); }
  for (const value of ["", "x", "0", "99", "null"]) assert.equal(readRate(memory({ "tessera:video-rate": value })), 1, value);
  const broken = { getItem() { throw new Error("不可用"); }, setItem() { throw new Error("不可用"); } };
  writeRate(2, broken); assert.equal(readRate(broken), 1);
});
