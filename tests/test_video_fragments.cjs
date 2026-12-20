// 运行：node --test tests/test_video_fragments.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));
const result = buildSync({ entryPoints: [path.join(__dirname, "../web/src/video-fragments.ts")], bundle: true, write: false, format: "cjs" });
const module_ = { exports: {} };
new Function("module", "exports", result.outputFiles[0].text)(module_, module_.exports);
const { planFragmentedPrefix } = module_.exports;

const box = (type, ...children) => {
  const body = Buffer.concat(children.map(child => typeof child === "number" ? Buffer.alloc(child) : child));
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const file = (...boxes) => new Uint8Array(Buffer.concat(boxes));

test("cuts a fragmented MP4 after the last complete moof and mdat pair", () => {
  const head = [box("ftyp", 16), box("moov", box("mvhd", 100), box("trak", 200), box("mvex", box("trex", 24)))];
  const fragment = [box("moof", 64), box("mdat", 1000)];
  const data = file(...head, ...fragment, ...fragment);
  const firstEnd = Buffer.concat([...head, ...fragment]).length;
  assert.deepEqual(planFragmentedPrefix(data, data.length), { fragmented: true, cut: data.length, need: data.length });
  // 只读到第二段中间：截到第一段末尾，需要继续读到第二段的 mdat 结尾。
  const partial = data.subarray(0, firstEnd + 100);
  assert.deepEqual(planFragmentedPrefix(partial, data.length), { fragmented: true, cut: firstEnd, need: firstEnd + 72 + 1008 });
  // 第一段的 mdat 还没读完：还不能截，need 指向它的结尾。
  const early = data.subarray(0, firstEnd - 10);
  assert.deepEqual(planFragmentedPrefix(early, data.length), { fragmented: true, cut: 0, need: firstEnd });
});

test("leaves ordinary MP4 files to the browser", () => {
  const moovAtEnd = file(box("ftyp", 16), box("mdat", 5000), box("moov", box("mvhd", 100)));
  assert.equal(planFragmentedPrefix(moovAtEnd, moovAtEnd.length).fragmented, false);
  const moovAtStart = file(box("ftyp", 16), box("moov", box("mvhd", 100), box("trak", 200)), box("mdat", 5000));
  assert.equal(planFragmentedPrefix(moovAtStart, moovAtStart.length).fragmented, false);
  // moov 没读全（很大的普通索引）：不当成分段文件。
  assert.equal(planFragmentedPrefix(moovAtStart.subarray(0, 100), moovAtStart.length).fragmented, false);
  assert.equal(planFragmentedPrefix(new Uint8Array([0, 0, 0, 3, 1, 2, 3, 4, 5]), 9).fragmented, false);
});
