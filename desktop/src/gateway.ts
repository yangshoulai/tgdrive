// 本机网关：页面固定在 https://tessera.localhost，这里把它的请求转发到当前服务器（docs/desktop-client-design.md §7.2）。
// 只接管这一个主机名，其他 https 请求原样放行。请求体和响应体都按流转发，Range 原样透传。
//
// M0 验证得出的两条约束（desktop/M0.md）：
// 1. Chromium 不保存协议处理器响应里的 Set-Cookie，所以 Cookie 由网关的 CookieJar 保存并在转发时附上。
// 2. session.fetch 的 redirect: "manual" 会直接报错，所以用 net.request 接住重定向，再把 3xx 交给页面跟随。
import { net, type Session } from "electron";
import { Readable } from "node:stream";
import type { CookieJar } from "./cookies.js";

export const APP_HOST = "tessera.localhost";
export const APP_ORIGIN = `https://${APP_HOST}`;

// 不转发给服务器的请求头：由网络层重新生成、由网关另行处理，或会暴露应用自己的地址。
const DROP_REQUEST = new Set(["host", "connection", "content-length", "keep-alive", "transfer-encoding", "upgrade", "cookie", "origin", "referer"]);
// 不回给页面的响应头：编码由网络层处理（服务器返回的 .br／.gz 在这里已解压），Cookie 由网关保存。
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "connection", "keep-alive", "transfer-encoding", "alt-svc", "strict-transport-security", "set-cookie"]);

const SERVICE_WORKER_PATH = "/sw.js";

/** 清除存储分区里残留的 Service Worker 及其缓存（早期版本在应用里加载过网页端时注册过）。每次启动执行，代价很小。 */
export async function dropServiceWorkers(session: Session) {
  await session.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
}

export type GatewayOptions = {
  /** 当前服务器地址（如 https://tessera.example.com），未配置时返回 null。每个请求都会读取，修改地址立即生效。 */
  server: () => string | null;
  cookies: CookieJar;
  /** 本机副本命中时直接返回响应（M2 实现），返回 null 表示回源。 */
  local?: (request: Request, url: URL) => Promise<Response | null>;
};

export function installGateway(session: Session, options: GatewayOptions) {
  session.protocol.handle("https", async request => {
    const url = new URL(request.url);
    if (url.hostname !== APP_HOST) return session.fetch(request, { bypassCustomProtocolHandlers: true });
    // 桌面端不使用 Service Worker（缓存、下载、预览由主进程的本机文件引擎负责）：网页端的 /sw.js 一律不提供，
    // 复用的网页组件即使尝试注册也会失败，Service Worker 不会挡在网关前面接管请求。
    if (url.pathname === SERVICE_WORKER_PATH) return failure(404, "not_found", "桌面端不使用 Service Worker");
    const server = options.server();
    if (!server) return failure(503, "not_configured", "还没有设置服务器地址");
    const hit = options.local ? await options.local(request, url) : null;
    if (hit) return hit;
    try {
      return await forward(session, options.cookies, request, url, new URL(server));
    } catch (error) {
      if (request.signal?.aborted) throw error;
      return failure(502, "offline", `无法连接服务器：${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

type Upstream = { status: number; statusText: string; headers: Record<string, string | string[]>; body: ReadableStream<Uint8Array> | null; location?: string };

async function forward(session: Session, cookies: CookieJar, request: Request, url: URL, server: URL) {
  const target = new URL(url.pathname + url.search, server);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => { if (!DROP_REQUEST.has(name.toLowerCase())) headers[name] = value; });
  const cookie = cookies.header(url.pathname);
  if (cookie) headers.cookie = cookie;
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const upstream = await send(session, {
    method: request.method,
    url: target.href,
    headers,
    // 协议处理器拿不到页面的 Origin 头；写操作统一带上服务器自己的来源，与浏览器直接访问时一致。
    origin: request.method === "GET" || request.method === "HEAD" ? undefined : server.origin,
    body: hasBody ? request.body : null,
    signal: request.signal,
  });
  const setCookies = upstream.headers["set-cookie"];
  if (setCookies) cookies.store(Array.isArray(setCookies) ? setCookies : [setCookies], url.pathname);

  const out = new Headers();
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (DROP_RESPONSE.has(name.toLowerCase())) continue;
    for (const item of Array.isArray(value) ? value : [value]) out.append(name, item);
  }
  if (upstream.location) out.set("location", rewriteUrl(upstream.location, server.origin, APP_ORIGIN));
  const noBody = upstream.body === null || upstream.status === 204 || upstream.status === 304 || request.method === "HEAD";
  return new Response(noBody ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

function send(session: Session, options: { method: string; url: string; headers: Record<string, string>; origin?: string; body: ReadableStream<Uint8Array> | null; signal?: AbortSignal }) {
  return new Promise<Upstream>((resolve, reject) => {
    const req = net.request({
      method: options.method, url: options.url, session, headers: options.headers, origin: options.origin,
      redirect: "manual", credentials: "omit", useSessionCookies: false, bypassCustomProtocolHandlers: true,
    });
    let settled = false;
    const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    options.signal?.addEventListener("abort", () => { req.abort(); settle(() => reject(new DOMException("已取消", "AbortError"))); }, { once: true });
    req.on("redirect", (status, _method, location, responseHeaders) => {
      settle(() => resolve({ status, statusText: "", headers: responseHeaders as Record<string, string | string[]>, body: null, location }));
      req.abort();
    });
    req.on("response", response => {
      const body = Readable.toWeb(response as unknown as Readable) as unknown as ReadableStream<Uint8Array>;
      settle(() => resolve({ status: response.statusCode, statusText: response.statusMessage, headers: response.headers as Record<string, string | string[]>, body }));
    });
    req.on("error", error => settle(() => reject(error)));
    if (!options.body) { req.end(); return; }
    req.chunkedEncoding = true;
    void pump(options.body, req).catch(error => { req.abort(); settle(() => reject(error)); });
  });
}

async function pump(body: ReadableStream<Uint8Array>, req: Electron.ClientRequest) {
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    req.write(Buffer.from(value));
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
