const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const ts = require("../web/node_modules/typescript");

const source = fs.readFileSync("web/src/desktop/native.ts", "utf8");
const start = source.indexOf("export function previewQueue");
const end = source.indexOf("export type ImagePayload", start);
const body = source.slice(start, end).replace("export function", "function");
const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const previewQueue = Function(`${compiled}; return previewQueue;`)();
const file = key => ({ key, content_type: "audio/mpeg", etag: key, size: 1 });

test("长播放队列保留 20000 项并包含当前文件", () => {
  const files = Array.from({ length: 20001 }, (_, index) => file(`music/${String(index).padStart(5, "0")}.mp3`));
  const current = files.at(-1);
  const queue = previewQueue(files, current, item => item.content_type === "audio/mpeg");
  assert.equal(queue.length, 20000);
  assert.equal(queue.at(-1).key, current.key);
  assert.equal(new Set(queue.map(item => item.key)).size, queue.length);
});

test("刷新列表后当前文件不在列表中时仍保留当前文件", () => {
  const current = file("music/current.mp3");
  const queue = previewQueue([file("music/a.mp3"), file("music/b.mp3")], current, item => item.content_type === "audio/mpeg");
  assert.equal(queue[0].key, current.key);
  assert.deepEqual(queue.slice(1).map(item => item.key), ["music/a.mp3", "music/b.mp3"]);
});
