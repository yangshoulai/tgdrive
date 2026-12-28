// 文件夹同步的调度（docs/folder-sync-design.md §6）：监听、轮询、暂停、移除、确认删除、处理冲突，以及工作线程。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { SyncClient } from "../dist/sync/client.js";
import { SyncHost } from "../dist/sync/host.js";
import { Watcher } from "../dist/sync/watcher.js";
import { MockCloud } from "./support/sync-cloud.mjs";
import { replaceSync as rename } from "../dist/replace.js";

// 全部测试结束后再删：Windows 不能删除仍打开着的数据库，清理失败会跳过后面的关闭步骤，进程就不会退出。
const dirs = []; after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
const temp = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-host-"))); dirs.push(dir); return dir; };
const until = async (check, label, ms = 8000) => { for (const end = Date.now() + ms; ;) { const value = await check(); if (value) return value; if (Date.now() > end) assert.fail("等待超时：" + label); await new Promise(done => setTimeout(done, 20)); } };
const read = file => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };

class Machine {
  trashed = []; logs = [];
  constructor(dir, cloud, options = {}) {
    this.root = path.join(dir, "files"); this.dir = path.join(dir, "state"); this.bin = path.join(dir, "bin"); this.cloud = cloud; this.options = options;
    fs.mkdirSync(this.root, { recursive: true }); fs.mkdirSync(this.bin, { recursive: true }); this.open();
  }
  open() {
    this.host = new SyncHost({ dir: this.dir, upstream: this.cloud.upstream, protectedPaths: [this.dir], home: path.join(this.dir, "home"), poll: 60, retry: () => 60, watch: { delay: 30, maxDelay: 200 },
      trash: async file => { this.trashed.push(path.basename(file)); rename(file, path.join(this.bin, `${this.trashed.length}-${path.basename(file)}`)); },
      log: (...line) => this.logs.push(line), engine: { quiet: () => 0, backoff: () => 50, cloud: { retryDelay: 1, retries: 1 } }, ...this.options });
  }
  add(mode = "two-way", remote = "work/", local = this.root) { return this.host.add({ local, remote, mode }); }
  view(id) { return this.host.list().find(item => item.id === id); }
  status(id, value) { return until(() => this.view(id)?.status === value, `状态 ${value}，现在 ${JSON.stringify(this.view(id))}`); }
}
const machine = (t, cloud, options) => { const made = new Machine(temp(t), cloud, options); t.after(() => made.host.close()); return made; };

test("两台电脑自动同步：新建、修改、删除都会到另一边", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), b = machine(t, cloud);
  fs.writeFileSync(path.join(a.root, "报告.docx"), "一");
  const first = await a.add(), second = await b.add();
  await until(() => read(path.join(b.root, "报告.docx")) === "一", "首次下载");
  await a.status(first, "synced"); await b.status(second, "synced");
  fs.writeFileSync(path.join(b.root, "报告.docx"), "二二");
  await until(() => read(path.join(a.root, "报告.docx")) === "二二", "修改回到第一台");
  await a.status(first, "synced"); await b.status(second, "synced");
  fs.rmSync(path.join(a.root, "报告.docx"));
  await until(() => !fs.existsSync(path.join(b.root, "报告.docx")), "删除传到第二台");
  assert.deepEqual(b.trashed, ["报告.docx"]);
  // 文件先移走，记录随后才写。
  const { activity } = await until(async () => { const detail = await b.host.detail(second); return detail.activity.length > 2 && detail; }, "删除写进活动记录");
  assert.deepEqual(activity.map(item => item.kind), ["trash-local", "upload", "download"]);
  assert.ok(!JSON.stringify([a.logs, b.logs]).includes("报告"), "日志不含文件名");
});

test("没有变化时只问云端，不扫描也不写入", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), id = await a.add();
  await a.status(id, "synced");
  await until(async () => { const from = cloud.calls.length; await new Promise(done => setTimeout(done, 400)); const calls = cloud.calls.slice(from).filter(item => !item.endsWith("/sync/events")); return calls.length > 2 && calls.every(item => item === "POST /sync/changes"); }, "只剩变更查询");
});

test("云端变化即时通知，不靠定时查询；断开后重连并补上漏掉的变化", async t => {
  const cloud = new MockCloud(); cloud.events = true; const slow = { poll: 60_000, pollLive: 60_000, reconnect: () => 50 }, a = machine(t, cloud, slow), b = machine(t, cloud, slow);
  const first = await a.add(), second = await b.add(); await a.status(first, "synced"); await b.status(second, "synced"); await until(() => cloud.streams.size === 2, "两台都连上");
  fs.writeFileSync(path.join(a.root, "x"), "1"); await until(() => read(path.join(b.root, "x")) === "1", "即时到达", 3000);
  cloud.events = false; cloud.hangup(); cloud.put("work/y", "断开时写的"); await new Promise(done => setTimeout(done, 100)); cloud.events = true;
  await until(() => read(path.join(a.root, "y")) && read(path.join(b.root, "y")), "重连后补上", 3000);
  await a.host.close(); await until(() => cloud.streams.size === 1, "关闭后断开连接", 3000);
});

test("手动传输时让路：同步只用一路，结束后恢复", async t => {
  const cloud = new MockCloud(); let yielding = true, now = 0, peak = 0;
  cloud.before = async (at, method) => { if (method !== "PUT") return; peak = Math.max(peak, ++now); await new Promise(done => setTimeout(done, 30)); now--; };
  const a = machine(t, cloud, { limits: () => ({ upload: 0, download: 0, yielding }) });
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(a.root, "a" + i), String(i)); const id = await a.add(); await a.status(id, "synced"); assert.equal(peak, 1);
  yielding = false; for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(a.root, "b" + i), String(i)); await until(() => cloud.objects.has("work/b11"), "第二批"); assert.ok(peak > 1, `并发 ${peak}`);
});

test("断网后显示停下，恢复后自动继续", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), id = await a.add();
  await a.status(id, "synced");
  cloud.offline = true;
  await until(() => a.view(id).reason === "offline", "断网");
  fs.writeFileSync(path.join(a.root, "a.txt"), "离线时写的"); fs.rmSync(path.join(a.root, "a.txt")); fs.writeFileSync(path.join(a.root, "b.txt"), "留下的");
  cloud.offline = false; a.host.wake();
  await until(() => cloud.objects.has("work/b.txt"), "恢复"); await a.status(id, "synced");
  assert.ok(!cloud.objects.has("work/a.txt"));
});

test("暂停期间不同步；重启后保持暂停；继续后补上", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), id = await a.add();
  await a.status(id, "synced");
  await a.host.pause(null, true);
  assert.equal(a.view(id).status, "paused");
  fs.writeFileSync(path.join(a.root, "a.txt"), "1");
  await a.host.close(); a.open();
  await new Promise(done => setTimeout(done, 200));
  assert.equal(a.view(id).status, "paused"); assert.ok(!cloud.objects.has("work/a.txt"));
  await a.host.pause(id, false);
  await until(() => cloud.objects.has("work/a.txt"), "继续");
});

test("退出期间删除的文件，启动后传到云端", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), id = await a.add();
  for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(a.root, name), name);
  await until(() => cloud.objects.has("work/c"), "上传"); await a.status(id, "synced");
  await a.host.close(); fs.rmSync(path.join(a.root, "a")); a.open();
  await until(() => !cloud.objects.has("work/a"), "删除");
  assert.ok(cloud.objects.has("work/b")); assert.equal(cloud.trash.length, 1);
});

test("移除只清掉同步记录，两边的文件都在", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud);
  fs.writeFileSync(path.join(a.root, "a.txt"), "1");
  for (const paused of [false, true]) {
    const id = await a.add(); await a.status(id, "synced");
    assert.ok(fs.existsSync(path.join(a.root, ".tessera-sync")));
    if (paused) await a.host.pause(id, true);
    await a.host.remove(id);
    assert.deepEqual(fs.readdirSync(a.root), ["a.txt"]); assert.ok(cloud.objects.has("work/a.txt"));
    assert.deepEqual(fs.readdirSync(a.dir), ["pairs.json"]); assert.deepEqual(a.host.list(), []);
  }
});

test("大量删除要确认；列表变了旧的确认不生效", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud);
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(a.root, `f${i}`), String(i));
  const id = await a.add(); await a.status(id, "synced");
  for (let i = 0; i < 55; i++) fs.rmSync(path.join(a.root, `f${i}`));
  await until(() => a.view(id).held.remote === 55, "等待确认");
  assert.equal(a.view(id).status, "attention"); assert.equal(cloud.trash.length, 0);
  const { token } = (await a.host.detail(id)).held.remote;
  fs.rmSync(path.join(a.root, "f55")); await until(() => a.view(id).held.remote === 56, "又少一个");
  assert.throws(() => a.host.decide(id, "remote", token, true), /刚刚有变化/);
  // 不删除：从云端补回来
  a.host.decide(id, "remote", (await a.host.detail(id)).held.remote.token, false);
  await until(() => fs.readdirSync(a.root).filter(name => name.startsWith("f")).length === 60, "补回"); await a.status(id, "synced");
  for (let i = 0; i < 55; i++) fs.rmSync(path.join(a.root, `f${i}`));
  await until(() => a.view(id).held.remote === 55, "再次等待");
  a.host.decide(id, "remote", (await a.host.detail(id)).held.remote.token, true);
  await until(() => cloud.trash.length === 55, "确认后删除"); await a.status(id, "synced");
});

for (const [keep, name, trashed] of [["original", "云端", "本机"], ["copy", "本机", "云端"], ["both", "云端", null]]) test(`处理冲突：${keep}`, async t => {
  const cloud = new MockCloud(), a = machine(t, cloud);
  fs.writeFileSync(path.join(a.root, "x.txt"), "本机"); cloud.put("work/x.txt", "云端");
  const id = await a.add(); await a.status(id, "attention");
  const { conflicts: [conflict] } = await a.host.detail(id);
  assert.equal(conflict.path, "x.txt"); assert.ok(conflict.original && conflict.other);
  assert.equal(read(path.join(a.root, conflict.copy)), "本机");
  await a.host.resolve(id, conflict.id, keep); await a.status(id, "synced");
  assert.equal(read(path.join(a.root, "x.txt")), name);
  assert.equal(cloud.objects.get("work/x.txt").data.toString(), name);
  assert.equal(cloud.objects.has("work/" + conflict.copy), keep === "both");
  assert.deepEqual(fs.readdirSync(a.bin).map(file => read(path.join(a.bin, file))), trashed ? [trashed] : []);
});

test("传输很久时也能马上处理冲突，之后接着传", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud);
  fs.writeFileSync(path.join(a.root, "x.txt"), "本机"); cloud.put("work/x.txt", "云端");
  const id = await a.add(); await a.status(id, "attention");
  let stuck = true, waiting = false;
  const upstream = cloud.upstream;
  await a.host.close();
  a.cloud = { upstream: async (route, init) => { if (stuck && init.method === "PUT") { waiting = true; await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))); } return upstream(route, init); } };
  a.open(); fs.writeFileSync(path.join(a.root, "big"), "大文件");
  await until(() => waiting, "开始传输"); assert.equal(a.view(id).pending, 1); assert.equal(a.view(id).status, "syncing");
  stuck = false; // 已经卡住的那个请求不会自己结束，只能被打断
  const [conflict] = (await a.host.detail(id)).conflicts;
  await a.host.resolve(id, conflict.id, "original");
  await until(() => cloud.objects.has("work/big"), "接着传"); await a.status(id, "synced");
});

test("预览不改动两边；位置与数量限制", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), draft = { local: a.root, remote: "work", mode: "two-way" };
  fs.writeFileSync(path.join(a.root, "a"), "11"); cloud.put("work/b", "222");
  const preview = await a.host.preview(draft);
  assert.deepEqual([preview.upload, preview.uploadBytes, preview.download, preview.downloadBytes], [1, 2, 1, 3]);
  assert.deepEqual(fs.readdirSync(a.root), ["a"]); assert.ok(cloud.calls.every(call => !/PUT|folders/.test(call))); assert.deepEqual(fs.readdirSync(a.dir), []);
  await assert.rejects(a.host.preview({ ...draft, local: a.dir }), /不能同步/);
  for (let i = 0; i < 5; i++) { const dir = path.join(path.dirname(a.root), "p" + i); fs.mkdirSync(dir); await a.add("two-way", `p${i}/`, dir); }
  await assert.rejects(a.add(), /最多同步 5 个/);
});

test("修改忽略规则与方式后立即按新设置同步", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud);
  fs.writeFileSync(path.join(a.root, "a.log"), "1"); fs.writeFileSync(path.join(a.root, "b.txt"), "2");
  const id = await a.add(); await a.status(id, "synced");
  await a.host.update(id, { rules: ["*.log"], mode: "upload-only" }); await a.status(id, "synced");
  fs.writeFileSync(path.join(a.root, "a.log"), "改了"); fs.writeFileSync(path.join(a.root, "b.txt"), "也改了");
  await until(() => cloud.objects.get("work/b.txt").data.toString() === "也改了", "上传");
  assert.equal(cloud.objects.get("work/a.log").data.toString(), "1");
  await assert.rejects(a.host.update(id, { rules: [1] }), /规则不正确/);
});

test("文件夹被移走时停下，放回后继续监听", async t => {
  const cloud = new MockCloud(), a = machine(t, cloud), away = a.root + "-away";
  fs.writeFileSync(path.join(a.root, "a"), "1");
  const id = await a.add(); await a.status(id, "synced");
  rename(a.root, away); a.host.wake();
  await until(() => a.view(id).reason === "root", "停下"); assert.ok(cloud.objects.has("work/a"));
  rename(away, a.root); await a.status(id, "synced");
  fs.writeFileSync(path.join(a.root, "b"), "2"); await until(() => cloud.objects.has("work/b"), "继续监听");
});

test("列表文件损坏时从空列表开始，保留一份", async t => {
  const a = machine(t, new MockCloud()); await a.host.close();
  fs.writeFileSync(path.join(a.dir, "pairs.json"), "{坏"); a.open();
  assert.deepEqual(a.host.list(), []); assert.ok(fs.existsSync(path.join(a.dir, "pairs.json.broken")));
});

test("监听合并连续变化，忽略的路径不触发", async t => {
  const root = temp(t); let hits = 0;
  const watcher = new Watcher({ root, ignores: key => key.startsWith("skip"), changed: () => hits++, delay: 60, maxDelay: 1000 }); t.after(() => watcher.close());
  await new Promise(done => setTimeout(done, 300)); hits = 0;
  for (let i = 0; i < 5; i++) { fs.writeFileSync(path.join(root, "a"), String(i)); await new Promise(done => setTimeout(done, 10)); }
  await until(() => hits > 0, "触发"); await new Promise(done => setTimeout(done, 300)); assert.ok(hits <= 2, `触发了 ${hits} 次`);
  hits = 0; fs.writeFileSync(path.join(root, "skip"), "1"); await new Promise(done => setTimeout(done, 300)); assert.equal(hits, 0);
});

test("工作线程：大文件流式上传下载，废纸篓与状态经主进程", async t => {
  const cloud = new MockCloud(), dir = temp(t), root = path.join(dir, "files"), trashed = []; fs.mkdirSync(root);
  const big = Buffer.alloc(3 * 1024 * 1024, "x"); fs.writeFileSync(path.join(root, "big.dwg"), big); cloud.put("work/down.bin", Buffer.alloc(2 * 1024 * 1024, "y"));
  const client = new SyncClient({ dir: path.join(dir, "state"), protectedPaths: [], home: path.join(dir, "home"), limits: { upload: 0, download: 0 }, upstream: cloud.upstream, changed: () => undefined,
    trash: async file => { trashed.push(path.basename(file)); fs.rmSync(file); } });
  t.after(() => client.close());
  const draft = { local: root, remote: "work/", mode: "two-way" };
  assert.equal((await client.preview(draft)).upload, 1);
  await assert.rejects(client.preview(draft, AbortSignal.abort()));
  await client.add(draft);
  await until(() => client.views[0]?.status === "synced", "同步完成", 15_000);
  assert.ok(cloud.objects.get("work/big.dwg").data.equals(big)); assert.equal(fs.statSync(path.join(root, "down.bin")).size, 2 * 1024 * 1024);
  cloud.remove("work/down.bin"); client.wake(true);
  await until(() => trashed.includes("down.bin"), "删除经主进程");
  await client.close(); await assert.rejects(client.list(), /已停止/);
});

test("另一个账号正在同步的文件夹：默认不能添加，确认后改由当前账号同步，两边文件都不动", async t => {
  const dir = temp(t), root = path.join(dir, "accounts"), names = { one: "alice@example.com" }, first = new MockCloud(), second = new MockCloud();
  const a = new Machine(path.join(dir, "a"), first, { dir: path.join(root, "one", "sync"), accounts: { root, names } });
  fs.mkdirSync(path.join(a.root, "图纸"), { recursive: true }); fs.writeFileSync(path.join(a.root, "图纸/一.txt"), "一");
  const kept = path.join(dir, "a", "other"); fs.mkdirSync(kept);
  const mine = await a.add(); await a.host.add({ local: kept, remote: "other/", mode: "two-way" }); await a.status(mine, "synced");
  await a.host.close(); // 切换账号：原账号的同步先停下
  const b = new Machine(path.join(dir, "b"), second, { dir: path.join(root, "two", "sync"), accounts: { root, names } }); t.after(() => b.host.close());
  assert.deepEqual(b.host.taken(path.join(a.root, "图纸")), [{ account: "alice@example.com", local: a.root }]);
  assert.deepEqual(b.host.taken(b.root), []);
  await assert.rejects(b.host.preview({ local: a.root, remote: "work/", mode: "two-way" }), /alice@example\.com/);
  await assert.rejects(b.host.add({ local: path.join(a.root, "图纸"), remote: "work/", mode: "two-way" }), /alice@example\.com/);
  const id = await b.host.add({ local: a.root, remote: "work/", mode: "two-way", takeover: true }); await b.status(id, "synced");
  assert.equal(read(path.join(a.root, "图纸/一.txt")), "一"); assert.deepEqual(b.trashed, []);
  // 切回原账号：这个文件夹已不在列表里，云端原样保留，其余文件夹照常。
  await b.host.close();
  const back = new Machine(path.join(dir, "a"), first, { dir: path.join(root, "one", "sync"), accounts: { root, names } }); t.after(() => back.host.close());
  assert.deepEqual(back.host.list().map(item => item.local), [kept]); assert.deepEqual(back.trashed, []);
  assert.equal(fs.readdirSync(path.join(root, "one", "sync")).filter(name => name.endsWith(".sqlite")).length, 1);
});
