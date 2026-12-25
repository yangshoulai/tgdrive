/** 出站网络：应用代理、代理登录、磁力下载的线路与连接探测。 */
import { app, safeStorage, session, type Session } from "electron";
import { applyProxy, type AppConfig } from "../config.js";
import { platformSession } from "../platform-login.js";
import { plainFetch } from "../gateway.js";
import { proxyLabel, torrentRoute, type TorrentRoute } from "../fetcher/torrent-network.js";
import { Transfers, type MagnetRouteStatus } from "../transfers.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type NetworkContext = {
  readonly config: AppConfig;
  readonly ses: Session;
  readonly foreground: Session;
  readonly covers: Session[];
  readonly coverReads: Session;
  readonly transfers: Transfers | null;
};

export function createNetwork(ctx: NetworkContext) {
  // 页面自身发起的请求遇到代理认证（网关之外的少数情况）：同一地址只用保存的账号试一次。
  const proxyTried = new Map<string, ReturnType<typeof setTimeout>>();
  let activeProxy: AppConfig["proxy"] | null = null, updaterLogin = false;
  const activeProxyCredentials = () => activeProxy ? proxyCredentials(activeProxy) : null;
  async function applyProductionProxy(proxy: AppConfig["proxy"]) {
    // Electron 的代理、认证缓存和连接全部更新后，再提供与当前代理匹配的凭据。
    activeProxy = null;
    ctx.transfers?.fetches.pauseMagnets();
    for (const timer of proxyTried.values()) clearTimeout(timer);
    proxyTried.clear();
    await Promise.all([ctx.ses, ctx.foreground, ...ctx.covers, ctx.coverReads].map(pool => applyProxy(pool, proxy)));
    // 自动更新的下载用 electron-updater 自己的会话，同样走这个代理（§6「网络代理」）。
    await applyProxy(session.fromPartition("electron-updater", { cache: false }), proxy);
    // 平台账号的登录窗口同样走这个代理。
    await applyProxy(platformSession(), proxy);
    activeProxy = proxy;
    ctx.transfers?.fetches.resumeMagnets();
  }
  // 磁力下载的网络线路（docs/desktop-client-design.md §7.9「磁力网络代理」）：默认只经应用的网络代理，
  // 没有可用代理时不连接；用户在设置里明确允许后才直接连接节点并使用 DHT。
  const MAGNET_PROBE = "https://tracker.invalid/announce";
  async function magnetRoute(): Promise<TorrentRoute> {
    const proxy = activeProxy;
    if (!proxy) throw new Error("网络设置正在切换，请稍后重试");
    if (ctx.config.general.magnetNetwork === "direct") return { direct: true };
    if (proxy.mode === "direct")
      throw new Error("应用设置为直接连接，磁力下载没有可用的代理。请在「设置 → 网络代理」启用代理，或允许磁力直接连接");
    if (proxy.mode === "system" && /^DIRECT\b/i.test((await ctx.ses.resolveProxy(MAGNET_PROBE)).trim()))
      throw new Error("系统没有设置代理，磁力下载没有可用的代理。请在「设置 → 网络代理」填写代理，或允许磁力直接连接");
    return torrentRoute(proxy.mode, proxy.mode === "fixed" ? proxy.rules : "", url => ctx.ses.resolveProxy(url), activeProxyCredentials());
  }
  async function magnetStatus(): Promise<MagnetRouteStatus> {
    try {
      const route = await magnetRoute();
      if (route.direct) return { mode: "direct" };
      return { mode: "proxy", label: proxyLabel(await route.resolve(MAGNET_PROBE)) };
    } catch (error) {
      return { mode: "blocked", message: error instanceof Error ? error.message : "磁力下载暂时无法连接" };
    }
  }
  app.on("login", (event, contents, details, info, callback) => {
    if ((contents?.session !== ctx.ses && contents?.session !== platformSession()) || !info.isProxy || proxyTried.has(details.url)) return;
    const credentials = activeProxyCredentials();
    if (!credentials) return;
    proxyTried.set(details.url, setTimeout(() => proxyTried.delete(details.url), 60_000));
    event.preventDefault();
    callback(credentials.username, credentials.password);
  });

  /** 保存新输入的代理密码。同一代理地址与账号留空时沿用旧密码。 */
  function withProxySecret(proxy: AppConfig["proxy"], password: unknown): AppConfig["proxy"] {
    if (proxy.mode !== "fixed" || !proxy.username) return proxy;
    if (typeof password === "string" && password) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("这台电脑不能安全保存代理密码");
      return { ...proxy, secret: safeStorage.encryptString(password).toString("base64") };
    }
    const old = ctx.config.proxy;
    return old.mode === "fixed" && old.rules === proxy.rules && old.username === proxy.username && old.secret ? { ...proxy, secret: old.secret } : proxy;
  }

  /** 代理要求认证时提供手动代理里保存的账号（只在「手动设置」且填了账号时）。 */
  function proxyCredentials(proxy: AppConfig["proxy"]): { username: string; password: string } | null {
    if (proxy.mode !== "fixed" || !proxy.username) return null;
    try { return { username: proxy.username, password: proxy.secret ? safeStorage.decryptString(Buffer.from(proxy.secret, "base64")) : "" }; }
    catch { return null; }
  }

  /** 用公开的注册配置核对服务器与网络设置。 */
  async function probe(server: string, proxy: AppConfig["proxy"]) {
    // 探测使用不会落盘的独立分区，失败不影响正式连接及正在运行的任务。
    const probeSession = session.fromPartition("connection-probe", { cache: false });
    let response: Response;
    try {
      await applyProxy(probeSession, proxy);
      response = await plainFetch(probeSession, server + "/api/auth/v1/registration", { signal: AbortSignal.timeout(10000), proxyLogin: () => proxyCredentials(proxy) });
    } catch (error) {
      const cause = String(error);
      if (/AbortError|TIMED_OUT/i.test(cause)) throw new Error("连接超时，请检查网络或代理后重试。");
      if (/ERR_CERT|SSL|TLS/i.test(cause)) throw new Error("无法验证服务器证书，请检查地址或联系管理员。");
      if (/ERR_PROXY|ERR_TUNNEL/i.test(cause)) throw new Error("无法连接代理，请检查「高级网络」中的代理设置。");
      throw new Error("无法连接服务器，请检查地址与网络后重试。");
    }
    const type = response.headers.get("content-type") ?? "";
    if (response.status === 407) { await response.body?.cancel(); throw new Error("代理认证失败，请检查代理账号和密码。"); }
    if (!response.ok || !type.includes("json")) {
      await response.body?.cancel();
      throw new Error(`这个地址看起来不是 Tessera 服务器（HTTP ${response.status}）`);
    }
    let registration: unknown;
    try { registration = await response.json(); } catch { /* 错误代理页有时会标成 JSON。 */ }
    if (typeof registration !== "object" || !registration || !("enabled" in registration) || typeof registration.enabled !== "boolean") {
      throw new Error("服务器没有返回 Tessera 连接信息，请检查地址或反向代理设置。");
    }
  }

  return {
    get activeProxy() { return activeProxy; },
    get updaterLogin() { return updaterLogin; },
    set updaterLogin(value) { updaterLogin = value; },
    activeProxyCredentials,
    applyProductionProxy,
    magnetRoute,
    magnetStatus,
    withProxySecret,
    probe,
  };
}
