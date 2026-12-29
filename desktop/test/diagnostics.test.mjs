// 诊断信息（docs/desktop-client-design.md §6）：日志滚动与脱敏。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MainLog, buildReport, errorSummary, redact } from "../dist/diagnostics.js";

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
