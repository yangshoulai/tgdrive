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
