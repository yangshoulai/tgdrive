// 下载并安装新版本（docs/desktop-client-design.md §8）：指向对应发布的附件、进度、就绪后安装、不支持或失败时退回下载页。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { UpdateInstaller, githubFeed } from "../dist/installer.js";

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
