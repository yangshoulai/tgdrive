// 运行：node --test tests/test_video_stall.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));
const result = buildSync({ entryPoints: [path.join(__dirname, "../web/src/video-stall.ts")], bundle: true, write: false, format: "cjs" });
const module_ = { exports: {} };
new Function("module", "exports", result.outputFiles[0].text)(module_, module_.exports);
const { createStallDetector, STALL_SAMPLES } = module_.exports;

/** 连续取样 count 次，每次按 step 前进，返回给出的动作。 */
function feed(detector, count, step, state = { time: 10, frames: 300, audio: 5000 }) {
  const out = [];
  for (let i = 0; i < count; i++) {
    state.time += step.time ?? 1; state.frames += step.frames ?? 0; state.audio += step.audio ?? 0;
    const action = detector.push({ ...state, presented: step.presented ?? false, painted: step.painted ?? true });
    if (action) out.push(action);
  }
  return out;
}
const PLAYING = { frames: 30, audio: 8000, presented: true };

test("正常播放、低帧率画面、无声录屏、缓冲与不可见时都不处理", () => {
  for (const step of [PLAYING, { frames: 0, audio: 8000 }, { frames: 0, audio: 8000, presented: true }, { time: 0 }, { painted: false }])
    assert.deepEqual(feed(createStallDetector(), 60, step), [], JSON.stringify(step));
  assert.deepEqual(feed(createStallDetector(), 60, {}, { time: 0, frames: 1, audio: 0 }), [], "没有声音的视频画面静止");
});

test("进度在走、画面和声音都停住：先跳转，再重新加载，最后停手", () => {
  const detector = createStallDetector();
  assert.deepEqual(feed(detector, STALL_SAMPLES, {}), [], "刚停住几秒先不处理");
  assert.deepEqual(feed(detector, 80, {}), ["seek", "reload", "reload", "failed"]);
});

test("继续解码却没有画面送到屏幕也算停住", () => {
  assert.deepEqual(feed(createStallDetector(), STALL_SAMPLES + 1, { frames: 30, audio: 8000 }), ["seek"]);
});

test("恢复后只报告一次，正常播放一分钟后重新计数，换文件立即重新计数", () => {
  const detector = createStallDetector();
  assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
  detector.reset();
  assert.deepEqual(feed(detector, 20, PLAYING), ["recovered"]);
  detector.reset();
  assert.deepEqual(feed(detector, 20, PLAYING), []);
  assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["reload"], "短时间内再次停住直接重新加载");
  detector.reset();
  assert.deepEqual(feed(detector, 70, PLAYING), ["recovered"]);
  assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
  detector.reset(true);
  assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
});

test("跳转迟迟没有完成时进入下一步", () => {
  const detector = createStallDetector();
  assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
  assert.deepEqual([detector.escalate(), detector.escalate(), detector.escalate(), detector.escalate()], ["reload", "reload", "failed", null]);
});
