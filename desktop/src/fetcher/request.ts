// 下载任务的输入解析（docs/desktop-client-design.md §7.9）：链接和 curl／wget 命令只当作数据解析，不调用 shell。
// 规则与服务端 src/tgdrive/offline/request.py 一致，两边改动时同步。
export type FetchRequest = {
  url: string;
  method: "GET" | "POST";
  headers: [string, string][];
  body: string | null;
  name: string | null;
  warnings: string[];
  /** M3U8 改用轨道的地址后，认证请求头仍只发送给用户提供的来源。 */
  credentialOrigin?: string;
  /** 直链探测得到的强校验值，仅用于后续分块请求。 */
  rangeValidator?: { header: "etag" | "last-modified"; value: string };
};

export function requestAt(request: FetchRequest, url: string): FetchRequest {
  return { ...request, url, credentialOrigin: request.credentialOrigin ?? new URL(request.url).origin };
}

export function checkedUrl(value: string): string {
  if (typeof value !== "string" || value.length > 16384 || [...value].some(c => c.charCodeAt(0) < 33 || /\s/.test(c))) throw new Error("下载地址格式不正确");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("下载地址或端口不正确"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) throw new Error("只支持 HTTP 和 HTTPS 文件链接");
  if (url.username || url.password) throw new Error("链接中不能包含用户名或密码，请使用请求头传递认证信息");
  if (value.includes("\\") || url.hostname.includes("%")) throw new Error("下载地址的主机名不正确");
  url.hash = "";
  return url.toString();
}

/** 外部提供的名称只作为文件名，不能带入目标目录或系统保留路径。 */
export function filename(value: string | null | undefined, fallback = "下载文件"): string {
  let name = (value ?? "").normalize("NFC").replace(/\\/g, "/").split("/").pop() ?? "";
  name = [...name].filter(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join("").trim().replace(/^\.+|\.+$/g, "");
  if (!name || name === ".tgdrive") name = fallback;
  while (Buffer.byteLength(name) > 220) name = [...name].slice(0, -1).join("");
  return name;
}

export function urlFilename(url: string): string {
  const last = new URL(url).pathname.split("/").pop() ?? "";
  let decoded = last;
  try { decoded = decodeURIComponent(last); } catch { /* 保留原样 */ }
  return filename(decoded);
}

/** 只识别 POSIX 引号、续行与 Bash ANSI-C 字符串，拒绝 shell 操作。 */
export function shellWords(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [], current: string[] = [];
  let quote = "", active = false, index = 0;
  while (index < text.length) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") quote = ""; else current.push(char);
    } else if (quote === "ansi") {
      if (char === "'") quote = "";
      else if (char === "\\") {
        index++;
        if (index >= text.length) throw new Error("命令中的转义不完整");
        const escaped = text[index];
        const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };
        if (escaped in escapes) current.push(escapes[escaped]);
        else if (escaped === "x" || escaped === "u" || escaped === "U") {
          const count = { x: 2, u: 4, U: 8 }[escaped];
          const digits = text.slice(index + 1, index + 1 + count);
          if (digits.length !== count || !/^[0-9a-fA-F]+$/.test(digits)) throw new Error("不支持这个命令转义，请复制 bash 格式的 curl 命令");
          const code = parseInt(digits, 16);
          if (code > 0x10ffff) throw new Error("命令中的字符转义不正确");
          current.push(String.fromCodePoint(code));
          index += count;
        } else throw new Error("不支持这个命令转义，请复制 bash 格式的 curl 命令");
      } else current.push(char);
    } else if (quote === '"') {
      if (char === '"') quote = "";
      else if (char === "$" || char === "`") throw new Error("不支持变量或命令替换，请粘贴完整的请求参数");
      else if (char === "\\" && index + 1 < text.length) {
        const following = text[index + 1];
        if (following === '"' || following === "\\" || following === "$" || following === "`" || following === "\n") {
          index++;
          if (following !== "\n") current.push(following);
        } else current.push(char);
      } else current.push(char);
    } else if (char === "$" && text.slice(index, index + 2) === "$'") {
      quote = "ansi"; active = true; index++;
    } else if (char === "'" || char === '"') {
      quote = char; active = true;
    } else if (char === "\\") {
      index++;
      if (index >= text.length) throw new Error("命令中的转义不完整");
      if (text[index] !== "\n") { current.push(text[index]); active = true; }
    } else if ("$`;|&<>()".includes(char)) {
      throw new Error("不支持 shell 操作符、变量、管道或命令替换");
    } else if (/\s/.test(char)) {
      if (active) { words.push(current.join("")); current = []; active = false; }
      if (char === "\n" && words.length) { commands.push(words); words = []; }
    } else { current.push(char); active = true; }
    index++;
  }
  if (quote) throw new Error("命令中的引号没有闭合");
  if (active) words.push(current.join(""));
  if (words.length) commands.push(words);
  return commands;
}

const REMOVED = new Set(["range", "if-range", "if-none-match", "if-modified-since"]);
const FORBIDDEN = new Set(["host", "connection", "content-length", "transfer-encoding", "expect", "upgrade", "te", "trailer", "proxy-authorization", "proxy-connection"]);
const CURL_VALUES: Record<string, string> = {
  "-H": "header", "--header": "header", "-b": "cookie", "--cookie": "cookie", "-A": "agent", "--user-agent": "agent", "-e": "referer", "--referer": "referer",
  "-X": "method", "--request": "method", "-d": "data", "--data": "data", "--data-raw": "raw", "--data-binary": "data", "--url": "url", "-o": "name", "--output": "name",
};
const WGET_VALUES: Record<string, string> = {
  "--header": "header", "--user-agent": "agent", "-U": "agent", "--referer": "referer", "--method": "method", "--post-data": "raw", "-O": "name", "--output-document": "name",
};
const CURL_HARMLESS = new Set(["-s", "--silent", "-S", "--show-error", "-f", "--fail", "--fail-with-body", "-g", "--globoff", "--no-progress-meter", "--http1.1", "-O", "--remote-name", "-L", "--location", "--compressed"]);
const WGET_HARMLESS = new Set(["-q", "--quiet", "--no-verbose", "-nv", "--content-disposition"]);

function command(words: string[]): FetchRequest[] {
  if (!words.length || (words[0] !== "curl" && words[0] !== "wget")) throw new Error("请粘贴 HTTP(S) 链接，或 curl／wget 命令（bash 格式）");
  const curl = words[0] === "curl";
  const urls: string[] = [], headers: [string, string][] = [], bodies: string[] = [], warnings: string[] = [];
  let method: string | null = null, name: string | null = null;
  const valueOptions = curl ? CURL_VALUES : WGET_VALUES;
  const harmless = curl ? CURL_HARMLESS : WGET_HARMLESS;
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (word.startsWith("https://") || word.startsWith("http://")) urls.push(checkedUrl(word));
    else if (word === "--") { urls.push(...words.slice(index + 1).map(checkedUrl)); break; }
    else if (harmless.has(word) || (curl && /^-[sSfLgO]{2,}$/.test(word))) continue;
    else {
      let option = word, separator = "", value = "";
      if (word.startsWith("--")) {
        const at = word.indexOf("=");
        if (at >= 0) { option = word.slice(0, at); separator = "="; value = word.slice(at + 1); }
      }
      if (!(option in valueOptions) && word.startsWith("-") && !word.startsWith("--") && word.slice(0, 2) in valueOptions) {
        option = word.slice(0, 2); separator = "="; value = word.slice(2);
      }
      if (!(option in valueOptions)) {
        // 错误不能回显参数值，其中可能包含密码、代理口令或签名。
        throw new Error("命令包含不支持的参数；仅支持请求头、Cookie、方法、文本请求体、重定向和输出文件名，不支持代理、本地文件、下载脚本或关闭证书验证");
      }
      if (!separator) {
        index++;
        if (index >= words.length) throw new Error("命令参数缺少值");
        value = words[index];
      }
      const kind = valueOptions[option];
      if (kind === "header") {
        const colon = value.indexOf(":");
        if (colon < 0) throw new Error("请求头必须使用 名称: 值 的格式");
        headers.push([value.slice(0, colon).trim(), value.slice(colon + 1).trim()]);
      } else if (kind === "cookie") {
        if (!value.includes("=") || value.startsWith("@")) throw new Error("Cookie 只接受文本值，不读取本地 Cookie 文件");
        headers.push(["Cookie", value]);
      } else if (kind === "agent" || kind === "referer") headers.push([kind === "agent" ? "User-Agent" : "Referer", value]);
      else if (kind === "method") method = value.toUpperCase();
      else if (kind === "data" || kind === "raw") {
        if (kind === "data" && value.startsWith("@")) throw new Error("不读取本地请求体文件，请使用 --data-raw 文本");
        bodies.push(value);
      } else if (kind === "url") urls.push(checkedUrl(value));
      else if (kind === "name") name = filename(value);
    }
  }
  if (!urls.length) throw new Error("命令没有包含下载地址");
  method = method ?? (bodies.length ? "POST" : "GET");
  if ((method !== "GET" && method !== "POST") || (method === "GET" && bodies.length)) throw new Error("只支持 GET 下载及带文本请求体的 POST 下载");
  const body = bodies.length ? bodies.join("&") : null;
  if (body !== null && Buffer.byteLength(body) > 65536) throw new Error("文本请求体不能超过 64 KB");
  const normalized: [string, string][] = [];
  for (const [key, value] of headers) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || [...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new Error("请求头包含不合法的名称或控制字符");
    if ([...value].some(c => c.charCodeAt(0) > 255)) throw new Error("请求头必须符合 HTTP 字符编码");
    const lowered = key.toLowerCase();
    if (FORBIDDEN.has(lowered)) throw new Error("不支持覆盖连接、主机或请求长度等传输请求头");
    if (REMOVED.has(lowered)) { warnings.push(`已移除 ${key}：任务会下载完整文件，续传由下载器管理`); continue; }
    if (lowered === "accept-encoding") continue; // 压缩由网络栈协商；分段续传时请求原始内容
    normalized.push([key, value]);
  }
  if (normalized.length > 100 || normalized.reduce((sum, [k, v]) => sum + k.length + v.length, 0) > 32768) throw new Error("请求头过多或超过 32 KB");
  if (body !== null && !normalized.some(([k]) => k.toLowerCase() === "content-type")) normalized.push(["Content-Type", "application/x-www-form-urlencoded"]);
  return urls.map(url => ({ url, method: method as "GET" | "POST", headers: normalized.map(([k, v]) => [k, v] as [string, string]), body, name, warnings: [...new Set(warnings)] }));
}

export function parseRequests(text: string, maxUrls = 32): FetchRequest[] {
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 262144) throw new Error("请输入链接或命令，内容最多 256 KB");
  text = text.trim().replace(/\r\n/g, "\n");
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const requests: FetchRequest[] = lines.every(line => line.startsWith("https://") || line.startsWith("http://"))
    ? lines.map(line => ({ url: checkedUrl(line), method: "GET", headers: [], body: null, name: null, warnings: [] }))
    : shellWords(text).flatMap(command);
  if (!requests.length) throw new Error("请提供文件链接");
  if (maxUrls && requests.length > maxUrls) throw new Error(`一次最多解析 ${maxUrls} 个文件链接`);
  return requests;
}

/** 平台链接（与 src/tgdrive/offline/platforms.py 的 site_link 对应）。 */
export function platformOf(url: string): "x" | "youtube" | null {
  const host = new URL(url).hostname.toLowerCase();
  if (["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"].includes(host)) return "x";
  if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be", "www.youtube-nocookie.com", "youtube-nocookie.com"].includes(host)) return "youtube";
  return null;
}
