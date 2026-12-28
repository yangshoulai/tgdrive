// 智能索引直接读取同步文件夹里的原件（docs/smart-index-design.md §35）。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { Channel } from "../dist/engine/channel.js";
import { Catalog, policy } from "../dist/indexing/catalog.js";
import { FETCH_DEFAULT, FETCH_LIMITS, FETCH_MAX, Originals, READ_LIMIT, downloadOriginal, downloadTimeout, syncedCopy } from "../dist/indexing/originals.js";
import { SyncHost } from "../dist/sync/host.js";
import { MockCloud } from "./support/sync-cloud.mjs";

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
