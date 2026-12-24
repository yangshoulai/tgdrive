// 在应用内登录平台账号（docs/desktop-client-design.md §7.9「平台登录」）：目前只有 X。
// 登录窗口用独立的持久会话（persist:platform-x），与 Tessera 的会话隔离；本机解析时从这个会话现取 Cookie（含 HttpOnly 的 auth_token），
// 会话自己续期，用户不必导出或粘贴。YouTube 不提供：Google 经常拦截内嵌浏览器的登录。
import { BrowserWindow, session, type Session } from "electron";

/** 每个 Tessera 账号各用一个会话；第一个账号沿用旧版本的名称。 */
let partition = "persist:platform-x";
export function usePlatformSlot(slot: string) { partition = "persist:platform-x" + (slot && "-" + slot); }
const DOMAINS = ["x.com", "twitter.com"];
const LOGIN_URL = "https://x.com/i/flow/login";

const prepared = new Set<string>();
/** 登录用的会话。去掉 User-Agent 里的应用与 Electron 标识，避免被当成不受支持的浏览器。 */
export function platformSession(): Session {
  const ses = session.fromPartition(partition);
  if (!prepared.has(partition)) {
    prepared.add(partition);
    ses.setUserAgent(ses.getUserAgent().replace(/\s(?:Electron|tessera[\w-]*|Tessera)\/\S+/gi, ""));
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  }
  return ses;
}

const ofDomain = (domain: string | undefined) => {
  const host = (domain ?? "").replace(/^\./, "").toLowerCase();
  return DOMAINS.some(parent => host === parent || host.endsWith("." + parent));
};

/** 把会话里 X 的 Cookie 导出为 cookies.txt（Netscape 格式）；没有登录（缺少 auth_token）时返回 null。 */
export async function exportPlatformCookies(ses: Session = platformSession()): Promise<string | null> {
  const cookies = (await ses.cookies.get({})).filter(cookie => ofDomain(cookie.domain) && cookie.name && !/[\t\n\r]/.test(cookie.name + cookie.value));
  if (!cookies.some(cookie => cookie.name === "auth_token" && cookie.value)) return null;
  const lines = cookies.map(cookie => {
    const domain = cookie.domain!;
    return [(cookie.httpOnly ? "#HttpOnly_" : "") + domain, domain.startsWith(".") ? "TRUE" : "FALSE", cookie.path || "/",
      cookie.secure ? "TRUE" : "FALSE", String(Math.floor(cookie.expirationDate ?? 0)), cookie.name, cookie.value].join("\t");
  });
  return ["# Netscape HTTP Cookie File", ...lines].join("\n") + "\n";
}

export async function clearPlatformSession() {
  await platformSession().clearStorageData();
}

/** 打开登录窗口：检测到登录（出现 auth_token）后自动关闭；返回是否已登录。 */
export function openPlatformLogin(parent: BrowserWindow | null): Promise<boolean> {
  const ses = platformSession();
  return new Promise(resolve => {
    const window = new BrowserWindow({
      width: 520, height: 760, title: "登录 X", parent: parent ?? undefined, modal: false, autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    // 第三方登录（Google、Apple）的弹出窗口在同一个窗口里打开，仍使用这个会话。
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//.test(url)) void window.loadURL(url);
      return { action: "deny" };
    });
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      resolve(value);
      if (!window.isDestroyed()) window.close();
    };
    const timer = setInterval(() => {
      void exportPlatformCookies(ses).then(cookies => {
        // 登录后 X 会跳转到首页；稍等让 ct0 等 Cookie 写好再关窗。
        if (cookies && /\tct0\t/.test(cookies)) setTimeout(() => finish(true), 800);
      }).catch(() => undefined);
    }, 1500);
    window.on("closed", () => {
      if (done) return;
      void exportPlatformCookies(ses).then(cookies => finish(Boolean(cookies)), () => finish(false));
    });
    void window.loadURL(LOGIN_URL);
  });
}
