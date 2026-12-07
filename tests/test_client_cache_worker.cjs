// 驱动实际 Service Worker 的 fetch/message 事件；只替换持久存储与服务端，流和加密使用原生实现。
// 运行：node --test tests/test_client_cache_worker.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { buildSync, transformSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));

const bundled = buildSync({ entryPoints: [path.join(__dirname, "../web/src/cache-store.ts")], bundle: true, write: false, format: "cjs", platform: "neutral", target: "es2022" });
const module_ = { exports: {} };
new Function("module", "exports", bundled.outputFiles[0].text)(module_, module_.exports);
const store = module_.exports;
// 测试把手动缓存的段缩小为 4 个块，并默认每个账号 2 路读取（并行 1 段、每步 2 段 = 8 个块），便于构造部分缓存的场景。
const original = fs.readFileSync(process.env.TESSERA_CACHE_WORKER_SOURCE || path.join(__dirname, "../web/src/sw/cache-worker.ts"), "utf8");
const source = original.replace("const SEGMENT_BLOCKS = 16;", "const SEGMENT_BLOCKS = 4;");
if (source === original && !process.env.TESSERA_CACHE_WORKER_SOURCE) throw new Error("cache worker segment size changed; update the test hook");
const worker = transformSync(source.replace(/import\s*\{([^}]+)\}\s*from "\.\.\/cache-store";/, (_, names) =>
  `const {${names.split(",").filter(name => !name.trim().startsWith("type ")).join(",")}} = testStore;`), { loader: "ts", target: "es2022" }).code;
const ORIGIN = "https://cache.test";
const SECRET = ".tgdrive/private/secret.bin";
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const bytes = size => { const data = Buffer.alloc(size); for (let index = 0; index < size; index++) data[index] = index % 251; return data; };

function harness(t, fixtures = { "file.bin": bytes(3 * store.BLOCK + 137), [SECRET]: bytes(65536) }) {
  const entries = new Map(), blocks = new Map(), listeners = new Map(), timers = new Set();
  const files = new Map(Object.entries(fixtures).map(([name, data], index) => [name, { data, etag: `version-${index}`, valid: true }]));
  const state = { clock: 0, authenticated: true, unlocked: true, key: new Uint8Array(32).fill(1), privateKey: new Uint8Array(32).fill(2), keysHook: null, originHook: null, taskHook: null, clients: [] };
  const preferences = { enabled: true, maxMiB: 1024, video: true, private: true, privateMaxMiB: 256 };
  const policy = { enabled: true, private_enabled: true, private_ttl_days: 7 };
  const tasks = new Map();
  const requests = [];
  const keyBatches = [];
  // 浏览器对媒体元素发出的 no-cors 请求只保留它自己带的 Range；脚本改写的 Range 会被丢掉，服务端返回整个文件。
  const pageRanges = new Map();
  const clone = value => value === undefined ? undefined : structuredClone(value);
  let entryScans = 0;
  const usage = store.createCacheUsage(async () => memory.listEntries());
  const memory = {
    ...store,
    deviceId: async () => "device-aaaaaaaaaaaaaaaaaaaa",
    readSettings: async () => ({ ...preferences }),
    // 本地缓存目录：state.store 为 "idb"（默认）、"dir"（已授权的目录）或 null（配置了目录但未授权）。
    directoryRoot: async () => state.store === "dir" ? {} : null,
    preferredStore: async () => state.store === undefined ? "idb" : state.store,
    readDirectory: async () => state.store === undefined || state.store === "idb" ? undefined : { name: "Cache" },
    forgetDirectory: () => undefined,
    sweepDirectory: async () => 0,
    setMeta: async () => undefined,
    cacheUsage: usage.read,
    getEntry: async key => clone(entries.get(key)),
    ensureEntry: async entry => {
      if (!entries.has(entry.key)) entries.set(entry.key, clone(entry));
      const saved = entries.get(entry.key);
      usage.save(saved);
      return clone(saved);
    },
    getBlock: async (key, index) => clone(blocks.get(`${key}/${index}`)),
    createBlockReader: (key, location) => index => memory.getBlock(key, index, location),
    listEntries: async (ns, tier) => {
      entryScans++;
      return [...entries.values()].filter(entry => (!ns || entry.ns === ns) && (!tier || entry.tier === tier)).map(clone);
    },
    putEntry: async entry => { entries.set(entry.key, clone(entry)); usage.save(entry); },
    // 与 cache-store 一致：删除内容条目时一并删除它的媒体元数据副本。
    deleteEntries: async keys => {
      keys = [...new Set(keys.flatMap(key => key.endsWith(store.MEDIA_SUFFIX) ? [key] : [key, store.attachmentOf(key)]))];
      for (const key of keys) {
        entries.delete(key);
        for (const block of blocks.keys()) if (block.startsWith(key + "/")) blocks.delete(block);
      }
      usage.remove(keys);
    },
    touchEntry: async (key, accessed) => { if (entries.has(key)) entries.get(key).accessed = accessed; },
    updateEntryInfo: async (key, info, manual) => {
      const entry = entries.get(key);
      if (!entry) throw new Error("缓存已被清理");
      entry.info = clone(info);
      if (manual !== undefined) entry.manual = manual;
      usage.save(entry);
    },
    setManualFlags: async flags => {
      for (const [key, manual] of flags) {
        const entry = entries.get(key);
        if (entry && entry.manual === undefined) { entry.manual = manual; usage.save(entry); }
      }
    },
    evict: async (items, target, keep) => {
      let total = items.reduce((sum, entry) => sum + entry.bytes, 0);
      const victims = [];
      for (const entry of [...items].sort((a, b) => Number(Boolean(a.manual)) - Number(Boolean(b.manual)) || a.accessed - b.accessed)) {
        if (total <= target) break;
        if (keep?.(entry)) continue;
        victims.push(entry.key); total -= entry.bytes;
      }
      await memory.deleteEntries(victims); return victims;
    },
    putBlock: async (key, index, sealed, length) => {
      const entry = entries.get(key);
      if (!entry) return null;
      if (!entry.blocks.includes(index)) { entry.blocks.push(index); entry.blocks.sort((a, b) => a - b); entry.bytes += length; }
      blocks.set(`${key}/${index}`, clone(sealed));
      usage.save(entry);
      return clone(entry);
    },
  };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  async function privateKeys(etags) {
    const keys = {};
    for (const etag of etags) {
      const valid = [...files].some(([name, file]) => name.startsWith(".tgdrive/private/") && file.valid && file.etag === etag);
      keys[etag] = valid ? { id: "server-id", key: store.b64u(await store.hmac(state.privateKey, etag)) } : null;
    }
    return keys;
  }
  async function fetchMock(input, init) {
    const request = new Request(typeof input === "string" ? new URL(input, ORIGIN) : input, init);
    const url = new URL(request.url), route = url.pathname;
    requests.push(request);
    if (!state.authenticated) return json({}, 401);
    if (route === "/api/user/v1/cache/tasks") {
      if (!state.unlocked || request.headers.get("x-csrf-token") !== "csrf" || !policy.enabled || !policy.private_enabled) return json({}, 403);
      const body = await request.json();
      tasks.set(body.id, { paths: body.paths, identity: store.b64u(state.privateKey) });
      await state.taskHook?.();
      return json({ namespace: "user-namespace", bucket_id: 7, key: store.b64u(state.privateKey) }, 201);
    }
    if (route.startsWith("/api/user/v1/cache/tasks/")) {
      const task = tasks.get(request.headers.get("x-tessera-cache-task"));
      if (route.endsWith("/release")) { tasks.delete(request.headers.get("x-tessera-cache-task")); return json({ ok: true }); }
      if (!task || task.identity !== store.b64u(state.privateKey) || !policy.enabled || !policy.private_enabled) return json({}, 403);
      const body = request.method === "POST" ? await request.json() : {};
      const selected = body.path || url.searchParams.get("path") || url.searchParams.get("prefix");
      if (!task.paths.some(path => selected === path || path.endsWith("/") && selected?.startsWith(path))) return json({}, 403);
      if (route.endsWith("/keys")) {
        const file = files.get(body.path);
        return file?.valid && file.etag === body.etag ? json({ key: store.b64u(await store.hmac(state.privateKey, body.etag)) }) : json({}, 400);
      }
      if (route.endsWith("/list")) return json({ objects: [...files].filter(([path]) => path.startsWith(selected))
        .map(([key, file]) => ({ key, etag: file.etag, size: file.data.length, content_type: "application/octet-stream" })), common_prefixes: [], next_cursor: null });
    }
    // 本机缓存按每个账号的读取路数决定并行段数（服务器保留一路给播放）。
    if (route === "/api/user/v1/upload-config") return json({ part_concurrency: 4, file_concurrency: 2, read_concurrency: state.reads ?? 2 });
    if (route === "/api/user/v1/cache/session") return json({ namespace: "user-namespace", bucket_id: 7, key: store.b64u(state.key), policy });
    if (route === "/api/user/v1/cache/check") return json({ valid: [...files.values()].filter(file => file.valid).map(file => file.etag) });
    if (route === "/api/user/v1/private/cache/session") {
      if (!state.unlocked) return json({}, 423);
      const result = { namespace: "user-namespace", key: store.b64u(state.privateKey) };
      if (state.keysInSession) {
        const { etags } = await request.clone().json();
        if (etags) {
          result.keys = await privateKeys(etags);
          await state.privateSessionHook?.();
        }
      }
      return json(result);
    }
    if (route === "/api/user/v1/private/cache/keys") {
      if (!state.unlocked) return json({}, 423);
      const body = await request.json();
      keyBatches.push(body.etags);
      const keys = await privateKeys(body.etags);
      return state.keysHook ? await state.keysHook(request, body, keys) : json({ keys });
    }
    if (route.endsWith("/content")) {
      if (route.includes("/private/") && !state.unlocked) return json({}, 423);
      const file = files.get(url.searchParams.get("path"));
      if (!file?.valid) return json({}, 404);
      const custom = await state.originHook?.(request, file);
      if (custom) return custom;
      const headers = { "Content-Type": file.type || "image/png", "Content-Length": String(file.data.length), ETag: `"${file.etag}"` };
      if (request.method === "HEAD" || !file.data.length) return new Response(null, { headers });
      const sent = request.headers.get("range");
      const dropped = request.mode === "no-cors" && sent !== (pageRanges.get(request.url) ?? null);
      const range = dropped ? null : store.parseRange(sent);
      const span = store.resolveRange(range ?? null, file.data.length);
      if (!span) return new Response(null, { status: 416 });
      return new Response(file.data.subarray(span.start, span.end + 1), {
        status: range ? 206 : 200,
        headers: { ...headers, "Content-Length": String(span.end - span.start + 1),
          ...(range ? { "Content-Range": `bytes ${span.start}-${span.end}/${file.data.length}` } : {}) },
      });
    }
    throw new Error(`未定义的测试请求：${route}`);
  }
  const context = vm.createContext({
    testStore: new Proxy(memory, { get: (target, key) => typeof target[key] === "function" ? (...args) => memory[key](...args) : target[key] }),
    fetch: fetchMock, crypto, TextEncoder, TextDecoder, Request, Response, Headers, ReadableStream, AbortController, DOMException, URL, URLSearchParams, MessageChannel,
    navigator: { userAgent: "Chrome", storage: { estimate: async () => {
      state.estimateHook?.();
      return state.quota ? { quota: state.quota, usage: 0 } : {};
    } } },
    Date: class extends Date { static now() { return Date.now() + state.clock; } },
    setTimeout(callback, delay) { const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay); timers.add(timer); if (delay > 1000) timer.unref(); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
    setInterval(callback, delay) { const timer = setInterval(callback, delay); timer.unref(); return timer; },
    clearInterval(timer) { clearInterval(timer); },
    self: { location: { origin: ORIGIN }, addEventListener: (type, callback) => listeners.set(type, callback), clients: { matchAll: async () => state.clients, get: async id => state.closed?.has(id) ? undefined : { id } } },
  });
  vm.runInContext(worker, context);
  const h = {
    state, files, entries, blocks, requests, keyBatches, memory, policy, preferences,
    url(name, options = {}) {
      const secret = name.startsWith(".tgdrive/private/");
      const params = new URLSearchParams({ path: name, v: options.version || files.get(name).etag, bucket_id: "7", ...(secret ? { access: options.access || "grant" } : {}) });
      if (options.download) params.set("download", "1");
      return ORIGIN + "/api/user/v1" + (secret ? "/private" : "") + "/content?" + params;
    },
    async request(name, options = {}) {
      let response;
      const request = new Request(h.url(name, options), { headers: options.range ? { Range: options.range } : {}, signal: options.signal, ...(options.media ? { mode: "no-cors" } : {}) });
      if (options.media) pageRanges.set(request.url, options.range ?? null);
      listeners.get("fetch")({ request, respondWith: value => { response = value; } });
      return response ? await response : fetchMock(request);
    },
    async read(name, options) { const response = await h.request(name, options); return { response, data: Buffer.from(await response.arrayBuffer()) }; },
    async message(type, extra = {}) {
      const work = [];
      listeners.get("message")({ data: { type, ...extra }, ports: [], waitUntil: promise => work.push(promise) });
      await Promise.all(work);
    },
    async ask(type, extra = {}, owner = "page-A", onProgress) {
      const work = []; let result;
      listeners.get("message")({ data: { type, ...extra }, source: { id: owner }, ports: [{ postMessage: value => {
        if (value.progress) onProgress?.(value.progress); else result = value;
      } }], waitUntil: promise => work.push(promise) });
      await Promise.all(work);
      if (!result?.ok) throw new Error(result?.error || "没有响应");
      return result.value;
    },
    async dispatchFetch(event) { listeners.get("fetch")(event); },
    /** 页面发来的单向消息（不等回复），带发送页面的标识。 */
    notify(type, extra = {}, owner = "page-A") { listeners.get("message")({ data: { type, ...extra }, source: { id: owner }, ports: [], waitUntil: () => undefined }); },
    origins: () => requests.filter(request => new URL(request.url).pathname.endsWith("/content")),
    keyRequests: () => requests.filter(request => new URL(request.url).pathname.endsWith("/cache/keys")),
    entryScans: () => entryScans,
  };
  t.after(async () => { await h.message("tessera-cache:logout"); for (const timer of timers) clearTimeout(timer); });
  return h;
}

test("未同步授权期限时逐次验权，删除版本后清理本地条目", async t => {
  const h = harness(t);
  assert.deepEqual((await h.read(SECRET)).data, h.files.get(SECRET).data);
  assert.equal((await h.read(SECRET)).response.headers.get("X-Tessera-Cache"), "hit");
  assert.equal(h.keyRequests().length, 2);
  h.files.get(SECRET).valid = false;
  assert.equal((await h.read(SECRET)).response.status, 404);
  assert.equal([...h.entries.values()].filter(entry => entry.tier === "p").length, 0);
});

test("私密原图冷读合并会话与当前版本密钥，预查相邻版本后从本机直接读取", async t => {
  const other = ".tgdrive/private/next.png";
  const h = harness(t, { [SECRET]: bytes(90_000), [other]: bytes(60_000) });
  for (const path of [SECRET, other]) await h.read(path);
  const before = h.requests.length, origins = h.origins().length;
  await h.message("tessera-cache:logout");
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  h.state.keysInSession = true;
  const first = await h.read(SECRET);
  assert.deepEqual(first.data, h.files.get(SECRET).data);
  assert.equal(first.response.headers.get("X-Tessera-Cache"), "hit");
  const cold = h.requests.slice(before);
  assert.deepEqual(cold.map(request => new URL(request.url).pathname), ["/api/user/v1/private/cache/session"]);
  assert.deepEqual(await cold[0].json(), { device: "device-aaaaaaaaaaaaaaaaaaaa", etags: [h.files.get(SECRET).etag] });
  await h.ask("tessera-cache:prepare-private-keys", { access: "grant", etags: [h.files.get(other).etag] });
  const warmed = h.requests.length;
  const second = await h.read(other);
  assert.equal(second.response.headers.get("X-Tessera-Cache"), "hit");
  assert.deepEqual(second.data, h.files.get(other).data);
  assert.equal(h.requests.length, warmed);
  assert.equal(h.origins().length, origins);
});

test("私密图册按接口上限准备密钥，复用已有版本并在锁定后停止", async t => {
  const count = store.PRIVATE_CACHE_KEY_BATCH;
  const fixtures = Object.fromEntries(Array.from({ length: count + 1 }, (_, index) => [`.tgdrive/private/${index}.png`, bytes(1)]));
  const h = harness(t, fixtures);
  const versions = [...h.files.values()].map(file => file.etag);
  const access = "grant";
  await h.message("tessera-cache:access", { access, expires: Date.now() + 300_000 });
  const prepare = etags => h.ask("tessera-cache:prepare-private-keys", { access, etags });
  await assert.rejects(prepare(versions), /500/);
  await prepare(versions.slice(0, count));
  await prepare(versions.slice(count));
  assert.deepEqual(h.keyBatches, [versions.slice(0, count), versions.slice(count)]);
  await prepare([versions[0], versions[0], versions[count]]);
  await h.message("tessera-cache:access", { access: "" });
  await prepare([versions[0]]);
  assert.equal(h.keyBatches.length, 2);
  assert.equal(h.origins().length, 0);
  assert.equal(h.entries.size, 0);
});

test("锁定期间迟到的合并密钥回复不会交付已缓存的图像", { timeout: 3000 }, async t => {
  const h = harness(t);
  await h.read(SECRET);
  await h.message("tessera-cache:logout");
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  h.state.keysInSession = true;
  const started = deferred(), unblock = deferred();
  h.state.privateSessionHook = async () => { started.resolve(); await unblock.promise; };
  const reading = h.read(SECRET);
  await started.promise;
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  unblock.resolve();
  const { response } = await reading;
  assert.equal(response.status, 423);
  assert.equal(response.headers.get("X-Tessera-Cache"), null);
});

test("未同步授权期限时，服务端锁定仍阻止私密缓存读取", async t => {
  const h = harness(t);
  await h.read(SECRET);
  h.state.unlocked = false;
  const { response } = await h.read(SECRET);
  assert.equal(response.status, 423);
  assert.equal(response.headers.get("X-Tessera-Cache"), null);
  h.state.unlocked = true;
  await h.message("tessera-cache:access", { access: "new-grant" });
  const resumed = await h.read(SECRET, { access: "new-grant" });
  assert.equal(resumed.response.headers.get("X-Tessera-Cache"), "hit");
  assert.deepEqual(resumed.data, h.files.get(SECRET).data);
});

test("未同步授权期限时只合并并发验权，不复用已结束批次", async t => {
  const h = harness(t);
  const first = await Promise.all([h.read(SECRET), h.read(SECRET)]);
  assert.ok(first.every(item => item.response.status === 200));
  assert.equal(h.keyRequests().length, 1);
  await h.read(SECRET);
  assert.equal(h.keyRequests().length, 2);
});

test("有效私密授权期间，多次跳转视频进度和授权续期只获取一次版本密钥", async t => {
  const h = harness(t, { [SECRET]: bytes(3 * store.BLOCK + 137) });
  h.files.get(SECRET).type = "video/mp4";
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  await h.read(SECRET, { media: true });
  const origins = h.origins().length;
  for (const start of [store.BLOCK + 17, 0, 2 * store.BLOCK + 33]) {
    h.state.clock += 60_000;
    await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + h.state.clock + 300_000 });
    const { response, data } = await h.read(SECRET, { media: true, range: `bytes=${start}-${start + 99}` });
    assert.equal(response.headers.get("X-Tessera-Cache"), "hit");
    assert.deepEqual(data, h.files.get(SECRET).data.subarray(start, start + 100));
  }
  assert.equal(h.keyRequests().length, 1);
  assert.equal(h.requests.filter(request => new URL(request.url).pathname === "/api/user/v1/private/cache/session").length, 1);
  assert.equal(h.origins().length, origins);
});

test("Worker 重启后向页面恢复有效授权，后续读取复用密钥", async t => {
  const h = harness(t);
  h.state.clients = [{ postMessage(_message, ports) { ports[0].postMessage({ access: "grant", expires: Date.now() + 300_000 }); ports[0].close(); } }];
  await h.read(SECRET);
  assert.equal((await h.read(SECRET)).response.headers.get("X-Tessera-Cache"), "hit");
  assert.equal(h.keyRequests().length, 1);
});

test("已复用的私密密钥在锁定、退出、重置、授权替换或到期后失效", async t => {
  for (const revoke of ["lock", "logout", "reset", "replace", "expire"]) await t.test(revoke, async t => {
    const h = harness(t);
    await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
    await h.read(SECRET);
    await h.read(SECRET);
    assert.equal(h.keyRequests().length, 1);
    h.state.unlocked = false;
    if (revoke === "lock") await h.message("tessera-cache:access", { access: "" });
    else if (revoke === "logout") { h.state.authenticated = false; await h.message("tessera-cache:logout"); }
    else if (revoke === "reset") await h.ask("tessera-cache:reset");
    else if (revoke === "replace") await h.message("tessera-cache:access", { access: "new-grant", expires: Date.now() + 300_000 });
    else h.state.clock += 300_001;
    const { response } = await h.read(SECRET);
    assert.equal(response.status, revoke === "logout" ? 401 : 423);
    assert.equal(response.headers.get("X-Tessera-Cache"), null);
  });
});

test("文件变更通知使私密版本重新验权，已删除文件不能命中旧密钥", async t => {
  const h = harness(t);
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  await h.read(SECRET);
  h.files.get(SECRET).valid = false;
  await h.message("tessera-cache:nudge");
  assert.equal((await h.read(SECRET)).response.status, 404);
  assert.equal(h.keyRequests().length, 2);
  assert.equal(h.entries.size, 0);
});

test("获取私密密钥失败不留在复用缓存中，恢复后可重新获取", async t => {
  const h = harness(t);
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  h.state.keysHook = async () => { throw new TypeError("network unavailable"); };
  await h.read(SECRET);
  h.state.keysHook = null;
  await h.read(SECRET);
  assert.equal((await h.read(SECRET)).response.headers.get("X-Tessera-Cache"), "hit");
  assert.equal(h.keyRequests().length, 2);
});

test("锁定期间返回的旧私密密钥不能重新恢复缓存上下文", { timeout: 3000 }, async t => {
  const h = harness(t), entered = deferred(), release = deferred();
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  h.state.keysHook = async (_request, _body, keys) => { entered.resolve(); await release.promise; return new Response(JSON.stringify({ keys })); };
  const reading = h.read(SECRET);
  await entered.promise;
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  release.resolve();
  assert.equal((await reading).response.status, 423);
  assert.equal(h.entries.size, 0);
});

test("私密缓存尚未交付时收到锁定通知，立即取消旧读取", { timeout: 3000 }, async t => {
  const h = harness(t), entered = deferred(), release = deferred();
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  await h.read(SECRET);
  const getEntry = h.memory.getEntry;
  h.memory.getEntry = async key => { const entry = await getEntry(key); entered.resolve(); await release.promise; return entry; };
  const reading = h.read(SECRET);
  await entered.promise;
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  release.resolve();
  await assert.rejects(reading, { name: "AbortError" });
});

test("密钥接口返回 401 时撤销所有内存上下文，但保留本地密文", async t => {
  const h = harness(t);
  await h.read("file.bin");
  h.state.keysHook = async () => { h.state.authenticated = false; return new Response("{}", { status: 401 }); };
  assert.equal((await h.read(SECRET)).response.status, 401);
  assert.equal((await h.read("file.bin")).response.status, 401);
  assert.equal(h.entries.size, 1);
  assert.ok([...h.entries.values()][0].blocks.length > 0);
});

test("缓存纪元或密码更换后，重新取得上下文会使用新条目密钥", async t => {
  const h = harness(t);
  await h.read("file.bin");
  const old = [...h.entries.values()][0];
  const oldBase = await store.hkdf(h.state.key, "entry|" + h.files.get("file.bin").etag);
  const oldKey = await store.aesKey(await store.hkdf(oldBase, "key|" + h.files.get("file.bin").etag));
  h.state.key = new Uint8Array(32).fill(3);
  h.state.clock += 11 * 60_000;
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
  const current = [...h.entries.values()].find(entry => entry.key !== old.key);
  assert.ok(current, "新纪元必须生成不同的条目编号");
  await assert.rejects(store.open(oldKey, h.blocks.get(current.key + "/0"), store.blockAad(current, 0)));
});

for (const index of [0, 1]) test(`第 ${index} 块损坏后，从未交付的位置自动回源`, async t => {
  const h = harness(t);
  await h.read("file.bin");
  const entry = [...h.entries.values()][0], key = `${entry.key}/${index}`;
  new Uint8Array(h.blocks.get(key))[20] ^= 1;
  const before = h.origins().length;
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
  const recovery = h.origins().slice(before);
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].headers.get("Range"), `bytes=${index * store.BLOCK}-${h.files.get("file.bin").data.length - 1}`);
  assert.equal(h.entries.size, 0);
});

test("缓存块存储读取失败时也能连续回源", async t => {
  const h = harness(t);
  await h.read("file.bin");
  h.memory.getBlock = async () => { throw new Error("IndexedDB 不可用"); };
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
});

test("取消首次响应时立即中止停顿的上游读取", { timeout: 3000 }, async t => {
  const h = harness(t), stalled = deferred();
  let upstreamSignal;
  h.state.originHook = async (request, file) => {
    upstreamSignal = request.signal;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(file.data.subarray(0, 65536));
        request.signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
      },
      pull() { stalled.resolve(); },
    });
    return new Response(body, { headers: { "Content-Type": "image/png", "Content-Length": String(file.data.length), ETag: `"${file.etag}"` } });
  };
  const response = await h.request("file.bin"), reader = response.body.getReader();
  await reader.read();
  await stalled.promise;
  await new Promise(resolve => setImmediate(resolve));
  const canceled = reader.cancel();
  assert.equal(upstreamSignal.aborted, true);
  await canceled;
});

test("旧 ETag 的 Range 降级保留原始字节范围", async t => {
  const h = harness(t);
  const { response, data } = await h.read("file.bin", { version: "old-version", range: "bytes=1234-2345" });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("Content-Range"), `bytes 1234-2345/${h.files.get("file.bin").data.length}`);
  assert.deepEqual(data, h.files.get("file.bin").data.subarray(1234, 2346));
  assert.equal(h.origins().at(-1).headers.get("Range"), "bytes=1234-2345");
  assert.equal(h.origins()[0].signal.aborted, true);
});

test("稀疏缓存和回源缺口仍然组成完整内容", async t => {
  const h = harness(t);
  await h.read("file.bin", { range: `bytes=0-${store.BLOCK - 1}` });
  await h.read("file.bin", { range: `bytes=${2 * store.BLOCK}-${3 * store.BLOCK - 1}` });
  const before = h.origins().length;
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
  assert.equal(h.origins().length - before, 2);
});

test("手动缓存任意类型，取消后按已提交字节续传，完整下载命中本机", async t => {
  const h = harness(t, { "data.zip": bytes(9 * store.BLOCK + 137) });
  h.files.get("data.zip").type = "application/zip";
  const url = h.url("data.zip");
  await h.read("data.zip");
  assert.equal(h.entries.size, 0, "普通文件读取不自动启动整文件缓存");
  const start = await h.ask("tessera-cache:start", { id: "first", url });
  assert.equal(start.bytes, 0);
  const progress = [];
  const first = await h.ask("tessera-cache:step", { id: "first" }, "page-A", state => {
    assert.equal(state.bytes, [...h.entries.values()][0].bytes, "必须先提交事务，再报告进度");
    progress.push(state.bytes);
  });
  assert.equal(first.bytes, 8 * store.BLOCK);
  assert.equal(first.complete, false);
  assert.equal(progress.length, 8);
  await h.ask("tessera-cache:cancel", { id: "first" });
  const beforeDownload = h.origins().length;
  await h.read("data.zip", { download: true });
  assert.equal(h.origins().length, beforeDownload + 1, "未完成的下载仍走原有网络通道");
  assert.equal([...h.entries.values()][0].bytes, first.bytes);
  const resumed = await h.ask("tessera-cache:start", { id: "resume", url });
  assert.equal(resumed.bytes, first.bytes);
  const end = await h.ask("tessera-cache:step", { id: "resume" });
  assert.equal(end.complete, true);
  const before = h.origins().length;
  assert.deepEqual((await h.read("data.zip")).data, h.files.get("data.zip").data);
  const downloaded = await h.read("data.zip", { download: true });
  assert.deepEqual(downloaded.data, h.files.get("data.zip").data);
  assert.match(downloaded.response.headers.get("content-disposition"), /^attachment/);
  assert.equal(h.origins().length, before);
});

test("手动补全复用自动缓存的稀疏块，不重复回源", async t => {
  const h = harness(t);
  await h.read("file.bin", { range: `bytes=${store.BLOCK}-${2 * store.BLOCK - 1}` });
  const start = await h.ask("tessera-cache:start", { id: "fill", url: h.url("file.bin") });
  assert.equal(start.bytes, store.BLOCK);
  while (!(await h.ask("tessera-cache:step", { id: "fill" })).complete) { /* 每次补一段缺口 */ }
  const reads = h.origins().filter(request => request.method === "GET").map(request => request.headers.get("range"));
  assert.deepEqual(reads, [`bytes=${store.BLOCK}-${2 * store.BLOCK - 1}`, `bytes=0-${store.BLOCK - 1}`, `bytes=${2 * store.BLOCK}-${h.files.get("file.bin").data.length - 1}`]);
});

for (const tier of ["normal", "private"]) test(`手动缓存预检拒绝超过设备${tier === "normal" ? "普通层" : "私密层"}上限的文件`, async t => {
  const h = harness(t, { "file.bin": bytes(3 * store.BLOCK + 137), [SECRET]: bytes(2 * store.BLOCK) });
  if (tier === "normal") h.preferences.maxMiB = 1; else h.preferences.privateMaxMiB = 1;
  const name = tier === "normal" ? "file.bin" : SECRET;
  await assert.rejects(h.ask("tessera-cache:start", { id: "oversize", url: h.url(name) }), /超过本机缓存上限/);
  assert.equal(h.origins().filter(request => request.method === "GET").length, 0);
  assert.equal(h.entries.size, 0);
});

async function cacheFully(h, id, name) {
  await h.ask("tessera-cache:start", { id, url: h.url(name) });
  while (!(await h.ask("tessera-cache:step", { id })).complete) { /* 逐段补全 */ }
}

test("手动缓存优先：空间不够时先移除最久未用的自动缓存，保留其他手动缓存", async t => {
  const h = harness(t, { "a.bin": bytes(3 * store.BLOCK), "b.bin": bytes(3 * store.BLOCK), "c.bin": bytes(3 * store.BLOCK) });
  h.preferences.maxMiB = 7;
  await cacheFully(h, "a", "a.bin");
  await h.read("b.bin");
  assert.equal([...h.entries.values()].filter(entry => !entry.manual).length, 1);
  await cacheFully(h, "c", "c.bin");
  const left = [...h.entries.values()];
  assert.equal(left.length, 2);
  assert.ok(left.every(entry => entry.manual));
});

test("手动缓存已占满上限时直接提示用户处理，不删除其他手动缓存", async t => {
  const h = harness(t, { "a.bin": bytes(3 * store.BLOCK), "b.bin": bytes(3 * store.BLOCK), "c.bin": bytes(3 * store.BLOCK) });
  h.preferences.maxMiB = 7;
  await cacheFully(h, "a", "a.bin");
  await cacheFully(h, "b", "b.bin");
  await assert.rejects(h.ask("tessera-cache:start", { id: "c", url: h.url("c.bin") }), /已手动缓存/);
  assert.equal([...h.entries.values()].filter(entry => entry.manual && entry.blocks.length === 3).length, 2);
});

test("批量小文件不逐个扫描缓存索引，并发预留不会重复占用空间", async t => {
  const data = bytes(store.BLOCK / 4);
  const h = harness(t, Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`${index}.bin`, data])));
  h.preferences.maxMiB = 1;
  for (let index = 0; index < 3; index++) await cacheFully(h, String(index), `${index}.bin`);
  assert.equal(h.entryScans(), 1);
  const open = await Promise.all([3, 4].map(index => h.ask("tessera-cache:start", { id: String(index), url: h.url(`${index}.bin`) })));
  assert.equal(open.filter(result => result.busy).length, 1);
  const accepted = open[0].busy ? "4" : "3";
  assert.equal((await h.ask("tessera-cache:step", { id: accepted })).complete, true);
  assert.equal(h.entryScans(), 1);
  await assert.rejects(h.ask("tessera-cache:start", { id: "5", url: h.url("5.bin") }), /已手动缓存/);
  assert.equal(h.entryScans(), 1);
});

test("初始化容量汇总期间的条目修改与删除不会重复计算或漏算", async () => {
  const records = deferred();
  const tracker = store.createCacheUsage(() => records.promise);
  const usage = tracker.read();
  const record = { key: "image", ns: "current", tier: "n", bytes: 10, manual: false };
  const deleted = { ...record, key: "gone", bytes: 5 };
  const other = { ...record, key: "other", ns: "other", bytes: 7 };
  tracker.save({ ...record, bytes: 15, manual: true });
  tracker.remove([deleted.key]);
  records.resolve([record, deleted, other]);
  const values = await usage;
  assert.deepEqual(values.tier("current", "n"), { bytes: 15, manual: 15 });
  assert.equal(values.others("current"), 7);
  tracker.remove([record.key]);
  assert.deepEqual(values.tier("current", "n"), { bytes: 0, manual: 0 });
});

test("设置的容量超过浏览器配额时按配额生效", async t => {
  const h = harness(t, { "a.bin": bytes(3 * store.BLOCK) });
  h.preferences.maxMiB = 512000;
  h.state.quota = 2 * store.BLOCK;
  await assert.rejects(h.ask("tessera-cache:start", { id: "a", url: h.url("a.bin") }), /超过本机缓存上限 2 MB/);
  assert.equal(h.entries.size, 0);
});

test("本地缓存目录：新条目写入目录且容量不受浏览器配额限制", async t => {
  const h = harness(t, { "a.bin": bytes(3 * store.BLOCK) });
  h.state.store = "dir";
  h.state.quota = 2 * store.BLOCK;
  await cacheFully(h, "a", "a.bin");
  const [entry] = [...h.entries.values()];
  assert.equal(entry.store, "dir");
  assert.equal(entry.blocks.length, 3);
});

test("本地缓存目录未授权时不自动缓存，手动缓存提示重新授权", async t => {
  const h = harness(t);
  h.state.store = null;
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
  assert.equal(h.entries.size, 0);
  await assert.rejects(h.ask("tessera-cache:start", { id: "m", url: h.url("file.bin") }), /重新授权/);
});

test("配额写入失败会报错并保留已提交块，不误报完成", async t => {
  const h = harness(t), original = h.memory.putBlock;
  await h.ask("tessera-cache:start", { id: "quota", url: h.url("file.bin") });
  h.memory.putBlock = async (...args) => { if (args[1] === 1) throw new DOMException("disk full", "QuotaExceededError"); return original(...args); };
  await assert.rejects(h.ask("tessera-cache:step", { id: "quota" }), /存储空间不足/);
  assert.equal([...h.entries.values()][0].bytes, store.BLOCK);
  h.memory.putBlock = original;
  assert.equal((await h.ask("tessera-cache:start", { id: "retry", url: h.url("file.bin") })).bytes, store.BLOCK);
  assert.equal((await h.ask("tessera-cache:step", { id: "retry" })).complete, true);
});

test("取消手动缓存立即中止回源，已提交块可以继续使用", { timeout: 3000 }, async t => {
  const h = harness(t); let upstream;
  await h.ask("tessera-cache:start", { id: "cancel", url: h.url("file.bin") });
  h.state.originHook = async (request, file) => {
    upstream = request.signal;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(file.data.subarray(0, store.BLOCK));
      request.signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
    } }), { status: 206, headers: { "Content-Range": `bytes 0-${file.data.length - 1}/${file.data.length}`, ETag: `"${file.etag}"` } });
  };
  await assert.rejects(h.ask("tessera-cache:step", { id: "cancel" }, "page-A", () => { void h.ask("tessera-cache:cancel", { id: "cancel" }); }), /AbortError/);
  assert.equal(upstream.aborted, true);
  assert.equal([...h.entries.values()][0].bytes, store.BLOCK);
});

test("多个页面共享缓存名额，其他页面不能操作当前任务", async t => {
  const h = harness(t), url = h.url("file.bin");
  await h.ask("tessera-cache:start", { id: "a", url });
  assert.equal((await h.ask("tessera-cache:start", { id: "b", url }, "page-B")).busy, true);
  await h.ask("tessera-cache:cancel", { id: "a" }, "page-B");
  await assert.rejects(h.ask("tessera-cache:step", { id: "a" }, "page-B"), /任务已停止/);
  assert.equal((await h.ask("tessera-cache:step", { id: "a" })).complete, true);
  assert.equal((await h.ask("tessera-cache:start", { id: "b", url }, "page-B")).complete, true);
  assert.equal(h.origins().filter(request => request.method === "GET").length, 1);
});

test("手动缓存文件并发在标签页之间共享，调低时已启动的任务继续", async t => {
  const names = ["a.bin", "b.bin", "c.bin", "d.bin"];
  const h = harness(t, Object.fromEntries(names.map(name => [name, bytes(200)])));
  const start = (name, owner) => h.ask("tessera-cache:start", { id: name, url: h.url(name) }, owner);
  const notices = [];
  h.state.clients = [{ id: "page-B", postMessage: value => notices.push(value.type) }];
  h.preferences.manualFiles = 2;
  assert.equal((await h.ask("tessera-cache:read-settings")).manualFiles, 2);
  assert.equal((await start("a.bin", "page-A")).busy, false);
  assert.equal((await start("b.bin", "page-B")).busy, false);
  assert.equal((await start("c.bin", "page-A")).busy, true);

  h.preferences.manualFiles = 1;
  await h.ask("tessera-cache:concurrency", {}, "page-A");
  assert.ok(notices.includes("tessera-cache:settings-changed"));
  assert.equal((await h.ask("tessera-cache:step", { id: "a.bin" }, "page-A")).complete, true);
  assert.equal((await start("c.bin", "page-A")).busy, true);
  assert.equal((await h.ask("tessera-cache:step", { id: "b.bin" }, "page-B")).complete, true);
  assert.equal((await start("c.bin", "page-A")).busy, false);
  assert.equal((await start("d.bin", "page-B")).busy, true);
});

test("页面关闭或刷新后遗留的手动任务不再占着文件，新页面可以接手", async t => {
  const h = harness(t, { "file.bin": bytes(9 * store.BLOCK) });
  const url = h.url("file.bin");
  await h.ask("tessera-cache:start", { id: "a", url }, "page-A");
  assert.equal((await h.ask("tessera-cache:start", { id: "b", url }, "page-B")).busy, true, "另一个仍在推进的页面正在缓存同一文件时等待");
  h.state.closed = new Set(["page-A"]);
  const taken = await h.ask("tessera-cache:start", { id: "b", url }, "page-B");
  assert.equal(taken.busy, false, "发起页面已关闭：遗留任务被清掉");
  let state = taken;
  while (!state.complete) state = await h.ask("tessera-cache:step", { id: "b" }, "page-B");
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
});

test("页面很久没有推进的手动任务视为遗留，排队中的分段也不能替它续期", async t => {
  const h = harness(t, { "file.bin": bytes(9 * store.BLOCK) });
  const url = h.url("file.bin");
  await h.ask("tessera-cache:start", { id: "a", url }, "page-A");
  h.state.clock += 91_000;
  assert.equal((await h.ask("tessera-cache:start", { id: "b", url }, "page-B")).busy, false, "超过 90 秒没有 step 的任务不再阻挡同一文件");
  await assert.rejects(h.ask("tessera-cache:step", { id: "a" }, "page-A"), /任务已停止/);
});

test("同一页面用同一任务编号再次启动时接管旧任务", async t => {
  const h = harness(t, { "file.bin": bytes(9 * store.BLOCK) });
  const url = h.url("file.bin");
  await h.ask("tessera-cache:start", { id: "a", url }, "page-A");
  assert.equal((await h.ask("tessera-cache:start", { id: "a", url }, "page-A")).busy, false);
});

test("手动缓存按段并行回源，标记为后台读取，并发不超过读取路数减一", async t => {
  const h = harness(t, { "movie.mp4": bytes(30 * store.BLOCK + 5) });
  h.state.reads = 4;  // 每个账号 4 路：服务器为播放保留一路，缓存最多 3 路
  let active = 0, peak = 0;
  h.state.originHook = async request => {
    if (request.method !== "GET" || !request.headers.get("range")) return null;
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return null;
  };
  await h.ask("tessera-cache:start", { id: "movie", url: h.url("movie.mp4") });
  const step = await h.ask("tessera-cache:step", { id: "movie" });
  const gets = h.origins().filter(request => request.method === "GET" && request.headers.get("range"));
  assert.equal(peak, 3, "最多 3 段同时回源");
  assert.equal(gets.length, 6, "每一步补齐并行数两倍的段");
  assert.ok(gets.every(request => request.headers.get("x-tessera-background") === "cache"));
  assert.deepEqual(gets.map(request => request.headers.get("range")).sort(),
    [0, 4, 8, 12, 16, 20].map(block => `bytes=${block * store.BLOCK}-${(block + 4) * store.BLOCK - 1}`).sort(), "按段对齐");
  assert.equal(step.bytes, 24 * store.BLOCK);
  const end = await h.ask("tessera-cache:step", { id: "movie" });
  assert.equal(end.complete, true);
  assert.deepEqual((await h.read("movie.mp4")).data, h.files.get("movie.mp4").data);
});

test("同时缓存最多三个文件，第四个等待空位", async t => {
  const h = harness(t, { "a.bin": bytes(5), "b.bin": bytes(6), "c.bin": bytes(7), "d.bin": bytes(8) });
  for (const name of ["a", "b", "c"]) assert.equal((await h.ask("tessera-cache:start", { id: name, url: h.url(`${name}.bin`) })).busy, false);
  assert.equal((await h.ask("tessera-cache:start", { id: "d", url: h.url("d.bin") })).busy, true);
  await h.ask("tessera-cache:step", { id: "a" });
  assert.equal((await h.ask("tessera-cache:start", { id: "d", url: h.url("d.bin") })).busy, false);
});

test("补全期间文件覆盖会停止任务并清除旧版本", async t => {
  const h = harness(t, { "large.bin": bytes(9 * store.BLOCK) });
  await h.ask("tessera-cache:start", { id: "old", url: h.url("large.bin") });
  await h.ask("tessera-cache:step", { id: "old" });
  h.files.get("large.bin").etag = "replacement";
  await assert.rejects(h.ask("tessera-cache:step", { id: "old" }), /文件已变化/);
  assert.equal(h.entries.size, 0);
});

test("未加入缓存任务的旧版私密请求逐批验权，锁定后停止，重新解锁可以续传", async t => {
  const h = harness(t, { [SECRET]: bytes(9 * store.BLOCK) }), url = h.url(SECRET);
  await h.ask("tessera-cache:start", { id: "secret", url });
  await h.ask("tessera-cache:step", { id: "secret" });
  h.state.unlocked = false;
  await assert.rejects(h.ask("tessera-cache:step", { id: "secret" }), /解锁|AbortError/);
  const before = h.origins().filter(request => request.method === "GET").length;
  const entry = [...h.entries.values()][0];
  assert.equal(entry.bytes, 8 * store.BLOCK);
  assert.equal(JSON.stringify(entry).includes(SECRET), false);
  h.state.unlocked = true;
  await h.message("tessera-cache:access", { access: "fresh" });
  assert.equal((await h.ask("tessera-cache:start", { id: "secret-2", url: h.url(SECRET, { access: "fresh" }) })).bytes, entry.bytes);
  assert.equal((await h.ask("tessera-cache:step", { id: "secret-2" })).complete, true);
  assert.equal(h.origins().filter(request => request.method === "GET").length, before + 1);
  assert.ok(h.keyRequests().length >= 4);
});

test("已加入的私密文件夹任务锁定后继续缓存，排队文件可以开始，预览仍要求解锁", async t => {
  const root = ".tgdrive/private/selected/", first = root + "first.bin", second = root + "second.bin";
  const h = harness(t, { [first]: bytes(9 * store.BLOCK), [second]: bytes(100) });
  assert.equal(await h.ask("tessera-cache:queue-group", { id: "group", paths: [root], csrf: "csrf", access: "grant" }), undefined,
    "页面不接收缓存密钥，沿用已有任务编号");
  await h.ask("tessera-cache:start", { id: "first", group: "group", url: h.url(first) });
  await h.ask("tessera-cache:step", { id: "first" });
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  const page = await h.ask("tessera-cache:list-group", { id: "group", prefix: root });
  assert.equal(page.objects.length, 2);
  assert.equal((await h.ask("tessera-cache:step", { id: "first" })).complete, true);
  await h.ask("tessera-cache:start", { id: "second", group: "group", url: h.url(second) });
  assert.equal((await h.ask("tessera-cache:step", { id: "second" })).complete, true);
  assert.equal((await h.read(first)).response.status, 423, "缓存完成也不能在锁定时交付明文");
  h.state.unlocked = true;
  await h.message("tessera-cache:access", { access: "fresh" });
  const before = h.origins().filter(request => request.method === "GET").length;
  assert.deepEqual((await h.read(first, { access: "fresh" })).data, h.files.get(first).data);
  assert.equal(h.origins().filter(request => request.method === "GET").length, before, "解锁后复用后台写好的密文");
});

test("缓存范围与标签页绑定，其他页面不能使用或结束任务", async t => {
  const h = harness(t, { [SECRET]: bytes(100), ".tgdrive/private/other.bin": bytes(100) });
  await h.ask("tessera-cache:queue-group", { id: "group", paths: [SECRET], csrf: "csrf", access: "grant" });
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  await assert.rejects(h.ask("tessera-cache:start", { id: "foreign", group: "group", url: h.url(SECRET) }, "page-B"), /任务已结束/);
  await h.ask("tessera-cache:release-group", { id: "group" }, "page-B");
  await assert.rejects(h.ask("tessera-cache:start", { id: "outside", group: "group", url: h.url(".tgdrive/private/other.bin") }), /任务|版本/);
  await h.ask("tessera-cache:start", { id: "allowed", group: "group", url: h.url(SECRET) });
  assert.equal((await h.ask("tessera-cache:step", { id: "allowed" })).complete, true);
  await assert.rejects(h.ask("tessera-cache:queue-group", { id: "late", paths: [SECRET], csrf: "csrf", access: "grant" }), /解锁/);
});

test("锁定后长时间排队的任务无需续期，轮到时直接缓存", async t => {
  const h = harness(t, { [SECRET]: bytes(100) });
  await h.ask("tessera-cache:queue-group", { id: "group", paths: [SECRET], csrf: "csrf", access: "grant" });
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  h.state.clock += 2 * 60 * 60_000;
  await h.ask("tessera-cache:start", { id: "secret", group: "group", url: h.url(SECRET) });
  assert.equal((await h.ask("tessera-cache:step", { id: "secret" })).complete, true);
  assert.equal((await h.read(SECRET)).response.status, 423);
});

test("创建任务的迟到响应可跨越私密锁定，但不能跨越退出或移除任务", async t => {
  for (const mode of ["lock", "logout", "remove"]) {
    const h = harness(t, { [SECRET]: bytes(100) });
    const started = deferred(), pending = deferred();
    h.state.taskHook = async () => { started.resolve(); await pending.promise; };
    const creation = h.ask("tessera-cache:queue-group", { id: "group", paths: [SECRET], csrf: "csrf", access: "grant" });
    const result = creation.then(() => "ok", () => "aborted");
    await started.promise;
    h.state.unlocked = false;
    let removed;
    if (mode === "lock") await h.message("tessera-cache:access", { access: "" });
    if (mode === "logout") await h.message("tessera-cache:logout");
    if (mode === "remove") removed = h.ask("tessera-cache:release-group", { id: "group" });
    pending.resolve(); await removed;
    assert.equal(await result, mode === "lock" ? "ok" : "aborted");
    if (mode === "lock") {
      await h.ask("tessera-cache:start", { id: "secret", group: "group", url: h.url(SECRET) });
      assert.equal((await h.ask("tessera-cache:step", { id: "secret" })).complete, true);
    } else await assert.rejects(h.ask("tessera-cache:start", { id: "secret", group: "group", url: h.url(SECRET) }), /任务已结束/);
  }
});

test("重试沿用任务编号时，旧请求的清理不能删除新任务", async t => {
  const h = harness(t, { [SECRET]: bytes(100) });
  const started = deferred(), pending = deferred();
  h.state.taskHook = async () => { started.resolve(); await pending.promise; };
  const first = h.ask("tessera-cache:queue-group", { id: "group", paths: [SECRET], csrf: "csrf", access: "grant" }).catch(() => undefined);
  await started.promise;
  const retry = h.ask("tessera-cache:queue-group", { id: "group", paths: [SECRET], csrf: "csrf", access: "grant" });
  pending.resolve(); await first; await retry;
  assert.equal(h.requests.filter(request => request.url.endsWith("/tasks/release")).length, 1);
  await h.ask("tessera-cache:start", { id: "secret", group: "group", url: h.url(SECRET) });
  assert.equal((await h.ask("tessera-cache:step", { id: "secret" })).complete, true);
});

test("退出、关闭私密缓存策略与缓存密钥变化仍会终止缓存任务", async t => {
  for (const mode of ["logout", "policy", "epoch", "settings"]) {
    const h = harness(t, { [SECRET]: bytes(9 * store.BLOCK) });
    await h.ask("tessera-cache:queue-group", { id: "group", paths: [SECRET], csrf: "csrf", access: "grant" });
    await h.ask("tessera-cache:start", { id: "secret", group: "group", url: h.url(SECRET) });
    await h.ask("tessera-cache:step", { id: "secret" });
    if (mode === "logout") { h.state.authenticated = false; await h.message("tessera-cache:logout"); }
    if (mode === "policy") h.policy.private_enabled = false;
    if (mode === "epoch") h.state.privateKey = new Uint8Array(32).fill(8);
    if (mode === "settings") { h.preferences.private = false; await h.message("tessera-cache:settings"); }
    await assert.rejects(h.ask("tessera-cache:step", { id: "secret" }), /任务已停止|任务或文件版本|关闭/);
    assert.equal([...h.entries.values()][0].bytes, 8 * store.BLOCK);
  }
});

test("手动缓存为完整大小预留空间，并淘汰其他旧条目", async t => {
  const h = harness(t, { "old.bin": bytes(3 * store.BLOCK), "large.bin": bytes(9 * store.BLOCK) });
  h.preferences.maxMiB = 10;
  await h.read("old.bin");
  const previous = [...h.entries.keys()][0];
  await h.ask("tessera-cache:start", { id: "large", url: h.url("large.bin") });
  assert.equal(h.entries.has(previous), false);
  await h.ask("tessera-cache:step", { id: "large" });
  assert.equal([...h.entries.values()][0].bytes, 8 * store.BLOCK);
  assert.equal((await h.ask("tessera-cache:step", { id: "large" })).complete, true);
});

test("空文件可以完成缓存，设置关闭或移除缓存会停止任务", async t => {
  const h = harness(t, { "empty.txt": Buffer.alloc(0), "file.bin": bytes(store.BLOCK) });
  assert.equal((await h.ask("tessera-cache:start", { id: "empty", url: h.url("empty.txt") })).complete, true);
  assert.equal((await h.read("empty.txt")).response.status, 200);
  await h.ask("tessera-cache:start", { id: "file", url: h.url("file.bin") });
  await h.ask("tessera-cache:remove-file", { url: h.url("file.bin") });
  await assert.rejects(h.ask("tessera-cache:step", { id: "file" }), /任务已停止/);
  await h.ask("tessera-cache:start", { id: "file-2", url: h.url("file.bin") });
  await h.ask("tessera-cache:settings");
  await assert.rejects(h.ask("tessera-cache:step", { id: "file-2" }), /任务已停止/);
});

test("自动缓存已含完整媒体时，下载只读取本机且不启动新的写入", async t => {
  const h = harness(t);
  await h.read("file.bin");
  const before = h.origins().length;
  assert.deepEqual((await h.read("file.bin", { download: true })).data, h.files.get("file.bin").data);
  assert.equal(h.origins().length, before);
});

test("完整的普通与私密图片缓存直接读取，配额设置过期或另有缓存目录也不会阻塞", async t => {
  const name = "cached.png";
  const h = harness(t, { [name]: bytes(323_456), [SECRET]: bytes(654_321) });
  for (const path of [name, SECRET]) await h.read(path);
  const before = h.origins().length;
  h.state.clock += 6000;
  h.state.store = "dir";
  let estimates = 0, directoryChecks = 0;
  h.state.estimateHook = () => { estimates++; };
  const directoryRoot = h.memory.directoryRoot;
  h.memory.directoryRoot = () => { directoryChecks++; return directoryRoot(); };
  for (const path of [name, SECRET]) {
    const { response, data } = await h.read(path);
    assert.equal(response.headers.get("X-Tessera-Cache"), "hit");
    assert.deepEqual(data, h.files.get(path).data);
  }
  assert.equal(h.origins().length, before);
  assert.equal(estimates, 0);
  assert.equal(directoryChecks, 0);
});

for (const secret of [false, true]) test(`本地文件夹完整缓存的${secret ? "私密" : "普通"}视频跳转和尾部 Range 均不回源`, async t => {
  const name = secret ? SECRET : "movie.mp4";
  const h = harness(t, { [name]: bytes(3 * store.BLOCK + 137) });
  h.state.store = "dir";
  h.files.get(name).type = "video/mp4";
  if (secret) await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  await cacheFully(h, "movie", name);
  const before = h.origins().length, data = h.files.get(name).data;
  for (const [range, start, end] of [
    [`bytes=${store.BLOCK + 17}-`, store.BLOCK + 17, data.length],
    ["bytes=1234-2345", 1234, 2346],
    ["bytes=-4096", data.length - 4096, data.length],
    [`bytes=-${data.length + 100}`, 0, data.length],
  ]) {
    const result = await h.read(name, { media: true, range });
    assert.equal(result.response.status, 206);
    assert.equal(result.response.headers.get("X-Tessera-Cache"), "hit");
    assert.equal(result.response.headers.get("Content-Range"), `bytes ${start}-${end - 1}/${data.length}`);
    assert.deepEqual(result.data, data.subarray(start, end));
  }
  assert.equal(h.origins().length, before, "完整缓存后的跳转不能重新请求文件内容");
});

test("本地块读取重叠进行，取消后不再继续预读", { timeout: 3000 }, async t => {
  const h = harness(t, { "movie.mp4": bytes(8 * store.BLOCK) });
  h.state.store = "dir";
  h.files.get("movie.mp4").type = "video/mp4";
  await cacheFully(h, "movie", "movie.mp4");
  const release = deferred(), second = deferred(), reads = [];
  t.after(() => release.resolve());
  const getBlock = h.memory.getBlock;
  h.memory.getBlock = async (key, index) => {
    reads.push(index);
    if (index === 1) second.resolve();
    await release.promise;
    return getBlock(key, index);
  };
  const response = await h.request("movie.mp4", { media: true, range: "bytes=0-" });
  let timer;
  try {
    await Promise.race([second.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("本地块仍在串行读取")), 1000); })]);
    assert.deepEqual(reads, [0, 1], "每个响应最多提前读一块，不能整部电影读入内存");
  } finally { clearTimeout(timer); release.resolve(); }
  await response.body.cancel();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [0, 1], "播放器取消后停止本地预读");
});

for (const location of ["idb", "dir"]) for (const secret of [false, true]) test(`${location} 完整缓存的${secret ? "私密" : "普通"}图片并行读取四块，反复预览不回源`, { timeout: 5000 }, async t => {
  const name = secret ? ".tgdrive/private/photo.png" : "photo.png";
  const data = bytes(7 * store.BLOCK + 17), h = harness(t, { [name]: data });
  h.state.store = location;
  h.files.get(name).type = "image/png";
  if (secret) await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  await cacheFully(h, "photo", name);
  const before = h.origins().length, release = deferred(), four = deferred(), reads = [];
  t.after(() => release.resolve());
  const getBlock = h.memory.getBlock;
  let active = 0, peak = 0;
  h.memory.getBlock = async (key, index) => {
    reads.push(index); peak = Math.max(peak, ++active);
    if (active === 4) four.resolve();
    try { await release.promise; return await getBlock(key, index); }
    finally { active--; }
  };
  const response = await h.request(name, { media: true });
  let timer;
  try {
    await Promise.race([four.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("图片没有并行读取四块")), 1000); })]);
    assert.deepEqual(reads, [0, 1, 2, 3], "先用固定窗口读取，不整张图片排入内存");
  } finally { clearTimeout(timer); release.resolve(); }
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
  assert.ok(peak <= 4, `在途读取 ${peak} 块，超过窗口`);
  assert.deepEqual(reads, [0, 1, 2, 3, 4, 5, 6, 7]);
  for (let repeat = 0; repeat < 2; repeat++) assert.deepEqual((await h.read(name, { media: true })).data, data);
  assert.equal(h.origins().length, before, "完整缓存后的图片重复打开不能请求原图内容");
  reads.length = 0;
  assert.deepEqual((await h.read(name, { range: `bytes=${store.BLOCK + 13}-${2 * store.BLOCK + 16}` })).data, data.subarray(store.BLOCK + 13, 2 * store.BLOCK + 17));
  assert.deepEqual(reads, [1, 2], "图片的小范围读取也不能预读范围之外的块");
});

test("关闭图片预览后停止四块预读，不误删正常缓存", { timeout: 3000 }, async t => {
  const name = "photo.png", h = harness(t, { [name]: bytes(8 * store.BLOCK) });
  h.state.store = "dir";
  await cacheFully(h, "photo", name);
  const before = h.origins().length, release = deferred(), four = deferred(), reads = [];
  t.after(() => release.resolve());
  const getBlock = h.memory.getBlock;
  h.memory.getBlock = async (key, index) => {
    reads.push(index);
    if (reads.length === 4) four.resolve();
    await release.promise;
    return getBlock(key, index);
  };
  const controller = new AbortController();
  const response = await h.request(name, { signal: controller.signal });
  const reading = response.arrayBuffer();
  await four.promise;
  controller.abort(); release.resolve();
  await assert.rejects(reading, { name: "AbortError" });
  assert.deepEqual(reads, [0, 1, 2, 3]);
  assert.equal(store.fileCacheState([...h.entries.values()][0], h.files.get(name).data.length).complete, true);
  assert.equal(h.origins().length, before);
});

test("缓存跳转的小范围请求不预读范围外的块", async t => {
  const h = harness(t), reads = [];
  await h.read("file.bin");
  const getBlock = h.memory.getBlock;
  h.memory.getBlock = async (key, index) => { reads.push(index); return getBlock(key, index); };
  const result = await h.read("file.bin", { media: true, range: "bytes=17-117" });
  assert.deepEqual(result.data, h.files.get("file.bin").data.subarray(17, 118));
  assert.deepEqual(reads, [0]);
});

test("本机读取尚未完成时取消，不会误删完整缓存", { timeout: 3000 }, async t => {
  const h = harness(t), entered = deferred(), release = deferred(), controller = new AbortController();
  await h.read("file.bin");
  const before = h.origins().length, getBlock = h.memory.getBlock;
  h.memory.getBlock = async (key, index) => { entered.resolve(); await release.promise; return getBlock(key, index); };
  const response = await h.request("file.bin", { media: true, range: "bytes=0-", signal: controller.signal });
  const reading = response.arrayBuffer();
  await entered.promise;
  controller.abort(); release.resolve();
  await assert.rejects(reading, { name: "AbortError" });
  assert.equal(store.fileCacheState([...h.entries.values()][0], h.files.get("file.bin").data.length).complete, true);
  assert.equal(h.origins().length, before);
});

test("没有缓存的尾部 Range 保留原请求且只回源一次", async t => {
  const h = harness(t), data = h.files.get("file.bin").data;
  const result = await h.read("file.bin", { media: true, range: "bytes=-4096" });
  assert.deepEqual(result.data, data.subarray(-4096));
  assert.equal(h.origins().length, 1);
  assert.equal(h.origins()[0].headers.get("Range"), "bytes=-4096");
  assert.equal(h.entries.size, 0);
});

test("清除缓存可以中止仍在预检的任务，迟到响应不能重建条目", async t => {
  const h = harness(t), started = deferred(), waiting = deferred();
  h.state.originHook = async request => { if (request.method === "HEAD") { started.resolve(); await waiting.promise; } };
  const pending = h.ask("tessera-cache:start", { id: "preparing", url: h.url("file.bin") });
  await started.promise;
  await h.ask("tessera-cache:clear", { scope: "normal" });
  waiting.resolve();
  await assert.rejects(pending, /AbortError/);
  assert.equal(h.entries.size, 0);
});

test("关闭自动缓存视频时，播放器的 Range 请求只回源一次", async t => {
  const h = harness(t, { "movie.mp4": bytes(3 * store.BLOCK) });
  h.files.get("movie.mp4").type = "video/mp4";
  h.preferences.video = false;
  let response;
  const request = new Request(h.url("movie.mp4"), { headers: { Range: "bytes=1234-" } });
  Object.defineProperty(request, "destination", { value: "video" });
  const before = h.origins().length;
  // 直接驱动 fetch 事件，模拟 <video> 发出的请求（Node 的 Request 没有 destination）。
  await h.dispatchFetch({ request, respondWith: value => { response = value; } });
  const data = Buffer.from(await (await response).arrayBuffer());
  assert.deepEqual(data, h.files.get("movie.mp4").data.subarray(1234));
  assert.equal(h.origins().length - before, 1);
  assert.equal(h.origins().at(-1).headers.get("Range"), "bytes=1234-");
  assert.equal(h.entries.size, 0);
});

test("已缓存文件列表在 Worker 内搜索、筛选、分页，并可按条件移除", async t => {
  const fixtures = {};
  for (let index = 0; index < 7; index++) fixtures[`photos/p${index}.png`] = bytes(1000 + index);
  fixtures["music/song.mp3"] = bytes(2 * store.BLOCK + 5);
  const h = harness(t, fixtures);
  h.files.get("music/song.mp3").type = "audio/mpeg";
  for (const name of Object.keys(fixtures)) await h.read(name, name.endsWith(".mp3") ? { range: "bytes=0-100" } : {});
  const all = await h.ask("tessera-cache:items", { filter: { limit: 3 } });
  assert.equal(all.total, 8);
  assert.equal(all.items.length, 3);
  const next = await h.ask("tessera-cache:items", { filter: { limit: 3, offset: 6 } });
  assert.equal(next.items.length, 2);
  const audio = await h.ask("tessera-cache:items", { filter: { kind: "audio" } });
  assert.equal(JSON.stringify(audio.items.map(item => [item.path, item.complete])), JSON.stringify([["music/song.mp3", false]]));
  const partial = await h.ask("tessera-cache:items", { filter: { status: "partial" } });
  assert.equal(partial.total, 1);
  const search = await h.ask("tessera-cache:items", { filter: { query: "P3.PNG", sort: "name" } });
  assert.equal(search.items.map(item => item.path).join(), "photos/p3.png");
  const bySize = await h.ask("tessera-cache:items", { filter: { kind: "image", sort: "size", limit: 1 } });
  assert.equal(bySize.items[0].path, "photos/p6.png");
  assert.equal(await h.ask("tessera-cache:remove-items", { filter: { kind: "image" } }), 7);
  assert.equal((await h.ask("tessera-cache:items", { filter: {} })).total, 1);
  const summary = await h.ask("tessera-cache:stats");
  assert.equal(summary.normal.count, 1);
  assert.equal(summary.items, undefined, "统计不再解密条目");
});

test("自动缓存的单个文件最多占设备容量的一半，超出部分照常播放", async t => {
  const h = harness(t, { "big.bin": bytes(4 * store.BLOCK) });
  h.preferences.maxMiB = 4;
  const { data } = await h.read("big.bin");
  assert.deepEqual(data, h.files.get("big.bin").data);
  assert.equal([...h.entries.values()][0].bytes, 2 * store.BLOCK);
});

test("文件列表只取一次缓存索引：区分自动与手动，旧条目首次补标记", async t => {
  const h = harness(t, { "auto.png": bytes(2048), "kept.bin": bytes(2 * store.BLOCK + 9), "half.bin": bytes(3 * store.BLOCK), [SECRET]: bytes(65536) });
  await h.read("auto.png");
  const ids = name => `${name.startsWith(".tgdrive/private/") ? "p" : "n"}:${h.files.get(name).etag}`;
  await h.ask("tessera-cache:start", { id: "kept", url: h.url("kept.bin") });
  while (!(await h.ask("tessera-cache:step", { id: "kept" })).complete) { /* 补完 */ }
  await h.ask("tessera-cache:start", { id: "half", url: h.url("half.bin") });
  await h.ask("tessera-cache:cancel", { id: "half" });
  await h.read("half.bin", { range: `bytes=0-${store.BLOCK - 1}` });
  await h.ask("tessera-cache:start", { id: "secret", url: h.url(SECRET) });
  await h.ask("tessera-cache:step", { id: "secret" });
  // 模拟 1.11.0 留下的条目：明文没有手动标记，只有加密 info 里有。
  for (const entry of h.entries.values()) delete entry.manual;
  const keysBefore = h.keyRequests().length;
  const normal = await h.ask("tessera-cache:index", { private: false });
  const byId = Object.fromEntries(normal.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(byId).sort(), [ids("auto.png"), ids("half.bin"), ids("kept.bin")].sort());
  assert.equal(byId[ids("auto.png")].manual, false);
  assert.equal(byId[ids("kept.bin")].manual, true);
  assert.equal(byId[ids("half.bin")].manual, true);
  assert.equal(byId[ids("kept.bin")].complete, true);
  assert.equal(byId[ids("half.bin")].complete, false);
  assert.equal(byId[ids("half.bin")].bytes, store.BLOCK);
  assert.equal(h.keyRequests().length, keysBefore, "列表状态不逐个申请私密条目密钥");
  const flags = [...h.entries.values()].filter(entry => entry.tier === "n").map(entry => entry.manual).sort();
  assert.equal(JSON.stringify(flags), JSON.stringify([false, true, true]), "普通层旧条目已补上标记");
  await h.message("tessera-cache:access", { access: "grant" });
  const withPrivate = await h.ask("tessera-cache:index", { private: true });
  assert.ok(withPrivate.some(item => item.id === ids(SECRET) && item.complete && item.manual));
  assert.ok(!normal.some(item => item.id === ids(SECRET)), "未解锁时不包含私密层");
});

test("媒体元素的 no-cors 请求：回源仍按块取 Range，已缓存的数据不会被当作文件变化清掉", async t => {
  const h = harness(t, { "song.wav": bytes(6 * store.BLOCK + 99) });
  const data = h.files.get("song.wav").data;
  const first = await h.read("song.wav", { media: true, range: "bytes=0-" });
  assert.deepEqual(first.data, data);
  const [entry] = h.entries.values();
  assert.equal(entry.blocks.length, 7, "第一次完整读取写满所有块");
  // 模拟浏览器换位置继续读：清掉后半段，再从中间读取，worker 必须自己带 Range 回源。
  entry.blocks = [0, 1, 2]; entry.bytes = 3 * store.BLOCK;
  for (const index of [3, 4, 5, 6]) h.blocks.delete(`${entry.key}/${index}`);
  const start = 3 * store.BLOCK + 10;
  const second = await h.read("song.wav", { media: true, range: `bytes=${start}-` });
  assert.equal(second.response.status, 206);
  assert.deepEqual(second.data, data.subarray(start));
  const after = h.entries.get(entry.key);
  assert.ok(after, "条目不能被删除");
  assert.deepEqual(after.blocks, [0, 1, 2, 3, 4, 5, 6]);
  const ranged = h.origins().filter(request => request.method === "GET").map(request => request.headers.get("range"));
  assert.ok(ranged.includes(`bytes=${3 * store.BLOCK}-${data.length - 1}`), ranged.join(","));
});

test("回源没有按 Range 返回（200）但版本相同，不能删除已缓存的数据", async t => {
  const h = harness(t, { "clip.bin": bytes(4 * store.BLOCK) });
  await h.read("clip.bin", { range: "bytes=0-" });
  const [entry] = h.entries.values();
  entry.blocks = [0, 1]; entry.bytes = 2 * store.BLOCK;
  for (const index of [2, 3]) h.blocks.delete(`${entry.key}/${index}`);
  h.state.originHook = request => request.headers.get("range")
    ? new Response(h.files.get("clip.bin").data, { status: 200, headers: { "Content-Type": "application/octet-stream", ETag: `"${h.files.get("clip.bin").etag}"` } }) : null;
  await h.read("clip.bin", { range: `bytes=${2 * store.BLOCK}-` }).catch(() => undefined);
  const after = h.entries.get(entry.key);
  assert.ok(after, "条目不能被删除");
  assert.deepEqual(after.blocks.slice(0, 2), [0, 1]);
});

const until = async (check, timeout = 3000) => {
  for (const started = Date.now(); Date.now() - started < timeout; await new Promise(resolve => setTimeout(resolve, 10))) if (await check()) return true;
  return false;
};
const background = h => h.origins().filter(request => request.headers.get("x-tessera-background") === "cache");

test("本地文件夹的手动写入阻塞时，音视频仍命中已有块并交付其余字节", { timeout: 5000 }, async t => {
  const h = harness(t, { "clip.mp4": bytes(3 * store.BLOCK), "song.mp3": bytes(65536), "manual.png": bytes(32768) });
  h.state.store = "dir";
  h.files.get("clip.mp4").type = "video/mp4"; h.files.get("song.mp3").type = "audio/mpeg";
  await h.read("clip.mp4", { range: `bytes=0-${store.BLOCK - 1}` });
  const clipKey = [...h.entries.keys()][0];
  const blocked = deferred(), writing = deferred();
  const put = h.memory.putBlock;
  h.memory.putBlock = async (key, ...args) => {
    if (h.entries.get(key)?.manual) writing.resolve();
    await blocked.promise;
    return put(key, ...args);
  };
  const readWhileWriting = async name => {
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("播放等待了本地目录写入")), 1000); });
    try { return await Promise.race([h.read(name), deadline]); }
    finally { clearTimeout(timer); }
  };
  await h.ask("tessera-cache:start", { id: "manual", url: h.url("manual.png") });
  const step = h.ask("tessera-cache:step", { id: "manual" });
  try {
    await writing.promise;
    const before = h.origins().length;
    assert.deepEqual((await readWhileWriting("clip.mp4")).data, h.files.get("clip.mp4").data);
    assert.equal(h.origins().slice(before)[0].headers.get("range"), `bytes=${store.BLOCK}-${3 * store.BLOCK - 1}`, "开头命中已有缓存，只回源读取缺块");
    assert.deepEqual((await readWhileWriting("song.mp3")).data, h.files.get("song.mp3").data, "尚无缓存的音频也不等待目录写入");
    assert.deepEqual(h.entries.get(clipKey).blocks, [0], "前台回源不争抢本地写入");
    assert.equal([...h.entries.values()].filter(entry => !entry.manual && entry.bytes > 0).length, 1);
  } finally { blocked.resolve(); await step; }
  await h.read("clip.mp4");
  assert.deepEqual(h.entries.get(clipKey).blocks, [0, 1, 2], "手动队列空闲后恢复自动写入");
});

test("手动补全开始时预读暂停，手动完成后按播放位置继续预读", { timeout: 5000 }, async t => {
  const h = harness(t, { "clip.mp4": bytes(9 * store.BLOCK), "manual.png": bytes(32768) });
  h.files.get("clip.mp4").type = "video/mp4";
  await h.read("clip.mp4", { range: `bytes=0-${store.BLOCK - 1}` });
  const clipKey = [...h.entries.keys()][0];
  const reads = [], pathOf = request => new URL(request.url).searchParams.get("path");
  h.state.originHook = request => request.headers.get("x-tessera-background") === "cache" && pathOf(request) === "clip.mp4"
    ? new Promise((_, reject) => { reads.push(request); request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }); })
    : null;
  const preview = { id: "preview", url: h.url("clip.mp4"), from: 0 };
  h.notify("tessera-cache:prefetch", preview);
  assert.ok(await until(() => reads.length > 0));
  await h.ask("tessera-cache:start", { id: "manual", url: h.url("manual.png") });
  assert.ok(await until(() => reads.every(read => read.signal.aborted)), "让出已在使用的后台通道");
  const before = background(h).filter(request => pathOf(request) === "clip.mp4").length;
  h.state.originHook = null;
  h.notify("tessera-cache:prefetch", { ...preview, from: 7 * store.BLOCK });
  assert.equal((await h.ask("tessera-cache:step", { id: "manual" })).complete, true);
  assert.ok(await until(() => h.entries.get(clipKey)?.blocks.length === 9));
  const resumed = background(h).filter(request => pathOf(request) === "clip.mp4").slice(before);
  assert.equal(resumed[0].headers.get("range"), `bytes=${7 * store.BLOCK}-${8 * store.BLOCK - 1}`);
});

test("预览预读：播放器建立条目后，后台带后台标记并行补齐整个文件，完成后停止", async t => {
  const h = harness(t, { "clip.bin": bytes(9 * store.BLOCK + 137) });
  h.state.reads = 4;
  await h.read("clip.bin", { range: `bytes=0-${store.BLOCK - 1}` });
  h.notify("tessera-cache:prefetch", { id: "preview-1", url: h.url("clip.bin"), from: 0 });
  const entry = () => [...h.entries.values()][0];
  assert.ok(await until(() => entry()?.blocks.length === 10), "预读补齐了全部块");
  const ranges = background(h).map(request => request.headers.get("range"));
  assert.ok(ranges.length >= 2 && !ranges.includes(`bytes=0-${store.BLOCK - 1}`), "已缓存的首块不重复读取，其余按段并行读取");
  const { data } = await h.read("clip.bin");
  assert.deepEqual(data, h.files.get("clip.bin").data);
});

test("预览预读从播放位置往后开始，拖动后改从新位置补", async t => {
  const h = harness(t, { "clip.bin": bytes(12 * store.BLOCK) });
  h.state.reads = 2;  // 只有一路后台读取，顺序可预期
  await h.read("clip.bin", { range: `bytes=0-${store.BLOCK - 1}` });
  h.notify("tessera-cache:prefetch", { id: "preview-1", url: h.url("clip.bin"), from: 8 * store.BLOCK + 10 });
  assert.ok(await until(() => background(h).length > 0));
  assert.match(background(h)[0].headers.get("range"), new RegExp(`^bytes=${8 * store.BLOCK}-`), "从播放位置所在的块开始");
});

test("关闭预览立即停止预读：进行中的后台请求被中止，不再发出新请求", { timeout: 5000 }, async t => {
  const h = harness(t, { "clip.bin": bytes(9 * store.BLOCK) });
  h.state.reads = 4;
  await h.read("clip.bin", { range: `bytes=0-${store.BLOCK - 1}` });
  const stalled = [];
  h.state.originHook = request => request.headers.get("x-tessera-background") === "cache"
    ? new Promise((_, reject) => { stalled.push(request); request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }); })
    : null;
  h.notify("tessera-cache:prefetch", { id: "preview-1", url: h.url("clip.bin"), from: 0 });
  assert.ok(await until(() => stalled.length > 0));
  h.notify("tessera-cache:prefetch-stop", { id: "preview-1" });
  assert.ok(await until(() => stalled.every(request => request.signal.aborted)), "关闭预览后中止了进行中的预读");
  const count = background(h).length;
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(background(h).length, count, "停止后不再发出新的预读请求");
});

test("关闭预览时自动缓存：不新建条目，已有的自动缓存照常命中；清除自动缓存只删自动缓存", async t => {
  const h = harness(t);
  h.preferences.auto = false; await h.message("tessera-cache:settings");
  assert.deepEqual((await h.read("file.bin")).data, h.files.get("file.bin").data);
  assert.equal([...h.entries.values()].filter(entry => entry.tier === "n").length, 0, "关闭后不新建自动缓存");
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 0, "关闭后不产生自动任务");
  h.preferences.auto = true; await h.message("tessera-cache:settings");
  await h.read("file.bin");
  assert.equal((await h.read("file.bin")).response.headers.get("X-Tessera-Cache"), "hit");
  h.preferences.auto = false; await h.message("tessera-cache:settings");
  assert.equal((await h.read("file.bin")).response.headers.get("X-Tessera-Cache"), "hit", "已自动缓存的文件保留并照常使用");
  await h.ask("tessera-cache:clear", { scope: "auto" });
  assert.equal([...h.entries.values()].filter(entry => !entry.manual).length, 0);
});

test("自动缓存任务合并同一文件的读取，部分停止与完整完成分开，纯命中不新增任务", async t => {
  const h = harness(t, { "audio.mp3": bytes(3 * store.BLOCK) });
  const notices = [];
  h.state.clients = [{ postMessage: value => notices.push(value) }];
  await h.read("audio.mp3", { range: `bytes=0-${store.BLOCK - 1}` });
  const [partial] = await h.ask("tessera-cache:automatic-tasks");
  assert.equal(partial.file.key, "audio.mp3");
  assert.equal(partial.bytes, store.BLOCK);
  assert.equal(partial.status, "canceled", "只读了一段，不能显示完整缓存完成");
  const count = notices.filter(value => value.type === "tessera-cache:tasks-changed").length;
  await h.read("audio.mp3", { range: `bytes=0-${store.BLOCK - 1}` });
  assert.equal(notices.filter(value => value.type === "tessera-cache:tasks-changed").length, count, "部分文件中已命中的区间不触发新任务");
  await h.read("audio.mp3");
  const [complete] = await h.ask("tessera-cache:automatic-tasks");
  assert.equal(complete.id, partial.id);
  assert.equal(complete.status, "done");
  assert.equal(complete.bytes, 3 * store.BLOCK);
  await h.read("audio.mp3");
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 1);
  assert.ok(notices.some(value => value.type === "tessera-cache:tasks-changed"));
  assert.ok(notices.every(value => !JSON.stringify(value).includes("audio.mp3")), "广播不携带文件名称");
  await h.ask("tessera-cache:automatic-stop", { id: complete.id, remove: true });
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 0);
});

test("自动预读任务可诊断、可停止，同一预览的心跳不会重新启动，重新打开可继续", async t => {
  const h = harness(t, { "audio.mp3": bytes(9 * store.BLOCK) });
  h.state.reads = 4;
  await h.read("audio.mp3", { range: `bytes=0-${store.BLOCK - 1}` });
  const stalled = [];
  h.state.originHook = request => request.headers.get("x-tessera-background") === "cache"
    ? new Promise((_, reject) => { stalled.push(request); request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }); }) : null;
  const preview = { id: "preview-auto", url: h.url("audio.mp3"), from: 0 };
  h.notify("tessera-cache:prefetch", preview);
  assert.ok(await until(() => stalled.length > 0));
  const [active] = await h.ask("tessera-cache:automatic-tasks");
  assert.equal(active.status, "active");
  assert.ok((await h.ask("tessera-cache:diagnose", { id: active.id })).segments.length > 0);
  await h.ask("tessera-cache:automatic-stop", { id: active.id });
  assert.ok(await until(() => stalled.every(request => request.signal.aborted)));
  const count = background(h).length;
  h.notify("tessera-cache:prefetch", preview);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(background(h).length, count, "预览心跳不能恢复已停止的自动缓存");
  assert.equal((await h.ask("tessera-cache:automatic-tasks"))[0].status, "canceled");
  h.notify("tessera-cache:prefetch-stop", { id: preview.id });
  h.state.originHook = null;
  h.notify("tessera-cache:prefetch", { ...preview, id: "preview-reopened" });
  assert.ok(await until(async () => (await h.ask("tessera-cache:automatic-tasks"))[0]?.status === "done"));
});

for (const secret of [false, true]) for (const complete of [false, true]) {
  test(`${secret ? "私密" : "普通"}自动缓存${complete ? "完成" : "停止"}后转为手动，移除自动记录且保留已有块`, async t => {
    const name = secret ? SECRET : "audio.mp3";
    const h = harness(t, { [name]: bytes(3 * store.BLOCK) });
    h.files.get(name).type = "audio/mpeg";
    if (secret) await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
    await h.read(name, complete ? {} : { range: `bytes=0-${store.BLOCK - 1}` });
    const [automatic] = await h.ask("tessera-cache:automatic-tasks", { private: secret });
    assert.equal(automatic.status, complete ? "done" : "canceled");
    const key = [...h.entries.keys()][0], previous = [...h.entries.values()][0].bytes;
    const result = await h.ask("tessera-cache:start", { id: "converted", url: h.url(name) });
    assert.equal(result.bytes, previous);
    assert.equal(result.complete, complete);
    assert.deepEqual([...h.entries.keys()], [key], "复用同一条缓存与已写入的块");
    assert.equal(h.entries.get(key).manual, true);
    assert.equal((await h.ask("tessera-cache:automatic-tasks", { private: secret })).length, 0, "不能残留已停止的自动任务");
    if (!complete) assert.equal((await h.ask("tessera-cache:step", { id: "converted" })).complete, true);
    assert.equal((await h.ask("tessera-cache:automatic-tasks", { private: secret })).length, 0);
  });
}

test("进行中的自动预读转手动会交还通道，后续预览不重建自动任务", async t => {
  const h = harness(t, { "audio.mp3": bytes(9 * store.BLOCK) });
  await h.read("audio.mp3", { range: `bytes=0-${store.BLOCK - 1}` });
  const stalled = [];
  h.state.originHook = request => request.headers.get("x-tessera-background") === "cache"
    ? new Promise((_, reject) => { stalled.push(request); request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }); }) : null;
  const preview = { id: "before-convert", url: h.url("audio.mp3"), from: 0 };
  h.notify("tessera-cache:prefetch", preview);
  assert.ok(await until(() => stalled.length > 0));
  await h.ask("tessera-cache:start", { id: "manual", url: h.url("audio.mp3") });
  assert.ok(await until(() => stalled.every(request => request.signal.aborted)), "手动接管后停止原有预读");
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 0);
  h.notify("tessera-cache:prefetch-stop", { id: preview.id });
  const count = background(h).length;
  h.notify("tessera-cache:prefetch", { ...preview, id: "after-convert" });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(background(h).length, count, "手动任务负责补全，新的预览不另起自动预读");
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 0);
  h.state.originHook = null;
  while (!(await h.ask("tessera-cache:step", { id: "manual" })).complete) { /* 继续补齐 */ }
});

test("自动缓存任务遵守私密授权，锁定后不返回私密名称，退出后清空运行记录", async t => {
  const h = harness(t);
  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 60_000 });
  await h.read("file.bin"); await h.read(SECRET);
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 1);
  assert.equal((await h.ask("tessera-cache:automatic-tasks", { private: true })).length, 2);
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  const locked = await h.ask("tessera-cache:automatic-tasks", { private: true });
  assert.equal(locked.length, 1);
  assert.ok(!JSON.stringify(locked).includes(SECRET));
  await h.message("tessera-cache:logout");
  assert.equal((await h.ask("tessera-cache:automatic-tasks")).length, 0);
});

test("停止前台自动缓存只停止写入，预览响应仍能读完", async t => {
  const h = harness(t, { "audio.mp3": bytes(3 * store.BLOCK) }), tail = deferred();
  h.state.originHook = (_request, file) => new Response(new ReadableStream({
    start(output) { output.enqueue(file.data.subarray(0, store.BLOCK)); },
    async pull(output) { await tail.promise; output.enqueue(file.data.subarray(store.BLOCK)); output.close(); },
  }), { headers: { ETag: `"${h.files.get("audio.mp3").etag}"`, "Content-Type": "audio/mpeg", "Content-Length": String(3 * store.BLOCK) } });
  const response = await h.request("audio.mp3"), reader = response.body.getReader();
  const chunks = [(await reader.read()).value];
  const [task] = await h.ask("tessera-cache:automatic-tasks");
  await h.ask("tessera-cache:automatic-stop", { id: task.id });
  tail.resolve();
  while (true) { const { value, done } = await reader.read(); if (done) break; chunks.push(value); }
  assert.deepEqual(Buffer.concat(chunks), h.files.get("audio.mp3").data);
  assert.equal([...h.entries.values()][0].bytes, store.BLOCK);
  assert.equal((await h.ask("tessera-cache:automatic-tasks"))[0].status, "canceled");
});

test("清理浏览器存储只删浏览器里的条目，本地文件夹中的缓存保留；统计按位置分开", async t => {
  const h = harness(t);
  await h.read("file.bin"); await h.read("file.bin");
  const entry = [...h.entries.values()].find(item => item.tier === "n");
  assert.ok(entry);
  h.entries.set("dir-entry", { ...entry, key: "dir-entry", store: "dir" });
  const stats = await h.ask("tessera-cache:stats");
  assert.equal(stats.stores.directory.count, 1);
  assert.ok(stats.stores.browser.count >= 1);
  await h.ask("tessera-cache:clear", { scope: "browser" });
  assert.deepEqual([...h.entries.values()].map(item => item.store), ["dir"]);
});

const plain = value => JSON.parse(JSON.stringify(value));

test("手动缓存的文件附带加密的媒体元数据副本：不计入文件列表，随文件缓存一起清除", async t => {
  const h = harness(t, { "song.mp3": bytes(2 * store.BLOCK + 5), "auto.mp3": bytes(1000) });
  const copy = JSON.stringify({ v: 1, lyrics: "[00:01.00]第一行".repeat(100_000) });
  // 自动缓存的文件不保存副本。
  await h.read("auto.mp3");
  assert.deepEqual(plain(await h.ask("tessera-cache:media-read", { url: h.url("auto.mp3") })), { manual: false, text: null });
  assert.equal(await h.ask("tessera-cache:media-write", { url: h.url("auto.mp3"), text: copy }), false);
  await cacheFully(h, "song", "song.mp3");
  assert.deepEqual(plain(await h.ask("tessera-cache:media-read", { url: h.url("song.mp3") })), { manual: true, text: null });
  assert.equal(await h.ask("tessera-cache:media-write", { url: h.url("song.mp3"), text: copy }), true);
  const attachment = [...h.entries.values()].find(entry => store.isAttachment(entry));
  assert.ok(attachment && attachment.manual && attachment.blocks.length > 1, "超过一块的副本分块加密保存");
  assert.ok(!Buffer.from(h.blocks.get(`${attachment.key}/0`)).includes(Buffer.from("第一行")), "副本只以密文保存");
  assert.equal((await h.ask("tessera-cache:media-read", { url: h.url("song.mp3") })).text, copy);
  // 替换整份副本。
  assert.equal(await h.ask("tessera-cache:media-write", { url: h.url("song.mp3"), text: "{\"v\":1}" }), true);
  assert.equal((await h.ask("tessera-cache:media-read", { url: h.url("song.mp3") })).text, "{\"v\":1}");
  assert.equal([...h.entries.values()].filter(entry => store.isAttachment(entry)).length, 1);
  // 不出现在已缓存文件、缓存索引与统计条数里；清除自动缓存不影响它。
  const items = await h.ask("tessera-cache:items", { filter: {} });
  assert.deepEqual(plain(items.items.map(item => item.path).sort()), ["auto.mp3", "song.mp3"]);
  assert.equal((await h.ask("tessera-cache:index", { private: false, fresh: true })).length, 2);
  assert.equal((await h.ask("tessera-cache:stats")).normal.count, 2);
  await h.ask("tessera-cache:clear", { scope: "auto" });
  assert.equal((await h.ask("tessera-cache:media-read", { url: h.url("song.mp3") })).text, "{\"v\":1}");
  // 清除这个文件的缓存时副本一起删除。
  await h.ask("tessera-cache:remove-file", { url: h.url("song.mp3") });
  assert.equal(h.entries.size, 0);
  assert.equal(h.blocks.size, 0);
});

test("媒体元数据副本解不开时丢弃，文件被删除后随核对清理；私密副本锁定后读不到", async t => {
  const h = harness(t, { "song.mp3": bytes(3000), [SECRET]: bytes(3000) });
  await cacheFully(h, "song", "song.mp3");
  await h.ask("tessera-cache:media-write", { url: h.url("song.mp3"), text: "normal" });
  const attachment = [...h.entries.values()].find(entry => store.isAttachment(entry));
  const sealed = new Uint8Array(h.blocks.get(`${attachment.key}/0`)); sealed[20] ^= 1;
  h.blocks.set(`${attachment.key}/0`, sealed.buffer);
  assert.deepEqual(plain(await h.ask("tessera-cache:media-read", { url: h.url("song.mp3") })), { manual: true, text: null });
  assert.equal([...h.entries.values()].filter(entry => store.isAttachment(entry)).length, 0);
  await h.ask("tessera-cache:media-write", { url: h.url("song.mp3"), text: "normal" });
  h.files.get("song.mp3").valid = false;
  const check = await h.ask("tessera-cache:check");
  assert.equal(check.staleCount, 1, "副本不单独列出");
  await h.ask("tessera-cache:clean-stale", { keys: "all" });
  assert.equal([...h.entries.values()].filter(entry => entry.tier === "n").length, 0);

  await h.message("tessera-cache:access", { access: "grant", expires: Date.now() + 300_000 });
  await cacheFully(h, "secret", SECRET);
  assert.equal(await h.ask("tessera-cache:media-write", { url: h.url(SECRET), text: "private" }), true);
  assert.equal((await h.ask("tessera-cache:media-read", { url: h.url(SECRET) })).text, "private");
  h.state.unlocked = false;
  await h.message("tessera-cache:access", { access: "" });
  assert.deepEqual(plain(await h.ask("tessera-cache:media-read", { url: h.url(SECRET) })), { manual: false, text: null });
  assert.equal([...h.entries.values()].filter(entry => store.isAttachment(entry)).length, 1, "锁定时保留私密副本");
});

test("内容在本地文件夹时，清理浏览器存储保留它的媒体元数据副本", async t => {
  const h = harness(t, { "song.mp3": bytes(3000) });
  h.state.store = "dir";
  await cacheFully(h, "song", "song.mp3");
  await h.ask("tessera-cache:media-write", { url: h.url("song.mp3"), text: "copy" });
  await h.ask("tessera-cache:clear", { scope: "browser" });
  assert.equal((await h.ask("tessera-cache:media-read", { url: h.url("song.mp3") })).text, "copy");
});
