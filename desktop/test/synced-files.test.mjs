import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { Channel } from "../dist/engine/channel.js";
import { Catalog, policy } from "../dist/indexing/catalog.js";
import { FETCH_DEFAULT, FETCH_LIMITS, FETCH_MAX, Originals, READ_LIMIT, downloadOriginal, downloadTimeout, syncedCopy } from "../dist/indexing/originals.js";
import { performanceSnapshot, recordRead, resetPerformance } from "../dist/performance.js";
import { LocalStore } from "../dist/store.js";
import { SyncClient } from "../dist/sync/client.js";
import { SyncHost } from "../dist/sync/host.js";
import { SyncedFiles } from "../dist/synced-files.js";
import { DownloadQueue } from "../dist/transfer/downloads.js";
import { MockCloud } from "./support/sync-cloud.mjs";

describe("预览读取同步原件", () => {
  // 预览直接读取同步文件夹里的原件（docs/folder-sync-design.md §16）。
  const M = 1024 ** 2, dirs = [];
  after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const temp = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-preview-"))); dirs.push(dir); return dir; };
  const until = async (check, label, ms = 15_000) => { for (const end = Date.now() + ms; !await check(); await new Promise(done => setTimeout(done, 20))) if (Date.now() > end) assert.fail("等待超时：" + label); };
  const url = (key, etag, size, extra = {}) => new URL("https://tessera.localhost/api/user/v1/content?" + new URLSearchParams({ path: key, v: etag, size: String(size), bucket_id: "7", ...extra }));
  const get = (files, at, headers = {}, init = {}) => files.handle(new Request(at, { headers, ...init }), at);
  const bytes = async response => Buffer.from(await response.arrayBuffer());

  async function machine(t, options = {}) {
    const dir = temp(), root = path.join(dir, "files"), cloud = new MockCloud(), asked = [];
    fs.mkdirSync(path.join(root, "课程"), { recursive: true });
    const data = randomBytes(3 * M + 77); fs.writeFileSync(path.join(root, "课程", "第一课.mp4"), data); fs.writeFileSync(path.join(root, "页.html"), "<b>一</b>");
    let quiet = 0;
    const host = new SyncHost({ dir: path.join(dir, "state"), upstream: cloud.upstream, protectedPaths: [], home: path.join(dir, "home"), poll: 60_000, trash: async () => undefined, watch: { delay: 30, maxDelay: 200 }, engine: { quiet: () => quiet } });
    t.after(() => host.close());
    const id = await host.add({ local: root, remote: "work/", mode: "two-way" });
    await until(() => host.list()[0].status === "synced", "首次同步");
    const state = { client: { locate: files => { asked.push(files.length); return host.locate(files); } }, requests: [] };
    const files = new SyncedFiles({ bucket: 7, client: () => state.client, folders: () => host.list(), wait: 5000, upstream: async (route, init) => {
      state.requests.push(init.headers);
      const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.range), item = state.cloud ?? { etag: cloud.objects.get("work/课程/第一课.mp4").etag, data };
      return new Response(item.data.subarray(+from, +to + 1), { status: 206, headers: { etag: `"${item.etag}"` } });
    }, ...options });
    return { root, data, cloud, host, id, files, state, asked, etag: cloud.objects.get("work/课程/第一课.mp4").etag, freeze: () => { quiet = 60_000; } };
  }
  const KEY = "work/课程/第一课.mp4";

  test("整份、区间与末尾都与原件一致，连续拖动只问一次同步，不联网", async t => {
    const a = await machine(t), size = a.data.length, at = url(KEY, a.etag, size, { preview: "1" });
    const whole = await get(a.files, at);
    assert.equal(whole.status, 200); assert.equal(whole.headers.get("content-type"), "video/mp4"); assert.equal(whole.headers.get("etag"), `"${a.etag}"`);
    assert.equal(whole.headers.get("x-tessera-local"), "synced"); assert.ok(a.data.equals(await bytes(whole)));
    for (const [range, from, to] of [["bytes=0-", 0, size - 1], ["bytes=5-9", 5, 9], [`bytes=${M - 3}-${M + 4}`, M - 3, M + 4], ["bytes=-50", size - 50, size - 1], [`bytes=${size - 1}-${size + 99}`, size - 1, size - 1]]) {
      const part = await get(a.files, at, { range });
      assert.equal(part.status, 206); assert.equal(part.headers.get("content-range"), `bytes ${from}-${to}/${size}`); assert.equal(part.headers.get("content-length"), String(to - from + 1));
      assert.ok(a.data.subarray(from, to + 1).equals(await bytes(part)), range);
    }
    assert.deepEqual([a.asked.length, a.state.requests.length], [1, 0]);
    // 响应里没有本机路径；网页不给可执行的类型。
    assert.ok(![...whole.headers].flat().join("\n").includes(a.root));
    const page = a.cloud.objects.get("work/页.html"), html = await get(a.files, url("work/页.html", page.etag, page.data.length));
    assert.equal(html.headers.get("content-type"), "application/octet-stream"); await html.body.cancel();
  });

  test("版本、账号、位置对不上，或是下载、多区间、没写版本的请求，都交给原来的途径", async t => {
    const a = await machine(t), size = a.data.length, ok = url(KEY, a.etag, size);
    const bad = [url(KEY, "旧版本", size), url(KEY, a.etag, size - 1), url(KEY, a.etag, size, { bucket_id: "8" }), url("别处/第一课.mp4", a.etag, size), url(KEY, a.etag, size, { download: "1" }),
      url("work/../课程/第一课.mp4", a.etag, size), url(".tgdrive/private/a", a.etag, size)];
    for (const name of ["v", "size", "bucket_id"]) { const at = new URL(ok); at.searchParams.delete(name); bad.push(at); }
    for (const at of bad) assert.equal(await get(a.files, at), null, decodeURIComponent(at.search));
    for (const headers of [{ range: "bytes=0-1,5-6" }, { range: `bytes=${size}-` }, { range: "bytes=9-2" }, { "if-range": '"other"' }]) assert.equal(await get(a.files, ok, headers), null, JSON.stringify(headers));
    assert.equal(await get(a.files, ok, {}, { method: "HEAD" }), null);
    await a.host.pause(a.id, true); assert.equal((await get(a.files, ok, { range: "bytes=0-9" })).status, 206, "暂停的文件夹仍可读");
    await a.host.remove(a.id); assert.equal(await get(a.files, ok), null, "不再同步后，记住的位置也不能用");
    a.state.client = null; assert.equal(await get(a.files, ok), null);
  });

  test("改过还没上传的文件不直接读；读到一半被改时从云端接着取同一版本", async t => {
    const a = await machine(t), size = a.data.length, at = url(KEY, a.etag, size), file = path.join(a.root, "课程", "第一课.mp4");
    a.freeze();
    const response = await get(a.files, at), reader = response.body.getReader(), parts = [Buffer.from((await reader.read()).value)];
    await new Promise(done => setTimeout(done, 50)); // 流会先备好下一块
    fs.writeFileSync(file, randomBytes(size));
    for (let part; !(part = await reader.read()).done;) parts.push(Buffer.from(part.value));
    assert.ok(a.data.equals(Buffer.concat(parts)), "前后拼起来仍是同一版本");
    assert.equal(a.state.requests.length, 1); assert.equal(a.state.requests[0]["if-range"], `"${a.etag}"`);
    assert.equal(await get(a.files, at), null, "本机的新内容还不是云端的这一版");
  });

  test("云端同时换了版本时中断，不拼接两个版本；同步线程没有回应时不耽误预览", async t => {
    const a = await machine(t), size = a.data.length, at = url(KEY, a.etag, size);
    a.freeze();
    const response = await get(a.files, at), reader = response.body.getReader(); await reader.read();
    await new Promise(done => setTimeout(done, 50));
    fs.writeFileSync(path.join(a.root, "课程", "第一课.mp4"), randomBytes(size)); a.state.cloud = { etag: "新版本", data: randomBytes(size) };
    await assert.rejects(async () => { while (!(await reader.read()).done); });
    const slow = new SyncedFiles({ bucket: 7, client: () => ({ locate: () => new Promise(() => undefined) }), folders: () => [{ remote: "work/" }], upstream: async () => { throw new Error(); }, wait: 30 });
    const started = Date.now(); assert.equal(await get(slow, at), null); assert.ok(Date.now() - started < 2000);
    assert.deepEqual(await slow.locate([{ key: KEY, etag: "x" }, { key: "别处", etag: "x" }]), [null, null]);
    assert.equal((await a.files.locate([{ key: "work/页.html", etag: a.cloud.objects.get("work/页.html").etag }])).filter(Boolean).length, 1, "不带大小也能按版本查");
  });

  test("性能统计分开记录同步原件与联网原因，不记录是哪个文件", async t => {
    const a = await machine(t), size = a.data.length, route = "/api/user/v1/content";
    const slow = new SyncedFiles({ bucket: 7, client: () => ({ locate: () => new Promise(() => undefined) }), folders: () => [{ remote: "work/" }], upstream: async () => { throw new Error(); }, wait: 30 });
    resetPerformance(); t.after(resetPerformance);
    // 与网关相同：同一个 Request 先问同步文件夹，没有接住时联网。
    const read = async (files, at) => { const request = new Request(at), response = await files.handle(request, at); await response?.body.cancel(); recordRead(route, response ?? new Response("x"), 5, request); };
    await read(a.files, url(KEY, a.etag, size)); await read(a.files, url(KEY, "旧版本", size)); await read(slow, url(KEY, a.etag, size));
    const plain = url(KEY, a.etag, size); plain.searchParams.delete("v"); await read(a.files, plain);
    await read(a.files, url("别处/一.mp4", a.etag, size));
    recordRead(route, new Response("x", { headers: { "x-tessera-local": "partial" } }), 5);
    recordRead(route, null, 5); recordRead("/api/user/v1/thumbnail", new Response("x", { headers: { "x-tessera-local": "hit" } }), 1);
    const value = performanceSnapshot();
    assert.deepEqual(value.sources.content, { synced: 1, copy: 0, partial: 1, remote: 4, offline: 0, failed: 1 });
    assert.deepEqual(value.sources.cover, { synced: 0, copy: 1, partial: 0, remote: 0, offline: 0, failed: 0 });
    assert.deepEqual(value.misses, { busy: 1, unmatched: 1, unversioned: 1, absent: 0, outdated: 0, incomplete: 1, direct: 1 });
    assert.deepEqual(value.reads, { hit: 2, partial: 1, remote: 4, offline: 0, failed: 1 }, "旧版界面仍看到合计");
    assert.ok(!JSON.stringify(value).includes("课程"));
  });
});

describe("索引读取同步原件", () => {
  // 智能索引直接读取同步文件夹里的原件（docs/smart-index-design.md §35）。
  const M = 1024 ** 2, dirs = [];
  after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const temp = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-synced-"))); dirs.push(dir); return dir; };
  const wait = ms => new Promise(done => setTimeout(done, ms));
  const until = async (check, label, ms = 8000) => { for (const end = Date.now() + ms; !await check(); await wait(20)) if (Date.now() > end) assert.fail("等待超时：" + label); };
  const stampOf = file => { const stat = fs.lstatSync(file); return { file, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs }; };
  /** 没有任何加密本机副本的存储。 */
  const empty = { indexInput: async () => null, indexProbe: async (_, files) => files.map(() => false), localCopy: async () => null };

  test("只认已经确认一致、没有再动过的文件；版本不同、编辑中、云端更新后都不算；暂停时仍可用", async t => {
    const dir = temp(), root = path.join(dir, "files"), cloud = new MockCloud();
    fs.mkdirSync(path.join(root, "子目录"), { recursive: true });
    fs.writeFileSync(path.join(root, "子目录", "合同.txt"), "押金两千"); fs.writeFileSync(path.join(root, "b.txt"), "二");
    // quiet 很长：改动后停在「等待写完」，不会马上上传。
    let quiet = 0;
    const host = new SyncHost({ dir: path.join(dir, "state"), upstream: cloud.upstream, protectedPaths: [], home: path.join(dir, "home"), poll: 60_000, trash: async () => undefined, watch: { delay: 30, maxDelay: 200 }, engine: { quiet: () => quiet } });
    t.after(() => host.close());
    const id = await host.add({ local: root, remote: "work/", mode: "two-way" });
    await until(() => host.list()[0].status === "synced", "首次同步");
    const want = key => { const item = cloud.objects.get(key); return { key, size: item.data.length, etag: item.etag }; };
    const contract = want("work/子目录/合同.txt"), other = want("work/b.txt");
    const found = await host.locate([contract, other, { ...contract, etag: "旧版本" }, { ...contract, size: 1 }, { ...contract, key: "别处/合同.txt" }, { ...contract, key: "work/../合同.txt" }]);
    assert.deepEqual(found.map(Boolean), [true, true, false, false, false, false]);
    assert.equal(found[0].file, path.join(root, "子目录", "合同.txt"));
    await assert.rejects(host.locate(Array(501).fill(contract)));

    await host.pause(id, true);
    assert.deepEqual((await host.locate([contract])).map(Boolean), [true], "暂停的文件夹");
    fs.writeFileSync(path.join(root, "子目录", "合同.txt"), "押金三千");
    assert.deepEqual((await host.locate([contract, other])).map(Boolean), [false, true], "暂停期间改过的不算");
    quiet = 60_000; await host.pause(id, false); await wait(300);
    assert.deepEqual((await host.locate([contract])).map(Boolean), [false], "还没上传的修改不算");
    quiet = 0; host.now(null);
    await until(async () => (await host.locate([want("work/子目录/合同.txt")]))[0], "上传后按新版本可用");
    assert.deepEqual((await host.locate([contract])).map(Boolean), [false], "旧版本不再可用");
    await host.remove(id);
    assert.deepEqual(await host.locate([other]), [null], "不再同步后不读取");
  });

  test("先用加密副本，再用同步文件夹；读取途中变化就作废，整份读取最多 64 MB", async () => {
    const dir = temp(), file = path.join(dir, "a.bin"), data = randomBytes(2 * M + 123); fs.writeFileSync(file, data);
    const source = { key: "work/a.bin", size: data.length, etag: "v1", kind: "pdf" };
    let at = stampOf(file), asked = 0;
    const synced = async files => { asked++; assert.deepEqual(Object.keys(files[0]), ["key", "size", "etag"]); return files.map(() => at); };
    const originals = new Originals(empty, "me", synced);
    assert.deepEqual(await originals.probe([source, source]), [true, true]);
    assert.ok(data.equals(await originals.bytes(source, true)));
    const copy = await originals.copy(source, true);
    assert.deepEqual([copy.size, copy.blocks, (await copy.read(2)).length], [data.length, 3, 123]);
    fs.appendFileSync(file, "x");
    assert.equal(await copy.read(0), null, "改过以后不再读取"); assert.equal(await originals.bytes(source, true), null);
    fs.rmSync(file); assert.equal(await syncedCopy(at).read(0), null, "移走后不报错");

    const held = Buffer.from("加密副本"), full = { ...empty, indexInput: async (_ns, _file, probe) => probe ? true : held, indexProbe: async (_, files) => files.map(() => true), localCopy: async () => ({ size: 1, blocks: 1 }) };
    asked = 0; const first = new Originals(full, "me", synced);
    assert.deepEqual([await first.bytes(source, true), await first.probe([source]), (await first.copy(source, true)).size, asked], [held, [true], 1, 0]);

    // 稀疏文件，不真的写入这么多内容。
    const big = path.join(dir, "big.bin"); fs.writeFileSync(big, ""); fs.truncateSync(big, READ_LIMIT + 1); at = stampOf(big);
    await assert.rejects(originals.bytes({ ...source, size: READ_LIMIT + 1 }, true), /超过本机分析上限/);
    assert.equal((await originals.copy({ ...source, size: READ_LIMIT + 1 }, true)).size, READ_LIMIT + 1, "大文档与音视频按块读取");
    const off = new Originals(empty, "me", async () => { throw new Error("同步已停止"); });
    assert.deepEqual([await off.probe([source]), await off.bytes(source, true), await off.copy(source, false)], [[false], null, null]);
    if (process.platform !== "win32") {
      const link = path.join(dir, "link"); fs.symlinkSync(big, link);
      assert.equal(await syncedCopy({ ...at, file: link }).read(0), null, "不跟随符号链接");
    }
  });

  test("本机图片不限大小：只在云端的等待本机内容，知识库自动下载以 64 MB 为限；以前标为过大的重新判断", async t => {
    const picture = (name, size) => ({ key: "docs/" + name, kind: "image", etag: name, size, source: name, media: {}, assets: [] });
    const files = [picture("a本机.png", 50 * M), picture("b云端.png", 50 * M), picture("c超大.png", 65 * M), picture("d本机超大.png", 900 * M)], calls = [];
    const dir = temp(), key = randomBytes(32), db = path.join(dir, "index.db");
    const p = policy({ roots: ["docs/"], exclude: [], kinds: ["image"], cap: 512, threads: 2, ocr: true });
    const old = new Catalog(db, key);
    old.record(p, files[0], "s", { ocr: { state: "large" }, clip: { state: "large" } });
    assert.deepEqual(old.plan(p, files[0], false), []); old.set("parser", 4); old.close();
    const again = new Catalog(db, key); assert.ok(again.plan(p, files[0], false).includes("ocr")); again.close();

    const w = new Worker(new URL("../dist/indexing/worker.js", import.meta.url), { workerData: { key, file: path.join(dir, "worker.db") } });
    const rpc = new Channel(w, (op, args) => {
      const [arg] = args;
      if (op === "manifest") return arg.since !== undefined ? { files: [], next: null, now: 1000 } : { files: arg.paths ? files.filter(f => arg.paths.includes(f.key)) : arg.cursor ? [] : files, cursor: null };
      if (op === "pressure") return ""; if (op === "online") return true; if (op === "engines") return { ocr: "m" }; if (op === "ready") return false;
      if (op === "probe") return arg.map(f => f.key.includes("本机")); if (op === "release" || op === "log" || op === "updated") return;
      if (op === "input") { calls.push([arg.key, args[3]]); return arg.key.includes("本机") ? { handle: "h", size: arg.size, head: new Uint8Array(4) } : null; }
      if (op === "picture") return args[1].key.includes("本机") ? { items: [{ text: "巨幅海报", x: 0, y: 0, w: 1, h: 1 }], engine: "m" } : null;
      if (op === "process") return { items: [{ text: "发票抬头", x: 0, y: 0, w: 1, h: 1 }], engine: "m" };
      throw Error(op);
    });
    t.after(async () => { rpc.close(); await w.terminate(); });
    await rpc.call("start", [p, false]);
    await until(async () => !(await rpc.call("status")).busy, "分析结束");
    const state = Object.fromEntries((await rpc.call("search", [{ q: "" }])).hits.map(h => [h.key.slice(5), h.state]));
    assert.equal(state["b云端.png"], "waiting"); assert.equal(state["c超大.png"], "waiting");
    assert.equal((await rpc.call("search", [{ q: "巨幅海报" }])).hits[0].key, "docs/d本机超大.png");
    assert.ok(!calls.some(([name]) => name.includes("超大")), "超过上限的不读取");
    assert.equal((await rpc.call("search", [{ q: "发票" }])).hits[0].key, "docs/a本机.png");
    await rpc.call("knowledgeSave", [{ name: "图", folders: ["docs/"], exclude: [], access: "always", origin: "fetch" }]);
    await until(async () => !(await rpc.call("status")).busy, "知识库分析结束");
    assert.ok(calls.some(([name, download]) => name.includes("云端") && download), "64 MB 以内的允许从云端下载");
    assert.ok(!calls.some(([name]) => name.includes("超大")), "超过 64 MB 的不下载");
  });

  test("下载时限随大小放宽，始终是 AbortSignal.timeout 接受的整数", () => {
    for (const size of [1, 5_269_515, 32 * M + 1, 41_968_927, 65_037_221, ...FETCH_LIMITS.map(n => n * M), FETCH_MAX * M - 1]) assert.doesNotThrow(() => AbortSignal.timeout(downloadTimeout(size)));
    assert.deepEqual([downloadTimeout(1), downloadTimeout(32 * M), downloadTimeout(FETCH_DEFAULT * M)], [180_000, 180_000, 360_000]);
  });

  test("自动下载 32–64 MB 的文档：以前停在等待本机内容的自动补上，正文与页面识别只下载一次；本机有副本时按块读取，超过上限不下载", async t => {
    const pdf = (name, size) => ({ key: "docs/" + name, kind: "pdf", etag: name, size, source: name, media: {}, assets: [] });
    const files = [pdf("a云端.pdf", 60 * M), pdf("b本机.pdf", 60 * M), pdf("c超限.pdf", 65 * M), pdf("d小.pdf", M)], calls = [];
    let reachable = false;
    const w = new Worker(new URL("../dist/indexing/worker.js", import.meta.url), { workerData: { key: randomBytes(32), file: path.join(temp(), "worker.db") } });
    const rpc = new Channel(w, (op, args) => {
      const [arg, second] = args;
      if (op === "manifest") return arg.since !== undefined ? { files: [], next: null, now: 1000 } : { files: arg.paths ? files.filter(f => arg.paths.includes(f.key)) : arg.cursor ? [] : files, cursor: null };
      if (op === "pressure") return ""; if (op === "online") return true; if (op === "engines") return { ocr: "m" }; if (op === "ready") return false;
      if (op === "probe") return arg.map(f => f.key.includes("本机")); if (["release", "log", "updated"].includes(op)) return;
      const document = { pages: ["违约条款", ""], blank: [2], partial: false };
      if (op === "input") { calls.push(["input", arg.key.slice(5), args[3]]); return reachable && args[3] ? { handle: "h:" + arg.key, size: arg.size, head: Buffer.from("%PDF-1.7") } : null; }
      if (op === "process") { calls.push(["process", second.handle]); return document; }
      if (op === "document") { calls.push(["document", arg.key]); return arg.key.includes("本机") ? document : null; }
      if (op === "ocrPages") { calls.push(["ocrPages", typeof arg === "string" ? arg : arg.key]); return [{ page: 2, items: [{ text: "扫描文字", x: 0, y: 0, w: 1, h: 1 }], engine: "m" }]; }
      throw Error(op);
    });
    t.after(async () => { rpc.close(); await w.terminate(); });
    const idle = label => until(async () => !(await rpc.call("status")).busy, label);
    const state = async () => Object.fromEntries((await rpc.call("search", [{ q: "" }])).hits.map(h => [h.key.slice(5, -4), h.state]));
    await rpc.call("start", [policy({ roots: ["docs/"], exclude: [], kinds: ["pdf"], cap: 512, threads: 2, ocr: true }), false]);
    await rpc.call("knowledgeSave", [{ name: "资料", folders: ["docs/"], exclude: [], access: "always", origin: "fetch" }]);
    await idle("第一次分析");
    assert.deepEqual(await state(), { "a云端": "waiting", "b本机": "ready", "c超限": "waiting", "d小": "waiting" });
    const shown = await rpc.call("knowledge");
    assert.deepEqual([shown.bases[0].limit, shown.downloadLimit], [FETCH_DEFAULT, FETCH_DEFAULT * M], "旧界面仍读 downloadLimit");

    // 知识库不用重建或重新保存，下一次核对就会补上。
    reachable = true; calls.length = 0;
    await rpc.call("refresh"); await idle("再次核对");
    assert.deepEqual(await state(), { "a云端": "ready", "b本机": "ready", "c超限": "waiting", "d小": "ready" });
    const about = name => calls.filter(call => call[1].includes(name));
    assert.deepEqual(about("a云端"), [["input", "a云端.pdf", true], ["process", "h:docs/a云端.pdf"], ["ocrPages", "h:docs/a云端.pdf"]]);
    assert.equal(about("b本机").length, 0, "已完成的不再读取");
    assert.ok(!about("c超限").some(call => call[0] === "input"), "超过 64 MB 的不下载");
    assert.equal((await rpc.call("search", [{ q: "扫描" }])).hits.length, 3);
  });

  test("每个知识库单独设置自动下载上限：调高后自动补做，调低保留结果；重叠时按最大的算；不下载的不处理；暂停时等继续", async t => {
    const file = (name, kind, size) => ({ key: "docs/" + name, kind, etag: name, size, source: name, media: {}, assets: [] });
    const files = [file("a小.pdf", "pdf", 50 * M), file("b大.pdf", "pdf", 100 * M), file("c大图.png", "image", 100 * M), file("d更大.pdf", "pdf", 200 * M), file("e影片.mp4", "video", 100 * M)];
    const calls = [], seen = { full: 0 };
    const w = new Worker(new URL("../dist/indexing/worker.js", import.meta.url), { workerData: { key: randomBytes(32), file: path.join(temp(), "worker.db") } });
    const rpc = new Channel(w, (op, args) => {
      const [arg, second] = args;
      if (op === "manifest") {
        if (arg.since === undefined && !arg.paths) seen.full++;
        return arg.since !== undefined ? { files: [], next: null, now: 1000 } : { files: arg.paths ? files.filter(f => arg.paths.includes(f.key)) : arg.cursor ? [] : files, cursor: null };
      }
      if (op === "pressure") return ""; if (op === "online") return true; if (op === "engines") return { ocr: "m" }; if (op === "ready") return false;
      if (op === "probe") return arg.map(() => false); if (["release", "log", "updated"].includes(op)) return;
      if (op === "input") { if (args[3]) calls.push(arg.key.slice(5)); return args[3] ? { handle: "h:" + arg.key, size: arg.size, head: Buffer.from("%PDF-1.7") } : null; }
      if (op === "process") return arg === "ocr" ? { items: [{ text: "巨幅海报", x: 0, y: 0, w: 1, h: 1 }], engine: "m" } : { pages: ["违约条款 " + second.handle], blank: [], partial: false };
      if (op === "document" || op === "picture" || op === "sample" || op === "tracks") return null;
      throw Error(op);
    });
    t.after(async () => { rpc.close(); await w.terminate(); });
    const idle = label => until(async () => !(await rpc.call("status")).busy, label);
    const save = async change => { base = await rpc.call("knowledgeSave", [{ ...base, ...change }]); };
    const facts = async (n = 0) => { const { limit, over } = (await rpc.call("knowledge")).bases[n]; return { limit, over }; };
    await rpc.call("start", [policy({ roots: ["docs/"], exclude: [], kinds: ["pdf", "image", "video"], cap: 512, threads: 2, ocr: true }), false]);
    let base = { name: "资料", folders: ["docs/"], exclude: [], access: "always", origin: "fetch" };
    await save({}); await idle("第一次分析");
    assert.deepEqual(calls, ["a小.pdf"], "默认 64 MB");
    assert.deepEqual(await facts(), { limit: 64, over: 3 }, "影片不算在内");
    const estimate = await rpc.call("knowledgeEstimate", [{ folders: ["docs/"], exclude: [] }]), at = limit => estimate.steps.find(step => step.limit === limit);
    assert.deepEqual([estimate.ready, estimate.fetch, estimate.over, estimate.other], [1, 0, 3, 1]);
    assert.deepEqual([at(64), at(128), at(1024)], [{ limit: 64, fetch: 0, bytes: 0, over: 3 }, { limit: 128, fetch: 2, bytes: 200 * M, over: 1 }, { limit: 1024, fetch: 3, bytes: 400 * M, over: 0 }]);

    const before = seen.full;
    await save({ limit: 128 });
    await until(async () => calls.length === 3, "调高后自动下载"); await idle("补做结束");
    assert.deepEqual(calls.slice(1).sort(), ["b大.pdf", "c大图.png"]);
    assert.deepEqual(await facts(), { limit: 128, over: 1 });
    assert.equal(seen.full, before, "不重新核对全部目录");
    assert.equal((await rpc.call("search", [{ q: "巨幅海报" }])).hits[0].key, "docs/c大图.png");

    await save({ limit: 16 });
    assert.equal((await rpc.call("status")).busy, false, "调低不需要处理");
    assert.equal((await rpc.call("search", [{ q: "违约条款" }])).hits.length, 2, "已有结果保留");
    const { limit: _limit, ...older } = base;
    assert.equal((await rpc.call("knowledgeSave", [{ ...older, name: "资料库" }])).limit, 16, "旧界面不带上限，编辑时保留");

    // 不下载的知识库：再怎么调整都不下载，也不启动分析。
    await save({ origin: "local" }); await idle("改为不下载");
    await save({ limit: 1024 });
    assert.equal((await rpc.call("status")).busy, false);
    assert.deepEqual([calls.length, await facts()], [3, { limit: 1024, over: 0 }]);

    await save({ origin: "fetch", limit: 64 }); await idle("改回自动下载");
    await rpc.call("pause"); await save({ limit: 128 });
    assert.equal((await rpc.call("status")).busy, false, "暂停时只保存设置");
    assert.equal(calls.length, 3);

    // 同一个文件夹属于两个知识库时，按较大的上限下载。
    await rpc.call("knowledgeSave", [{ name: "大图册", folders: ["docs/"], exclude: [], access: "always", origin: "fetch", limit: 256 }]);
    await rpc.call("resume"); await until(async () => calls.includes("d更大.pdf"), "继续后补做"); await idle("继续结束");
    assert.deepEqual([await facts(0), await facts(1)], [{ limit: 128, over: 0 }, { limit: 256, over: 0 }]);
    for (const bad of [0, -1, 1.5, FETCH_MAX + 1, "64"]) await assert.rejects(save({ limit: bad }), /上限无效/);
  });

  test("下载中断后从断开处接着下；没有进展、版本变化和取消时停下", async () => {
    const bytes = randomBytes(20 * M), etag = "e1", stats = () => ({ requests: 0, bytes: 0, failures: 0 });
    // 每次最多给 limit 字节就断开。
    const server = (limit, tag = etag) => { const asked = []; return { asked, request: async headers => {
      const from = Number(/bytes=(\d+)-/.exec(headers.range)[1]); asked.push(from);
      let sent = 0;
      return new Response(new ReadableStream({ pull(c) {
        if (from + sent >= bytes.length) { c.close(); return; }
        if (sent >= limit) { c.error(Error("断开")); return; }
        const part = bytes.subarray(from + sent, from + sent + Math.min(M, limit - sent)); sent += part.length; c.enqueue(new Uint8Array(part));
      } }), { status: 206, headers: { etag: `"${tag}"` } });
    } }; };
    const live = new AbortController().signal;
    const cut = server(9 * M), count = stats();
    assert.ok(bytes.equals(await downloadOriginal({ size: bytes.length, etag }, live, count, cut.request)));
    assert.deepEqual([cut.asked, count], [[0, 9 * M, 18 * M], { requests: 3, bytes: 20 * M, failures: 2 }]);
    const stuck = server(M);
    await assert.rejects(downloadOriginal({ size: bytes.length, etag }, live, stats(), stuck.request), /^Error: 下载失败$/);
    assert.equal(stuck.asked.length, 1, "几乎没有进展时不立即重试");
    await assert.rejects(downloadOriginal({ size: bytes.length, etag }, live, stats(), server(9 * M, "e2").request), /版本已变化/);
    const stop = new AbortController(); stop.abort();
    await assert.rejects(downloadOriginal({ size: bytes.length, etag }, stop.signal, stats(), async (_h, signal) => { signal.throwIfAborted(); }), { name: "AbortError" });
  });
});

describe("借用本机已有内容", () => {
  // 本机已有的内容不再从服务器下载（docs/folder-sync-design.md §18）：同步、「始终保留」与下载到文件夹互相借用。
  // 存储与同步都在真实的工作线程里运行。
  const M = 1024 ** 2, dirs = [];
  after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const until = async (check, label, ms = 20_000) => { for (const end = Date.now() + ms; !await check(); await new Promise(done => setTimeout(done, 20))) if (Date.now() > end) assert.fail("等待超时：" + label); };

  /** 一台登录好的电脑：同一个云端，存储、同步与下载队列按 main.ts 的方式连起来。 */
  async function machine(t, options = {}) {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-reuse-"))); dirs.push(dir);
    const root = path.join(dir, "files"), out = path.join(dir, "out"), cloud = new MockCloud(), reads = [], key = randomBytes(32).toString("base64url");
    fs.mkdirSync(root); fs.mkdirSync(out);
    const json = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    const upstream = async (route, init = {}) => {
      const url = new URL(route, "http://x"), headers = new Headers(init.headers);
      if (url.pathname.endsWith("/cache/session")) return json({ namespace: "ns_reuse", key, bucket_id: 7 });
      if (url.pathname.endsWith("/auth/v1/me")) return json({ csrf_token: "c", bucket_id: 7 });
      if (url.pathname.endsWith("/upload-config")) return json({ read_concurrency: 8, cache_concurrency: 3 });
      if (url.pathname.endsWith("/cache/check")) return json({ valid: JSON.parse(init.body).etags });
      if (!url.pathname.endsWith("/user/v1/content")) return cloud.upstream(route, init);
      const item = cloud.objects.get(url.searchParams.get("path"));
      if (!item) return new Response(null, { status: 404 });
      const match = /bytes=(\d+)-(\d*)/.exec(headers.get("range") ?? ""), from = match ? Number(match[1]) : 0, to = match?.[2] ? Math.min(Number(match[2]), item.data.length - 1) : item.data.length - 1;
      reads.push({ path: url.searchParams.get("path"), from, to });
      return new Response(item.data.subarray(from, to + 1), { status: match ? 206 : 200, headers: { etag: `"${item.etag}"`, "content-type": "application/x-server", "content-length": String(to - from + 1), "content-range": `bytes ${from}-${to}/${item.data.length}` } });
    };
    const config = { autoSave: true, capGiB: 1, connections: 2, location: null, privateCopies: true };
    let vault = null, synced = null;
    const store = new LocalStore({ defaultRoot: path.join(dir, "store"), device: "dev_" + "x".repeat(22), vault: { load: async () => vault, save: async value => { vault = value; } }, upstream,
      config: () => config, save: value => Object.assign(config, value), changed() {}, original: async file => await synced?.copy(file) ?? null });
    await store.start(false); await store.verifiedAccount(7, () => true, true);
    const wrap = options.localCopy ?? (copy => copy);
    const sync = new SyncClient({ dir: path.join(dir, "state"), protectedPaths: [], home: path.join(dir, "home"), limits: { upload: 0, download: 0 }, upstream, changed: () => undefined, trash: async file => fs.rmSync(file),
      localCopy: async etag => wrap(await store.localCopy(etag)) });
    synced = new SyncedFiles({ bucket: 7, client: () => sync, folders: () => sync.views, upstream });
    const queue = new DownloadQueue({ db: path.join(dir, "transfers.sqlite"), upstream, settings: () => ({ connections: 2, limit: 0, filesAtOnce: 2 }),
      localCopy: async (etag, file) => await store.localCopy(etag) ?? await synced.copy({ key: file, etag }) });
    queue.start();
    t.after(async () => { queue.close(); await sync.close(); await store.close(); });
    const file = name => ({ path: name, etag: cloud.objects.get(name).etag, size: cloud.objects.get(name).data.length });
    return { root, out, cloud, reads, store, sync, synced, queue, file, upstream,
      add: () => sync.add({ local: root, remote: "work/", mode: "two-way" }),
      settled: label => until(() => sync.views[0]?.status === "synced", label),
      kept: async name => { await store.keep([file(name)]); await until(async () => { const state = (await store.states([file(name)]))[name]; return state.state === "pinned" && state.progress === undefined; }, "保留 " + name); },
      /** 从本机存储读出整份。 */
      stored: async name => { const url = new URL("https://tessera.localhost/api/user/v1/content?path=" + encodeURIComponent(name)); return store.handle(new Request(url), url, () => upstream(url.pathname + url.search)); } };
  }

  test("本机存储里已有的文件，同步时直接写出，不下载；没有的照常下载", async t => {
    const a = await machine(t), data = randomBytes(3 * M + 77), small = randomBytes(900), other = randomBytes(M + 5);
    a.cloud.put("work/片.mp4", data); a.cloud.put("work/小.txt", small); a.cloud.put("work/新.bin", other); a.cloud.put("work/空.txt", "");
    await a.kept("work/片.mp4"); await a.kept("work/小.txt");
    a.reads.length = 0;
    await a.add(); await a.settled("同步");
    assert.ok(data.equals(fs.readFileSync(path.join(a.root, "片.mp4")))); assert.ok(small.equals(fs.readFileSync(path.join(a.root, "小.txt"))));
    assert.ok(other.equals(fs.readFileSync(path.join(a.root, "新.bin")))); assert.equal(fs.statSync(path.join(a.root, "空.txt")).size, 0);
    assert.deepEqual([...new Set(a.reads.map(item => item.path))].sort(), ["work/新.bin", "work/空.txt"]);
    // 云端换了版本：旧副本不能用。
    const next = randomBytes(2 * M); a.cloud.overwrite("work/片.mp4", next); a.reads.length = 0; a.sync.wake(true);
    await until(() => fs.readFileSync(path.join(a.root, "片.mp4")).equals(next), "新版本"); assert.ok(a.reads.some(item => item.path === "work/片.mp4"));
  });

  test("副本读到一半失效时接着下载剩下的；内容不对时整份重新下载；云端没有指纹时不用副本", async t => {
    const data = randomBytes(3 * M + 9);
    const cases = {
      half: [copy => copy && { ...copy, read: index => index < 2 ? copy.read(index) : Promise.resolve(null) }, reads => reads.length === 1 && reads[0].from === 2 * M],
      wrong: [copy => copy && { ...copy, read: async index => { const bytes = await copy.read(index); bytes[0] ^= 1; return bytes; } }, reads => reads.length === 1 && reads[0].from === 0],
      size: [copy => copy && { ...copy, size: copy.size - 1 }, reads => reads.length === 1 && reads[0].from === 0],
      error: [() => { throw new Error("存储已关闭"); }, reads => reads.length === 1 && reads[0].from === 0],
      bare: [copy => copy, reads => reads.length === 1 && reads[0].from === 0],
    };
    await Promise.all(Object.entries(cases).map(async ([name, [localCopy, expected]]) => {
      const a = await machine(t, { localCopy });
      a.cloud.hideFingerprints = name === "bare"; a.cloud.put("work/a.bin", data); await a.kept("work/a.bin"); a.reads.length = 0;
      await a.add(); await a.settled(name);
      assert.ok(data.equals(fs.readFileSync(path.join(a.root, "a.bin"))), name); assert.ok(expected(a.reads), name + JSON.stringify(a.reads));
    }));
  });

  test("已同步的文件点「始终保留」和下载到别处，都用同步文件夹里的原件", async t => {
    const a = await machine(t), data = randomBytes(9 * M + 31), text = randomBytes(700);
    fs.writeFileSync(path.join(a.root, "课.mp4"), data); fs.writeFileSync(path.join(a.root, "记.txt"), text);
    await a.add(); await a.settled("上传");
    const [job] = a.queue.add([{ ...a.file("work/课.mp4") }], a.out);
    await until(() => a.queue.list().find(item => item.id === job)?.status === "done", "下载到文件夹");
    assert.ok(data.equals(fs.readFileSync(path.join(a.out, "课.mp4"))));
    await a.kept("work/课.mp4"); await a.kept("work/记.txt");
    assert.deepEqual(a.reads, []);
    // 是独立的一份：不再同步、删掉原件之后仍能打开，类型按文件名给出。
    await a.sync.remove(a.sync.views[0].id); fs.rmSync(path.join(a.root, "课.mp4"));
    const hit = await a.stored("work/课.mp4");
    assert.equal(hit.headers.get("x-tessera-local"), "hit"); assert.equal(hit.headers.get("content-type"), "video/mp4"); assert.ok(data.equals(Buffer.from(await hit.arrayBuffer())));
  });

  test("本机改过、还没同步的文件不当作原件；复制到一半变化时，剩下的从服务器取", async t => {
    const a = await machine(t), data = randomBytes(12 * M), file = path.join(a.root, "a.bin");
    fs.writeFileSync(file, data); await a.add(); await a.settled("上传");
    await a.sync.pause(a.sync.views[0].id, true);
    const real = a.synced.copy.bind(a.synced); let served = 0;
    a.synced.copy = async wanted => { const copy = await real(wanted); return copy && { ...copy, read: async index => { if (index === 3) fs.writeFileSync(file, randomBytes(data.length)); const bytes = await copy.read(index); if (bytes) served++; return bytes; } }; };
    await a.kept("work/a.bin");
    assert.equal(served, 3); assert.equal(Math.min(...a.reads.map(item => item.from)), 3 * M);
    assert.equal(a.reads.reduce((sum, item) => sum + item.to - item.from + 1, 0), data.length - 3 * M);
    const hit = await a.stored("work/a.bin"); assert.ok(data.equals(Buffer.from(await hit.arrayBuffer())), "保存的仍是云端这一版");
    assert.equal(await real({ key: "work/a.bin", etag: a.file("work/a.bin").etag }), null);
  });
});
