// 运行：node --test tests/test_video_fragments.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));
const result = buildSync({ entryPoints: [path.join(__dirname, "../web/src/video-fragments.ts")], bundle: true, write: false, format: "cjs" });
const module_ = { exports: {} };
new Function("module", "exports", result.outputFiles[0].text)(module_, module_.exports);
const { planFragmentedPrefix, describeLayout, MOOV_LIMIT } = module_.exports;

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
  // moov 没读全：先读完再判断，读完后是普通 MP4。
  const partial = planFragmentedPrefix(moovAtStart.subarray(0, 100), moovAtStart.length);
  assert.equal(partial.fragmented, false);
  assert.equal(partial.undecided, true);
  assert.equal(partial.need, Buffer.concat([box("ftyp", 16), box("moov", box("mvhd", 100), box("trak", 200))]).length + 16);
  assert.equal(planFragmentedPrefix(new Uint8Array([0, 0, 0, 3, 1, 2, 3, 4, 5]), 9).fragmented, false);
});

test("moov 比开头这段大的分段 MP4：读完 moov 再判断（有 mvex，或没有 mvex 但后面紧跟 moof）", () => {
  const fragment = [box("moof", 64), box("mdat", 1000)];
  const big = file(box("ftyp", 16), box("moov", box("mvhd", 100), box("free", 900 * 1024), box("mvex", box("trex", 24))), ...fragment, ...fragment);
  const head = planFragmentedPrefix(big.subarray(0, 256 * 1024), big.length);
  assert.equal(head.undecided, true);
  assert.ok(head.need > 900 * 1024 && head.need <= big.length);
  const whole = planFragmentedPrefix(big, big.length);
  assert.equal(whole.fragmented, true);
  assert.equal(whole.cut, big.length);
  assert.match(describeLayout(big, big.length), /^ftyp 24B, moov 900K\(mvex\), moof 72B, mdat 1008B/);

  // moov 没有 mvex：跳过 free 后是 moof 算分段文件；是 mdat 就是普通 MP4。
  const noMvex = file(box("ftyp", 16), box("moov", box("mvhd", 100)), box("free", 10), ...fragment);
  assert.equal(planFragmentedPrefix(noMvex, noMvex.length).fragmented, true);
  const plain = file(box("ftyp", 16), box("moov", box("mvhd", 100)), box("free", 10), box("mdat", 1000));
  assert.equal(planFragmentedPrefix(plain, plain.length).fragmented, false);
  // 只读到 moov 结尾、还看不到后面的 box 头：再读 16 字节。
  const moovOnly = Buffer.concat([box("ftyp", 16), box("moov", box("mvhd", 100))]).length;
  assert.deepEqual(planFragmentedPrefix(noMvex.subarray(0, moovOnly), noMvex.length), { fragmented: false, cut: 0, need: moovOnly + 16, undecided: true });
});

test("超大的 moov 不读完，直接交给浏览器", () => {
  const head = Buffer.concat([box("ftyp", 16), Buffer.from([0, 0, 0, 0]), Buffer.from("moov")]);
  head.writeUInt32BE(MOOV_LIMIT * 2, 24);
  assert.equal(planFragmentedPrefix(new Uint8Array(head), MOOV_LIMIT * 3).undecided, undefined);
  assert.equal(planFragmentedPrefix(new Uint8Array(head), MOOV_LIMIT * 3).fragmented, false);
});
