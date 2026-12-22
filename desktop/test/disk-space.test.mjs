// 仅使用临时目录与内存任务，避免接触真实账号、安装包和数据库。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DiskSpace, inspectDisk } from "../dist/disk-space.js";
import { MainLog } from "../dist/diagnostics.js";
import { FileEngine } from "../dist/engine/engine.js";

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-space-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const account = "a".repeat(64), owner = "profiles/default/accounts/" + account;
  const put = (name, size = 5) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(size));
    return file;
  };
  const log = new MainLog(path.join(root, "logs/main.log"));
  const tasks = new Map(), protectedIds = new Set();
  const options = { account, root, log, updaterRoot: root, version: "1.0.0-beta.30", updating: () => false, current: () => true,
    task: id => tasks.get(id) ?? "orphan", protectedTasks: async () => protectedIds,
    cache: { getCacheSize: async () => 82, clearCache: async () => {} },
    store: { privateAvailable: false, diskUsage: () => ({ pinned: 400, auto: 75, covers: 27, listings: 10, privateUnlocked: false }),
      reclaim: async () => { throw new Error("不应清理文件副本"); } } };
  return { options, owner, put, tasks, protectedIds, service: new DiskSpace(options) };
}
const age = file => { const old = new Date(Date.now() - 25 * 3600_000); fs.utimesSync(file, old, old); };

test("自动维护只移除当前账号的已完成残留、过期分片及已经安装的旧版本", async t => {
  const { options, owner, put, tasks, protectedIds } = fixture(t);
  const fetch = owner + "/fetch/", pending = "tessera-desktop-updater/pending/";
  const done = put(fetch + "done00000001/out/test.mp4");
  const fragment = put(fetch + "lost00000001/v/s000001.bin");
  const temp = put(owner + "/opens.json.abcdefghijkl.tmp");
  const installed = put(pending + "Tessera-1.0.0-beta.29-mac-arm64.zip");
  tasks.set("done00000001", "out/test.mp4");
  tasks.set("busy00000001", "busy");
  protectedIds.add("send00000001");
  const protectedFiles = [
    put(fetch + "busy00000001/data.part"), put(fetch + "send00000001/data.part"),
    put(fetch + "fresh0000001/data.part"), put(fetch + "done00000001/out/unrelated.mp4"),
    put(fetch + "lost00000001/out/only-copy.mp4"), put(owner + "/abcdefghijkl.edit"),
    put("open/" + options.account + "/abcdefghijkl/example.txt"),
    put(owner.replace(options.account, "b".repeat(64)) + "/fetch/done00000001/out/test.mp4"),
    put(pending + "Tessera-1.0.0-beta.31-win-x64.exe"), put("tessera-desktop-updater/update.zip"),
    put("tools/yt-dlp"), put(owner + "/opens.key"), put("profiles/default/offline/index.json"),
  ];
  for (const file of [fragment, ...protectedFiles.slice(0, 2)]) {
    age(file); age(path.dirname(file));
  }
  age(path.dirname(path.dirname(fragment))); age(temp);
  const counts = await inspectDisk(options);
  assert.equal(counts.temporary, 15);
  assert.equal(counts.working, 5);
  assert.equal(counts.drafts, 5);
  assert.equal(counts.updates, 5);
  await inspectDisk(options, "maintenance");
  for (const file of [done, fragment, temp, installed]) assert.equal(fs.existsSync(file), false);
  for (const file of protectedFiles) assert.ok(fs.existsSync(file), file);
});

test("智能索引与本机模型单独统计，包括没下完的部分，不混入其他", async t => {
  const { options, owner, put } = fixture(t);
  put(owner + "/smart-index.sqlite", 100); put(owner + "/smart-index.sqlite-wal", 20); put(owner + "/other.json", 3);
  put(owner.replace(options.account, "b".repeat(64)) + "/smart-index.sqlite", 999);
  put("tools/yt-dlp", 7); put("tools/pp-ocr-v6-small/det.onnx", 40); put("tools/sense-voice-small-q8/speech.onnx.x.part", 50);
  const sizes = await inspectDisk(options);
  assert.deepEqual([sizes.index, sizes.models, sizes.other], [120, 90, 10]);
  await inspectDisk(options, "maintenance");
  assert.equal((await inspectDisk(options)).models, 90);
});

test("忽略链接，确认后重新核对任务和安装状态，拒绝旧账号、旧统计和非白名单操作", async t => {
  const { options, owner, service, tasks, put } = fixture(t);
  const folder = owner + "/fetch/test00000001/";
  const data = put(folder + "data.part"), outside = put("unrelated/only.txt");
  const update = put("tessera-desktop-updater/pending/Tessera-1.0.0-beta.30-win-x64.exe");
  fs.linkSync(outside, path.join(path.dirname(data), "second.txt"));
  fs.symlinkSync(path.dirname(outside), path.join(path.dirname(data), "out"), "junction");
  tasks.set("test00000001", "out/only.txt");
  const a = await service.scan();
  assert.equal(a.temporary, 5);
  await assert.rejects(service.scan({ token: a.token, kinds: ["drafts"] }));
  const b = await service.scan();
  await assert.rejects(service.scan({ token: a.token, kinds: ["temporary"] }));
  tasks.set("test00000001", "busy");
  options.updating = () => true;
  const c = await service.scan({ token: b.token, kinds: ["temporary", "updates"] });
  assert.equal(c.temporary + c.updates, 0);
  options.current = () => false;
  await assert.rejects(service.scan({ token: c.token, kinds: ["browser"] }));
  assert.equal(service.cached(), null);
  for (const file of [data, outside, update]) assert.ok(fs.existsSync(file));
});

test("清理日志与 HTTP 缓存后重新统计，日志仍可写，保留其他文件", async t => {
  const { options, service, put } = fixture(t);
  const extra = put("logs/other.log");
  put("logs/main.log.1"); put("logs/main.log.fatal");
  options.log.write("info", "before");
  options.cache.clearCache = async () => { options.cache.getCacheSize = async () => 0; };
  const first = await service.scan();
  assert.ok(first.logs > 10);
  const next = await service.scan({ token: first.token, kinds: ["browser", "logs"] });
  assert.equal(next.logs + next.browser, 0);
  assert.equal(next.auto + next.covers, 102);
  assert.ok(fs.existsSync(extra));
  options.log.write("info", "after");
  await options.log.drain();
  assert.match((await options.log.recent()).join(""), /after/);
});

test("文件引擎清理跳过占用中、刚保留及更新的文件，清理封面不清目录", async t => {
  const { options, put } = fixture(t);
  const engine = new FileEngine({ root: options.root, device: "testing", vault: {} });
  const ids = ["a", "b", "c", "d"].map(s => s.repeat(32));
  const files = ids.map(id => put("n/" + id.slice(0, 2) + "/" + id + ".data"));
  const removed = [], keys = {};
  engine.keys.get = () => ({ keys });
  engine.space = { dir: options.root, kind: "n", keys, index: {
    cleanupBatch: (kind, after) => (kind === "covers" ? ["cover"] : ids).map((id, i) => ({ id, pos: i + 1 })).filter(row => row.pos > after).slice(0, 2),
    entry: id => ({ state: id === ids[1] ? "pinned" : "auto", used_at: id === ids[2] ? 200 : 1 }),
    deleteEntry: id => removed.push(id), deleteThumb: id => removed.push(id),
  }};
  engine.busy.set(ids[0], 1);
  await engine.reclaim("auto", 100, false, () => true);
  await engine.reclaim("covers", 100, false, () => true);
  assert.deepEqual(removed, [ids[3], "cover"]);
  assert.deepEqual(files.map(file => fs.existsSync(file)), [true, true, true, false]);
});

test("关闭私密副本和全部移除仅作用于当前账号，切换中止旧操作", async t => {
  const { options, put } = fixture(t);
  const engine = new FileEngine({ root: options.root, device: "testing", vault: {} });
  const keys = {}, space = { dir: path.join(options.root, "ownerA"), kind: "n", keys, index: { wipe() {} } };
  engine.space = space;
  engine.keys.get = () => ({ keys });
  engine.requireSpace = async () => space;
  const other = put("ownerB/p/file");
  const secret = put("ownerA/p/file");
  await engine.wipePrivate();
  assert.equal(fs.existsSync(secret), false);
  assert.ok(fs.existsSync(other));
  put("ownerA/p/file");
  const normal = put("ownerA/n/file");
  await engine.clear("all");
  assert.equal(fs.existsSync(secret) || fs.existsSync(normal), false);
  assert.ok(fs.existsSync(other));
  put("ownerA/p/file");
  engine.lockPrivate = async () => { engine.space = { ...space, dir: path.join(options.root, "ownerB") }; };
  await assert.rejects(engine.wipePrivate(), /账号已切换/);
  assert.ok(fs.existsSync(secret) && fs.existsSync(other));
});
