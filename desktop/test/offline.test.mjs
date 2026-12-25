// 断网使用（docs/desktop-client-design.md §4.9 [2]）：界面静态文件与账号记录的本机留存、在线状态与退避探测。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Connectivity, OfflineShelf, defaultBackoff, unreachable } from "../dist/offline.js";

const ORIGIN = "https://drive.example";
const xor = data => Buffer.from([...data].map(byte => byte ^ 0x5a));
function shelf(dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-offline-")), extra = {}) {
  return { dir, shelf: new OfflineShelf({ dir, encrypt: xor, decrypt: xor, ...extra }) };
}
const url = (value) => new URL(value, "https://tessera.localhost");
const ok = (body, type = "text/html") => new Response(body, { status: 200, headers: { "content-type": type, "content-length": String(Buffer.byteLength(body)) } });

test("界面静态文件：成功时留一份，断网时返回它（不看查询参数）", async () => {
  const { dir, shelf: store } = shelf();
  const response = await store.remember(ORIGIN, url("/desktop/"), ok("<html>app</html>"));
  assert.equal(await response.text(), "<html>app</html>", "原响应照常返回给页面");
  await store.remember(ORIGIN, url("/desktop/app-1.js"), ok("console.log(1)", "text/javascript"));
  // 重启后仍然可用。
  const again = new OfflineShelf({ dir, encrypt: xor, decrypt: xor });
  const page = again.recall(ORIGIN, url("/desktop/?window=video"));
  assert.ok(page);
  assert.equal(page.headers.get("x-tessera-local"), "offline");
  assert.equal(page.headers.get("content-type"), "text/html");
  assert.equal(await page.text(), "<html>app</html>");
  assert.equal(await again.recall(ORIGIN, url("/desktop/app-1.js")).text(), "console.log(1)");
  assert.equal(again.recall("https://other.example", url("/desktop/")), null, "换了服务器不使用另一台服务器的界面");
  assert.equal(again.recall(ORIGIN, url("/desktop/missing.js")), null);
});

test("预览子窗口复用工作区入口，重启后仅按版本复用公开的播放器资源", async () => {
  const { dir, shelf: store } = shelf();
  const media = url("/preview-media-123456789abc.js");
  const response = ok("player", "text/javascript");
  response.headers.set("cache-control", "public, max-age=31536000, immutable");
  await store.remember(ORIGIN, media, response);
  await store.remember(ORIGIN, url("/desktop/"), ok("workspace"));
  assert.equal(await store.desktopAsset(ORIGIN, url("/desktop/?window=video")).text(), "workspace");
  // 设置窗口闲置销毁后重开：同样复用工作区已加载的入口，不排在后台读取后面等服务器。
  assert.equal(await store.desktopAsset(ORIGIN, url("/desktop/?window=settings")).text(), "workspace");
  assert.equal(store.desktopAsset(ORIGIN, url("/desktop/?window=other")), null);
  assert.equal(store.desktopAsset(ORIGIN, url("/desktop/")), null);
  assert.equal(store.desktopAsset(ORIGIN, url("/api/auth/v1/me")), null);
  const after = shelf(dir).shelf;
  assert.equal(after.desktopAsset(ORIGIN, url("/desktop/?window=video")), null);
  assert.equal(await after.desktopAsset(ORIGIN, media).text(), "player");
  assert.equal(after.desktopAsset(ORIGIN, url("/preview-media-223456789abc.js")), null);
  assert.equal(after.desktopAsset("https://other.example", media), null);
  assert.equal(after.desktopAsset(ORIGIN, url(media.pathname + "?other")), null);
  await after.remember(ORIGIN, media, ok("private", "text/javascript"));
  assert.equal(after.desktopAsset(ORIGIN, media), null);
});

test("带哈希的界面分块重启后直接用本机的，未带哈希或服务器没有声明不可变的仍然回源", async () => {
  const { dir, shelf: store } = shelf();
  const asset = (path, policy = "public, max-age=31536000, immutable") => {
    const response = ok(path, "text/javascript");
    response.headers.set("cache-control", policy);
    return store.remember(ORIGIN, url(path), response);
  };
  const kept = ["/desktop/app-0123456789ab.js", "/desktop/chunk-user-assistant-0123456789ab.js", "/engine-ABCD2345.js", "/desktop/app-069f61a1.js"];
  const refetched = ["/desktop/react.js", "/desktop/chunk-preview-resource.js", "/theme.js"];
  for (const path of [...kept, ...refetched]) await asset(path);
  await asset("/desktop/chunk-shell-ffffffffffff.js", "no-cache");
  const after = shelf(dir).shelf;
  for (const path of kept) assert.equal(await after.desktopAsset(ORIGIN, url(path)).text(), path);
  for (const path of [...refetched, "/desktop/chunk-shell-ffffffffffff.js"]) assert.equal(after.desktopAsset(ORIGIN, url(path)), null);
  // 本机文件被改动或损坏时不使用。
  for (const name of fs.readdirSync(dir)) if (name.endsWith(".bin")) fs.appendFileSync(path.join(dir, name), "x");
  assert.equal(shelf(dir).shelf.desktopAsset(ORIGIN, url(kept[0])), null);
});

test("记住上次的列表请求供启动预取，退出登录时删除", () => {
  const { dir, shelf: store } = shelf();
  store.rememberListing(ORIGIN, "/api/user/v1/list?prefix=a");
  store.flush();
  assert.deepEqual(shelf(dir).shelf.lastListing, { origin: ORIGIN, path: "/api/user/v1/list?prefix=a" });
  assert.ok(!fs.readFileSync(path.join(dir, "listing.bin")).includes("prefix"), "路径加密保存");
  store.forgetRecords();
  assert.equal(shelf(dir).shelf.lastListing, null);
});

test("接口与分享页不保存；账号记录加密保存，401 时删除", async () => {
  const { dir, shelf: store } = shelf();
  await store.remember(ORIGIN, url("/api/user/v1/files?prefix="), ok("{}", "application/json"));
  await store.remember(ORIGIN, url("/s/token"), ok("<html>share</html>"));
  assert.equal(store.recall(ORIGIN, url("/api/user/v1/files?prefix=")), null);
  assert.equal(store.recall(ORIGIN, url("/s/token")), null);

  const me = JSON.stringify({ username: "demo@example.com", role: "user" });
  await store.remember(ORIGIN, url("/api/auth/v1/me"), ok(me, "application/json"));
  const files = fs.readdirSync(dir).filter(name => name.endsWith(".bin")).map(name => fs.readFileSync(path.join(dir, name), "utf8"));
  assert.ok(files.length === 1 && !files[0].includes("demo@example.com"), "账号记录不以明文落盘");
  assert.deepEqual(await store.recall(ORIGIN, url("/api/auth/v1/me")).json(), JSON.parse(me));

  await store.remember(ORIGIN, url("/api/auth/v1/me"), new Response("{}", { status: 401 }));
  assert.equal(store.recall(ORIGIN, url("/api/auth/v1/me")), null, "会话失效后不再返回旧记录");
});

test("非 200、已来自本机或过大的响应不保存", async () => {
  const { shelf: store } = shelf();
  await store.remember(ORIGIN, url("/desktop/a.js"), new Response("nope", { status: 404 }));
  await store.remember(ORIGIN, url("/desktop/b.js"), new Response("x", { status: 200, headers: { "x-tessera-local": "hit" } }));
  await store.remember(ORIGIN, url("/desktop/c.js"), new Response("x", { status: 200, headers: { "content-length": String(64 * 1024 * 1024) } }));
  await store.remember(ORIGIN, url("/stream"), new Response("data: 1", { status: 200, headers: { "content-type": "text/event-stream" } }));
  await store.remember(ORIGIN, url("/desktop/d.js"), new Response("x", { status: 200, headers: { "content-type": "text/javascript", "cache-control": "no-store" } }));
  assert.equal(store.size, 0, "流式响应与 no-store 不保存");
});

test("退出登录只删账号记录；超过上限时先删最久没用的静态文件", async () => {
  let now = 1000;
  const { shelf: store } = shelf(undefined, { now: () => now, maxTotal: 10 });
  await store.remember(ORIGIN, url("/api/auth/v1/me"), ok("{}", "application/json"));
  await store.remember(ORIGIN, url("/desktop/old.js"), ok("1234"));
  now = 2000;
  await store.remember(ORIGIN, url("/desktop/new.js"), ok("5678"));
  now = 3000;
  await store.remember(ORIGIN, url("/desktop/newest.js"), ok("90ab"));
  assert.equal(store.recall(ORIGIN, url("/desktop/old.js")), null, "最久没用的被删除");
  assert.ok(store.recall(ORIGIN, url("/desktop/newest.js")));
  assert.ok(store.recall(ORIGIN, url("/api/auth/v1/me")), "账号记录不参与淘汰");
  store.forgetRecords();
  assert.equal(store.recall(ORIGIN, url("/api/auth/v1/me")), null);
  assert.ok(store.recall(ORIGIN, url("/desktop/newest.js")), "界面文件保留");
});

test("账号记录清除后，旧响应即使读完也不会重新保存", async () => {
  const { shelf: store } = shelf();
  const me = url("/api/auth/v1/me");
  const late = store.remember(ORIGIN, me, ok('{"id":7}', "application/json"));
  store.forgetRecords();
  assert.deepEqual(await (await late).json(), { id: 7 });
  assert.equal(store.recall(ORIGIN, me), null);
});

function manualTimers() {
  const pending = [];
  return {
    pending,
    setTimer: (fn, ms) => { const timer = { fn, ms }; pending.push(timer); return timer; },
    clearTimer: timer => { const index = pending.indexOf(timer); if (index >= 0) pending.splice(index, 1); },
    async fire() { const timer = pending.shift(); assert.ok(timer, "应有待执行的探测"); timer.fn(); await new Promise(resolve => setImmediate(resolve)); return timer.ms; },
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("在线状态：转发失败且立即探测也失败才转为离线，按退避探测，探测成功后恢复", async () => {
  const timers = manualTimers();
  const changes = [];
  let reachable = false, probes = 0;
  const state = new Connectivity({ probe: async () => { probes++; return reachable; }, changed: (online, reason) => changes.push(online ? true : reason), ...timers });
  assert.equal(state.online, true);
  state.report(false, "GET /api/user/v1/list：HTTP 502");
  state.report(false, "GET /api/user/v1/me：HTTP 502");
  assert.equal(state.online, true, "确认之前仍算在线");
  await settle();
  assert.deepEqual(changes, ["GET /api/user/v1/list：HTTP 502"], "重复的失败只确认、通知一次，并带上触发的请求");
  changes[0] = false;
  assert.equal(timers.pending.length, 1, "只排一次探测");
  assert.equal(await timers.fire(), 2000);
  assert.equal(await timers.fire(), 4000, "失败后等待时间翻倍");
  reachable = true;
  assert.equal(await timers.fire(), 8000);
  assert.equal(state.online, true);
  assert.deepEqual(changes, [false, true]);
  assert.equal(probes, 4, "一次确认探测＋三次退避探测");
  assert.equal(timers.pending.length, 0, "恢复后不再探测");
});

test("在线状态：偶尔一个请求失败但服务器能连上时不转为离线", async () => {
  const timers = manualTimers();
  const changes = [];
  let probes = 0;
  const state = new Connectivity({ probe: async () => { probes++; return true; }, changed: online => changes.push(online), ...timers });
  state.report(false, "POST /api/user/v1/uploads：net::ERR_CONNECTION_RESET");
  await settle();
  assert.equal(state.online, true);
  assert.deepEqual(changes, []);
  assert.equal(probes, 1);
  assert.equal(timers.pending.length, 0);
});

test("在线状态：任何一次成功的转发立即恢复；check 立刻探测并重置退避", async () => {
  const timers = manualTimers();
  const changes = [];
  let reachable = false;
  const state = new Connectivity({ probe: async () => reachable, changed: online => changes.push(online), ...timers });
  state.report(false);
  await settle();
  await timers.fire(); await timers.fire();
  state.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.pending[0].ms, 2000, "check 之后从头退避");
  state.report(true);
  assert.equal(state.online, true);
  assert.equal(timers.pending.length, 0);
  assert.deepEqual(changes, [false, true]);
});

test("在线状态：系统报告没有网络时不探测", async () => {
  const timers = manualTimers();
  let probes = 0;
  const state = new Connectivity({ probe: async () => { probes++; return true; }, networkUp: () => false, changed: () => undefined, ...timers });
  state.report(false);
  await timers.fire();
  assert.equal(probes, 0);
  assert.equal(state.online, false);
  assert.equal(timers.pending.length, 1, "继续等待");
  assert.equal(defaultBackoff(20), 60000, "退避最多 1 分钟");
});

test("反向代理的 502–504 算连不上；Tessera 自己的 JSON 503（等待解锁）不算", () => {
  assert.equal(unreachable(502, "text/html"), true);
  assert.equal(unreachable(504, null), true);
  assert.equal(unreachable(503, "application/json; charset=utf-8"), false);
  assert.equal(unreachable(500, "text/html"), false);
});
