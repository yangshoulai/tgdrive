// 双语字幕的合并与第二字幕挑选。运行：node --test tests/test_subtitle_merge.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));
const result = buildSync({ entryPoints: [path.join(__dirname, "../web/src/subtitle-merge.ts")], bundle: true, write: false, format: "cjs" });
const module_ = { exports: {} };
new Function("module", "exports", result.outputFiles[0].text)(module_, module_.exports);
const { SECOND_MARK: M, mergeSubtitles, parseCues, pickSecond } = module_.exports;
const srt = (...cues) => cues.map(([from, to, text], index) => `${index + 1}\n00:00:${from} --> 00:00:${to}\n${text}`).join("\n\n");
const shown = text => text.split("\n\n").slice(1).map(block => block.trim().split("\n").slice(1).map(line => line.replace(M, "~")));

test("时间相同的两条逐句合并，第二字幕带标记", () => {
  const merged = mergeSubtitles(srt(["01,000", "02,000", "你好"], ["03,000", "04,500", "再见"]), srt(["01,000", "02,000", "<i>Hello</i>\nthere"], ["03,000", "04,500", "Bye"]));
  assert.deepEqual(shown(merged), [["你好", "~Hello there"], ["再见", "~Bye"]]);
  assert.match(merged, /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.000\n/);
});
test("断句不同：略有偏差的不闪动，一句对多句合成一行，没有对应的单独显示", () => {
  const merged = mergeSubtitles(srt(["01,000", "05,000", "长句"], ["06,000", "07,000", "第二句"]),
    srt(["01,200", "02,900", "One"], ["03,000", "05,300", "two"], ["05,900", "07,100", "Second"], ["20,000", "21,000", "Alone"]));
  assert.deepEqual(shown(merged), [["长句", "~One two"], ["第二句", "~Second"], ["~Alone"]]);
  const spread = mergeSubtitles(srt(["01,000", "02,000", "甲"], ["02,000", "03,000", "乙"]), srt(["01,000", "03,000", "Both"]));
  assert.deepEqual(shown(spread), [["甲", "~Both"], ["乙", "~Both"]]);
});
test("解析：忽略样式块与坏时间，正文里的箭头不会破坏文件", () => {
  const cues = parseCues("WEBVTT\n\nSTYLE\n::cue{}\n\n00:01.000 --> 00:02.000 align:start\n{\\an8}上方\n\n坏 --> 时间\nx\n\n1:00:00.000 --> 1:00:01.000\nA --> B");
  assert.deepEqual(cues.map(cue => [cue.start, cue.lines]), [[1, ["上方"]], [3600, ["A --> B"]]]);
  assert.equal(parseCues(mergeSubtitles("1\n00:00:01,000 --> 00:00:02,000\nA --> B", "")).length, 1);
});
test("一万条合并足够快", () => {
  const long = text => Array.from({ length: 10000 }, (_, i) => { const s = i * 2, f = v => new Date(v * 1000).toISOString().slice(11, 19); return `${i}\n${f(s)},000 --> ${f(s + 1)},500\n${text}${i}`; }).join("\n\n");
  const started = performance.now();
  assert.equal(shown(mergeSubtitles(long("中"), long("e"))).length, 10000);
  assert.ok(performance.now() - started < 1500);
});
test("第二字幕优先不同语言", () => {
  const items = [{ path: "a", language: "zh-CN" }, { path: "b", language: "zh-TW" }, { path: "c", language: "en" }];
  assert.equal(pickSecond(items, items[0]).path, "c");
  assert.equal(pickSecond(items, items[2]).path, "a");
  assert.equal(pickSecond(items.slice(0, 2), items[0]), undefined);
  assert.equal(pickSecond([{ path: "a", language: null }, { path: "b", language: null }], { path: "a", language: null }).path, "b");
});
