// 下载到文件夹的行为测试（docs/desktop-client-design.md §4.3、§7.4）。不需要 Electron：npm test。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DownloadQueue, CHUNK, subfolderOf } from "../dist/transfer/downloads.js";
import { prepareBrowserDownload } from "../dist/transfer/browser-download.js";

test("私密文件的「下载到」与「每次询问」均交给系统，选定前没有预设的保存路径", () => {
  const dir = path.join(os.tmpdir(), "下载位置");
  for (const [ask, always] of [[true, false], [false, true], [true, true]]) {
    const dialogs = [];
    const item = {
      getFilename: () => "歌曲.mp3",
      getURLChain: () => ["https://tessera.localhost/api/user/v1/private/content?download=1" + (ask ? "&ask_save=1" : ""), "https://tessera.localhost/content"],
      setSaveDialogOptions: options => dialogs.push(options),
      setSavePath: () => assert.fail("不应绕过另存为"),
    };
    assert.deepEqual(prepareBrowserDownload(item, dir, always), { name: "歌曲.mp3", target: "" });
    assert.deepEqual(dialogs, [{ title: "下载到", defaultPath: path.join(dir, "歌曲.mp3") }]);
  }
});

test("未开启询问时普通下载仍自动避开重名文件", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-save-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "歌曲.mp3"), "");
  let target;
  const item = {
    getFilename: () => "歌曲.mp3",
    getURLChain: () => ["https://tessera.localhost/api/user/v1/private/content?path=x%26ask_save%3D1&download=1"],
    setSavePath: value => { target = value; },
  };
  const result = prepareBrowserDownload(item, dir, false);
  assert.equal(target, path.join(dir, "歌曲 (1).mp3"));
  assert.deepEqual(result, { name: "歌曲 (1).mp3", target });
});

const MiB = 1024 * 1024;
const etagOf = data => createHash("md5").update(data).digest("hex");

async function mockServer() {
  const state = { files: new Map(), bytesServed: 0, contentRequests: 0, delayMs: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/user/v1/upload-config") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ read_concurrency: 8, cache_concurrency: 4 })); return; }
    if (url.pathname === "/api/user/v1/list") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const objects = [], folders = new Set();
      for (const [key, data] of state.files) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.includes("/")) folders.add(prefix + rest.slice(0, rest.indexOf("/") + 1)); else objects.push({ key, size: data.length, etag: etagOf(data) });
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ objects, common_prefixes: [...folders], next_cursor: null }));
      return;
    }
    if (url.pathname === "/api/user/v1/content") {
      state.contentRequests++;
      const data = state.files.get(url.searchParams.get("path"));
      if (!data) { res.writeHead(404).end(); return; }
      const etag = `"${etagOf(data)}"`;
      let start = 0, end = data.length - 1, partial = false;
      const range = req.headers.range;
      if (range && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        start = Number(match[1]); if (match[2]) end = Math.min(Number(match[2]), data.length - 1); partial = true;
      }
      const body = data.subarray(start, end + 1);
      res.writeHead(partial ? 206 : 200, { etag, "content-length": body.length, ...(partial ? { "content-range": `bytes ${start}-${end}/${data.length}` } : {}) });
      // 分段写出：便于测试中途暂停。
      let offset = 0;
      const write = () => {
        if (offset >= body.length || res.destroyed) { res.end(); return; }
        const piece = body.subarray(offset, offset + 256 * 1024);
        offset += piece.length; state.bytesServed += piece.length;
        res.write(piece);
        if (state.delayMs) setTimeout(write, state.delayMs); else setImmediate(write);
      };
      write();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = (p, init = {}) => fetch(base + p, { method: init.method ?? "GET", headers: init.headers, body: init.body, signal: init.signal });
  return { state, upstream, close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

async function setup(overrides = {}) {
  // macOS 的临时目录可能经 /var 映射到 /private/var，使用与下载队列一致的真实根路径。
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-transfer-")));
  const out = path.join(base, "Downloads");
  fs.mkdirSync(out);
  const server = await mockServer();
  const settings = { connections: 4, limit: 0, filesAtOnce: 2, ...overrides.settings };
  const finished = [];
  const open = () => {
    const queue = new DownloadQueue({ db: path.join(base, "transfers.sqlite"), upstream: server.upstream, settings: () => settings,
      localCopy: overrides.localCopy, onFinished: summary => finished.push(summary) });
    queue.start();
    return queue;
  };
  // 清理时关闭当前的队列（测试里可能换成重新打开的）：Windows 不能删除仍打开的数据库文件。
  const t = { base, out, server, settings, queue: open(), open, finished,
    cleanup: async () => { try { t.queue.close(); } catch {} await server.close(); fs.rmSync(base, { recursive: true, force: true }); } };
  return t;
}

const until = async (check, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) { if (Date.now() > deadline) throw new Error("等待超时"); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const item = (t, key) => ({ path: key, etag: etagOf(t.server.state.files.get(key)), size: t.server.state.files.get(key).length });
const statusOf = (queue, id) => queue.list().find(job => job.id === id)?.status;

test("下载文件：多连接写出，完成后改为正式文件名；重名时加序号", async () => {
  const t = await setup();
  try {
    const data = randomBytes(3 * CHUNK + 123);
    t.server.state.files.set("docs/报告.pdf", data);
    fs.writeFileSync(path.join(t.out, "报告.pdf"), "已有");
    const [id] = t.queue.add([item(t, "docs/报告.pdf")], t.out);
    await until(() => statusOf(t.queue, id) === "done");
    const target = path.join(t.out, "报告 (1).pdf");
    assert.ok(fs.readFileSync(target).equals(data));
    assert.ok(!fs.existsSync(target + ".part"));
    assert.equal(fs.readFileSync(path.join(t.out, "报告.pdf"), "utf8"), "已有");
    assert.equal(t.queue.list()[0].target, target);
    assert.equal(t.finished.length, 1);
  } finally { await t.cleanup(); }
});

test("下载文件夹：保持目录结构", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("相册/a.jpg", randomBytes(1000));
    t.server.state.files.set("相册/2024/夏天/b.jpg", randomBytes(CHUNK + 5));
    t.server.state.files.set("相册/2024/c.txt", Buffer.from("c"));
    t.server.state.files.set("其他/d.txt", Buffer.from("d"));
    const [id] = t.queue.add([{ path: "相册/" }], t.out);
    await until(() => statusOf(t.queue, id) === "done");
    const summary = t.queue.list()[0];
    assert.equal(summary.files, 3);
    assert.equal(summary.doneFiles, 3);
    assert.ok(fs.readFileSync(path.join(t.out, "相册", "2024", "夏天", "b.jpg")).equals(t.server.state.files.get("相册/2024/夏天/b.jpg")));
    assert.equal(fs.readFileSync(path.join(t.out, "相册", "2024", "c.txt"), "utf8"), "c");
    assert.ok(!fs.existsSync(path.join(t.out, "相册", "d.txt")));
  } finally { await t.cleanup(); }
});

test("本机有完整副本时直接写出，不走网络", async () => {
  const data = randomBytes(2 * MiB + 7);
  const localCopy = async etag => etag === etagOf(data) ? { size: data.length, blocks: 3, read: async i => data.subarray(i * MiB, (i + 1) * MiB), release: () => undefined } : null;
  const t = await setup({ localCopy });
  try {
    t.server.state.files.set("a.bin", data);
    const [id] = t.queue.add([item(t, "a.bin")], t.out);
    await until(() => statusOf(t.queue, id) === "done");
    assert.ok(fs.readFileSync(path.join(t.out, "a.bin")).equals(data));
    assert.equal(t.server.state.contentRequests, 0);
    assert.equal(t.queue.list()[0].local, true);
  } finally { await t.cleanup(); }
});

test("断点续传：退出后重新打开，只下载缺的区间", async () => {
  const t = await setup({ settings: { connections: 1 } });
  try {
    const data = randomBytes(6 * CHUNK);
    t.server.state.files.set("big.iso", data);
    t.server.state.delayMs = 2;
    const [id] = t.queue.add([item(t, "big.iso")], t.out);
    await until(() => (t.queue.job(id)?.bytes ?? 0) >= 2 * CHUNK);
    t.queue.close();
    t.server.state.delayMs = 0;
    const servedBefore = t.server.state.bytesServed;
    const reopened = t.open();
    t.queue = reopened;
    await until(() => statusOf(reopened, id) === "done", 20000);
    assert.ok(fs.readFileSync(path.join(t.out, "big.iso")).equals(data));
    const refetched = t.server.state.bytesServed - servedBefore;
    assert.ok(refetched <= 4 * CHUNK + CHUNK, `续传应只下载缺的区间，实际 ${refetched}`);
  } finally { await t.cleanup(); }
});

test("下载中文件被修改：重新开始，得到新版本", async () => {
  const t = await setup({ settings: { connections: 1 } });
  try {
    t.server.state.files.set("doc.bin", randomBytes(4 * CHUNK));
    t.server.state.delayMs = 2;
    const [id] = t.queue.add([item(t, "doc.bin")], t.out);
    await until(() => (t.queue.job(id)?.bytes ?? 0) >= CHUNK);
    const fresh = randomBytes(3 * CHUNK + 9);
    t.server.state.files.set("doc.bin", fresh);
    t.server.state.delayMs = 0;
    await until(() => statusOf(t.queue, id) === "done", 20000);
    assert.ok(fs.readFileSync(path.join(t.out, "doc.bin")).equals(fresh));
  } finally { await t.cleanup(); }
});

test("暂停与继续；取消时删除 .part", async () => {
  const t = await setup({ settings: { connections: 1 } });
  try {
    const data = randomBytes(4 * CHUNK);
    t.server.state.files.set("v.mkv", data);
    t.server.state.delayMs = 2;
    const [id] = t.queue.add([item(t, "v.mkv")], t.out);
    await until(() => (t.queue.job(id)?.bytes ?? 0) >= CHUNK);
    t.queue.pause(id);
    assert.equal(statusOf(t.queue, id), "paused");
    t.server.state.delayMs = 0;
    t.queue.resume(id);
    await until(() => statusOf(t.queue, id) === "done", 20000);
    assert.ok(fs.readFileSync(path.join(t.out, "v.mkv")).equals(data));
    // 取消另一个下载：.part 删除，任务移除。
    t.server.state.files.set("w.mkv", randomBytes(4 * CHUNK));
    t.server.state.delayMs = 2;
    const [other] = t.queue.add([item(t, "w.mkv")], t.out);
    await until(() => (t.queue.job(other)?.bytes ?? 0) >= CHUNK);
    await t.queue.cancel(other);
    assert.equal(t.queue.job(other), null);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!fs.existsSync(path.join(t.out, "w.mkv.part")));
  } finally { await t.cleanup(); }
});

test("限速：按设置的速率下载", async () => {
  const t = await setup({ settings: { limit: 2 * MiB } });
  try {
    t.server.state.files.set("a.bin", randomBytes(4 * MiB));
    const started = Date.now();
    const [id] = t.queue.add([item(t, "a.bin")], t.out);
    await until(() => statusOf(t.queue, id) === "done");
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1200, `4 MiB 按 2 MiB/s 至少需要约 1.5 秒，实际 ${elapsed} ms`);
  } finally { await t.cleanup(); }
});

test("文件已不存在：失败并说明原因，不重试", async () => {
  const t = await setup();
  try {
    const [id] = t.queue.add([{ path: "gone.txt", etag: "x", size: 10 }], t.out);
    await until(() => statusOf(t.queue, id) === "failed");
    assert.match(t.queue.list()[0].error, /不存在/);
    assert.ok(!fs.existsSync(path.join(t.out, "gone.txt")));
  } finally { await t.cleanup(); }
});

test("助手指定的子文件夹只能落在下载位置之下（§7.8）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-sub-"));
  assert.equal(subfolderOf(root, "资料/2026"), path.join(root, "资料", "2026"));
  assert.equal(subfolderOf(root, "a\\b/"), path.join(root, "a", "b"), "尾斜杠与反斜杠按分隔符处理");
  for (const bad of ["..", "/a", "\\\\host\\share", "NUL.txt", "a/../../x", "C:/x", "a/./b", "a\u0000b", "x.", "", "a/" + "b/".repeat(8) + "c"]) {
    assert.throws(() => subfolderOf(root, bad), /子文件夹/, bad);
  }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-out-"));
  // Windows 目录联接无需开发者模式，同样必须被目录边界校验拦截。
  fs.symlinkSync(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => subfolderOf(root, "link/x"), /符号链接/);
  fs.writeFileSync(path.join(root, "file"), "x");
  assert.throws(() => subfolderOf(root, "file/x"), /符号链接或文件/);
});
