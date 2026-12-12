// Run with: node --test tests/test_grabber.cjs
// Execute the real single-file userscript, stubbing only browser/GM boundaries.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { createDecipheriv, createHash } = require("node:crypto");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../userscripts/tessera-grabber.user.js"), "utf8");
const instrumented = source.replace(/\s+gm\.load\(\)\.then\([\s\S]*\}\);\s*\}\)\(\);\s*$/, `
  globalThis.toastMessages = [];
  toast = message => globalThis.toastMessages.push(message);
  globalThis.appLinks = [];
  openAppLink = link => globalThis.appLinks.push(link);
  // 树形挑选没有界面：按真实列表建树，默认全部选中；测试可用 pickTree 改选。
  cloudTreePicker = async (context, folders, loose, shareData) => {
    const tree = await cloudListTree(context, folders, loose, shareData);
    globalThis.lastTree = tree;
    return globalThis.pickTree ? globalThis.pickTree(tree, cloudPickedFiles) : cloudPickedFiles(tree.root);
  };
  globalThis.grabber = { browserDownload, api, cookieHeader, runBatch, retryEntries, stopBatch, parseEntries, clearEntries, clearBatch, close,
    cloudOf, cloudSources, cloudSelected, cloudShareGuide, cloudCard, resolveCloud, cloudMd5, cloudRequest, cloudDownload, captureCloudAuthorization, authorizeCloudBaidu, curlFor,
    getBatch: () => batch, setBatch: value => { batch = value; }, BROWSER_MAX_BYTES,
    pageSnapshot, collectWebSnapshot, packWebSnapshot, readSnapshotImage, addAssistantPage, assistantPages, sendAssistantPages, collect, addItem, checkNavigation, setActive: value => { active = value; },
    ready: gm.load(), gm, HAS_MENU, dormantFab, copy: text => gm.copy(text), openTab: url => gm.openTab(url),
    nextRound, dropRounds, batchSummary, batchDone: () => batchDone(), batchLimit, saveSettings, settings, startBatch,
    lastTree: () => globalThis.lastTree, setPickTree: fn => { globalThis.pickTree = fn; }, createEntry, batchNameProblems,
    requestSize, wantSize, describe, noteMeta, timingSize, probeState: () => ({ probing, queued: probeQueue.length }),
    frameAgent, onFrameItems, FRAME_CHANNEL, IS_TOP, getBatches: () => batches.slice(),
    privateClient, privateCurrent, privateGrant, privateForget, privateTouch, privateLock, desktopOnly, sendToDesktop, platformOf, appLinks: () => globalThis.appLinks };
})();`);
assert.notEqual(instrumented, source, "userscript test hook must replace only final bootstrap");

const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const imageResponse = () => new Response(png, { headers: { "Content-Type": "image/png", "Content-Length": String(png.length) } });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let attempt = 0; attempt < 100; ++attempt) {
    if (predicate()) return;
    await tick();
  }
  throw new Error("transfer did not reach the expected state");
}

/** manager: "sync" 模拟 Tampermonkey／Violentmonkey（GM_*），"async" 模拟 iOS Userscripts（只有异步 GM.*，无 GM_cookie 与菜单命令）。 */
function harness({ fetch, gm, gmInfo, move, remove, open, parseBatch, privateStatus, desktopResponse, cookies = true, cookieApi = true, dom, manager = "sync", isolated = false, bridge = "dom",
  url = "https://gallery.example/album", storage = {}, query, pageState = {}, documentCookie = "visible=page", gmCookies } = {}) {
  const values = { settings: { server: "https://tessera.example", key: "TEST:secret", cookies } };
  const requests = [], fetches = [], listeners = [], opened = [], copied = [], handoffs = [];
  const window = { addEventListener(type, listener) { if (type === "message") listeners.push(listener); }, removeEventListener() {},
    open: (url, target) => open ? open(url, target, listeners) : null, fetch: async (url, options) => {
    fetches.push({ url, options });
    return fetch ? fetch(url, options) : imageResponse();
  } };
  const storageApi = { getItem: key => storage[key] == null ? null : typeof storage[key] === "string" ? storage[key] : JSON.stringify(storage[key]),
    setItem: (key, value) => { storage[key] = value; }, key: index => Object.keys(storage)[index], get length() { return Object.keys(storage).length; } };
  Object.assign(window, { localStorage: storageApi }, isolated ? {} : pageState);
  const injected = [], scriptNodes = [];
  const pageDocument = { cookie: documentCookie, querySelector: selector => query?.(selector) || null, querySelectorAll: selector => dom ? dom(selector) : [] };
  const pageContext = vm.createContext({ window: { document: pageDocument, ...pageState }, document: pageDocument });
  const makeScript = () => {
    const attributes = new Map();
    const node = { textContent: "", setAttribute: (key, value) => attributes.set(key, String(value)), getAttribute: key => attributes.get(key),
      remove() { node.removed = true; attributes.clear(); } };
    if (bridge === "trusted-types") Object.defineProperty(node, "textContent", { set() { throw new TypeError("TrustedScript required"); } });
    scriptNodes.push(node);
    return node;
  };
  const inject = (node, privileged = false) => {
    injected.push(node.textContent);
    if (bridge === "blocked" || bridge === "privileged" && !privileged) return node;
    pageDocument.currentScript = node;
    try { vm.runInContext(node.textContent, pageContext); } finally { pageDocument.currentScript = null; }
    return node;
  };
  const document = isolated ? { cookie: documentCookie, querySelector: () => ({}), querySelectorAll: () => [],
    createElement: tag => { assert.equal(tag, "script"); return makeScript(); }, head: { appendChild: node => inject(node) } } : pageDocument;
  const fanOutParse = (details, record) => {
    const items = JSON.parse(details.data).items;
    Promise.all(items.map(item => new Promise(resolve => {
      const sub = { ...details, url: details.url.replace("/parse-batch", "/parse"), data: JSON.stringify(item),
        onload: response => {
          let data = null;
          try { data = JSON.parse(response.responseText); } catch { /* 非 JSON */ }
          resolve(response.status >= 200 && response.status < 300 ? { candidates: data?.candidates || [] }
            : { error: data?.error?.message || `Tessera 返回 HTTP ${response.status}` });
        },
        onerror: () => resolve({ error: "无法连接" }), ontimeout: () => resolve({ error: "超时" }) };
      const subRecord = { details: sub, aborted: false };
      requests.push(subRecord);
      gm(sub, subRecord);
    }))).then(results => { if (!record.aborted) details.onload({ status: 200, responseText: JSON.stringify({ results }) }); });
  };
  const xmlHttpRequest = details => {
    const record = { details, aborted: false };
    requests.push(record);
    queueMicrotask(() => {
      if (record.aborted) return;
      const url = new URL(details.url);
      if (url.origin === "http://127.0.0.1:39769" && url.pathname.startsWith("/v1/download-handoff")) {
        const link = new URL(context.appLinks.at(-1));
        const id = link.searchParams.get("id"), challenge = link.searchParams.get("challenge");
        const body = JSON.parse(details.data);
        assert.equal(details.method, "POST");
        assert.equal(details.anonymous, true);
        assert.equal(details.redirect, "error");
        assert.deepEqual(Object.entries(details.headers), [["Content-Type", "application/json"], ["X-Tessera-Handoff", "1"]]);
        assert.match(id, /^[a-f0-9]{64}$/);
        assert.match(challenge, /^[\w-]{43}$/);
        assert.equal(body.id, id);
        assert.deepEqual([...link.searchParams.keys()], ["id", "challenge"]);
        if (url.pathname.endsWith("/ready")) {
          assert.deepEqual(Object.keys(body), ["id"]);
          const proof = createHash("sha256").update("tessera-grabber-ready:" + challenge).digest("hex");
          return details.onload(desktopResponse?.("ready") || { status: 200, responseText: JSON.stringify({ ready: true, proof }) });
        }
        assert.deepEqual(Object.keys(body), ["id", "iv", "sealed"]);
        const encrypted = Buffer.from(body.sealed, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", Buffer.from(challenge, "base64url"), Buffer.from(body.iv, "base64url"));
        decipher.setAAD(Buffer.from(id));
        decipher.setAuthTag(encrypted.subarray(-16));
        const data = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString("utf8"));
        assert.equal(createHash("sha256").update(data.secret).digest("hex"), id);
        assert.doesNotMatch(details.data, /Cookie:|TEST:secret|https:\/\//);
        const result = desktopResponse?.("deliver") || { status: 204, responseText: "" };
        if (result.status === 204) handoffs.push(data);
        return details.onload(result);
      }
      const apiPath = url.pathname.replace("/api/v1/private/", "/api/v1/");
      if (url.pathname === "/api/v1/private/status") return details.onload({ status: 200, responseText: JSON.stringify(
        privateStatus || { configured: true, unlocked: false, idle_seconds: 300, remaining_seconds: 0 }) });
      if (apiPath === "/api/v1/move") return move ? move(details, record)
        : details.onload({ status: 200, responseText: '{"moved":1,"skipped":0}' });
      if (apiPath === "/api/v1/delete") return remove ? remove(details, record)
        : details.onload({ status: 200, responseText: JSON.stringify({ results: JSON.parse(details.data).paths.map(path => ({ path, deleted: true })) }) });
      // 批量解析：默认把每一项当作一次 /downloads/parse 交给测试的 gm 替身，再按服务器的格式合成 results。
      if (url.pathname === "/api/v1/downloads/parse-batch" && gm && !parseBatch) return fanOutParse(details, record);
      if (url.pathname === "/api/v1/downloads/parse-batch" && parseBatch) return parseBatch(details, record);
      if (gm) return gm(details, record);
      const data = details.method === "PUT" ? { key: url.searchParams.get("path"), size: details.data.size } : { writable: true };
      details.upload?.onprogress?.({ loaded: details.data?.size || 0 });
      details.onload({ status: 200, responseText: JSON.stringify(data) });
    });
    return { abort() { record.aborted = true; details.onabort?.(); } };
  };
  const context = vm.createContext({
    window, unsafeWindow: window, document, GM_info: gmInfo,
    location: new URL(url), localStorage: storageApi, navigator: { userAgent: "BrowserTest/1" },
    URL, URLSearchParams, Blob, Response, ReadableStream, AbortController, btoa, atob, DOMException, TextEncoder, Uint8Array, Uint32Array, crypto: webcrypto,
    setTimeout: (fn, delay) => { const timer = fn.name === "poll" ? 0 : setTimeout(fn, delay); if (delay > 100000) timer.unref?.(); return timer; }, clearTimeout, clearInterval,
    ...(manager === "sync" ? {
      GM_getValue: (key, fallback) => values[key] ?? fallback,
      GM_setValue: (key, value) => { values[key] = value; },
      GM_registerMenuCommand() {},
      GM_openInTab: url => opened.push(url),
      GM_addElement: bridge === "privileged" ? (tag, attrs) => { assert.equal(tag, "script"); return inject(Object.assign(makeScript(), attrs), true); } : undefined,
      GM_setClipboard: text => copied.push(text),
      GM_cookie: cookieApi ? { list: ({ url }, callback) => {
        const cookies = typeof gmCookies === "function" ? gmCookies(url) : gmCookies;
        callback(cookies || [{ name: "cf_clearance", value: "test-cookie", httpOnly: true }], null);
      } } : undefined,
      GM_xmlhttpRequest: xmlHttpRequest,
    } : {
      GM: {
        getValue: async key => values[key] === undefined ? undefined : structuredClone(values[key]),
        setValue: async (key, value) => { values[key] = structuredClone(value); },
        deleteValue: async key => { delete values[key]; },
        openInTab: async url => { opened.push(url); return {}; },
        setClipboard: async text => { copied.push(text); return true; },
        // Userscripts 的 GM.xmlHttpRequest 返回带 abort 的 Promise，回调照常触发。
        xmlHttpRequest: details => Object.assign(Promise.resolve(), xmlHttpRequest(details)),
      },
    }),
  });
  vm.runInContext(instrumented, context);
  const api = context.grabber;
  const entry = (url = "https://images.example/0048.jpg", type = "image") => ({ url, type, state: "waiting", error: "", tasks: [] });
  const batch = (entries = [entry()]) => {
    const result = { mode: "local", started: false, destination: { path: "photos/", private: false }, entries };
    api.setBatch(result);
    return result;
  };
  return { api, context, pageContext, injected, scriptNodes, values, requests, fetches, opened, copied, handoffs, ready: api.ready, messages: context.toastMessages, entry, batch, listeners };
}

test("browser image upload preserves bytes and isolates credentials", async () => {
  const h = harness();
  const current = h.batch();
  await h.api.runBatch();
  const entry = current.entries[0];
  assert.equal(entry.state, "completed");
  assert.equal(entry.path, "photos/0048.jpg");
  assert.match(entry.stagePath, /^photos\/\.tessera-upload-[a-f\d]{16}$/);
  assert.equal(h.fetches[0].options.credentials, "include");
  assert.equal(h.fetches[0].options.cache, "force-cache");
  assert.equal(h.fetches[0].options.headers, undefined);
  const upload = h.requests.find(request => request.details.method === "PUT").details;
  assert.equal(upload.url, `https://tessera.example/api/v1/files?path=${encodeURIComponent(entry.stagePath)}`);
  assert.equal(upload.headers.Authorization, "Bearer TEST:secret");
  assert.equal(upload.headers["Content-Type"], "image/png");
  assert.equal(upload.headers.Cookie, undefined);
  assert.equal(upload.cookie, undefined);
  assert.equal(upload.anonymous, true);
  assert.deepEqual(new Uint8Array(await upload.data.arrayBuffer()), png);
  const move = h.requests.find(request => request.details.url.endsWith("/move")).details;
  assert.deepEqual(JSON.parse(move.data), { from: entry.stagePath, to: entry.path, conflict: "skip" });
  assert.deepEqual(Array.from(h.values.sent), [entry.url]);
  assert.equal(h.requests.some(request => request.details.url.includes("/downloads")), false);
});

test("cross-origin fallback uses source cookies without Tessera authorization", async () => {
  const h = harness({ fetch: () => { throw new TypeError("CORS"); }, gm: details => {
    if (details.url.startsWith("https://tessera.example")) {
      details.onload({ status: 200, responseText: JSON.stringify(details.method === "PUT"
        ? { key: new URL(details.url).searchParams.get("path"), size: details.data.size } : { writable: true }) });
    } else details.onload({ status: 200, responseHeaders: "Content-Type: image/png\r\n", response: new Blob([png]) });
  } });
  const current = h.batch();
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "completed");
  const source = h.requests.find(request => request.details.url.startsWith("https://images.example")).details;
  assert.equal(source.cookie, "cf_clearance=test-cookie");
  assert.equal(source.anonymous, false);
  assert.equal(source.responseType, "blob");
  assert.equal(source.headers.Authorization, undefined);
  assert.equal(source.headers.Referer, "https://gallery.example/album");
});

test("disabled cookies apply to both page requests and extension fallback", async () => {
  const h = harness({ cookies: false, fetch: () => { throw new TypeError("CORS"); }, gm: details => {
    details.onload({ status: 200, responseHeaders: "Content-Type: image/png", response: new Blob([png]) });
  } });
  await h.api.browserDownload("https://images.example/a.png", "image", {
    signal: new AbortController().signal, cookies: false, onprogress() {},
  });
  assert.equal(h.fetches[0].options.credentials, "omit");
  assert.equal(h.requests[0].details.anonymous, true);
  assert.equal(h.requests[0].details.cookie, undefined);
});

test("document.cookie fallback never crosses hostname boundaries", async () => {
  const h = harness({ cookieApi: false });
  assert.equal(await h.api.cookieHeader("https://gallery.example/image.png"), "visible=page");
  assert.equal(await h.api.cookieHeader("https://evilgallery.example/image.png"), "");
  assert.equal(await h.api.cookieHeader("https://images.gallery.example/image.png"), "");
});

for (const [label, response] of [
  ["Cloudflare HTML with status 200", () => new Response("<!DOCTYPE html><html><title>Just a moment...</title></html>", { headers: { "Content-Type": "text/html" } })],
  ["HTML disguised as image", () => new Response("<!DOCTYPE html><html>login</html>", { headers: { "Content-Type": "image/jpeg" } })],
  ["challenge header with image bytes", () => new Response(png, { headers: { "Content-Type": "image/png", "cf-mitigated": "challenge" } })],
  ["JSON in place of an image", () => new Response('{"error":"login required"}', { headers: { "Content-Type": "application/json" } })],
  ["JSON disguised as image", () => new Response('{"error":"login required"}', { headers: { "Content-Type": "image/jpeg" } })],
  ["stream playlist behind an image URL", () => new Response("#EXTM3U\n#EXTINF:10", { headers: { "Content-Type": "application/vnd.apple.mpegurl" } })],
]) test(`reject ${label} before any upload`, async () => {
  const h = harness({ fetch: response });
  const current = h.batch();
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "error");
  assert.equal(h.requests.some(request => request.details.method === "PUT"), false);
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("page 403 tries extension once and reports both refusals", async () => {
  const h = harness({ fetch: () => new Response("blocked", { status: 403 }), gm: details => details.onload(
    details.url.startsWith("https://tessera.example") ? { status: 200, responseText: '{"writable":true}' } : { status: 403 }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.match(current.entries[0].error, /HTTP 403/);
  assert.match(current.entries[0].error, /网页请求.*扩展请求/);
  assert.equal(h.requests.length, 2); // destination preflight + one source request
  assert.equal(h.requests.some(request => request.details.method === "PUT"), false);
});

test("page 403 can fall back to extension cookies and headers", async () => {
  const h = harness({ fetch: () => new Response("blocked", { status: 403 }), gm: details => details.onload(
    details.url.startsWith("https://tessera.example")
      ? { status: 200, responseText: JSON.stringify(details.method === "PUT"
        ? { key: new URL(details.url).searchParams.get("path"), size: details.data.size } : { writable: true }) }
      : { status: 200, responseHeaders: "Content-Type: image/png", response: new Blob([png]) }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "completed");
  const source = h.requests.find(request => request.details.url.startsWith("https://images.example")).details;
  assert.equal(source.cookie, "cf_clearance=test-cookie");
  assert.equal(source.headers.Authorization, undefined);
});

test("page 401 remains a login failure without replay", async () => {
  const h = harness({ fetch: () => new Response("login", { status: 401 }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.match(current.entries[0].error, /HTTP 401/);
  assert.equal(h.requests.length, 1);
});

test("save the chosen Unicode filename without random suffix", async () => {
  const h = harness();
  const current = h.batch();
  current.entries[0].name = "我的原图.jpg";
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "completed");
  assert.equal(current.entries[0].path, "photos/我的原图.jpg");
});

test("append extension from actual content only when the chosen name has none", async () => {
  const h = harness();
  const current = h.batch();
  current.entries[0].name = "封面";
  await h.api.runBatch();
  assert.equal(current.entries[0].path, "photos/封面.png");
});

for (const name of ["", "../outside.jpg", "nested/a.jpg", "nested\\a.jpg", ".", "..", ".tgdrive", "a\u0000.jpg", "a.", "图".repeat(74)]) {
  test(`reject unsafe or invalid save name ${JSON.stringify(name)} before any request`, async () => {
    const h = harness();
    const current = h.batch();
    current.entries[0].name = name;
    await h.api.runBatch();
    assert.equal(current.started, false);
    assert.equal(h.requests.length, 0);
    assert.equal(h.fetches.length, 0);
    assert.ok(h.messages.length);
  });
}

test("duplicate normalized names cannot start a batch", async () => {
  const h = harness();
  const current = h.batch([h.entry("https://images.example/a.jpg"), h.entry("https://images.example/b.jpg")]);
  current.entries[0].name = " cafe\u0301.jpg ";
  current.entries[1].name = "caf\u00e9.jpg";
  await h.api.runBatch();
  assert.match(h.messages[0], /重复/);
  assert.equal(current.started, false);
  assert.equal(h.fetches.length, 0);
});

test("same-name collision keeps original and deletes only its own staged upload", async () => {
  const h = harness({ move: details => details.onload({ status: 200, responseText: '{"moved":0,"skipped":1}' }) });
  const current = h.batch();
  const entry = current.entries[0];
  entry.name = "existing.jpg";
  await h.api.runBatch();
  assert.equal(entry.state, "error");
  assert.match(entry.error, /已保留原文件/);
  const put = h.requests.find(request => request.details.method === "PUT").details;
  assert.notEqual(new URL(put.url).searchParams.get("path"), "photos/existing.jpg");
  const cleanup = h.requests.find(request => request.details.url.endsWith("/delete")).details;
  assert.deepEqual(JSON.parse(cleanup.data).paths, [entry.stagePath]);
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("rename a failed collision before retry and reuse its staging path", async () => {
  let moves = 0;
  const h = harness({ move: details => details.onload({ status: 200, responseText: ++moves === 1 ? '{"moved":0,"skipped":1}' : '{"moved":1,"skipped":0}' }) });
  const current = h.batch();
  const entry = current.entries[0];
  await h.api.runBatch();
  const stage = entry.stagePath;
  entry.name = "renamed.jpg";
  entry.path = null;
  h.api.retryEntries([entry]);
  await until(() => !current.running);
  assert.equal(entry.state, "completed");
  assert.equal(entry.path, "photos/renamed.jpg");
  assert.equal(entry.stagePath, stage);
});

test("move failure cannot mark staged bytes as successfully saved", async () => {
  const h = harness({ move: details => details.onload({ status: 500, responseText: '{"error":{"message":"move failed"}}' }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "error");
  assert.equal(h.requests.some(request => request.details.url.endsWith("/delete")), true);
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("client timeout aborts GM request even without native timeout events", async () => {
  const h = harness({ gm() {} });
  await assert.rejects(h.api.api("POST", "/api/v1/test", {}, { timeout: 5 }), /超时/);
  assert.equal(h.requests[0].aborted, true);
});

test("reject declared oversize and cancel the response before reading bytes", async () => {
  let cancelled = false;
  const h = harness({ fetch: () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
    headers: { "Content-Length": String(64 * 1024 * 1024 + 1) },
  }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.match(current.entries[0].error, /64 MiB/);
  assert.equal(cancelled, true);
  assert.equal(h.requests.some(request => request.details.method === "PUT"), false);
});

test("unknown-length source stops at size limit and cancels its stream", async () => {
  let cancelled = false;
  const h = harness({ fetch: () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(64 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  })) });
  const current = h.batch();
  await h.api.runBatch();
  assert.match(current.entries[0].error, /64 MiB/);
  assert.equal(cancelled, true);
  assert.equal(h.requests.some(request => request.details.method === "PUT"), false);
});

test("extension download aborts at declared size limit", async () => {
  const h = harness({ fetch: () => { throw new TypeError("CORS"); }, gm: details => {
    details.onprogress({ loaded: 1, total: 64 * 1024 * 1024 + 1, lengthComputable: true });
  } });
  await assert.rejects(h.api.browserDownload("https://images.example/a.jpg", "image", {
    signal: new AbortController().signal, cookies: true, onprogress() {},
  }), /64 MiB/);
  assert.equal(h.requests[0].aborted, true);
});

test("read-only destination fails before downloading the source", async () => {
  const h = harness({ gm: details => details.onload({ status: 200, responseText: '{"writable":false}' }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.match(current.entries[0].error, /不能写入/);
  assert.equal(h.fetches.length, 0);
});

for (const manager of ["sync", "async"]) test(`private browser upload reuses its grant without leaving the panel (${manager})`, async () => {
  const h = harness({ manager, privateStatus: { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 250 } });
  await h.ready;
  const current = h.batch();
  current.destination = { path: "secret/", private: true };
  await h.api.runBatch();
  const entry = current.entries[0];
  assert.equal(entry.state, "completed");
  assert.equal(entry.path, "secret/0048.jpg");
  assert.equal(h.opened.length, 0);
  const upload = h.requests.find(request => request.details.method === "PUT").details;
  assert.match(upload.url, /\/api\/v1\/private\/files\?/);
  assert.equal(upload.headers["X-Private-Access"], "private-grant");
  assert.match(upload.headers["X-Tessera-Private-Client"], /^[a-f0-9]{64}$/);
  assert.equal(upload.headers["X-Tessera-Private-Client"], h.values["private-client"]);
  assert.deepEqual(new Uint8Array(await upload.data.arrayBuffer()), png);
  assert.equal(h.fetches[0].options.headers, undefined);
  h.api.privateForget(h.api.settings());
});

test("locked private space waits for panel unlock before reading source files", async () => {
  const h = harness();
  const current = h.batch();
  current.destination = { path: "", private: true };
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "waiting");
  assert.match(h.messages.at(-1), /打开面板.*解锁/);
  assert.equal(h.fetches.length, 0);
  assert.equal(h.opened.length, 0);
});

test("Cloudflare challenge is reported so the user can verify in a tab", async () => {
  const h = harness({ fetch: () => { throw new TypeError("CORS"); }, gm: details => {
    if (details.url.startsWith("https://tessera.example")) return details.onload({ status: 200, responseText: '{"writable":true}' });
    details.onload({ status: 403, responseHeaders: "Server: cloudflare\r\ncf-mitigated: challenge\r\n", response: new Blob(["<title>Just a moment...</title>"]) });
  } });
  const current = h.batch();
  await h.api.runBatch();
  const entry = current.entries[0];
  assert.equal(entry.state, "error");
  assert.equal(entry.challenge, true);
  assert.match(entry.error, /人机验证/);
  const source = h.requests.find(request => request.details.url.startsWith("https://images.example")).details;
  assert.equal(source.headers["User-Agent"], undefined);
  assert.match(source.headers.Accept, /^image\//);
});

test("browser mode processes one file at a time", async () => {
  let active = 0, peak = 0;
  const h = harness({ fetch: async () => {
    peak = Math.max(peak, ++active);
    await tick();
    --active;
    return imageResponse();
  } });
  const current = h.batch([h.entry("https://images.example/a.png"), h.entry("https://images.example/b.png")]);
  await h.api.runBatch();
  assert.equal(peak, 1);
  assert.equal(current.entries.every(entry => entry.state === "completed"), true);
});

test("stop aborts active source and prevents queued uploads", async () => {
  const h = harness({ fetch: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }) });
  const current = h.batch([h.entry("https://images.example/a.png"), h.entry("https://images.example/b.png")]);
  const running = h.api.runBatch();
  await tick();
  h.api.stopBatch();
  await running;
  assert.equal(current.entries.every(entry => entry.state === "stopped"), true);
  assert.equal(h.fetches.length, 1);
  assert.equal(h.requests.some(request => request.details.method === "PUT"), false);
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("stop aborts active upload; late callbacks cannot mark it sent", async () => {
  let upload;
  const h = harness({ gm: details => {
    if (details.method === "PUT") { upload = details; return; }
    details.onload({ status: 200, responseText: '{"writable":true}' });
  } });
  const current = h.batch();
  const running = h.api.runBatch();
  await until(() => Boolean(upload));
  h.api.stopBatch();
  await running;
  upload.onload({ status: 200, responseText: JSON.stringify({ key: current.entries[0].path, size: png.length }) });
  await tick();
  assert.equal(current.entries[0].state, "stopped");
  assert.equal(h.requests.find(request => request.details.method === "PUT").aborted, true);
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("retry reuses destination path and marks sent only after confirmed storage", async () => {
  let uploads = 0;
  const h = harness({ gm: details => {
    if (details.method !== "PUT") return details.onload({ status: 200, responseText: '{"writable":true}' });
    if (++uploads === 1) return details.onload({ status: 503, responseText: '{"error":{"message":"try again"}}' });
    details.onload({ status: 200, responseText: JSON.stringify({ key: new URL(details.url).searchParams.get("path"), size: details.data.size }) });
  } });
  const current = h.batch();
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "error");
  assert.deepEqual(Array.from(h.values.sent || []), []);
  const target = current.entries[0].path;
  h.api.retryEntries(current.entries);
  await until(() => !current.running);
  assert.equal(current.entries[0].state, "completed");
  assert.equal(current.entries[0].path, target);
  assert.equal(uploads, 2);
});

test("successful HTTP response without storage acknowledgement remains failed", async () => {
  const h = harness({ gm: details => details.onload({ status: 200, responseText: details.method === "PUT" ? "<html>login</html>" : '{"writable":true}' }) });
  const current = h.batch();
  await h.api.runBatch();
  assert.equal(current.entries[0].state, "error");
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("binary JSON files are not JSON-stringified by the upload wrapper", async () => {
  const h = harness();
  const blob = new Blob(['{"a":1}'], { type: "application/json" });
  await h.api.api("PUT", "/api/v1/files?path=a.json", blob, { binary: true, contentType: "application/json" });
  assert.equal(h.requests[0].details.data, blob);
});

test("closing panel leaves transfer running with its original server and key", async () => {
  let resume;
  const h = harness({ fetch: () => new Promise(resolve => { resume = () => resolve(imageResponse()); }) });
  const current = h.batch();
  const running = h.api.runBatch();
  await tick();
  h.api.close();
  h.values.settings = { server: "https://changed.example", key: "NEW:secret", cookies: false };
  resume();
  await running;
  const upload = h.requests.find(request => request.details.method === "PUT").details;
  assert.equal(current.entries[0].state, "completed");
  assert.equal(new URL(upload.url).origin, "https://tessera.example");
  assert.equal(upload.headers.Authorization, "Bearer TEST:secret");
});

const parseResponse = { candidates: [
  { ticket: "t-720", name: "clip.mp4", group: "v", variant: "720p", size: 10 },
  { ticket: "t-1080", name: "clip-1080.mp4", group: "v", variant: "1080p", size: 20 },
  { ticket: "t-img", name: "cover.jpg", group: "i", size: 5 },
] };

test("server mode parses first: one row per group with variants and editable names", async () => {
  const h = harness({ gm: details => details.onload({ status: 200, responseText: JSON.stringify(
    details.url.endsWith("/parse") ? parseResponse : { tasks: [{ id: 7, status: "queued", key: "photos/x" }] }) }) });
  const current = h.batch([{ url: "https://cdn.example/clip.m3u8", type: "stream", state: "parsing", error: "", tasks: [], platform: null }]);
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.equal(current.entries.length, 2);
  const [video, image] = current.entries;
  assert.equal(video.state, "waiting");
  assert.equal(video.variants.length, 2);
  assert.equal(video.candidate.ticket, "t-720");
  assert.equal(video.type, "video");
  assert.equal(image.type, "image");
  video.candidate = video.variants[1];
  video.name = "我的视频.mp4";
  await h.api.runBatch();
  const creates = h.requests.filter(request => new URL(request.details.url).pathname === "/api/v1/downloads");
  assert.deepEqual(creates.map(request => JSON.parse(request.details.data)), [
    { items: [{ ticket: "t-1080", name: "我的视频.mp4" }], destination: "photos/" },
    { items: [{ ticket: "t-img", name: "cover.jpg" }], destination: "photos/" },
  ]);
  assert.equal(video.state, "submitted");
  assert.equal(h.fetches.length, 0);
});

test("server mode sends the cloud folder of each row as the item's folder", async () => {
  const h = harness({ gm: details => details.onload({ status: 200, responseText: JSON.stringify(
    details.url.endsWith("/parse") ? { candidates: [{ ticket: "t-a", group: "", name: "a.bin", size: 1, warnings: [] }] } : { tasks: [{ id: 8, status: "queued", key: "photos/x" }] }) }) });
  const current = h.batch([{ url: "https://cdn.example/a.bin", type: "file", state: "parsing", error: "", tasks: [], platform: null, folder: "相册/2024/" }]);
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.equal(current.entries[0].folder, "相册/2024/");
  await h.api.runBatch();
  const creates = h.requests.filter(request => new URL(request.details.url).pathname === "/api/v1/downloads");
  assert.deepEqual(creates.map(request => JSON.parse(request.details.data)), [
    { items: [{ ticket: "t-a", name: "a.bin", folder: "相册/2024/" }], destination: "photos/" },
  ]);
});

test("server parse sends direct links in batches of 20 and keeps per-row results", async () => {
  const batches = [];
  const h = harness({
    gm: details => details.onload({ status: 200, responseText: JSON.stringify(
      details.url.endsWith("/parse") ? { candidates: [{ ticket: "t-single", group: "", name: "x.bin", size: 1, warnings: [] }] } : { tasks: [] }) }),
    parseBatch: (details) => {
      const items = JSON.parse(details.data).items;
      batches.push(items.length);
      const results = items.map((item, index) => index === 1 ? { error: "来源返回 403" } : index === 2 ? { error: "排队超时", retry: true }
        : { candidates: [{ ticket: `t-${batches.length}-${index}`, group: "0:0", name: `f${index}.bin`, size: 1, warnings: [] }] });
      details.onload({ status: 200, responseText: JSON.stringify({ results }) });
    } });
  const rows = Array.from({ length: 25 }, (_, n) => ({ url: `https://cdn.example/${n}.bin`, type: "file", state: "parsing", error: "", tasks: [], platform: null }));
  rows.push({ url: "https://x.com/u/status/1", type: "file", state: "parsing", error: "", tasks: [], platform: "x" });
  const current = h.batch(rows);
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.deepEqual(batches.sort((a, b) => b - a), [20, 5], "直链每 20 个合成一个请求");
  const single = h.requests.filter(request => new URL(request.details.url).pathname === "/api/v1/downloads/parse");
  assert.equal(single.length, 3, "平台链接与超出时间预算的两项单独解析");
  assert.ok(single.some(request => JSON.parse(request.details.data).input === "https://x.com/u/status/1"));
  const failed = current.entries.filter(entry => entry.state === "parse-error");
  assert.equal(failed.length, 2, "单项失败只标红该行");
  assert.ok(failed.every(entry => /403/.test(entry.error)));
  assert.equal(current.entries.filter(entry => entry.state === "waiting").length, 24);
});

test("server parse falls back to single requests when the server has no batch endpoint", async () => {
  const h = harness({
    gm: details => details.onload({ status: 200, responseText: JSON.stringify({ candidates: [{ ticket: "t", group: "", name: "a.bin", size: 1, warnings: [] }] }) }),
    parseBatch: details => details.onload({ status: 404, responseText: '{"error":{"message":"not found"}}' }) });
  const current = h.batch([0, 1, 2].map(n => ({ url: `https://cdn.example/${n}.bin`, type: "file", state: "parsing", error: "", tasks: [], platform: null })));
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.ok(current.entries.every(entry => entry.state === "waiting"));
  assert.equal(h.requests.filter(request => new URL(request.details.url).pathname === "/api/v1/downloads/parse").length, 3);
});

test("private server mode directly creates the selected renamed candidates", async () => {
  let id = 0;
  const h = harness({ privateStatus: { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 250 },
    gm: details => jsonReply(details, details.url.endsWith("/parse") ? parseResponse : { tasks: [{ id: ++id, status: "completed" }] }) });
  const current = h.batch([{ url: "https://cdn.example/clip.m3u8", type: "stream", state: "parsing", error: "", tasks: [], platform: null }]);
  current.mode = "server";
  current.destination = { path: "", private: true };
  await h.api.parseEntries(current, current.entries.slice());
  current.entries[1].name = "封面.jpg";
  await h.api.runBatch();
  assert.equal(h.opened.length, 0);
  const creates = h.requests.filter(request => request.details.url.endsWith("/api/v1/private/downloads"));
  assert.deepEqual(creates.flatMap(request => JSON.parse(request.details.data).items.map(item => [item.ticket, item.name])),
    [["t-720", "clip.mp4"], ["t-img", "封面.jpg"]]);
  assert.equal(h.requests.some(request => request.details.url.endsWith("/api/v1/downloads")), false);
  assert.ok(current.entries.every(entry => entry.state === "submitted"));
  h.api.privateForget(h.api.settings());
});

test("server parse failure is skipped at start and can be re-parsed", async () => {
  let fail = true;
  const h = harness({ gm: details => {
    if (details.url.endsWith("/parse") && fail) return details.onload({ status: 400, responseText: '{"error":{"message":"来源拒绝"}}' });
    details.onload({ status: 200, responseText: JSON.stringify(details.url.endsWith("/parse") ? { candidates: [parseResponse.candidates[2]] } : { tasks: [{ id: 9, status: "queued" }] }) });
  } });
  const current = h.batch([
    { url: "https://cdn.example/a.jpg", type: "image", state: "parsing", error: "", tasks: [], platform: null },
  ]);
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.equal(current.entries[0].state, "parse-error");
  assert.match(current.entries[0].error, /来源拒绝/);
  fail = false;
  await h.api.retryEntries([current.entries[0]]);
  await until(() => current.entries[0].state === "submitted");
  assert.equal(current.entries[0].candidate.ticket, "t-img");
});

test("finished rows can be cleared; clearing the last row drops the batch", async () => {
  const h = harness();
  const current = h.batch([h.entry("https://images.example/a.jpg"), h.entry("https://images.example/b.jpg")]);
  await h.api.runBatch();
  assert.ok(current.entries.every(entry => entry.state === "completed"));
  h.api.clearEntries([current.entries[0]]);
  assert.equal(current.entries.length, 1);
  assert.equal(h.api.getBatch(), current);
  h.api.clearEntries([current.entries[0]]);
  assert.equal(h.api.getBatch(), null);
  // 已保存的文件不受影响：清除不会发出任何删除请求。
  assert.equal(h.requests.some(request => request.details.url.endsWith("/delete")), false);
});

test("a running batch cannot be cleared", () => {
  const h = harness();
  const current = h.batch();
  current.started = true;
  current.entries[0].state = "downloading";
  h.api.clearBatch();
  assert.equal(h.api.getBatch(), current);
  assert.match(h.messages.at(-1), /还有文件在传输/);
});


// ---------- 发给文件助手 ----------

function element(tag, attrs = {}, parent = null, extra = {}) {
  return { nodeType: 1, tagName: tag.toUpperCase(), parentElement: parent, getAttribute: name => attrs[name] ?? null,
    closest: selector => { for (let node = parent; node; node = node.parentElement) if (node.tagName === "A" && node.getAttribute("href")) return node; return null; },
    ...extra };
}

test("网页快照只在受支持的管理器中匿名补存已加载的跨站原图", async () => {
  const url = "https://assets.example/icon.png";
  const source = new URL("https://gallery.example/");
  const node = { currentSrc: url, complete: true, naturalWidth: 64, naturalHeight: 64 };
  const image = { url, node, painted: true, exact: true };
  const options = { signal: new AbortController().signal, cookies: true, maxBytes: 1024 };
  const fetch = () => { throw new TypeError("CORS"); };
  const h = harness({ fetch, gmInfo: { scriptHandler: "Tampermonkey", version: "5.4.1" },
    gm: details => details.onload({ status: 200, finalUrl: details.url, response: new Blob([png]) }) });
  const optOut = await h.api.readSnapshotImage(image, source, options);
  assert.equal(optOut.failure, "read");
  assert.equal(optOut.crossOriginRead, true);
  assert.equal(h.requests.length, 0);
  const result = await h.api.readSnapshotImage(image, source, { ...options, allowAnonymous: true });
  assert.equal(result.mime, "image/png");
  assert.equal(h.fetches[0].options.credentials, "omit");
  assert.equal(h.fetches[0].options.redirect, "error");
  const last = h.requests[0].details;
  assert.equal(last.url, url);
  assert.equal(last.anonymous, true);
  assert.equal(last.redirect, "error");
  assert.equal(last.headers, undefined);
  assert.equal(last.cookie, undefined);

  const signedUrl = url + "?token=discard";
  const signed = { ...image, url: signedUrl, node: { ...node, currentSrc: signedUrl } };
  assert.equal((await h.api.readSnapshotImage(signed, source, { ...options, allowAnonymous: true })).failure, "read");
  assert.equal((await h.api.readSnapshotImage({ ...image, node: { ...node, currentSrc: signedUrl } }, source, { ...options, allowAnonymous: true })).failure, "read");
  assert.equal(h.requests.length, 1);

  const unsupported = harness({ fetch, gmInfo: { scriptHandler: "Violentmonkey", version: "9.0" } });
  assert.equal((await unsupported.api.readSnapshotImage(image, source, { ...options, allowAnonymous: true })).failure, "read");
  assert.equal(unsupported.requests.length, 0);

  const oldVersion = harness({ fetch, gmInfo: { scriptHandler: "Tampermonkey", version: "4.18.0" } });
  assert.equal((await oldVersion.api.readSnapshotImage(image, source, { ...options, allowAnonymous: true })).failure, "read");
  assert.equal(oldVersion.requests.length, 0);

  const redirected = harness({ fetch, gmInfo: { scriptHandler: "Tampermonkey", version: "5.5.1" },
    gm: details => details.onload({ status: 200, finalUrl: source.href, response: new Blob([png]) }) });
  assert.equal((await redirected.api.readSnapshotImage(image, source, { ...options, allowAnonymous: true })).failure, "read");
});

test("网页快照可通过脚本猫补存图片，并保留匿名和禁止重定向的设置", async () => {
  const url = "https://assets.example/icon.png";
  const source = new URL("https://gallery.example/");
  const image = { url, node: { currentSrc: url, complete: true, naturalWidth: 64, naturalHeight: 64 }, painted: true, exact: true };
  const options = { signal: new AbortController().signal, cookies: true, maxBytes: 1024, allowAnonymous: true };
  const fetch = () => { throw new TypeError("CORS"); };
  for (const version of ["1.2.0", "1.5.2"]) {
    const h = harness({ fetch, gmInfo: { scriptHandler: "ScriptCat", version },
      gm: details => details.onload({ status: 200, finalUrl: details.url, response: new Blob([png]) }) });
    assert.equal((await h.api.readSnapshotImage(image, source, options)).mime, "image/png");
    assert.equal(h.requests.length, 1);
    const { anonymous, redirect, cookie, headers } = h.requests[0].details;
    assert.equal(anonymous, true);
    assert.equal(redirect, "error");
    assert.equal(cookie, undefined);
    assert.equal(headers, undefined);
  }
  for (const version of ["0.17.0", "1.1.2", "1.2.0-beta.1"]) {
    const h = harness({ fetch, gmInfo: { scriptHandler: "ScriptCat", version } });
    assert.equal((await h.api.readSnapshotImage(image, source, options)).failure, "read");
    assert.equal(h.requests.length, 0);
  }
});

test("目录快照过滤导航和隐藏轮播、保留卡片与同源背景图", async () => {
  const page = "https://gallery.example/catalog";
  function element(tagName, attrs, ...parts) {
    const childNodes = parts.map(part => typeof part === "string" ? { nodeType: 3, nodeValue: part, textContent: part } : part);
    const children = childNodes.filter(part => part.nodeType === 1);
    const classes = (attrs.class || "").split(" ");
    const node = {
      nodeType: 1, tagName, childNodes, children, childElementCount: children.length, hidden: attrs.hidden, style: attrs.style,
      getAttribute: name => attrs[name] ?? null, classList: Object.assign(classes, { contains: name => classes.includes(name) }),
      textContent: childNodes.map(child => child.textContent).join(""),
      matches(selectors) {
        return selectors.split(",").some(selector => {
          selector = selector.trim();
          if (selector.startsWith(".")) return classes.includes(selector.slice(1));
          if (selector === "a[href]") return tagName === "A" && Boolean(attrs.href);
          if (selector === '[itemprop="name"]') return attrs.itemprop === "name";
          return selector.toUpperCase() === tagName;
        });
      },
      closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); },
      querySelectorAll(selector) { return children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); },
      contains(part) { return this === part || children.some(child => child.contains(part)); },
      getBoundingClientRect: () => ({ width: 240, height: 100 }),
    };
    if (tagName === "IMG") Object.assign(node, { currentSrc: attrs.src || "", complete: Boolean(attrs.src), naturalWidth: 64, naturalHeight: 64 });
    for (const child of children) child.parentElement = node;
    return node;
  }
  const makeCard = (name, imgAttrs) => element("LI", {}, element("A", { href: "/apps/" + name },
    element("IMG", { alt: name, ...imgAttrs }), element("H3", {}, name), element("P", { class: "describe" }, name + " 的说明")));
  const body = element("BODY", {},
    element("DIV", { class: "main-navbar" }, "站点导航", element("IMG", { src: "https://gallery.example/logo.png" })),
    element("A", { href: "/feature" }, element("SPAN", { style: { backgroundImage: 'url("/cover.png")' } })),
    element("H2", {}, "应用推荐"),
    element("DIV", {}, element("UL", { class: "swiper-slide swiper-slide-active" },
      makeCard("甲", { src: "https://gallery.example/icon.png" }), makeCard("乙", { "data-src": "/lazy.png" }), makeCard("丙", { src: "https://gallery.example/icon.png" })),
    element("UL", { class: "swiper-slide" }, makeCard("不可见", { src: "https://gallery.example/hidden.png" }))));
  const h = harness();
  const snapshot = h.api.collectWebSnapshot({ title: "目录", body, querySelector: () => null }, page);
  const result = await h.api.packWebSnapshot(snapshot, { cookies: true }, new AbortController().signal, () => {});
  assert.equal(result.missing, 0);
  const bytes = Buffer.from(await result.blob.arrayBuffer());
  const files = new Map();
  for (let offset = 0; bytes.readUInt32LE(offset) === 0x04034b50;) {
    const length = bytes.readUInt16LE(offset + 26);
    const data = offset + 30 + length + bytes.readUInt16LE(offset + 28);
    const end = data + bytes.readUInt32LE(offset + 22);
    files.set(bytes.toString("utf8", offset + 30, offset + 30 + length), bytes.subarray(data, end));
    offset = end;
  }
  const article = files.get("article.md").toString();
  assert.match(article, /应用推荐[\s\S]*<!-- tessera:grid:0 -->\n[\s\S]*\[甲\][\s\S]*<!-- \/tessera:grid -->/);
  assert.doesNotMatch(article, /站点导航|不可见/);
  const { grids } = JSON.parse(files.get("layout.json"));
  assert.deepEqual(grids[0].items.map(item => item.title), ["甲", "乙", "丙"]);
  assert.equal(grids[0].items[0].description, "甲 的说明");
  assert.equal(grids[0].items[0].image, grids[0].items[2].image);
  assert.deepEqual(h.fetches.map(request => request.url), ["/cover.png", "/icon.png", "/lazy.png"].map(path => new URL(path, page).href));

  const main = element("MAIN", {}, element("ARTICLE", {}, element("P", {}, "文章正文")),
    element("ARTICLE", { hidden: true }, "隐藏内容"), element("SECTION", {}, "其他推荐"));
  const articleSnapshot = h.api.collectWebSnapshot({ title: "文章", querySelector: () => main }, page);
  assert.equal(articleSnapshot.markdown, "文章正文");
});

test("page snapshot clusters images by element path and keeps only pagination links", () => {
  const h = harness();
  const html = element("html");
  const body = element("body", {}, html);
  const grid = element("div", { class: "gallery grid-3" }, body);
  const link1 = element("a", { href: "/full/1.jpg", class: "item-12" }, grid);
  const link2 = element("a", { href: "/full/2.jpg", class: "item-13" }, grid);
  const doc = {
    title: "  相册  第 1 页 ",
    images: [
      element("img", { class: "thumb", src: "/t/1.jpg", srcset: "/s/1.jpg 400w, /l/1.jpg 1600w" }, link1, { currentSrc: "https://gallery.example/s/1.jpg", naturalWidth: 400, naturalHeight: 300 }),
      element("img", { class: "thumb", "data-src": "/lazy/2.jpg", src: "data:image/gif;base64,R0lGOD" }, link2, { naturalWidth: 0 }),
      element("img", { class: "icon", src: "/i.png" }, body, { naturalWidth: 16, naturalHeight: 16 }),
    ],
    querySelectorAll: () => [
      element("a", { href: "/album?page=2", class: "next" }, body, { textContent: " 下一页 " }),
      element("a", { href: "/about" }, body, { textContent: "关于我们" }),
      element("a", { href: "/album?page=3" }, body, { textContent: "3" }),
    ],
  };
  const snapshot = h.api.pageSnapshot(doc, "https://gallery.example/album?page=1");
  assert.equal(snapshot.title, "相册 第 1 页");
  assert.equal(snapshot.images.length, 2, "tiny icons are skipped");
  assert.equal(snapshot.images[0].path, "body>div.gallery>a.item-*>img.thumb");
  assert.equal(snapshot.images[1].path, snapshot.images[0].path, "numeric class suffixes cluster together");
  assert.equal(snapshot.images[0].urls.srcset, "https://gallery.example/l/1.jpg");
  assert.equal(snapshot.images[0].urls.href, "https://gallery.example/full/1.jpg");
  assert.equal(snapshot.images[1].urls["data-src"], "https://gallery.example/lazy/2.jpg");
  assert.equal(snapshot.images[1].urls.src, undefined, "data: URLs are dropped");
  assert.equal(snapshot.links.map(link => link.text).join("|"), "下一页|3");
});

test("assistant page storage enforces limits, origin and expiry", () => {
  const h = harness();
  const page = (n, images = 1) => ({ url: `https://gallery.example/p/${n}`, title: "", images: Array.from({ length: images }, (_, i) => ({ path: "img", urls: { src: `https://cdn.example/${n}-${i}.jpg` } })), links: [] });
  h.api.addAssistantPage(page(1));
  h.api.addAssistantPage(page(1));
  assert.equal(h.api.assistantPages().length, 1, "same URL replaces the stored page");
  h.api.addAssistantPage(page(2));
  assert.equal(h.api.assistantPages().length, 2);
  assert.equal(h.api.assistantPages("https://other.example").length, 0, "other origins do not see the pages");
  assert.throws(() => h.api.addAssistantPage(page(3, 5000)), /图片候选/);
  h.values["assistant-pages"].savedAt -= 25 * 3600 * 1000;
  assert.equal(h.api.assistantPages().length, 0, "pages expire after 24 hours");
});

test("sending pages waits for the Tessera page and verifies origin and nonce", async () => {
  let posted = [];
  let listenersRef;
  const tab = { closed: false, postMessage: (message, origin) => posted.push({ message, origin }) };
  const h = harness({ open: (url, target, listeners) => { listenersRef = listeners; tab.url = url; return tab; } });
  const pages = [{ url: "https://gallery.example/album", title: "", images: [{ path: "img", urls: { src: "https://cdn.example/1.jpg" } }], links: [] }];
  const done = h.api.sendAssistantPages("https://tessera.example/", pages);
  const nonce = /assistant-page=([0-9a-f]+)&from=https%3A%2F%2Fgallery.example/.exec(tab.url)[1];
  const emit = (origin, data) => listenersRef.forEach(listener => listener({ origin, data }));
  emit("https://evil.example", { source: "tessera", nonce, type: "page-ready" });
  emit("https://tessera.example", { source: "tessera", nonce: "wrong", type: "page-ready" });
  assert.equal(posted.length, 0, "foreign origins and nonces are ignored");
  emit("https://tessera.example", { source: "tessera", nonce, type: "page-ready" });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].origin, "https://tessera.example");
  assert.equal(posted[0].message.type, "page-snapshot");
  assert.equal(posted[0].message.pages.length, 1);
  emit("https://tessera.example", { source: "tessera", nonce, type: "page-ack", ok: true });
  await done;
});

test("detected resources accumulate across popups and page changes until cleared manually", () => {
  // 网页每点一个标签弹出一组图片：上一组离开 DOM、地址也可能变化，已探测的资源都要保留，便于一次发送多组。
  let images = [];
  const img = src => ({ currentSrc: src, src, naturalWidth: 1200, naturalHeight: 800 });
  const h = harness({ dom: selector => selector === "img" ? images : [] });
  const urls = () => [...h.api.collect()].map(item => item.url).sort();
  images = [1, 2, 3].map(n => img(`https://charts.example/a-${n}.png`));
  assert.equal(urls().length, 3);
  images = [1, 2, 3].map(n => img(`https://charts.example/b-${n}.png`));
  assert.equal(urls().length, 6, "上一个弹窗的图片离开 DOM 后仍保留");
  h.api.addItem("https://cdn.example/clip.mp4", "video", { source: "网络" });
  h.api.setActive(true);
  h.context.location.href = "https://gallery.example/album?tab=2";
  h.api.checkNavigation();
  images = [];
  assert.deepEqual(urls(), [
    "https://cdn.example/clip.mp4",
    ...[1, 2, 3].map(n => `https://charts.example/a-${n}.png`),
    ...[1, 2, 3].map(n => `https://charts.example/b-${n}.png`),
  ].sort(), "单页应用换页不清除已探测的资源");
  h.api.setActive(false);
});

// ---------- iOS Userscripts（只有异步 GM.*）：关键流程与 Tampermonkey 环境一致 ----------

test("async GM: settings preload, browser upload and sent records persist through GM.setValue", async () => {
  const h = harness({ manager: "async" });
  await h.ready;
  assert.equal(h.api.HAS_MENU, false);
  assert.equal(h.api.dormantFab(), true);
  const current = h.batch();
  await h.api.runBatch();
  const entry = current.entries[0];
  assert.equal(entry.state, "completed");
  const upload = h.requests.find(request => request.details.method === "PUT").details;
  assert.equal(upload.headers.Authorization, "Bearer TEST:secret");
  assert.deepEqual(new Uint8Array(await upload.data.arrayBuffer()), png);
  await tick();
  assert.deepEqual(Array.from(h.values.sent), [entry.url]);
});

test("async GM: server mode parses and creates download tasks", async () => {
  const h = harness({ manager: "async", gm: details => details.onload({ status: 200, responseText: JSON.stringify(
    details.url.endsWith("/parse") ? parseResponse : { tasks: [{ id: 7, status: "queued", key: "photos/x" }] }) }) });
  await h.ready;
  const current = h.batch([{ url: "https://cdn.example/clip.m3u8", type: "stream", state: "parsing", error: "", tasks: [], platform: null }]);
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  await h.api.runBatch();
  const creates = h.requests.filter(request => new URL(request.details.url).pathname === "/api/v1/downloads");
  assert.equal(creates.length, 2);
  assert.equal(current.entries[0].state, "submitted");
});

test("async GM: without GM_cookie only same-host document cookies are used", async () => {
  const h = harness({ manager: "async" });
  await h.ready;
  assert.equal(await h.api.cookieHeader("https://gallery.example/image.png"), "visible=page");
  assert.equal(await h.api.cookieHeader("https://cdn.example/image.png"), "");
});

test("async GM: tabs, clipboard and stopping an upload use the GM.* API", async () => {
  let upload;
  const h = harness({ manager: "async", gm: details => {
    if (details.method === "PUT") { upload = details; return; }
    details.onload({ status: 200, responseText: '{"writable":true}' });
  } });
  await h.ready;
  h.api.openTab("https://tessera.example/?view=downloads");
  h.api.copy("curl 'https://cdn.example/a.mp4'");
  await tick();
  assert.deepEqual(h.opened, ["https://tessera.example/?view=downloads"]);
  assert.deepEqual(h.copied, ["curl 'https://cdn.example/a.mp4'"]);
  const current = h.batch();
  const running = h.api.runBatch();
  await until(() => Boolean(upload));
  h.api.stopBatch();
  await running;
  assert.equal(current.entries[0].state, "stopped");
  assert.equal(h.requests.find(request => request.details.method === "PUT").aborted, true);
  assert.deepEqual(Array.from(h.values.sent || []), []);
});

test("sync GM: settings and clipboard keep using GM_* directly", async () => {
  const h = harness();
  await h.ready;
  assert.equal(h.api.HAS_MENU, true);
  assert.equal(h.api.dormantFab(), false);
  h.api.copy("text");
  assert.deepEqual(h.copied, ["text"]);
});

for (const manager of ["sync", "async"]) {
  test(`resource sizes come from timing, HEAD, or a one-byte range probe (${manager})`, async () => {
    const seen = [];
    const h = harness({ manager, gm: (details, record) => {
      seen.push({ method: details.method, url: details.url, headers: details.headers });
      const url = new URL(details.url);
      if (url.pathname === "/head.mp4") return details.onload({ status: 200, readyState: 4, responseHeaders: "content-type: video/mp4\r\ncontent-length: 1048576\r\n" });
      if (url.pathname === "/range.zip") {
        if (details.method === "HEAD") return details.onload({ status: 405, readyState: 4, responseHeaders: "" });
        // 响应头一到就读出总大小并中止，不下载内容。
        return details.onreadystatechange({ status: 206, readyState: 2, responseHeaders: "content-range: bytes 0-0/5000\r\ncontent-length: 1\r\n" });
      }
      details.onload({ status: 403, readyState: 4, responseHeaders: "server: cloudflare\r\n" });
    } });
    await h.ready;
    assert.equal(h.api.timingSize({ decodedBodySize: 2048 }, "image"), 2048);
    assert.equal(h.api.timingSize({ decodedBodySize: 2048 }, "video"), 0, "media timing only covers a loaded range");
    h.api.noteMeta("https://cdn.example/a.jpg", 2048, [1920, 1080]);
    assert.equal(h.api.describe({ url: "https://cdn.example/a.jpg", type: "image" }), "图片 · 2.0 KB · 1920×1080 · cdn.example");
    assert.equal(await h.api.requestSize("https://media.example/head.mp4"), 1048576);
    assert.equal(await h.api.requestSize("https://files.example/range.zip"), 5000);
    assert.equal(await h.api.requestSize("https://blocked.example/x.bin"), 0);
    assert.deepEqual(seen.filter(item => item.url.includes("range.zip")).map(item => item.method), ["HEAD", "GET"]);
    assert.equal(seen.find(item => item.method === "GET").headers.Range, "bytes=0-0");
    for (const request of seen) {
      assert.equal(request.headers?.Authorization, undefined, "Tessera key must not reach the source");
      assert.equal(request.headers?.["User-Agent"], undefined);
    }
    const range = h.requests.find(request => request.details.url.includes("range.zip") && request.details.method === "GET");
    assert.equal(range.aborted, true, "range probe stops after headers");
  });
}

test("size probing runs at most three requests and skips playlists", async () => {
  const pending = [];
  const h = harness({ gm: details => { pending.push(details); } });
  for (let i = 0; i < 5; i++) h.api.wantSize({ url: `https://media.example/${i}.mp4`, type: "video" });
  h.api.wantSize({ url: "https://media.example/list.m3u8", type: "stream" });
  h.api.wantSize({ url: "https://media.example/0.mp4", type: "video" });
  await until(() => pending.length === 3);
  const state = h.api.probeState();
  assert.equal(state.probing, 3);
  assert.equal(state.queued, 2);
  pending[0].onload({ status: 200, readyState: 4, responseHeaders: "content-length: 10\r\n" });
  await until(() => pending.length === 4);
  assert.ok(!pending.some(details => details.url.includes("m3u8")));
  assert.equal(pending.filter(details => details.url.endsWith("/0.mp4")).length, 1, "each address is probed once");
  assert.equal(h.api.describe({ url: "https://media.example/0.mp4", type: "video" }), "视频 · 10 B · media.example");
});

// Cloud fixtures model the provider page's actual Vue/React selection boundaries. No provider is contacted.
const reactSelection = props => ({ __reactFiber$fixture: { type: "div", return: { type() {}, pendingProps: props } } });
const jsonReply = (details, value, extra = {}) => details.onload({ status: 200, responseText: JSON.stringify(value), ...extra });
const md5 = value => createHash("md5").update(value).digest("hex");
function cloudFixture(provider) {
  const name = `来自 ${provider} 的'原文件'.bin`;
  const vue = selectedList => ({ __vue__: { selectedList } });
  const tokenStorage = { credentials_client: { token_type: "Bearer", access_token: "SOURCE_TOKEN", user_id: "user", expires_at: "2099-01-01" },
    captcha_client: { token: "SOURCE_CAPTCHA", captcha_token: "SOURCE_CAPTCHA", expires_at: "2099-01-01" }, deviceid: "0123456789abcdef0123456789abcdef" };
  const fixtures = {
    baidu: { url: "https://pan.baidu.com/disk/main", query: selector => selector === ".wp-s-core-pan" ? vue([
      { fs_id: 101, server_filename: name, size: 42, isdir: 0 },
    ]) : null },
    aliyun: { url: "https://www.alipan.com/drive/file/all", storage: { token: { token_type: "Bearer", access_token: "ALI_TOKEN" } },
      query: selector => selector.startsWith('[class^="node-list-table-view--"]') ? reactSelection({ selectedKeys: "a1", dataSource: [
        { fileId: "a1", driveId: "drive1", name, size: 42, type: "file" }, { fileId: "a2", name: "other", type: "file" },
      ] }) : null },
    mcloud: { url: "https://yun.139.com/w/#/main", documentCookie: "authorization=Bearer%20MOBILE_TOKEN", query: selector => selector === ".main_file_list"
      ? { __vue__: { selectList: [{ item: { contentID: "m1", contentName: name, contentSize: 42 } }] } } : null },
    tcloud: { url: "https://cloud.189.cn/web/main", query: selector => selector === ".c-file-list" ? vue([{ fileId: "t1", fileName: name, size: 42, isFolder: false }]) : null },
    xunlei: { url: "https://pan.xunlei.com/", storage: tokenStorage, dom: selector => selector.includes("SourceListItem")
      ? [{ __vue__: { selected: ["x1"], info: { id: "x1", name, size: 42, kind: "drive#file" } } }] : [] },
    guangya: { url: "https://www.guangyapan.com/", storage: tokenStorage, query: selector => selector.startsWith(".swangpan-file-list")
      ? reactSelection({ dataSource: [{ fileId: "g1", fileName: name, fileSize: 42, resType: 1 }], selectedItems: ["g1"] }) : null },
    quark: { url: "https://pan.quark.cn/list/all", documentCookie: "__pugs=SOURCE_COOKIE", gmCookies: [{ name: "__pugs", value: "SOURCE_COOKIE" }], query: selector => selector === ".file-list"
      ? reactSelection({ list: [{ fid: "q1", file_name: name, size: 42, file: true }, { fid: "other", file_name: "other", file: true }], selectedRowKeys: ["q1"] }) : null },
    uc: { url: "https://drive.uc.cn/list/all", query: selector => selector === ".file-list"
      ? reactSelection({ list: [{ fid: "u1", file_name: name, size: 42, file: true }], selectedRowKeys: ["u1"] }) : null },
    "123pan": { url: "https://www.123pan.com/", storage: { authorToken: "PAN123_TOKEN", LoginUuid: "login-uuid" },
      query: selector => selector.startsWith(".ant-table-wrapper") ? reactSelection({ dataSource: [
        { FileId: 123, FileName: name, Size: 42, Type: 0, Etag: "file-etag", S3KeyFlag: "s3-key" },
        { FileId: 124, FileName: "unselected", Size: 42, Type: 0 },
      ], rowSelection: { selectedRowKeys: [123] } }) : null },
  };
  return { ...fixtures[provider], name };
}

function cloudReply(provider, details) {
  const url = new URL(details.url);
  const data = details.data ? JSON.parse(details.data) : null;
  if (provider === "baidu") {
    // 选中的文件夹按 LinkSwift 展开；夹具中的文件夹是空的。
    if (url.searchParams.get("method") === "list") return jsonReply(details, { errno: 0, list: [] });
    assert.deepEqual(JSON.parse(url.searchParams.get("fsids")), [101]);
    assert.equal(url.searchParams.get("access_token"), "BAIDU_TOKEN");
    return jsonReply(details, { errno: 0, list: [{ fs_id: 101, dlink: "https://d.pcs.baidu.com/download/file" }] });
  }
  if (provider === "aliyun") {
    assert.deepEqual(data, { drive_id: "drive1", file_id: "a1" });
    assert.equal(details.headers.Authorization, "Bearer ALI_TOKEN");
    return jsonReply(details, { url: "https://files.example/ali.bin" });
  }
  if (provider === "mcloud") {
    assert.deepEqual(data, { fileId: "m1" });
    assert.equal(details.headers.Authorization, "Bearer MOBILE_TOKEN");
    const [time, nonce, sign] = details.headers["Mcloud-Sign"].split(",");
    assert.equal(nonce.length, 16, "the upstream undefined-prefix nonce bug is fixed");
    const sorted = encodeURIComponent(JSON.stringify(data).replace(/\s*/g, "")).split("").sort().join("");
    assert.equal(sign, md5(md5(btoa(sorted)) + md5(`${time}:${nonce}`)).toUpperCase());
    return jsonReply(details, { success: true, data: { url: "https://files.example/mobile.bin" } });
  }
  if (provider === "tcloud") {
    if (url.pathname.endsWith("ssoH5.action")) return details.onload({ status: 200, finalUrl: "https://cloud.189.cn/web/main?accessToken=TELECOM_TOKEN" });
    assert.equal(url.searchParams.get("fileId"), "t1");
    assert.equal(details.headers.Signature, md5(`AccessToken=TELECOM_TOKEN&Timestamp=${details.headers.Timestamp}&fileId=t1`));
    return jsonReply(details, { res_code: 0, fileDownloadUrl: "https://files.example/telecom.bin" });
  }
  if (provider === "xunlei") {
    assert.equal(details.headers.Authorization, "Bearer SOURCE_TOKEN");
    assert.equal(details.headers["X-Captcha-Token"], "SOURCE_CAPTCHA");
    return jsonReply(details, { web_content_link: "https://files.example/xunlei.bin" });
  }
  if (provider === "guangya") {
    assert.deepEqual(data, { fileId: "g1" });
    assert.equal(details.headers["X-Captcha-Token"], "SOURCE_CAPTCHA");
    return jsonReply(details, { code: 0, data: { signedURL: "https://files.example/guangya.bin" } });
  }
  if (provider === "quark" || provider === "uc") {
    if (url.hostname === "drive-social-api.quark.cn") return jsonReply(details, { code: 0, data: { token: "SOCIAL_TOKEN" } });
    assert.deepEqual(data.fids, [provider === "quark" ? "q1" : "u1"]);
    if (provider === "quark") assert.equal(data.token, "SOCIAL_TOKEN");
    return jsonReply(details, { code: 0, data: [{ fid: data.fids[0], download_url: `https://dl.${provider === "quark" ? "quark.cn" : "uc.cn"}/file.bin` }] });
  }
  assert.equal(provider, "123pan");
  assert.equal(data.fileId, 123);
  assert.equal(data.s3keyFlag, "s3-key");
  assert.equal(details.headers.Authorization, "Bearer PAN123_TOKEN");
  assert.equal(details.headers.LoginUuid, "login-uuid");
  return jsonReply(details, { code: 0, data: { dispatchList: [{ prefix: "https://files.example" }], downloadPath: "/123.bin" } });
}

for (const manager of ["sync", "async"]) for (const isolated of [false, true]) for (const provider of ["baidu", "aliyun", "mcloud", "tcloud", "xunlei", "guangya", "quark", "uc", "123pan"]) {
  test(`cloud ${provider}: selected file to parse ticket and task, with isolated credentials (${manager}, ${isolated ? "content realm" : "page access"})`, async () => {
    const fixture = cloudFixture(provider);
    const h = harness({ ...fixture, manager, isolated, bridge: isolated && manager === "sync" ? "privileged" : "dom", gm: details => {
      if (new URL(details.url).hostname !== "tessera.example") {
        assert.ok(!JSON.stringify(details).includes("TEST:secret"), "the Tessera credential never reaches a provider");
        // 与 LinkSwift 一致：百度自盘、夸克、UC、123 以客户端身份取链，其余网盘保持浏览器身份。
        const identity = { baidu: "pan.baidu.com", quark: "QuarkPC/", uc: "uc-cloud-drive/", "123pan": "123pan/" }[provider];
        const agent = details.headers["User-Agent"];
        if (identity) assert.ok(agent?.includes(identity), `${provider} uses the LinkSwift client User-Agent`);
        else assert.equal(agent, undefined, `${provider} keeps the browser User-Agent`);
        assert.equal(details.headers.Origin, new URL(fixture.url).origin);
        assert.equal(details.headers.Referer, new URL(fixture.url).origin + "/");
        return cloudReply(provider, details);
      }
      if (details.url.endsWith("/parse")) {
        const body = JSON.parse(details.data);
        assert.equal(body.download_type, "http");
        assert.ok(!body.input.includes("tessera-"), "submit the resolved download URL, not the synthetic selection identity");
        assert.ok(body.input.includes("-o '来自 "), "pass the cloud filename even when the CDN has no filename");
        if (provider === "baidu") assert.ok(body.input.includes("User-Agent: pan.baidu.com"));
        if (provider === "quark") assert.ok(body.input.includes("Cookie: __pugs=SOURCE_COOKIE"));
        if (provider === "aliyun") assert.ok(!body.input.includes("ALI_TOKEN"), "API OAuth token is not a download header");
        return jsonReply(details, { candidates: [{ ticket: "sealed-ticket", name: "cdn.bin", kind: "http", size: 42 }] });
      }
      const body = JSON.parse(details.data);
      assert.deepEqual(body, { items: [{ ticket: "sealed-ticket", name: fixture.name }], destination: "photos/" });
      return jsonReply(details, { tasks: [{ id: 21, status: "queued", key: "photos/file.bin" }] });
    } });
    await h.ready;
    h.api.gm.set("cloud-baidu-token", { token: "BAIDU_TOKEN", expires: Date.now() + 3600000 });
    const sources = await h.api.cloudSources(h.api.cloudOf());
    assert.equal(sources.length, 1, "ignore folders and unselected files");
    assert.equal(sources[0].name, fixture.name);
    const current = h.batch(sources.map(item => ({ ...item, sourceName: item.name, type: "file", state: "parsing", tasks: [], error: "" })));
    current.mode = "server";
    await h.api.parseEntries(current, current.entries.slice());
    assert.equal(current.entries[0].state, "waiting", current.entries[0].error);
    assert.equal(current.entries[0].name, fixture.name);
    assert.equal(current.entries[0].cloud.provider, provider);
    await h.api.runBatch();
    assert.equal(current.entries[0].state, "submitted");
    assert.equal(h.fetches.length, 0, "the browser never downloads file bytes in server mode");
    assert.ok(h.values.sent.includes(sources[0].url));
    assert.equal(h.injected.length, isolated ? 1 : 0);
    assert.ok(h.scriptNodes.every(node => node.removed), "remove the page reader and its metadata after each click");
    assert.ok(h.injected.every(code => !/TEST:secret|SOURCE_TOKEN|ALI_TOKEN/.test(code)), "never pass credentials into page code");
    assert.equal(vm.runInContext("typeof GM", h.pageContext), "undefined", "the page realm has no privileged API");
  });
}

test("cloud provider detection uses exact HTTPS hosts and recognizes nested share routes", () => {
  const h = harness();
  for (const url of ["https://pan.baidu.com.evil.example/disk/main", "http://pan.quark.cn/list/all", "https://api.alipan.com/", "https://123pan.com.evil.example/", "https://user:secret@pan.baidu.com/disk/main"]) assert.equal(h.api.cloudOf(url), null);
  assert.equal(h.api.cloudOf("https://cloud.189.cn/web/share?code=a").share, true);
  assert.equal(h.api.cloudOf("https://www.123865.com/s/abc").provider, "123pan");
});

test("cloud MD5 signatures match independent UTF-8 and multi-block vectors", () => {
  const h = harness();
  for (const input of ["", "abc", "中文签名😀", "a".repeat(55), "b".repeat(56), "c".repeat(64), "d".repeat(1000)]) assert.equal(h.api.cloudMd5(input), md5(input));
});

test("cloud curl preserves signed URLs and shell-quotes names without duplicating headers", async () => {
  const h = harness();
  const curl = await h.api.curlFor("https://dl.quark.cn/file?sign=a&b=2", true, { "User-Agent": "QuarkPC/1", Cookie: "__pugs=one'two" }, "原'文件.bin");
  assert.equal((curl.match(/User-Agent:/g) || []).length, 1);
  assert.ok(curl.includes("'User-Agent: QuarkPC/1'"));
  assert.ok(curl.includes("__pugs=one'\\''two"));
  assert.ok(curl.includes("-o '原'\\''文件.bin'"));
  assert.ok(!(await h.api.curlFor("https://dl.quark.cn/file", false, { Cookie: "secret" })).includes("Cookie:"));
  await assert.rejects(() => h.api.curlFor("https://files.example/a", true, { Referer: "x\r\nAuthorization: secret" }), /请求头无效/);
});

test("cloud selection snapshots are immutable and enforce the batch limit before requests", async () => {
  const fixture = cloudFixture("aliyun");
  const item = Object.freeze({ fileId: "a1", driveId: "drive1", name: "a.bin", size: 42, type: "file" });
  let files = [item];
  const h = harness({ ...fixture, query: () => reactSelection({ dataSource: files, selectedKeys: files.map(file => file.fileId) }) });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  sources[0].cloud.file.name = "changed";
  assert.equal(item.name, "a.bin");
  files = Array.from({ length: 1000 }, (_, index) => ({ ...item, fileId: String(index) }));
  assert.equal((await h.api.cloudSources(h.api.cloudOf())).length, 1000, "LinkSwift does not stop at 50 files");
  // 勾选数量不设上限，之后按设置的每批文件数（默认 100，最多 500）自动发送。
  files = Array.from({ length: 12000 }, (_, index) => ({ ...item, fileId: String(index) }));
  assert.equal((await h.api.cloudSources(h.api.cloudOf())).length, 12000);
  assert.equal(h.requests.length, 0);
});

function quarkHarness(files, reply) {
  return harness({ url: "https://pan.quark.cn/list/all", documentCookie: "__pugs=C", gmCookies: [{ name: "__pugs", value: "C" }],
    query: selector => selector === ".file-list" ? reactSelection({ list: files, selectedRowKeys: files.map(file => file.fid) }) : null,
    gm: details => {
      const url = new URL(details.url);
      if (url.hostname === "drive-social-api.quark.cn") return jsonReply(details, { code: 0, data: { token: "T" } });
      if (url.hostname === "drive-pc.quark.cn") return reply(details, JSON.parse(details.data));
      if (details.url.endsWith("/parse")) return jsonReply(details, { candidates: [{ ticket: "t", name: "x.bin", kind: "http", size: 1 }] });
      throw new Error(`unexpected request ${details.url}`);
    } });
}
async function parseCloudSelection(h) {
  await h.ready;
  const sources = await h.api.cloudSources(h.api.cloudOf());
  const current = h.batch(sources.map(item => ({ ...item, sourceName: item.name, type: "file", state: "parsing", tasks: [], error: "" })));
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  return current;
}

test("cloud files sent before are still offered again and marked, instead of blocking the selection", async () => {
  const files = [{ fid: "a1", file_name: "08.mp4", size: 1, file: true }, { fid: "b2", file_name: "27.mp4", size: 1, file: true }];
  const h = quarkHarness(files, details => jsonReply(details, { code: 0, data: [] }));
  await h.ready;
  const first = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(first, item => item.resent), [false, false]);
  h.api.gm.set("sent", [first[1].url]);
  const again = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(again, item => [item.name, item.resent]), [["08.mp4", false], ["27.mp4", true]]);
  h.api.gm.set("sent", first.map(item => item.url));
  const all = await h.api.cloudSources(h.api.cloudOf());
  assert.equal(all.length, 2, "both files are offered even though every one was sent before");
  assert.ok(all.every(item => item.resent));
});

test("cloud quark fetches links 15 files per request as the PC client, pausing between batches like LinkSwift", async () => {
  const files = Array.from({ length: 20 }, (_, index) => ({ fid: `q${index}`, file_name: `f${index}.bin`, size: 1, file: true }));
  const calls = [];
  const h = quarkHarness(files, (details, body) => {
    calls.push({ fids: body.fids, at: Date.now(), agent: details.headers["User-Agent"] });
    return jsonReply(details, { code: 0, data: body.fids.map(fid => ({ fid, download_url: `https://dl.quark.cn/${fid}` })) });
  });
  const current = await parseCloudSelection(h);
  assert.deepEqual(calls.map(call => call.fids.length), [15, 5]);
  assert.ok(calls[1].at - calls[0].at >= 900, "rest about a second between batches");
  assert.ok(calls.every(call => call.agent.includes("QuarkPC/")));
  assert.ok(current.entries.every(entry => entry.state === "waiting"), current.entries.map(entry => entry.error).join());
});

test("cloud provider errors keep the provider's code and message, and a failed batch retries file by file", async () => {
  const big = "b".repeat(32), small = "a".repeat(32);
  const files = [{ fid: small, file_name: "small.bin", size: 1, file: true }, { fid: big, file_name: "movie.mkv", size: 9e9, file: true }];
  const calls = [];
  const h = quarkHarness(files, (details, body) => {
    calls.push(body.fids);
    if (body.fids.includes(big)) return details.onload({ status: 400, responseText: JSON.stringify({ status: 400, code: 23018, message: `file [${big}] size limit` }) });
    return jsonReply(details, { code: 0, data: [{ fid: small, download_url: "https://dl.quark.cn/small" }] });
  });
  const current = await parseCloudSelection(h);
  assert.deepEqual(calls, [[small, big], [small], [big]]);
  const [ok, failed] = current.entries;
  assert.equal(ok.state, "waiting");
  assert.equal(failed.state, "parse-error");
  assert.match(failed.error, /超出夸克网盘游客可获取的文件大小.*movie\.mkv/);
  const generic = quarkHarness([files[0]], details => details.onload({ status: 400, responseText: JSON.stringify({ code: 41008, message: "签名\n已过期" }) }));
  const [entry] = (await parseCloudSelection(generic)).entries;
  assert.match(entry.error, /（代码 41008），服务器说：签名 已过期/);
});

test("cloud baidu expands selected folders in my drive with the pan.baidu.com identity", async () => {
  const listed = [];
  const h = harness({ url: "https://pan.baidu.com/disk/main", query: selector => selector === ".wp-s-core-pan" ? { __vue__: { selectedList: [
    { fs_id: 1, server_filename: "top.bin", size: 1, isdir: 0 }, { fs_id: 2, server_filename: "album", isdir: 1, path: "/album" }] } } : null,
  gm: details => {
    const url = new URL(details.url);
    assert.equal(details.headers["User-Agent"], "pan.baidu.com");
    listed.push(url.searchParams.get("dir"));
    if (url.searchParams.get("dir") === "/album") return jsonReply(details, { errno: 0, list: [
      { fs_id: 3, server_filename: "a.jpg", size: 2, isdir: 0 }, { fs_id: 4, server_filename: "sub", isdir: 1, path: "/album/sub" }] });
    return jsonReply(details, { errno: 0, list: [{ fs_id: 5, server_filename: "b.jpg", size: 3, isdir: 0 }] });
  } });
  await h.ready;
  await assert.rejects(() => h.api.cloudSources(h.api.cloudOf()), /授权百度取链/);
  h.api.gm.set("cloud-baidu-token", { token: "BAIDU_TOKEN", expires: Date.now() + 3600000 });
  listed.length = 0;
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, item => item.name), ["top.bin", "a.jpg", "b.jpg"]);
  // 文件夹里的文件保留目录结构：所选文件夹本身的名称在最前。
  assert.deepEqual(Array.from(sources, item => item.folder), ["", "album/", "album/sub/"]);
  assert.deepEqual(listed, ["/album", "/album/sub"]);
  const tree = h.api.lastTree();
  assert.equal(tree.root.total, 3);
  assert.equal(tree.root.children[1].name, "album");
  assert.equal(tree.root.children[1].total, 2);
});

test("cloud folder tree: unchecking files and folders, select limits and unsupported drives", async () => {
  const h = harness({ url: "https://pan.quark.cn/list/all", gmCookies: [{ name: "__pugs", value: "SOURCE_COOKIE" }], query: selector => selector === ".file-list"
    ? reactSelection({ list: [{ fid: "d1", file_name: "照片/2024", file: false }, { fid: "f0", file_name: "a.bin", size: 1, file: true }], selectedRowKeys: ["d1", "f0"] }) : null,
    gm: details => {
      const url = new URL(details.url);
      assert.equal(url.hostname, "drive-pc.quark.cn");
      assert.equal(url.pathname, "/1/clouddrive/file/sort");
      assert.ok(!details.headers.Authorization);
      const dir = url.searchParams.get("pdir_fid");
      if (dir === "d1") return jsonReply(details, { code: 0, data: { list: [{ fid: "f1", file_name: "a.bin", size: 2, file: true }, { fid: "d2", file_name: "..", file: false }] }, metadata: { _total: 2 } });
      return jsonReply(details, { code: 0, data: { list: [{ fid: "f2", file_name: "b.bin", size: 3, file: true }, { fid: "f3", file_name: "c.bin", size: 4, file: true }] }, metadata: { _total: 2 } });
    } });
  await h.ready;
  // 去掉一个子文件夹里的文件：子目录名经过清理（斜杠、. 与 ..）。
  h.api.setPickTree((tree, pick) => {
    const [folder] = tree.root.children.filter(node => node.dir);
    assert.equal(folder.name, "照片_2024");
    const sub = folder.children.find(node => node.dir);
    assert.equal(sub.name, "未命名文件夹");
    sub.children[0].checked = false;
    return pick(tree.root);
  });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, item => [item.name, item.folder]), [["a.bin", ""], ["a.bin", "照片_2024/"], ["c.bin", "照片_2024/未命名文件夹/"]]);
  // 同名文件在不同子目录不算重复；创建任务时带上子目录。
  const current = h.batch(sources.map(source => ({ ...source, sourceName: source.name, candidate: { ticket: "t-" + source.folder + source.name }, state: "waiting", tasks: [] })));
  current.mode = "server";
  assert.equal(h.api.batchNameProblems(current).size, 0);
  current.entries[1].folder = "";
  assert.equal(h.api.batchNameProblems(current).size, 2);
  current.entries[1].folder = "照片_2024/";
  // 取消挑选：不报错，也不会开始。
  h.api.setPickTree(() => null);
  await assert.rejects(() => h.api.cloudSources(h.api.cloudOf()), error => error.silent === true);
  h.api.setPickTree(null);
  const mobile = harness({ url: "https://yun.139.com/w/#/main", query: selector => selector === ".main_file_list"
    ? { __vue__: { selectList: [{ item: { contentID: "m1", contentName: "dir", dirEtag: "1" } }] } } : null });
  await mobile.ready;
  await assert.rejects(() => mobile.api.cloudSources(mobile.api.cloudOf()), /暂不支持直接选择文件夹/);
});

test("cloud share modes missing an upstream resolver explain the save-to-own-drive workflow", async () => {
  const h = harness();
  for (const url of ["https://www.alipan.com/s/share", "https://pan.xunlei.com/s/share", "https://yun.139.com/link/share"]) await assert.rejects(() => h.api.cloudSources(h.api.cloudOf(url)), /保存到自己的网盘/);
  const guide = h.api.cloudShareGuide(h.api.cloudOf("https://www.alipan.com/s/share/folder/file"));
  assert.equal(guide.url, "https://www.alipan.com/drive/file/all");
  assert.match(guide.hint, /转存成功后留在分享页仍无法发送/);
  assert.equal(h.api.cloudShareGuide(h.api.cloudOf("https://pan.quark.cn/s/share")), null);
  assert.equal(h.api.cloudShareGuide(h.api.cloudOf("https://www.alipan.com/drive/file/all")), null);
  assert.equal(h.requests.length, 0);
});

for (const manager of ["sync", "async"]) test(`cloud Quark share reads class state, ignores stale empty lists and refreshes each click (${manager})`, async () => {
  const files = [{ fid: "selected", file_name: "已选文件.bin", file: true, share_fid_token: "FILE_TOKEN", access_token: "ACCOUNT_SECRET" },
    { fid: "other", file_name: "没有勾选.bin", file: true, checked: true }];
  const state = { selectedRowKeys: ["selected"] };
  const current = { __reactFiber$fixture: { return: { stateNode: { props: { list: files, stoken: "STOKEN" }, state } } } };
  const h = harness({ manager, isolated: true, url: "https://pan.quark.cn/s/share-id", dom: selector => selector === ".file-list"
    ? [reactSelection({ list: [], selectedRowKeys: [] }), current] : [] });
  await h.ready;
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  assert.equal(source.name, "已选文件.bin");
  assert.equal(source.cloud.file.stoken, "STOKEN");
  assert.equal(source.cloud.file.share_fid_token, "FILE_TOKEN");
  assert.ok(!JSON.stringify(source).includes("ACCOUNT_SECRET"));
  assert.ok(h.injected.every(code => !code.includes("STOKEN") && !code.includes("已选文件")));
  state.selectedRowKeys = [];
  await assert.rejects(() => h.api.cloudSources(h.api.cloudOf()), /请先在网盘中勾选文件/);
  assert.equal(h.injected.length, 2, "do not cache selection between clicks");
  assert.ok(h.scriptNodes.every(node => node.removed));
  assert.equal(h.requests.length, 0);
});

test("cloud Aliyun grid reads selection from class state with Set keys", async () => {
  const h = harness({ manager: "async", isolated: true, url: "https://www.alipan.com/drive/file/all", query: selector => selector.includes("node-list-grid-view")
    ? { __reactFiber$fixture: { stateNode: { props: { dataSource: [{ fileId: "a1", driveId: "drive", name: "网格.bin", type: "file" }] }, state: { selectedKeys: new Set(["a1"]) } } } } : null });
  await h.ready;
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  assert.equal(source.name, "网格.bin");
  assert.equal(source.cloud.file.fileId, "a1");
});

for (const bridge of ["blocked", "trusted-types"]) test(`cloud blocked page reader reports access failure without asking for selection (${bridge})`, async () => {
  const h = harness({ ...cloudFixture("quark"), isolated: true, bridge });
  await assert.rejects(() => h.api.cloudSources(h.api.cloudOf()), error => {
    assert.match(error.message, /无法读取.*勾选状态/);
    assert.ok(!error.message.includes("请先在网盘中勾选文件"));
    return true;
  });
  assert.equal(h.requests.length, 0);
  assert.ok(h.scriptNodes.every(node => node.removed));
});

test("cloud unknown page layout is distinct from an empty selection", async () => {
  const h = harness({ url: "https://pan.quark.cn/s/share-id", isolated: true });
  await assert.rejects(() => h.api.cloudSources(h.api.cloudOf()), /暂未识别到网盘文件列表/);
  assert.equal(h.requests.length, 0);
});

test("cloud late page-reader response cannot use selection after navigation", async () => {
  let reply;
  const h = harness({ ...cloudFixture("quark"), isolated: true });
  h.api.gm.pageScript = () => new Promise(resolve => { reply = resolve; });
  const pending = h.api.cloudSources(h.api.cloudOf());
  h.context.location = new URL("https://pan.quark.cn/s/new-share");
  let removed = false;
  reply({ getAttribute: () => JSON.stringify({ available: true, files: [{ fid: "old-file", file_name: "old.bin", file: true }] }), remove() { removed = true; } });
  await assert.rejects(() => pending, /页面已切换/);
  assert.equal(removed, true);
  assert.equal(h.requests.length, 0);
});

test("cloud request rejects a different provider, arbitrary API hosts and foreign cookie download targets", async () => {
  const h = harness(cloudFixture("aliyun"));
  const context = (await h.api.cloudSources(h.api.cloudOf()))[0].cloud;
  await assert.rejects(() => h.api.cloudRequest(context, "https://evil.example/api"), /接口地址无效/);
  await assert.rejects(() => h.api.cloudRequest(context, "https://api.alipan.com/v2/file/get_download_url", { headers: { Host: "evil.example" } }), /请求头无效/);
  assert.throws(() => h.api.cloudDownload(context, "https://evil.example/file", { Cookie: "source-secret" }), /未转交登录 Cookie/);
  assert.throws(() => h.api.cloudDownload({ provider: "quark" }, "https://dl.uc.cn/file", { cookie: "source-secret" }), /未转交登录 Cookie/);
  h.context.location = new URL("https://pan.quark.cn/list/all");
  await assert.rejects(() => h.api.resolveCloud(context), /返回原网盘页面/);
  assert.equal(h.requests.length, 0);
});

for (const manager of ["sync", "async"]) test(`cloud Baidu authorization requires matching state, expiry and the provider origin (${manager})`, async () => {
  let cleaned = "";
  const h = harness({ manager, url: "https://pan.baidu.com/disk/main", pageState: { history: { replaceState: (_, __, url) => { cleaned = url; } } } });
  await h.ready;
  h.api.authorizeCloudBaidu();
  await tick();
  const authorize = new URL(h.opened[0]);
  assert.equal(authorize.hostname, "openapi.baidu.com");
  const state = authorize.searchParams.get("state");
  assert.equal(state.length, 32);
  const callback = `https://openapi.baidu.com/oauth/2.0/login_success#access_token=OAUTH_TOKEN&expires_in=3600&state=${state}`;
  h.context.location = new URL(callback.replace(state, "wrong"));
  assert.equal(h.api.captureCloudAuthorization(), false);
  h.context.location = new URL(callback.replace("openapi.baidu.com", "evil.example"));
  assert.equal(h.api.captureCloudAuthorization(), false);
  h.context.location = new URL(callback);
  assert.equal(h.api.captureCloudAuthorization(), true);
  await tick();
  assert.equal(h.values["cloud-baidu-token"].token, "OAUTH_TOKEN");
  assert.equal(cleaned, "/oauth/2.0/login_success", "remove the token fragment after capture");
  assert.equal(h.api.captureCloudAuthorization(), false, "state is single use");
  h.api.gm.set("cloud-baidu-auth", { state, expires: Date.now() - 1 });
  assert.equal(h.api.captureCloudAuthorization(), false, "expired authorization cannot overwrite a token");
});

for (const manager of ["sync", "async"]) test(`cloud Quark share reads isolated selection and rotates __pugs (${manager})`, async () => {
  const h = harness({ isolated: true, manager, url: "https://pan.quark.cn/s/share123", cookieApi: false, documentCookie: "__pugs=old; login=private", query: () => reactSelection({
    list: [{ fid: "q-share", file_name: "share.bin", file: true, share_fid_token: "FILE_SHARE_TOKEN" }], selectedRowKeys: ["q-share"], stoken: "SHARE_TOKEN",
  }), gm: details => {
    if (details.url.includes("drive-social-api")) return jsonReply(details, { code: 0, data: { token: "SOCIAL" } });
    assert.deepEqual(JSON.parse(details.data), { fids: ["q-share"], speedup_session: "", token: "SOCIAL", pwd_id: "share123", stoken: "SHARE_TOKEN", fids_token: ["FILE_SHARE_TOKEN"] });
    return jsonReply(details, { code: 0, data: [{ fid: "q-share", download_url: "https://dl.quark.cn/share.bin" }] }, { responseHeaders: "Set-Cookie: __pugs=new-cookie; Path=/; Secure\r\n" });
  } });
  await h.ready;
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const result = await h.api.resolveCloud(source.cloud);
  assert.equal(result.headers.Cookie, "__pugs=new-cookie");
  assert.ok(!JSON.stringify(result).includes("SHARE_TOKEN"));
});

test("cloud disabled cookie forwarding fails Quark before requesting a download", async () => {
  const h = harness({ ...cloudFixture("quark"), cookies: false });
  const context = (await h.api.cloudSources(h.api.cloudOf()))[0].cloud;
  await assert.rejects(() => h.api.resolveCloud(context), /启用携带 Cookie/);
  assert.equal(h.requests.length, 0);
});

test("cloud HTML challenge stays a parse failure and never creates a task", async () => {
  const h = harness({ ...cloudFixture("aliyun"), gm: details => details.onload({ status: 403, responseHeaders: "server: cloudflare\r\ncf-mitigated: challenge", responseText: "Just a moment" }) });
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const current = h.batch([{ ...source, sourceName: source.name, state: "parsing", tasks: [] }]); current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.equal(current.entries[0].state, "parse-error");
  assert.equal(current.entries[0].challenge, true);
  assert.match(current.entries[0].error, /人机验证/);
  assert.ok(h.requests.every(request => new URL(request.details.url).hostname !== "tessera.example"));
  assert.equal(h.values.sent, undefined);
});

test("cloud retry acquires a new signed URL and ticket while preserving the edited filename", async () => {
  let signed = 0;
  const h = harness({ ...cloudFixture("aliyun"), gm: details => {
    if (details.url.includes("api.alipan.com")) return jsonReply(details, { url: `https://files.example/file?sign=${++signed}` });
    if (details.url.endsWith("/parse")) return jsonReply(details, { candidates: [{ ticket: `ticket-${signed}`, name: "cdn.bin", kind: "http" }] });
    return jsonReply(details, { tasks: [{ id: signed, status: "queued" }] });
  } });
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const current = h.batch([{ ...source, sourceName: source.name, state: "parsing", tasks: [] }]); current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  await h.api.runBatch();
  const old = current.entries[0];
  old.tasks[0].status = "failed";
  old.name = "修改后的文件.bin"; old.nameEdited = true;
  await h.api.retryEntries([old]);
  await until(() => current.entries[0].state === "submitted");
  assert.equal(signed, 2);
  const creates = h.requests.filter(request => new URL(request.details.url).pathname === "/api/v1/downloads");
  assert.deepEqual(JSON.parse(creates[1].details.data).items, [{ ticket: "ticket-2", name: "修改后的文件.bin" }]);
});

test("cloud 123 wrapped dispatch links are decoded and quota errors remain actionable", async () => {
  let quota = false;
  const h = harness({ ...cloudFixture("123pan"), gm: details => jsonReply(details, quota ? { code: 5113 } : { code: 0, data: {
    dispatchList: [{ prefix: "https://files.example" }], downloadPath: "/wrapper?params=" + encodeURIComponent(btoa("https://files.example/actual?sign=1")),
  } }) });
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  assert.equal((await h.api.resolveCloud(source.cloud)).url, "https://files.example/actual?sign=1");
  quota = true;
  await assert.rejects(() => h.api.resolveCloud(source.cloud), /下载流量不足/);
});

test("cloud Baidu share reads isolated page verification without exposing GM APIs", async () => {
  const h = harness({ isolated: true, url: "https://pan.baidu.com/s/1share?pwd=1234", query: selector => selector === ".wp-s-core-pan"
    ? { __vue__: { selectedList: [{ fs_id: 9, server_filename: "shared.bin", isdir: 0 }] } } : null,
    pageState: { locals: { dump: () => ({ share_uk: { value: "uk" }, shareid: { value: "share-id" }, bdstoken: { value: "BDSTOKEN" } }) }, jsToken: "JS_TOKEN", currentSekey: "SHARE_KEY" },
    gm: details => {
      if (details.url.includes("tplconfig")) return jsonReply(details, { data: { sign: "sign", timestamp: 123 } });
      const url = new URL(details.url);
      assert.equal(url.searchParams.get("sign"), "sign");
      assert.equal(url.searchParams.get("jsToken"), "JS_TOKEN");
      const form = new URLSearchParams(details.data);
      assert.equal(form.get("uk"), "uk");
      assert.equal(form.get("fid_list"), "[9]");
      assert.deepEqual(JSON.parse(form.get("extra")), { sekey: "SHARE_KEY" });
      return jsonReply(details, { errno: 0, list: [{ fs_id: 9, dlink: "https://d.pcs.baidu.com/shared.bin" }] });
    },
  });
  const result = await h.api.resolveCloud((await h.api.cloudSources(h.api.cloudOf()))[0].cloud);
  assert.equal(result.url, "https://d.pcs.baidu.com/shared.bin");
  assert.ok(!result.url.includes("pwd="));
  assert.equal(h.opened.length, 0);
});

for (const isolated of [false, true]) test(`cloud Baidu disk-share-v2 reads checked rows, page signature and BDCLND (isolated=${isolated})`, async () => {
  // 2026-11 起百度分享页为 Vue 3（disk-share-v2）：旧的 __vue__ 选择都不存在，勾选在列表行上，文件信息在 locals.file_list。
  const row = (key, checked, name = "") => ({ dataset: { fileKey: key }, getAttribute: attr => attr === "data-file-key" ? key : null,
    querySelector: selector => selector.includes("wp-checkbox--checked") ? (checked ? {} : null)
      : selector === ".filename" ? { title: name, textContent: name } : selector === ".file-size" ? { textContent: "3.2 MB" } : null });
  const rows = [row("9", true), row("10", false), row("11", true, "fallback.bin")];
  let signed = 0;
  const h = harness({ isolated, url: "https://pan.baidu.com/s/1share", documentCookie: "BAIDUID=abc; BDCLND=COOKIE%2FKEY",
    query: () => null, dom: selector => selector === ".JS-list-view-item[data-file-key]" ? rows : [],
    pageState: { locals: { dump: () => ({ file_list: { value: [{ fs_id: 9, server_filename: "shared.bin", size: 42, isdir: 0 }, { fs_id: 10, server_filename: "other.bin", isdir: 0 }] },
      share_uk: { value: "uk" }, shareid: { value: "share-id" }, bdstoken: { value: "BDSTOKEN" }, sign: { value: "PAGE_SIGN" }, timestamp: { value: 456 } }) } },
    gm: details => {
      if (details.url.includes("tplconfig")) { signed++; return jsonReply(details, { data: { sign: "x", timestamp: 1 } }); }
      const url = new URL(details.url);
      assert.equal(url.searchParams.get("sign"), "PAGE_SIGN");
      assert.equal(url.searchParams.get("timestamp"), "456");
      const form = new URLSearchParams(details.data);
      assert.deepEqual(JSON.parse(form.get("extra")), { sekey: "COOKIE/KEY" });
      const id = JSON.parse(form.get("fid_list"))[0];
      return jsonReply(details, { errno: 0, list: [{ fs_id: id, dlink: `https://d.pcs.baidu.com/${id}.bin` }] });
    },
  });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, source => source.cloud.file.server_filename), ["shared.bin", "fallback.bin"], "只取勾选的行；locals 没有的文件用行上的名称兜底");
  assert.equal((await h.api.resolveCloud(sources[0].cloud)).url, "https://d.pcs.baidu.com/9.bin");
  assert.equal(signed, 0, "页面已给出签名时不再请求 tplconfig");
});

test("cloud Baidu disk-share-v2 single-file share uses the page file", async () => {
  const h = harness({ url: "https://pan.baidu.com/s/1single", query: () => null, dom: () => [],
    pageState: { SHAREPAGETYPE: "single_file_page", locals: { dump: () => ({ file_list: { value: [{ fs_id: 5, server_filename: "only.mp4", isdir: 0 }] },
      share_uk: { value: "uk" }, shareid: { value: "id" } }) } } });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, source => source.cloud.file.server_filename), ["only.mp4"]);
});

test("cloud Baidu disk-share-v2 reads Vue 3 ListView and single-file component props", async t => {
  const vnode = (name, props) => ({ component: { type: { __name: name }, props } });
  const file = { fs_id: 7, server_filename: "组件中的文件.jpg", size: 9, isdir: 0, credentials: "ignored" };
  const other = { fs_id: 8, server_filename: "未勾选.jpg", isdir: 0 };
  const cases = [
    ["ListView", { files: { value: [file, other] }, isSelected: value => value === "7" }],
    ["ShareHeader", { context: { pageKind: "single", files: { value: [file] } } }],
    ["PicturePreview", { file }],
  ];
  for (const [name, props] of cases) await t.test(name, async () => {
    // 组件状态可见，但虚拟列表中没有可用的选中行，locals 也没有当前文件。
    const root = { __vue_app__: { _vnode: { component: { subTree: { children: [vnode(name, props)] } } } } };
    const h = harness({ isolated: true, url: "https://pan.baidu.com/s/1fixture",
      query: selector => selector === "#app" ? root : null,
      pageState: { locals: { dump: () => ({ share_uk: { value: "uk" }, shareid: { value: "id" } }) } } });
    const sources = await h.api.cloudSources(h.api.cloudOf());
    assert.deepEqual(Array.from(sources, source => source.name), [file.server_filename]);
    assert.equal(sources[0].cloud.file.size, 9);
    assert.equal(sources[0].cloud.file.credentials, undefined);
  });
});

for (const isolated of [false, true]) test(`cloud Baidu my-drive category views read selection from page components (isolated=${isolated})`, async () => {
  // 图片分类（时间轴）等视图不是 .wp-s-core-pan／.file-list：在组件数据里找名字带 select 的网盘文件数组。
  const parent = { $data: { checkedFiles: [{ fs_id: 7, server_filename: "photo.jpg", size: 9, isdir: 0 }] } };
  const other = { $data: { selectedTab: ["all"], list: [{ fs_id: 8, server_filename: "other.jpg" }] }, $parent: parent };
  const h = harness({ isolated, url: "https://pan.baidu.com/disk/main#/index?category=3", query: () => null,
    dom: selector => selector === "[class]" ? [{ __vue__: other }, { __vue__: other }] : [] });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, source => source.cloud.file.server_filename), ["photo.jpg"], "不认名字不带 select／check 的数组，也不认非文件数组");
});

test("cloud Baidu my-drive views can keep the selection in the Vuex store", async () => {
  const store = { state: { image: { timeline: { selectedList: [{ fs_id: 3, server_filename: "store.jpg", isdir: 0 }] } } }, getters: {} };
  const h = harness({ url: "https://pan.baidu.com/disk/main#/index?category=3", query: () => null,
    dom: selector => selector === "[class]" ? [{ __vue__: { $data: {}, $store: store } }] : [] });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, source => source.cloud.file.server_filename), ["store.jpg"]);
});

test("cloud Tianyi share signature includes the share identity in the prescribed order", async () => {
  const h = harness({ url: "https://cloud.189.cn/web/share?code=abc", query: selector => selector === ".info-detail"
    ? { __vue__: { fileDetail: { fileId: "t1", fileName: "shared.bin", isFolder: false, shareId: "s1" } } } : null,
    gm: details => {
      if (details.url.includes("ssoH5.action")) return details.onload({ status: 200, finalUrl: "https://cloud.189.cn/web/main?accessToken=TOKEN" });
      assert.equal(new URL(details.url).searchParams.get("shareId"), "s1");
      assert.equal(details.headers.Signature, md5(`AccessToken=TOKEN&Timestamp=${details.headers.Timestamp}&dt=1&fileId=t1&shareId=s1`));
      return jsonReply(details, { res_code: 0, fileDownloadUrl: "https://files.example/share.bin" });
    },
  });
  assert.equal((await h.api.resolveCloud((await h.api.cloudSources(h.api.cloudOf()))[0].cloud)).url, "https://files.example/share.bin");
});

test("cloud Mobile and Tianyi read the alternate Vue view when the first selection is empty", async t => {
  const fixtures = {
    mcloud: { ".main_file_list": { selectList: [] }, ".home-page": {
      _computedWatchers: { fileList: { value: [{ contentID: "m2", contentName: "移动备用.bin" }] }, dirList: { value: [] } },
      selectedFile: [0], selectedDir: [],
    } },
    tcloud: { ".c-file-list": { selectedList: [] }, ".info-detail": {
      fileDetail: { fileId: "t2", fileName: "天翼备用.bin", isFolder: false },
    } },
  };
  for (const [provider, views] of Object.entries(fixtures)) await t.test(provider, async () => {
    const h = harness({ ...cloudFixture(provider), query: selector => views[selector] ? { __vue__: views[selector] } : null });
    const sources = await h.api.cloudSources(h.api.cloudOf());
    assert.deepEqual(Array.from(sources, source => source.name), [provider === "mcloud" ? "移动备用.bin" : "天翼备用.bin"]);
  });
});

test("cloud Guangya reads selected React model records through the isolated page bridge", async () => {
  const h = harness({ ...cloudFixture("guangya"), isolated: true,
    query: selector => selector.startsWith(".swangpan-file-list") ? reactSelection({ model: { items: [
      { selected: true, record: { fileId: "g2", fileName: "已选.bin", fileSize: 14, resType: 1, extra: "ignored" } },
      { selected: false, record: { fileId: "g3", fileName: "未选.bin", resType: 1 } },
    ] } }) : null });
  const sources = await h.api.cloudSources(h.api.cloudOf());
  assert.deepEqual(Array.from(sources, source => [source.name, source.size]), [["已选.bin", 14]]);
  assert.equal(sources[0].cloud.file.extra, undefined);
});

test("cloud Guangya share sends the user-entered code to the provider and keeps its access token off the download request", async () => {
  const fixture = cloudFixture("guangya");
  let sizeLimited = false;
  const h = harness({ ...fixture, url: "https://www.guangyapan.com/s/share-id?code=1234", gm: details => {
    const body = JSON.parse(details.data);
    if (details.url.includes("get_share_access_token")) {
      assert.deepEqual(body, { shareId: "share-id", code: "1234" });
      return jsonReply(details, { data: { accessToken: "SHARE_ACCESS" } });
    }
    assert.deepEqual(body, { fileId: "g1", accessToken: "SHARE_ACCESS" });
    return jsonReply(details, sizeLimited ? { code: 254 } : { data: { downloadUrl: "https://files.example/share.bin" } });
  } });
  const { cloud } = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const result = await h.api.resolveCloud(cloud);
  assert.ok(!JSON.stringify(result).includes("SHARE_ACCESS"));
  sizeLimited = true;
  await assert.rejects(() => h.api.resolveCloud(cloud), /大小限制/);
});

test("cloud UC share preserves file and share tokens but exports only its download headers", async () => {
  const h = harness({ manager: "async", isolated: true, url: "https://drive.uc.cn/s/share-id", query: () => reactSelection({
    list: [{ fid: "u-share", file_name: "shared.bin", file: true, share_fid_token: "FILE_TOKEN" }], selectedRowKeys: ["u-share"], stoken: "STOKEN",
  }), gm: details => {
    assert.deepEqual(JSON.parse(details.data), { fids: ["u-share"], pwd_id: "share-id", stoken: "STOKEN", fids_token: ["FILE_TOKEN"] });
    return jsonReply(details, { code: 0, data: [{ fid: "u-share", download_url: "https://dl.uc.cn/shared.bin" }] });
  } });
  await h.ready;
  const result = await h.api.resolveCloud((await h.api.cloudSources(h.api.cloudOf()))[0].cloud);
  assert.ok(result.headers["User-Agent"].includes("uc-cloud-drive"));
  assert.equal(result.headers.Cookie, "visible=page", "异步 GM 管理器仍可使用来源页面可见的 Cookie");
  assert.doesNotMatch(JSON.stringify(result), /STOKEN|FILE_TOKEN/);
});

test("cloud UC task forwards source Cookie only when enabled for an official HTTPS download", async t => {
  const scenarios = [
    { name: "已启用且为 UC HTTPS 域", target: "https://dl-fixture.pds.uc.cn/file", cookies: true, expected: true },
    { name: "用户已关闭", target: "https://dl-fixture.pds.uc.cn/file", cookies: false },
    { name: "签名 CDN 在其他域", target: "https://uc.cn.other.example/file?signature=fixture", cookies: true },
    { name: "UC HTTP 域", target: "http://dl-fixture.pds.uc.cn/file?signature=fixture", cookies: true },
  ];
  for (const { name, target, cookies, expected } of scenarios) await t.test(name, async () => {
    let input;
    const fixture = cloudFixture("uc");
    const h = harness({ ...fixture, cookies, gmCookies: url => new URL(url).hostname === "drive.uc.cn"
      ? [{ name: "uc_session", value: "UC_FIXTURE_SESSION" }]
      : [{ name: "other_cookie", value: "DOWNLOAD_DOMAIN_COOKIE" }],
    gm: details => {
      const url = new URL(details.url);
      if (url.hostname === "pc-api.uc.cn") {
        assert.equal(details.headers.Cookie, "uc_session=UC_FIXTURE_SESSION", "取链请求仍使用来源网盘会话");
        assert.equal(details.headers.Authorization, undefined);
        return jsonReply(details, { code: 0, data: [{ fid: "u1", download_url: target }] });
      }
      if (url.pathname.endsWith("/parse")) {
        input = JSON.parse(details.data).input;
        return jsonReply(details, { candidates: [{ ticket: "uc-ticket", name: "file.bin", kind: "http" }] });
      }
      assert.deepEqual(JSON.parse(details.data), { items: [{ ticket: "uc-ticket", name: fixture.name }], destination: "photos/" });
      return jsonReply(details, { tasks: [{ id: 31, status: "queued", key: "photos/file.bin" }] });
    } });
    const sources = await h.api.cloudSources(h.api.cloudOf());
    const current = h.batch(sources.map(item => ({ ...item, sourceName: item.name, type: "file", state: "parsing", tasks: [], error: "" })));
    current.mode = "server";
    await h.api.parseEntries(current, current.entries);
    assert.equal(current.entries[0].state, "waiting", current.entries[0].error);
    assert.ok(input.includes(target));
    assert.equal(input.includes("Cookie: uc_session=UC_FIXTURE_SESSION"), Boolean(expected));
    assert.ok(!input.includes("DOWNLOAD_DOMAIN_COOKIE"), "不会自动附加下载域上的其他 Cookie");
    if (!expected) assert.ok(!input.includes("Cookie:"));
    await h.api.runBatch();
    assert.equal(current.entries[0].state, "submitted");
  });
});

test("cloud 123 single-file share selection uses the share API without requiring a login token", async () => {
  const h = harness({ url: "https://www.123pan.com/s/share-key", query: () => reactSelection({ file: { FileId: 12, FileName: "shared.bin", Size: 42, Type: 0, Etag: "etag", S3KeyFlag: "s3" } }),
    gm: details => {
      assert.equal(new URL(details.url).pathname, "/api/v2/share/download/info");
      assert.deepEqual(JSON.parse(details.data), { ShareKey: "share-key", FileID: 12, S3keyFlag: "s3", Size: 42, Etag: "etag" });
      assert.equal(details.headers.Authorization, undefined);
      return jsonReply(details, { data: { dispatchList: [{ prefix: "https://files.example" }], downloadPath: "/shared.bin" } });
    },
  });
  assert.equal((await h.api.resolveCloud((await h.api.cloudSources(h.api.cloudOf()))[0].cloud)).url, "https://files.example/shared.bin");
});

test("cloud Xunlei renews expired tokens once and signs the provider captcha request", async () => {
  const fixture = cloudFixture("xunlei");
  fixture.storage.credentials_client.expires_at = "2000-01-01";
  fixture.storage.credentials_client.refresh_token = "REFRESH_SECRET";
  fixture.storage.captcha_client.expires_at = "2000-01-01";
  const calls = [];
  const h = harness({ ...fixture, gm: details => {
    const url = new URL(details.url); calls.push(url.pathname);
    if (url.pathname === "/v1/auth/token") {
      assert.equal(JSON.parse(details.data).refresh_token, "REFRESH_SECRET");
      return jsonReply(details, { access_token: "NEW_ACCESS", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/v1/shield/captcha/init") {
      const body = JSON.parse(details.data);
      assert.match(body.meta.captcha_sign, /^1\.[a-f0-9]{32}$/);
      assert.equal(body.device_id, "0123456789abcdef0123456789abcdef");
      return jsonReply(details, { captcha_token: "NEW_CAPTCHA", expires_in: 3600 });
    }
    assert.equal(details.headers.Authorization, "Bearer NEW_ACCESS");
    assert.equal(details.headers["X-Captcha-Token"], "NEW_CAPTCHA");
    return jsonReply(details, { web_content_link: "https://files.example/file.bin" });
  } });
  const result = await h.api.resolveCloud((await h.api.cloudSources(h.api.cloudOf()))[0].cloud);
  assert.equal(calls.join(","), "/v1/auth/token,/v1/shield/captcha/init,/drive/v1/files/x1");
  assert.ok(!JSON.stringify(result).includes("REFRESH_SECRET"));
});

test("cloud private-space download sends renamed tickets with a temporary private grant", async () => {
  const h = harness({ ...cloudFixture("aliyun"), manager: "async",
    privateStatus: { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 250 }, gm: details => {
      if (details.url.includes("api.alipan.com")) return jsonReply(details, { url: "https://files.example/private.bin" });
      if (new URL(details.url).pathname === "/api/v1/private/downloads") return jsonReply(details, { tasks: [{ id: 1, status: "completed", key: "私密文件.bin" }] });
      return jsonReply(details, { candidates: [{ ticket: "private-ticket", name: "cdn.bin", kind: "http" }] });
    } });
  await h.ready;
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const current = h.batch([{ ...source, sourceName: source.name, state: "parsing", tasks: [] }]);
  current.mode = "server"; current.destination.private = true;
  await h.api.parseEntries(current, current.entries.slice());
  current.entries[0].name = "私密文件.bin";
  await h.api.runBatch();
  const create = h.requests.find(request => new URL(request.details.url).pathname === "/api/v1/private/downloads").details;
  const payload = JSON.parse(create.data);
  assert.equal(payload.items[0].name, "私密文件.bin");
  assert.equal(payload.items[0].ticket, "private-ticket");
  assert.equal(create.headers["X-Private-Access"], "private-grant");
  assert.ok(!create.data.includes("ALI_TOKEN"));
  assert.equal(h.opened.length, 0);
  assert.equal(current.entries[0].state, "submitted");
  assert.ok(!h.requests.some(request => new URL(request.details.url).pathname === "/api/v1/downloads"));
  h.api.privateForget(h.api.settings());
});

test("cloud retry after an expired SSO session obtains fresh credentials before parsing", async () => {
  let tokens = 0;
  const h = harness({ ...cloudFixture("tcloud"), gm: details => {
    if (details.url.includes("ssoH5.action")) return details.onload({ status: 200, finalUrl: `https://cloud.189.cn/web/main?accessToken=TOKEN${++tokens}` });
    if (details.url.includes("getFileDownloadUrl.action")) return jsonReply(details, tokens === 1
      ? { errorcode: "InvalidSessionKey" } : { res_code: 0, fileDownloadUrl: "https://files.example/fresh.bin" });
    return jsonReply(details, { candidates: [{ ticket: "fresh-ticket", name: "fresh.bin", kind: "http" }] });
  } });
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const current = h.batch([{ ...source, sourceName: source.name, state: "parsing", tasks: [] }]); current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.equal(current.entries[0].state, "parse-error");
  await h.api.parseEntries(current, current.entries.slice());
  assert.equal(tokens, 2);
  assert.equal(current.entries[0].candidate.ticket, "fresh-ticket");
});

test("cloud late resolution cannot recreate a removed row or submit its URL to Tessera", async () => {
  let reply;
  const h = harness({ ...cloudFixture("aliyun"), gm: details => { reply = details; } });
  const source = (await h.api.cloudSources(h.api.cloudOf()))[0];
  const current = h.batch([{ ...source, sourceName: source.name, state: "parsing", tasks: [] }]); current.mode = "server";
  const pending = h.api.parseEntries(current, current.entries.slice());
  await until(() => Boolean(reply));
  current.entries = [];
  jsonReply(reply, { url: "https://files.example/late.bin" });
  await pending;
  assert.equal(current.entries.length, 0);
  assert.equal(h.requests.length, 1);
});

test("large cloud selections are sent in automatic rounds of 500", async () => {
  let created = 0;
  const parsedAt = [];
  const h = harness({ gm: details => {
    const url = new URL(details.url);
    if (url.pathname === "/api/v1/downloads/parse") {
      const input = JSON.parse(details.data).input;
      parsedAt.push(created);
      const name = input.match(/file-(\d+)/)[1] + ".bin";
      return details.onload({ status: 200, responseText: JSON.stringify({ candidates: [{ ticket: "t" + name, group: "", name, size: 1, warnings: [] }] }) });
    }
    if (url.pathname === "/api/v1/downloads" && details.method === "POST") {
      created++;
      return details.onload({ status: 200, responseText: JSON.stringify({ tasks: [{ id: created, status: "completed", key: "x" }] }) });
    }
    return details.onload({ status: 200, responseText: JSON.stringify({ tasks: [] }) });
  } });
  await h.ready;
  const make = index => ({ url: `https://cdn.example/file-${index}`, type: "file", platform: null, name: "", sourceName: "", state: "parsing", error: "", tasks: [], folder: "" });
  const all = Array.from({ length: 1050 }, (_, index) => make(index));
  const current = { mode: "server", started: false, destination: { path: "photos/", private: false }, limit: 500,
    entries: all.slice(0, 500), deferred: all.slice(500), round: 1, rounds: 3, archivedOk: 0 };
  h.api.setBatch(current);
  await h.api.parseEntries(current, current.entries.slice());
  // 确认页只解析第一批；后面的批次在开始后、上一批创建完任务才取直链。
  assert.equal(parsedAt.length, 500);
  assert.equal(h.api.batchSummary().total, 1050);
  await h.api.runBatch();
  await until(() => created === 1050 && h.api.getBatch().round === 3 && !h.api.getBatch().running);
  for (let i = 0; i < 400 && !h.api.batchDone(); i++) await tick();
  assert.equal(h.api.getBatch().deferred.length, 0);
  // 第二批的解析都在第一批 500 个任务创建之后。
  assert.ok(parsedAt.slice(500, 1000).every(count => count >= 500));
  assert.ok(parsedAt.slice(1000).every(count => count >= 1000));
  // 已完成的行收起为计数，列表只保留最后一批。
  assert.equal(h.api.getBatch().entries.length, 50);
  assert.deepEqual({ ...h.api.batchSummary(), finished: true }, { total: 1050, ok: 1050, failed: 0, finished: true });
});

test("cloud batch size is a setting: default 100, at most 500", async () => {
  for (const manager of ["sync", "async"]) {
    const h = harness({ manager });
    await h.ready;
    assert.equal(h.api.batchLimit(), 100, "旧设置没有这一项时默认每批 100 个");
    h.api.saveSettings({ cloudBatch: 250 });
    assert.equal(h.api.batchLimit(), 250);
    assert.equal(h.api.settings().server, "https://tessera.example", "保存批大小不覆盖其他设置");
    h.api.saveSettings({ cloudBatch: 5000 });
    assert.equal(h.api.batchLimit(), 500, "超过上限按 500");
    for (const value of [0, -3, 1.5, "abc", null]) {
      h.api.saveSettings({ cloudBatch: value });
      assert.equal(h.api.batchLimit(), 100, `非法值 ${value} 按默认值`);
    }
  }
});

test("web resources are split into rounds by the shared batch size, without a selection cap", async () => {
  for (const manager of ["sync", "async"]) {
    const h = harness({ manager });
    await h.ready;
    h.api.saveSettings({ cloudBatch: 100 });
    const urls = Array.from({ length: 250 }, (_, index) => `https://cdn.example/photo-${index}.jpg`);
    // 测试环境没有面板 DOM：分批在打开确认页之前就已决定，打开确认页失败不影响检查。
    try { h.api.startBatch(urls, "local"); } catch (error) { assert.match(String(error), /createElement/); }
    const current = h.api.getBatch();
    assert.equal(current.entries.length, 100, "确认页只放第一批");
    assert.equal(current.deferred.length, 150, "其余等前一批完成后再处理，不再在 50 处截断");
    assert.deepEqual([current.limit, current.rounds], [100, 3]);
  }
});

test("later rounds keep the batch size the send started with", async () => {
  let created = 0;
  const h = harness({ gm: details => {
    const url = new URL(details.url);
    if (url.pathname === "/api/v1/downloads/parse") {
      const name = JSON.parse(details.data).input.match(/file-(\d+)/)[1] + ".bin";
      return details.onload({ status: 200, responseText: JSON.stringify({ candidates: [{ ticket: "t" + name, group: "", name, size: 1, warnings: [] }] }) });
    }
    if (url.pathname === "/api/v1/downloads" && details.method === "POST") {
      created++;
      return details.onload({ status: 200, responseText: JSON.stringify({ tasks: [{ id: created, status: "completed", key: "x" }] }) });
    }
    return details.onload({ status: 200, responseText: JSON.stringify({ tasks: [] }) });
  } });
  await h.ready;
  const make = index => ({ url: `https://cdn.example/file-${index}`, type: "file", platform: null, name: "", sourceName: "", state: "parsing", error: "", tasks: [], folder: "" });
  const all = Array.from({ length: 250 }, (_, index) => make(index));
  const current = { mode: "server", started: false, destination: { path: "photos/", private: false }, limit: 100,
    entries: all.slice(0, 100), deferred: all.slice(100), round: 1, rounds: 3, archivedOk: 0 };
  h.api.setBatch(current);
  // 发送途中改设置不影响这一轮的分批。
  h.api.saveSettings({ cloudBatch: 500 });
  await h.api.parseEntries(current, current.entries.slice());
  await h.api.runBatch();
  await until(() => created === 250 && h.api.getBatch().round === 3 && !h.api.getBatch().running);
  assert.equal(h.api.getBatch().entries.length, 50);
  assert.deepEqual({ ...h.api.batchSummary(), finished: true }, { total: 250, ok: 250, failed: 0, finished: true });
});

test("private cloud rounds continue under the same grant without repeated page confirmation", async () => {
  let created = 0;
  const h = harness({ privateStatus: { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 250 }, gm: details => {
    const url = new URL(details.url);
    if (url.pathname === "/api/v1/downloads/parse") {
      const name = JSON.parse(details.data).input.match(/file-(\d+)/)[1] + ".bin";
      return details.onload({ status: 200, responseText: JSON.stringify({ candidates: [{ ticket: "t" + name, group: "", name, size: 1, warnings: [] }] }) });
    }
    if (url.pathname === "/api/v1/private/downloads" && details.method === "POST") {
      created++;
      assert.equal(details.headers["X-Private-Access"], "private-grant");
      return jsonReply(details, { tasks: [{ id: created, status: "completed", key: "x" }] });
    }
    return details.onload({ status: 200, responseText: "{}" });
  } });
  await h.ready;
  const make = index => ({ url: `https://cdn.example/file-${index}`, type: "file", platform: null, name: "", sourceName: "", state: "parsing", error: "", tasks: [], folder: "" });
  const all = Array.from({ length: 1250 }, (_, index) => make(index));
  const current = { mode: "server", started: false, destination: { path: "", private: true }, limit: 500,
    entries: all.slice(0, 500), deferred: all.slice(500), round: 1, rounds: 3, archivedOk: 0 };
  h.api.setBatch(current);
  await h.api.parseEntries(current, current.entries.slice());
  await h.api.runBatch();
  await until(() => created === 1250 && current.round === 3 && !current.running);
  assert.equal(h.opened.length, 0);
  assert.equal(current.round, 3);
  assert.equal(current.deferred.length, 0);
  assert.equal(h.api.batchDone(), true);
  assert.equal(h.requests.filter(request => request.details.url.endsWith("/private/status")).length, 1);
  h.api.privateForget(h.api.settings());
});

test("private status polling does not renew a grant, while private interaction does", async () => {
  const h = harness({ privateStatus: { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 250 } });
  await h.ready;
  const config = h.api.settings();
  const original = await h.api.privateGrant(config);
  await h.api.api("GET", "/api/v1/downloads?ids=1", undefined, { privateSpace: true });
  assert.equal(h.api.privateCurrent(config), original);
  h.api.privateTouch(config);
  await until(() => h.api.privateCurrent(config) !== original);
  assert.equal(h.api.privateCurrent(config).remaining_seconds, 300);
  const activity = h.requests.find(request => request.details.url.endsWith("/private/activity")).details;
  assert.deepEqual(JSON.parse(activity.data), { active: true });
  h.api.privateForget(config);
});

test("private idle deadline clears the local grant without user interaction", async () => {
  const state = { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 0 };
  const h = harness({ privateStatus: state });
  await h.ready;
  const config = h.api.settings();
  await h.api.privateGrant(config);
  state.unlocked = false; state.access = null;
  await new Promise(resolve => setTimeout(resolve, 1050));
  assert.equal(h.api.privateCurrent(config), undefined);
  assert.equal(h.requests.filter(request => request.details.url.endsWith("/private/status")).length, 2);
});

test("locking private space aborts a source download before private upload", async () => {
  const h = harness({ privateStatus: { unlocked: true, access: "private-grant", idle_seconds: 300, remaining_seconds: 250 },
    fetch: (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })) });
  const current = h.batch(); current.destination.private = true;
  const running = h.api.runBatch();
  await until(() => h.fetches.length === 1);
  h.api.privateForget(h.api.settings());
  await running;
  assert.equal(current.entries[0].state, "stopped");
  assert.equal(h.requests.some(request => request.details.method === "PUT"), false);
});

test("resources found inside iframes reach the top page with the frame's referer", async () => {
  const child = { postMessage() {} }, stranger = { postMessage() {} };
  const frames = [{ contentWindow: child }];
  const h = harness({ dom: selector => selector === "iframe, frame" ? frames : [] });
  await h.ready;
  assert.equal(h.api.IS_TOP, true);
  h.api.setActive(true);
  const send = (source, items) => h.api.onFrameItems({ source, data: { channel: h.api.FRAME_CHANNEL, type: "frame-items", items } });
  send(child, [
    { url: "https://player.example/media/clip.mp4", type: "video", source: "网络", size: 2048, referer: "https://player.example/embed/7" },
    { url: "javascript:alert(1)", type: "video" },
    { url: "https://player.example/x.bin", type: "script" },
  ]);
  // 不是自己子框架发来的消息（网页脚本、其他窗口）一律忽略。
  send(stranger, [{ url: "https://evil.example/fake.mp4", type: "video", referer: "https://evil.example/" }]);
  const urls = [...h.api.collect().map(item => item.url)];
  assert.deepEqual(urls, ["https://player.example/media/clip.mp4"]);
  const item = h.api.collect()[0];
  assert.equal(item.frame, true);
  assert.match(h.api.describe(item), /iframe/);
  const curl = await h.api.curlFor(item.url, false);
  assert.match(curl, /Referer: https:\/\/player\.example\/embed\/7/);
  h.api.setActive(false);
  send(child, [{ url: "https://player.example/media/other.mp4", type: "video" }]);
  assert.equal(h.api.collect().some(entry => entry.url.endsWith("other.mp4")), false, "停用后不再接收框架资源");
});

test("the frame agent only reports after the parent asks, using its own page as referer", async () => {
  const posted = [];
  const h = harness({ url: "https://player.example/embed/7" });
  await h.ready;
  const parent = { postMessage: message => posted.push(message) };
  h.context.window.parent = parent;
  h.api.frameAgent();
  const listener = h.listeners.at(-1);
  h.api.addItem("https://cdn.example/early.mp4", "video", { source: "网络" });
  assert.equal(posted.length, 0, "上级没有请求前不发送");
  listener({ source: { postMessage() {} }, data: { channel: h.api.FRAME_CHANNEL, type: "frame-scan" } });
  assert.equal(posted.length, 0, "只响应父窗口");
  listener({ source: parent, data: { channel: h.api.FRAME_CHANNEL, type: "frame-scan" } });
  h.api.addItem("https://cdn.example/later.m3u8", "stream", { source: "网络" });
  const reported = posted.flatMap(message => message.items.map(item => [item.url, item.referer]));
  assert.deepEqual(reported, [["https://cdn.example/early.mp4", "https://player.example/embed/7"], ["https://cdn.example/later.m3u8", "https://player.example/embed/7"]]);
  assert.ok(posted.every(message => message.channel === h.api.FRAME_CHANNEL && message.type === "frame-items"));
  h.api.addItem("https://cdn.example/early.mp4", "video", { source: "网络" });
  assert.equal(posted.length, 2, "同一地址只交一次");
});

test("a new batch can start while another is still running, skipping files already in progress", async () => {
  let created = 0;
  const h = harness({ gm: details => {
    const url = new URL(details.url);
    if (url.pathname === "/api/v1/downloads" && details.method === "POST") {
      created++;
      return details.onload({ status: 200, responseText: JSON.stringify({ tasks: [{ id: created, status: "running", key: "x" }] }) });
    }
    return details.onload({ status: 200, responseText: JSON.stringify({ tasks: [{ id: 1, status: "running", key: "x" }] }) });
  } });
  await h.ready;
  const first = { mode: "server", started: false, destination: { path: "a/", private: false }, limit: 100, round: 1, rounds: 1, archivedOk: 0, deferred: [],
    entries: [{ url: "https://cdn.example/one.bin", type: "file", name: "one.bin", candidate: { ticket: "t1" }, state: "waiting", error: "", tasks: [], folder: "" }] };
  h.api.setBatch(first);
  await h.api.runBatch();
  assert.equal(h.api.batchDone(), false, "服务器任务仍在下载");
  try { h.api.startBatch(["https://cdn.example/one.bin"], "server"); } catch (error) { assert.match(String(error), /createElement/); }
  assert.equal(h.api.getBatch(), first, "全部在进行中时不新建批次");
  assert.match(h.messages.at(-1), /进行中的批次/);
  try { h.api.startBatch(["https://cdn.example/one.bin", "https://cdn.example/two.bin"], "server"); } catch (error) { assert.match(String(error), /createElement/); }
  const second = h.api.getBatch();
  assert.notEqual(second, first);
  assert.deepEqual([...second.entries.map(entry => entry.url)], ["https://cdn.example/two.bin"]);
  const tracked = h.api.getBatches();
  assert.equal(tracked.length, 1, "未开始的确认页不进入跟踪列表");
  assert.equal(tracked[0], first, "进行中的批次继续跟踪");
  assert.equal(first.entries[0].state, "submitted");
});

test("local uploads from parallel batches run one file at a time", async () => {
  let inFlight = 0, peak = 0;
  const h = harness({ fetch: async () => {
    inFlight++; peak = Math.max(peak, inFlight);
    await tick(); await tick();
    inFlight--;
    return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]), { headers: { "Content-Type": "image/png" } });
  } });
  await h.ready;
  const first = h.batch([h.entry("https://images.example/a.jpg"), h.entry("https://images.example/b.jpg")]);
  const running = h.api.runBatch();
  const second = h.batch([h.entry("https://images.example/c.jpg")]);
  await Promise.all([running, h.api.runBatch()]);
  assert.equal(peak, 1, "同一时间只下载一个文件");
  assert.deepEqual([...first.entries, ...second.entries].map(entry => entry.state), ["completed", "completed", "completed"]);
});

test("M3U8 与 YouTube 用加密的本机交接发送 curl 命令及保存位置，其余仍由服务器下载", async () => {
  const h = harness({ cookies: false });
  await h.ready;
  h.api.saveSettings({ destination: "视频", destinationPrivate: false });
  assert.equal(h.api.desktopOnly({ url: "https://cdn.example/a/index.m3u8?t=1" }), true);
  assert.equal(h.api.desktopOnly({ url: "https://www.youtube.com/watch?v=abc", platform: "youtube" }), true);
  assert.equal(h.api.desktopOnly({ url: "https://cdn.example/a.mpd", type: "stream" }), false, "DASH 仍交给服务器");
  assert.equal(h.api.desktopOnly({ url: "https://cdn.example/a.mp4", type: "video" }), false);

  await h.api.sendToDesktop([{ url: "https://cdn.example/one.m3u8" }, { url: "https://cdn.example/two.m3u8" }]);
  const link = new URL(h.api.appLinks().at(-1));
  assert.equal(link.protocol, "tessera:");
  assert.equal(link.hostname, "download-handoff");
  const first = h.handoffs.at(-1);
  assert.equal(first.server, "https://tessera.example");
  assert.equal(first.path, "视频/");
  const input = first.input;
  assert.match(input, /^curl 'https:\/\/cdn\.example\/one\.m3u8' -L/);
  assert.match(input, /\ncurl 'https:\/\/cdn\.example\/two\.m3u8' -L/);
  assert.match(input, /Referer: /);
  assert.doesNotMatch(input, /TEST:secret/, "访问密钥不进入交接");

  h.api.saveSettings({ destination: "私密/", destinationPrivate: true });
  await h.api.sendToDesktop([{ url: "https://www.youtube.com/watch?v=abc", platform: "youtube" }]);
  const second = h.handoffs.at(-1);
  assert.match(second.input, /^curl 'https:\/\/www.youtube.com\/watch\?v=abc' -L/);
  assert.equal(second.private, true);
  assert.equal(second.path, "私密/", "加密保留私密目标的相对路径");
  assert.doesNotMatch(h.api.appLinks().at(-1), /private|path/);
  assert.equal(second.cookies, undefined);
  assert.match(h.messages.at(-1), /桌面版/);

  // 混合选择：M3U8 交给桌面版，普通文件照常进入服务器批次。
  await assert.rejects(h.api.startBatch(["https://cdn.example/three.m3u8", "https://cdn.example/file.bin"], "server"), /createElement/);
  assert.match(h.handoffs.at(-1).input, /three\.m3u8/);
  assert.deepEqual([...h.api.getBatch().entries.map(entry => entry.url)], ["https://cdn.example/file.bin"]);
});

test("执行位置选桌面版：不经服务器解析，按保存文件名交给桌面版，平台链接每次一个", async () => {
  const h = harness({ cookies: false });
  await h.ready;
  h.api.saveSettings({ runner: "desktop", destination: "下载", destinationPrivate: false });
  try { h.api.startBatch(["https://cdn.example/a.mp4", { url: "https://x.com/u/status/1", platform: "x" }, "https://cdn.example/b.zip"], "server"); }
  catch (error) { assert.match(String(error), /createElement/); }
  const current = h.api.getBatch();
  assert.equal(current.mode, "desktop");
  assert.equal(h.requests.filter(request => /downloads\/parse/.test(request.details.url)).length, 0, "桌面版不经服务器解析");
  current.entries[0].name = "第一个.mp4";

  await h.api.runBatch();
  const handoff = h.handoffs.at(-1);
  const input = handoff.input;
  assert.match(input, /^curl 'https:\/\/cdn\.example\/a\.mp4' -L/);
  assert.match(input, /-o '第一个\.mp4'/);
  assert.doesNotMatch(input, /x\.com|b\.zip/, "遇到平台链接前停下");
  assert.equal(handoff.path, "下载/");
  assert.deepEqual([...current.entries.map(entry => entry.url)], ["https://x.com/u/status/1", "https://cdn.example/b.zip"]);

  await h.api.runBatch();
  assert.match(h.handoffs.at(-1).input, /^curl 'https:\/\/x\.com\/i\/web\/status\/1' -L/);
  await h.api.runBatch();
  assert.match(h.handoffs.at(-1).input, /b\.zip' -L[\s\S]*-o 'b\.zip'/);
  assert.equal(h.api.getBatch(), null, "全部交出后关闭确认页");
  assert.equal(h.api.appLinks().length, 3);
});

test("X 帖子按设置把请求头和登录 Cookie 加密交给桌面，唤起链接无凭据", async () => {
  const original = "https://mobile.twitter.com/i/web/status/321/video/1?s=20";
  const cookieSources = [];
  const h = harness({ url: original, gmCookies: url => {
    cookieSources.push(url);
    return [{ name: "auth_token", value: "fixture-cookie", httpOnly: true }];
  } });
  await h.ready;
  const post = h.api.platformOf(original);
  assert.equal(post.platform, "x");
  assert.equal(post.id, "321");
  assert.equal(h.api.platformOf("https://x.com/user/status/321suffix"), null);
  h.api.saveSettings({ runner: "desktop", cookies: true });
  try { h.api.startBatch([post], "server"); }
  catch (error) { assert.match(String(error), /createElement/); }
  await h.api.runBatch();

  const { input, cookies } = h.handoffs.at(-1);
  assert.match(input, /^curl 'https:\/\/x\.com\/i\/web\/status\/321' -L/);
  assert.match(input, /-H 'User-Agent: BrowserTest\/1'/);
  assert.match(input, /-H 'Referer: https:\/\/x\.com\/'/);
  assert.doesNotMatch(input, /Cookie:|auth_token|fixture-cookie|TEST:secret|s=20/);
  assert.equal(cookies, "auth_token=fixture-cookie");
  assert.deepEqual(cookieSources, [post.url]);
  assert.doesNotMatch(h.api.appLinks().at(-1), /fixture-cookie|x\.com|server=/);
  assert.ok(h.requests.every(({details}) => details.url.startsWith("http://127.0.0.1:39769/")), "交接桌面没有向 Tessera 服务器发起解析");

  h.api.saveSettings({ cookies: false });
  await h.api.sendToDesktop([post]);
  assert.equal(h.handoffs.at(-1).cookies, undefined);
  assert.deepEqual(cookieSources, [post.url], "关闭设置后不读取登录项");

  h.api.saveSettings({ cookies: true });
  const current = h.batch([{ ...h.entry(post.url, "video"), platform: "x" }]);
  current.mode = "server";
  await h.api.parseEntries(current, current.entries.slice());
  assert.deepEqual(cookieSources, [post.url, post.url]);
  const payload = JSON.parse(h.requests.find(request => request.details.url.endsWith("/api/v1/downloads/parse")).details.data);
  assert.deepEqual(payload, { input: post.url, cookies: "auth_token=fixture-cookie" });
});

test("多条长地址按收到的交接批次从确认页移除", async () => {
  const h = harness({ cookies: false });
  await h.ready;
  const urls = ["one", "two", "three", "four", "five"].map(name => `https://cdn.example/${name}.m3u8?t=${"a".repeat(14000)}`);
  try { h.api.startBatch(urls, "server"); }
  catch (error) { assert.match(String(error), /createElement/); }
  assert.equal(h.api.getBatch().mode, "desktop");
  assert.equal(h.api.appLinks().length, 0);
  await h.api.runBatch();
  const input = h.handoffs.at(-1).input;
  assert.match(input, /one\.m3u8/);
  assert.match(input, /four\.m3u8/);
  assert.doesNotMatch(input, /five\.m3u8/);
  assert.deepEqual([...h.api.getBatch().entries.map(entry => entry.url)], urls.slice(-1));
  await h.api.runBatch();
  assert.match(h.handoffs.at(-1).input, /five\.m3u8/);
});

test("本机交接拒绝握手冒充，拒收内容时保留确认页条目", async () => {
  const source = "https://x.com/fixture/status/1234";
  let deny = "ready";
  const h = harness({ url: source, desktopResponse: phase => phase === deny ? {
    status: phase === "ready" ? 200 : 409, responseText: JSON.stringify({ ready: true, proof: "invalid" }),
  } : null });
  await h.ready;
  h.api.saveSettings({ runner: "desktop" });
  try { h.api.startBatch([h.api.platformOf(source)], "server"); } catch (error) { assert.match(String(error), /createElement/); }
  const current = h.api.getBatch();
  await h.api.runBatch();
  assert.equal(h.requests.length, 1, "握手错误时不发送密文");
  assert.equal(current.entries.length, 1);
  assert.match(h.messages.at(-1), /无法核验/);
  deny = "deliver";
  await h.api.runBatch();
  assert.equal(h.requests.length, 3);
  assert.equal(h.handoffs.length, 0);
  assert.equal(current.entries.length, 1);
  assert.match(h.messages.at(-1), /处理上一条交接/);
});

test("读不到平台的 HttpOnly 登录凭据时不交出半套 Cookie，并提示原因", async () => {
  // 脚本管理器没有 GM_cookie：只能读到页面可见的 ct0，读不到 auth_token。
  const h = harness({ url: "https://x.com/u/status/9", cookieApi: false, documentCookie: "ct0=visible-csrf; lang=zh" });
  await h.ready;
  h.api.saveSettings({ cookies: true });
  const post = h.api.platformOf("https://x.com/u/status/9");
  await h.api.sendToDesktop([post]);
  assert.equal(h.handoffs.at(-1).cookies, undefined, "只有 ct0 时不发送");
  assert.match(h.messages.at(-1), /读不到 X 的登录凭据[\s\S]*GM_cookie/);

  // 没有登录（连页面可见的登录标记都没有）：照常按公开访问交出，不提示。
  const anonymous = harness({ url: "https://www.youtube.com/watch?v=abc", cookieApi: false, documentCookie: "PREF=f6=40000000" });
  await anonymous.ready;
  anonymous.api.saveSettings({ cookies: true });
  await anonymous.api.sendToDesktop([{ url: "https://www.youtube.com/watch?v=abc", platform: "youtube" }]);
  assert.equal(anonymous.handoffs.at(-1).cookies, undefined);
  assert.doesNotMatch(anonymous.messages.at(-1), /读不到/);

  // 有 GM_cookie 时读得到 HttpOnly 的 SID，完整交出。
  const full = harness({ url: "https://www.youtube.com/watch?v=abc", gmCookies: [{ name: "SID", value: "s", httpOnly: true }, { name: "SAPISID", value: "a" }] });
  await full.ready;
  full.api.saveSettings({ cookies: true });
  await full.api.sendToDesktop([{ url: "https://www.youtube.com/watch?v=abc", platform: "youtube" }]);
  assert.equal(full.handoffs.at(-1).cookies, "SID=s; SAPISID=a");
});
