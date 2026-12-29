// 检查新版本（docs/desktop-client-design.md §8）：只看 desktop-v 标签、通道、版本比较、每个版本只提示一次。
import assert from "node:assert/strict";
import { test } from "node:test";
import { UpdateChecker, compareVersions, newestRelease } from "../dist/update.js";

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
