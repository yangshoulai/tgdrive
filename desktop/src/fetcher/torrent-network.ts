import net from "node:net";
import { Duplex } from "node:stream";
import { createRequire } from "node:module";
import type { Client, ProxyAgent } from "undici";

// 只有磁力下载用到，加载要几十毫秒：第一次使用时才加载，不拖慢应用启动。
const load = createRequire(import.meta.url);
const undici = () => load("undici") as typeof import("undici");

export type TorrentRoute = { direct: true } | { direct: false; resolve: (target: string) => Promise<string> };
type Endpoint = { host: string; port: number };
const hostPort = ({ host, port }: Endpoint) => (net.isIPv6(host) ? "[" + host + "]" : host) + ":" + port;
const unavailable = () => new Error("磁力代理不可用，已阻止直连。请检查网络代理设置");

/** 代理本身的问题（不是某个节点连不上）：用于在解析或下载失败时给出准确原因。 */
export class ProxyProblem extends Error {}
export const SOCKS4_UNSUPPORTED = "磁力下载不支持 SOCKS4 代理，请在「设置 → 网络代理」改用 SOCKS5 或 HTTP 代理";
const AUTH_REQUIRED = "代理服务器要求账号密码。跟随系统代理时无法提供账号，请在「设置 → 网络代理」中手动填写";
const LOCAL_FAILURES = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

// 不应用代理例外或备用 DIRECT，不接受任意磁力参数作为代理地址。
export function torrentRoute(mode: "direct" | "fixed" | "system", rules: string,
  resolve: (url: string) => Promise<string>, credentials: { username: string; password: string } | null): TorrentRoute {
  if (mode === "direct") return { direct: true };
  return { direct: false, resolve: async target => {
    const simple = mode === "fixed" && /^(?:(https?|socks[45]?):\/\/)?(\[[\da-f:]+\]|[\w.-]+):(\d{1,5})\/?$/i.exec(rules.trim());
    const rule = simple ? "" : (await resolve(target)).split(";")[0].trim();
    // Chromium 的 socks://、PAC 的 SOCKS 指 SOCKS4，没有账号且不能由代理解析主机名。
    if (simple ? /^socks4?$/i.test(simple[1] ?? "") : /^SOCKS4?\s/i.test(rule)) throw new ProxyProblem(SOCKS4_UNSUPPORTED);
    const match = simple ? null : /^(PROXY|HTTPS|SOCKS5)\s+(\S+)$/i.exec(rule);
    if (!simple && !match) throw unavailable();
    const kind = (simple ? simple[1] || "http" : match![1]).toLowerCase();
    const scheme = kind === "socks5" ? "socks5" : kind === "https" ? "https" : "http";
    const address = simple ? simple[2] + ":" + simple[3] : match![2];
    if (!/^(?:\[[\da-f:]+\]|[\w.-]+):\d{1,5}$/i.test(address)) throw unavailable();
    const proxy = new URL(scheme + "://" + address);
    if (proxy.port === "0") throw unavailable();
    if (mode === "fixed" && credentials) {
      proxy.username = encodeURIComponent(credentials.username);
      proxy.password = encodeURIComponent(credentials.password);
    }
    return proxy.href;
  } };
}

/** 代理地址的展示形式（不含账号密码）。 */
export function proxyLabel(href: string) {
  try { const url = new URL(href); return `${url.protocol === "socks5:" ? "SOCKS5" : url.protocol === "https:" ? "HTTPS" : "HTTP"} ${url.host}`; }
  catch { return ""; }
}

type Take = (bytes: number) => Promise<void>;

// WebTorrent 在 connect 事件后才开始握手。代理握手完成之前不向上层交付套接字。
// 收到的数据先取得限速额度再交给上层，期间暂停底层套接字，限速作用于实际的网络读取。
function peerStream(open: (signal: AbortSignal) => Promise<Duplex>, take: Take | undefined, failed: (error: unknown) => void) {
  const controller = new AbortController();
  let tunnel: Duplex | undefined, throttled = false, wanted = true;
  const stream = new Duplex({
    read() { wanted = true; if (!throttled) tunnel?.resume(); },
    write(chunk, encoding, callback) {
      if (!tunnel) { callback(unavailable()); return; }
      tunnel.write(chunk, encoding, callback);
    },
    final(callback) { tunnel?.end(); callback(); },
    destroy(error, callback) { controller.abort(); tunnel?.destroy(); callback(error); },
  });
  const deliver = (socket: Duplex, chunk: Buffer) => {
    if (stream.destroyed) return;
    wanted = stream.push(chunk);
    if (!wanted) socket.pause();
  };
  void open(controller.signal).then(socket => {
    if (stream.destroyed) { socket.destroy(); return; }
    tunnel = socket;
    socket.once("error", () => stream.destroy(unavailable()));
    socket.once("close", () => stream.destroy());
    socket.once("end", () => stream.push(null));
    socket.on("data", (chunk: Buffer) => {
      if (!take) { deliver(socket, chunk); return; }
      throttled = true;
      socket.pause();
      void take(chunk.length).then(() => {
        throttled = false;
        deliver(socket, chunk);
        if (wanted && !stream.destroyed) socket.resume();
      });
    });
    stream.emit("connect");
  }).catch(error => { failed(error); stream.destroy(unavailable()); });
  return stream;
}

export class TorrentNetwork {
  private readonly stop = new AbortController();
  private readonly trackers = new Map<string, ProxyAgent>();
  private readonly proxies = new Map<string, Client>();
  private readonly peers = new Set<Duplex>();
  /** 最近一次代理本身的问题（无法连接代理、需要认证、SOCKS4）。 */
  problem: string | null = null;
  /** 当前使用的代理（不含账号密码），用于界面显示。 */
  via = "";
  constructor(readonly route: TorrentRoute, private readonly trackerResult?: (url: string, ok: boolean) => void,
    private readonly take?: Take) {}

  private async proxy(target: string) {
    if (this.route.direct || this.stop.signal.aborted) throw unavailable();
    let href: string;
    try { href = await this.route.resolve(target); }
    catch (error) { if (error instanceof ProxyProblem) this.problem = error.message; throw error; }
    const proxy = new URL(href);
    if (this.stop.signal.aborted || !["http:", "https:", "socks5:"].includes(proxy.protocol)) throw unavailable();
    this.via ||= proxyLabel(href);
    return proxy;
  }

  /** 把代理层面的错误记下来；目标节点本身连不上不算代理问题。 */
  private note(error: unknown, proxy?: URL) {
    // undici 把底层原因包在多层 cause 里。
    let text = "", code = "";
    for (let item = error as { message?: unknown; code?: unknown; cause?: unknown } | undefined, depth = 0; item && depth < 6; item = item.cause as typeof item, depth++) {
      text += " " + String(item.message ?? "");
      if (typeof item.code === "string" && LOCAL_FAILURES.has(item.code)) code = item.code;
    }
    if (/\b407\b|authentication/i.test(text)) this.problem = AUTH_REQUIRED;
    else if (code) this.problem = `无法连接代理服务器${proxy ? " " + proxy.host : ""}，请确认代理已启动`;
  }

  tracker = async (url: string, signal: AbortSignal, headers: Record<string, string>) => {
    const target = new URL(url);
    if (this.stop.signal.aborted || !["http:", "https:"].includes(target.protocol)) throw unavailable();
    let proxy: URL | undefined;
    try {
      let dispatcher: ProxyAgent | undefined;
      if (!this.route.direct) {
        proxy = await this.proxy(target.origin + target.pathname);
        dispatcher = this.trackers.get(proxy.href);
        if (!dispatcher) {
          // SOCKS5 的认证字段需要原文，不能让 URI 百分号编码成为密码的一部分。
          const options = { uri: proxy.href, username: decodeURIComponent(proxy.username), password: decodeURIComponent(proxy.password) };
          dispatcher = new (undici().ProxyAgent)(options);
          this.trackers.set(proxy.href, dispatcher);
        }
      }
      const response = await undici().fetch(url, { headers, dispatcher, signal: AbortSignal.any([signal, this.stop.signal]), redirect: "error" });
      // Tracker 客户端会一次性解码响应。把大小限制和中途断开都放在其 fetch 异常处理范围内。
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("Tracker " + response.status); }
      let size = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw unavailable();
        chunks.push(chunk);
      }
      this.trackerResult?.(url, true);
      return new Response(Buffer.concat(chunks, size), { status: response.status });
    } catch (error) {
      if (!this.stop.signal.aborted) {
        if (!this.route.direct) this.note(error, proxy);
        this.trackerResult?.(url, false);
      }
      throw unavailable();
    }
  };

  connectPeer = (target: Endpoint) => {
    const failed = (error: unknown) => { if (!this.route.direct && !this.stop.signal.aborted) this.note(error); };
    const peer = peerStream(async signal => {
      if (this.stop.signal.aborted || !net.isIP(target.host) || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw unavailable();
      if (this.route.direct) return await dial(target.port, target.host, signal);
      const address = hostPort(target);
      const proxy = await this.proxy("https://" + address + "/");
      signal.throwIfAborted();
      const username = decodeURIComponent(proxy.username), password = decodeURIComponent(proxy.password);
      if (proxy.protocol === "socks5:") {
        const host = proxy.hostname.replace(/^\[|\]$/g, ""), port = Number(proxy.port || 1080);
        let socket: net.Socket;
        try { socket = await dial(port, host, signal); }
        catch (error) { this.note(error, proxy); throw error; }
        try {
          const result = await (load("socks") as typeof import("socks")).SocksClient.createConnection({ existing_socket: socket, command: "connect", timeout: 10000,
            proxy: { host, port, type: 5, userId: username, password }, destination: target });
          return result.socket;
        } catch (error) {
          socket.destroy();
          if (/auth/i.test(String((error as Error)?.message))) this.problem = AUTH_REQUIRED;
          throw error;
        }
      }
      let client = this.proxies.get(proxy.href);
      if (!client) {
        client = new (undici().Client)(proxy.origin, { connectTimeout: 10000 });
        this.proxies.set(proxy.href, client);
      }
      const auth = username || password ? "Basic " + Buffer.from(username + ":" + password).toString("base64") : "";
      let tunnel: { socket: Duplex; statusCode: number };
      try {
        tunnel = await client.connect({ path: address, signal, headers: {
          host: address, ...(auth ? { "proxy-authorization": auth } : {}),
        } });
      } catch (error) { this.note(error, proxy); throw error; }
      if (tunnel.statusCode === 407) this.problem = AUTH_REQUIRED;
      if (tunnel.statusCode !== 200 || this.stop.signal.aborted) { tunnel.socket.destroy(); throw unavailable(); }
      return tunnel.socket;
    }, this.take, failed);
    this.peers.add(peer);
    peer.once("close", () => this.peers.delete(peer));
    return peer;
  };

  close() {
    if (this.stop.signal.aborted) return;
    this.stop.abort();
    // CONNECT 成功后套接字已脱离 HTTP 连接池，需要单独关闭。
    for (const peer of this.peers) peer.destroy();
    for (const client of this.proxies.values()) void client.destroy();
    for (const agent of this.trackers.values()) void agent.destroy();
  }
}

/** 建立 TCP 连接，取消时立即断开。 */
function dial(port: number, host: string, signal: AbortSignal) {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = new net.Socket();
    const abort = () => { socket.destroy(); reject(unavailable()); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => signal.removeEventListener("abort", abort));
    socket.setTimeout(10000, () => socket.destroy(Object.assign(new Error("连接超时"), { code: "ETIMEDOUT" })));
    socket.once("error", reject).once("close", () => reject(unavailable()));
    socket.connect(port, host, () => {
      // 保留 reject 作为错误监听：交给上层之前的错误不会成为未处理事件，结束后再调用也无效果。
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}
