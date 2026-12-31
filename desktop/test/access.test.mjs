import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Accounts } from "../dist/accounts.js";
import { BiometricLogin } from "../dist/biometric-login.js";
import { BiometricUnlock } from "../dist/biometric.js";
import { PlatformLogins } from "../dist/fetcher/logins.js";
import { Tickets, parseInput } from "../dist/fetcher/probe.js";
import { YtDlp } from "../dist/fetcher/ytdlp.js";
import { createVerifier, runHelper } from "../dist/verifier.js";

describe("多账号", () => {
  // 多账号（docs/desktop-client-design.md §7.10）：登录状态的保存、切换、失效与移除。
  const dirs = []; after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
  const flip = data => Buffer.from([...data].map(byte => byte ^ 0x5a));
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-accounts-")); dirs.push(dir);
    const options = { file: path.join(dir, "accounts.bin"), seal: async text => flip(Buffer.from(text)), open: async data => flip(data).toString() };
    return { options, load: () => Accounts.load(options) };
  };
  const cookie = (value, expires = Date.now() + 60_000) => ({ name: "tg_session", value, path: "/api", expires });
  const alice = { bucket_id: 1, username: "alice@example.com", display_name: "小艾" }, bob = { bucket_id: 2, username: "bob@example.com" };

  test("切换：存下当前账号的登录，换上目标账号的；重启后仍然可用", async () => {
    const { options, load } = setup(), accounts = await load();
    await accounts.signedIn(alice);
    assert.deepEqual(await accounts.leave([cookie("a")], null), []);
    assert.equal(accounts.active, null);
    await accounts.signedIn(bob);
    assert.equal(accounts.slot, "a2"); // 第一个账号沿用旧文件，之后的各用各的
    assert.deepEqual((await accounts.leave([cookie("b")], 1)).map(item => item.value), ["a"]);
    assert.equal(accounts.slot, "");
    assert(!fs.readFileSync(options.file).includes("alice@example.com"));
    const again = await load();
    assert.deepEqual(again.list().map(item => [item.id, item.name, item.active, item.signedIn]), [[1, "小艾", true, true], [2, "bob@example.com", false, true]]);
    assert.deepEqual((await again.leave([cookie("a2")], 2)).map(item => item.value), ["b"]);
  });

  test("没有选保持登录的账号重启后需要重新登录，过期的登录不会换上", async () => {
    const { load } = setup(), accounts = await load();
    await accounts.signedIn(alice); await accounts.leave([cookie("a", null)], null); await accounts.signedIn(bob);
    assert.equal(accounts.list()[0].signedIn, true);
    assert.equal((await load()).list()[0].signedIn, false);
    await accounts.leave([cookie("b", Date.now() + 5)], 1);
    assert.deepEqual(await accounts.leave([cookie("a")], 2, Date.now() + 1000), []);
  });

  test("失效后保留账号，移除后腾出的位置不影响其他账号", async () => {
    const { load } = setup(), accounts = await load();
    await accounts.signedIn(alice); await accounts.leave([cookie("a")], null); await accounts.signedIn(bob);
    await accounts.expired();
    assert.deepEqual(accounts.list().map(item => [item.id, item.active, item.signedIn]), [[1, false, true], [2, false, false]]);
    await accounts.signedIn(bob); await accounts.remove(1);
    assert.equal(accounts.slot, "a2"); assert.equal(accounts.list().length, 1);
  });

  test("写入失败时不切换", async () => {
    const { options, load } = setup(), accounts = await load();
    await accounts.signedIn(alice);
    const { seal } = options; options.seal = async () => { throw new Error("钥匙串不可用"); };
    await assert.rejects(accounts.leave([cookie("a")], null), /钥匙串/);
    assert.equal(accounts.active, 1);
    options.seal = seal; await accounts.leave([cookie("a")], null); assert.equal(accounts.active, null);
  });
});

describe("平台账号", () => {
  // 平台账号（docs/desktop-client-design.md §7.9「平台登录」）：加密保存、应用内登录现取、解析时使用、成功时记住、被拒绝时清除。
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tessera-logins-"));
  const crypt = { encrypt: text => "e:" + Buffer.from(text).reverse().toString("base64"), decrypt: text => Buffer.from(text.slice(2), "base64").reverse().toString() };
  const X_LOGIN = "auth_token=good-token; ct0=csrf";

  test("平台账号：加密保存、重启后读回，应用内登录每次从会话现取，清除时一并清掉会话", async () => {
    const root = tmp();
    try {
      const file = path.join(root, "platform-logins.json");
      let live = null, cleared = [];
      const options = { file, ...crypt, live: async () => live, clearLive: async site => { cleared.push(site); } };
      const logins = new PlatformLogins(options);
      assert.throws(() => logins.save("x", "ct0=only-csrf", "import"), /没有 X 的登录凭据/);
      logins.save("x", X_LOGIN, "saved");
      assert.doesNotMatch(fs.readFileSync(file, "utf8"), /good-token/, "文件里没有明文");
      const again = new PlatformLogins(options);
      assert.deepEqual(again.list().map(item => [item.site, item.source]), [["x", "saved"]]);
      assert.match(await again.get("x"), /\tauth_token\tgood-token$/m);

      again.markLogin("x");
      assert.equal(await again.get("x"), null, "会话里还没有登录");
      live = ".x.com\tTRUE\t/\tTRUE\t0\tauth_token\tfrom-session\n";
      assert.equal(await again.get("x"), live);
      await again.clear("x");
      assert.deepEqual(again.list(), []);
      assert.deepEqual(cleared, ["x"]);

      // 钥匙串更换后解不开：当作没有保存，不影响启动。
      again.save("youtube", "SID=s; SAPISID=a", "import");
      const broken = new PlatformLogins({ ...options, decrypt: () => { throw new Error("钥匙串已更换"); } });
      assert.deepEqual(broken.list(), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("本机解析：没有提供 Cookie 时用保存的账号，提供了带登录凭据的 Cookie 且成功时记住，平台拒绝时清除",
    { skip: process.platform === "win32" && "用 shell 脚本模拟 yt-dlp" }, async () => {
    const root = tmp();
    try {
      const fake = path.join(root, "yt-dlp");
      // 带 good-token 的 Cookie 返回视频；带 bad-token 的被拒绝；没有 Cookie 时以访客身份找不到视频。
      fs.writeFileSync(fake, `#!/bin/sh
cookies=""
while [ $# -gt 0 ]; do [ "$1" = "--cookies" ] && cookies="$2"; shift; done
if [ -n "$cookies" ] && grep -q good-token "$cookies"; then echo '{"id":"1","title":"clip","formats":[{"vcodec":"avc1","height":720}]}'; exit 0; fi
if [ -n "$cookies" ] && grep -q bad-token "$cookies"; then echo "ERROR: [twitter] 1: Could not authenticate you" >&2; exit 1; fi
echo "[twitter] 1: Downloading guest token" >&2
echo "ERROR: [twitter] 1: No video could be found in this tweet" >&2
exit 1
`, { mode: 0o755 });
      const platform = new YtDlp({ dir: root, fetcher: () => { throw new Error("不应联网"); }, node: null, ffmpeg: () => null, binary: fake });
      const logins = new PlatformLogins({ file: path.join(root, "logins.json"), ...crypt });
      const parse = cookies => parseInput({ fetcher: () => { throw new Error("不应联网"); }, tickets: new Tickets(), input: "https://x.com/u/status/1",
        type: "auto", ffmpeg: true, signal: new AbortController().signal, platform, cookies, logins });

      const first = await parse(X_LOGIN);
      assert.equal(first.candidates.length, 1);
      assert.deepEqual(logins.list().map(item => item.source), ["saved"], "成功后记住");
      const second = await parse("");
      assert.equal(second.candidates.length, 1, "之后不提供 Cookie 也能解析");

      logins.save("x", "auth_token=bad-token; ct0=csrf", "import");
      await assert.rejects(parse(""), /保存的 X 登录已失效，已清除/);
      assert.deepEqual(logins.list(), [], "被拒绝后清除");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("系统身份验证", () => {
  // 系统身份验证（src/verifier.ts）：Touch ID、Windows Hello 小程序的结果处理；在 Windows 上运行编译出的程序。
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
});

describe("Touch ID 解锁私密空间", () => {
  // Touch ID 解锁私密空间（docs/desktop-client-design.md §4.6）：保存、归属、解锁、失效与关闭。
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
});

describe("Touch ID 登录", () => {
  // 用 Touch ID／Windows Hello 登录（docs/desktop-client-design.md §4.6）：询问、保存、登录、失效、移除与中途改变。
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
});
