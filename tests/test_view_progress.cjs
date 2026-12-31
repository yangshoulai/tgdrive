// 运行：node --test tests/test_view_progress.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));

const memory = new Map();
global.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => void memory.set(key, String(value)), removeItem: key => void memory.delete(key) };
global.window = Object.assign(new EventTarget(), { location: { origin: "http://localhost" } });
const load = name => {
  const result = buildSync({ entryPoints: [path.join(__dirname, "../web/src", name)], bundle: true, write: false, format: "cjs", jsx: "automatic" });
  const module_ = { exports: {} };
  new Function("module", "exports", "require", result.outputFiles[0].text)(module_, module_.exports, require);
  return module_.exports;
};
const { createProgressSync } = load("view-progress.ts");
const { mergeResume, readResume, writeResume } = load("media-resume.ts");
const { forgetPosition } = load("local-records.ts");

function setup(options = {}) {
  memory.clear();
  const state = { now: 1_000_000, sent: [], fail: false, bucket: 7, changed: 0, remote: {} };
  const sync = createProgressSync({
    bucket: () => state.bucket,
    get: async etag => { if (state.hang) await new Promise(() => {}); if (!state.remote[etag]) throw new Error("404"); return state.remote[etag]; },
    send: async items => { if (state.fail) throw new Error("offline"); state.sent.push(items); await options.during?.(); },
    sendLast: items => state.sent.push(items),
  }, localStorage, () => state.now, () => state.changed++);
  return { state, sync };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test("播放中合并，暂停时只发送最后的位置", async () => {
  const { state, sync } = setup();
  for (const at of [20, 25, 30]) sync.record("7:abc", at, 600);
  assert.equal(state.sent.length, 0);
  state.now += 2000; sync.record("7:abc", 35, 600, true); await settle();
  assert.deepEqual(state.sent, [[{ etag: "abc", position: 35, total: 600, age: 0 }]]);
  assert.equal(memory.size, 0, "送到后不留待发送记录");
  assert.equal(state.changed, 1);
});

test("断网时留在本机，之后补发并带上真实的观看时间", async () => {
  const { state, sync } = setup();
  state.fail = true; sync.record("7:abc", 100, 600, true); await settle();
  assert.equal(state.sent.length, 0);
  state.fail = false; state.now += 3600_000;
  await createProgressSyncAfterRestart(state).flush();
  assert.deepEqual(state.sent, [[{ etag: "abc", position: 100, total: 600, age: 3600 }]]);
});
function createProgressSyncAfterRestart(state) {
  return createProgressSync({ bucket: () => state.bucket, get: async () => { throw new Error(); }, send: async items => void state.sent.push(items), sendLast: () => {} }, localStorage, () => state.now);
}

test("发送途中又记下的新位置不会丢", async () => {
  let sync;
  const context = setup({ during: async () => { if (context.state.sent.length === 1) { context.state.now += 1000; sync.record("7:abc", 60, 600); } } });
  sync = context.sync;
  sync.record("7:abc", 30, 600, true); await settle();
  await sync.flush();
  assert.deepEqual(context.state.sent.map(items => items[0].position), [30, 60]);
});

test("没有登录或属于其他账号的记录不发送、不查询", async () => {
  const { state, sync } = setup();
  sync.record("0:abc", 30, 600, true); sync.record("8:abc", 30, 600, true); await settle();
  assert.equal(state.sent.length, 0);
  state.remote.abc = { position: 5, total: 600, age: 0 };
  assert.equal(await sync.lookup("8:abc"), null);
  state.bucket = null; assert.equal(await sync.lookup("7:abc"), null);
});

test("查询换算成本机时间；服务器没有回应时按本机记录继续", async () => {
  const { state, sync } = setup();
  state.remote.abc = { position: 300, total: 600, age: 10 };
  assert.deepEqual(await sync.lookup("7:abc"), { position: 300, total: 600, at: 990_000 });
  assert.equal(await sync.lookup("7:none"), null);
});

test("较新的记录生效：另一台设备看得更晚、已看完，或本机更新", () => {
  memory.clear();
  writeResume("7:abc", true, 100, 600);
  const at = JSON.parse(memory.get("tessera:media-position"))["7:abc"].at;
  mergeResume("7:abc", { position: 50, total: 600, at: at - 1000 });
  assert.equal(readResume("7:abc", true, 600), 100);
  mergeResume("7:abc", { position: 300, total: 600, at: at + 1000 });
  assert.equal(readResume("7:abc", true, 600), 300);
  mergeResume("7:abc", { position: 0, total: 600, at: at + 2000 });
  assert.equal(readResume("7:abc", true, 600), null);
  assert.equal(writeResume("7:abc", true, 590, 600), 0, "看完返回 0");
});

test("看完或回到开头后，迟到的旧记录不会把旧位置带回来；刚打开时不清掉其他设备的位置", () => {
  const earlier = Date.now() - 60_000;
  for (const end of [595, 3]) {
    memory.clear();
    writeResume("7:abc", true, 100, 600);
    assert.equal(writeResume("7:abc", true, end, 600), 0, "交给服务器");
    mergeResume("7:abc", { position: 100, total: 600, at: earlier });
    assert.equal(readResume("7:abc", true, 600), null);
  }
  memory.clear();
  assert.equal(writeResume("7:abc", true, 3, 600), null, "没有记录时还在开头，不上传");
  mergeResume("7:abc", { position: 100, total: 600, at: earlier });
  assert.equal(readResume("7:abc", true, 600), 100);
});

test("还没送到的移除比服务器上的旧位置新：再次打开从头开始", async () => {
  const { state, sync } = setup();
  state.fail = true; state.remote.abc = { position: 100, total: 600, age: 60 };
  memory.set("tessera:pdf-position", JSON.stringify({ "7:abc": { page: 5, pages: 9, at: 1 }, "7:other": { page: 2, pages: 9, at: 1 } }));
  forgetPosition("7:abc");
  assert.deepEqual(Object.keys(JSON.parse(memory.get("tessera:pdf-position"))), ["7:other"]);
  sync.record("7:abc", 0, 600, true); await settle();
  assert.equal((await sync.lookup("7:abc")).position, 0);
  assert.equal(sync.cleared("7:abc"), true);
  // 别的设备之后又看了：以它为准。
  state.now += 1000; state.remote.abc = { position: 200, total: 600, age: 0 };
  assert.equal((await sync.lookup("7:abc")).position, 200);
  delete state.remote.abc;
  assert.equal((await sync.lookup("7:abc")).position, 0, "连不上服务器时也记得已经移除");
});

test("超过一批的记录一次送完；连续几次请求只有一个在发送", async () => {
  const { state, sync } = setup();
  state.fail = true;
  for (let i = 0; i < 301; i++) sync.record(`7:e${i}`, 50, 600);
  state.fail = false;
  await Promise.all([sync.flush(), sync.flush()]);
  assert.deepEqual(state.sent.map(items => items.length), [300, 1]);
  assert.equal(memory.size, 0);
  assert.equal(state.changed, 1);
});
