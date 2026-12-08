// 诊断信息（docs/desktop-client-design.md §6）：日志滚动与脱敏。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MainLog, buildReport, redact } from "../dist/diagnostics.js";

test("日志保留在内存与文件里，下次运行能读到上次的尾部", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-log-")), "logs", "main.log");
  const log = new MainLog(file);
  log.write("info", "启动");
  log.write("error", new Error("连接失败"));
  const next = new MainLog(file);
  assert.equal(next.recent().length, 2);
  assert.match(next.recent()[1], /ERROR Error: 连接失败/);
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
