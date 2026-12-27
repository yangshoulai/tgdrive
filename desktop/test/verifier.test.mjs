// 系统身份验证（src/verifier.ts）：Touch ID、Windows Hello 小程序的结果处理；在 Windows 上运行编译出的程序。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createVerifier, runHelper } from "../dist/verifier.js";

const none = { can: () => false, prompt: async () => { throw new Error("不应调用"); } };

test("macOS：通过、取消与没有指纹", async () => {
  let can = true, pass = true;
  const verifier = createVerifier({ platform: "darwin", touchId: { can: () => can, prompt: async () => { if (!pass) throw new Error("取消"); } }, helper: () => null, window: () => "0" });
  assert.equal(verifier.label, "Touch ID");
  assert.equal(verifier.ready, true);
  assert.equal(await verifier.verify("登录"), true);
  pass = false; assert.equal(await verifier.verify("登录"), false);
  pass = true; can = false;
  assert.equal(await verifier.available(), false); assert.equal(await verifier.verify("登录"), false);
});

test("Windows：只有明确的 verified 才算通过；状态短时间内不重复询问；一次只弹一个", async () => {
  const calls = []; let check = "available", verify = "verified";
  const verifier = createVerifier({ platform: "win32", touchId: none, helper: () => "C:\\hello.exe", window: () => "4242",
    run: async (file, args) => { calls.push(args); return args[0] === "check" ? check : typeof verify === "function" ? verify() : verify; } });
  assert.equal(verifier.label, "Windows Hello");
  assert.equal(verifier.ready, false);
  assert.deepEqual(await Promise.all([verifier.available(), verifier.available()]), [true, true]);
  assert.equal(calls.length, 1); assert.equal(verifier.ready, true);
  assert.equal(await verifier.verify("登录 a@example.com"), true);
  assert.deepEqual(calls.at(-1), ["verify", "4242", "登录 a@example.com"]);
  for (const result of ["canceled", "error", "retries-exhausted", "not-configured", ""]) { verify = result; assert.equal(await verifier.verify("x"), false, result); }
  const waiting = Promise.withResolvers(); verify = () => waiting.promise;
  const first = verifier.verify("x");
  await assert.rejects(verifier.verify("y"), /正在等待/);
  waiting.resolve("verified"); assert.equal(await first, true);
  check = "not-configured";
  const other = createVerifier({ platform: "win32", touchId: none, helper: () => "x", window: () => "0", run: async () => check });
  assert.equal(await other.verify("x"), false);
  assert.equal(await createVerifier({ platform: "win32", touchId: none, helper: () => null, window: () => "0" }).available(), false);
  assert.equal(await createVerifier({ platform: "linux", touchId: none, helper: () => "x", window: () => "0", run: async () => "available" }).available(), false);
});

test("小程序没有正常退出、超时或不存在时都不算通过", async () => {
  const node = code => runHelper(process.execPath, ["-e", code], 1500);
  assert.equal(await node("console.log('verified')"), "verified");
  assert.equal(await node("console.log('verified');process.exitCode=1"), "error");
  assert.equal(await node("console.log('canceled');process.exitCode=1"), "canceled");
  assert.equal(await node("console.log('verified\\nverified')"), "error");
  assert.equal(await node("console.log('verified');setTimeout(()=>{},9e3)"), "error");
  assert.equal(await runHelper(path.join(import.meta.dirname, "没有这个文件"), [], 1000), "missing");
});

test("Windows Hello 验证程序能运行并报告状态", { skip: process.platform !== "win32" }, async () => {
  const file = fileURLToPath(new URL("../vendor/hello/win-x64/tessera-hello.exe", import.meta.url));
  assert.ok(fs.existsSync(file), "已编译");
  const status = await runHelper(file, ["check"], 20_000);
  console.log("Windows Hello:", status);
  assert.match(status, /^(available|device-not-present|not-configured|disabled-by-policy|device-busy)$/);
  assert.equal(await runHelper(file, [], 20_000), "usage");
  // 没有设置 Windows Hello 的机器（如 CI）立即返回原因，不会弹窗等待。
  if (status !== "available") assert.equal(await runHelper(file, ["verify", "0", "登录 中文"], 20_000), status);
});
