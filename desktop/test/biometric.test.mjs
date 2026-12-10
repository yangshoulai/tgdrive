// Touch ID 解锁私密空间（docs/desktop-client-design.md §4.6）：保存、归属、解锁、失效与关闭。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BiometricUnlock } from "../dist/biometric.js";

function setup({ password = "right-password", supported = true, prompt = true, confirm = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-bio-"));
  const state = { userId: 7, server: "https://drive.example", password, unlocks: [], prompts: 0, confirms: 0, prompt, confirm };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const upstream = async (route, init = {}) => {
    if (route === "/api/auth/v1/me") return json(200, { id: state.userId, csrf_token: "csrf-1" });
    if (route === "/api/user/v1/private/unlock") {
      assert.equal(init.headers["x-csrf-token"], "csrf-1");
      const { password: sent } = JSON.parse(init.body);
      state.unlocks.push(sent);
      return sent === state.password ? json(200, { access: "grant-" + state.unlocks.length, idle_seconds: 900 })
        : json(400, { error: { code: "bad_request", message: "登录密码不正确" } });
    }
    return json(404, {});
  };
  const bio = new BiometricUnlock({
    file: path.join(dir, "private-unlock.json"), upstream, server: () => state.server, supported: () => supported,
    prompt: async () => { state.prompts++; return typeof state.prompt === "function" ? state.prompt() : state.prompt; }, confirm: async () => { state.confirms++; return state.confirm; },
    // 测试用的可逆「加密」：只要求文件里不是明文。
    encrypt: async text => Buffer.from([...Buffer.from(text)].map(byte => byte ^ 0x5a)),
    decrypt: async data => Buffer.from([...data].map(byte => byte ^ 0x5a)).toString(),
  });
  return { bio, state, file: path.join(dir, "private-unlock.json") };
}

test("密码解锁后询问启用；保存的不是明文；之后用 Touch ID 解锁并由主进程提交", async () => {
  const { bio, state, file } = setup();
  assert.deepEqual(await bio.status(), { supported: true, enabled: false });
  assert.equal(await bio.offer("right-password"), true);
  assert.equal(state.confirms, 1);
  assert.ok(!fs.readFileSync(file, "utf8").includes("right-password"), "密码加密保存");
  assert.deepEqual(await bio.status(), { supported: true, enabled: true });
  const grant = await bio.unlock();
  assert.equal(grant.access, "grant-1");
  assert.deepEqual(state.unlocks, ["right-password"]);
  // 已启用后再用密码解锁：不再询问，只更新保存的密码。
  await bio.offer("right-password");
  assert.equal(state.confirms, 1);
});

test("拒绝启用后本次运行不再询问；系统验证没通过时不保存、不解锁", async () => {
  const { bio, state } = setup({ confirm: false });
  assert.equal(await bio.offer("right-password"), false);
  assert.equal(await bio.offer("right-password"), false);
  assert.equal(state.confirms, 1);
  const second = setup({ prompt: false });
  assert.equal(await second.bio.offer("right-password"), false);
  assert.equal((await second.bio.status()).enabled, false);
});

test("服务器拒绝保存的密码时删除，改回手动输入", async () => {
  const { bio, state } = setup();
  await bio.offer("right-password");
  state.password = "changed-elsewhere";
  await assert.rejects(bio.unlock(), /登录密码已修改/);
  assert.equal((await bio.status()).enabled, false);
});

test("换服务器或账号后不可用；关闭时删除；验证取消时不提交", async () => {
  const { bio, state } = setup();
  await bio.offer("right-password");
  state.userId = 8;
  assert.equal((await bio.status()).enabled, false);
  await assert.rejects(bio.unlock(), /还没有为这个账号启用/);
  state.userId = 7; state.server = "https://other.example";
  assert.equal((await bio.status()).enabled, false);
  state.server = "https://drive.example";
  state.prompt = false;
  await assert.rejects(bio.unlock(), /没有通过验证/);
  assert.equal(state.unlocks.length, 0);
  bio.disable();
  assert.equal((await bio.status()).enabled, false);
});

test("切换服务器时，中断尚在等待系统验证的 Touch ID 解锁", async () => {
  const { bio, state, file } = setup();
  await bio.offer("right-password");
  const prompt = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  state.prompt = () => { prompted.resolve(); return prompt.promise; };
  const unlocking = bio.unlock();
  await prompted.promise;
  bio.disable();
  state.server = "https://other.example";
  prompt.resolve(true);
  await assert.rejects(unlocking, /登录状态已改变/);
  assert.deepEqual(state.unlocks, []);
  assert.equal(fs.existsSync(file), false);
});

test("在设置里开启：先核对密码，错误时不保存；不支持时报错", async () => {
  const { bio } = setup();
  await assert.rejects(bio.enable("wrong"), /登录密码不正确/);
  assert.equal((await bio.status()).enabled, false);
  assert.equal(await bio.enable("right-password"), true);
  assert.equal((await bio.status()).enabled, true);
  const none = setup({ supported: false });
  assert.deepEqual(await none.bio.status(), { supported: false, enabled: false });
  await assert.rejects(none.bio.enable("right-password"), /不能使用 Touch ID/);
});
