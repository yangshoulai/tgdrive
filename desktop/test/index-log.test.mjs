import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { setTimeout as wait } from "node:timers/promises";
import { Timings, Round, cause, clean, sizeRange } from "../dist/indexing/log.js";
import { ModelFiles } from "../dist/indexing/models.js";
import { Channel } from "../dist/engine/channel.js";
import { buildReport } from "../dist/diagnostics.js";

const dirs = [];
after(() => { for (const dir of dirs) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 系统会清理临时目录 */ } });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "index-log-")); dirs.push(dir); return dir; };

test("本机耗时只保留最近 128 次成功样本，取消和失败分开统计", async()=>{
  const meter=new Timings();
  for (let i=0;i<140;i++) await meter.measure(async()=>i);
  await assert.rejects(meter.measure(async()=>{throw new Error("已取消")}));
  await assert.rejects(meter.measure(async()=>{throw new Error("敏感文件名")}));
  const {p95Ms,...counts}=meter.summary();
  assert.ok(p95Ms>=0);
  assert.deepEqual(counts,{success:140,failed:1,cancelled:1,samples:128});
  assert.doesNotMatch(JSON.stringify(meter),/敏感文件名/);
});

test("错误只记固定说明、类别和代码位置", () => {
  assert.equal(cause(new Error("本机识别超时")), "本机识别超时");
  for (const secret of ["/Users/alice/合同/秘密.pdf 打不开", "找不到 秘密.pdf", "Load model from C:\\Users\\alice\\det.onnx failed: Protobuf parsing failed"]) {
    const text = cause(new Error(secret));
    assert.doesNotMatch(text, /秘密|alice|合同|onnx/, text);
  }
  assert.match(cause(new Error("x: Protobuf parsing failed.")), /model-corrupt/);
  assert.match(cause(Object.assign(new Error("写不进去"), { code: "ENOSPC" })), /ENOSPC/);
  assert.match(cause(new Error("外层", { cause: Object.assign(new Error("内层"), { code: "ECONNRESET" }) })), /ECONNRESET/);
  assert.equal(typeof cause(undefined), "string");
});

test("写入前的检查：去掉路径、长文字和多层内容", () => {
  assert.deepEqual(clean({ n: 1, ok: false, why: "正在播放", path: "a/b.txt", win: "C:\\a", long: "字".repeat(161), empty: "", nan: NaN, none: undefined,
    list: { ready: 2, "docs/a.txt": 1, deep: { x: 1 } }, gone: { "a/b": 1 } }), { n: 1, ok: false, why: "正在播放", list: { ready: 2 } });
  assert.deepEqual([1, 1024 ** 2 + 1, 50 * 1024 ** 2, 1024 ** 3].map(sizeRange), ["≤1MB", "≤10MB", "≤100MB", ">100MB"]);
});

test("一轮汇总：失败合并计数，慢文件最多十条，没有变化的增量检查不记录", () => {
  const lines = [], log = (level, event, detail) => lines.push({ level, event, detail }), file = { kind: "image", size: 5 };
  new Round("delta", log).end("完成");
  assert.equal(lines.length, 0);
  const round = new Round("full", log);
  for (let i = 0; i < 15; i++) round.took("ocr", 30_000, file, { megapixels: 12 });
  round.took("speech", 60_000, { kind: "audio", size: 5 }, { seconds: 3600 });
  for (let i = 0; i < 3; i++) round.failed("ocr", file, "无法解码");
  round.end("完成");
  assert.equal(lines.filter(l => l.event === "处理较慢").length, 10, "一小时录音用一分钟不算慢");
  const last = lines.at(-1);
  assert.equal(last.level, "warn"); assert.equal(last.event, "分析完成");
  assert.deepEqual(last.detail.failures, { "ocr image ≤1MB 无法解码": 3 }); assert.equal(last.detail.averageMs.ocr, 30_000); assert.equal(last.detail.audioSeconds, 3600);
});

test("工作线程：每轮一条汇总，不含文件名、文件夹、正文和查询；暂停与中断写明原因", async t => {
  const files = ["甲方合同", "工资表", "体检报告"].map((name, i) => ({ key: "机密目录/" + name + ".mp3", kind: "audio", etag: "e" + i, size: 100, source: "s" + i, media: {}, assets: [] }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
  const w = new Worker(new URL("../dist/indexing/worker.js", import.meta.url), { workerData: { key: randomBytes(32), file: path.join(tmp(), "log.sqlite") } });
  const lines = []; let pressure = "", offline = false;
  const rpc = new Channel(w, async (op, [a, b, c]) => {
    if (op === "log") { lines.push({ level: a, event: b, detail: clean(c) }); return; }
    if (op === "manifest") {
      if (offline) throw new Error("fetch https://drive.example/机密目录/ failed");
      return a.since !== undefined ? { files: [], next: null, now: 2000 } : { files: files.filter(f => a.paths ? a.paths.includes(f.key) : f.key > a.cursor), cursor: null };
    }
    if (op === "pressure") return pressure;
    if (op === "online") return true;
    if (op === "engines") return { speech: "m" };
    if (op === "ready") return false;
    if (op === "probe") return a.map(() => true);
    if (op === "speech") {
      if (a.key.includes("工资表")) throw new Error("打不开 " + a.key);
      return { engine: "m", seconds: 30, items: [{ text: "录音里的悄悄话", second: 1 }] };
    }
    throw Error(op);
  });
  t.after(async () => { rpc.close(); await w.terminate(); });
  const done = async () => { for (let i = 0; i < 3000; i++) { const s = await rpc.call("status"); if (!s.busy) return s; await wait(10); } throw Error("超时"); };
  const settings = { roots: ["机密目录/"], exclude: [], kinds: ["audio"], threads: 2, cap: 512, assets: false, battery: false, localVideo: false, playback: false, ocr: false, speech: true, offline: false };
  await rpc.call("start", [settings, false]); await done(); await wait(30);
  await rpc.call("search", [{ q: "悄悄话" }]);
  const details=await rpc.call("metrics");
  assert.equal(details.search.samples,1);
  assert.equal(details.retry.scheduled,1);
  assert.equal(details.reasons.analysis,1);
  assert.doesNotMatch(JSON.stringify(details),/机密目录|工资表|悄悄话|\.mp3/);
  const end = lines.find(l => l.event === "分析完成");
  assert.ok(end, JSON.stringify(lines)); assert.equal(end.level, "warn"); assert.equal(end.detail.audioSeconds, 60);
  assert.equal(end.detail.results["speech ready"], 2); assert.equal(end.detail.results["speech failed"], 1);
  assert.match(Object.keys(end.detail.failures)[0], /^speech audio ≤1MB Error/); assert.deepEqual(end.detail.files, { ready: 2, failed: 1 });
  assert.equal(lines.filter(l => l.event.startsWith("分析")).length, 1);

  await rpc.call("clear"); lines.length = 0; pressure = "正在播放，稍后继续";
  await rpc.call("start", [settings, false]); await done(); await wait(30);
  assert.equal(lines.find(l => l.event === "分析暂停")?.detail.reason, pressure, JSON.stringify(lines));
  pressure = ""; offline = true; await rpc.call("start", [settings, false]); await done(); await wait(30);
  assert.ok(lines.find(l => l.event === "分析中断" && l.level === "warn"), JSON.stringify(lines));
  assert.doesNotMatch(JSON.stringify([end, ...lines]), /机密|合同|工资|体检|悄悄|drive\.example/);
});

test("模型下载：开始、断线和失败都有记录", async () => {
  const lines = [], set = { folder: "m", files: { "a.bin": { size: 7, sha256: "0".repeat(64), url: "https://h/a.bin" } } };
  const models = new ModelFiles(tmp(), async () => new Response("invalid", { headers: { "content-length": "7" } }), set);
  models.log = (level, event, detail) => lines.push([level, event, detail]);
  await models.prepare(false); assert.equal(lines.length, 0, "没有下载过模型不是故障");
  await models.prepare(true);
  assert.deepEqual(lines.map(l => l.slice(0, 2)), [["info", "开始下载模型"], ["warn", "模型下载失败"]]); assert.ok(lines[1][2].reason);
});

test("诊断报告包含智能索引状态", () => {
  const input = { app: {}, system: {}, settings: {}, store: null, transfers: null, log: [] };
  assert.match(buildReport({ ...input, smartIndex: { enabled: true, files: { ready: 3 } } }, "/Users/a"), /智能索引[\s\S]*"ready": 3/);
  assert.match(buildReport(input, "/Users/a"), /智能索引/);
});
