import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path, { basename, join } from "node:path";
import { describe, test } from "node:test";
import { UpdateInstaller, githubFeed } from "../dist/installer.js";
import { replace, replaceSync } from "../dist/replace.js";
import { wipeAppData } from "../dist/reset.js";
import { UpdateChecker, compareVersions, newestRelease } from "../dist/update.js";
import { due, macJob, step } from "../scripts/mac-fallback.mjs";
import { namesFor, publishMac } from "../scripts/publish-mac.mjs";

describe("检查新版本", () => {
  // 检查新版本（docs/desktop-client-design.md §8）：只看 desktop-v 标签、通道、版本比较、每个版本只提示一次。
  const release = (tag, extra = {}) => ({ tag_name: tag, html_url: `https://github.com/o/r/releases/tag/${tag}`, draft: false, prerelease: false, name: tag, ...extra });

  test("版本比较遵循语义化版本，预发布低于正式版", () => {
    assert.ok(compareVersions("1.2.0", "1.10.0") < 0);
    assert.ok(compareVersions("1.0.0", "1.0.0-beta.2") > 0);
    assert.ok(compareVersions("1.0.0-beta.10", "1.0.0-beta.2") > 0);
    assert.ok(compareVersions("1.0.0-alpha", "1.0.0-beta") < 0);
    assert.equal(compareVersions("0.0.1", "0.0.1"), 0);
  });

  test("只看桌面端的发布：跳过服务端标签、草稿；正式版通道跳过预发布", () => {
    const list = [release("v9.0.0"), release("desktop-v1.2.0", { draft: true }), release("desktop-v1.1.0"), release("desktop-v1.3.0-beta.1", { prerelease: true }),
      release("desktop-v0.9.0"), { tag_name: "desktop-v2.0.0", html_url: "https://evil.example/x" }];
    assert.equal(newestRelease(list, "1.0.0", "release")?.version, "1.1.0");
    assert.equal(newestRelease(list, "1.0.0", "prerelease")?.version, "1.3.0-beta.1");
    assert.equal(newestRelease(list, "1.1.0", "release"), null);
    assert.equal(newestRelease(list, "1.0.0", "off"), null);
    assert.equal(newestRelease("not a list", "1.0.0", "release"), null);
  });

  test("当前是预发布版时，正式版通道也接受更新的预发布版", () => {
    const list = [release("desktop-v1.0.0-beta.1", { prerelease: true }), release("desktop-v1.0.0-beta.2", { prerelease: true })];
    assert.equal(newestRelease(list, "1.0.0-beta.1", "release")?.version, "1.0.0-beta.2");
    assert.equal(newestRelease(list, "1.0.0-beta.2", "release"), null);
    assert.equal(newestRelease([...list, release("desktop-v1.0.0")], "1.0.0-beta.2", "release")?.version, "1.0.0");
    assert.equal(newestRelease(list, "1.0.0-beta.1", "off"), null);
    // 装的是正式版时仍然跳过预发布版。
    assert.equal(newestRelease([release("desktop-v1.1.0-beta.1", { prerelease: true })], "1.0.0", "release"), null);
  });

  test("检查：成功时报告新版本，同一版本只提示一次；失败时给出原因；关闭时只在手动检查时请求", async () => {
    let channel = "release", calls = 0, response = () => new Response(JSON.stringify([release("desktop-v1.1.0")]), { status: 200 });
    const found = [], states = [];
    const checker = new UpdateChecker({ repository: "o/r", current: "1.0.0", channel: () => channel,
      fetch: async url => { calls++; assert.equal(url, "https://api.github.com/repos/o/r/releases?per_page=50"); return response(); },
      changed: state => states.push(state), found: value => found.push(value.version) });
    assert.equal((await checker.check()).available?.version, "1.1.0");
    await checker.check();
    assert.deepEqual(found, ["1.1.0"]);
    response = () => new Response("{}", { status: 500 });
    assert.match((await checker.check()).error, /GitHub 返回 500/);
    channel = "off";
    const before = calls;
    await checker.check();
    assert.equal(calls, before, "关闭后不自动检查");
    response = () => new Response("[]", { status: 200 });
    assert.equal((await checker.check(true)).available, null);
    assert.equal(calls, before + 1);
    assert.ok(states.some(state => state.checking));
  });

  test("接口额度用完时改读发布订阅；订阅也没有结果时说明多久后再试", async () => {
    const entry = tag => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><updated>2026-12-29T06:54:49Z</updated><title>${tag}</title></entry>`;
    let feed = () => new Response(`<feed><id>tag:github.com,2008:https://github.com/o/r/releases</id>${["v9.0.0", "desktop-v1.0.0-beta.3", "desktop-v1.0.0-beta.2"].map(entry).join("")}</feed>`);
    const urls = [], make = current => new UpdateChecker({ repository: "o/r", current, channel: () => "release",
      fetch: async url => { urls.push(url); return url.endsWith(".atom") ? feed()
        : new Response("{}", { status: 403, headers: { "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1500) } }); },
      changed: () => {}, found: () => {} });
    const state = await make("1.0.0-beta.2").check();
    assert.equal(state.error, null);
    assert.equal(state.available?.version, "1.0.0-beta.3");
    assert.equal(state.available?.url, "https://github.com/o/r/releases/tag/desktop-v1.0.0-beta.3");
    assert.deepEqual(urls, ["https://api.github.com/repos/o/r/releases?per_page=50", "https://github.com/o/r/releases.atom"]);
    assert.deepEqual([(await make("1.0.0-beta.3").check()).available, (await make("1.0.0-beta.3").check()).error], [null, null]);
    for (const failing of [() => new Response(`<feed>${entry("v9.0.0")}</feed>`), () => new Response("", { status: 502 }), () => { throw new Error("断网"); }]) {
      feed = failing;
      assert.match((await make("1.0.0-beta.2").check()).error, /共用次数.*约 2[45] 分钟后再试/);
    }
  });
});

describe("安装新版本", () => {
  // 下载并安装新版本（docs/desktop-client-design.md §8）：指向对应发布的附件、进度、就绪后安装、不支持或失败时退回下载页。
  const release = version => ({ version, url: `https://github.com/o/r/releases/tag/desktop-v${version}`, name: version, publishedAt: null, prerelease: false });

  class FakeUpdater extends EventEmitter {
    autoDownload = false; autoInstallOnAppQuit = false; allowPrerelease = false; allowDowngrade = true; disableDifferentialDownload = false;
    feeds = []; installs = []; checks = 0;
    constructor(script) { super(); this.script = script; }
    setFeedURL(options) { this.feeds.push(options); }
    async checkForUpdates() { this.checks++; return this.script(this); }
    quitAndInstall(...args) { this.installs.push(args); }
  }

  function setup(script, unsupported = () => null) {
    const states = [], ready = [];
    let updater = null;
    const installer = new UpdateInstaller({ unsupported, updater: () => (updater = new FakeUpdater(script)), feed: githubFeed("o/r"),
      changed: state => states.push(state.phase), ready: version => ready.push(version) });
    return { installer, states, ready, get updater() { return updater; } };
  }

  test("下载到对应发布的附件，报告进度，就绪后重启安装", async () => {
    const run = setup(async updater => {
      updater.emit("download-progress", { percent: 42.4 });
      updater.emit("update-downloaded", { version: "1.1.0" });
    });
    assert.equal(run.installer.install(), false, "没下载好时不安装");
    const state = await run.installer.prepare(release("1.1.0"));
    assert.equal(state.phase, "ready");
    assert.deepEqual(run.updater.feeds, [{ provider: "generic", url: "https://github.com/o/r/releases/download/desktop-v1.1.0/" }]);
    assert.equal(run.updater.autoDownload, true);
    assert.equal(run.updater.autoInstallOnAppQuit, true);
    assert.equal(run.updater.allowDowngrade, false);
    assert.ok(run.states.includes("downloading"));
    assert.deepEqual(run.ready, ["1.1.0"]);
    await run.installer.prepare(release("1.1.0"));
    assert.equal(run.updater.checks, 1, "同一版本不重复下载");
    assert.equal(run.installer.install(), true);
    assert.deepEqual(run.updater.installs, [[true, true]]);
  });

  test("不能自动安装时只提示（打开下载页），不创建 updater", async () => {
    const run = setup(async () => assert.fail("不应下载"), () => "这个版本不能自动更新");
    const state = await run.installer.prepare(release("1.1.0"));
    assert.equal(state.phase, "manual");
    assert.equal(state.error, "这个版本不能自动更新");
    assert.equal(run.updater, null);
  });

  test("失败时给出说明，可以再试；发布里没有这个平台的安装包也算失败", async () => {
    let mode = "signature";
    const run = setup(async updater => {
      if (mode === "signature") updater.emit("error", new Error("Code signature at URL did not pass validation"));
      else if (mode === "missing") updater.emit("update-not-available", {});
      else updater.emit("update-downloaded", { version: "1.2.0" });
    });
    let state = await run.installer.prepare(release("1.1.0"));
    assert.equal(state.phase, "failed");
    assert.match(state.error, /签名/);
    mode = "missing";
    state = await run.installer.prepare(release("1.1.0"));
    assert.match(state.error, /没有这个平台/);
    mode = "ok";
    state = await run.installer.prepare(release("1.2.0"));
    assert.equal(state.phase, "ready");
    assert.equal(state.version, "1.2.0");
    run.updater.emit("error", new Error("late"));
    assert.equal(run.installer.state.phase, "ready", "就绪后的错误不覆盖状态");
  });

  test("检查后的下载 Promise 失败可重试，过期下载的拒绝不覆盖新版本", async () => {
    const reject = [];
    const run = setup(async () => ({ downloadPromise: new Promise((_, fail) => reject.push(fail)) }));
    await run.installer.prepare(release("1.1.0"));
    reject[0](new Error("ERR_CONNECTION_CLOSED"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(run.installer.state.phase, "failed");
    await run.installer.prepare(release("1.1.0"));
    run.updater.emit("error", new Error("断网"));
    await run.installer.prepare(release("1.2.0"));
    reject[1](new Error("上次下载失败"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(run.installer.state.phase, "downloading");
    assert.equal(run.installer.state.version, "1.2.0");
  });
});

describe("macOS 安装包补传", () => {
  // 模拟 GitHub 同名附件冲突，不访问网络、证书或真实 Release。
  const tag = "desktop-v1.2.3-beta.4", names = namesFor(tag);
  test("只在同一发布的 macOS 作业等待满五分钟时打包", () => {
    const job = { head_sha: "abc", labels: ["macos-latest"], created_at: new Date(0).toISOString(), status: "queued" };
    const run = { id: 23, head_sha: "abc", head_branch: tag, event: "release", path: ".github/workflows/desktop.yml" };
    const result = macJob(tag, "abc", url => url.startsWith("actions/workflows/")
      ? { workflow_runs: [{ ...run, head_branch: "v2.4.0", id: 22 }, run] }
      : (assert.match(url, /runs\/23\/jobs/), { jobs: [{ ...job, labels: ["windows-latest"] }, job] }));
    assert.equal(result, job);
    assert.equal(due(job, 299999), false);
    assert.equal(due(job, 300000), true);
    for (const patch of [{ status: "in_progress" }, { status: "completed" }, { runner_id: 11 }, { runner_name: "mac" }])
      assert.equal(due({ ...job, ...patch }, 600000), false);
  });

  test("云端失败后重跑又在排队时仍会兜底，附件传齐才不再检查", () => {
    const job = { created_at: new Date(0).toISOString(), status: "queued" }, all = names.map(name => ({ name, state: "uploaded", size: 1 }));
    assert.equal(step({ ...job, status: "in_progress", runner_name: "mac" }, names, [], 600000), "later");
    assert.equal(step({ status: "completed" }, names, [], 600000), "later", "失败后留着，等重跑");
    assert.equal(step(job, names, [], 299999), "wait");
    assert.equal(step(job, names, [{ name: "latest.yml", state: "uploaded", size: 1 }], 300000), "build", "Windows 附件不影响");
    assert.equal(step(job, names, all.slice(0, 1), 300000), "done", "云端已经开始上传，不能混入");
    for (const status of ["queued", "in_progress", "completed"]) assert.equal(step({ ...job, status }, names, all, 600000), "done");
  });

  function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "tessera-upload-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of names) writeFileSync(join(dir, name), name.endsWith(".yml") ? "version: 1.2.3-beta.4\n" : name);
    const assets = [];
    const upload = file => {
      const name = basename(file);
      assert.ok(!assets.some(a => a.name === name), "不应重复上传 " + name);
      const data = readFileSync(file);
      assets.push({ id: assets.length + 1, name, state: "uploaded", size: data.length, digest: "sha256:" + createHash("sha256").update(data).digest("hex") });
    };
    return { dir, assets, upload, read: () => ({ id: 42, assets }), wait: async () => {} };
  }

  test("首个附件被另一端抢先创建时停止写入，已完整的发布不再上传", async t => {
    const f = fixture(t);
    let attempts = 0;
    const conflict = { ...f, upload(file) {
      attempts++;
      assert.equal(basename(file), names[0]);
      f.upload(file);
      throw new Error("already_exists");
    }, wait() { for (const name of names.slice(1)) f.upload(join(f.dir, name)); } };
    await publishMac(tag, f.dir, conflict);
    await publishMac(tag, f.dir, conflict);
    assert.equal(attempts, 1);
  });

  test("同一批次断线后只补缺失附件，清单最后上传，其他构建不能混入", async t => {
    const f = fixture(t), other = fixture(t);
    await assert.rejects(publishMac(tag, f.dir, { ...f, upload(file) {
      if (f.assets.length === 3) throw new Error("断网");
      f.upload(file);
    } }), /未能确认附件/);
    await assert.rejects(publishMac(tag, other.dir, { ...f, upload: () => assert.fail("非原上传者") }), /另一端未传齐/);
    await publishMac(tag, f.dir, { ...f, upload(file) {
      f.upload(file);
      if (f.assets.length === 4) throw new Error("上传成功后连接中断");
    } });
    assert.deepEqual(f.assets.map(a => a.name), names);
    assert.equal(f.assets.at(-1).name, "latest-mac.yml");
  });

  test("首个附件上传成功后查询断线，原目录重试不会重传首个附件", async t => {
    const f = fixture(t);
    await assert.rejects(publishMac(tag, f.dir, { ...f, read() {
      if (f.assets.length) throw new Error("模拟回读超时");
      return f.read();
    } }), /模拟回读超时/);
    await publishMac(tag, f.dir, f);
    assert.deepEqual(f.assets.map(a => a.name), names);
  });
});

describe("替换状态文件", () => {
  // 替换状态文件：Windows 上被短暂占用时重试，其他错误和其他系统直接报出来。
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
});

describe("重置应用", () => {
  // 只使用临时目录，不接触真实的应用数据。
  const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "x"); };
  function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-reset-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
  }

  test("重置删除索引、模型、本机副本、缓存与更新包，保留加密密钥和用户的文件", t => {
    const root = fixture(t), data = path.join(root, "Tessera"), storage = path.join(root, "disk", "Tessera Storage"), updates = path.join(root, "tessera-desktop-updater");
    for (const name of ["profiles/default/accounts/a/smart-index.sqlite", "tools/chinese-clip-b16-v1/model.onnx", "storage/a/blob", "open/a/draft", "Partitions/p/Cache/x",
      "Cache/x", "Local Storage/leveldb/x", "logs/main.log", "settings.json"]) write(path.join(data, name));
    write(path.join(data, "Local State")); write(path.join(data, "我的笔记.txt"));
    write(path.join(storage, "blob")); write(path.join(root, "disk", "照片.jpg")); write(path.join(updates, "pending", "update.zip"));
    assert.deepEqual(wipeAppData(data, { storage, updates }), []);
    assert.deepEqual(fs.readdirSync(data).sort(), ["Local State", "我的笔记.txt"].sort());
    assert.deepEqual(fs.readdirSync(path.join(root, "disk")), ["照片.jpg"]);
    assert.equal(fs.existsSync(updates), false);
  });

  test("存储位置不是应用自己建的文件夹时不删除", t => {
    const root = fixture(t), storage = path.join(root, "工作资料");
    write(path.join(storage, "合同.pdf"));
    wipeAppData(path.join(root, "Tessera"), { storage, updates: storage });
    assert.equal(fs.existsSync(path.join(storage, "合同.pdf")), true);
  });
});
