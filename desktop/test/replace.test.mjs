// 替换状态文件：Windows 上被短暂占用时重试，其他错误和其他系统直接报出来。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { replace, replaceSync } from "../dist/replace.js";

const busy = (t, target, name, times, code = "EPERM") => {
  const real = target[name]; let left = times, tries = 0;
  t.mock.method(target, name, (...args) => { tries++; if (left-- > 0) { const error = new Error(code); error.code = code; if (target === fs) throw error; return Promise.reject(error); } return real.apply(target, args); });
  return () => tries;
};
const files = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replace-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); const from = path.join(dir, "a.tmp"), to = path.join(dir, "a"); fs.writeFileSync(from, "新"); fs.writeFileSync(to, "旧"); return [from, to]; };

test("短暂占用后替换成功", async t => {
  const [from, to] = files(t), tries = busy(t, fs, "renameSync", 3); replaceSync(from, to, "win32"); assert.equal(tries(), 4); assert.equal(fs.readFileSync(to, "utf8"), "新");
  const [again, target] = files(t), async = busy(t, fs.promises, "rename", 2, "EBUSY"); await replace(again, target, "win32"); assert.equal(async(), 3); assert.equal(fs.readFileSync(target, "utf8"), "新");
});
test("其他系统、其他错误不重试；一直被占用时报错并保留原文件", async t => {
  const [from, to] = files(t); let tries = busy(t, fs, "renameSync", 1); assert.throws(() => replaceSync(from, to, "darwin"), { code: "EPERM" }); assert.equal(tries(), 1);
  tries = busy(t, fs, "renameSync", 1, "ENOENT"); assert.throws(() => replaceSync(from, to, "win32"), { code: "ENOENT" }); assert.equal(tries(), 1);
  busy(t, fs.promises, "rename", 99); await assert.rejects(replace(from, to, "win32"), { code: "EPERM" }); assert.equal(fs.readFileSync(to, "utf8"), "旧");
});
