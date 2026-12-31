import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, after, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { CoverTrace } from "../dist/cover-trace.js";
import { MainLog, buildReport, errorSummary, parseCoverReport, redact } from "../dist/diagnostics.js";
import { DiskSpace, inspectDisk } from "../dist/disk-space.js";
import { Channel } from "../dist/engine/channel.js";
import { FileEngine } from "../dist/engine/engine.js";
import { Round, Timings, cause, clean, sizeRange } from "../dist/indexing/log.js";
import { ModelFiles } from "../dist/indexing/models.js";
import { VideoReads, videoRead } from "../dist/indexing/video-reads.js";
import { RECOGNIZER, memoryDetails, windowKind } from "../dist/resource-usage.js";
import { TrafficMeter, classify, legacyUses } from "../dist/traffic.js";

describe("诊断信息", () => {
  // 诊断信息（docs/desktop-client-design.md §6）：日志滚动与脱敏。
  test("日志保留在内存与文件里，下次运行能读到上次的尾部", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-log-")), "logs", "main.log");
    const log = new MainLog(file);
    log.write("info", "启动");
    log.write("error", new Error("连接失败"));
    await log.flush();
    const next = new MainLog(file);
    const rows = await next.recent();
    assert.equal(rows.length, 2);
    assert.match(rows[1], /ERROR Error: 连接失败/);
  });

  test("密集报错只保留首条与计数，轮转后仍能导出，旧 IPC 日志和崩溃记录不泄露凭据", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-log-")), "main.log");
    const old = "2026-12-10T10:00:00.000Z ERROR Error occurred in handler for 'transfer:list': Error: database is not open example-private-file";
    fs.writeFileSync(file, " ".repeat(1024 * 1024) + "\n" + old + "\n");
    const log = new MainLog(file);
    for (let n = 0; n < 1000; n++) log.write("warn", "重复事件");
    log.write("error", "Authorization: Bearer example-private-token");
    log.write("error", "Cookie: a=first; b=example-private-cookie");
    const error = new TypeError("example-private-message");
    error.stack = "TypeError: example-private-message\n    at test (C:\\Users\\example-private-user\\app\\dist\\main.js:88:20)";
    assert.match(errorSummary(error), /TypeError main\.js:88:20/);
    log.fatal("uncaughtException", error);
    await log.drain();
    const lines = await new MainLog(file).recent();
    assert.equal(lines.filter(line => line.includes("重复事件")).length, 2);
    assert.match(lines.join("\n"), /另重复 999 次/);
    assert.match(lines.join("\n"), /transfer:list Error database-closed/);
    assert.match(lines.at(-1), /main\.js:88:20/);
    assert.doesNotMatch(lines.join("\n") + fs.readFileSync(file, "utf8"), /example-private/);
  });

  test("脱敏：用户目录、请求头与令牌", () => {
    const home = "/Users/alice";
    const text = redact(`保存到 /Users/alice/Downloads/a.txt cookie=tg_session=abcdef x-csrf-token: 12345 password":"hunter2 ${"A".repeat(48)}`, home);
    assert.ok(!text.includes("alice"));
    assert.ok(!text.includes("abcdef") && !text.includes("12345") && !text.includes("hunter2") && !text.includes("A".repeat(48)), text);
    assert.match(text, /~\/Downloads\/a\.txt/);
    const report = buildReport({ app: { version: "1.0.0" }, system: { platform: "darwin" }, settings: { downloadDir: "/Users/alice/Downloads" }, store: null, transfers: null, log: [] }, home);
    assert.match(report, /# Tessera 桌面版诊断信息/);
    assert.ok(!report.includes("/Users/alice"));
  });

  test("补封面记录：只保留列出的字段，去掉地址和路径", async () => {
    const { parseCoverReport } = await import("../dist/diagnostics.js");
    const message = "[tessera:cover] " + JSON.stringify({ outcome: "failed", reason: "视频读取或解码超时 https://example.com/a/b.mp4 D:\\影视\\私人\\x.mp4",
      kind: "video", ext: "mp4", type: "video/mp4", sizeMiB: 812.34, elapsedMs: 120034.6, path: "私密/秘密.mp4", name: "秘密.mp4" });
    const report = parseCoverReport(message);
    assert.equal(report.title, "补封面失败");
    assert.deepEqual(Object.keys(report.detail).sort(), ["elapsedMs", "ext", "kind", "reason", "sizeMiB", "type"]);
    assert.ok(!report.detail.reason.includes("example.com") && !report.detail.reason.includes("私人"), report.detail.reason);
    assert.equal(report.detail.sizeMiB, 812.3);
    assert.equal(parseCoverReport("[tessera:cover] " + JSON.stringify({ outcome: "none", reason: "未找到适合的封面画面", ext: "../../x", type: "<b>" })).detail.ext, "");
    assert.equal(parseCoverReport("其他消息"), null);
    assert.equal(parseCoverReport("[tessera:cover] {坏的"), null);
    assert.equal(parseCoverReport("[tessera:cover] " + JSON.stringify({ outcome: "hack" })), null);
  });

  test("视频画面停住的记录只保留扩展名与状态数字", async () => {
    const { parseVideoReport } = await import("../dist/diagnostics.js");
    const send = value => parseVideoReport("[tessera:video] " + JSON.stringify(value));
    assert.deepEqual(send({ action: "seek", ext: "mp4", detail: "t=120 rate=1.5 size=1920x1080 seek=-1 name=秘密.mp4 /Users/me", name: "秘密.mp4" }),
      { title: "视频画面停住，已原地恢复解码", detail: { ext: "mp4", detail: "t=120 rate=1.5 size=1920x1080 seek=-1" } });
    assert.equal(send({ action: "recovered", ext: "../x" }).detail.ext, "");
    for (const value of [{ action: "constructor" }, { action: "x" }, null]) assert.equal(send(value), null);
    assert.equal(parseVideoReport("[tessera:video] {坏的"), null);
  });

  test("固定的中文原因写进日志，夹带名称、地址或账号的不写", () => {
    assert.match(errorSummary(new Error("请联网登录后使用本机智能索引")), /^Error 请联网登录后使用本机智能索引/);
    assert.match(errorSummary("Error invoking remote method 'transfer:activity': Error: 传输记录正在恢复，请稍后"), /传输记录正在恢复，请稍后/);
    for (const text of ["无法保存 病历.pdf", "找不到「工资单」", "目录不存在：资料", "用户 alice 已停用", "连接失败 https://example.com/a"])
      assert.doesNotMatch(errorSummary(new Error(text)), /病历|工资单|资料|alice|example/);
  });
});

describe("索引记录", () => {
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
});

describe("网络流量", () => {
  // 状态栏速度的流量计数（src/traffic.ts）。
  test("按最近 2 秒平均，只算已经结束的格子", () => {
    let now = 10_000;
    const meter = new TrafficMeter(() => now);
    for (let i = 0; i < 8; i++) { meter.record("download", 250_000); meter.record("upload", 25_000); now += 250; }
    // 最近 7 个完整的 250 ms 格子，每格 250 KB：1 MB/s。
    assert.deepEqual(meter.rates(), { download: 1_000_000, upload: 100_000 });
  });

  test("停止收发后速度归零，时间跳过很久也不残留", () => {
    let now = 0;
    const meter = new TrafficMeter(() => now);
    meter.record("download", 1_000_000);
    now += 250;
    assert.ok(meter.rates().download > 0);
    now += 2_000;
    assert.equal(meter.rates().download, 0);
    meter.record("download", 500);
    now += 60_000;
    assert.deepEqual(meter.rates(), { download: 0, upload: 0 });
  });

  test("忽略 0 和非法的字节数", () => {
    let now = 0;
    const meter = new TrafficMeter(() => now);
    meter.record("upload", 0); meter.record("upload", -5); meter.record("upload", Number.NaN);
    now += 250;
    assert.deepEqual(meter.rates(), { download: 0, upload: 0 });
  });

  test("按用途分开统计，进行中的请求结束后不再列出", () => {
    let now = 0;
    const meter = new TrafficMeter(() => now);
    const end = meter.begin("preview");
    meter.begin("cover");
    meter.record("download", 500_000, "preview");
    meter.record("upload", 50_000, "upload");
    now += 250;
    const items = Object.fromEntries(meter.snapshot().map(item => [item.category, item]));
    assert.equal(items.preview.active, 1);
    assert.ok(items.preview.download > 0);
    assert.equal(items.cover.active, 1, "还没有流量、在排队的请求也要列出");
    assert.ok(items.upload.upload > 0);
    assert.deepEqual(meter.rates(), { download: items.preview.download, upload: items.upload.upload });
    end(); end();
    now += 3_000;
    assert.deepEqual(meter.snapshot().map(item => item.category), ["cover"]);
    now += 11 * 60_000;
    assert.deepEqual(meter.snapshot(), [], "一直没结束的请求超时后不再算进行中");
  });

  test("按发起方与地址判断用途", () => {
    const url = path => new URL("https://x.example" + path);
    assert.equal(classify("page", "GET", url("/api/user/v1/content?path=a.mp4&preview=1"), {}), "preview");
    assert.equal(classify("page", "GET", url("/api/user/v1/private/content?path=a.mp4&cover_read=2"), {}), "cover");
    assert.equal(classify("page", "GET", url("/api/user/v1/content?path=a&download=1"), {}), "download");
    assert.equal(classify("page", "GET", url("/api/user/v1/thumbnail?etag=1"), {}), "covers");
    assert.equal(classify("page", "POST", url("/api/user/v1/thumbnail"), {}), "cover");
    assert.equal(classify("page", "GET", url("/api/user/v1/list?prefix=a/"), {}), "browse");
    assert.equal(classify("page", "PUT", url("/api/user/v1/files?path=a"), {}), "upload");
    assert.equal(classify("page", "POST", url("/api/user/v1/assistant/chat"), {}), "assistant");
    assert.equal(classify("engine", "GET", url("/api/user/v1/content?path=a"), { "x-tessera-background": "cache" }), "save");
    assert.equal(classify("engine", "GET", url("/api/user/v1/content?path=a"), {}), "preview");
    assert.equal(classify("engine", "POST", url("/api/user/v1/private/cache/sync"), {}), "sync");
    assert.equal(classify("transfers", "GET", url("/api/user/v1/content?path=a"), { "x-tessera-background": "cache" }), "download");
    assert.equal(classify("transfers", "POST", url("/api/user/v1/uploads/abc/parts"), {}), "upload");
    for (const [method, path] of [["POST", "/api/user/v1/cache/index-files"], ["GET", "/api/user/v1/content?path=a"], ["GET", "/api/user/v1/media/lyrics?path=a"]])
      assert.equal(classify("index", method, url(path), { "x-tessera-background": "cache" }), "index", "索引的请求不算上传或下载到本机");
    const item = (category, download) => ({ category, download, upload: 1, active: 1 });
    assert.deepEqual(legacyUses([item("index", 5), item("other", 2), item("model", 3), item("save", 4)]),
      [{ category: "other", download: 7, upload: 2, active: 2 }, item("fetch", 3), item("save", 4)], "旧界面只会收到它认识的用途");
    assert.equal(classify("fetch", "GET", url("/whatever"), {}), "fetch");
    assert.equal(classify("page", "GET", url("/api/auth/v1/me"), {}), "other");
  });
});

describe("封面读取记录", () => {
  // 生成封面读取请求的诊断记录（desktop/src/cover-trace.ts）。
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
});

describe("播放时索引让路", () => {
  // 看视频时智能索引是否让路（docs/smart-index-design.md §28）：以网关实际交付的读取为准。
  const read = (local, { key = "影片/a.mp4", type = "video/mp4", status = 206, query = "", headers = {}, path = "/api/user/v1/content" } = {}) => {
    const url = new URL(`https://tessera.localhost${path}?path=${encodeURIComponent(key)}${query}`);
    return videoRead(new Request(url, { headers }), url, new Response("x", { status, headers: { "content-type": type, etag: '"v1"', "content-range": "bytes 0-9/5000", ...(local ? { "x-tessera-local": local } : {}) } }));
  };
  const never = () => Promise.reject(new Error("不应核对"));

  test("本机副本与同步文件夹里的视频不让路，要联网的才让路，切换后立即更新", () => {
    const reads = new VideoReads();
    assert.equal(reads.networked(never), false, "还没有读取");
    for (const mark of ["", "partial", "stored"]) { reads.note(read(mark)); assert.equal(reads.networked(never), true, mark || "回源"); }
    for (const mark of ["hit", "synced"]) { reads.note(read("")); reads.note(read(mark)); assert.equal(reads.networked(never), false, mark); }
  });

  test("封面、后台预读、下载、失败的读取和其他类型不影响判断", () => {
    for (const options of [{ query: "&cover_read=1" }, { query: "&download=1" }, { headers: { "x-tessera-background": "cache" } }, { status: 404 },
      { key: "a.mp3", type: "audio/mpeg" }, { path: "/api/user/v1/thumbnail" }]) assert.equal(read("", options), null, JSON.stringify(options));
    assert.deepEqual(read("hit", { key: "a.mkv", type: "application/octet-stream" }), { file: { key: "a.mkv", etag: "v1", size: 5000 }, local: true });
    assert.equal(read("hit", { path: "/api/user/v1/private/content" }).local, true);
  });

  test("边看边存完以后不再让路；核对有间隔，换了视频后迟到的结果不算", async () => {
    let now = 0, asked = 0, answer;
    const reads = new VideoReads(() => now), probe = file => { asked++; assert.equal(file.size, 5000); return new Promise(done => { answer = done; }); };
    reads.note(read("stored"));
    assert.equal(reads.networked(probe), true); assert.equal(asked, 0, "刚读过不核对");
    now = 11_000;
    assert.equal(reads.networked(probe), true); assert.equal(reads.networked(probe), true); assert.equal(asked, 1);
    answer(false); await Promise.resolve();
    now = 22_000; reads.networked(probe); assert.equal(asked, 2);
    reads.note(read("", { key: "影片/b.mp4" }));
    answer(true); await Promise.resolve(); await Promise.resolve();
    assert.equal(reads.networked(probe), true, "旧视频的结果不影响新视频");
    now = 33_000; reads.networked(probe); answer(true); await Promise.resolve(); await Promise.resolve();
    assert.equal(reads.networked(never), false);
  });
});

describe("内存明细", () => {
  test("内存明细：智能索引的识别进程和解析窗口单独标明，并计入总量", () => {
    assert.equal(windowKind("file:///Applications/Tessera.app/Contents/Resources/app.asar/dist/indexing/reader.html"), "indexReader");
    assert.equal(windowKind("file:///x/connect/index.html"), "connect");
    const metric = (pid, type, mb, more = {}) => ({ pid, type, cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: mb * 1024 }, ...more });
    const reader = { isDestroyed: () => false, webContents: { isDestroyed: () => false, getOSProcessId: () => 3, getURL: () => "file:///x/dist/indexing/reader.html" } };
    const { rows, memoryBytes } = memoryDetails([metric(1, "Browser", 100), metric(2, "Utility", 900, { name: RECOGNIZER }), metric(3, "Tab", 80), metric(4, "Utility", 10)], [reader], []);
    assert.deepEqual(rows.map(row => row.kinds), [["recognizer"], ["main"], ["indexReader"], ["helper"]]);
    assert.equal(memoryBytes, 1090 * 1024 ** 2);
  });
});

describe("磁盘空间", () => {
  // 仅使用临时目录与内存任务，避免接触真实账号、安装包和数据库。
  function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-space-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const account = "a".repeat(64), owner = "profiles/default/accounts/" + account;
    const put = (name, size = 5) => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(size));
      return file;
    };
    const log = new MainLog(path.join(root, "logs/main.log"));
    const tasks = new Map(), protectedIds = new Set();
    const options = { account, root, log, updaterRoot: root, version: "1.0.0-beta.30", updating: () => false, current: () => true,
      task: id => tasks.get(id) ?? "orphan", protectedTasks: async () => protectedIds,
      cache: { getCacheSize: async () => 82, clearCache: async () => {} },
      store: { privateAvailable: false, diskUsage: () => ({ pinned: 400, auto: 75, covers: 27, listings: 10, privateUnlocked: false }),
        reclaim: async () => { throw new Error("不应清理文件副本"); } } };
    return { options, owner, put, tasks, protectedIds, service: new DiskSpace(options) };
  }
  const age = file => { const old = new Date(Date.now() - 25 * 3600_000); fs.utimesSync(file, old, old); };

  test("自动维护只移除当前账号的已完成残留、过期分片及已经安装的旧版本", async t => {
    const { options, owner, put, tasks, protectedIds } = fixture(t);
    const fetch = owner + "/fetch/", pending = "tessera-desktop-updater/pending/";
    const done = put(fetch + "done00000001/out/test.mp4");
    const fragment = put(fetch + "lost00000001/v/s000001.bin");
    const temp = put(owner + "/opens.json.abcdefghijkl.tmp");
    const installed = put(pending + "Tessera-1.0.0-beta.29-mac-arm64.zip");
    tasks.set("done00000001", "out/test.mp4");
    tasks.set("busy00000001", "busy");
    protectedIds.add("send00000001");
    const protectedFiles = [
      put(fetch + "busy00000001/data.part"), put(fetch + "send00000001/data.part"),
      put(fetch + "fresh0000001/data.part"), put(fetch + "done00000001/out/unrelated.mp4"),
      put(fetch + "lost00000001/out/only-copy.mp4"), put(owner + "/abcdefghijkl.edit"),
      put("open/" + options.account + "/abcdefghijkl/example.txt"),
      put(owner.replace(options.account, "b".repeat(64)) + "/fetch/done00000001/out/test.mp4"),
      put(pending + "Tessera-1.0.0-beta.31-win-x64.exe"), put("tessera-desktop-updater/update.zip"),
      put("tools/yt-dlp"), put(owner + "/opens.key"), put("profiles/default/offline/index.json"),
    ];
    for (const file of [fragment, ...protectedFiles.slice(0, 2)]) {
      age(file); age(path.dirname(file));
    }
    age(path.dirname(path.dirname(fragment))); age(temp);
    const counts = await inspectDisk(options);
    assert.equal(counts.temporary, 15);
    assert.equal(counts.working, 5);
    assert.equal(counts.drafts, 5);
    assert.equal(counts.updates, 5);
    await inspectDisk(options, "maintenance");
    for (const file of [done, fragment, temp, installed]) assert.equal(fs.existsSync(file), false);
    for (const file of protectedFiles) assert.ok(fs.existsSync(file), file);
  });

  test("智能索引与本机模型单独统计，包括没下完的部分，不混入其他", async t => {
    const { options, owner, put } = fixture(t);
    put(owner + "/smart-index.sqlite", 100); put(owner + "/smart-index.sqlite-wal", 20); put(owner + "/other.json", 3);
    put(owner.replace(options.account, "b".repeat(64)) + "/smart-index.sqlite", 999);
    put("tools/yt-dlp", 7); put("tools/pp-ocr-v6-small/det.onnx", 40); put("tools/sense-voice-small-q8/speech.onnx.x.part", 50);
    const sizes = await inspectDisk(options);
    assert.deepEqual([sizes.index, sizes.models, sizes.other], [120, 90, 10]);
    await inspectDisk(options, "maintenance");
    assert.equal((await inspectDisk(options)).models, 90);
  });

  test("忽略链接，确认后重新核对任务和安装状态，拒绝旧账号、旧统计和非白名单操作", async t => {
    const { options, owner, service, tasks, put } = fixture(t);
    const folder = owner + "/fetch/test00000001/";
    const data = put(folder + "data.part"), outside = put("unrelated/only.txt");
    const update = put("tessera-desktop-updater/pending/Tessera-1.0.0-beta.30-win-x64.exe");
    fs.linkSync(outside, path.join(path.dirname(data), "second.txt"));
    fs.symlinkSync(path.dirname(outside), path.join(path.dirname(data), "out"), "junction");
    tasks.set("test00000001", "out/only.txt");
    const a = await service.scan();
    assert.equal(a.temporary, 5);
    await assert.rejects(service.scan({ token: a.token, kinds: ["drafts"] }));
    const b = await service.scan();
    await assert.rejects(service.scan({ token: a.token, kinds: ["temporary"] }));
    tasks.set("test00000001", "busy");
    options.updating = () => true;
    const c = await service.scan({ token: b.token, kinds: ["temporary", "updates"] });
    assert.equal(c.temporary + c.updates, 0);
    options.current = () => false;
    await assert.rejects(service.scan({ token: c.token, kinds: ["browser"] }));
    assert.equal(service.cached(), null);
    for (const file of [data, outside, update]) assert.ok(fs.existsSync(file));
  });

  test("清理日志与 HTTP 缓存后重新统计，日志仍可写，保留其他文件", async t => {
    const { options, service, put } = fixture(t);
    const extra = put("logs/other.log");
    put("logs/main.log.1"); put("logs/main.log.fatal");
    options.log.write("info", "before");
    options.cache.clearCache = async () => { options.cache.getCacheSize = async () => 0; };
    const first = await service.scan();
    assert.ok(first.logs > 10);
    const next = await service.scan({ token: first.token, kinds: ["browser", "logs"] });
    assert.equal(next.logs + next.browser, 0);
    assert.equal(next.auto + next.covers, 102);
    assert.ok(fs.existsSync(extra));
    options.log.write("info", "after");
    await options.log.drain();
    assert.match((await options.log.recent()).join(""), /after/);
  });

  test("文件引擎清理跳过占用中、刚保留及更新的文件，清理封面不清目录", async t => {
    const { options, put } = fixture(t);
    const engine = new FileEngine({ root: options.root, device: "testing", vault: {} });
    const ids = ["a", "b", "c", "d"].map(s => s.repeat(32));
    const files = ids.map(id => put("n/" + id.slice(0, 2) + "/" + id + ".data"));
    const removed = [], keys = {};
    engine.keys.get = () => ({ keys });
    engine.space = { dir: options.root, kind: "n", keys, index: {
      cleanupBatch: (kind, after) => (kind === "covers" ? ["cover"] : ids).map((id, i) => ({ id, pos: i + 1 })).filter(row => row.pos > after).slice(0, 2),
      entry: id => ({ state: id === ids[1] ? "pinned" : "auto", used_at: id === ids[2] ? 200 : 1 }),
      deleteEntry: id => removed.push(id), deleteThumb: id => removed.push(id),
    }};
    engine.busy.set(ids[0], 1);
    await engine.reclaim("auto", 100, false, () => true);
    await engine.reclaim("covers", 100, false, () => true);
    assert.deepEqual(removed, [ids[3], "cover"]);
    assert.deepEqual(files.map(file => fs.existsSync(file)), [true, true, true, false]);
  });

  test("关闭私密副本和全部移除仅作用于当前账号，切换中止旧操作", async t => {
    const { options, put } = fixture(t);
    const engine = new FileEngine({ root: options.root, device: "testing", vault: {} });
    const keys = {}, space = { dir: path.join(options.root, "ownerA"), kind: "n", keys, index: { wipe() {} } };
    engine.space = space;
    engine.keys.get = () => ({ keys });
    engine.requireSpace = async () => space;
    const other = put("ownerB/p/file");
    const secret = put("ownerA/p/file");
    await engine.wipePrivate();
    assert.equal(fs.existsSync(secret), false);
    assert.ok(fs.existsSync(other));
    put("ownerA/p/file");
    const normal = put("ownerA/n/file");
    await engine.clear("all");
    assert.equal(fs.existsSync(secret) || fs.existsSync(normal), false);
    assert.ok(fs.existsSync(other));
    put("ownerA/p/file");
    engine.lockPrivate = async () => { engine.space = { ...space, dir: path.join(options.root, "ownerB") }; };
    await assert.rejects(engine.wipePrivate(), /账号已切换/);
    assert.ok(fs.existsSync(secret) && fs.existsSync(other));
  });
});
