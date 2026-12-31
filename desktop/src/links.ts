// tessera:// 链接（docs/desktop-client-design.md §4.9 [2]）：解析、校验与生成。不依赖 Electron，测试见 desktop/test/assistant.test.mjs。
//
//   tessera://open?server=<服务器地址>&path=<路径>      打开文件或文件夹（以 / 结尾为文件夹，空路径为「全部文件」）
//   tessera://share/<令牌>?server=<服务器地址>          在应用内查看分享，可保存到自己的文件
//   tessera://download?server=<服务器地址>&input=<链接或 curl 命令>[&path=<保存位置>|&private=1]
//                                                       打开「新建下载任务」并填好内容（资源抓取脚本交来 M3U8／YouTube），由用户确认后在本机下载
//   tessera://download-handoff?id=<编号>&challenge=<挑战>  唤起应用并登记一次本机参数交接。完整请求独立发送。
//
// 链接来自外部（网页、聊天软件），一律当作不可信输入：只接受 http(s) 服务器、普通空间的相对路径与合法的分享令牌。
export const SCHEME = "tessera";
export type DownloadLink = { kind: "download"; server: string; input: string; path: string; private: boolean; handoff?: true; cookies?: string };
export type DesktopLink = { kind: "open"; server: string; path: string } | { kind: "share"; server: string; token: string } | DownloadLink;
export type HandoffLink = { kind: "download-handoff"; id: string; challenge: string };
export type TesseraLink = DesktopLink | HandoffLink;

export const HANDOFF_ID = /^[0-9a-f]{64}$/;
export const HANDOFF_SECRET = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

// 下载链接里带 curl 命令（含请求头），放宽到 32 KB；Windows 的命令行上限约 32767 个字符。
const MAX_LINK = 32000;
const MAX_INPUT = 24000;
const MAX_PATH = 4096;
const TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
// 控制字符：路径里不允许。
const CONTROL = /[\u0000-\u001f\u007f]/;

/** 服务器地址规范化为来源（协议＋主机＋端口）；不是 http(s) 时返回 null。 */
export function normalizeServer(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function sameServer(a: string | null | undefined, b: string | null | undefined) {
  const left = normalizeServer(a), right = normalizeServer(b);
  return left !== null && left === right;
}

function validPath(path: string) {
  if (path.length > MAX_PATH || CONTROL.test(path) || path.startsWith("/") || path.includes("//")) return false;
  // 系统区与私密空间不从链接打开。
  if (path === ".tgdrive" || path.startsWith(".tgdrive/")) return false;
  return !path.split("/").some(part => part === "." || part === "..");
}

export function downloadLink(serverValue: unknown, inputValue: unknown, pathValue: unknown, privateValue: boolean, maxInput = MAX_INPUT): DownloadLink | null {
  const server = typeof serverValue === "string" ? normalizeServer(serverValue) : null;
  const input = typeof inputValue === "string" ? inputValue.trim() : "";
  // 只允许换行与制表符这两种控制字符（curl 命令的续行）。
  if (!server || !input || input.length > maxInput || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(input.replace(/\r\n/g, "\n"))) return null;
  const path = privateValue ? "" : pathValue;
  if (typeof path !== "string" || path && (!validPath(path) || !path.endsWith("/"))) return null;
  return { kind: "download", server, input, path, private: privateValue };
}

export function parseLink(raw: string): TesseraLink | null {
  if (typeof raw !== "string" || raw.length > MAX_LINK) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== `${SCHEME}:`) return null;
  // tessera://open?... 的 host 是 open；有的系统会把它写成 tessera:open 或 tessera:///open，一并接受。
  const parts = [url.hostname, ...url.pathname.split("/")].filter(Boolean);
  if (parts[0] === "download-handoff" && parts.length === 1) {
    const id = url.searchParams.get("id") ?? "", challenge = url.searchParams.get("challenge") ?? "";
    if (url.hash || url.username || url.password || url.port || url.searchParams.size !== 2
      || !HANDOFF_ID.test(id) || !HANDOFF_SECRET.test(challenge)) return null;
    return { kind: "download-handoff", id, challenge };
  }
  const server = normalizeServer(url.searchParams.get("server"));
  if (!server) return null;
  if (parts[0] === "open" && parts.length === 1) {
    const path = url.searchParams.get("path") ?? "";
    return validPath(path) ? { kind: "open", server, path } : null;
  }
  if (parts[0] === "download" && parts.length === 1) {
    return downloadLink(server, url.searchParams.get("input"), url.searchParams.get("path") ?? "", url.searchParams.get("private") === "1");
  }
  if (parts[0] === "share" && parts.length === 2) {
    const token = decodeURIComponent(parts[1]);
    return TOKEN.test(token) ? { kind: "share", server, token } : null;
  }
  return null;
}

export function buildOpenLink(server: string, path: string) {
  const origin = normalizeServer(server);
  if (!origin || !validPath(path)) throw new Error("不能为这个位置生成链接");
  return `${SCHEME}://open?${new URLSearchParams({ server: origin, path })}`;
}

export function buildShareLink(server: string, token: string) {
  const origin = normalizeServer(server);
  if (!origin || !TOKEN.test(token)) throw new Error("不能为这个分享生成链接");
  return `${SCHEME}://share/${token}?${new URLSearchParams({ server: origin })}`;
}

/** Windows 与 Linux 把链接作为命令行参数传给应用（首次启动或 second-instance）：找出第一个。 */
export function findLink(argv: readonly string[]): string | null {
  return argv.find(arg => typeof arg === "string" && arg.toLowerCase().startsWith(`${SCHEME}:`)) ?? null;
}
