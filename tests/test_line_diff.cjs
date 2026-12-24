// 冲突对比的逐行差异（web/src/desktop/line-diff.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/desktop/line-diff.ts")], bundle: true, write: false, format: "cjs", platform: "node" });
const loaded = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(loaded, loaded.exports);
const { diffLines, hunks } = loaded.exports;
const show = (a, b) => diffLines(a, b).map(line => (line.kind === "removed" ? "-" : line.kind === "added" ? "+" : " ") + line.text);

test("改动一行、增加、删除，换行符不同不算差异", () => {
  assert.deepEqual(show("一\n二\n三\n", "一\r\n贰\r\n三"), [" 一", "-二", "+贰", " 三"]);
  assert.deepEqual(show("", "一"), ["+一"]); assert.deepEqual(show("一", ""), ["-一"]); assert.deepEqual(show("", ""), []); assert.deepEqual(hunks(diffLines("一\n二", "一\r\n二\r\n")), []);
});

test("随机文本：左右两份都能还原，行号正确，改动数最少", () => {
  let seed = 7; const pick = n => (seed = seed * 1103515245 + 12345 & 0x7fffffff) % n;
  for (let round = 0; round < 400; round++) {
    const make = () => Array.from({ length: pick(12) + 1 }, () => "abc"[pick(3)]), a = make(), b = make(), lines = diffLines(a.join("\n"), b.join("\n"));
    assert.deepEqual(lines.filter(line => line.kind !== "added").map(line => line.text), a); assert.deepEqual(lines.filter(line => line.kind !== "removed").map(line => line.text), b);
    for (const line of lines) { if (line.left) assert.equal(a[line.left - 1], line.text); if (line.right) assert.equal(b[line.right - 1], line.text); }
    const best = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) best[i][j] = a[i - 1] === b[j - 1] ? best[i - 1][j - 1] + 1 : Math.max(best[i - 1][j], best[i][j - 1]);
    assert.equal(lines.filter(line => line.kind === "same").length, best[a.length][b.length]);
  }
});

test("只显示改动附近的行；完全不同的大文件也能很快算完", () => {
  const long = Array.from({ length: 1000 }, (_, i) => `行${i}`), changed = [...long]; changed[100] = "改"; changed[500] = "改";
  const parts = hunks(diffLines(long.join("\n"), changed.join("\n"))); assert.equal(parts.length, 2); assert.equal(parts[0].skipped, 97); assert.equal(parts[0].lines.length, 8);
  const start = Date.now(); diffLines(Array.from({ length: 20000 }, (_, i) => "a" + i).join("\n"), Array.from({ length: 20000 }, (_, i) => "b" + i).join("\n")); assert.ok(Date.now() - start < 2000);
});
