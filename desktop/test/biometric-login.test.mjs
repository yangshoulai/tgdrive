// 用 Touch ID／Windows Hello 登录（docs/desktop-client-design.md §4.6）：询问、保存、登录、失效、移除与中途改变。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { BiometricLogin } from "../dist/biometric-login.js";

const dirs = []; after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
const flip = data => Buffer.from([...data].map(byte => byte ^ 0x5a));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-login-")); dirs.push(dir);
  const file = path.join(dir, "quick-login.json");
  const state = { me: { bucket_id: 1, username: "a@example.com", csrf_token: "csrf-1" }, server: "https://drive.example", supported: true, verify: true, confirm: true, status: 200,
    passwords: { "a@example.com": "right-a", "b@example.com": "right-b" }, prompts: [], confirms: 0, submits: [] };
  const answer = value => typeof value === "function" ? value() : value;
  const options = {
    file, server: () => state.server,
    verifier: { label: "Windows Hello", available: async () => state.supported, verify: async reason => { state.prompts.push(reason); return answer(state.verify); } },
    upstream: async (route, init) => {
      if (route === "/api/auth/v1/me") return state.me ? json(200, state.me) : json(401, {});
      assert.equal(route, "/api/user/v1/private/unlock"); assert.equal(init.headers["x-csrf-token"], "csrf-1");
      return JSON.parse(init.body).password === state.passwords[state.me.username] ? json(200, { access: "x" }) : json(400, { error: { message: "登录密码不正确" } });
    },
    submit: async body => {
      state.submits.push(body);
      if (state.status !== 200) return json(state.status, { error: { message: "服务器忙" } });
      return state.passwords[body.username] === body.password ? json(200, { username: body.username, csrf_token: "new" }) : json(401, {});
    },
    confirm: async () => { state.confirms++; return answer(state.confirm); },
    encrypt: async text => flip(Buffer.from(text)), decrypt: async data => flip(data).toString(),
  };
  return { state, file, options, login: new BiometricLogin(options) };
}

test("密码登录后询问启用；保存的不是明文；退出登录和重启后仍能登录，密码不返回", async () => {
  const { login, state, file, options } = setup();
  assert.deepEqual(await login.list(), []);
  assert.equal(await login.offer("right-a"), true);
  assert.ok(!fs.readFileSync(file, "utf8").includes("right-a"));
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await login.status(), { supported: true, enabled: true });
  state.me = null; // 已退出登录
  const next = new BiometricLogin(options);
  assert.deepEqual(await next.list(), ["a@example.com"]);
  const session = await next.login("a@example.com", false);
  assert.deepEqual(session, { username: "a@example.com", csrf_token: "new" });
  assert.deepEqual(state.submits, [{ username: "a@example.com", password: "right-a", remember: false }]);
  assert.match(state.prompts.at(-1), /登录 a@example.com/);
});

test("已启用时只更新密码；选了暂不以后不再询问，仍可在设置里开启", async () => {
  const { login, state, options } = setup();
  await login.offer("old"); await login.offer("right-a");
  assert.equal(state.confirms, 1);
  await login.login("a@example.com", true);
  assert.equal(state.submits[0].password, "right-a");
  const other = setup();
  other.state.confirm = false;
  assert.equal(await other.login.offer("right-a"), false);
  assert.equal(await new BiometricLogin(other.options).offer("right-a"), false);
  assert.equal(other.state.confirms, 1);
  assert.deepEqual(await other.login.list(), []);
  await assert.rejects(other.login.enable("wrong"), /登录密码不正确/);
  assert.equal(await other.login.enable("right-a"), true);
  assert.deepEqual(await other.login.list(), ["a@example.com"]);
  await other.login.disable();
  assert.deepEqual(await other.login.list(), []);
  assert.ok(!fs.readFileSync(other.file, "utf8").includes(flip(Buffer.from("right-a")).toString("base64")), "关闭后不留密码");
  void options;
});

test("系统验证没通过时不提交；不支持时不列出，也不能登录", async () => {
  const { login, state } = setup();
  await login.offer("right-a");
  state.verify = false;
  await assert.rejects(login.login("a@example.com", true), /没有通过验证/);
  assert.equal(state.submits.length, 0);
  assert.deepEqual(await login.list(), ["a@example.com"], "取消后仍可重试");
  state.verify = true; state.supported = false;
  assert.deepEqual(await login.list(), []);
  await assert.rejects(login.login("a@example.com", true), /不能用 Windows Hello/);
  await assert.rejects(login.enable("right-a"), /不能使用 Windows Hello/);
  await assert.rejects(login.login("nobody@example.com", true), /请输入密码/);
});

test("密码已失效时删除；锁定、限流与服务器出错时保留", async () => {
  const { login, state } = setup();
  await login.offer("right-a");
  for (const [status, message] of [[503, /已锁定/], [429, /15 分钟/], [500, /服务器忙/]]) {
    state.status = status;
    await assert.rejects(login.login("a@example.com", true), message);
  }
  assert.deepEqual(await login.list(), ["a@example.com"]);
  state.status = 200; state.passwords["a@example.com"] = "changed";
  await assert.rejects(login.login("a@example.com", true), /密码已修改/);
  assert.deepEqual(await login.list(), []);
});

test("多个账号互不影响；移除、修改密码、改邮箱与更换服务器", async () => {
  const { login, state } = setup();
  await login.offer("right-a");
  state.me = { bucket_id: 2, username: "b@example.com", csrf_token: "csrf-1" };
  await login.offer("right-b");
  assert.deepEqual(await login.list(), ["a@example.com", "b@example.com"]);
  login.renamed(2, "b2@example.com");
  assert.deepEqual(await login.list(), ["a@example.com", "b2@example.com"]);
  login.forget("a@example.com");
  assert.deepEqual(await login.list(), ["b2@example.com"]);
  state.server = "https://other.example";
  assert.deepEqual(await login.list(), []);
  await assert.rejects(login.login("b2@example.com", true), /请输入密码/);
  state.server = "https://drive.example";
  login.changed(2);
  assert.deepEqual(await login.list(), []);
  await login.offer("right-b"); login.clear();
  assert.deepEqual(await login.list(), []);
});

test("等待系统验证期间更换服务器或移除账号：不提交，也不保存", async () => {
  for (const change of ["clear", "forget", "server"]) {
    const { login, state } = setup();
    await login.offer("right-a");
    const waiting = Promise.withResolvers(), started = Promise.withResolvers();
    state.verify = () => { started.resolve(); return waiting.promise; };
    const running = login.login("a@example.com", true);
    await started.promise;
    await assert.rejects(login.login("a@example.com", true), /正在登录/);
    if (change === "server") state.server = "https://other.example"; else login[change]("a@example.com");
    waiting.resolve(true);
    await assert.rejects(running, /已改变/);
    assert.equal(state.submits.length, 0);
  }
  const { login, state } = setup();
  const waiting = Promise.withResolvers(), started = Promise.withResolvers();
  state.verify = () => { started.resolve(); return waiting.promise; };
  const enrolling = login.offer("right-a");
  await started.promise; login.clear(); waiting.resolve(true);
  assert.equal(await enrolling, false);
  assert.deepEqual(await login.list(), []);
});
