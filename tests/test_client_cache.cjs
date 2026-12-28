// 浏览器本地缓存的纯函数回归（docs/client-cache-design.md）：分段换算、缺失块范围、块加密与 AAD 绑定。
// 运行：node --test tests/test_client_cache.cjs（用 web/node_modules 里的 esbuild 现场打包 web/src/cache-store.ts）。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));

const bundle = buildSync({ entryPoints: [path.join(__dirname, "../web/src/cache-store.ts")], bundle: true, write: false, format: "cjs", platform: "neutral", target: "es2022" });
const module_ = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(module_, module_.exports);
const store = module_.exports;

test("Range 解析只接受单个区间", () => {
  assert.equal(store.parseRange(null), null);
  assert.deepEqual(store.parseRange("bytes=0-"), { start: 0, end: null });
  assert.deepEqual(store.parseRange("bytes=5-9"), { start: 5, end: 9 });
  assert.deepEqual(store.parseRange("bytes=-100"), { start: -100, end: null });
  assert.equal(store.parseRange("bytes=0-1,5-9"), undefined);
  assert.equal(store.parseRange("items=0-1"), undefined);
});

test("区间换算与越界", () => {
  assert.deepEqual(store.resolveRange(null, 10), { start: 0, end: 9 });
  assert.deepEqual(store.resolveRange({ start: 3, end: null }, 10), { start: 3, end: 9 });
  assert.deepEqual(store.resolveRange({ start: 3, end: 100 }, 10), { start: 3, end: 9 });
  assert.deepEqual(store.resolveRange({ start: -4, end: null }, 10), { start: 6, end: 9 });
  assert.equal(store.resolveRange({ start: 10, end: null }, 10), null);
});

test("一次回源到下一个已缓存的块为止", () => {
  assert.equal(store.missingRun([], 0, 9), 9);
  assert.equal(store.missingRun([4, 7], 1, 9), 3);
  assert.equal(store.missingRun([4, 7], 5, 9), 6);
  assert.equal(store.missingRun([4, 7], 8, 9), 9);
});

test("块加密绑定命名空间、层、编号与块序号", async () => {
  const material = store.fromB64u(store.b64u(crypto.getRandomValues(new Uint8Array(32))));
  const key = await store.aesKey(await store.hkdf(material, "key|v1"));
  const entry = { ns: "ns", tier: "n", id: "abc" };
  const data = new TextEncoder().encode("hello block");
  const sealed = await store.seal(key, data, store.blockAad(entry, 0));
  assert.deepEqual(Buffer.from(await store.open(key, sealed, store.blockAad(entry, 0))), Buffer.from(data));
  await assert.rejects(store.open(key, sealed, store.blockAad(entry, 1)), "调换块序号必须失败");
  await assert.rejects(store.open(key, sealed, store.blockAad({ ...entry, tier: "p" }, 0)));
  const other = await store.aesKey(await store.hkdf(material, "key|v2"));
  await assert.rejects(store.open(other, sealed, store.blockAad(entry, 0)), "不同版本的密钥不能解开");
});

test("派生是确定的，编号不泄露 ETag", async () => {
  const material = new Uint8Array(32).fill(7);
  const first = store.b64u(await store.hmac(material, "id|etag-1"));
  assert.equal(first, store.b64u(await store.hmac(material, "id|etag-1")));
  assert.notEqual(first, store.b64u(await store.hmac(material, "id|etag-2")));
  assert.ok(!first.includes("etag"));
});

test("Safari 默认不缓存视频", () => {
  const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  assert.equal(store.defaultSettings(safari).video, false);
  assert.equal(store.defaultSettings(chrome).video, true);
});

test("旧缓存设置使用默认并发，只接受有效的文件数", () => {
  assert.equal(store.defaultSettings("").manualFiles, 3);
  for (const value of [undefined, 0, 9, 2.5, "8"]) assert.equal(store.manualFileLimit(value), 3);
  for (const value of [1, 8]) assert.equal(store.manualFileLimit(value), value);
});

test("完成状态要求全部块提交，空文件也可完成", () => {
  const entry = { bytes: 2 * store.BLOCK, blocks: [0, 1] };
  assert.equal(store.fileCacheState(entry, 2 * store.BLOCK).complete, true);
  assert.equal(store.fileCacheState({ ...entry, blocks: [0, 2] }, 2 * store.BLOCK).complete, false);
  assert.equal(store.fileCacheState({ bytes: 0, blocks: [] }, 0).complete, true);
  assert.equal(store.fileCacheState(undefined, 0).complete, false);
});

test("IndexedDB 同步写入失败必须回滚此前排队的块索引", async () => {
  // 只模拟事务提交顺序：entries.put 已排队，而 blocks.put 同步抛错。
  // 实际存储函数必须主动 abort，不能让前一个写入独自提交。
  const saved = { key: "entry", blocks: [], bytes: 0 };
  let aborted = false, staged;
  const db = { transaction() {
    const tx = { error: null, objectStore(name) {
      return name === "entries" ? {
        get() { const r = { result: structuredClone(saved) }; queueMicrotask(() => r.onsuccess()); return r; },
        put(entry) { staged = structuredClone(entry); setImmediate(() => { if (!aborted) { Object.assign(saved, staged); tx.oncomplete(); } }); },
      } : { put() { throw new DOMException("disk full", "QuotaExceededError"); } };
    }, abort() { aborted = true; queueMicrotask(() => tx.onabort()); } };
    return tx;
  } };
  const indexedDB = { open() { const r = { result: db }; queueMicrotask(() => r.onsuccess()); return r; } };
  const isolated = { exports: {} };
  new Function("module", "exports", "indexedDB", bundle.outputFiles[0].text)(isolated, isolated.exports, indexedDB);
  await assert.rejects(isolated.exports.putBlock("entry", 0, new ArrayBuffer(32), 4), { name: "QuotaExceededError" });
  assert.equal(aborted, true);
  assert.deepEqual(saved.blocks, []);
  assert.equal(saved.bytes, 0);
});

test("本地连续读取共用目录句柄，换目录和撤权仍生效", async () => {
  const lookups = [];
  let denied = false, current;
  const directory = label => ({
    async queryPermission() { return "granted"; },
    async getDirectoryHandle(name) { lookups.push(`${label}/${name}`); return this; },
    async getFileHandle(index) { return { async getFile() {
      if (denied) throw new DOMException("revoked", "NotAllowedError");
      return { arrayBuffer: async () => new TextEncoder().encode(`${label}/${index}`).buffer };
    } }; },
  });
  current = { handle: directory("first") };
  const db = { transaction() {
    const tx = { objectStore() { return { get() {
      const request = { result: current };
      queueMicrotask(() => { request.onsuccess(); setImmediate(() => tx.oncomplete()); });
      return request;
    } }; } };
    return tx;
  } };
  const indexedDB = { open() { const request = { result: db }; queueMicrotask(() => request.onsuccess()); return request; } };
  const isolated = { exports: {} };
  new Function("module", "exports", "indexedDB", bundle.outputFiles[0].text)(isolated, isolated.exports, indexedDB);
  const cache = isolated.exports, read = cache.createBlockReader("namespace/n/entry", "dir");
  assert.equal(new TextDecoder().decode(await read(0)), "first/0");
  assert.equal(new TextDecoder().decode(await read(1)), "first/1");
  assert.equal(lookups.length, 4, "根目录与条目三级目录只解析一次");
  denied = true;
  assert.equal(await read(2), undefined, "目录撤权时不能返回数据");
  current = { handle: directory("second") }; denied = false;
  cache.forgetDirectory();
  const next = cache.createBlockReader("namespace/n/entry", "dir");
  assert.equal(new TextDecoder().decode(await next(0)), "second/0", "新响应必须从当前目录读取");
});

// 浏览器存储整体卡住（如 Chrome 已下载更新、等待重启）时，打开数据库与文件夹访问都必须按期限放弃，
// 统计、设置与读取改走替代路径，不能一直挂起。注入加速的 setTimeout，测试不必真等 3 秒。
const fastTimers = (fn, ms) => setTimeout(fn, ms / 100);

test("数据库打开卡住时按期限失败，下次重新打开，迟到的连接被关闭", async () => {
  const requests = [];
  let closed = 0;
  const db = { close() { closed += 1; }, transaction() {
    const tx = { objectStore() { return { get() { const r = { result: "value" }; queueMicrotask(() => { r.onsuccess(); setImmediate(() => tx.oncomplete()); }); return r; } }; } };
    return tx;
  } };
  const indexedDB = { open() { const r = { result: db }; requests.push(r); return r; } };
  const isolated = { exports: {} };
  new Function("module", "exports", "indexedDB", "setTimeout", bundle.outputFiles[0].text)(isolated, isolated.exports, indexedDB, fastTimers);
  await assert.rejects(isolated.exports.getMeta("settings"), /没有响应/);
  requests[0].onsuccess();
  assert.equal(closed, 1, "超时后才成功的连接要关闭");
  const second = isolated.exports.getMeta("settings");
  assert.equal(requests.length, 2, "超时不能被缓存，下次调用重新打开");
  requests[1].onsuccess();
  assert.equal(await second, "value");
});

test("文件夹授权查询或打开子文件夹卡住时视为暂不可用，不挂起", async () => {
  const never = () => new Promise(() => undefined);
  let mode = "permission";
  const handle = {
    queryPermission() { return mode === "permission" ? never() : Promise.resolve("granted"); },
    getDirectoryHandle() { return never(); },
  };
  const db = { transaction() {
    const tx = { objectStore() { return { get() { const r = { result: { handle, name: "cache", since: 1 } }; queueMicrotask(() => { r.onsuccess(); setImmediate(() => tx.oncomplete()); }); return r; } }; } };
    return tx;
  } };
  const indexedDB = { open() { const r = { result: db }; queueMicrotask(() => r.onsuccess()); return r; } };
  const isolated = { exports: {} };
  new Function("module", "exports", "indexedDB", "setTimeout", bundle.outputFiles[0].text)(isolated, isolated.exports, indexedDB, fastTimers);
  const cache = isolated.exports;
  assert.equal(await cache.directoryPermission({ handle }), "prompt");
  assert.equal(await cache.directoryRoot(), null);
  assert.equal(await cache.preferredStore(), null, "目录暂不可用时不写入新块");
  mode = "folder"; cache.forgetDirectory();
  assert.equal(await cache.directoryPermission({ handle }), "granted");
  assert.equal(await cache.directoryRoot(), null, "打开 tessera-cache 子文件夹卡住时同样按暂不可用处理");
});

test("已可用的缓存文件夹在复核卡住时继续使用，读取不等待复核", async () => {
  // 几个手动缓存同时大量写入时，浏览器的文件夹操作会排队好几秒：复核卡住不能把文件夹当成不可用，
  // 否则已完整缓存在文件夹里的文件全部回源。
  const never = () => new Promise(() => undefined);
  let stall = false, queries = 0;
  const root = { name: "tessera-cache" };
  const handle = {
    queryPermission() { queries += 1; return stall ? never() : Promise.resolve("granted"); },
    getDirectoryHandle() { return stall ? never() : Promise.resolve(root); },
  };
  const db = { transaction() {
    const tx = { objectStore() { return { get() { const r = { result: { handle, name: "cache", since: 1 } }; queueMicrotask(() => { r.onsuccess(); setImmediate(() => tx.oncomplete()); }); return r; } }; } };
    return tx;
  } };
  const indexedDB = { open() { const r = { result: db }; queueMicrotask(() => r.onsuccess()); return r; } };
  const isolated = { exports: {} };
  new Function("module", "exports", "indexedDB", "setTimeout", bundle.outputFiles[0].text)(isolated, isolated.exports, indexedDB, fastTimers);
  const cache = isolated.exports, realNow = Date.now;
  try {
    let now = 1_000_000;
    Date.now = () => now;
    assert.equal(await cache.directoryRoot(), root);
    stall = true; now += 61_000;
    assert.equal(await cache.directoryRoot(), root, "到期复核在后台进行，本次直接用已有句柄");
    assert.equal(await cache.preferredStore(), "dir");
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(await cache.directoryRoot(), root, "复核卡住后继续沿用旧句柄");
    const before = queries;
    stall = false;
    // 机器忙时上一次复核可能还没结束：每次前进 6 秒，合计不到正常的 60 秒间隔。
    for (let i = 0; i < 9 && queries === before; i++) {
      now += 6_000;
      assert.equal(await cache.directoryRoot(), root);
      await new Promise(resolve => setTimeout(resolve, i ? 100 : 10));
    }
    assert.ok(queries > before, "卡住后很快再次复核");
  } finally { Date.now = realNow; }
});

test("within 超时使用兜底值，兜底抛错时拒绝而不是挂起", async () => {
  const isolated = { exports: {} };
  new Function("module", "exports", "setTimeout", bundle.outputFiles[0].text)(isolated, isolated.exports, fastTimers);
  const { within } = isolated.exports, never = new Promise(() => undefined);
  assert.equal(await within(never, 1000, () => "fallback"), "fallback");
  assert.equal(await within(Promise.resolve("fast"), 1000, () => "fallback"), "fast");
  await assert.rejects(within(never, 1000, () => { throw new Error("stalled"); }), /stalled/);
});

test("删除内容条目时一并删除它的媒体元数据副本，单独删除副本不影响内容", async () => {
  const entries = new Map([["ns/n/a", { key: "ns/n/a" }], ["ns/n/a.media", { key: "ns/n/a.media" }], ["ns/n/b", { key: "ns/n/b" }], ["ns/n/b.media", { key: "ns/n/b.media" }]]);
  const ranges = [];
  const db = { transaction() {
    const tx = { objectStore(name) {
      return name === "entries" ? {
        get(key) { const r = { result: entries.get(key) }; queueMicrotask(() => r.onsuccess()); return r; },
        delete(key) { entries.delete(key); },
      } : { delete(range) { ranges.push(range.lower); } };
    } };
    setTimeout(() => tx.oncomplete(), 5);
    return tx;
  } };
  const indexedDB = { open() { const r = { result: db }; queueMicrotask(() => r.onsuccess()); return r; } };
  const IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
  const isolated = { exports: {} };
  new Function("module", "exports", "indexedDB", "IDBKeyRange", bundle.outputFiles[0].text)(isolated, isolated.exports, indexedDB, IDBKeyRange);
  const cache = isolated.exports;
  assert.equal(cache.attachmentOf("ns/n/a"), "ns/n/a.media");
  assert.equal(cache.isAttachment({ key: "ns/n/a.media" }), true);
  await cache.deleteEntries(["ns/n/a"]);
  assert.deepEqual([...entries.keys()], ["ns/n/b", "ns/n/b.media"]);
  assert.deepEqual(ranges, ["ns/n/a/", "ns/n/a.media/"]);
  await cache.deleteEntries(["ns/n/b.media"]);
  assert.deepEqual([...entries.keys()], ["ns/n/b"]);
});
