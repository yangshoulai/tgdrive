import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PrivateManifest } from "../dist/engine/private-sync.js";
import { replaceSync as rename } from "../dist/replace.js";
import { resourceUsage } from "../dist/resource-usage.js";
import { SyncClient } from "../dist/sync/client.js";
import { SyncEngine } from "../dist/sync/engine.js";
import { SyncHost } from "../dist/sync/host.js";
import { syncHint, syncMenu, syncMenuKey } from "../dist/sync/tray.js";
import { Watcher } from "../dist/sync/watcher.js";
import { MockCloud } from "./support/sync-cloud.mjs";

describe("同步调度", () => {
  // 文件夹同步的调度（docs/folder-sync-design.md §6）：监听、轮询、暂停、移除、确认删除、处理冲突，以及工作线程。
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
});

describe("托盘菜单", () => {
  // 托盘里的「文件夹同步」菜单（desktop/src/sync/tray.ts）。
  const view = (id, status, extra = {}) => ({ id, local: path.join("/tmp", id), remote: `工作/${id}/`, status, reason: null, message: null, ...extra });
  const build = views => { const calls = [], act = Object.fromEntries(["now", "pause", "reveal", "open"].map(name => [name, (...args) => calls.push([name, ...args])])); return { calls, menu: syncMenu(views, act) }; };
  const labels0 = menu => menu.map(item => item.label);
  const labels = items => items.filter(item => item.type !== "separator").map(item => item.label);

  test("平时合并成一行并写数量，断网不算需要处理", () => {
    const title = (...views) => labels0(build(views).menu);
    assert.deepEqual(labels0(build(null).menu), ["文件夹同步（等待联网登录）"]); assert.deepEqual(title(), ["添加同步文件夹"]);
    assert.deepEqual(title(view("a", "synced"), view("b", "synced")), ["文件夹同步（2 个已同步）"]);
    assert.deepEqual(title(view("a", "syncing"), view("b", "synced")), ["文件夹同步（正在同步 1 个）"]);
    assert.deepEqual(title(view("a", "stopped", { reason: "offline" })), ["文件夹同步（连不上服务器）"]);
    assert.deepEqual(title(view("a", "paused"), view("b", "paused")), ["文件夹同步（已暂停）"]);
    assert.equal(syncHint([view("a", "synced")]), ""); assert.equal(syncHint(null), ""); assert.equal(syncHint([view("a", "syncing")]), "文件夹同步：正在同步 1 个");
  });

  test("需要处理的文件夹列在第一层并写明原因，点击直接打开它的详情", () => {
    const { calls, menu } = build([view("工作", "attention", { conflicts: 3 }), view("照片", "attention", { held: { local: 2, remote: 40 }, issues: 1 }), view("c", "stopped", { reason: "root" }), view("d", "synced")]);
    assert.deepEqual(labels0(menu), ["工作 · 3 个冲突", "照片 · 42 个删除待确认，1 个文件未同步", "c · 已停下", "文件夹同步（1 个已同步）"]);
    menu[0].click(); menu[2].click(); assert.deepEqual(calls, [["open", "工作"], ["open", "c"]]);
    assert.deepEqual(labels0(build([view("a", "attention")]).menu), ["a · 需要处理", "文件夹同步"]);
  });

  test("展开后可以打开每个文件夹、检查和暂停全部，没有第三层", () => {
    const { calls, menu } = build([view("a", "synced"), view("b", "paused")]), sub = menu[0].submenu;
    assert.deepEqual(labels(sub), ["打开「a」", "打开「b」", "立即检查", "暂停同步", "查看文件夹同步"]); assert.ok(sub.every(item => !item.submenu));
    for (const item of sub) item.click?.();
    assert.deepEqual(calls, [["reveal", "a"], ["reveal", "b"], ["now", null], ["pause", null, true], ["open"]]);
    const paused = build([view("a", "paused"), view("b", "paused")]), rows = paused.menu[0].submenu;
    assert.equal(rows.find(item => item.label === "立即检查").enabled, false); rows.find(item => item.label === "继续同步").click(); assert.deepEqual(paused.calls, [["pause", null, false]]);
  });

  test("名称里的 & 照常显示；只有进度变化时不重建菜单，冲突数变化时重建", () => {
    assert.equal(build([view("R&D", "synced")]).menu[0].submenu[0].label, "打开「R&&D」");
    assert.notEqual(syncMenuKey([view("a", "attention", { conflicts: 1 })]), syncMenuKey([view("a", "attention", { conflicts: 2 })]));
    const before = syncMenuKey([view("a", "syncing", { progress: { done: 1 } })]);
    assert.equal(syncMenuKey([view("a", "syncing", { progress: { done: 2 } })]), before); assert.notEqual(syncMenuKey([view("a", "synced")]), before);
  });
});

describe("私密空间不同步", () => {
  const folder = ".tgdrive/private/a/";
  const rule = { path: folder, kind: "folder", hash: "hash" };
  const file = suffix => ({ key: folder + suffix, etag: suffix, size: 8 });
  const first = { revision: "a".repeat(64), count: 1, objects: [file("a")], next_cursor: folder + "a" };
  const last = { revision: "b".repeat(64), count: 1, objects: [file("b")], next_cursor: null };

  test("同步只返回发生变化的页，保留未变页的版本，撤销规则后重新拉取", async () => {
    const cache = new PrivateManifest();
    const finished = [], reused = [];
    let modified = false;
    const run = () => cache.sync([rule], {
      current: () => true,
      read: async ([request]) => {
        const page = !request.cursor ? first : modified ? { ...last, revision: "c".repeat(64), objects: [file("c")] } : last;
        return { pages: [page.revision === request.revision ? { ...page, objects: undefined } : page] };
      },
      apply: async (_, files, old) => reused.push(old),
      finish: async (_, pages) => finished.push(pages.flatMap(p => p.files.map(f => f.etag))),
    });
    assert.deepEqual(await run(), { pages: 2, reused: 0, received: 2 });
    assert.deepEqual(await run(), { pages: 2, reused: 2, received: 0 });
    modified = true;
    assert.deepEqual(await run(), { pages: 2, reused: 1, received: 1 });
    assert.deepEqual(finished, [["a", "b"], ["a", "c"]]);
    assert.deepEqual(reused, [false, false, true, true, true, false]);
    cache.forget(rule.hash);
    assert.equal((await run()).received, 2);
  });

  test("同步中断、无效响应、跨目录或重复游标都不提交整轮快照", async () => {
    for (const bad of [null, [], [first], [{ ...last, objects: [{ ...file("x"), key: "abc/x" }] }],
      [{ ...last, objects: undefined }], [{ ...last, next_cursor: "next" }]]) {
      const cache = new PrivateManifest();
      let applied = 0, finished = 0;
      await assert.rejects(cache.sync([rule], {
        current: () => true,
        read: async ([q]) => ({ pages: q.cursor ? bad : [first] }),
        apply: async () => applied++, finish: async () => finished++,
      }), /同步/);
      assert.equal(applied, 1);
      assert.equal(finished, 0);
    }
  });

  test("多规则批次允许只返回前一部分，授权在等待期间失效时丢弃响应", async () => {
    const rules = Array.from({ length: 70 }, (_, i) => ({ ...rule, path: folder + i + "/", hash: String(i) }));
    let active = true;
    const finished = [];
    await new PrivateManifest().sync(rules, {
      current: () => active,
      read: async requests => {
        assert.ok(requests.length <= 64);
        if (finished.length === 64) active = false;
        return { pages: requests.slice(0, 8).map(() => ({ ...last, count: 0, objects: [] })) };
      },
      apply: async () => assert.ok(active),
      finish: async r => finished.push(r.path),
    });
    assert.deepEqual(finished, rules.slice(0, 64).map(r => r.path));
  });

  test("状态栏汇总进程 CPU 和内存工作集，忽略无效采样", () => {
    const row = (cpu, memory) => ({ cpu: { percentCPUUsage: cpu }, memory: { workingSetSize: memory } });
    assert.deepEqual(resourceUsage([row(1.23, 1024), row(4.45, 2048), row(NaN, -1)]), { cpu: 5.7, memoryBytes: 3145728 });
    assert.deepEqual(resourceUsage([]), { cpu: 0, memoryBytes: 0 });
  });
});

describe("对接真实服务器", () => {
  // 文件夹同步对接真实服务器（src/tgdrive/folder_sync.py）：确认测试用的模拟云端与它规则一致。没有 Python 环境时跳过。
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), python = path.join(repo, ".venv-net/bin/python");

  test("两台电脑经真实服务器同步", { skip: !fs.existsSync(python) && "没有 Python 环境" }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-sync-server-"));
    const server = spawn(python, [path.join(repo, "desktop/test/support/sync_server.py"), path.join(dir, "data")], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(async () => { server.kill(); await new Promise(resolve => server.once("exit", resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
    const { port } = JSON.parse(await new Promise((resolve, reject) => { server.stdout.once("data", data => resolve(String(data))); server.once("exit", () => reject(new Error("服务器没有启动"))); }));
    const url = `http://127.0.0.1:${port}`;
    let login; for (let i = 0; !login; i++) { try { login = await fetch(url + "/api/auth/v1/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice@example.com", password: "alice password" }) }); } catch (error) { if (i > 50) throw error; await new Promise(resolve => setTimeout(resolve, 100)); } }
    assert.equal(login.status, 200); const cookie = login.headers.getSetCookie()[0].split(";")[0];
    const upstream = (route, init = {}) => fetch(url + route, { ...init, duplex: "half", headers: { ...init.headers, cookie } });
    const me = await (await upstream("/api/auth/v1/me")).json();
    const api = async (route, body, method = "POST", headers = {}) => (await upstream("/api/user/v1" + route, { method, headers: { "x-csrf-token": me.csrf_token, "content-type": "application/json", ...headers }, body })).json();
    const machine = name => {
      const root = path.join(dir, name), bin = path.join(dir, name + "-bin"); fs.mkdirSync(root); fs.mkdirSync(bin); let count = 0;
      const engine = new SyncEngine({ id: "pair", local: root, remote: "公司 工作/", mode: "two-way", db: path.join(dir, name + ".db"), upstream, quiet: () => 0, cloud: { multipart: 20 * 1024 * 1024 },
        trash: async file => fs.renameSync(file, path.join(bin, `${++count}`)) });
      t.after(() => engine.close());
      return { root, engine, write: (key, data) => { fs.mkdirSync(path.dirname(path.join(root, key)), { recursive: true }); fs.writeFileSync(path.join(root, key), data); }, read: key => fs.readFileSync(path.join(root, key)),
        list: () => fs.readdirSync(root, { recursive: true }).filter(key => !key.startsWith(".tessera-sync")).map(key => key.normalize("NFC").split(path.sep).join("/")).sort(),
        sync: async (status = "synced") => { const outcome = await engine.sync(); assert.equal(outcome.status, status, JSON.stringify(outcome)); return outcome; } };
    };
    const a = machine("a"), b = machine("b"), big = Buffer.alloc(33 * 1024 * 1024, 7); big.writeUInt32BE(123, 20_000_000);
    a.write("合同/报告 #1 100%.docx", "原稿"); a.write("图纸/大图.dwg", big); a.write("空文件.txt", ""); a.write("Cafe\u0301.txt", "nfd"); fs.mkdirSync(path.join(a.root, "空"));
    for (let i = 0; i < 30; i++) a.write(`代码/${i}.ts`, `export const n = ${i};\n`.repeat(4000));
    await a.sync(); await b.sync();
    assert.deepEqual(b.list(), a.list()); assert(b.read("图纸/大图.dwg").equals(big)); assert(fs.statSync(path.join(b.root, "空")).isDirectory());
    // 修改、删除、整个文件夹移动。
    b.write("合同/报告 #1 100%.docx", "家里改的"); fs.renameSync(path.join(b.root, "图纸"), path.join(b.root, "设计")); fs.rmSync(path.join(b.root, "空文件.txt"));
    await b.sync(); await a.sync(); assert(a.engine.activity().some(item => item.kind === "move" && item.path === "设计/大图.dwg") && b.engine.activity().some(item => item.kind === "move"), "改名按移动处理");
    assert.deepEqual(a.list(), b.list()); assert.equal(String(a.read("合同/报告 #1 100%.docx")), "家里改的"); assert(a.read("设计/大图.dwg").equals(big));
    // 冲突：后同步的一方另存。
    a.write("合同/报告 #1 100%.docx", "甲"); b.write("合同/报告 #1 100%.docx", "乙的版本"); await a.sync(); await b.sync("attention"); await a.sync();
    assert.deepEqual(a.list(), b.list()); assert.equal(String(b.read("合同/报告 #1 100%.docx")), "甲"); assert(a.list().some(key => /^合同\/报告 #1 100% \(冲突 [\d-]+ [\d.]+\)\.docx$/.test(key)));
    for (const item of b.engine.state.conflicts()) b.engine.state.resolveConflict(item.id);
    // 网页端的操作也会到达；整个文件夹删除后可以整体还原。
    await api("/move", JSON.stringify({ from: "公司 工作/设计/", to: "公司 工作/归档/" })); await a.sync(); assert(a.list().includes("归档/大图.dwg") && !a.list().includes("设计"));
    fs.rmSync(path.join(a.root, "归档"), { recursive: true }); await a.sync(); await b.sync(); assert(!b.list().includes("归档"));
    const entry = (await api("/trash", undefined, "GET")).items.find(item => item.is_folder && item.path === "公司 工作/归档/"); assert(entry);
    await api("/trash/restore", JSON.stringify({ ids: [entry.id] })); await b.sync(); assert(b.read("归档/大图.dwg").equals(big));
    // 大量删除先确认。
    fs.rmSync(path.join(a.root, "代码"), { recursive: true }); const held = (await a.sync("attention")).held.remote; assert.equal(held.length, 30);
    a.engine.approve("remote", held); await a.sync(); assert.equal((await b.sync("attention")).held.local.length, 30);
  });

  /**
   * 连续使用：两台电脑和网页端随机增删改、改名、断网，中途服务器被强制结束后重启，最后三边必须一致，写过的内容不能凭空消失。
   * 默认跑几秒；发布前用 SYNC_SOAK=<秒数> 跑久一些，SYNC_SOAK_SEED 重现某一次。
   */
  test("连续使用：随机操作加服务器意外重启，最终三边一致", { skip: !fs.existsSync(python) && "没有 Python 环境" }, async t => {
    const seconds = Number(process.env.SYNC_SOAK) || 5, seed = Number(process.env.SYNC_SOAK_SEED) || Date.now() % 1e9, dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-sync-soak-"));
    let state = seed; const pick = n => { state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0; return ((state ^ state >>> 13) >>> 0) % n; };
    let server, port = 0, cookie = "", csrf = "";
    const start = async () => {
      server = spawn(python, [path.join(repo, "desktop/test/support/sync_server.py"), path.join(dir, "data"), String(port)], { stdio: ["ignore", "pipe", "inherit"] });
      ({ port } = JSON.parse(await new Promise((resolve, reject) => { server.stdout.once("data", data => resolve(String(data))); server.once("exit", () => reject(new Error("服务器没有启动"))); })));
      for (let i = 0; ; i++) try {
        const login = await fetch(`http://127.0.0.1:${port}/api/auth/v1/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alice@example.com", password: "alice password" }) });
        assert.equal(login.status, 200); cookie = login.headers.getSetCookie()[0].split(";")[0]; csrf = (await (await upstream("/api/auth/v1/me")).json()).csrf_token; return;
      } catch (error) { if (i > 50) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    };
    const kill = () => new Promise(resolve => { server.once("exit", resolve); server.kill("SIGKILL"); });
    const upstream = (route, init = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, duplex: "half", headers: { ...init.headers, cookie } });
    const engines = []; t.after(async () => { for (const engine of engines) engine.close(); await kill(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
    await start();
    const web = (route, method, body, headers = {}) => upstream("/api/user/v1" + route, { method, headers: { "x-csrf-token": csrf, "content-type": "application/json", ...headers }, body });
    const files = root => fs.readdirSync(root, { recursive: true }).filter(key => !key.startsWith(".tessera-sync")).map(key => key.split(path.sep).join("/")).sort();
    const machines = ["a", "b"].map(name => {
      const root = path.join(dir, name), bin = path.join(dir, name + "-bin"); fs.mkdirSync(root); fs.mkdirSync(bin); let count = 0;
      const engine = new SyncEngine({ id: "pair", local: root, remote: "长跑/", mode: "two-way", db: path.join(dir, name + ".db"), upstream, quiet: () => 0, backoff: () => 0, cloud: { retries: 1, retryDelay: 5 },
        trash: async file => fs.renameSync(file, path.join(bin, `${++count}`)) });
      engines.push(engine); return { root, bin, engine };
    });
    const names = ["说明.txt", "方案/一.md", "方案/二.md", "方案/附件/图.bin", "代码/a.ts", "代码/b.ts"], folders = ["方案", "方案/附件", "代码"], log = [];
    const end = Date.now() + seconds * 1000; let restarts = 0, rounds = 0, serial = 0;
    while (Date.now() < end || restarts < 1) {
      const machine = machines[pick(2)], name = names[pick(names.length)], file = path.join(machine.root, name), action = pick(16); rounds++; log.push(`${machine === machines[0] ? "a" : "b"}${action} ${name}`);
      try {
        if (action < 5) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `第 ${++serial} 次内容`.repeat(1 + pick(400))); }
        else if (action === 5) fs.rmSync(file, { force: true });
        else if (action === 6) { const from = path.join(machine.root, folders[pick(3)]), to = from + "-改"; if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to); else if (fs.existsSync(to) && !fs.existsSync(from)) fs.renameSync(to, from); }
        else if (action === 7) await (await web(`/files?path=${encodeURIComponent("长跑/" + name)}`, "PUT", `网页 ${++serial}`, { "content-type": "text/plain" })).arrayBuffer();
        else if (action === 8) await (await web("/delete", "POST", JSON.stringify({ paths: ["长跑/" + name] }))).arrayBuffer();
        // 传输途中强制结束服务器，再重新启动。
        else if (action === 9 && (restarts < 1 || !pick(6))) { const running = machine.engine.sync().catch(() => null); await new Promise(resolve => setTimeout(resolve, pick(40))); await kill(); await running; await start(); restarts++; }
        else await machine.engine.sync();
      } catch (error) { if (!["ENOTDIR", "EEXIST", "EISDIR", "ENOENT"].includes(error.code)) throw error; }
    }
    for (let round = 0; round < 12; round++) for (const { engine } of machines) { const { held } = await engine.sync(); for (const side of ["local", "remote"]) if (held?.[side]?.length) engine.approve(side, held[side]); }
    const hint = `种子 ${seed}，最后的操作：${log.slice(-40).join("、")}`, [a, b] = machines.map(({ root }) => files(root));
    assert.deepEqual(a, b, `两台电脑不一致：${hint}`);
    for (const key of a) { const [x, y] = machines.map(({ root }) => path.join(root, key)); if (fs.statSync(x).isFile()) assert(fs.readFileSync(x).equals(fs.readFileSync(y)), `内容不同 ${key}：${hint}`); }
    const listed = await (await web("/sync/list", "POST", JSON.stringify({ root: "长跑/" }))).json(), cloud = listed.entries.map(item => item.key.replace(/^长跑\//, "")).filter(key => key && !key.endsWith("/")).sort();
    assert.deepEqual(cloud, a.filter(key => fs.statSync(path.join(machines[0].root, key)).isFile()), `与云端不一致：${hint}`);
    t.diagnostic(`种子 ${seed}：${rounds} 步，服务器重启 ${restarts} 次，剩余 ${a.length} 项`);
  });
});
