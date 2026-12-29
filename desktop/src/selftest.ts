// M0 自检：用本机模拟服务器验证网关的关键机制（docs/desktop-client-design.md §9 M0）。
// 运行：npm run selftest。只验证 Electron 与网关本身，真实服务器上的登录、播放等见 desktop/M0.md 的手动清单。
import { app, BrowserWindow, session } from "electron";
import http from "node:http";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CookieJar } from "./cookies.js";
import { Runtime } from "./indexing/runtime.js";
import { ModelFiles } from "./indexing/models.js";
import { VideoSource } from "./indexing/video-source.js";
import { BLOCK_SIZE } from "./engine/crypto.js";
import { execFileSync } from "node:child_process";
import { LocalStore } from "./store.js";
import { normalizeGeneral } from "./config.js";
import { resourceUsage } from "./resource-usage.js";
import { APP_ORIGIN, createUpstream, installGateway, setProxyLogin } from "./gateway.js";
import { traffic } from "./traffic.js";
import { Connectivity, OfflineShelf } from "./offline.js";

type Result = { name: string; ok: boolean; detail: string };
const results: Result[] = [];
const check = (name: string, ok: boolean, detail: string) => { results.push({ name, ok, detail }); };

// 30 秒 8 kHz 单声道 16 位 PCM WAV，用来测试媒体元素的 Range 读取与跳转。
function makeWav(seconds = 600, rate = 16000) {
  const samples = seconds * rate, data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 8000), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8); head.write("fmt ", 12);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

function startUpstream() {
  const wav = makeWav();
  const ranges: string[] = [];
  let assetReads = 0;
  const held: http.ServerResponse[] = [];
  const drips = { open: 0, closed: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const echo = () => res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, origin: req.headers.origin ?? null, host: req.headers.host, referer: req.headers.referer ?? null, via: req.headers["x-via-proxy"] ?? null }));
    if (url.pathname === "/") { res.setHeader("content-type", "text/html; charset=utf-8"); res.end("<!doctype html><title>selftest</title><p>ok</p>"); return; }
    if (url.pathname === "/desktop/app-123456789abc.js") {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" });
      res.end(String(++assetReads)); return;
    }
    if (url.pathname === "/api/auth/v1/login") {
      res.setHeader("set-cookie", "tg_session=abc123; HttpOnly; SameSite=Strict; Path=/api; Secure; Max-Age=3600");
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ csrf_token: "t" })); return;
    }
    if (url.pathname === "/hold") { held.push(res); return; }
    if (url.pathname === "/desktop/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }); res.end("<!doctype html><p>shell</p>"); return; }
    // 一直慢慢下发的媒体流：页面取消后，服务器这边的连接也必须断开（否则补封面截帧会一直占着连接）。
    if (url.pathname === "/drip") {
      drips.open++;
      res.writeHead(200, { "content-type": "video/mp4" });
      const timer = setInterval(() => res.write(Buffer.alloc(16384)), 50);
      res.on("close", () => { clearInterval(timer); drips.closed++; });
      return;
    }
    if (url.pathname === "/api/user/v1/content" && url.searchParams.get("path") === "storage-test.bin") {
      if (req.headers.cookie !== "tg_session=abc123") { res.writeHead(401).end(); return; }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 2 * 1048576 + 3, etag: '"probe-v1"' });
      for (let i = 0; i < 32; i++) res.write(Buffer.alloc(65536, i));
      res.end(Buffer.from([32, 33, 34]));
      return;
    }
    if (["/api/user/v1/list", "/api/user/v1/private/list", "/api/user/v1/content", "/api/user/v1/thumbnail", "/api/user/v1/private/thumbnail"].includes(url.pathname)) {
      if (!req.headers.cookie) res.statusCode = 401;
      res.setHeader("content-type", "application/json"); echo(); return;
    }
    if (url.pathname === "/api/echo") {
      res.setHeader("content-type", "application/json");
      let size = 0; req.on("data", c => { size += c.length; }); req.on("end", echo); return;
    }
    if (url.pathname === "/upload") {
      let size = 0; req.on("data", c => { size += c.length; }); req.on("end", () => res.end(JSON.stringify({ size, length: req.headers["content-length"] ?? null, chunked: req.headers["transfer-encoding"] === "chunked" }))); return;
    }
    if (url.pathname === "/media.wav") {
      const range = req.headers.range;
      res.setHeader("accept-ranges", "bytes"); res.setHeader("content-type", "audio/wav");
      if (range) {
        ranges.push(range);
        const m = /bytes=(\d*)-(\d*)/.exec(range)!;
        let start = m[1] ? Number(m[1]) : wav.length - Number(m[2]);
        let end = m[1] && m[2] ? Number(m[2]) : wav.length - 1;
        end = Math.min(end, wav.length - 1); start = Math.max(0, start);
        res.statusCode = 206; res.setHeader("content-range", `bytes ${start}-${end}/${wav.length}`); res.setHeader("content-length", end - start + 1);
        res.end(wav.subarray(start, end + 1));
      } else { res.setHeader("content-length", wav.length); res.end(wav); }
      return;
    }
    if (url.pathname === "/stream") {
      res.setHeader("content-type", "text/event-stream"); res.setHeader("cache-control", "no-store");
      let n = 0;
      const tick = () => { res.write(`data: ${n}\n\n`); if (++n < 5) setTimeout(tick, 300); else res.end(); };
      tick(); return;
    }
    if (url.pathname === "/gz") {
      res.setHeader("content-encoding", "gzip"); res.setHeader("content-type", "text/plain"); res.end(zlib.gzipSync("hello tessera")); return;
    }
    if (url.pathname === "/redir") { res.statusCode = 302; res.setHeader("location", `http://${req.headers.host}/landing?x=1`); res.end(); return; }
    if (url.pathname === "/landing") { res.end("landed"); return; }
    if (url.pathname === "/sw.js") {
      res.setHeader("content-type", "text/javascript"); res.setHeader("service-worker-allowed", "/");
      res.end(`self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));
self.addEventListener("fetch",e=>{if(new URL(e.request.url).pathname==="/sw-probe")e.respondWith(new Response("from-sw"));});`); return;
    }
    if (url.pathname === "/sw-probe") { res.end("from-server"); return; }
    res.statusCode = 404; res.end("not found");
  });
  return new Promise<{ server: http.Server; origin: string; ranges: string[]; held: http.ServerResponse[]; drips: typeof drips }>(resolve => server.listen(0, "127.0.0.1", () => {
    resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ranges, held, drips });
  }));
}

// 极简 HTTP 代理：只转发明文 http 请求，并加上标记头。设置 auth 后要求 Proxy-Authorization（Basic），记录认证次数。
const proxyAuth: { required: string | null; attempts: number } = { required: null, attempts: 0 };
function startProxy() {
  const proxy = http.createServer((req, res) => {
    if (proxyAuth.required) {
      const header = req.headers["proxy-authorization"];
      if (header) proxyAuth.attempts++;
      if (header !== "Basic " + Buffer.from(proxyAuth.required).toString("base64")) {
        res.writeHead(407, { "proxy-authenticate": 'Basic realm="selftest"', "content-length": "0" }); res.end(); return;
      }
    }
    const target = new URL(req.url ?? "");
    const up = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: { ...req.headers, "x-via-proxy": "1" } }, r => {
      res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res);
    });
    up.on("error", () => { res.statusCode = 502; res.end(); });
    req.pipe(up);
  });
  return new Promise<{ proxy: http.Server; port: number }>(resolve => proxy.listen(0, "127.0.0.1", () => resolve({ proxy, port: (proxy.address() as AddressInfo).port })));
}

/** 通过真实的 Chromium 协议处理器和网关验证工作线程，避免只验证 Node 里的 Response。 */
async function storageSelftest(origin: string, cookies: CookieJar) {
  const ses = session.fromPartition("selftest-storage", { cache: false });
  await ses.setProxy({ mode: "direct" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-worker-"));
  const store = new LocalStore({
    defaultRoot: root, device: "selftest_storage_worker",
    config: () => ({ capGiB: 1, connections: 4, autoSave: true, privateCopies: false, location: null }),
    save() {}, changed() {},
    vault: { load: async () => JSON.stringify({ namespace: "worker-test", key: Buffer.alloc(32, 1).toString("base64url") }), save: async () => {} },
    upstream: createUpstream(ses, cookies, () => origin),
  });
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses, contextIsolation: true, sandbox: true } });
  try {
    await store.start(false);
    installGateway(ses, { server: () => origin, cookies, engine: store });
    await win.loadURL(APP_ORIGIN + "/");
    const result = await win.webContents.executeJavaScript(`(async () => {
      const get = async headers => {
        const r = await fetch("/api/user/v1/content?path=storage-test.bin", { headers, cache: "no-store" });
        const reader = r.body.getReader();
        let length = 0, first, last;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          first ??= value[0]; last = value.at(-1); length += value.length;
        }
        return [r.status, r.headers.get("x-tessera-local"), length, first, last];
      };
      return [await get({}), await get({ Range: "bytes=1048575-1048577" })];
    })()`) as [number, string | null, number, number, number][];
    check("工作线程流式保存与跨块读取", result[0].join() === "200,stored,2097155,0,34"
      && result[1].join() === "206,hit,3,15,16", JSON.stringify(result));
  } finally {
    win.destroy();
    await store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function runSelftest() {
  const { server, origin, ranges, held, drips } = await startUpstream();
  const { proxy, port: proxyPort } = await startProxy();
  const ses = session.fromPartition("persist:selftest");
  const foreground = session.fromPartition("selftest-foreground", { cache: false });
  const covers = [0, 1].map(i => session.fromPartition(`selftest-covers-${i}`, { cache: false }));
  const coverReads = session.fromPartition("selftest-cover-reads", { cache: false });
  const connections = [ses, foreground, ...covers, coverReads];
  await ses.clearStorageData();
  await Promise.all(connections.map(connection => connection.setProxy({ mode: "direct" })));
  const jar = CookieJar.memory();
  // 断网启动：界面静态文件留在本机；停掉模拟服务器后重新加载仍然可以打开（§4.9 [2]）。
  const shelf = new OfflineShelf({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "tessera-shelf-")), encrypt: data => data, decrypt: data => data });
  const connectivity = new Connectivity({ probe: async () => false, changed: () => undefined, setTimer: () => null, clearTimer: () => undefined });
  installGateway(ses, { server: () => origin, cookies: jar, shelf, connectivity, foreground, covers, coverReads });
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses, contextIsolation: true, sandbox: true, autoplayPolicy: "no-user-gesture-required" } });
  const run = <T>(code: string) => win.webContents.executeJavaScript(code, true) as Promise<T>;
  try {
    await win.loadURL(APP_ORIGIN + "/");
    const usage = resourceUsage(app.getAppMetrics());
    const on = normalizeGeneral({ showResourceUsage: true });
    check("应用资源占用采样与旧设置兼容", usage.memoryBytes > 0 && usage.cpu >= 0
      && !normalizeGeneral({}).showResourceUsage && normalizeGeneral({ density: "compact" }, on).showResourceUsage,
      "内存工作集、CPU 使用率、默认关闭和保留开启状态");
    const indexOn = normalizeGeneral({ smartIndex: true });
    check("智能索引默认关闭，按设备保存", normalizeGeneral({}).smartIndex === false && indexOn.smartIndex === true
      && normalizeGeneral({ density: "compact" }, indexOn).smartIndex === true && normalizeGeneral({ smartIndex: "yes" }).smartIndex === false,
      "旧设置文件没有这一项时为关闭；其他设置变化不影响开关");
    check("加载页面", (await run<string>("document.body.textContent")).includes("ok"), "https://tessera.localhost/ 由模拟服务器提供");
    check("安全上下文", await run<boolean>("window.isSecureContext && !!crypto.subtle"), "WebCrypto 需要安全上下文");
    const assets = await run<string[]>(`(async () => {
      const read = (suffix = "") => fetch("/desktop/app-123456789abc.js" + suffix).then(r => r.text());
      return [await read(), await read(), await read("?other")];
    })()`);
    check("常驻窗口复用同版本脚本", assets.join() === "1,1,2" && !shelf.desktopAsset("https://other.example", new URL("/desktop/app-123456789abc.js", APP_ORIGIN)),
      "只复用当前服务器、不带查询参数的脚本");

    await run(`fetch("/api/auth/v1/login",{method:"POST"}).then(r=>r.json())`);
    const echo = await run<{ cookie: string | null; host: string; origin: string | null }>(`fetch("/api/echo").then(r=>r.json())`);
    check("Cookie 保存并随请求带回", echo.cookie === "tg_session=abc123", `服务器收到 Cookie：${echo.cookie ?? "（无）"}`);
    // Touch ID／Windows Hello 登录由主进程提交，必须与页面登录走同一个网关：会话进 Cookie 罐，Origin 改写为服务器。
    jar.store(["tg_session=; Path=/api; Max-Age=0"], "/api/auth/v1/logout");
    const quick = await ses.fetch(APP_ORIGIN + "/api/auth/v1/login", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    check("主进程提交的登录经过网关", quick.ok && jar.header("/api/x") === "tg_session=abc123", `HTTP ${quick.status}`);
    const jsCookie = await run<string>("document.cookie");
    check("HttpOnly Cookie 对脚本不可见", !jsCookie.includes("tg_session"), `document.cookie = "${jsCookie}"`);
    const leaked = await ses.cookies.get({});
    check("页面存储里没有会话 Cookie", !leaked.some(c => c.name === "tg_session"), leaked.map(c => `${c.name}@${c.domain}`).join("、") || "页面 Cookie 存储为空，会话只在网关的 Cookie 罐里");
    check("Host 改写为服务器", echo.host === new URL(origin).host, `Host: ${echo.host}`);
    await storageSelftest(origin, jar);

    // 占满同源 HTTP/1.1 连接后再发起前台读取，不能依靠释放后台请求才能通过。
    const bulk = createUpstream(ses, jar, () => origin);
    const controller = new AbortController();
    const requests = Array.from({ length: 6 }, (_, i) => bulk("/hold?i=" + i, { signal: controller.signal }).then(r => r.text()));
    const settled = Promise.allSettled(requests);
    try {
      for (let n = 0; n < 100 && held.length < requests.length; n++) await new Promise(resolve => setTimeout(resolve, 25));
      const foregroundReads = run<boolean>(`Promise.all(["/api/user/v1/list?stream=1", "/api/user/v1/private/list?stream=1",
        "/api/user/v1/content?preview=1&path=photo.jpg"].map(url => fetch(url).then(r => r.json())))
        .then(items => items.every(item => item.cookie === "tg_session=abc123"))`);
      const ready = await Promise.race([foregroundReads, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2500))]);
      check("后台连接满载时仍可浏览目录和预览", held.length === requests.length && ready, `后台占用 ${held.length} 条连接，前台独立完成：${ready}`);
      const holding = traffic.snapshot().find(item => item.category === "other")?.active ?? 0;
      check("网络活动列出进行中的请求", holding >= requests.length, `进行中的请求：${holding}`);
      const shellReads = run<boolean>(`Promise.all([fetch("/desktop/?window=settings", { cache: "no-store" }).then(r => r.ok),
        fetch("/api/user/v1/content?path=movie.mp4&cover_read=1").then(r => r.json()).then(item => item.cookie === "tg_session=abc123")])
        .then(items => items.every(Boolean))`);
      const shellReady = await Promise.race([shellReads, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2500))]);
      check("后台连接满载时仍可打开设置窗口和补封面", shellReady, `窗口页面与补封面读取不排在后台连接后面：${shellReady}`);
    } finally {
      controller.abort();
      for (const res of held) res.end();
      await settled;
    }

    const dripped = await run<number>(`(async () => {
      const controller = new AbortController();
      const response = await fetch("/drip", { signal: controller.signal });
      const reader = response.body.getReader();
      let bytes = 0;
      while (bytes < 65536) bytes += (await reader.read()).value?.length ?? 0;
      controller.abort();
      return bytes;
    })()`);
    for (let n = 0; n < 120 && drips.closed < drips.open; n++) await new Promise(resolve => setTimeout(resolve, 25));
    check("页面取消读取后释放服务器连接", dripped > 0 && drips.open === 1 && drips.closed === 1, `收到 ${dripped} 字节后取消；服务器端打开 ${drips.open}、已断开 ${drips.closed}`);
    const mediaDrip = await run<boolean>(`new Promise(resolve => {
      const video = document.createElement("video");
      video.preload = "auto"; video.muted = true;
      video.src = "/drip?v=2";
      setTimeout(() => { video.removeAttribute("src"); video.load(); resolve(true); }, 600);
    })`);
    for (let n = 0; n < 120 && drips.closed < drips.open; n++) await new Promise(resolve => setTimeout(resolve, 25));
    check("媒体元素卸下来源后释放服务器连接", mediaDrip && drips.open === 2 && drips.closed === 2, `服务器端打开 ${drips.open}、已断开 ${drips.closed}`);

    const post = await run<{ origin: string | null; referer: string | null }>(`fetch("/api/echo",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}).then(r=>r.json())`);
    check("Origin 改写为服务器", post.origin === origin, `Origin: ${post.origin}；Referer: ${post.referer}`);

    const range = await run<{ status: number; len: number; cr: string | null; first: number }>(`fetch("/media.wav",{headers:{Range:"bytes=100-199"}}).then(async r=>{const b=new Uint8Array(await r.arrayBuffer());return {status:r.status,len:b.length,cr:r.headers.get("content-range"),first:b[0]}})`);
    check("Range 透传（fetch）", range.status === 206 && range.len === 100 && !!range.cr?.startsWith("bytes 100-199/"), `HTTP ${range.status}，${range.len} 字节，${range.cr}`);

    ranges.length = 0;
    const media = await run<{ ok: boolean; duration: number; time: number; error?: string }>(`new Promise(resolve=>{const a=new Audio("/media.wav");a.preload="auto";
      const fail=e=>resolve({ok:false,duration:a.duration,time:a.currentTime,error:String(a.error?.message||e)});a.onerror=fail;setTimeout(()=>fail("timeout"),8000);
      a.onloadedmetadata=()=>{a.onseeked=()=>resolve({ok:true,duration:a.duration,time:a.currentTime});a.currentTime=500;};})`);
    const seekRange = ranges.some(r => { const s = Number(/bytes=(\d+)/.exec(r)?.[1] ?? 0); return s > 10_000_000; });
    check("媒体元素跳转播放", media.ok && Math.round(media.duration) === 600 && seekRange, `时长 ${media.duration?.toFixed?.(1)} 秒，跳到 ${media.time?.toFixed?.(1)} 秒；Range 请求：${ranges.join("，") || "（无）"}${media.error ? "；错误：" + media.error : ""}`);

    const stream = await run<{ first: number; total: number; chunks: number }>(`(async()=>{const t0=performance.now();const r=await fetch("/stream");const rd=r.body.getReader();let first=-1,chunks=0;
      for(;;){const {done,value}=await rd.read();if(done)break;if(first<0)first=performance.now()-t0;chunks+=new TextDecoder().decode(value).split("data:").length-1;}return {first,total:performance.now()-t0,chunks}})()`);
    check("流式响应不被缓冲", stream.chunks === 5 && stream.first < 800 && stream.total > 1000, `首块 ${Math.round(stream.first)} ms，全部 ${Math.round(stream.total)} ms，共 ${stream.chunks} 块`);

    const upload = await run<{ size: number; ms: number }>(`(async()=>{const t0=performance.now();const r=await fetch("/upload",{method:"POST",body:new Blob([new Uint8Array(16*1024*1024)])});const j=await r.json();return {size:j.size,ms:performance.now()-t0}})()`);
    check("16 MB 分片上传", upload.size === 16 * 1024 * 1024, `服务器收到 ${upload.size} 字节，用时 ${Math.round(upload.ms)} ms`);

    // 主进程按本机文件上传（用本机应用打开后回传）：流式请求体分块发送，写缓冲满时等待，不整块读入内存。
    {
      const size = 24 * 1024 * 1024;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (sent >= size) { controller.close(); return; }
        const piece = new Uint8Array(Math.min(256 * 1024, size - sent)); sent += piece.length; controller.enqueue(piece);
      } });
      const started = Date.now();
      const response = await createUpstream(ses, jar, () => origin)("/upload", { method: "PUT", headers: { "content-length": String(size) }, body });
      const result = await response.json() as { size: number; length: string | null; chunked: boolean };
      check("主进程流式上传", result.size === size && result.chunked,
        `服务器收到 ${result.size} 字节，${result.chunked ? "分块" : "按长度"}发送，用时 ${Date.now() - started} ms`);
    }

    {
      // 状态栏速度：页面经网关读取（播放、预览）与主进程上传都计入应用的流量。
      const before = traffic.rates();
      await run(`fetch("/media.wav").then(r => r.arrayBuffer())`);
      const body = new Blob([new Uint8Array(4 * 1024 * 1024)]).stream() as ReadableStream<Uint8Array>;
      await (await createUpstream(ses, jar, () => origin)("/upload", { method: "PUT", body })).json();
      await new Promise(resolve => setTimeout(resolve, 300));
      const after = traffic.rates();
      check("页面读取与上传计入状态栏速度", after.download > before.download && after.upload > 0,
        `下载 ${after.download} B/s，上传 ${after.upload} B/s`);
    }

    const gz = await run<string>(`fetch("/gz").then(r=>r.text())`);
    check("压缩响应正确解码", gz === "hello tessera", `内容：${JSON.stringify(gz)}`);

    const redir = await run<{ url: string; text: string }>(`fetch("/redir").then(async r=>({url:r.url,text:await r.text()}))`);
    check("重定向地址改写回应用", redir.url === APP_ORIGIN + "/landing?x=1" && redir.text === "landed", `最终地址：${redir.url}`);

    // 桌面端不使用 Service Worker：网关不提供 /sw.js，注册必须失败，请求直接到达网关（docs/desktop-client-design.md §7.2）。
    const sw = await run<{ registered: boolean; text: string; error?: string }>(`(async()=>{try{await navigator.serviceWorker.register("/sw.js",{scope:"/"});
      return {registered:true,text:await fetch("/sw-probe").then(r=>r.text())}}catch(e){return {registered:false,text:await fetch("/sw-probe").then(r=>r.text()),error:String(e)}}})()`);
    check("Service Worker 无法注册，请求直达网关", !sw.registered && sw.text === "from-server", sw.registered ? "注册成功了（不应该）" : `注册被拒绝；/sw-probe 返回 ${sw.text}`);

    for (const connection of connections) {
      await connection.setProxy({ mode: "fixed_servers", proxyRules: `http=127.0.0.1:${proxyPort}`, proxyBypassRules: "<-loopback>" });
      await connection.closeAllConnections();
    }
    const viaProxy = await run<{ via: string | null }>(`fetch("/api/echo").then(r=>r.json())`);
    check("代理设置对网关生效", viaProxy.via === "1", `经过代理：${viaProxy.via ? "是" : "否"}`);

    // 需要账号的代理：网关用保存的账号认证；账号不对时只试一次，按 407 失败，不会反复重试。
    proxyAuth.required = "alice:s3cret";
    let password = "s3cret";
    setProxyLogin(() => ({ username: "alice", password }));
    await ses.closeAllConnections();
    const authed = await run<{ via: string | null }>(`fetch("/api/echo",{cache:"no-store"}).then(r=>r.json())`);
    check("代理认证使用保存的账号", authed.via === "1", `经过代理：${authed.via ? "是" : "否"}`);
    const privateList = await run<{ via: string | null; cookie: string | null }>(
      `fetch("/api/user/v1/private/list?stream=1",{cache:"no-store"}).then(r=>r.json())`);
    check("独立前台连接沿用登录会话和代理认证", privateList.via === "1" && privateList.cookie === echo.cookie,
      `经过代理：${privateList.via === "1"}，会话匹配：${privateList.cookie === echo.cookie}，代理认证次数：${proxyAuth.attempts}`);
    const thumbnails = await run<{ via: string | null; cookie: string | null }[]>(
      `Promise.all(["/api/user/v1/thumbnail","/api/user/v1/private/thumbnail"].map(url=>fetch(url,{cache:"no-store"}).then(r=>r.json())))`);
    check("普通和私密封面连接沿用登录会话和代理认证", thumbnails.every(item => item.via === "1" && item.cookie === echo.cookie),
      `核对了 ${thumbnails.length} 个封面请求`);
    password = "wrong"; proxyAuth.attempts = 0;
    await ses.clearAuthCache(); await ses.closeAllConnections();
    const denied = await run<string>(`fetch("/api/echo?again",{cache:"no-store"}).then(r=>String(r.status),e=>"error")`);
    check("代理账号错误时只试一次", denied !== "200" && proxyAuth.attempts === 1, `结果 ${denied}，认证 ${proxyAuth.attempts} 次`);
    proxyAuth.required = null; setProxyLogin(null);
    await Promise.all(connections.map(connection => connection.setProxy({ mode: "direct" })));

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tessera-jar-")), "cookies.bin");
    const saved = await CookieJar.open(file);
    saved.store(["tg_session=xyz; HttpOnly; Path=/api; Max-Age=3600", "tmp=1; Path=/"], "/api/auth/v1/login");
    await saved.flush();
    const reloaded = await CookieJar.open(file);
    const raw = fs.readFileSync(file);
    check("Cookie 罐加密落盘、重启后恢复", reloaded.header("/api/user/v1/x") === "tg_session=xyz" && !raw.includes("xyz"),
      `重新读取：${reloaded.header("/api/user/v1/x")}；会话 Cookie 不落盘；文件${raw.includes("xyz") ? "含明文" : "已加密"}`);
    saved.store(["tg_session=; Path=/api; Max-Age=0"], "/api/auth/v1/logout");
    await saved.flush();
    check("退出登录时清除 Cookie", (await CookieJar.open(file)).header("/api/x") === null, "Max-Age=0 删除对应 Cookie");

    // 放在最后：会停掉模拟服务器。
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await ses.closeAllConnections();
    await win.loadURL(APP_ORIGIN + "/");
    const offlineText = await run<string>("document.body.textContent");
    check("断网时从本机打开界面", offlineText.includes("ok") && !connectivity.online, `页面${offlineText.includes("ok") ? "已打开" : "没有打开"}；在线状态：${connectivity.online ? "在线" : "离线"}`);
    // 各桌面平台都验证原生库装载和沙箱 PDF 资源。自检不需要下载中文搜图权重。
    const ort = await import("onnxruntime-node");
    check("智能索引推理运行时", ort.listSupportedBackends().some(b => b.name === "cpu"), process.platform + "/" + process.arch);
    const parser = new Runtime({ clip: new ModelFiles(app.getPath("userData"), async () => { throw new Error("自检不能下载模型"); }) });
    try {
      await win.loadURL("data:text/html,<p>Index test</p><p style='break-before:page'>Page two</p>");
      const bytes = await win.webContents.printToPDF({});
      const doc = await parser.run("pdf", bytes, 2) as { pages: string[] };
      check("智能索引沙箱提取 PDF", doc.pages.length === 2 && doc.pages[1].includes("Page two"), doc.pages.length + " 页");
      const pages = await parser.run("pdf-pages", { bytes, pages: [2] }, 2) as { page: number; bytes: Uint8Array }[];
      check("智能索引按页渲染供 OCR", Array.isArray(pages) && pages[0]?.page === 2 && pages[0].bytes[0] === 0xff, (Array.isArray(pages) ? pages.length : 0) + " 页");
      // 较大的文档由解析窗口按块读取本机副本：协议、CORS 和页面的 connect-src 少一步都读不到。
      const stored = { size: bytes.length, blocks: Math.ceil(bytes.length / 1024 ** 2), read: async (i: number) => bytes.subarray(i * 1024 ** 2, (i + 1) * 1024 ** 2), release: () => undefined };
      const big = await parser.run("pdf", { source: new VideoSource(stored as never, "application/octet-stream") }, 2) as { pages?: string[] };
      const bigPages = await parser.run("pdf-pages", { source: new VideoSource(stored as never, "application/octet-stream"), pages: [2] }, 2) as unknown[];
      check("智能索引按块读取较大的文档", big.pages?.length === 2 && bigPages?.length === 1, `${big.pages?.length ?? 0} 页，渲染 ${bigPages?.length ?? 0} 页`);
      const gone = await parser.run("pdf", { source: new VideoSource({ ...stored, read: async () => null } as never, "application/octet-stream") }, 2).then(() => "", (error: Error) => error.message);
      check("读取中副本失效时稍后重试", gone === "本机副本已变化", gone || "没有报错");
      const picture = Array.isArray(pages) ? await parser.run("pixels", pages[0].bytes, 2) as { data?: Uint8Array; width: number; height: number } : undefined;
      check("智能索引解码图片供文字识别", !!picture?.data && picture.data.length === picture.width * picture.height * 4, picture ? `${picture.width}×${picture.height}` : "没有图片");
      parser.close();
      const reopened = await parser.run("pdf", bytes, 2).catch((error: unknown) => ({ pages: [] as string[], error: String(error) })) as { pages: string[]; error?: string };
      check("智能索引解析窗口关闭后可重建", reopened.pages.length === 2, reopened.error ?? reopened.pages.length + " 页");
      // 旧格式的解析在单独的模块里，网页内容要用浏览器自己的解析器，Node 测试覆盖不到。
      const rtf = await parser.run("document", Buffer.from("{\\rtf1\\ansi\\ansicpg936 \\u21512?\\u21516?\\par}"), 2) as { pages?: string[] };
      const page = await parser.run("document", Buffer.concat([Buffer.from("<html><meta charset=gb2312><table><tr><td>"), Buffer.from([0xba, 0xcf, 0xcd, 0xac]), Buffer.from("</td><td>8000</td></tr></table></html>")]), 2) as { pages?: string[] };
      check("智能索引读取旧格式文档", rtf.pages?.[0] === "合同" && page.pages?.[0].replace(/\s+/g, " ") === "合同 8000", JSON.stringify([rtf.pages, page.pages]));
      const image = await parser.run("image", Buffer.from("not an image"), 2) as { unsupported?: boolean };
      check("智能索引不支持的图片格式不算失败", image?.unsupported === true, JSON.stringify(image));
      // 画面采样要求 tessera-index 在启动前注册为可流式、支持 CORS 的特权协议，并且响应带 CORS 头，否则画布被污染、全部判为不支持。
      const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
      const ffmpeg = [path.join(app.getAppPath(), "vendor", "ffmpeg", `${process.platform === "win32" ? "win" : "mac"}-${process.arch}`, exe),
        ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, exe))].find(file => fs.existsSync(file));
      if (!ffmpeg) check("智能索引视频画面采样", true, "跳过：没有 FFmpeg（先运行 scripts/fetch-ffmpeg.mjs）");
      else {
        const file = path.join(app.getPath("userData"), "sample.mp4");
        execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=2:duration=40",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file]);
        const video = fs.readFileSync(file);
        const copy = { size: video.length, blocks: Math.ceil(video.length / BLOCK_SIZE), release() {},
          read: async (i: number) => video.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE) };
        const sampled = await parser.run("video", { source: new VideoSource(copy as never, "video/mp4"), done: [] }, 2) as { slots?: number; frames?: { slot: number }[] };
        check("智能索引视频画面采样", sampled?.slots === 2 && sampled.frames?.length === 2, JSON.stringify({ slots: sampled?.slots, frames: sampled?.frames?.length ?? sampled }));
        // 重新保存设置、开关智能索引和空闲回收都会关闭解析窗口，之后必须能重建。
        parser.close();
        const next = new Runtime({ clip: new ModelFiles(app.getPath("userData"), async () => { throw new Error("自检不能下载模型"); }) });
        try {
          const again = await next.run("video", { source: new VideoSource(copy as never, "video/mp4"), done: [] }, 2) as { frames?: unknown[] };
          check("智能索引解析窗口关闭后可重建（视频）", again?.frames?.length === 2, JSON.stringify({ frames: again?.frames?.length ?? again }));
        } finally { next.close(); }
      }
    } finally { parser.close(); }

    // 确认框：页面脚本不能代为同意，只有真实输入算数；会话失效时按拒绝处理。
    {
      const { ConfirmWindow } = await import("./windows/confirm.js");
      const confirm = new ConfirmWindow({ parent: () => null, accent: () => "#2864C8", background: () => "#FFFFFF", visible: false });
      const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const open = async (signal?: AbortSignal) => {
        const result = confirm.ask({ title: "自检", detail: "说明", items: [{ label: "查询", text: "<b>纯文本</b>" }] }, signal);
        // 机器慢时窗口打开得晚：等文案写入（同时装好按键监听）再操作，并越过刚弹出时不接受点击的 400 毫秒。
        const page = confirm.current!.webContents;
        for (let i = 0; i < 100; i++) {
          if (await page.executeJavaScript('document.getElementById("title")?.textContent === "自检"').catch(() => false)) break;
          await wait(100);
        }
        await wait(600);
        return { result, page };
      };
      const first = await open();
      const text = await first.page.executeJavaScript('document.getElementById("accept").click(); document.querySelector("dd").textContent + document.querySelectorAll("b").length + typeof window.tesseraDesktop') as string;
      await wait(100);
      const kept = Boolean(confirm.current);
      const at = await first.page.executeJavaScript('(()=>{const r=document.getElementById("accept").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()') as { x: number; y: number };
      for (const type of ["mouseDown", "mouseUp"] as const) first.page.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
      const allowed = await Promise.race([first.result, wait(3000)]);
      const second = await open();
      // 不显示的窗口没有键盘焦点时会丢掉按键，先取得焦点，没有回应再按。
      let refused: unknown;
      for (let i = 0; i < 10 && refused === undefined; i++) {
        second.page.focus();
        second.page.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
        refused = await Promise.race([second.result, wait(500)]);
      }
      const abort = new AbortController(), third = await open(abort.signal);
      abort.abort();
      const stopped = await Promise.race([third.result, wait(3000)]);
      check("确认框只接受真实点击", kept && text === "<b>纯文本</b>0undefined" && allowed === true && refused === false && stopped === false && !confirm.current,
        JSON.stringify({ kept, text, allowed, refused, stopped }));
    }
  } catch (error) {
    check("自检过程", false, error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    await ses.clearStorageData();
    server.close(); proxy.close();
    const width = Math.max(...results.map(r => r.name.length));
    for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name.padEnd(width, "　")}  ${r.detail}`);
    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} 项通过`);
    app.exit(failed ? 1 : 0);
  }
}
