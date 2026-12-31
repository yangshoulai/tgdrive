const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { bundle, load, root, run } = require("./support.cjs");

describe("缓存的纯函数", () => {
  // 浏览器本地缓存的纯函数回归（docs/client-cache-design.md）：分段换算、缺失块范围、块加密与 AAD 绑定。
  const code = bundle("cache-store.ts"), store = run(code);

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
    const isolated = { exports: run(code, { indexedDB }) };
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
    const isolated = { exports: run(code, { indexedDB }) };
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
    const isolated = { exports: run(code, { indexedDB, setTimeout: fastTimers }) };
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
    const isolated = { exports: run(code, { indexedDB, setTimeout: fastTimers }) };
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
    const isolated = { exports: run(code, { indexedDB, setTimeout: fastTimers }) };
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
    const isolated = { exports: run(code, { setTimeout: fastTimers }) };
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
    const isolated = { exports: run(code, { indexedDB, IDBKeyRange }) };
    const cache = isolated.exports;
    assert.equal(cache.attachmentOf("ns/n/a"), "ns/n/a.media");
    assert.equal(cache.isAttachment({ key: "ns/n/a.media" }), true);
    await cache.deleteEntries(["ns/n/a"]);
    assert.deepEqual([...entries.keys()], ["ns/n/b", "ns/n/b.media"]);
    assert.deepEqual(ranges, ["ns/n/a/", "ns/n/a.media/"]);
    await cache.deleteEntries(["ns/n/b.media"]);
    assert.deepEqual([...entries.keys()], ["ns/n/b"]);
  });
});

describe("缓存任务列表", () => {
  // 自动转手动时两份异步任务列表合并为一条；迟到回复不能让停止记录重新出现。
  const { indexCacheJobs, isCompleteManualCache, mergeCacheJobs, reconcileRestoredJobs } = load(null, { stdin: { contents: 'export { indexCacheJobs, isCompleteManualCache, mergeCacheJobs, reconcileRestoredJobs } from "./web/src/user/cache";', resolveDir: root } });
  const job = (id, origin, status, addedAt, key = "movie.mp4", etag = "version-1") => ({
    id, origin, status, addedAt, file: { key, etag, size: 1000, content_type: "video/mp4" }, bytes: 300, size: 1000, error: "", waiting: false,
  });

  test("自动转手动只显示一条任务，排队、处理与完成后的迟到结果均不重复", () => {
    const automatic = job("auto-1", "auto", "canceled", 100);
    for (const status of ["queued", "active", "paused", "error", "done"]) {
      const manual = job("manual-1", "manual", status, 200);
      assert.deepEqual(mergeCacheJobs([manual], [automatic]).map(job => job.id), ["manual-1"]);
      assert.equal(manual.bytes, 300);
    }
    assert.deepEqual(mergeCacheJobs([job("manual-1", "manual", "active", 100)], [job("late", "auto", "active", 200)]).map(job => job.id), ["manual-1"]);
  });

  test("保留其他版本、其他层和结束后新开始的自动读取，不修改输入列表", () => {
    const manual = job("manual-1", "manual", "done", 200);
    const automatic = [job("private", "auto", "active", 300, ".tgdrive/private/movie.mp4"),
      job("different", "auto", "canceled", 100, "movie.mp4", "version-2"), job("later", "auto", "active", 400)];
    assert.deepEqual(mergeCacheJobs([manual], automatic).map(job => job.id), ["different", "manual-1", "private", "later"]);
    assert.deepEqual(automatic.map(job => job.id), ["private", "different", "later"]);
  });

  test("文件徽标按版本、普通与私密层定位，保留运行项和历史状态的优先级", () => {
    const done = job("done", "manual", "done", 100);
    const recentFailure = job("recent-failure", "auto", "error", 600);
    const automatic = job("auto-active", "auto", "active", 200);
    const manual = job("manual-queued", "manual", "queued", 300);
    const isolated = job("private-active", "manual", "active", 400, ".tgdrive/private/movie.mp4");
    const otherVersion = job("other-version", "auto", "active", 500, "movie.mp4", "version-2");
    const selected = list => indexCacheJobs(list).get("n:version-1");
    assert.equal(selected([done, recentFailure]), done);
    assert.equal(selected([done, automatic, recentFailure]), automatic);
    assert.equal(selected([done, automatic, manual, recentFailure]), manual);
    assert.equal(selected([job("older-failure", "manual", "error", 20), recentFailure]), recentFailure);
    const byVersion = indexCacheJobs([done, automatic, manual, isolated, otherVersion, recentFailure]);
    assert.equal(byVersion.get("p:version-1"), isolated);
    assert.equal(byVersion.get("n:version-2"), otherVersion);
  });

  test("恢复 18,000 项旧队列时，本机已完成的 3,000 项不计入进行中", () => {
    const jobs = Array.from({ length: 18_000 }, (_, i) => job(String(i), "manual", "queued", i, `相册/${i}.jpg`, String(i)));
    jobs[0] = { ...jobs[0], status: "active", error: "旧错误", waiting: true, retrying: 2 };
    const complete = { bytes: 1000, size: 1000, complete: true, manual: true };
    const index = new Map(jobs.slice(0, 3000).map(item => [`n:${item.file.etag}`, complete]));
    index.set("n:3000", { bytes: 240, size: 1000, complete: false, manual: true });
    index.set("n:3001", { ...complete, manual: false });
    index.set("p:3002", complete);
    index.set("n:3003", { ...complete, bytes: 2000, size: 2000 });
    const restored = reconcileRestoredJobs(jobs, index);
    assert.equal(restored.filter(item => item.status === "done").length, 3000);
    assert.equal(restored.filter(item => item.status === "queued" || item.status === "active").length, 15_000);
    assert.equal(restored[0].status, "done");
    assert.equal(restored[0].bytes, 1000);
    assert.equal(restored[0].waiting, false);
    assert.equal(restored[0].error, "");
    assert.equal(restored[0].retrying, undefined);
    assert.equal(jobs[0].status, "active");
    assert.equal(restored[3000].status, "queued");
    assert.equal(restored[3000].bytes, 240);
    assert.deepEqual(restored.slice(3001, 3004).map(item => item.status), ["queued", "queued", "queued"]);
  });

  test("恢复仅修正进行中的任务，完整手动缓存可包含零字节文件", () => {
    const jobs = ["done", "paused", "error", "canceled"].map(status => job(status, "manual", status, 0));
    const index = new Map([["n:version-1", { bytes: 1000, size: 1000, complete: true, manual: true }]]);
    assert.deepEqual(reconcileRestoredJobs(jobs, index), jobs);

    const empty = { ...jobs[0].file, size: 0 };
    const cachedEmpty = { bytes: 0, size: 0, complete: true, manual: true };
    assert.equal(isCompleteManualCache(empty, cachedEmpty), true);
    assert.equal(isCompleteManualCache(empty, { ...cachedEmpty, complete: false }), false);
    assert.equal(isCompleteManualCache(empty, { ...cachedEmpty, manual: false }), false);
    assert.equal(isCompleteManualCache(empty, index.get("n:version-1")), false);
    assert.equal(isCompleteManualCache(empty), false);
  });
});

describe("媒体元数据副本", () => {
  // 播放器媒体元数据的本机副本（web/src/media-cache.ts，docs/client-cache-design.md §10）：先用副本、后台核对、变化时通知重读。
  const source = bundle("media-cache.ts", { external: ["./cache-client"] });
  const FILE = { key: "music/song.mp3", etag: "file-v1", size: 1000, content_type: "audio/mpeg" };
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));

  function harness() {
    const window = new EventTarget();
    window.setTimeout = setTimeout; window.clearTimeout = clearTimeout;
    const server = {
      info: { kind: "audio", etag: FILE.etag, revision: 1, title: "歌", embedded_lyrics: { synced: true }, embedded_subtitles: [], ffmpeg: false },
      saved: [{ path: "lyrics-1", name: "歌词", kind: "lyrics", language: null, size: 20, etag: "asset-v1", source: "metadata", id: "a1" }],
      texts: { a1: "[00:01.00]保存的歌词" }, lyrics: "[00:01.00]内置歌词", down: false, gate: null,
    };
    const calls = [];
    const media = { manual: true, text: null, writes: [],
      read: async () => ({ manual: media.manual, text: media.text }),
      write: async (_file, text) => { if (!media.manual) return false; media.text = text; media.writes.push(JSON.parse(text)); return true; } };
    const announced = [];
    window.addEventListener("tessera:media-assets-changed", event => announced.push(event.detail));
    async function fetch(input) {
      const url = new URL(input, "https://tessera.test"), route = url.pathname.replace("/api/user/v1", "");
      calls.push(route);
      if (server.gate) await server.gate;
      if (server.down) throw new TypeError("Failed to fetch");
      const json = value => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
      if (route === "/media/info") return json(server.info);
      if (route === "/preview-assets") return json(server.saved);
      if (route === "/media/asset") return new Response(server.texts[url.searchParams.get("id")]);
      if (route === "/media/lyrics") return new Response(server.lyrics);
      throw new Error(`未定义的请求 ${route}`);
    }
    const module_ = { exports: {} };
    const client = { cacheSupported: () => true, readMediaCopy: file => media.read(file), writeMediaCopy: (file, text) => media.write(file, text) };
    const require = name => { if (name === "./cache-client") return client; throw new Error(`未打包的模块 ${name}`); };
    Object.assign(module_.exports, run(source, { require, window, fetch, AbortSignal }));
    return { cache: module_.exports, server, media, calls, announced, window,
      load: () => module_.exports.mediaAssetsWithCache(FILE, new AbortController().signal) };
  }
  const lyricsOf = list => list.assets.filter(asset => asset.kind === "lyrics");
  const read = asset => asset.read(new AbortController().signal);

  test("没有手动缓存的文件照常向服务器读取，不保存副本", async () => {
    const h = harness();
    h.media.manual = false;
    const list = await h.load();
    assert.deepEqual(lyricsOf(list).map(asset => asset.name), ["歌词", "内置歌词"]);
    await settle();
    assert.equal(h.media.writes.length, 0);
  });

  test("手动缓存完成后建立副本：媒体信息、已保存的歌词与内置歌词都从本机读取", async () => {
    const h = harness();
    await h.cache.rememberMediaCopy(FILE);
    const saved = h.media.writes.at(-1);
    assert.equal(saved.info.title, "歌");
    assert.deepEqual(Object.keys(saved.texts).sort(), ["lyrics", "saved:a1"]);
    h.server.down = true;
    const list = await h.load();
    assert.equal(list.tags.title, "歌");
    const [savedLyrics, embedded] = lyricsOf(list);
    assert.equal(await read(savedLyrics), "[00:01.00]保存的歌词");
    assert.equal(await read(embedded), "[00:01.00]内置歌词");
  });

  test("有副本时不等服务器就返回；服务器上的歌词变了就更新副本并通知播放器重新读取", async () => {
    const h = harness();
    await h.cache.rememberMediaCopy(FILE);
    // 同一版本刚核对过：下一次打开不再核对。
    await h.load(); await settle();
    assert.equal(h.announced.length, 0);

    const fresh = harness();
    fresh.media.text = h.media.text;
    const gate = deferred();
    fresh.server.gate = gate.promise;
    fresh.server.saved = [{ ...fresh.server.saved[0], etag: "asset-v2" }];
    fresh.server.texts.a1 = "[00:01.00]改过的歌词";
    const list = await fresh.load();
    assert.equal(await read(lyricsOf(list)[0]), "[00:01.00]保存的歌词", "服务器回复之前先显示副本");
    gate.resolve(); fresh.server.gate = null;
    await settle();
    assert.deepEqual(fresh.announced.map(detail => detail.source), ["local-cache"]);
    assert.equal(fresh.media.writes.at(-1).texts["saved:a1"].text, "[00:01.00]改过的歌词");
    const reloaded = await fresh.load();
    assert.equal(await read(lyricsOf(reloaded)[0]), "[00:01.00]改过的歌词");
    await settle();
    assert.equal(fresh.announced.length, 1, "重新读取后不再重复通知");
  });

  test("网页里刚改过元数据时先问服务器；删除的歌词不再留在副本里", async () => {
    const h = harness();
    await h.cache.rememberMediaCopy(FILE);
    h.server.saved = [];
    h.window.dispatchEvent(new CustomEvent("tessera:media-assets-changed", { detail: { media: FILE.key } }));
    const list = await h.load();
    assert.deepEqual(lyricsOf(list).map(asset => asset.name), ["内置歌词"]);
    await settle();
    assert.deepEqual(Object.keys(h.media.writes.at(-1).texts), ["lyrics"]);
  });

  test("服务器读不到时使用副本；没有副本时照常报错", async () => {
    const h = harness();
    h.server.down = true;
    await assert.rejects(h.load(), /Failed to fetch|网络|连接/);
    h.server.down = false;
    await h.cache.rememberMediaCopy(FILE);
    h.server.down = true;
    h.window.dispatchEvent(new CustomEvent("tessera:media-assets-changed", { detail: { media: FILE.key } }));
    const list = await h.load();
    assert.equal(await read(lyricsOf(list)[1]), "[00:01.00]内置歌词");
  });

  test("文件不再是手动缓存时不再保存副本，正文照常从服务器读取", async () => {
    const h = harness();
    const list = await h.load();
    await settle();
    const writes = h.media.writes.length;
    assert.ok(writes >= 1);
    h.media.manual = false;
    h.server.info = { ...h.server.info, revision: 2 };
    h.window.dispatchEvent(new CustomEvent("tessera:media-assets-changed", { detail: { media: FILE.key } }));
    await h.load(); await settle();
    assert.equal(h.media.writes.length, writes);
    assert.equal(await read(lyricsOf(list)[1]), "[00:01.00]内置歌词");
  });
});

describe("按账号分开的本机记录", () => {
  // 播放位置、阅读位置等本机记录按账号分开（web/src/local-records.ts）。
  const { claimRecords, recordKey } = load("local-records.ts");
  const memory = data => ({ data, getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value; } });
  const KEY = "tessera:media-position";

  test("旧记录归给第一个登录的账号，之后的账号看不到", () => {
    const storage = memory({ [KEY]: JSON.stringify({ aa: 1, "3:bb": 2 }) });
    claimRecords(3, storage); claimRecords(4, storage);
    assert.deepEqual(JSON.parse(storage.data[KEY]), { "3:aa": 1, "3:bb": 2 });
    assert.notEqual(recordKey(3, "aa"), recordKey(4, "aa"));
  });

  test("已有带账号的记录时以它为准；内容损坏时不报错", () => {
    const storage = memory({ [KEY]: JSON.stringify({ "3:aa": 9, aa: 1 }), "tessera:epub-position": "{坏" });
    claimRecords(3, storage);
    assert.deepEqual(JSON.parse(storage.data[KEY]), { "3:aa": 9 });
  });
});

describe("续播进度上传", () => {
  const memory = new Map();
  global.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => void memory.set(key, String(value)), removeItem: key => void memory.delete(key) };
  global.window = Object.assign(new EventTarget(), { location: { origin: "http://localhost" } });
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
});
