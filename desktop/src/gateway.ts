// 本机网关：页面固定在 https://tessera.localhost，这里把它的请求转发到当前服务器（docs/desktop-client-design.md §7.2）。
// 只接管这一个主机名，其他 https 请求原样放行。请求体和响应体都按流转发，Range 原样透传。
//
// M0 验证得出的两条约束（desktop/M0.md）：
// 1. Chromium 不保存协议处理器响应里的 Set-Cookie，所以 Cookie 由网关的 CookieJar 保存并在转发时附上。
// 2. session.fetch 的 redirect: "manual" 会直接报错，所以用 net.request 接住重定向，再把 3xx 交给页面跟随。
import { CHANGE_BODIES, indexChange, type IndexChange } from "./indexing/changes.js";
import { net, type Session } from "electron";
import { Readable } from "node:stream";
import fs from "node:fs/promises";
import path from "node:path";
import type { CookieJar } from "./cookies.js";
import { unreachable, type Connectivity, type OfflineShelf } from "./offline.js";
import { PENDING_ROUTES, type PendingQueue } from "./pending.js";
import { DIRECTORY_TYPE, directoryStream } from "./engine/directory-stream.js";
import { coverTrace } from "./cover-trace.js";
import type { WarmRequest, WarmRequests } from "./warm.js";
import { classify, traffic, type TrafficCategory } from "./traffic.js";

export const APP_HOST = "tessera.localhost";
export const APP_ORIGIN = `https://${APP_HOST}`;

// 不转发给服务器的请求头：由网络层重新生成、由网关另行处理，或会暴露应用自己的地址。
const DROP_REQUEST = new Set(["x-tessera-preview-window", "host", "connection", "content-length", "keep-alive", "transfer-encoding", "upgrade", "cookie", "origin", "referer"]);
// 不回给页面的响应头：编码由网络层处理（服务器返回的 .br／.gz 在这里已解压，此时 Content-Length 也一并去掉），Cookie 由网关保存。
const DROP_RESPONSE = new Set(["content-encoding", "connection", "keep-alive", "transfer-encoding", "alt-svc", "strict-transport-security", "set-cookie"]);

const SERVICE_WORKER_PATH = "/sw.js";

/** 清除存储分区里残留的 Service Worker 及其缓存（早期版本在应用里加载过网页端时注册过）。每次启动执行，代价很小。 */
export async function dropServiceWorkers(session: Session) {
  await session.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
}

export type GatewayOptions = {
  localUiRoot?: string;
  onRead?: (pathname: string, response: Response | null, elapsed: number, request: Request) => void;
  /** 读取文件内容的响应头已就绪：判断正在看的视频是否要联网（indexing/video-reads.ts）。不能读取响应体。 */
  onContent?: (request: Request, url: URL, response: Response) => void;
  /** 当前服务器地址（如 https://tessera.example.com），未配置时返回 null。每个请求都会读取，修改地址立即生效。 */
  server: () => string | null;
  /** 地址切换开始时递增，防止旧请求在恢复原地址后重新生效。 */
  connectionVersion?: () => number;
  cookies: CookieJar;
  /** 前台目录与预览独立使用的连接池。认证仍经同一 CookieJar。 */
  foreground?: Session;
  /** 封面回源的临时连接池。只分流读取封面和批量查询状态的请求，本机命中不占连接。 */
  covers?: Session[];
  /** 生成封面读取文件内容（cover_read=1 后台、2 手动）的连接池：视频截帧会长时间占着 Range 请求，不能挤占上传、同步和设置页的连接。 */
  coverReads?: Session;
  /** 本机文件引擎（§7.3）：能处理的读取由它返回；forward 是原样回源，未命中时由它调用并顺带保存。 */
  engine?: {
    handle(request: Request, url: URL, forward: () => Promise<Response>): Promise<Response | null>;
    logout(): Promise<void>;
    refreshKeys(): Promise<void>;
    /** 私密空间锁定：丢弃私密层密钥（§7.3.7）。 */
    lockPrivate?(): Promise<void>;
  };
  /** 同步文件夹里有同一版本的原件时直接从那里读（synced-files.ts），不经过本机副本，也不联网。 */
  synced?: (request: Request, url: URL) => Promise<Response | null>;
  /** 断网使用（§4.9 [2]）：界面静态文件与启动必需的账号记录在本机留一份，连不上服务器时返回它。 */
  shelf?: OfflineShelf;
  /** 启动预取（warm.ts）：页面的第一次请求接上已经发出的那一份。 */
  warm?: WarmRequests;
  /** 在线状态：每次转发的结果都报给它。 */
  connectivity?: Connectivity;
  /** 待同步队列：离线时的改名、移动、移到回收站、新建文件夹先排队，列表叠加这些操作。 */
  pending?: PendingQueue;
  /** 普通空间的写请求成功后通知智能索引（indexing/changes.ts）。 */
  onChange?: (change: IndexChange) => void;
  /** 账号状态变化（退出登录、修改登录密码）：删除为这个账号保存的 Touch ID 解锁密码（§4.6）。 */
  onAuthenticated?: (session: { bucket_id?: number; csrf_token?: string }, cookie: string, login: boolean) => Promise<void>;
  onAccountChange?: (event: "logout" | "password" | "expired") => void | Promise<void>;
  /** 修改密码或移除通行密钥使私密授权失效，需要立即通知其他窗口。 */
  onPrivateRevoked?: () => void;
};

/** 经网关的 Cookie 罐向当前服务器发请求（引擎核对版本、补块、取密钥用）。path 含查询参数。 */
/** source：发起方，用于「网络活动」按用途分组（本机文件引擎、传输或其他）。 */
export function createUpstream(session: Session, cookies: CookieJar, server: () => string | null, connectionVersion?: () => number, foreground?: Session,
  source: "engine" | "transfers" | "index" | "other" = "other", warm?: WarmRequests) {
  return async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array | ReadableStream<Uint8Array>; signal?: AbortSignal } = {}) => {
    const base = server();
    const version = connectionVersion?.();
    if (!base) throw new Error("还没有设置服务器地址");
    const method = init.method ?? "GET";
    const body = init.body === undefined ? null : init.body instanceof ReadableStream ? init.body : new Blob([init.body as BlobPart]).stream() as ReadableStream<Uint8Array>;
    // 仅文件引擎传 foreground。缺块读取、版本验证和私密密钥握手都可能挡住预览首帧。
    const interactive = foreground && !init.headers?.["x-tessera-background"] &&
      /^\/api\/user\/v1\/(?:private\/)?(?:content\?|cache\/session$)/.test(path);
    const category = classify(source, method, new URL(path, base), init.headers ?? {});
    const early = await warm?.take(method, path);
    if (early) { await body?.cancel(); return early; }
    return fetchUpstream(interactive ? foreground : session, cookies, new URL(base), { method, path, headers: { ...init.headers }, body, signal: init.signal, category }, () => server() === base && connectionVersion?.() === version);
  };
}

/** 只隔离前台所需的请求。封面 GET 单独分流，文件上传、下载和后台预读继续使用原连接池。 */
function foregroundRequest(request: Request, url: URL) {
  if (request.method !== "GET" || request.headers.has("x-tessera-background") || url.searchParams.has("cover_read")) return false;
  // 窗口的页面与启动脚本：没有它们窗口画不出来（设置窗口要等首帧才显示）。
  if (url.pathname === "/desktop/" || /^\/desktop\/[\w.-]+\.(?:js|css)$/.test(url.pathname)) return true;
  if (url.pathname === "/api/auth/v1/me" || url.pathname === "/api/user/v1/private/status") return true;
  const route = url.pathname.replace(/^\/api\/user\/v1\/(?:private\/)?/, "");
  if (route === "content") return url.searchParams.get("preview") === "1" && !url.searchParams.has("download");
  return /^(?:list|search|starred|library|library\/folders|library\/albums|preview-list|preview-assets|files\/info|media\/preview)$/.test(route);
}

export function installGateway(session: Session, options: GatewayOptions) {
  let nextCover = 0;
  // 只有已联网验证过的同一登录会话能为预热窗口提供启动信息。主窗口和私密授权仍各自在线确认。
  let viewerSession: { server: string; version?: number; cookie: string; until: number; account: object } | null = null;
  session.protocol.handle("https", async request => {
    const url = new URL(request.url);
    if (url.hostname !== APP_HOST) return session.fetch(request, { bypassCustomProtocolHandlers: true });
    // 本地构建缺文件时明确报错，防止混入服务器上的另一版脚本。
    if (options.localUiRoot && request.method === "GET" && url.origin === APP_ORIGIN &&
        (/^\/desktop(?:\/|$)/.test(url.pathname) || /^\/(?:preview-|composer-|qr-code-|heif-worker-|pdfjs\/|heif\/)/.test(url.pathname))) {
      const asset = /^\/desktop\/?$/.test(url.pathname) ? "/desktop/index.html" : url.pathname;
      const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
        ".wasm": "application/wasm", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };
      const type = types[path.extname(asset)];
      if (type && /^\/[a-zA-Z0-9_./-]+$/.test(asset)) {
        try {
          const root = await fs.realpath(options.localUiRoot);
          const file = await fs.realpath(path.join(root, asset));
          if (file.startsWith(root + path.sep)) {
            const data = await fs.readFile(file);
            console.info("[local-ui]", asset);
            return new Response(data, { headers: { "content-type": type, "cache-control": "no-store" } });
          }
        } catch { /* 统一返回本地构建提示 */ }
      }
      return failure(404, "not_found", "缺少本地桌面资源，请在 web 目录运行 node build-apps.mjs");
    }
    // 桌面端不使用 Service Worker（缓存、下载、预览由主进程的本机文件引擎负责）：网页端的 /sw.js 一律不提供，
    // 复用的网页组件即使尝试注册也会失败，Service Worker 不会挡在网关前面接管请求。
    if (url.pathname === SERVICE_WORKER_PATH) return failure(404, "not_found", "桌面端不使用 Service Worker");
    const server = options.server();
    const version = options.connectionVersion?.();
    if (!server) return failure(503, "not_configured", "还没有设置服务器地址");
    const origin = new URL(server).origin;
    const stillCurrent = () => options.server() === server && options.connectionVersion?.() === version;
    const { shelf, connectivity, pending } = options;
    if (shelf && request.method === "GET" && !request.headers.has("range") && !/no-cache|no-store/i.test(request.headers.get("cache-control") ?? "")) {
      const asset = shelf.desktopAsset(origin, url);
      if (asset) return asset;
    }
    const me = request.method === "GET" && url.pathname === "/api/auth/v1/me";
    const logout = request.method === "POST" && url.pathname === "/api/auth/v1/logout";
    let detached = false;
    const initialCookie = options.cookies.header("/api/");
    if (viewerSession && (viewerSession.server !== server || viewerSession.version !== version ||
        viewerSession.cookie !== initialCookie || Date.now() >= viewerSession.until)) viewerSession = null;
    if (me && !url.search && viewerSession && request.headers.get("x-tessera-preview-window") === "1")
      return Response.json(viewerSession.account, { headers: { "cache-control": "no-store" } });
    // 能排队的写请求：先把请求体（小 JSON）读出来，离线、队列里还有操作、或转发失败时写进队列。
    let queued: string | null = null;
    if (pending && request.method === "POST" && PENDING_ROUTES.has(url.pathname)) {
      queued = await request.text();
      if (connectivity?.online === false || pending.size > 0) {
        const captured = await pending.capture(url.pathname, queued, stillCurrent);
        if (!stillCurrent()) return failure(503, "connection_changed", "服务器连接已更改，请重试");
        if (captured) { if (connectivity?.online !== false) void pending.flush(); return captured; }
      }
    }
    const small = queued ?? (options.onChange && request.method === "POST" && CHANGE_BODIES.has(url.pathname) ? await request.text() : null);
    const outgoing = small === null ? request : new Request(request.url, { method: request.method, headers: request.headers, body: small, signal: request.signal });
    const connection = options.foreground && foregroundRequest(request, url) ? options.foreground : session;
    const passThrough = () => {
      const pools = options.covers;
      const cover = request.method === "GET" ? /^\/api\/user\/v1\/(?:private\/)?thumbnail$/.test(url.pathname)
        : request.method === "POST" && /^\/api\/user\/v1\/(?:private\/)?thumbnail\/status$/.test(url.pathname);
      const coverRead = request.method === "GET" && url.searchParams.has("cover_read");
      const pool = pools?.length && cover ? pools[nextCover++ % pools.length] : coverRead && options.coverReads ? options.coverReads : connection;
      const send = () => forward(pool, options.cookies, outgoing, url, new URL(server), stillCurrent);
      const early = request.method === "GET" ? options.warm?.take("GET", url.pathname + url.search) : null;
      return early ? early.then(response => response ?? send()) : send();
    };
    const local = () => request.method === "GET" && shelf ? shelf.recall(origin, url) : null;
    const started = performance.now();
    let reported = false;
    try {
      let response = await options.synced?.(request, url).catch(() => null) ?? (options.engine ? await options.engine.handle(request, url, passThrough) : null) ?? await passThrough();
      if (!stillCurrent()) { await response.body?.cancel(); return failure(503, "connection_changed", "服务器连接已更改，请重试"); }
      if (request.method === "GET") { reported = true; options.onRead?.(url.pathname, response, performance.now() - started, request); options.onContent?.(request, url, response); }
      // 引擎在连不上服务器时自己返回目录记录（x-tessera-local: offline），同样算作离线。
      const proxyDown = unreachable(response.status, response.headers.get("content-type"));
      const down = proxyDown || response.headers.get("x-tessera-local") === "offline";
      if (!["hit", "synced"].includes(response.headers.get("x-tessera-local") ?? "")) connectivity?.report(!down, down ? `${request.method} ${url.pathname}：HTTP ${response.status}` : undefined);
      if (down) {
        const saved = proxyDown ? local() : null;
        if (saved) { await response.body?.cancel(); return saved; }
      } else if (request.method === "GET" && shelf) response = await shelf.remember(origin, url, response, stillCurrent);
      if (shelf && request.method === "GET" && response.ok && MAIN_LISTING.test(url.pathname) && !url.searchParams.get("cursor")) shelf.rememberListing(origin, url.pathname + url.search);
      if (pending?.size && request.method === "GET" && url.pathname === LIST_PATH && !url.searchParams.get("cursor")) response = await overlayListing(pending, url, response);
      if (!stillCurrent()) { await response.body?.cancel(); return failure(503, "connection_changed", "服务器连接已更改，请重试"); }
      if (response.ok && options.onChange && request.method !== "GET") {
        const change = indexChange(request.method, url.pathname, small, url.searchParams);
        if (change) options.onChange(change);
      }
      const login = request.method === "POST" && (url.pathname === "/api/auth/v1/login" || url.pathname === "/api/auth/v1/passkeys/login/verify");
      if (me || response.status === 401 || response.status === 403 || (request.method === "POST" && url.pathname.startsWith("/api/auth/")))
        viewerSession = null;
      const cookie = options.cookies.header("/api/");
      if (options.onAuthenticated && (login || me) && response.ok && cookie && (login || initialCookie === cookie)) {
        const account = await response.clone().json().catch(() => null);
        if (account && stillCurrent() && cookie === options.cookies.header("/api/")) {
          await options.onAuthenticated(account, cookie, login);
          if (me && !url.search && account.unlocked === true && account.bucket_id && account.csrf_token && stillCurrent() &&
              cookie === options.cookies.header("/api/") && Number.isFinite(account.expires_at)) {
            const until = Math.min(Date.now() + 60_000, account.expires_at * 1000);
            viewerSession = { server, version, cookie, until, account };
          }
        }
      }
      if (logout && response.status < 400 && (!cookie || cookie === initialCookie)) {
        // 立即停用旧账号。即使本机副本密钥清理失败，也要等独立的编辑草稿收尾。
        detached = true;
        const secured = options.onAccountChange?.("logout");
        try {
          shelf?.forgetRecords();
          pending?.clear();
          await options.engine?.logout();
        } finally { await secured; }
      } else if (!logout && options.engine && !(login && options.onAuthenticated)) {
        await authChanged(options.engine, request.method, url.pathname, response.status);
      }
      if (me && response.status === 401 && (!cookie || initialCookie === cookie)) await options.onAccountChange?.("expired");
      if (request.method === "POST" && response.status < 400) {
        if (url.pathname === "/api/auth/v1/password") await options.onAccountChange?.("password");
        if (url.pathname === "/api/auth/v1/password" || url.pathname === "/api/auth/v1/passkeys/delete") {
          void options.engine?.lockPrivate?.();
          options.onPrivateRevoked?.();
        }
      }
      return response;
    } catch (error) {
      if (request.signal?.aborted) throw error;
      if (!stillCurrent()) return failure(503, "connection_changed", "服务器连接已更改，请重试");
      if (request.method === "GET" && !reported) options.onRead?.(url.pathname, null, performance.now() - started, request);
      connectivity?.report(false, `${request.method} ${url.pathname}：${(error instanceof Error ? error.message : String(error)).replace(/\w+:\/\/\S+/g, "<地址>")}`.slice(0, 300));
      if (queued !== null && pending) {
        const captured = await pending.capture(url.pathname, queued, stillCurrent);
        if (!stillCurrent()) return failure(503, "connection_changed", "服务器连接已更改，请重试");
        if (captured) return captured;
      }
      const saved = local();
      if (saved) return saved;
      return failure(502, "offline", `无法连接服务器：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      // 页面即使断网也会退出。旧请求不得清理随后登录的新会话。
      if (logout && !detached && stillCurrent()) {
        const cookie = options.cookies.header("/api/");
        if (!cookie || initialCookie === cookie) {
          viewerSession = null;
          await options.onAccountChange?.("expired");
        }
      }
    }
  });
}

const LIST_PATH = "/api/user/v1/list";
/** 工作区各页的主列表（普通空间）：记住最近一次，下次启动时预取。 */
const MAIN_LISTING = /^\/api\/user\/v1\/(?:list|library|library\/folders|library\/albums|starred)$/;

/** 启动预取要发的请求：入口页面不需要登录，其余只在已有登录会话时发出。 */
export function startWarm(warm: WarmRequests, session: Session, cookies: CookieJar, server: () => string | null, connectionVersion: () => number, device: string, shelf: OfflineShelf | null) {
  const base = server(), version = connectionVersion();
  if (!base) return;
  const requests: WarmRequest[] = [{ method: "GET", path: "/desktop/" }];
  if (cookies.header("/api/")) {
    requests.push({ method: "GET", path: "/api/auth/v1/me" }, { method: "POST", path: "/api/user/v1/cache/session", body: JSON.stringify({ device }) });
    const listing = shelf?.lastListing;
    if (listing?.origin === new URL(base).origin && MAIN_LISTING.test(listing.path.split("?")[0])) requests.push({ method: "GET", path: listing.path });
  }
  warm.start(requests, ({ method, path, body }) => fetchUpstream(session, cookies, new URL(base), { method, path,
    headers: body ? { "content-type": "application/json" } : {}, body: body ? new Blob([body]).stream() as ReadableStream<Uint8Array> : null, category: "browse" },
    () => server() === base && connectionVersion() === version));
}

/** 待同步操作需覆盖每一批目录，不能对流式响应调用 text() 等待整个目录。 */
async function overlayListing(pending: PendingQueue, url: URL, response: Response) {
  if (response.status !== 200 || !(response.headers.get("content-type") ?? "").includes("json")) return response;
  if (response.headers.get("content-type")?.startsWith(DIRECTORY_TYPE)) {
    const overlay = pending.directoryOverlay(url.searchParams.get("prefix") ?? "");
    const result = directoryStream(response, { overlay });
    if (result !== response) result.headers.set("x-tessera-pending", String(pending.size));
    return result;
  }
  const text = await response.text();
  let listing: Record<string, unknown>;
  try { listing = JSON.parse(text) as Record<string, unknown>; } catch { return new Response(text, { status: 200, headers: response.headers }); }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("x-tessera-pending", String(pending.size));
  return new Response(JSON.stringify(pending.overlay(url.searchParams.get("prefix") ?? "", listing)), { status: 200, statusText: response.statusText, headers });
}

/** 登录与退出：引擎据此取得或删除本机副本的密钥（§7.3.3）。 */
async function authChanged(engine: NonNullable<GatewayOptions["engine"]>, method: string, pathname: string, status: number) {
  if (method !== "POST") return;
  // 锁定私密空间：无论服务器是否成功，本机都先丢弃私密层密钥。
  if (pathname === "/api/user/v1/private/lock") { void engine.lockPrivate?.(); return; }
  if (status >= 400) return;
  if (pathname === "/api/auth/v1/login" || pathname === "/api/auth/v1/passkeys/login/verify") void engine.refreshKeys();
}

type Upstream = { proxyAuthenticated?: boolean; status: number; statusText: string; headers: Record<string, string | string[]>; body: ReadableStream<Uint8Array> | null; location?: string };

async function forward(session: Session, cookies: CookieJar, request: Request, url: URL, server: URL, stillCurrent: () => boolean) {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => { if (!DROP_REQUEST.has(name.toLowerCase())) headers[name] = value; });
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  return fetchUpstream(session, cookies, server, { method: request.method, path: url.pathname + url.search, headers, body: hasBody ? request.body : null, signal: request.signal,
    category: classify("page", request.method, url, headers) }, stillCurrent);
}

async function fetchUpstream(session: Session, cookies: CookieJar, server: URL,
  input: { method: string; path: string; headers: Record<string, string>; body: ReadableStream<Uint8Array> | null; signal?: AbortSignal | null; category?: TrafficCategory }, stillCurrent: () => boolean) {
  input.signal?.throwIfAborted();
  if (!stillCurrent()) throw new Error("服务器连接已更改");
  const target = new URL(input.path, server);
  if (target.origin !== server.origin) throw new Error("不能向其它服务器转发登录会话");
  const headers = { ...input.headers };
  const cookie = cookies.header(target.pathname);
  if (cookie) headers.cookie = cookie;
  const transmit = () => send(session, {
    method: input.method,
    url: target.href,
    headers,
    // 协议处理器拿不到页面的 Origin 头；写操作统一带上服务器自己的来源，与浏览器直接访问时一致。
    origin: input.method === "GET" || input.method === "HEAD" ? undefined : server.origin,
    body: input.body,
    signal: input.signal ?? undefined,
    category: input.category,
  });
  const current = () => stillCurrent() && (!target.pathname.startsWith("/api/") || cookie === cookies.header(target.pathname));
  let upstream = await transmit();
  // Chromium 首次应答 HTTP 代理的 407 时可能移除手工 Cookie。只重试一次本来带会话的只读 API，
  // 且必须仍是同一连接和账号。不能重发上传、写入或普通的认证失败请求。
  if (upstream.proxyAuthenticated && upstream.status === 401 && cookie && input.method === "GET" &&
      target.pathname.startsWith("/api/") && !upstream.headers["set-cookie"]) {
    await upstream.body?.cancel();
    if (!current() || input.signal?.aborted) throw new Error("服务器连接已更改");
    upstream = await transmit();
  }
  if (!current()) {
    await upstream.body?.cancel();
    throw new Error("服务器连接已更改");
  }
  const setCookies = upstream.headers["set-cookie"];
  if (setCookies) cookies.store(Array.isArray(setCookies) ? setCookies : [setCookies], target.pathname);

  const out = new Headers();
  const encoded = upstream.headers["content-encoding"] !== undefined;
  for (const [name, value] of Object.entries(upstream.headers)) {
    const lower = name.toLowerCase();
    if (DROP_RESPONSE.has(lower) || (encoded && lower === "content-length")) continue;
    for (const item of Array.isArray(value) ? value : [value]) out.append(name, item);
  }
  if (upstream.location) out.set("location", rewriteUrl(upstream.location, server.origin, APP_ORIGIN));
  const noBody = upstream.body === null || upstream.status === 204 || upstream.status === 304 || input.method === "HEAD";
  // 不返回的响应体也要取消，请求才算结束（「网络活动」里的进行中计数）。
  if (noBody) await upstream.body?.cancel().catch(() => undefined);
  return new Response(noBody ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

/** 需要账号的代理：主进程发出的请求（网关、引擎、传输、连接探测）在这里取账号；返回 null 时放弃认证。 */
export type ProxyLogin = (info: { host: string; port: number; realm: string }) => { username: string; password: string } | null;
let proxyLogin: ProxyLogin | null = null;
export function setProxyLogin(login: ProxyLogin | null) { proxyLogin = login; }

/** 主进程自己的简单 GET（连接探测、检查更新）：同样经 net.request，才能用上代理账号。 */
export async function plainFetch(session: Session, url: string, init: { headers?: Record<string, string>; signal?: AbortSignal; proxyLogin?: ProxyLogin | null } = {}) {
  const upstream = await send(session, { method: "GET", url, headers: init.headers ?? {}, body: null, signal: init.signal, proxyLogin: init.proxyLogin, category: "other" });
  const headers = new Headers();
  for (const [name, value] of Object.entries(upstream.headers)) for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

/** 主进程访问任意来源（本机下载任务、下载 yt-dlp）：经 net.request 走应用的网络代理并应答代理认证，跟随重定向；
 *  跨来源重定向时不再带 Cookie 与 Authorization。返回的 Response.url 是最后的地址。 */
export async function netFetch(session: Session, url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; category?: TrafficCategory } = {}): Promise<Response> {
  let method = init.method ?? "GET", headers = { ...init.headers }, body = init.body ?? null, current = url;
  for (let hop = 0; hop <= 20; hop++) {
    const url = new URL(current);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
      throw new Error("下载仅支持不含登录信息的 HTTP(S) 地址");
    const stream = body === null ? null : new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(body!)); controller.close(); } });
    const upstream = await send(session, { method, url: current, headers, body: stream, signal: init.signal, category: init.category ?? "fetch" });
    if (upstream.location !== undefined && hop < 20) {
      const next = new URL(upstream.location, current).toString();
      if (new URL(next).origin !== new URL(current).origin) headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(cookie|authorization)$/i.test(name)));
      if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && method === "POST")) {
        method = "GET"; body = null;
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^content-/i.test(name)));
      }
      current = next;
      continue;
    }
    if (upstream.location !== undefined) throw new Error("重定向次数过多");
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(upstream.headers)) for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
    const response = new Response(upstream.status === 204 || upstream.status === 304 ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
    Object.defineProperty(response, "url", { value: current });
    return response;
  }
  throw new Error("重定向次数过多");
}

function send(session: Session, options: { method: string; url: string; headers: Record<string, string>; origin?: string; body: ReadableStream<Uint8Array> | null; signal?: AbortSignal; proxyLogin?: ProxyLogin | null; category?: TrafficCategory }) {
  const category = options.category ?? "other";
  // 从发出到响应体读完或被取消算一个进行中的请求；出错、重定向时同样结束。
  const counted = traffic.begin(category);
  // 生成封面读取文件内容的请求逐个记录（cover-trace.ts），补封面失败时写进诊断日志。
  const trace = category === "cover" && options.method === "GET" && /\/content$/.test(new URL(options.url).pathname)
    ? coverTrace.begin(Object.entries(options.headers).find(([name]) => name.toLowerCase() === "range")?.[1] ?? null) : null;
  const finish = (how: "done" | "cancel" | "error" = "error") => { counted(); trace?.end(how); };
  return new Promise<Upstream>((resolve, reject) => {
    const headers = Object.fromEntries(Object.entries(options.headers).filter(([name]) => name.toLowerCase() !== "content-length"));
    const req = net.request({
      method: options.method, url: options.url, session, headers, origin: options.origin,
      redirect: "manual", credentials: "omit", useSessionCookies: false, bypassCustomProtocolHandlers: true,
    });
    let settled = false, proxyAuthenticated = false;
    const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    const fail = (fn: () => void) => { finish(); settle(fn); };
    options.signal?.addEventListener("abort", () => { req.abort(); finish("cancel"); settle(() => reject(new DOMException("已取消", "AbortError"))); }, { once: true });
    req.on("redirect", (status, _method, location, responseHeaders) => {
      finish("done");
      settle(() => resolve({ status, statusText: "", headers: responseHeaders as Record<string, string | string[]>, body: null, location }));
      req.abort();
    });
    req.on("response", response => {
      const range = response.headers["content-range"];
      trace?.response(response.statusCode, Array.isArray(range) ? range[0] : range ?? null);
      const body = abortable(Readable.toWeb(response as unknown as Readable) as unknown as ReadableStream<Uint8Array>, () => req.abort(), category, finish, trace?.bytes);
      settle(() => resolve({ status: response.statusCode, statusText: response.statusMessage, headers: response.headers as Record<string, string | string[]>, body, proxyAuthenticated }));
    });
    // 每个请求只用保存的账号试一次：账号不对时 Chromium 会反复询问，第二次直接放弃，按 407 失败处理。
    let asked = false;
    req.on("login", (info, callback) => {
      const login = options.proxyLogin === undefined ? proxyLogin : options.proxyLogin;
      const credentials = info.isProxy && !asked ? login?.(info) : null;
      asked = true;
      if (credentials) { proxyAuthenticated = true; callback(credentials.username, credentials.password); } else callback();
    });
    req.on("error", error => fail(() => reject(error)));
    if (!options.body) { req.end(); return; }
    // 请求体一律分块发送：net.request 不接受手动设置的 Content-Length，不分块时又会把整个请求体缓存在内存里再发送。
    req.chunkedEncoding = true;
    void pump(options.body, req, category).catch(error => { req.abort(); fail(() => reject(error)); });
  });
}

/** 页面取消读取（fetch 中止、媒体元素卸下来源）时，协议处理器只会取消返回的响应体，不会中止 request.signal；
 *  销毁 IncomingMessage 也不会断开上游连接。所以响应体取消时要显式中止 net.request，否则连接一直被占着，
 *  补封面截帧几个视频就能占满同源的 6 条 HTTP/1.1 连接。回归见 selftest「页面取消读取后释放服务器连接」。 */
function abortable(source: ReadableStream<Uint8Array>, abort: () => void, category: TrafficCategory, finish: (how: "done" | "cancel" | "error") => void,
  onBytes?: (count: number) => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch (error) { finish("error"); throw error; }
      if (chunk.done) { finish("done"); controller.close(); }
      else { traffic.record("download", chunk.value.byteLength, category); onBytes?.(chunk.value.byteLength); controller.enqueue(chunk.value); }
    },
    cancel(reason) {
      finish("cancel");
      abort();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** 把请求体写入 net.request：写缓冲满时等 drain，上传大文件时内存不随文件大小增长。 */
async function pump(body: ReadableStream<Uint8Array>, req: Electron.ClientRequest, category: TrafficCategory) {
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const writable = req as unknown as { write(chunk: Buffer): boolean; once(event: "drain", listener: () => void): void };
    traffic.record("upload", value.byteLength, category);
    if (!writable.write(Buffer.from(value))) await new Promise<void>(resolve => writable.once("drain", resolve));
  }
  req.end();
}

function rewriteUrl(value: string, from: string, to: string) {
  try {
    const parsed = new URL(value, from);
    if (parsed.origin !== new URL(from).origin) return value;
    return to + parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return value;
  }
}

function failure(status: number, code: string, message: string) {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
