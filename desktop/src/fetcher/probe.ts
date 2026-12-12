// 解析下载任务的输入（docs/desktop-client-design.md §7.9）：读取文件名、大小、类型与是否支持续传，识别 M3U8 并列出清晰度。
// 结果以候选的形式交给新建对话框（字段与服务端 /downloads/parse 的候选相同），票据只在主进程内存中保存 30 分钟。
import { randomBytes } from "node:crypto";
import { Cancelled, chunks, contentRange, dispositionName, open, readAll, type Fetcher } from "./http.js";
import { isPlaylist, parsePlaylist } from "./playlist.js";
import { filename, parseRequests, platformOf, requestAt, urlFilename, type FetchRequest } from "./request.js";
import { combineCookies, hasLogin, LoginRejected, XVideoNotFound, type XPublicApi, type YtDlp } from "./ytdlp.js";

export type DownloadType = "auto" | "http" | "hls" | "x" | "youtube";
/** 平台视频（kind = "platform"）：yt-dlp 的格式选择表达式与用户提供的 Cookie。 */
export type PlatformSource = { site: "x" | "youtube"; format: string; cookies: string | null; publicApi?: XPublicApi };
export type Ticket = { request: FetchRequest; name: string; kind: "http" | "hls" | "platform"; platform?: PlatformSource; size: number | null; type: string | null; ranged: boolean; audio: FetchRequest | null; expires: number };
export type Candidate = {
  ticket: string; group: string; name: string; source_host: string; method: "GET" | "POST"; kind: "http" | "hls"; platform?: "x" | "youtube"; media_type?: "video"; content_type: string | null;
  size: number | null; variant: string | null; warnings: string[]; header_names: string[]; body_bytes: number;
};
/** server：当前本机未取得可用结果，可尝试交给服务器。images 是旧版兼容值，不表示已识别到图片。 */
export type ParseResult = { candidates: Candidate[]; server?: "platform" | "images" };

const TICKET_TTL = 30 * 60_000, PLAYLIST_LIMIT = 8 * 1024 * 1024, PARSE_CONCURRENCY = 4;
const EXTENSIONS: Record<string, string> = {
  "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "video/x-matroska": ".mkv", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/flac": ".flac",
  "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif", "application/pdf": ".pdf", "application/zip": ".zip",
  "application/epub+zip": ".epub", "text/plain": ".txt", "application/json": ".json",
};
const HLS_TYPES = ["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl"];

export class Tickets {
  private readonly items = new Map<string, Ticket>();
  put(ticket: Omit<Ticket, "expires">) {
    this.sweep();
    const id = randomBytes(18).toString("base64url");
    this.items.set(id, { ...ticket, expires: Date.now() + TICKET_TTL });
    return id;
  }
  take(id: string): Ticket {
    this.sweep();
    const ticket = this.items.get(id);
    if (!ticket) throw new Error("解析结果已过期（30 分钟），请重新解析");
    return ticket;
  }
  private sweep() { const now = Date.now(); for (const [id, item] of this.items) if (item.expires < now) this.items.delete(id); }
}

const stem = (name: string) => name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
const mime = (value: string | null) => value?.split(";")[0].trim().toLowerCase() || null;

type Probed = { name: string; size: number | null; type: string | null; ranged: boolean; rangeValidator?: FetchRequest["rangeValidator"]; playlist: string | null; finalUrl: string; warnings: string[] };

async function probe(fetcher: Fetcher, request: FetchRequest, type: DownloadType, signal: AbortSignal): Promise<Probed> {
  const result: Probed = { name: request.name ?? urlFilename(request.url), size: null, type: null, ranged: false, playlist: null, finalUrl: request.url, warnings: [...request.warnings] };
  // POST 只在开始下载时发送一次，解析时不访问来源。
  if (request.method !== "GET") return result;
  let response: Response;
  try {
    response = await open(fetcher, request, signal, { range: [0, null], extra: { "Accept-Encoding": "identity" } });
    if (response.status === 416) {
      await response.body?.cancel();
      response = await open(fetcher, request, signal, { extra: { "Accept-Encoding": "identity" } });
    }
  }
  catch (error) {
    if (error instanceof Cancelled) throw error;
    result.warnings.push(`暂未取得文件信息：${error instanceof Error ? error.message : String(error)}`);
    return result;
  }
  if (response.status !== 200 && response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`来源未提供文件（HTTP ${response.status}），请检查链接和认证参数`);
  }
  if (response.url) result.finalUrl = response.url;
  result.type = mime(response.headers.get("content-type"));
  const encoded = Boolean(response.headers.get("content-encoding") && response.headers.get("content-encoding") !== "identity");
  if (response.status === 206 && !encoded) {
    const range = contentRange(response.headers.get("content-range"));
    result.ranged = range?.start === 0;
    result.size = result.ranged ? range?.size ?? null : null;
  }
  else if (!encoded) {
    const lengthHeader = response.headers.get("content-length");
    const length = lengthHeader === null ? null : Number(lengthHeader);
    result.size = length !== null && Number.isSafeInteger(length) && length >= 0 ? length : null;
    result.ranged = response.headers.get("accept-ranges")?.toLowerCase() === "bytes";
  }
  if (result.ranged) {
    const etag = response.headers.get("etag"), modified = response.headers.get("last-modified");
    if (etag?.startsWith('"')) result.rangeValidator = { header: "etag", value: etag };
    else if (modified && Number.isFinite(Date.parse(modified))) result.rangeValidator = { header: "last-modified", value: modified };
  }
  const suggested = dispositionName(response.headers.get("content-disposition"));
  if (suggested && !request.name) result.name = filename(suggested);
  const looksHls = type === "hls" || new URL(result.finalUrl).pathname.toLowerCase().endsWith(".m3u8") || result.name.toLowerCase().endsWith(".m3u8") || HLS_TYPES.includes(result.type ?? "");
  const small = result.size !== null && result.size <= PLAYLIST_LIMIT;
  if (type !== "http" && (looksHls || small || result.type?.startsWith("text/") || result.type === "application/octet-stream")) {
    // 读开头判断是否为播放列表；不是时立即断开，不下载文件内容。
    const reader = chunks(response, signal);
    const first = await reader.next();
    const head = first.done ? Buffer.alloc(0) : Buffer.from(first.value);
    if (isPlaylist(head.subarray(0, 64).toString("utf8"))) {
      const rest: Buffer[] = [head];
      let size = head.length;
      for (let item = await reader.next(); !item.done; item = await reader.next()) {
        size += item.value.length;
        if (size > PLAYLIST_LIMIT) throw new Error("M3U8 播放列表过大");
        rest.push(Buffer.from(item.value));
      }
      result.playlist = Buffer.concat(rest).toString("utf8");
    } else {
      await reader.return(undefined);
      if (type === "hls") throw new Error("来源不是 M3U8 播放列表");
    }
  } else await response.body?.cancel();
  if (!request.name && !result.name.includes(".") && result.type && result.type !== "application/octet-stream" && EXTENSIONS[result.type]) result.name = filename(result.name + EXTENSIONS[result.type]);
  return result;
}

/** 读取一个播放列表（下载开始时重新读取，签名地址可能已更新）。 */
export async function loadPlaylist(fetcher: Fetcher, request: FetchRequest, signal: AbortSignal) {
  const response = await open(fetcher, request, signal, { method: "GET" });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`读取 M3U8 失败（HTTP ${response.status}）`); }
  const text = (await readAll(response, signal, PLAYLIST_LIMIT)).toString("utf8");
  return parsePlaylist(text, response.url || request.url);
}

/** 保存的平台账号（fetcher/logins.ts）：没有提供 Cookie 时使用，提供了带登录凭据的 Cookie 且解析成功时记住，平台拒绝时清除。 */
export type Logins = {
  get: (site: "x" | "youtube") => Promise<string | null>;
  save: (site: "x" | "youtube", text: string, source: "saved") => void;
  clear: (site: "x" | "youtube") => Promise<void>;
};
type ParseOptions = { fetcher: Fetcher; tickets: Tickets; input: string; type: DownloadType; ffmpeg: boolean; signal: AbortSignal; platform?: YtDlp | null; cookies?: string; logins?: Logins | null };

export async function parseInput(options: ParseOptions): Promise<ParseResult> {
  const requests = parseRequests(options.input);
  const sites = requests.map(request => platformOf(request.url));
  if (sites.some(Boolean)) {
    // 平台链接每次一个；缺少本机工具时只有 X 可以交给服务器。
    if (requests.length > 1) throw new Error("平台链接每次解析一个，媒体可在解析后选择");
    if ((options.type === "x" || options.type === "youtube") && sites[0] !== options.type) throw new Error("链接与选择的平台不匹配");
    if (!options.platform || !options.ffmpeg) {
      if (sites[0] === "youtube") throw new Error("没有找到桌面版的下载组件，无法下载 YouTube；请重新安装最新版桌面版");
      return { candidates: [], server: "platform" };
    }
    return await inspectPlatform(options, requests[0], sites[0]!);
  }
  if (options.type === "x" || options.type === "youtube") throw new Error("链接与选择的平台不匹配");
  const groups: Candidate[][] = new Array(requests.length);
  let next = 0;
  const worker = async () => {
    while (next < requests.length) {
      const index = next++;
      groups[index] = await inspect(options, requests[index], String(index));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARSE_CONCURRENCY, requests.length) }, worker));
  const candidates = groups.flat();
  if (candidates.length > 32) throw new Error("解析结果超过 32 个文件，请分批提交");
  return { candidates };
}

async function inspect(options: { fetcher: Fetcher; tickets: Tickets; type: DownloadType; ffmpeg: boolean; signal: AbortSignal }, request: FetchRequest, group: string): Promise<Candidate[]> {
  const found = await probe(options.fetcher, request, options.type, options.signal);
  const host = new URL(request.url).hostname;
  const base = { group, source_host: host, method: request.method, header_names: request.headers.map(([key]) => key), body_bytes: request.body ? Buffer.byteLength(request.body) : 0 };
  if (found.playlist === null) {
    const ticket = options.tickets.put({ request: { ...request, rangeValidator: found.rangeValidator }, name: found.name, kind: "http", size: found.size, type: found.type, ranged: found.ranged, audio: null });
    return [{ ...base, ticket, name: found.name, kind: "http", content_type: found.type, size: found.size, variant: null, warnings: found.warnings }];
  }
  if (!options.ffmpeg) throw new Error("没有找到 FFmpeg，无法在本机封装 M3U8");
  const playlist = parsePlaylist(found.playlist, found.finalUrl);
  const name = filename(stem(request.name ?? found.name) + ".mp4");
  const choices = playlist.variants.length
    ? playlist.variants.map(variant => ({ url: variant.url, label: variant.label, audio: variant.audio }))
    : [{ url: found.finalUrl, label: null as string | null, audio: null as string | null }];
  return choices.map(choice => {
    const ticket = options.tickets.put({ request: requestAt(request, choice.url), name, kind: "hls", size: null, type: "video/mp4", ranged: false,
      audio: choice.audio ? requestAt(request, choice.audio) : null });
    return { ...base, ticket, name, kind: "hls" as const, content_type: "video/mp4", size: null, variant: choice.label, warnings: found.warnings };
  });
}

const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** 平台视频：yt-dlp -J 读取信息，YouTube 按清晰度列出，X 取最好的一个。 */
async function inspectPlatform(options: ParseOptions, request: FetchRequest, site: "x" | "youtube"): Promise<ParseResult> {
  if (request.method !== "GET") throw new Error("平台帖子与视频解析只接受 GET 链接");
  const platform = options.platform!;
  const supplied = combineCookies(options.cookies ?? "", request.headers, site);
  const suppliedAuth = request.headers.some(([name]) => /^(cookie|authorization)$/i.test(name));
  // 这次没有提供登录信息时，用保存的平台账号。
  const saved = !supplied && !suppliedAuth && options.logins ? await options.logins.get(site) : null;
  const cookies = supplied ?? saved;
  const mediaRequest = { ...request, headers: request.headers.filter(([name]) => /^(user-agent|referer)$/i.test(name)) };
  let info: Record<string, unknown> = {};
  let publicApi: XPublicApi | undefined;
  try { info = await platform.info(mediaRequest, cookies ? { text: cookies, site } : null, options.signal); }
  catch (error) {
    if (saved && (error instanceof LoginRejected || error instanceof XVideoNotFound && error.guest)) {
      await options.logins!.clear(site);
      throw new LoginRejected(`保存的 ${site === "x" ? "X" : "YouTube"} 登录已失效，已清除。请在设置 →「平台账号」重新登录或导入 Cookie 后重试`);
    }
    if (site !== "x" || !(error instanceof XVideoNotFound)) throw error;
    if (cookies && error.guest) throw new Error("已提供 Cookie，但 yt-dlp 仍以访客身份访问 X。请在能播放这条视频的浏览器中重新导出同一账号的 Cookie 后重试");
  }
  // 这次提供的 Cookie 带有登录凭据且平台接受了：记住，之后的解析（含文件助手、剪贴板）不必再提供。
  if (supplied && options.logins && hasLogin(supplied, site)) { try { options.logins.save(site, supplied, "saved"); } catch { /* 记不住不影响这次 */ } }
  const formatsOf = (entry: Record<string, unknown>) => Array.isArray(entry.formats)
    ? entry.formats.filter((format): format is Record<string, unknown> => Boolean(format && typeof format === "object" && !Array.isArray(format)))
    : [];
  const hasVideo = (entry: Record<string, unknown>) => formatsOf(entry).some(format => format.vcodec !== "none");
  const firstEntry = (result: Record<string, unknown>) => {
    const first = Array.isArray(result?.entries) && result.entries.length ? result.entries[0] : result;
    return first && typeof first === "object" ? first as Record<string, unknown> : {};
  };
  info = firstEntry(info);
  if (site === "x" && !hasVideo(info) && !cookies && !suppliedAuth
      && /^\/(?:[A-Za-z0-9_]+|i\/web)\/status\/\d{1,24}\/?$/.test(new URL(request.url).pathname)) {
    // 公开帖子无可用视频时尝试一次 X 官方嵌入来源，不用登录凭据。
    try {
      const alternate = firstEntry(await platform.info(mediaRequest, null, options.signal, "syndication"));
      if (hasVideo(alternate)) { info = alternate; publicApi = "syndication"; }
    } catch (error) {
      // 两条解析路径均未返回视频才报告无结果；公开接口访问失败保留实际原因。
      if (!(error instanceof XVideoNotFound) || options.signal.aborted) throw error;
    }
  }
  const formats = formatsOf(info);
  const title = filename(String(info.title ?? info.id ?? "视频").slice(0, 80), "视频");
  const name = filename(stem(request.name ?? title) + ".mp4");
  const base = { group: "0", name, source_host: new URL(request.url).hostname, method: "GET" as const, kind: "http" as const, platform: site, media_type: "video" as const,
    content_type: "video/mp4", warnings: [...request.warnings], header_names: [...mediaRequest.headers.map(([name]) => name), ...(cookies ? ["Cookie"] : [])], body_bytes: 0 };
  const put = (format: string) => options.tickets.put({ request: mediaRequest, name, kind: "platform", platform: { site, format, cookies, publicApi }, size: null, type: "video/mp4", ranged: false, audio: null });
  const videos = formats.filter(item => item.vcodec !== "none" && num(item.height));
  if (site === "youtube" && videos.length) {
    const audio = formats.filter(item => item.vcodec === "none" && item.acodec !== "none").map(item => num(item.filesize) || num(item.filesize_approx)).sort((a, b) => b - a)[0] ?? 0;
    const heights = [...new Set(videos.map(item => num(item.height)))].sort((a, b) => b - a).slice(0, 6);
    return { candidates: heights.map(height => {
      const size = videos.filter(item => num(item.height) === height).map(item => num(item.filesize) || num(item.filesize_approx)).sort((a, b) => b - a)[0] ?? 0;
      return { ...base, ticket: put(`bv*[height<=${height}]+ba/b[height<=${height}]/b`), variant: `${height}p`, size: size ? size + audio : null };
    }) };
  }
  if (site === "x" && !hasVideo(info)) return { candidates: [], server: "images" };
  return { candidates: [{ ...base, ticket: put("bv*+ba/b"), variant: null, size: null }] };
}
