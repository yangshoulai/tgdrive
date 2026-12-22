import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const binary = path.join(root, "vendor", "ocr", `mac-${process.arch}`, "tessera-ocr");
const samples = [
  ["files.png", ["Tessera", "我的空间"]],
  ["login.png", ["登录", "密码"]],
  ["music.png", ["音乐", "晨间漫步"]],
  ["mobile-grid.png", ["摄影", "搜索"]],
];

test("macOS Vision OCR 真实界面截图回归", t => {
  if (process.platform !== "darwin" || !fs.existsSync(binary)) return t.skip("当前平台没有 Vision helper");
  for (const [name, expected] of samples) {
    const file = path.join(root, "..", "docs", "screenshots", name);
    const result = spawnSync(binary, { input: fs.readFileSync(file), encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
    const items = result.stdout?.trim() ? JSON.parse(result.stdout).items ?? [] : [];
    const text = items.map(item => item.text).join("\n");
    for (const item of items) { assert.ok(item.x>=0 && item.x<=1 && item.y>=0 && item.y<=1 && item.w>0 && item.h>0, `${name} OCR 区域无效`); }
    if (!text && /nilError|pixel|Vision/i.test(result.stderr ?? "")) return t.skip("当前运行环境的 Vision 服务不可用");
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    for (const value of expected) assert.match(text, new RegExp(value), `${name} 未识别 ${value}`);
  }
});
