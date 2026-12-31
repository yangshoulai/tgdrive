// 本机文件引擎的行为测试（docs/desktop-client-design.md §7.3.9）。不需要 Electron：npm test（先编译到 dist/）。
// 模拟服务器支持 Range、ETag、If-None-Match（304）、If-Range，可以模拟断网、改文件与统计回源字节数。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FileEngine } from "../dist/engine/engine.js";
import { BLOCK_SIZE, sealBlock } from "../dist/engine/crypto.js";
import { KeyRing } from "../dist/engine/keys.js";
import { StoreIndex } from "../dist/engine/index-db.js";

const MiB = 1024 * 1024;

/** 模拟服务器：files 是 路径 → Buffer；key 是层级密钥；online=false 时拒绝连接。 */
async function mockServer() {
  const state = { files: new Map(), key: randomBytes(32), namespace: "ns_" + randomBytes(6).toString("hex"), online: true, sessionStatus: 200, contentRequests: 0, bytesServed: 0, conditional: 0,
    cacheConcurrency: 3, active: 0, maxActive: 0, backgroundRequests: 0, delayMs: 0,
    types: new Map(), thumbs: new Map(), thumbRequests: 0, listRequests: 0, covers: new Map(),
    privateFiles: new Map(), privateKey: randomBytes(32), access: "grant-1", privateSessions: 0 };
  const etagOf = data => createHash("md5").update(data).digest("hex");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/user/v1/cache/session" && req.method === "POST") {
      if (state.sessionStatus !== 200) { res.writeHead(state.sessionStatus).end(); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ namespace: state.namespace, key: state.key.toString("base64url"), bucket_id: 1 }));
      return;
    }
    if (url.pathname === "/api/user/v1/upload-config") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ read_concurrency: 8, cache_concurrency: state.cacheConcurrency }));
      return;
    }
    if (url.pathname === "/api/user/v1/list" || (url.pathname === "/api/user/v1/private/list" && req.headers["x-private-access"] === state.access)) {
      state.listRequests++;
      // 按 / 分隔的一层目录，与服务器相同的字段。
      const prefix = url.searchParams.get("prefix") ?? "";
      const objects = [], folders = new Set();
      const source = url.pathname === "/api/user/v1/list" ? state.files : state.privateFiles;
      for (const [key, data] of [...source].sort(([a], [b]) => a.localeCompare(b))) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.includes("/")) folders.add(prefix + rest.slice(0, rest.indexOf("/") + 1));
        else objects.push({ key, size: data.length, etag: etagOf(data), ...(state.covers.get(key) ?? {}) });
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ objects, common_prefixes: [...folders], next_cursor: null }));
      return;
    }
    if (url.pathname === "/api/user/v1/cache/check" && req.method === "POST") {
      let text = "";
      req.on("data", chunk => { text += chunk; });
      req.on("end", () => {
        const current = new Set([...state.files.values()].map(etagOf));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ valid: JSON.parse(text).etags.filter(etag => current.has(etag)) }));
      });
      return;
    }
    if (url.pathname === "/api/auth/v1/me") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ bucket_id: 1 }));
      return;
    }
    if (url.pathname === "/api/user/v1/thumbnail") {
      state.thumbRequests++;
      const data = state.thumbs.get(`${url.searchParams.get("etag")}:${url.searchParams.get("variant")}`) ?? state.thumbs.get(url.searchParams.get("etag"));
      if (!data) { res.writeHead(404).end(); return; }
      // 与服务端一致：版本与实际图片一致（这里约定以 .1 结尾）才允许长期缓存。
      res.writeHead(200, { "content-type": "image/webp", "content-length": data.length, "cache-control": state.thumbNoStore ? "no-store" : url.searchParams.get("v")?.endsWith(".1") ? "private, max-age=31536000, immutable" : "private, no-cache" });
      res.end(data);
      return;
    }
    if (url.pathname.startsWith("/api/user/v1/private/")) {
      if (req.headers["x-private-access"] !== state.access) { res.writeHead(403).end(); return; }
      if (url.pathname === "/api/user/v1/private/cache/session") {
        state.privateSessions++;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ namespace: state.namespace, key: state.privateKey.toString("base64url") }));
        return;
      }
      if (url.pathname === "/api/user/v1/private/cache/keys") {
        let text = "";
        req.on("data", chunk => { text += chunk; });
        req.on("end", () => {
          const current = new Set([...state.privateFiles.values()].map(etagOf));
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ keys: Object.fromEntries(JSON.parse(text).etags.map(etag => [etag, current.has(etag) ? { id: "x", key: "y" } : null])) }));
        });
        return;
      }
    }
    if (url.pathname === "/api/user/v1/content" || url.pathname === "/api/user/v1/private/content") {
      const files = url.pathname === "/api/user/v1/content" ? state.files : state.privateFiles;
      state.contentRequests++;
      if (req.headers["x-tessera-background"] === "cache") state.backgroundRequests++;
      state.active++; state.maxActive = Math.max(state.maxActive, state.active);
      res.on("close", () => { state.active--; });
      const data = files.get(url.searchParams.get("path"));
      if (!data) { res.writeHead(404).end(); return; }
      const etag = `"${createHash("md5").update(data).digest("hex")}"`;
      if (req.headers["if-none-match"] === etag) { state.conditional++; res.writeHead(304, { etag }).end(); return; }
      let start = 0, end = data.length - 1, partial = false;
      const range = req.headers.range;
      if (range && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match[1]) { start = Number(match[1]); if (match[2]) end = Math.min(Number(match[2]), data.length - 1); }
        else { start = Math.max(0, data.length - Number(match[2])); }
        partial = true;
      }
      const body = data.subarray(start, end + 1);
      state.bytesServed += body.length;
      res.writeHead(partial ? 206 : 200, { etag, "content-type": state.types.get(url.searchParams.get("path")) ?? "application/octet-stream", "content-length": body.length, "accept-ranges": "bytes",
        "content-disposition": "inline; filename*=UTF-8''f", ...(partial ? { "content-range": `bytes ${start}-${end}/${data.length}` } : {}) });
      if (state.delayMs) setTimeout(() => res.end(body), state.delayMs); else res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = async (p, init = {}) => {
    if (!state.online) throw new TypeError("fetch failed");
    return fetch(base + p, { method: init.method ?? "GET", headers: init.headers, body: init.body, signal: init.signal });
  };
  return { state, upstream, etagOf, close: () => new Promise(resolve => server.close(resolve)) };
}

function memoryVault() {
  let value = null;
  return { load: async () => value, save: async text => { value = text; }, peek: () => value };
}

async function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-engine-"));
  const server = await mockServer();
  const vault = memoryVault();
  let clock = 1_000_000;
  const settings = { autoSave: true, capBytes: 1024 * MiB, ...overrides.settings };
  const open = () => FileEngine.open({ root, device: "dev_" + "x".repeat(22), vault, upstream: server.upstream, settings: () => settings, now: () => clock, freshMs: 60_000 });
  const engine = await open();
  /** 模拟网关：页面请求 → 引擎；未处理或未命中时原样回源。 */
  const read = async (engineInstance, filePath, range, extra = {}) => {
    const url = new URL(`https://tessera.localhost${extra.private ? "/api/user/v1/private/content" : "/api/user/v1/content"}?path=${encodeURIComponent(filePath)}`);
    const headers = { ...(range ? { range } : {}), ...(extra.private ? { "x-private-access": extra.access ?? server.state.access } : {}) };
    const request = new Request(url, { headers });
    const forward = () => server.upstream(url.pathname + url.search, { headers });
    const response = await engineInstance.handle(request, url, forward) ?? await forward();
    const body = Buffer.from(await response.arrayBuffer());
    // 等后台写入完成（边读边存的最后一块在 flush 里写入）。
    await new Promise(resolve => setTimeout(resolve, 20));
    return { status: response.status, local: response.headers.get("x-tessera-local"), body, headers: response.headers };
  };
  /** 经引擎请求任意地址（封面、目录）：未处理时原样回源。 */
  const get = async (target) => {
    const url = new URL("https://tessera.localhost" + target);
    const forward = () => server.upstream(url.pathname + url.search);
    const response = await engine.handle(new Request(url), url, forward) ?? await forward();
    return { status: response.status, local: response.headers.get("x-tessera-local"), body: Buffer.from(await response.arrayBuffer()), headers: response.headers };
  };
  return { root, server, vault, engine, open, get, read: (p, r, extra) => read(engine, p, r, extra), readWith: read, settings,
    tick: ms => { clock += ms; }, cleanup: async () => { await engine.close(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

const file = size => randomBytes(size);

const storageQuery = { page: 1, size: 50, filter: "all", type: "", query: "", includePrivate: false, sort: null };

test("独立线程与直接引擎互读同一目录：范围读取、离线重启、上传、本机复制与账号撤销", async () => {
  const { LocalStore } = await import("../dist/store.js");
  const t = await setup();
  const config = { autoSave: true, capGiB: 1, connections: 4, location: null, privateCopies: true };
  const store = new LocalStore({ defaultRoot: t.root, device: "dev_" + "x".repeat(22), vault: t.vault,
    upstream: t.server.upstream, config: () => config, save: value => Object.assign(config, value), changed() {} });
  let reopened;
  try {
    const data = file(2 * MiB + 123), other = file(MiB + 321);
    t.server.state.files.set("old.bin", data);
    await t.read("old.bin");
    await t.engine.close();
    t.server.state.online = false;
    await store.start(false);
    const range = await t.readWith(store, "old.bin", "bytes=1048500-1048650");
    assert.equal(range.status, 206);
    assert.ok(range.body.equals(data.subarray(1048500, 1048651)));
    t.server.state.online = true;
    const identity = await store.verifiedAccount(1, () => true, true);
    assert.ok(identity.current());
    assert.equal(identity.namespace, t.server.state.namespace);
    const copy = await store.localCopy(t.server.etagOf(data));
    assert.ok((await copy.read(1)).equals(data.subarray(MiB, 2 * MiB)));
    copy.release();
    const input = path.join(t.root, "upload.bin");
    fs.writeFileSync(input, other);
    t.server.state.files.set("new.bin", other);
    assert.equal(await store.importFile("new.bin", t.server.etagOf(other), other.length, "application/octet-stream", input), true);
    assert.equal((await store.page(storageQuery)).total, 2);
    assert.equal((await store.diskUsage()).auto, data.length + other.length);
    await store.close();
    assert.equal(identity.current(), false);
    reopened = await t.open();
    t.server.state.online = false;
    const hit = await t.readWith(reopened, "new.bin");
    assert.equal(hit.local, "hit");
    assert.ok(hit.body.equals(other));
  } finally { await reopened?.close(); await store.close(); await t.cleanup(); }
});

test("性能统计的联网原因由存储线程传回：没有副本、副本是旧版本、只有一部分", async () => {
  const { LocalStore } = await import("../dist/store.js");
  const { performanceSnapshot, recordRead, resetPerformance } = await import("../dist/performance.js");
  const t = await setup(), route = "/api/user/v1/content";
  const config = { autoSave: true, capGiB: 1, connections: 4, location: null, privateCopies: false };
  const store = new LocalStore({ defaultRoot: t.root, device: "dev_" + "y".repeat(22), vault: t.vault, upstream: t.server.upstream, config: () => config, save: value => Object.assign(config, value), changed() {} });
  resetPerformance();
  try {
    await t.engine.close(); await store.start(false); await store.verifiedAccount(1, () => true, true);
    const read = async (path, { cover = false, range } = {}) => {
      const url = new URL("https://tessera.localhost" + route + "?" + new URLSearchParams({ path, ...(cover ? { cover_read: "1", v: t.server.etagOf(t.server.state.files.get(path)) } : {}) }));
      const request = new Request(url, { headers: range ? { range } : {} });
      const response = await store.handle(request, url, () => t.server.upstream(route + url.search, { headers: range ? { range } : {} }));
      await response.arrayBuffer(); recordRead(route, response, 1, request);
    };
    t.server.state.files.set("a.bin", file(MiB + 9)); await read("a.bin"); await read("a.bin");
    t.server.state.files.set("b.bin", file(3 * MiB)); await read("b.bin", { range: "bytes=0-1048575" }); await read("b.bin", { cover: true });
    assert.deepEqual(performanceSnapshot().sources.content, { synced: 0, copy: 1, partial: 0, remote: 3, offline: 0, failed: 0 });
    const { misses } = performanceSnapshot();
    assert.deepEqual({ absent: misses.absent, incomplete: misses.incomplete, direct: misses.direct }, { absent: 2, incomplete: 1, direct: 0 });
    // 同一路径换成新版本：预览写明了新版本，旧副本不能用。
    t.server.state.files.set("a.bin", file(MiB + 10));
    const at = new URL("https://tessera.localhost" + route + "?" + new URLSearchParams({ path: "a.bin", preview: "1", bucket_id: "1", v: t.server.etagOf(t.server.state.files.get("a.bin")), size: String(MiB + 10) }));
    const request = new Request(at), response = await store.handle(request, at, () => t.server.upstream(route + at.search));
    await response.arrayBuffer(); recordRead(route, response, 1, request);
    assert.equal(performanceSnapshot().misses.outdated, 1);
  } finally { resetPerformance(); await store.close(); await t.cleanup(); }
});

test("存储线程：私密清单锁定时失效、分页全局筛选、取消后不再保留", async () => {
  const { LocalStore } = await import("../dist/store.js");
  const t = await setup();
  const store = new LocalStore({ defaultRoot: t.root, device: "dev_" + "x".repeat(22), vault: t.vault,
    upstream: t.server.upstream, config: () => ({ autoSave: true, capGiB: 1, connections: 4, privateCopies: true }), changed() {} });
  try {
    await t.engine.close();
    await store.start(true);
    const secret = ".tgdrive/private/hidden.bin";
    t.server.state.privateFiles.set(secret, file(4096));
    await t.readWith(store, secret, null, { private: true });
    assert.equal((await store.page(storageQuery)).total, 0);
    const query = { ...storageQuery, includePrivate: true };
    assert.equal((await store.page(query)).items[0].path, secret);
    const url = new URL("https://tessera.localhost/api/user/v1/private/content?path=" + encodeURIComponent(secret));
    const pending = await store.handle(new Request(url, { headers: { "x-private-access": t.server.state.access } }), url,
      () => assert.fail("私密副本应命中"));
    await store.lockPrivate();
    await assert.rejects(pending.arrayBuffer(), /私密授权|登录状态/);
    assert.equal((await store.page(query)).total, 0);
    assert.equal((await store.usage()).privateBytes, null);
    const files = Array.from({ length: 113 }, (_, i) => {
      const path = "测试/" + (i + 1) + ".jpg", data = file(i + 1);
      t.server.state.files.set(path, data);
      return { path, etag: t.server.etagOf(data), size: data.length };
    });
    await store.keep(files);
    const second = await store.page({ ...query, type: "image", page: 2, sort: { key: "name", desc: false } });
    assert.equal(second.items.length, 50);
    assert.equal(second.items[0].path, "测试/51.jpg");
    assert.equal(second.total, 113);
    assert.equal((await store.page({ ...query, query: "113.jpg" })).total, 1);
    assert.throws(() => store.page({ ...query, size: 0 }), /参数/);
    await store.release(files.map(f => f.path));
    assert.equal((await store.page(query)).counts.available, 113);
    await store.logout();
    assert.equal(t.vault.peek(), null);
  } finally { await store.close(); await t.cleanup(); }
});

test("文件规则按父目录共享分页，重复同步不重写密文，未完成分页不撤销旧副本", async () => {
  const t = await setup();
  try {
    const entries = ["a.txt", "b.txt"].map(path => {
      const data = file(128);
      t.server.state.files.set(path, data);
      return { path, size: data.length, etag: t.server.etagOf(data) };
    });
    await t.engine.keep(entries);
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && t.server.state.listRequests > 0);
    const { index, keys } = t.engine.space;
    const before = index.pathsOf(keys.entryId(entries[0].etag))[0], lists = t.server.state.listRequests;
    await Promise.all([t.engine.syncRules(), t.engine.syncRules()]);
    assert.equal(t.server.state.listRequests - lists, 1);
    assert.deepEqual(index.pathsOf(keys.entryId(entries[0].etag))[0], before);
    t.server.state.online = false;
    await t.engine.syncRules();
    assert.equal((await t.engine.usage()).pinnedEntries, 2);
  } finally { await t.cleanup(); }
});

test("迁移保存设置失败时保留原位置，取消跨线程回源不写入残块", async () => {
  const { LocalStore } = await import("../dist/store.js");
  const t = await setup();
  const store = new LocalStore({ defaultRoot: path.join(t.root, "local"), device: "dev_" + "x".repeat(22),
    vault: t.vault, upstream: t.server.upstream, config: () => ({ autoSave: true, capGiB: 1, connections: 4 }),
    save: () => { throw new Error("设置写入失败"); }, changed() {} });
  try {
    await t.engine.close();
    await store.start(true);
    const data = file(MiB + 7);
    t.server.state.files.set("a.bin", data);
    await t.readWith(store, "a.bin");
    await assert.rejects(store.move(path.join(t.root, "new")), /设置写入失败/);
    t.server.state.online = false;
    const hit = await t.readWith(store, "a.bin");
    assert.equal(hit.local, "hit");
    assert.ok(hit.body.equals(data));
    const url = new URL("https://tessera.localhost/api/user/v1/content?path=b.bin");
    let cancelled = false;
    const partial = await store.handle(new Request(url), url, async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(32768)); },
      cancel() { cancelled = true; },
    }), { headers: { etag: '"partial"', "content-length": String(4 * MiB) } }));
    const reader = partial.body.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(cancelled, true);
    const row = (await store.entries()).find(item => item.path === "b.bin");
    assert.equal(row.bytes, 0);
  } finally { await store.close(); await t.cleanup(); }
});

test("分批保留撤销期间不复活规则，事务中断不会留下新索引记录", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("abc/item", file(12));
    const original = t.engine.options.upstream;
    let resume, notify;
    const gate = new Promise(resolve => { resume = resolve; });
    const listed = new Promise(resolve => { notify = resolve; });
    t.engine.options.upstream = async (path, init) => {
      const response = await original(path, init);
      if (path.includes("/list?")) { notify(); await gate; }
      return response;
    };
    const keeping = t.engine.keepFolder("abc/");
    await listed;
    await t.engine.release(["abc/"]);
    resume();
    await keeping;
    assert.equal((await t.engine.usage()).pinnedEntries, 0);
    assert.equal((await t.engine.usage()).rules.length, 0);
    const { index } = t.engine.space;
    assert.throws(() => index.batch(() => {
      index.createEntry("tmp", 3, 1, Buffer.alloc(10));
      throw new Error("失败");
    }), /失败/);
    assert.equal(index.entry("tmp"), null);
  } finally { await t.cleanup(); }
});

test("索引批次跨越页边界，自动项、待补项和保留项互不混淆，摘要不可污染统计", () => {
  const index = new StoreIndex(":memory:");
  try {
    const pinned = [], auto = [];
    index.batch(() => {
      for (let i = 0; i < 617; i++) {
        const id = String(617 - i);
        index.createEntry(id, 8, 1, Buffer.alloc(1), 1);
        if (i % 2 === 0) { index.setState(id, "pinned", "rule"); pinned.push(id); }
        else auto.push(id);
      }
    });
    const scan = read => {
      const ids = [];
      for (let pos = 0;;) {
        const rows = read(pos);
        if (!rows.length) return ids;
        assert.ok(rows.at(-1).pos > pos);
        pos = rows.at(-1).pos;
        ids.push(...rows.map(row => row.id));
      }
    };
    assert.deepEqual(scan(pos => index.incomplete(pos)), pinned);
    assert.deepEqual(scan(pos => index.autoIds(pos)), auto);
    assert.deepEqual(scan(pos => index.cleanupBatch("auto", pos, 1)), auto);
    assert.deepEqual(scan(pos => index.ruleIds("rule", pos)), pinned);
    index.stats().pendingBytes = -1;
    assert.equal(index.stats().pendingBytes, pinned.length * 8);
    index.markBlock(pinned[0], 0, 8);
    assert.equal(index.stats().pendingBytes, pinned.length * 8 - 8);
    assert.deepEqual(scan(pos => index.incomplete(pos)), pinned.slice(1));
  } finally { index.close(); }
});

test("同页保留提交后才调度下载，回滚时不入队且原有数据保留", async () => {
  const t = await setup();
  try {
    const original = file(512);
    t.server.state.files.set("existing.bin", original);
    await t.read("existing.bin");
    const index = t.engine.space.index;
    const write = index.setState.bind(index);
    let calls = 0;
    index.setState = (...args) => {
      if (++calls === 2) throw new Error("模拟写盘失败");
      return write(...args);
    };
    await assert.rejects(t.engine.keep(["a", "b"].map(path => ({ path, size: 100, etag: path }))), /模拟写盘失败/);
    const usage = await t.engine.usage();
    assert.equal(usage.rules.length, 0);
    assert.equal(usage.queued + usage.downloading + usage.pinnedEntries, 0);
    assert.ok((await t.read("existing.bin")).body.equals(original));
  } finally { await t.cleanup(); }
});

test("第一次读取回源并保存，第二次从本机返回", async () => {
  const t = await setup();
  try {
    const data = file(3 * MiB + 123);
    t.server.state.files.set("a.bin", data);
    const first = await t.read("a.bin");
    assert.equal(first.status, 200);
    assert.equal(first.local, "stored");
    assert.ok(first.body.equals(data));
    const served = t.server.state.bytesServed;
    const second = await t.read("a.bin");
    assert.equal(second.local, "hit");
    assert.ok(second.body.equals(data));
    assert.equal(t.server.state.bytesServed, served, "命中时不应回源读取内容");
  } finally { await t.cleanup(); }
});

test("生成封面的读取（后台 1、手动 2）都不保存到本机", async () => {
  const t = await setup();
  try {
    const data = file(3 * MiB + 123);
    t.server.state.files.set("clip.mp4", data);
    for (const mode of ["1", "2"]) {
      const url = new URL(`https://tessera.localhost/api/user/v1/content?path=clip.mp4&cover_read=${mode}`);
      const forward = () => t.server.upstream(url.pathname + url.search, {});
      const response = await t.engine.handle(new Request(url), url, forward) ?? await forward();
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(data));
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.notEqual(response.headers.get("x-tessera-local"), "stored", `cover_read=${mode} 不应边读边存`);
    }
    const after = await t.read("clip.mp4");
    assert.equal(after.local, "stored", "截帧之后第一次正常读取仍需回源，说明之前没有保存");
  } finally { await t.cleanup(); }
});

test("跨块 Range 与后缀 Range 从本机返回正确的字节", async () => {
  const t = await setup();
  try {
    const data = file(5 * MiB);
    t.server.state.files.set("b.bin", data);
    await t.read("b.bin");
    const cases = [[BLOCK_SIZE - 10, 2 * BLOCK_SIZE + 10], [0, 0], [5 * MiB - 1, 5 * MiB - 1]];
    for (const [a, b] of cases) {
      const r = await t.read("b.bin", `bytes=${a}-${b}`);
      assert.equal(r.status, 206);
      assert.equal(r.headers.get("content-range"), `bytes ${a}-${b}/${data.length}`);
      assert.ok(r.body.equals(data.subarray(a, b + 1)), `区间 ${a}-${b}`);
    }
    const tail = await t.read("b.bin", "bytes=-100");
    assert.ok(tail.body.equals(data.subarray(data.length - 100)));
    const open = await t.read("b.bin", `bytes=${3 * MiB}-`);
    assert.ok(open.body.equals(data.subarray(3 * MiB)));
  } finally { await t.cleanup(); }
});

test("拖动：只回源缺的块，之后整段命中", async () => {
  const t = await setup();
  try {
    const data = file(20 * MiB);
    t.server.state.files.set("v.mp4", data);
    // 播放开头：回源前 2 MiB 并保存。
    await t.read("v.mp4", `bytes=0-${2 * MiB - 1}`);
    const before = t.server.state.bytesServed;
    // 拖到第 10 MiB：已有映射，按块补齐。
    const seek = await t.read("v.mp4", `bytes=${10 * MiB}-${10 * MiB + 4095}`);
    assert.equal(seek.status, 206);
    assert.equal(seek.local, "partial");
    assert.ok(seek.body.equals(data.subarray(10 * MiB, 10 * MiB + 4096)));
    const fetched = t.server.state.bytesServed - before;
    assert.ok(fetched <= 4 * MiB, `补块只应回源少量数据，实际 ${fetched}`);
    const again = await t.read("v.mp4", `bytes=${10 * MiB}-${10 * MiB + 4095}`);
    assert.equal(again.local, "hit");
    assert.equal(t.server.state.bytesServed - before, fetched);
  } finally { await t.cleanup(); }
});

test("同一块的并发读取只回源一次", async () => {
  const t = await setup();
  try {
    const data = file(8 * MiB);
    t.server.state.files.set("c.bin", data);
    await t.read("c.bin", "bytes=0-0"); // 建立映射，只保存不完整的块之外的部分
    const before = t.server.state.bytesServed;
    const results = await Promise.all(Array.from({ length: 5 }, () => t.read("c.bin", `bytes=${5 * MiB}-${5 * MiB + 99}`)));
    for (const r of results) assert.ok(r.body.equals(data.subarray(5 * MiB, 5 * MiB + 100)));
    assert.ok(t.server.state.bytesServed - before <= 4 * MiB, "并发读取同一块应合并");
  } finally { await t.cleanup(); }
});

test("预览补齐副本后通知列表，重复块和不完整副本不触发完成通知", async () => {
  const engine = await FileEngine.open({ vault: { load: async () => null }, device: "fixture" });
  // 用内存位图模拟索引写入，最后补齐的是中间块，不能以块序号判断完成。
  const row = { id: "demo", blocks: 3, present: 0, bitmap: Buffer.alloc(1) };
  const index = Object.assign(Object.create(StoreIndex.prototype), {
    entry: () => ({ ...row, bitmap: Buffer.from(row.bitmap) }),
    db: { prepare: () => ({ run(bitmap) { row.bitmap = bitmap; row.present++; } }) },
  });
  const keys = { entryKey: () => Buffer.alloc(32) };
  engine.keys.get = () => ({ keys });
  engine.space = { kind: "n", keys, index };
  engine.fileHandle = async () => ({ write: async data => ({ bytesWritten: data.length }) });
  const write = n => engine.writeBlock(engine.space, row, "v1", n, Buffer.from([n]));
  let changes = 0;
  const stop = engine.on(() => changes++);
  await write(0);
  await write(2);
  await write(2);
  assert.equal(engine.changeTimer, null);
  await write(1);
  await until(() => changes === 1);
  await write(1);
  assert.equal(engine.changeTimer, null);
  stop();
});

test("带版本的完整普通副本直接预览，过期、换版、部分副本和私密授权分别处理", async () => {
  let requests = 0, forwarded = 0;
  const engine = await FileEngine.open({
    device: "fixture", vault: { load: async () => JSON.stringify({ namespace: "test_account", bucket: 7, key: randomBytes(32).toString("base64url") }) },
    settings: () => ({ autoSave: false }), now: () => 100_000,
    upstream: async () => { requests++; return new Response(null, { status: 304 }); },
  });
  const { namespace, keys } = engine.keys.get();
  const data = Buffer.from("abcdefgh"), etag = "v1", id = keys.entryId(etag);
  const sealed = sealBlock(keys.entryKey(etag), 0, data);
  const entry = { id, size: data.length, blocks: 1, present: 1, bitmap: Buffer.from([1]),
    info: keys.seal(JSON.stringify({ etag, type: "video/mp4", disposition: "inline" })) };
  const mapping = { entry: id, etag: keys.seal(etag), confirmed_at: 0 };
  const index = { path: () => mapping, entry: () => entry, touch() {}, confirmPath() {} };
  engine.space = { kind: "n", namespace, keys, index };
  engine.fileHandle = async () => ({ read: async buffer => ({ bytesRead: sealed.copy(buffer) }) });
  const read = (suffix, space = engine.space) => {
    const url = new URL("https://tessera.localhost/api/user/v1/content?path=a.mp4&" + suffix);
    if (space.kind === "p") url.searchParams.set("path", ".tgdrive/private/a.mp4");
    return engine.handleContent(space, new Request(url, { headers: { range: "bytes=2-5" } }), url,
      async () => { forwarded++; return new Response("online"); });
  };
  const query = "preview=1&v=v1&size=8&bucket_id=7";
  const local = await read(query);
  assert.equal(local.status, 206);
  assert.equal(local.headers.get("x-tessera-local"), "hit");
  assert.equal(await local.text(), "cdef");
  assert.equal(requests + forwarded, 0);
  assert.equal((await read(query.replace("=7", "=8"))).status, 403);
  mapping.confirmed_at = 100_000;
  assert.equal(await (await read(query.replace("v1", "v2"))).text(), "online");
  assert.equal(await (await read(query.replace("size=8", "size=9"))).text(), "online");
  assert.equal(forwarded, 2);
  mapping.confirmed_at = 0;
  await (await read("")).text();
  assert.equal(requests, 1);
  entry.present = 0;
  await (await read(query)).text();
  assert.equal(requests, 2);
  entry.present = 1;
  engine.privateSpace = { ...engine.space, kind: "p" };
  engine.privateAccess = "fixture";
  await (await read(query, engine.privateSpace)).text();
  assert.equal(requests, 3);
});

test("完整视频跨块读取复用密文缓冲，取消和认证失败时不再返回内容", async () => {
  const engine = await FileEngine.open({
    device: "fixture", vault: { load: async () => JSON.stringify({ namespace: "test_account", bucket: 7, key: randomBytes(32).toString("base64url") }) },
    settings: () => ({ autoSave: false }),
  });
  const { namespace, keys } = engine.keys.get();
  const etag = "video", id = keys.entryId(etag), key = keys.entryKey(etag);
  const chunks = [Buffer.alloc(MiB, 1), Buffer.alloc(MiB, 2), Buffer.from("end")];
  const sealed = chunks.map((data, i) => sealBlock(key, i, data));
  const entry = { id, size: 2 * MiB + 3, blocks: 3, present: 3, bitmap: Buffer.from([7]) };
  let damaged = -1;
  const index = { touch() {}, clearBlock(_id, i) { damaged = i; } };
  engine.space = { kind: "n", namespace, keys, index };
  const buffers = new Set();
  engine.fileHandle = async () => ({ read: async (buffer, _offset, _length, position) => {
    buffers.add(buffer.buffer);
    return { bytesRead: sealed[position / sealed[0].length].copy(buffer) };
  } });
  const read = signal => engine.serveLocal({ space: engine.space, entry, etag, offline: true,
    info: { type: "video/mp4", etag, disposition: "inline" } }, { start: MiB - 2 }, false, signal);
  const response = await read();
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat(chunks).subarray(MiB - 2));
  assert.equal(buffers.size, 1);
  const controller = new AbortController();
  const interrupted = await read(controller.signal);
  controller.abort();
  await assert.rejects(interrupted.arrayBuffer(), { name: "AbortError" });
  assert.equal(engine.busy.size, 0);
  sealed[1][0] ^= 1;
  await assert.rejects((await read()).arrayBuffer(), { name: "Error" });
  assert.equal(damaged, 1);
  assert.equal(engine.busy.size, 0);
});

test("版本核对：超过 60 秒用 304 确认；文件被修改后不返回旧内容", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("d.txt", file(MiB));
    await t.read("d.txt");
    t.tick(61_000);
    const same = await t.read("d.txt");
    assert.equal(same.local, "hit");
    assert.equal(t.server.state.conditional, 1, "应发出一次条件请求");
    t.tick(61_000);
    const changed = file(MiB + 5);
    t.server.state.files.set("d.txt", changed);
    const fresh = await t.read("d.txt");
    assert.ok(fresh.body.equals(changed), "修改后必须返回新内容");
    assert.equal(fresh.local, "stored");
    const again = await t.read("d.txt");
    assert.equal(again.local, "hit");
    assert.ok(again.body.equals(changed));
  } finally { await t.cleanup(); }
});

test("60 秒内不核对版本", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("e.txt", file(1000));
    await t.read("e.txt");
    const before = t.server.state.contentRequests;
    t.tick(30_000);
    await t.read("e.txt");
    assert.equal(t.server.state.contentRequests, before);
  } finally { await t.cleanup(); }
});

test("断网：完整的副本照常读取，缺块的区间交回网关", async () => {
  const t = await setup();
  try {
    const data = file(6 * MiB);
    t.server.state.files.set("f.bin", data);
    await t.read("f.bin", `bytes=0-${2 * MiB - 1}`);
    t.server.state.files.set("g.bin", file(MiB));
    await t.read("g.bin");
    t.tick(120_000);
    t.server.state.online = false;
    const whole = await t.read("g.bin");
    assert.equal(whole.local, "hit");
    const head = await t.read("f.bin", `bytes=0-${MiB - 1}`);
    assert.equal(head.local, "hit");
    assert.ok(head.body.equals(data.subarray(0, MiB)));
    await assert.rejects(() => t.read("f.bin", `bytes=${4 * MiB}-${4 * MiB + 10}`), "缺块且断网时应交回网关（这里网关也连不上）");
  } finally { await t.cleanup(); }
});

test("损坏的块被重新取回", async () => {
  const t = await setup();
  try {
    const data = file(2 * MiB);
    t.server.state.files.set("h.bin", data);
    await t.read("h.bin");
    const dataFile = fs.readdirSync(t.root, { recursive: true }).map(String).find(name => name.endsWith(".data"));
    const full = path.join(t.root, dataFile);
    const fd = fs.openSync(full, "r+");
    fs.writeSync(fd, Buffer.from("corrupt"), 0, 7, 100);
    fs.closeSync(fd);
    const before = t.server.state.bytesServed;
    const r = await t.read("h.bin");
    assert.ok(r.body.equals(data));
    assert.ok(t.server.state.bytesServed > before, "损坏的块应回源");
    const again = await t.read("h.bin");
    assert.equal(again.local, "hit");
  } finally { await t.cleanup(); }
});

test("磁盘上看不到文件名和 etag", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("机密合同-2026.pdf", file(1000));
    await t.read("机密合同-2026.pdf");
    const etag = createHash("md5").update(t.server.state.files.get("机密合同-2026.pdf")).digest("hex");
    for (const name of fs.readdirSync(t.root, { recursive: true }).map(String)) {
      assert.ok(!name.includes("机密") && !name.includes(etag), `文件名泄露：${name}`);
      const full = path.join(t.root, name);
      if (fs.statSync(full).isFile()) {
        const content = fs.readFileSync(full);
        assert.ok(!content.includes(Buffer.from("机密合同")) && !content.includes(Buffer.from(etag)), `内容泄露：${name}`);
      }
    }
  } finally { await t.cleanup(); }
});

test("空间上限：按最近使用淘汰本机可用的文件", async () => {
  const t = await setup({ settings: { capBytes: 8 * MiB } });
  try {
    for (const name of ["1", "2", "3"]) { t.server.state.files.set(name, file(3 * MiB)); await t.read(name); t.tick(1000); }
    await t.engine.scheduleEvict();
    const usage = await t.engine.usage();
    assert.ok(usage.bytes <= 8 * MiB, `占用 ${usage.bytes}`);
    const before = t.server.state.bytesServed;
    const newest = await t.read("3");
    assert.equal(newest.local, "hit", "最近使用的应保留");
    assert.equal(t.server.state.bytesServed, before);
    const oldest = await t.read("1");
    assert.notEqual(oldest.local, "hit", "最久没用的应被淘汰");
  } finally { await t.cleanup(); }
});

test("超过上限一半的文件不自动保存", async () => {
  const t = await setup({ settings: { capBytes: 4 * MiB } });
  try {
    t.server.state.files.set("big", file(3 * MiB));
    const first = await t.read("big");
    assert.equal(first.local, null);
    const second = await t.read("big");
    assert.equal(second.local, null);
  } finally { await t.cleanup(); }
});

test("退出登录后无法读取；同一账号再次登录后恢复", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("k.bin", file(MiB));
    await t.read("k.bin");
    await t.engine.logout();
    assert.equal(t.vault.peek(), null, "退出时应删除保存的密钥");
    t.server.state.sessionStatus = 401;
    const before = t.server.state.bytesServed;
    const loggedOut = await t.read("k.bin");
    assert.equal(loggedOut.local, null, "未登录时不应从本机返回");
    t.server.state.sessionStatus = 200;
    await t.engine.refreshKeys();
    const back = await t.read("k.bin");
    assert.equal(back.local, "hit", "再次登录后副本应恢复可用");
    assert.ok(t.server.state.bytesServed - before <= MiB);
  } finally { await t.cleanup(); }
});

test("退出登录后，延迟的密钥响应不会恢复旧账号的密钥", async () => {
  let saved = null;
  const ring = new KeyRing({ load: async () => saved, save: async value => { saved = value; } }, "device");
  const late = Promise.withResolvers();
  const old = ring.refresh(() => late.promise);
  await ring.forget();
  const tier = () => Response.json({ namespace: "old_namespace", key: randomBytes(32).toString("base64url") });
  const fresh = await ring.refresh(async () => Response.json({ namespace: "new_namespace", key: randomBytes(32).toString("base64url") }));
  late.resolve(tier());
  assert.equal(await old, null);
  assert.equal(ring.get(), fresh);
  assert.equal(JSON.parse(saved).namespace, "new_namespace");
});

test("重启后断网仍可读取（密钥保存在保管处）", async () => {
  const t = await setup();
  try {
    const data = file(MiB);
    t.server.state.files.set("r.bin", data);
    await t.read("r.bin");
    await t.engine.close();
    t.server.state.online = false;
    t.tick(3600_000);
    const reopened = await t.open();
    const r = await t.readWith(reopened, "r.bin");
    assert.equal(r.local, "hit");
    assert.ok(r.body.equals(data));
    await reopened.close();
  } finally { await t.cleanup(); }
});

test("密钥变化（改密码）后清除旧副本", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("p.bin", file(2 * MiB));
    await t.read("p.bin");
    assert.ok((await t.engine.usage()).bytes > 0);
    t.server.state.key = randomBytes(32);
    await t.engine.refreshKeys();
    assert.equal((await t.engine.usage()).bytes, 0, "旧副本应被清除");
    const r = await t.read("p.bin");
    assert.equal(r.local, "stored");
  } finally { await t.cleanup(); }
});

test("关闭自动保存后不保存", async () => {
  const t = await setup({ settings: { autoSave: false } });
  try {
    t.server.state.files.set("s.bin", file(1000));
    await t.read("s.bin");
    const r = await t.read("s.bin");
    assert.equal(r.local, null);
  } finally { await t.cleanup(); }
});

// ---------- M2b：始终保留、下载器、后台核对 ----------

const until = async (check, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("等待超时");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const item = (t, key) => ({ path: key, etag: t.server.etagOf(t.server.state.files.get(key)), size: t.server.state.files.get(key).length });
const stateOf = async (t, key, engine = t.engine) => (await engine.states([item(t, key)]))[key];

test("始终保留文件：后台补齐，之后读取不回源", async () => {
  const t = await setup();
  try {
    const data = file(9 * MiB + 7);
    t.server.state.files.set("docs/a.bin", data);
    assert.equal((await stateOf(t, "docs/a.bin")).state, "cloud");
    await t.engine.keep([item(t, "docs/a.bin")]);
    await until(async () => (await stateOf(t, "docs/a.bin")).progress === undefined);
    assert.deepEqual(await stateOf(t, "docs/a.bin"), { state: "pinned" });
    assert.ok(t.server.state.backgroundRequests > 0, "下载应标记为后台读取");
    const served = t.server.state.bytesServed;
    const read = await t.read("docs/a.bin");
    assert.equal(read.local, "hit");
    assert.ok(read.body.equals(data));
    assert.equal(read.headers.get("content-type"), "application/octet-stream");
    assert.equal(t.server.state.bytesServed, served);
    const usage = await t.engine.usage();
    assert.equal(usage.pinnedBytes, data.length);
    assert.deepEqual(usage.rules, [{ kind: "file", path: "docs/a.bin" }]);
  } finally { await t.cleanup(); }
});

test("下载连接数取设置与服务器后台名额中较小的一个", async () => {
  const t = await setup({ settings: { connections: 8 } });
  try {
    t.server.state.delayMs = 30;
    t.server.state.files.set("big.bin", file(64 * MiB));
    await t.engine.keep([item(t, "big.bin")]);
    await until(async () => (await stateOf(t, "big.bin")).progress === undefined, 20000);
    assert.ok(t.server.state.maxActive <= 3, `最多 3 路，实际 ${t.server.state.maxActive}`);
    assert.ok(t.server.state.maxActive >= 2, `应当并行下载，实际 ${t.server.state.maxActive}`);
  } finally { await t.cleanup(); }
});

test("多个小文件同时下载：共用连接，合计用满连接数但不超过", async () => {
  const t = await setup({ settings: { connections: 8 } });
  try {
    t.server.state.delayMs = 30;
    for (let i = 0; i < 8; i++) t.server.state.files.set(`songs/${i}.mp3`, file(3 * MiB + i));
    await t.engine.keep(Array.from({ length: 8 }, (_, i) => item(t, `songs/${i}.mp3`)));
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && (await t.engine.usage()).pinnedEntries === 8, 20000);
    assert.ok(t.server.state.maxActive <= 3, `最多 3 路，实际 ${t.server.state.maxActive}`);
    assert.equal(t.server.state.maxActive, 3, "每个小文件只有一段，应当几个文件同时下载用满连接");
  } finally { await t.cleanup(); }
});

test("文件夹始终保留：递归补齐；新增与修改的文件同步，旧版本降为本机可用", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("album/1.flac", file(2 * MiB));
    t.server.state.files.set("album/disc2/2.flac", file(MiB + 5));
    t.server.state.files.set("other.bin", file(MiB));
    await t.engine.keepFolder("album/");
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && (await t.engine.usage()).pinnedEntries === 2);
    assert.equal((await t.engine.states([{ path: "album/" }]))["album/"].state, "pinned");
    assert.equal((await stateOf(t, "album/disc2/2.flac")).state, "pinned");
    assert.equal((await stateOf(t, "other.bin")).state, "cloud");
    // 在别处新增与修改。
    const old = item(t, "album/1.flac");
    t.server.state.files.set("album/1.flac", file(3 * MiB));
    t.server.state.files.set("album/3.flac", file(MiB));
    await t.engine.syncRules();
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && (await t.engine.usage()).pinnedEntries === 3);
    assert.equal((await stateOf(t, "album/1.flac")).state, "pinned");
    assert.equal((await stateOf(t, "album/3.flac")).state, "pinned");
    assert.equal((await t.engine.states([old]))[old.path].state, "available", "旧版本降为本机可用");
    // 文件夹里的单个文件不能单独取消。
    await assert.rejects(t.engine.release(["album/3.flac"]), /文件夹/);
  } finally { await t.cleanup(); }
});

test("取消始终保留后副本保留为本机可用；移除本机副本后回到仅云端", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("a.bin", file(2 * MiB));
    await t.engine.keep([item(t, "a.bin")]);
    await until(async () => (await stateOf(t, "a.bin")).progress === undefined);
    await t.engine.release(["a.bin"]);
    assert.equal((await stateOf(t, "a.bin")).state, "available");
    assert.deepEqual((await t.engine.usage()).rules, []);
    await t.engine.removeLocal([item(t, "a.bin")]);
    assert.equal((await stateOf(t, "a.bin")).state, "cloud");
    assert.equal((await t.engine.usage()).bytes, 0);
  } finally { await t.cleanup(); }
});

test("移除文件夹的本机副本：一起取消其中单独设置的始终保留；上级文件夹保留时说明原因", async () => {
  const t = await setup();
  try {
    for (const key of ["pics/a.jpg", "pics/b.jpg", "pics/sub/c.jpg", "other.jpg"]) t.server.state.files.set(key, file(MiB));
    // 文件单独设为始终保留，子文件夹也设了规则。
    await t.engine.keep([item(t, "pics/a.jpg"), item(t, "pics/b.jpg"), item(t, "other.jpg")]);
    await t.engine.keepFolder("pics/sub/");
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && (await t.engine.usage()).pinnedEntries === 4);
    await t.engine.removeLocal([{ path: "pics/" }]);
    for (const key of ["pics/a.jpg", "pics/b.jpg", "pics/sub/c.jpg"]) assert.equal((await stateOf(t, key)).state, "cloud", key);
    assert.equal((await stateOf(t, "other.jpg")).state, "pinned", "文件夹外的保留不受影响");
    // 上级文件夹设为始终保留时，不能只移除其中一个子文件夹。
    await t.engine.keepFolder("pics/");
    await until(async () => (await t.engine.usage()).pendingBytes === 0);
    await assert.rejects(t.engine.removeLocal([{ path: "pics/sub/" }]), /上级文件夹「pics」设为始终保留/);
    assert.equal((await stateOf(t, "pics/sub/c.jpg")).state, "pinned");
  } finally { await t.cleanup(); }
});

test("始终保留超出最多占用时拒绝并说明还差多少", async () => {
  const t = await setup({ settings: { capBytes: 4 * MiB } });
  try {
    t.server.state.files.set("a.bin", file(3 * MiB));
    t.server.state.files.set("b.bin", file(3 * MiB));
    await t.engine.keep([item(t, "a.bin")]);
    await assert.rejects(t.engine.keep([item(t, "b.bin")]), /还差 2 MB/);
    assert.equal((await stateOf(t, "b.bin")).state, "cloud");
  } finally { await t.cleanup(); }
});

test("断网时排队的下载在恢复后继续，重启后也会继续", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("a.bin", file(3 * MiB));
    await t.engine.refreshKeys();
    t.server.state.online = false;
    await t.engine.keep([item(t, "a.bin")]);
    await until(async () => Boolean((await stateOf(t, "a.bin")).error));
    assert.equal((await stateOf(t, "a.bin")).progress, 0);
    await t.engine.close();
    t.server.state.online = true;
    const reopened = await t.open();
    try {
      await until(async () => (await stateOf(t, "a.bin", reopened)).progress === undefined);
      assert.deepEqual(await stateOf(t, "a.bin", reopened), { state: "pinned" });
    } finally { await reopened.close(); }
  } finally { await t.server.close(); fs.rmSync(t.root, { recursive: true, force: true }); }
});

test("后台核对：已在别处删除的版本被清除", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("a.bin", file(MiB));
    t.server.state.files.set("b.bin", file(MiB));
    await t.read("a.bin"); await t.read("b.bin");
    const gone = item(t, "a.bin");
    t.server.state.files.delete("a.bin");
    assert.equal(await t.engine.reconcile(), 1);
    assert.equal((await t.engine.states([gone]))["a.bin"].state, "cloud");
    assert.equal((await stateOf(t, "b.bin")).state, "available");
  } finally { await t.cleanup(); }
});

test("清理：只清本机可用时保留始终保留的文件；全部清除时规则一并删除", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("a.bin", file(MiB));
    t.server.state.files.set("b.bin", file(MiB));
    await t.read("a.bin");
    await t.engine.keep([item(t, "b.bin")]);
    await until(async () => (await stateOf(t, "b.bin")).progress === undefined);
    await t.engine.clear("auto");
    assert.equal((await stateOf(t, "a.bin")).state, "cloud");
    assert.equal((await stateOf(t, "b.bin")).state, "pinned");
    await t.engine.clear("all");
    assert.equal((await stateOf(t, "b.bin")).state, "cloud");
    assert.equal((await t.engine.usage()).bytes, 0);
  } finally { await t.cleanup(); }
});

test("更换存储位置：数据搬到新位置后照常命中，旧位置删除", async () => {
  const { LocalStore } = await import("../dist/store.js");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-store-"));
  const server = await mockServer();
  const vault = memoryVault();
  let config = { autoSave: true, capGiB: 20, connections: 4, location: null };
  const store = new LocalStore({ defaultRoot: path.join(base, "default"), device: "dev_" + "x".repeat(22), vault, upstream: server.upstream,
    config: () => config, save: next => { config = next; }, changed: () => undefined });
  try {
    await store.start(true);
    const data = file(2 * MiB);
    server.state.files.set("a.bin", data);
    const read = async () => {
      const url = new URL("https://tessera.localhost/api/user/v1/content?path=a.bin");
      const forward = () => server.upstream(url.pathname + url.search);
      const response = await store.handle(new Request(url), url, forward) ?? await forward();
      const body = Buffer.from(await response.arrayBuffer());
      await new Promise(resolve => setTimeout(resolve, 20));
      return { local: response.headers.get("x-tessera-local"), body };
    };
    assert.equal((await read()).local, "stored");
    const target = path.join(base, "elsewhere");
    fs.mkdirSync(target);
    const usage = await store.move(target);
    assert.equal(usage.location, path.join(target, "Tessera Storage"));
    assert.equal(config.location, path.join(target, "Tessera Storage"));
    assert.ok(!fs.existsSync(path.join(base, "default")), "旧位置应删除");
    const again = await read();
    assert.equal(again.local, "hit");
    assert.ok(again.body.equals(data));
    await assert.rejects(store.move(path.join(target, "Tessera Storage", "inner")), /里面/);
    await store.move(null);
    assert.equal(config.location, null);
    assert.equal((await read()).local, "hit");
  } finally { await store.close(); await server.close(); fs.rmSync(base, { recursive: true, force: true }); }
});

// ---------- M2c：封面、目录记录、预读、私密副本 ----------

test("封面跨页与重启：按响应修订号复用，仅读取本机时不等待回源，换版与换账号隔离", async () => {
  const saved = new Map(), key = randomBytes(32).toString("base64url");
  let now = 1, requests = 0;
  const open = async () => {
    const engine = await FileEngine.open({ device: "fixture", now: () => now, settings: () => ({ autoSave: true }),
      vault: { load: async () => JSON.stringify({ namespace: "test_account", bucket: 7, key }) } });
    engine.space = { ...engine.keys.get(), kind: "n", index: {
      thumb: hash => saved.get(hash), putThumb: (hash, data) => saved.set(hash, data), touchThumb() {},
    } };
    engine.scheduleEvict = async () => {};
    return engine;
  };
  let engine = await open();
  async function read(v, options = "") {
    const url = new URL(`https://tessera.localhost/api/user/v1/thumbnail?etag=e-1&variant=thumb&v=e-1.thumb${v}&bucket_id=7${options}`);
    return engine.handle(new Request(url), url, async () => {
      requests++;
      const revision = v.slice(1) || "42";
      return new Response(new Uint8Array([Number(revision)]), { headers: { etag: `"e-1-thumb-${revision}"`, "content-type": "image/webp" } });
    });
  }
  const local = "&local_cover=1";
  assert.equal((await read("", local)).status, 204);
  assert.equal(requests, 0);
  assert.equal((await read("")).headers.get("x-tessera-local"), "stored");
  assert.equal((await read(".42")).headers.get("x-tessera-local"), "hit");
  assert.equal(requests, 1);
  now += 3_600_000;
  engine = await open();
  const cached = await read("", local);
  assert.equal(cached.headers.get("etag"), '"e-1-thumb-42"');
  assert.deepEqual([...new Uint8Array(await cached.arrayBuffer())], [42]);
  assert.equal((await read(".43", local)).status, 204);
  assert.equal(requests, 1);
  await read(".43");
  await read(".42");
  assert.equal((await read("", local)).headers.get("etag"), '"e-1-thumb-43"');
  assert.equal(requests, 2);
  const privateUrl = new URL("https://tessera.localhost/api/user/v1/private/thumbnail?etag=e-1&variant=thumb&v=e-1.thumb&bucket_id=7&local_cover=1");
  const blocked = await engine.handle(new Request(privateUrl), privateUrl, async () => assert.fail("私密锁定时不能回源"));
  assert.equal(blocked.status, 204, "私密层不能借用普通空间的封面");
  engine.keys.get().bucket = 8;
  assert.equal((await read("", local)).status, 403);
  assert.equal(requests, 2);
});

test("封面：地址不含路径；第一次回源并保存，之后（包括断网时）从本机返回", async () => {
  const t = await setup();
  try {
    const image = file(30_000);
    t.server.state.thumbs.set("e1", image);
    const address = "/api/user/v1/thumbnail?etag=e1&variant=grid&v=e1.grid.1&bucket_id=1";
    const first = await t.get(address);
    assert.equal(first.local, "stored");
    assert.ok(first.body.equals(image));
    const second = await t.get(address);
    assert.equal(second.local, "hit");
    assert.equal(second.headers.get("content-type"), "image/webp");
    assert.ok(second.body.equals(image));
    t.server.state.online = false;
    assert.ok((await t.get(address)).body.equals(image));
    assert.equal(t.server.state.thumbRequests, 1);
    // 不带版本的地址可能变化，不保存。
    t.server.state.online = true;
    assert.equal((await t.get("/api/user/v1/thumbnail?etag=e1&variant=grid")).local, null);
  } finally { await t.cleanup(); }
});

test("封面：服务器要求回源确认的地址短时间内用本机这份，过期后回源，断网时仍可显示", async () => {
  const t = await setup();
  try {
    const image = file(20_000);
    t.server.state.thumbs.set("e2", image);
    const address = "/api/user/v1/thumbnail?etag=e2&variant=thumb&v=e2.thumb&bucket_id=1";
    assert.equal((await t.get(address)).local, "stored");
    assert.equal((await t.get(address)).local, "hit", "滚动回来时不再回源");
    assert.equal(t.server.state.thumbRequests, 1);
    t.tick(120_000);
    assert.equal((await t.get(address)).local, "stored", "过期后回源");
    assert.equal(t.server.state.thumbRequests, 2);
    t.tick(120_000);
    t.server.state.online = false;
    const offline = await t.get(address);
    assert.equal(offline.local, "offline");
    assert.ok(offline.body.equals(image));
  } finally { await t.cleanup(); }
});

test("封面：带修订号的版本地址即使响应是 no-store（私密封面）也一直用本机这份，不再每分钟回源", async () => {
  const t = await setup();
  try {
    const image = file(9000);
    t.server.state.thumbs.set("e7", image);
    t.server.state.thumbNoStore = true;
    const address = "/api/user/v1/thumbnail?etag=e7&variant=grid&v=e7.grid.42&bucket_id=1";
    assert.equal((await t.get(address)).local, "stored");
    t.tick(10 * 60_000);
    const later = await t.get(address);
    assert.equal(later.local, "hit", "十分钟后仍从本机返回");
    assert.ok(later.body.equals(image));
    assert.equal(t.server.state.thumbRequests, 1);
    // 没有修订号的地址仍按原规则：过期后回源确认。
    const plain = "/api/user/v1/thumbnail?etag=e7&variant=thumb&v=e7.thumb&bucket_id=1";
    await t.get(plain);
    t.tick(120_000);
    assert.equal((await t.get(plain)).local, "stored");
  } finally { await t.cleanup(); }
});

test("封面：设为始终保留的文件，封面（列表小图、网格图）在后台一起存到本机，之后浏览不再回源", async () => {
  const t = await setup();
  try {
    const data = file(5000);
    const etag = createHash("md5").update(data).digest("hex");
    t.server.state.files.set("pics/a.jpg", data);
    // 有小图与网格图，网格图重新生成过（版本 2）；没有预览大图。
    t.server.state.covers.set("pics/a.jpg", { content_type: "image/jpeg", thumbnails: ["thumb", "grid"], thumbnail_versions: { grid: 2 } });
    const thumb = file(800), grid = file(3000);
    t.server.state.thumbs.set(`${etag}:thumb`, thumb);
    t.server.state.thumbs.set(`${etag}:grid`, grid);
    await t.engine.keep([{ path: "pics/a.jpg", etag, size: data.length }]);
    for (let i = 0; i < 50 && t.server.state.thumbRequests < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(t.server.state.thumbRequests, 2, "只取小图与网格图");
    t.server.state.online = false;
    // 与页面相同的地址（web/src/api.ts 的 fileThumbnail）：断网也从本机返回。
    const small = await t.get(`/api/user/v1/thumbnail?etag=${etag}&variant=thumb&v=${etag}.thumb&bucket_id=1`);
    assert.ok(small.body.equals(thumb));
    const large = await t.get(`/api/user/v1/thumbnail?etag=${etag}&variant=grid&v=${etag}.grid.2&bucket_id=1`);
    assert.ok(large.body.equals(grid));
    assert.equal(t.server.state.thumbRequests, 2);
  } finally { await t.cleanup(); }
});

test("目录记录：保存文件夹第一页，断网时返回记录，界面可以先读取记录", async () => {
  const t = await setup();
  try {
    t.server.state.files.set("docs/a.txt", file(10));
    const address = "/api/user/v1/list?limit=200&prefix=docs%2F&public=0";
    const online = await t.get(address);
    assert.equal(online.status, 200);
    assert.deepEqual(JSON.parse(online.body).objects.map(item => item.key), ["docs/a.txt"]);
    const record = await t.engine.listing("docs/");
    assert.deepEqual(record.objects.map(item => item.key), ["docs/a.txt"]);
    t.server.state.online = false;
    const offline = await t.get(address);
    assert.equal(offline.local, "offline");
    assert.deepEqual(JSON.parse(offline.body).objects.map(item => item.key), ["docs/a.txt"]);
    // 没有记录的文件夹：断网时照常报错，由网关返回「无法连接服务器」。
    await assert.rejects(t.get("/api/user/v1/list?limit=200&prefix=other%2F&public=0"));
    // 带 cursor 的后续页不经过引擎。
    t.server.state.online = true;
    assert.equal((await t.get(address + "&cursor=x")).local, null);
  } finally { await t.cleanup(); }
});

test("播放预读：读取音视频时在读取位置之后补齐 16 MiB", async () => {
  const t = await setup();
  try {
    const data = file(40 * MiB);
    t.server.state.files.set("v.mp4", data);
    t.server.state.types.set("v.mp4", "video/mp4");
    await t.read("v.mp4", "bytes=0-1023");
    const before = t.server.state.bytesServed;
    const hit = await t.read("v.mp4", "bytes=0-1023");
    assert.ok(hit.body.equals(data.subarray(0, 1024)));
    await until(async () => t.server.state.bytesServed - before >= 16 * MiB);
    await new Promise(resolve => setTimeout(resolve, 100));
    const fetched = t.server.state.bytesServed - before;
    // 读取第一块时按 4 块补齐，之后预读到第 17 块为止：合计 17 MiB。
    assert.ok(fetched <= 17 * MiB, `预读不应超出窗口，实际 ${fetched}`);
    // 预读过的位置直接命中（这次读取又会向后预读下一段，所以不比较回源字节数）。
    const ahead = await t.read("v.mp4", `bytes=${12 * MiB}-${12 * MiB + 99}`);
    assert.equal(ahead.local, "hit");
    assert.ok(ahead.body.equals(data.subarray(12 * MiB, 12 * MiB + 100)));
  } finally { await t.cleanup(); }
});

test("快速查看预读：相邻文件的开头先保存，打开时命中", async () => {
  const t = await setup();
  try {
    const data = file(10 * MiB);
    t.server.state.files.set("next.mov", data);
    await t.engine.prefetch([item(t, "next.mov")]);
    assert.equal(t.server.state.bytesServed, 2 * MiB);
    const read = await t.read("next.mov", "bytes=0-65535");
    assert.equal(read.local, "hit");
    assert.ok(read.body.equals(data.subarray(0, 65536)));
    assert.equal((await stateOf(t, "next.mov")).state, "cloud", "只有开头，不算本机可用");
  } finally { await t.cleanup(); }
});

test("私密副本：默认不保存；开启后保存并命中，锁定后不可读，授权失效时不返回", async () => {
  const t = await setup();
  try {
    const data = file(3 * MiB);
    t.server.state.privateFiles.set(".tgdrive/private/a.bin", data);
    assert.equal((await t.read(".tgdrive/private/a.bin", null, { private: true })).local, null, "默认关闭");
    // 普通读取接口不处理系统区里的路径。
    assert.equal((await t.read(".tgdrive/private/a.bin")).local, null);
    t.settings.privateCopies = true;
    assert.equal((await t.read(".tgdrive/private/a.bin", null, { private: true })).local, "stored");
    const served = t.server.state.bytesServed;
    const hit = await t.read(".tgdrive/private/a.bin", null, { private: true });
    assert.equal(hit.local, "hit");
    assert.ok(hit.body.equals(data));
    assert.equal(t.server.state.bytesServed, served);
    assert.ok((await t.engine.usage()).privateBytes >= data.length);
    // 锁定：私密层密钥丢弃，统计里不再能看到私密占用。
    await t.engine.lockPrivate();
    assert.equal((await t.engine.usage()).privateBytes, null);
    // 授权失效（服务器换了凭据）：取不到私密层密钥，不从本机返回。
    t.server.state.access = "grant-2";
    const denied = await t.read(".tgdrive/private/a.bin", null, { private: true, access: "grant-1" });
    assert.equal(denied.status, 403);
    assert.equal(denied.local, null);
    // 重新解锁后同一份副本恢复命中。
    const again = await t.read(".tgdrive/private/a.bin", null, { private: true, access: "grant-2" });
    assert.equal(again.local, "hit");
    // 解锁期间授权失效：超过核对间隔后核对被拒绝，私密空间锁定。
    t.tick(120_000);
    t.server.state.access = "grant-3";
    const expired = await t.read(".tgdrive/private/a.bin", null, { private: true, access: "grant-2" });
    assert.equal(expired.status, 403);
    assert.equal((await t.engine.usage()).privateBytes, null);
    // 磁盘上没有明文路径。
    const names = [];
    const walk = dir => { for (const name of fs.readdirSync(dir)) { names.push(name); const full = path.join(dir, name); if (fs.statSync(full).isDirectory()) walk(full); } };
    walk(t.root);
    assert.ok(!names.some(name => name.includes("tgdrive") || name.includes("a.bin")));
    // 关闭设置：删除私密副本。
    await t.engine.wipePrivate();
    t.server.state.access = "grant-4";
    assert.equal((await t.read(".tgdrive/private/a.bin", null, { private: true, access: "grant-4" })).local, "stored");
  } finally { await t.cleanup(); }
});

test("私密副本的后台核对：已删除的私密版本被清除", async () => {
  const t = await setup({ settings: { privateCopies: true } });
  try {
    t.server.state.privateFiles.set(".tgdrive/private/a.bin", file(MiB));
    t.server.state.privateFiles.set(".tgdrive/private/b.bin", file(MiB));
    await t.read(".tgdrive/private/a.bin", null, { private: true });
    await t.read(".tgdrive/private/b.bin", null, { private: true });
    const before = (await t.engine.usage()).privateBytes;
    t.server.state.privateFiles.delete(".tgdrive/private/a.bin");
    assert.equal(await t.engine.reconcile(), 1);
    assert.equal((await t.engine.usage()).privateBytes, before - MiB);
  } finally { await t.cleanup(); }
});

test("支持增量同步的私密空间：清单复用、版本替换、核对失败保护和锁定", async () => {
  const t = await setup({ settings: { privateCopies: true } });
  const base = t.engine.options.upstream;
  let sends = 0, checks = 0, invalid = false, deny = false;
  const prefix = ".tgdrive/private/album/", name = prefix + "sub/a.jpg";
  const src = t.server.state.privateFiles;
  src.set(name, file(200));
  src.set(".tgdrive/private/open", file(100));
  t.engine.options.upstream = async (path, init) => {
    if (path === "/api/user/v1/private/cache/session") {
      const reply = await base(path, init);
      return Response.json({ ...await reply.json(), sync_version: 1 });
    }
    if (path === "/api/user/v1/private/cache/sync") {
      assert.equal(init.headers["x-private-access"], t.server.state.access);
      if (deny) return new Response(null, { status: 423 });
      const [rule] = JSON.parse(init.body).rules;
      const objects = [...src].filter(([key]) => key.startsWith(rule.path)).map(([key, data]) =>
        ({ key, size: data.length, etag: t.server.etagOf(data) }));
      const revision = createHash("sha256").update(JSON.stringify(objects)).digest("hex");
      if (revision !== rule.revision) sends++;
      return Response.json({ pages: [{ next_cursor: null, revision, count: objects.length, ...(revision === rule.revision ? {} : { objects }) }] });
    }
    if (path === "/api/user/v1/private/cache/check") {
      assert.equal(init.headers["x-private-access"], t.server.state.access);
      const { etags } = JSON.parse(init.body);
      const current = new Set([...src.values()].map(t.server.etagOf));
      checks++;
      return Response.json(invalid ? { checked: etags.length, valid: [], missing: [] } : { checked: etags.length, valid: etags.filter(tag => current.has(tag)), missing: etags.filter(tag => !current.has(tag)) });
    }
    assert.notEqual(path, "/api/user/v1/private/cache/keys");
    return base(path, init);
  };
  try {
    await t.read(".tgdrive/private/open", null, { private: true });
    await t.engine.keepFolder(prefix);
    await until(async () => (await t.engine.usage()).pendingBytes === 0);
    const db = t.engine.privateSpace.index.db;
    const changes = () => db.prepare("SELECT total_changes() AS n").get().n;
    const count = changes();
    await t.engine.syncRules();
    assert.equal(changes(), count);
    assert.equal(sends, 1);
    src.set(name, file(8192));
    await t.engine.syncRules();
    await until(async () => (await t.engine.usage()).pendingBytes === 0);
    assert.equal((await t.engine.usage()).pinnedEntries, 1);
    assert.equal(sends, 2);
    assert.ok((await t.read(name, null, { private: true })).body.equals(src.get(name)));
    invalid = true;
    const previous = (await t.engine.usage()).bytes;
    assert.equal(await t.engine.reconcile(), 0);
    assert.equal((await t.engine.usage()).bytes, previous);
    invalid = false;
    assert.equal(await t.engine.reconcile(), 1);
    assert.equal(checks, 2);
    deny = true;
    await t.engine.syncRules().catch(() => undefined);
    assert.equal(t.engine.privateAvailable, false);
    assert.equal((await t.engine.usage()).privateBytes, null);
    deny = false;
    await t.read(".tgdrive/private/open", null, { private: true });
    await t.engine.syncRules();
    assert.equal(sends, 3);
    assert.ok((await t.read(name, null, { private: true })).body.equals(src.get(name)));
  } finally { await t.cleanup(); }
});

test("私密文件夹始终保留：需要开启私密副本并解锁；锁定时暂停，解锁后继续补齐", async () => {
  const t = await setup();
  try {
    t.server.state.privateFiles.set(".tgdrive/private/album/1.flac", file(2 * MiB));
    t.server.state.privateFiles.set(".tgdrive/private/album/sub/2.flac", file(MiB + 7));
    await assert.rejects(t.engine.keepFolder(".tgdrive/private/album/"), /私密文件也保存到本机/);
    t.settings.privateCopies = true;
    await assert.rejects(t.engine.keepFolder(".tgdrive/private/album/"), /解锁私密空间/);
    // 页面带着私密凭据读取一次：私密空间打开（等同于解锁后浏览私密空间）。
    t.server.state.privateFiles.set(".tgdrive/private/x.bin", file(10));
    await t.read(".tgdrive/private/x.bin", null, { private: true });
    await t.engine.keepFolder(".tgdrive/private/album/");
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && (await t.engine.usage()).pinnedEntries === 2);
    const states = await t.engine.states([{ path: ".tgdrive/private/album/" }, { path: ".tgdrive/private/album/sub/2.flac", etag: t.server.etagOf(t.server.state.privateFiles.get(".tgdrive/private/album/sub/2.flac")) }]);
    assert.equal(states[".tgdrive/private/album/"].state, "pinned");
    assert.deepEqual(states[".tgdrive/private/album/sub/2.flac"], { state: "pinned" });
    assert.ok((await t.engine.entries()).some(entry => entry.path === ".tgdrive/private/album/1.flac" && entry.state === "pinned"));
    // 普通空间的其他内部路径仍不保存。
    await assert.rejects(t.engine.keepFolder(".tgdrive/other/"), /不能保存到本机/);
    // 锁定后看不到私密规则；新增的文件在重新解锁后补齐。
    await t.engine.lockPrivate();
    assert.equal((await t.engine.states([{ path: ".tgdrive/private/album/" }]))[".tgdrive/private/album/"].state, "cloud");
    await assert.rejects(t.engine.release([".tgdrive/private/album/"]), /解锁私密空间/);
    t.server.state.privateFiles.set(".tgdrive/private/album/3.flac", file(MiB));
    await t.read(".tgdrive/private/x.bin", null, { private: true });
    await until(async () => (await t.engine.usage()).pendingBytes === 0 && (await t.engine.usage()).pinnedEntries === 3);
    await t.engine.release([".tgdrive/private/album/"]);
    assert.equal((await t.engine.usage()).pinnedEntries, 0);
  } finally { await t.cleanup(); }
});

test("上传的文件保存为本机副本：之后读取不回源", async () => {
  const t = await setup();
  try {
    const data = file(3 * MiB + 5);
    t.server.state.files.set("up/new.bin", data);
    const local = path.join(t.root, "source.bin");
    fs.writeFileSync(local, data);
    assert.equal(await t.engine.importFile("up/new.bin", t.server.etagOf(data), data.length, "application/x-test", local), true);
    assert.equal((await stateOf(t, "up/new.bin")).state, "available");
    const served = t.server.state.bytesServed;
    const read = await t.read("up/new.bin");
    assert.equal(read.local, "hit");
    assert.ok(read.body.equals(data));
    assert.equal(read.headers.get("content-type"), "application/x-test");
    assert.equal(t.server.state.bytesServed, served);
    // 系统区与关闭自动保存时不保存。
    assert.equal(await t.engine.importFile(".tgdrive/x.bin", "e", 10, "", local), false);
    t.settings.autoSave = false;
    assert.equal(await t.engine.importFile("up/other.bin", "e2", data.length, "", local), false);
  } finally { await t.cleanup(); }
});
