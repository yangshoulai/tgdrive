// 图片文字识别（PP-OCR）与语音识别（SenseVoice）：断句、解码、换引擎的规则，以及装有模型时的真实识别。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { characters, decodeText, order, recognize, regions } from "../dist/indexing/ocr.js";
import { Cutter, FEATURES, STEP, VAD_FRAME, decodeSpeech, features, metadata, phrases, vocabulary } from "../dist/indexing/speech.js";
import { inMemory, readAudio } from "../dist/indexing/media.js";
import { Catalog, visibleAnalyzers } from "../dist/indexing/catalog.js";

const desktop = path.resolve(import.meta.dirname, "..");
const ffmpeg = [path.join(desktop, "vendor/ffmpeg", `${process.platform === "darwin" ? "mac" : "win"}-${process.arch}`, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg")].find(f => fs.existsSync(f));

test("字表：引号、转义与首尾的空白、空格", () => {
  assert.deepEqual(characters("PostProcess:\n  character_dict:\n  - 一\n  - '0'\n  - ''''\n  - \"\\U0001F600\"\n  - \\\nOther: 1\n"), ["", "一", "0", "'", "😀", "\\", " "]);
  assert.throws(() => characters("nothing"));
});

test("从概率图找出横排、竖排和倾斜的文字，忽略噪点", () => {
  const w = 200, h = 160, map = new Float32Array(w * h);
  const fill = (test, v = 0.9) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (test(x, y)) map[y * w + x] = v; };
  fill((x, y) => x >= 20 && x < 120 && y >= 10 && y < 20);
  fill((x, y) => x >= 160 && x < 170 && y >= 20 && y < 120);
  fill((x, y) => { const p = (x - 70) * Math.cos(.3) + (y - 90) * Math.sin(.3), q = -(x - 70) * Math.sin(.3) + (y - 90) * Math.cos(.3); return Math.abs(p) < 40 && Math.abs(q) < 5; });
  fill((x, y) => x === 5 && y === 150);
  fill((x, y) => x > 20 && x < 60 && y > 140 && y < 150, 0.4); // 把握不够
  const found = regions(map, w, h);
  assert.equal(found.length, 3);
  const [flat, tall, slanted] = found;
  assert.ok(flat.ux > 0.99 && flat.w > 100 && flat.w < 130 && flat.h > 15 && flat.h < 30);
  assert.ok(tall.h > 100 && tall.w < 30 && tall.ux > 0.99, "竖长的区域方向仍朝右，由高宽比判断");
  assert.ok(Math.abs(Math.atan2(slanted.uy, slanted.ux) - .3) < .05);
});

test("CTC 解码：合并重复，空白隔开的重复保留", () => {
  const words = ["", "a", "b", " "], path = [1, 1, 0, 1, 2, 2, 0], data = new Float32Array(path.length * 4);
  path.forEach((c, t) => data[t * 4 + c] = .9);
  const out = decodeText(data, 0, path.length, 4, words);
  assert.equal(out.text, "aab"); assert.ok(Math.abs(out.confidence - .9) < 1e-6);
});

test("阅读顺序：同一行从左到右；倒着的图反过来", () => {
  const line = (text, x, y) => ({ text, x, y, w: .2, h: .05, confidence: 1 });
  const lines = [line("d", .6, .3), line("b", .5, .11), line("c", .1, .3), line("a", .1, .1)];
  assert.equal(order(lines).map(l => l.text).join(""), "abcd");
  assert.equal(order(lines, true).map(l => l.text).join(""), "dcba");
});

test("倒着拍的行转 180° 再读，只重读把握不大的", async () => {
  const image = { width: 640, height: 320, data: new Uint8Array(640 * 320 * 4).fill(255) };
  // 上半部分左侧涂黑：正着读时黑在左，倒过来在右。
  for (let y = 40; y < 80; y++) for (let x = 100; x < 200; x++) image.data.fill(0, (y * 640 + x) * 4, (y * 640 + x) * 4 + 3);
  const detect = async (_d, [, , h, w]) => { const map = new Float32Array(w * h); for (let y = 48; y < 72; y++) for (let x = 100; x < 500; x++) map[y * w + x] = .9; return { data: map, dims: [1, 1, h, w] }; };
  let reads = 0;
  const read = async (data, [n, , h, w]) => {
    reads++;
    const upsideDown = data[(h / 2 | 0) * w + 60] > 0; // 左侧是白的
    const out = new Float32Array(n * 2 * 3); out[upsideDown ? 1 : 2] = upsideDown ? .95 : .55; out[3] = 1;
    return { data: out, dims: [n, 2, 3] };
  };
  const [line] = await recognize(image, detect, read, ["", "正", "倒"]);
  assert.equal(line.text, "正"); assert.equal(reads, 2);
  assert.ok(line.x > .1 && line.x < .2 && line.y > .05 && line.w > .6 && line.w < .75);
});

test("长截图分段找文字：每行恰好一次，坐标对应整张图；很长的行单独识别", async () => {
  const W = 300, H = 3000, image = { width: W, height: H, data: new Uint8Array(W * H * 4).fill(255) }, rows = [];
  // 每行一条黑带，亮度编码行号，由假的检测和识别还原。
  for (let i = 0, y = 20; y + 20 < H; y += 47, i++) { rows.push(y); for (let k = y; k < y + 20; k++) image.data.fill(i * 3, (k * W + 30) * 4, (k * W + 270) * 4); }
  let tiles = 0;
  const detect = async (data, [, , h, w]) => { tiles++; const map = new Float32Array(w * h); for (let i = 0; i < w * h; i++) if (data[i] < 1.9) map[i] = .9; return { data: map, dims: [1, 1, h, w] }; };
  const seen = [], read = async (data, [n, , h, w]) => { for (let i = 0; i < n; i++) seen.push(Math.round((data[i * 3 * h * w + (h / 2 | 0) * w + 40] + 1) * 127.5 / 3)); const out = new Float32Array(n * 2); for (let i = 0; i < n; i++) out[i * 2 + 1] = .9; return { data: out, dims: [n, 1, 2] }; };
  const lines = await recognize(image, detect, read, ["", "字"]);
  assert.ok(tiles > 3); assert.equal(lines.length, rows.length);
  assert.deepEqual([...seen].sort((a, b) => a - b), rows.map((_, i) => i));
  lines.forEach((l, i) => assert.ok(Math.abs((l.y + l.h / 2) * H - rows[i] - 10) < 6, "第 " + i + " 行"));
});

test("断句：半秒停顿分段，过长时在停顿处断开，静音不产生片段", () => {
  const clips = [], cutter = new Cutter(c => clips.push(c)), seconds = VAD_FRAME / 16000;
  const say = (n, voice) => { for (let t = 0; t < n; t += seconds) cutter.push(new Float32Array(VAD_FRAME), voice); };
  say(3, 0); say(2, .9); say(.3, .1); say(2, .9); say(1, 0); say(15, .9); say(.3, 0); say(30, .9); say(5, 0); cutter.end();
  assert.ok(Math.abs(clips[0].second - 2.8) < .1 && Math.abs(clips[0].samples.length / 16000 - 4.7) < .2, "短停顿不断开，前后各留一点");
  assert.ok(clips.every(c => c.samples.length / 16000 <= 20.5));
  assert.ok(Math.abs(clips[1].samples.length / 16000 - 15.4) < .3, "超过 20 秒时在最近的停顿断开");
  const total = clips.slice(1).reduce((n, c) => n + c.samples.length / 16000, 0);
  assert.ok(total > 45 && total < 47.5, "没有漏掉或重复：" + total);
});

test("语音解码：句子按标点和停顿分开，时间对应；没有人声时为空", () => {
  const words = vocabulary("<unk> 0\n<|zh|> 1\n<|nospeech|> 2\n<|x|> 3\n你好 4\n。 5\n▁the 6\ns 7\n▁cat 8\n");
  const run = path => { const data = new Float32Array(path.length * 9); path.forEach((c, t) => data[t * 9 + c] = 1); return decodeSpeech(data, path.length, 9, words); };
  const out = run([1, 3, 3, 3, 0, 4, 4, 0, 5, 0, 6, 7, 8, ...Array(30).fill(0), 4]);
  assert.equal(out.language, "zh");
  const lines = phrases(out.items, 10);
  assert.deepEqual(lines.map(l => l.text), ["你好。", "thes cat", "你好"]);
  assert.ok(Math.abs(lines[0].second - (10 + STEP)) < 1e-9 && lines[2].second > lines[1].second + 1.5);
  assert.deepEqual(run([2, 3, 3, 3, 4]).items, []);
});

test("声学特征：长度与频率位置", () => {
  const one = { shift: new Float32Array(FEATURES), scale: new Float32Array(FEATURES).fill(1) };
  const tone = hz => features(Float32Array.from({ length: 16000 }, (_, i) => .5 * Math.sin(2 * Math.PI * hz * i / 16000)), one);
  const peak = ({ data }) => { const at = FEATURES * 5; let best = 0; for (let i = 0; i < 80; i++) if (data[at + i] > data[at + best]) best = i; return best; };
  assert.equal(tone(1000).steps, 17);
  assert.ok(peak(tone(300)) < peak(tone(1000)) && peak(tone(1000)) < peak(tone(4000)));
  assert.equal(features(new Float32Array(100), one).steps, 0);
  const field = (k, v) => Buffer.concat([Buffer.from([10, k.length]), Buffer.from(k), Buffer.from([18, v.length & 127 | 128, v.length >> 7]), Buffer.from(v)]);
  assert.equal(metadata(Buffer.concat([Buffer.from("xx"), field("neg_mean", "1,2" + " ".repeat(200))]), "neg_mean").trim(), "1,2");
});

test("音频解码：时长准确，按块读取；没有音轨、播放让路和取消", async t => {
  if (!ffmpeg) return t.skip("没有随附的 FFmpeg");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-audio-"));
  try {
    const make = (name, ...args) => { execFileSync(ffmpeg, ["-v", "error", ...args, path.join(dir, name)]); return inMemory(fs.readFileSync(path.join(dir, name))); };
    const signal = new AbortController().signal, tone = make("a.m4a", "-f", "lavfi", "-i", "sine=440:duration=12", "-ac", "2", "-ar", "44100");
    let n = 0;
    const done = await readAudio({ ffmpeg, copy: tone, signal }, async s => { n += s.length; });
    assert.ok(done && done.complete && done.heard === n && Math.abs(n / 16000 - 12) < .2);
    const mute = await readAudio({ ffmpeg, copy: make("v.mp4", "-f", "lavfi", "-i", "color=red:s=64x64:d=1"), signal }, async () => assert.fail());
    assert.equal(mute.heard, 0); assert.equal(mute.complete, false); assert.equal(typeof mute.code, "number");
    let busy = false;
    assert.equal(await readAudio({ ffmpeg, copy: tone, signal, busy: () => busy }, async () => { busy = true; }), false);
    const stop = new AbortController();
    await assert.rejects(readAudio({ ffmpeg, copy: tone, signal: stop.signal }, async () => stop.abort()));
    await assert.rejects(readAudio({ ffmpeg, copy: tone, signal }, async () => { throw new Error("模型出错"); }), /模型出错/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("装上识别模型后重做系统识别的结果，期间旧结果可用；卸载后保留新结果", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-engine-")), db = new Catalog(path.join(dir, "i.sqlite"), randomBytes(32));
  try {
    const p = { roots: ["a/"], exclude: [], kinds: ["image", "audio", "video"], threads: 2, cap: 512, assets: true, ocr: true, speech: true, offline: false, battery: false };
    const file = (key, kind, more) => ({ key, etag: "e", size: 9, kind, source: "s:" + key, media: {}, assets: [], ...more });
    const talk = file("a/会议.mp3", "audio"), find = async q => (await db.search(p, { q }, null, () => false)).results.length;
    db.record(p, talk, "1", { speech: { state: "ready", parts: [{ text: "旧引擎听写", second: 1 }] } });
    assert.deepEqual(db.plan(p, talk, false), []);
    db.engines = { speech: "new" };
    assert.deepEqual(db.plan(p, talk, false), ["speech"]);
    // 等本机内容：旧结果继续可搜，状态仍是已完成，但会继续等待。
    db.record(p, talk, "1", { speech: { state: "waiting" } });
    assert.equal(await find("旧引擎"), 1); assert.equal(db.lookup(talk.key).state, "ready");
    assert.equal(db.pendingFiles(0).length, 1);
    // 新引擎处理不了：保留旧结果，不再重复尝试。
    db.record(p, talk, "1", { speech: { state: "unsupported", engine: "new" } });
    assert.equal(await find("旧引擎"), 1); assert.deepEqual(db.plan(p, talk, false), []); assert.equal(db.pendingFiles(0).length, 0);
    db.engines = { speech: "newer" };
    db.record(p, talk, "1", { speech: { state: "ready", engine: "newer", parts: [{ text: "新引擎转写", second: 1 }] } });
    assert.equal(await find("旧引擎"), 0); assert.equal(await find("新引擎"), 1);
    db.engines = {};
    assert.deepEqual(db.plan(p, talk, false), [], "卸载模型不重做");
    // Windows 没装模型：标为待安装，装上后补做。
    const shot = file("a/图.png", "image"), only = { ...p, kinds: ["image"] };
    db.record(only, shot, "1", { clip: { state: "model" }, ocr: { state: "model" } });
    assert.equal(db.lookup(shot.key).state, "model");
    assert.deepEqual(db.plan(only, shot, false), []); assert.deepEqual(db.plan(only, shot, true), ["clip"]);
    db.engines = { ocr: "x" };
    assert.deepEqual(db.plan(only, shot, false), ["ocr"]);
    // 卸载时正在识别：记着旧引擎但标为待安装，重新安装后要补做。
    db.engines = { ocr: "x" }; db.record(only, shot, "1", { ocr: { state: "model", engine: "x" } });
    assert.deepEqual(db.plan(only, shot, false), ["ocr"]);
    // 有字幕或歌词的不再转写，没有的影片要转写。
    db.engines = { speech: "x" };
    assert.deepEqual(db.plan(p, file("a/片.mp4", "video"), false), ["speech"]);
    assert.deepEqual(db.plan(p, file("a/片.mkv", "video", { tracks: [0] }), false), ["tracks"]);
    assert.deepEqual(db.plan(p, file("a/歌.mp3", "audio", { assets: [{ id: "embedded", kind: "lyrics", size: 0, etag: "e" }] }), false), ["assets"]);
    assert.ok(visibleAnalyzers(p).has("speech"));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// 真实模型约 270 MB，日常测试不下载：先运行 node scripts/fetch-models.mjs <目录>，再把 TESSERA_MODELS 指向含有 pp-ocr-v6-small 与 sense-voice-small-q8 的目录后运行。
// 构建流程设置 TESSERA_MODELS_REQUIRED：这时缺少模型算失败，不能悄悄跳过。
const models = process.env.TESSERA_MODELS ?? "";
const missing = (t, why) => { assert.ok(!process.env.TESSERA_MODELS_REQUIRED, why); t.skip(why); };
test("真实模型：识别界面截图，倒过来也能读", async t => {
  if (!ffmpeg || !fs.existsSync(path.join(models, "pp-ocr-v6-small", "det.onnx"))) return missing(t, "没有指定模型目录");
  const { Encoder } = await import("../dist/indexing/inference.js"), encoder = new Encoder({ clip: "", ocr: path.join(models, "pp-ocr-v6-small") }, 4);
  const load = (name, filter = "null") => {
    const file = path.join(desktop, "..", "docs", "screenshots", name), head = fs.readFileSync(file).subarray(16, 24);
    const data = execFileSync(ffmpeg, ["-v", "error", "-i", file, "-vf", filter, "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 2 ** 28 });
    return { data: new Uint8Array(data), width: head.readUInt32BE(0), height: head.readUInt32BE(4) };
  };
  for (const [name, expected] of [["files.png", ["Tessera", "我的空间"]], ["login.png", ["登录", "密码"]], ["music.png", ["音乐", "晨间漫步"]], ["mobile-grid.png", ["摄影", "搜索"]]])
    for (const filter of ["null", "hflip,vflip"]) {
      const items = await encoder.text(load(name, filter)), text = items.map(i => i.text).join("\n");
      // 倒着的图里两个字的小标签可能漏掉，只要求认出长一些的。
      for (const word of filter === "null" ? expected : expected.filter(w => w.length > 2)) assert.match(text, new RegExp(word), `${name} ${filter}`);
      for (const i of items) assert.ok(i.x >= 0 && i.y >= 0 && i.w > 0 && i.h > 0 && i.x + i.w <= 1.0001 && i.y + i.h <= 1.0001);
    }
});
test("真实模型：转写录音，静音没有文字", async t => {
  const dir = path.join(models, "sense-voice-small-q8"), sample = process.env.TESSERA_SPEECH_SAMPLE;
  if (!ffmpeg || !sample || !fs.existsSync(path.join(dir, "speech.onnx"))) return missing(t, "没有指定模型目录和录音");
  const { Encoder } = await import("../dist/indexing/inference.js"), encoder = new Encoder({ clip: "", speech: dir }, 4);
  const work = await encoder.listener();
  await readAudio({ ffmpeg, copy: inMemory(fs.readFileSync(sample)), signal: new AbortController().signal }, s => work.push(s));
  const items = await work.end();
  assert.match(items.map(i => i.text).join(""), /开[放饭]时间早上9点至下午5点/); assert.ok(items[0].second > .4 && items[0].second < 1.2);
  const quiet = await encoder.listener();
  await quiet.push(new Float32Array(16000 * 10));
  assert.deepEqual(await quiet.end(), []);
});
