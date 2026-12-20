// 生成封面读取请求的诊断记录（desktop/src/cover-trace.ts）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { CoverTrace } from "../dist/cover-trace.js";
import { parseCoverReport } from "../dist/diagnostics.js";

test("按文件总大小挑出请求，列出位置、首字节、收到字节与结束方式", () => {
  let now = 1_000_000;
  const trace = new CoverTrace(() => now);
  const a = trace.begin("bytes=0-");
  const other = trace.begin("bytes=0-");
  now += 1600; a.response(206, "bytes 0-176160767/176160768"); other.response(206, "bytes 0-99/1048576000");
  a.bytes(2 * 1048576); now += 400; a.end("cancel"); a.end("done");
  const b = trace.begin("bytes=175000000-");
  now += 2000;
  const text = trace.summary(60_000, 168);
  assert.match(text, /^2 次：/);
  assert.match(text, /\+0s @0K 206 首字节1\.6s 收2M 共2s 取消/);
  assert.match(text, /\+2s @166\.9M - 首字节- 收0K 共2s 进行中/);
  void b;
  // 窗口外的请求不列出。
  now += 120_000;
  assert.equal(trace.summary(60_000, 168), "");
});

test("请求很多时只保留开头与结尾", () => {
  let now = 0;
  const trace = new CoverTrace(() => now);
  for (let i = 0; i < 40; i++) { const r = trace.begin(`bytes=${i * 1048576}-`); r.response(206, "bytes 0-1/10485760"); now += 100; r.end("done"); }
  const text = trace.summary(60_000, 10);
  assert.match(text, /^40 次：/);
  assert.match(text, /…省略 16 次…/);
  assert.ok(text.length < 2000);
});

test("补封面报告的技术细节只保留白名单字符", () => {
  const parsed = parseCoverReport("[tessera:cover] " + JSON.stringify({ outcome: "failed", reason: "超时", kind: "video", ext: "mp4", type: "video/mp4", sizeMiB: 168.4, elapsedMs: 128000,
    detail: "阶段=首帧 rs=1 ns=2 已缓冲=0.0-1.2 结构=ftyp 32B, moov 1.2M(mvex), mdat 160M https://x.example/a?b=1 <script>/Users/me" }));
  assert.equal(parsed.title, "补封面失败");
  assert.match(parsed.detail.detail, /^阶段=首帧 rs=1 ns=2 已缓冲=0\.0-1\.2 结构=ftyp 32B, moov 1\.2M\(mvex\), mdat 160M <?地址>? ?scriptUsersme$/);
  assert.doesNotMatch(parsed.detail.detail, /https|\/|</);
});
