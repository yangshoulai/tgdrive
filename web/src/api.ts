import { claimRecords, recordKey } from "./local-records";
import { rootLabel } from "./user/root-label";
import type { AuthenticationOptions, PasskeyChallenge, RegistrationOptions } from "./passkeys";

export type Role = "admin" | "user";
export type SiteConfig = { public_base_url: string | null; s3_endpoint: string | null };
/** 账号资料：username 是登录邮箱（旧账号可能仍是用户名，needs_email 为 true）；display_name 优先昵称。 */
export type Profile = { nickname?: string | null; display_name?: string; avatar_version?: number | null; needs_email?: boolean };
export type Session = Profile & { csrf_token: string; expires_at: number; username: string; role: Role; bucket_id?: number | null; unlocked?: boolean; remember?: boolean } & Partial<SiteConfig>;
export type FileItem = {
  key: string;
  size: number;
  etag: string;
  content_type: string | null;
  modified_at: number;
  public_token?: string | null;
  public_at?: number | null;
  public_expires_at?: number | null;
  public_has_password?: boolean;
  public_downloads?: number;
  /** 文件夹分享只提供直链（不可浏览目录、不可整体转存）时为 false；可浏览时省略。 */
  public_browse?: false;
  /** 图片／视频的显示尺寸（上传、离线下载转封装或首次预览时记录）；播放器据此一开始就按视频比例打开，预览头部显示分辨率。 */
  dimensions?: MediaSize | null;
  /** 已记录的音视频标签（写入后由服务器提取）：播放列表与音乐库显示歌名、艺人、专辑、曲目号与时长（秒）。 */
  media?: { title?: string; artist?: string; album?: string; album_artist?: string; track?: string; year?: string; duration?: number };
  has_thumbnail?: boolean;
  /** 已有的实际图片规格："thumb"、"grid"、"poster"，没有图片时为空。 */
  thumbnails?: string[];
  /** missing：尚无结果；ready：有实际图片；unavailable：曾尝试但未生成，可显式重试。 */
  thumbnail_status?: "missing" | "ready" | "unavailable";
  /** 各规格保存时的独立版本，用于浏览器缓存失效。 */
  thumbnail_versions?: Partial<Record<ThumbnailVariant, string>>;
  /** 加星标的时间（秒）；没有星标时不返回。只有普通空间的文件可以加星标。 */
  starred_at?: number;
};
export type PreviewAsset = { path: string; name: string; kind: "lyrics" | "subtitle"; language: string | null; size: number; etag: string;
  /** metadata：已保存的元数据资源（优先）；embedded：没有保存时回退的文件内置歌词或字幕轨；file：仅供编辑器手动导入的同目录文件。由 read 读取内容。 */
  source?: "file" | "embedded" | "metadata"; id?: string; default?: boolean; format?: string; synced?: boolean;
  /** 内置字幕能否立即读取（已提取过，或 MP4 这类有索引的容器）；MKV 要读完整个文件，不自动选中。 */ instant?: boolean; read?: (signal: AbortSignal, onProgress?: (fraction: number | null) => void) => Promise<string> };
/** public_folders：这一页里已公开的文件夹（键是文件夹路径，以 / 结尾）。 */
export type ListPage = { objects: FileItem[]; common_prefixes: string[]; next_cursor: string | null; public_folders?: Record<string, FileItem>; folder_sizes?: Record<string, number>;
  /** 目录内最近修改时间（含子目录），空目录取目录本身的时间 */
  folder_modified?: Record<string, number | null>;
  /** 网格视图的文件夹封面：每个文件夹最多四张已有缩略图的文件 */
  folder_previews?: Record<string, FileItem[]> };
export type Account = Profile & { id: number; username: string; role: Role; status: "active" | "disabled"; bucket_id: number | null; created_at: number; last_login_at: number | null; quota_bytes: number | null; used_bytes: number };
export type ClientKey = { access_key_id: string; status: "active" | "disabled"; created_at: number; last_used_at: number | null };
export type ClientGrant = { bucket_id: number; bucket_name: string; prefix: string; perms: "ro" | "rw"; path_hidden?: boolean };
export type AdminClient = { id: number; name: string; description: string | null; owner_user_id: number | null; owner_username?: string | null; status: "active" | "disabled"; created_at: number; keys: ClientKey[]; grants: ClientGrant[] };
export type BotRuntime = { failures: number; cooldown_seconds: number; last_sent_at: number; state: "enabled" | "draining" | "disabled" } | null;
export type BotConfig = { id: number; name: string; channel_id: string; status: "active" | "disabled"; created_at: number; last_check_at: number | null; last_check_status: string | null; runtime?: BotRuntime; chunk_count?: number; stored_bytes?: number };
/** 当前登录账号：管理员和普通用户共用同一个会话接口，角色决定能看到哪些功能。 */
export type UserMe = Profile & { id: number; username: string; role: Role; bucket_id: number | null; quota_bytes: number | null; used_bytes: number; unlocked: boolean; remember?: boolean; csrf_token: string; expires_at: number } & SiteConfig;
export type SettingValue = { value: string | null; default: string | null; effective: string | null };
export type SystemSettings = { public_base_url: SettingValue; s3_endpoint: SettingValue };
export type RegistrationConfig = { enabled: boolean; available: boolean; email_enabled: boolean; invite_enabled: boolean; default_quota_bytes: number | null; code_ttl: number; resend_delay: number };
export type SmtpConfig = { host: string; port: number; security: "ssl" | "starttls"; username: string; sender: string; sender_name: string };
export type RegistrationSettings = Pick<RegistrationConfig, "enabled" | "email_enabled" | "invite_enabled" | "default_quota_bytes"> & { smtp: SmtpConfig & { has_password: boolean } };
export type RegistrationUpdate = Omit<RegistrationSettings, "smtp"> & { smtp: SmtpConfig; smtp_password?: string; clear_smtp_password?: boolean };
export type Invitation = { id: number; code: string; status: "active" | "used" | "expired" | "revoked"; quota_bytes: number | null; expires_at: number; created_at: number; used_at?: number | null };
export type InvitationPage = { invites: Invitation[]; total: number; next_cursor: number | null };
export type ResourceConfig = { mode: "auto" | "low" | "custom"; concurrency: number; scrub_daily_mib: number; telegram_send_mib: number; bandwidth_kib: number; reserve_mib: number; x_enabled: boolean; proxy: string; transfer_concurrency: number; bucket_concurrency: number; upload_concurrency: number; upload_kib: number; bot_interval_ms: number; web_part_concurrency: number; web_file_concurrency: number; thumbnail_concurrency: number; download_memory_percent: number; download_connections: number; parse_concurrency: number; diagnostics: boolean; sevenzip_memory_mib: number };
export type ResourceSettings = { config: ResourceConfig; source: "admin" | "startup"; pressure: string | null; accounts?: number;
  components: { versions: Record<string, string | null>; ytdlp_age_days: number | null };
  /** 生效档位：自动模式按检测到的 CPU 与内存选择 low 或 standard。 */
  effective: Omit<ResourceConfig, "mode"> & { mode: "low" | "standard" | "custom"; streaming: boolean; x_available: boolean; reduced: boolean; transfer_reduced: boolean; upload_reduced: boolean };
  detected: { cpu_cores: number; memory_bytes: number | null; container_limits: boolean; disk_total_bytes: number | null; disk_free_bytes: number | null } };
export type DownloadCandidate = { ticket: string; group: string; name: string; source_host: string; method: "GET" | "POST"; kind: "http" | "hls"; platform?: "x" | "youtube"; media_type?: "image" | "video" | "audio"; content_type?: string | null; size: number | null; variant: string | null; warnings: string[]; header_names: string[]; body_bytes: number;
  /** 抓取脚本转交网盘文件夹里的文件时带上的子目录（相对保存位置，以 / 结尾），按原结构保存。 */
  folder?: string };
export type DownloadStatus = "queued" | "running" | "stopped" | "interrupted" | "completed" | "failed";
export type DownloadTask = { id: number; key: string; private: boolean; source_host: string; method: "GET" | "POST"; kind: "http" | "hls"; platform: "x" | "youtube" | null; phase: "resolving" | "downloading" | "merging" | "saving" | null; status: DownloadStatus; /** 「立即下载」插队的顺序，0 为普通排队。 */ priority: number; size: number | null; received: number; stored_bytes: number; segments_done: number; segments_total: number; duration: number | null; processed_seconds: number; elapsed_seconds: number; error: string | null; created_at: number; updated_at: number; speed: number; eta_seconds: number | null;
  /** 成品已移入回收站或之后被清除；key 仍为删除前的位置，不暴露内部存储地址。 */
  trashed?: boolean;
  /** 来源地址：直链去掉查询串（has_query 表示有被省略的参数，完整地址经 downloadSource 读取）；私密空间锁定时为 null。 */
  source?: { url: string; has_query: boolean } | null;
  /** 已完成且文件仍在原位置时的文件信息与缩略图状态；文件已删除时为 null。 */
  file?: DownloadFile | null };
export type DownloadFile = Pick<FileItem, "key" | "size" | "etag" | "content_type" | "thumbnails" | "thumbnail_versions" | "thumbnail_status">;
export type DownloadSource = { input: string; download_type: "http" | "hls" | "x" | "youtube"; cookies: string; url: string };
export type DownloadCounts = { active: number; completed: number; failed: number; stopped: number; speed: number; left: number };
export type DownloadPage = { counts?: DownloadCounts; tasks: DownloadTask[]; total: number; next_cursor: number | null; capabilities: { x: boolean; concurrency: number; pressure: string | null } };
export type TrafficPoint = { at: number; in_bytes: number; out_bytes: number };
export type TrafficMetrics = { total_in_bytes: number; total_out_bytes: number; recent: TrafficPoint[] };
export type SystemStatus = { initialized: boolean; unlocked: boolean; user_count: number; traffic?: TrafficMetrics };
/** 公开分享页展示的分享者：只有设置了昵称才返回，不含邮箱。 */
export type PublicSharer = { nickname: string; avatar_version: number | null };
export type PublicFile = { kind: "file"; token: string; password_required: false; sharer?: PublicSharer | null; name: string; size: number; content_type: string | null; etag: string; modified_at: number; public_at: number | null; expires_at: number | null; thumbnails?: string[]; dimensions?: MediaSize };
/** browse 为 false 时文件夹只提供直链：分享页不列目录，名称等信息为空。 */
export type PublicFolder = { kind: "folder"; token: string; password_required: false; sharer?: PublicSharer | null; name: string; modified_at: number; public_at: number | null; expires_at: number | null; browse?: false };
export type PublicObject = PublicFile | PublicFolder | { token: string; password_required: true };
export type PublicFolderFile = { name: string; path: string; size: number; content_type: string | null; etag: string; modified_at: number; thumbnails?: string[] };
export type PublicFolderPage = {
  name: string; path: string; next_cursor: string | null;
  folders: { name: string; path: string; size?: number; modified_at?: number | null; previews?: PublicFolderFile[] }[];
  files: PublicFolderFile[];
};
export type CreatedClient = { id: number; access_key_id: string; secret: string };

let csrfToken = "";
let thumbnailBucketId: number | null = null;
function setBucket(id: number | null) { thumbnailBucketId = id; if (id !== null) claimRecords(id); }
/** 播放位置、阅读位置等本机记录的键：当前账号加内容版本。 */
export const localRecordKey = (etag: string) => recordKey(thumbnailBucketId, etag);
/** 当前账号的存储桶编号；没有登录时为 null。 */
export const currentBucket = () => thumbnailBucketId;
let thumbnailSessionEpoch = 0;
export function setCsrf(value: string) { csrfToken = value; }
/** Worker 创建受限缓存任务时复用当前网页会话的 CSRF 校验。 */
export const getCsrf = () => csrfToken;
/** 页面卸载时仍要送达的小请求（fetch keepalive，带 CSRF）；不等待结果。 */
export function postKeepalive(url: string, body: unknown) {
  try {
    void fetch(url, { method: "POST", credentials: "include", keepalive: true, body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}) } }).catch(() => undefined);
  } catch { /* 页面正在关闭 */ }
}

export const PRIVATE_PREFIX = ".tgdrive/private/";
let privateAccess = "";
let privateAccessExpires = 0;
export const isPrivatePath = (path: string) => path.startsWith(PRIVATE_PREFIX);
export const privatePathLabel = (path: string) => isPrivatePath(path) ? `私密空间${path.length > PRIVATE_PREFIX.length ? ` / ${path.slice(PRIVATE_PREFIX.length).replace(/\/$/, "")}` : ""}` : path ? `${rootLabel()} / ${path.replace(/\/$/, "")}` : rootLabel();
/** 同步服务端已确认的授权截止时间；锁定时本机缓存立即丢弃私密密钥。 */
export const setPrivateAccess = (access: string, expires = 0) => {
  const until = access ? expires : 0;
  const changed = access !== privateAccess || until !== privateAccessExpires;
  privateAccess = access; privateAccessExpires = until;
  if (changed && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("tessera:private-access", { detail: access }));
};
export const getPrivateAccess = () => privateAccess;
export const getPrivateAccessExpires = () => privateAccessExpires;
const fileApi = (route: string, path = "") => `/api/user/v1${isPrivatePath(path) ? "/private" : ""}${route}`;
const mediaAccess = (url: string, path: string) => isPrivatePath(path) ? `${url}&access=${encodeURIComponent(privateAccess)}` : url;

export class ApiError extends Error {
  constructor(message: string, public status: number, public code: string) { super(message); }
}

/**
 * 服务端有些错误只给出英文的内部说明（这些文字也是 S3 与访问密钥接口的约定，不能在服务端改）。
 * 网页显示前换成用户能理解的说法；没有收录、又不含中文的说明，按状态码给出通用提示。
 */
const SERVER_MESSAGES: Record<string, string> = {
  "invalid path": "名称或路径不合法，请换一个名称",
  "reserved path": "这个位置由系统保留，不能使用",
  "path is too long": "路径太长，请缩短文件或文件夹名称",
  "prefix is outside scope": "没有访问这个位置的权限",
  "object key is outside scope prefix": "没有访问这个位置的权限",
  "scope is read-only": "这个位置只能查看，不能修改",
  "user not found": "账号不存在或已被删除",
  "system is locked": "服务正在等待管理员完成启动，请稍后重试",
  "invalid credentials": "邮箱或密码不正确",
  "invalid password": "密码不正确",
  "public link not found": "分享链接不存在或已失效",
  "public link has expired": "分享链接已过期",
  "not a shared folder": "这个链接分享的不是文件夹",
  "shared folder changed": "分享的文件夹已有变化，请刷新页面",
  "trash entry not found": "回收站里找不到这个项目，可能已被还原或清除",
  "upload not found": "上传已过期，请重新上传",
  "thumbnail not found": "封面还没有生成",
  "source unavailable": "来源暂时无法访问，请稍后重试",
  "invalid range": "文件读取范围不正确，请刷新页面后重试",
  "the administrator account cannot be disabled": "管理员账号不能禁用",
  "存储桶配额不足": "空间不足，请先清理不需要的文件或联系管理员扩容",
};
function statusMessage(status: number) {
  if (status === 403) return "没有权限执行这个操作";
  if (status === 404) return "要找的内容不存在，可能已被移动或删除";
  if (status === 409) return "内容已经发生变化，请刷新页面后重试";
  if (status === 413) return "内容太大，无法提交";
  if (status === 429) return "操作太频繁，请稍后重试";
  if (status >= 500) return "服务暂时不可用，请稍后重试";
  return `操作没有完成（${status}），请稍后重试`;
}
export function friendlyServerMessage(message: string, status: number, admin = false) {
  const known = SERVER_MESSAGES[message.trim().toLowerCase()];
  if (known) return known;
  // 控制台保留原始说明，方便管理员排查。
  if (admin && message.trim()) return message;
  return /[\u4e00-\u9fff]/.test(message) ? message : statusMessage(status);
}

export function errorMessage(reason: unknown, fallback: string) {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

/** 文件、目录及公开状态变更后通知收件箱，以及本机缓存对账（docs/client-cache-design.md §4）。 */
const FILE_MUTATIONS = /^\/api\/user\/v1(?:\/private)?\/(?:delete|move|copy|move-checked|copy-checked|transfer|folders|public|media\/save|trash(?:\/purge|\/restore)?|uploads\/[A-Za-z0-9_-]+\/complete|files(?:\/instant)?|assistant\/actions\/[A-Za-z0-9_-]+\/(?:confirm|undo))(?:\?|$)/;

/** 下载响应转成 File：文件名取 Content-Disposition 的 filename*（UTF-8），没有时用 filename。 */
async function responseFile(response: Response) {
  const header = response.headers.get("Content-Disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  let name = /filename="([^"]*)"/i.exec(header)?.[1] ?? "download";
  if (encoded) { try { name = decodeURIComponent(encoded); } catch { /* 保留 filename */ } }
  const blob = await response.blob();
  return new File([blob], name, { type: blob.type });
}

type ResponseReader<T> = (response: Response, resetTimeout: () => void) => Promise<T>;
async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 30000, as: "json" | "blob" | ResponseReader<T> = "json"): Promise<T> {
  const headers = new Headers(init.headers);
  const includeSession = init.credentials !== "omit";
  if (includeSession && path.startsWith("/api/user/v1/private/") && !headers.has("X-Private-Access")) headers.set("X-Private-Access", privateAccess);
  if (init.body && !headers.has("Content-Type") && !(init.body instanceof Blob)) headers.set("Content-Type", "application/json");
  if (includeSession && csrfToken && init.method && init.method !== "GET") headers.set("X-CSRF-Token", csrfToken);
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort();
  init.signal?.addEventListener("abort", cancel, { once: true });
  if (init.signal?.aborted) controller.abort();
  let timer: number | undefined;
  const resetTimeout = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  };
  resetTimeout();
  try {
    const response = await fetch(path, { ...init, signal: controller.signal, credentials: includeSession ? "include" : "omit", headers });
    if (!response.ok) {
      let message = statusMessage(response.status);
      let code = "request_failed";
      try { const body = await response.json(); message = friendlyServerMessage(body.error?.message ?? "", response.status, path.startsWith("/api/admin/")); code = body.error?.code ?? code; } catch { /* 保留状态码对应的提示 */ }
      throw new ApiError(message, response.status, code);
    }
    if (init.method && init.method !== "GET" && FILE_MUTATIONS.test(path)) window.dispatchEvent(new CustomEvent("tessera:files-mutated"));
    if (response.status === 204) return undefined as T;
    if (typeof as === "function") return await as(response, resetTimeout);
    return await (as === "blob" ? responseFile(response) : response.json()) as T;
  } catch (reason) {
    if (timedOut) throw new ApiError("请求超时，请稍后重试", 0, "request_timeout");
    if (init.signal?.aborted) throw new ApiError("请求已取消", 0, "request_aborted");
    if (reason instanceof ApiError) {
      // 请求已被离开的页面或失效授权取消时，迟到的错误不再影响当前会话。
      if (includeSession && !controller.signal.aborted) {
        if (reason.status === 401 && path.startsWith("/api/") && !path.endsWith("/login") && !path.startsWith("/api/auth/v1/passkeys/login/")) window.dispatchEvent(new CustomEvent("tgdrive:session-expired"));
        if (reason.code === "private_locked") window.dispatchEvent(new CustomEvent("tessera:private-locked", { detail: headers.get("X-Private-Access") }));
        if (reason.status === 503 && reason.code === "locked") window.dispatchEvent(new CustomEvent("tessera:system-locked"));
      }
      throw reason;
    }
    throw new ApiError("无法连接到服务器，请检查网络后重试", 0, "network_error");
  } finally {
    window.clearTimeout(timer);
    init.signal?.removeEventListener("abort", cancel);
  }
}

const post = <T>(path: string, body?: unknown, timeoutMs?: number) => request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }, timeoutMs);
/** 供独立的接口模块（如 assistant-api.ts）复用同一套错误处理、CSRF 与超时。 */
export const apiGet = <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal });
export const apiHead = (path: string, signal?: AbortSignal) =>
  request<Headers>(path, { method: "HEAD", cache: "no-store", signal }, 30000, async response => response.headers);
export const apiPost = post;
/** 下载类 GET：错误仍按 JSON 解析（含 423 private_locked），成功时返回原始内容。 */
export const apiBlob = (path: string, timeoutMs = 120000) => request<File>(path, {}, timeoutMs, "blob");

export type PrivateGrant = { access: string; idle_seconds: number; remaining_seconds?: number };
export type PasskeyCapability = { available: boolean; origin: string | null; rp_id: string | null; reason: string | null; registered: number };
export type PrivateStatus = { configured: boolean; idle_seconds: number; unlocked: boolean; access: string | null; remaining_seconds: number; passkeys: PasskeyCapability };
export type AccountPasskey = { id: number; name: string; rp_id: string; created_at: number; last_used_at: number | null; login_enabled: boolean };
export type AccountPasskeys = { capability: PasskeyCapability; passkeys: AccountPasskey[] };
export const privateStatus = (signal?: AbortSignal) => request<PrivateStatus>("/api/user/v1/private/status", { signal });
export const unlockPrivate = (password: string) => post<PrivateGrant>("/api/user/v1/private/unlock", { password });
export const privateActivity = (active: boolean, playing: boolean) => post<{ remaining_seconds: number; idle_seconds: number }>("/api/user/v1/private/activity", { active, playing });
export const lockPrivate = (access: string, keepalive = false) => request<void>("/api/user/v1/private/lock", { method: "POST", headers: { "X-Private-Access": access }, keepalive });
export async function configurePrivate(idleSeconds: number) {
  const result = await post<{ access: string | null; idle_seconds: number; remaining_seconds?: number }>("/api/user/v1/private/settings", { idle_seconds: idleSeconds });
  window.dispatchEvent(new CustomEvent("tessera:private-policy-changed"));
  return result;
}
export const transferPrivate = (paths: string[], destination: string, into: boolean, conflict: MoveConflict) => post<{ moved: number; skipped: number }>("/api/user/v1/private/transfer", { paths, destination, into, conflict });
export const passkeyStatus = (signal?: AbortSignal) => request<PasskeyCapability>("/api/auth/v1/passkeys/status", { signal });
export const accountPasskeys = (signal?: AbortSignal) => request<AccountPasskeys>("/api/auth/v1/passkeys", { signal });
const passkeyPost = <T>(route: string, body: unknown, signal?: AbortSignal) => request<T>("/api/auth/v1/passkeys/" + route, { method: "POST", body: JSON.stringify(body), signal });
export const beginPasskeyRegistration = (password: string, name: string, signal: AbortSignal) => passkeyPost<PasskeyChallenge<RegistrationOptions>>("register/options", { password, name }, signal);
export const finishPasskeyRegistration = (requestId: string, credential: unknown, signal: AbortSignal) => passkeyPost<{ id: number }>("register/verify", { request_id: requestId, credential }, signal);
export const beginPrivatePasskeyUnlock = (signal: AbortSignal) => request<PasskeyChallenge<AuthenticationOptions>>("/api/user/v1/private/passkeys/unlock/options", { method: "POST", body: "{}", signal });
export const finishPrivatePasskeyUnlock = (requestId: string, credential: unknown, signal: AbortSignal) => request<PrivateGrant>("/api/user/v1/private/passkeys/unlock/verify", { method: "POST", body: JSON.stringify({ request_id: requestId, credential }), signal });
export const renamePasskey = (id: number, password: string, name: string, signal?: AbortSignal) => passkeyPost<{ id: number }>("rename", { id, password, name }, signal);
export const enablePasskeyLogin = (id: number, password: string, signal?: AbortSignal) => passkeyPost<{ id: number }>("enable-login", { id, password }, signal);
export async function deletePasskey(id: number, password: string, signal?: AbortSignal) {
  const result = await passkeyPost<{ id: number }>("delete", { id, password }, signal);
  window.dispatchEvent(new CustomEvent("tessera:private-policy-changed"));
  return result;
}
export const beginPasskeyLogin = (remember: boolean, signal: AbortSignal) => passkeyPost<PasskeyChallenge<AuthenticationOptions>>("login/options", { remember }, signal);
export async function finishPasskeyLogin(requestId: string, credential: unknown, signal: AbortSignal) {
  const session = await passkeyPost<Session>("login/verify", { request_id: requestId, credential }, signal);
  setBucket(session.bucket_id ?? null); thumbnailSessionEpoch++; setPrivateAccess(""); setCsrf(session.csrf_token);
  return session;
}

/* ---------- 会话 ---------- */

export const registrationConfig = (signal?: AbortSignal) => request<RegistrationConfig>("/api/auth/v1/registration", { signal });
export const sendRegistrationCode = (email: string) => post<{ sent: boolean; resend_after: number; expires_in: number }>("/api/auth/v1/registration/code", { email }, 45000);
export const registerAccount = (body: { email: string; password: string; method: "email" | "invite"; email_code?: string; invite_code?: string }) => post<{ username: string; quota_bytes: number | null }>("/api/auth/v1/register", body);
export const adminRegistration = () => request<RegistrationSettings>("/api/admin/v1/registration");
export type MediaProviderField = { key: string; label: string; secret: boolean; required: boolean; hint: string; placeholder: string };
export type MediaProviderGuide = { title: string; body: string; link: string | null; link_label: string | null };
export type MediaProvider = { id: string; name: string; description: string; homepage: string; capabilities: MediaWant[]; media: ("audio" | "video")[];
  official: boolean; default_enabled: boolean; fields: MediaProviderField[]; guide: MediaProviderGuide[]; notice: string; needs_config: boolean;
  enabled: boolean; config: Record<string, string>; secrets: Record<string, boolean>; missing: string[] };
export type MediaProviders = { providers: MediaProvider[] };
export type MediaProviderChange = { enabled?: boolean; config?: Record<string, string>; clear?: string[] };
export const adminMediaProviders = () => request<MediaProviders>("/api/admin/v1/media/providers");
export const updateMediaProviders = (providers: Record<string, MediaProviderChange>) => post<MediaProviders>("/api/admin/v1/media/providers", { providers });
export const testMediaProvider = (id: string) => post<{ ok: boolean; message: string }>(`/api/admin/v1/media/providers/${encodeURIComponent(id)}/test`, {}, 45000);
export const updateRegistration = (body: RegistrationUpdate) => post<RegistrationSettings>("/api/admin/v1/registration", body);
export const testRegistrationEmail = (email: string) => post<{ sent: boolean }>("/api/admin/v1/registration/test-email", { email }, 45000);
export const adminInvitations = (cursor: string | null, status = "all", limit = 50) => request<InvitationPage>(`/api/admin/v1/registration/invites?cursor=${cursor ?? "0"}&status=${encodeURIComponent(status)}&limit=${limit}`);
export const createInvitations = (body: { count: number; expires_at: number; quota_bytes: number | null }) => post<{ invites: Invitation[] }>("/api/admin/v1/registration/invites", body);
export const revokeInvitation = (id: number) => post<void>(`/api/admin/v1/registration/invites/${id}/revoke`, {});
/** 邀请凭据放在片段中，不进入 HTTP 请求、反向代理日志或 Referer。 */
export const invitationUrl = (code: string) => `${userSiteOrigin()}/register#invite=${encodeURIComponent(code)}`;

/** remember 为 true 时服务端签发 30 天的长期会话（服务重启后仍有效）；否则 12 小时。 */
export async function login(username: string, password: string, remember = false): Promise<Session> {
  thumbnailBucketId = null; thumbnailSessionEpoch++;
  return acceptLogin(await post<Session>("/api/auth/v1/login", { username, password, remember }));
}
/** 登录成功后换到新会话；桌面端由主进程提交登录时，拿到会话信息后也从这里进入。 */
export function acceptLogin(session: Session): Session {
  thumbnailBucketId = null; thumbnailSessionEpoch++;
  setBucket(session.bucket_id ?? null);
  setPrivateAccess("");
  setCsrf(session.csrf_token);
  return session;
}
export async function logout() {
  try { await post<void>("/api/auth/v1/logout"); }
  finally { setCsrf(""); setPrivateAccess(""); thumbnailBucketId = null; thumbnailSessionEpoch++; window.dispatchEvent(new CustomEvent("tessera:logout")); }
}
/** 浏览器本地缓存：重置纪元后所有设备上的缓存都无法再解开。 */
export const resetClientCache = () => post<{ ok: boolean }>("/api/user/v1/cache/reset", {});
export async function me(signal?: AbortSignal, previewWindow = false) {
  const epoch = thumbnailSessionEpoch;
  const account = await request<UserMe>("/api/auth/v1/me", { signal, headers: previewWindow ? { "X-Tessera-Preview-Window": "1" } : undefined });
  // 切换账号后，上一账号迟到的请求不能覆盖新账号的缓存所属桶。
  if (!signal?.aborted && epoch === thumbnailSessionEpoch) {
    setBucket(account.bucket_id);
    if (!account.unlocked) window.dispatchEvent(new CustomEvent("tessera:system-locked"));
  }
  return account;
}
export async function restoreSession(signal?: AbortSignal, previewWindow = false): Promise<Session> {
  const account = await me(signal, previewWindow);
  signal?.throwIfAborted();
  setCsrf(account.csrf_token);
  setSiteConfig(account);
  return { nickname: account.nickname, display_name: account.display_name, avatar_version: account.avatar_version, needs_email: account.needs_email,
    csrf_token: account.csrf_token, expires_at: account.expires_at, username: account.username, role: account.role, bucket_id: account.bucket_id, unlocked: account.unlocked, remember: account.remember, public_base_url: account.public_base_url, s3_endpoint: account.s3_endpoint };
}
/** 界面显示的名字：优先昵称，其次邮箱 @ 前的部分（服务端的 display_name 规则相同）。 */
export const displayName = (account: Profile & { username: string }) => account.display_name || account.nickname || account.username.split("@", 1)[0];
export const avatarUrl = (version: number | null | undefined) => version ? `/api/auth/v1/avatar?v=${version}` : undefined;
export const adminAvatarUrl = (userId: number, version: number | null | undefined) => version ? `/api/admin/v1/users/${userId}/avatar?v=${version}` : undefined;
export const updateProfile = (nickname: string) => post<Profile>("/api/auth/v1/profile", { nickname });
export const changeEmail = (email: string, password: string) => post<Profile & { username: string }>("/api/auth/v1/email", { email, password });
export const uploadAvatar = (data: string) => post<Profile>("/api/auth/v1/avatar", { data });
export const deleteAvatar = () => post<Profile>("/api/auth/v1/avatar/delete", {});
/** 与服务端 accounts.EMAIL_PATTERN 一致的邮箱格式检查。 */
export const isEmail = (value: string) => value.length <= 254 && /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value);
export async function changePassword(oldPassword: string, newPassword: string) {
  await post<void>("/api/auth/v1/password", { old_password: oldPassword, new_password: newPassword });
  window.dispatchEvent(new CustomEvent("tessera:private-policy-changed"));
}

/* ---------- 用户文件 ---------- */

/** 文件类型快速筛选；与服务端 tgdrive/filekinds.py 的 KIND_GROUPS 对应。可多选：值是按 KIND_FILTERS 顺序以逗号连接的类型（"image,video"），空串表示全部。 */
export type KindName = "image" | "video" | "audio" | "document" | "text" | "archive";
export type KindFilter = string;
export const KIND_FILTERS: { value: KindName; label: string }[] = [
  { value: "image", label: "图片" }, { value: "video", label: "视频" }, { value: "audio", label: "音频" },
  { value: "document", label: "文档" }, { value: "text", label: "文本" }, { value: "archive", label: "压缩包" },
];
export const kindValues = (filter: KindFilter): KindName[] => KIND_FILTERS.map(item => item.value).filter(value => filter.split(",").includes(value));
/** 切换某个类型的选中状态，结果保持固定顺序，便于比较与作为请求参数。 */
export const toggleKind = (filter: KindFilter, kind: KindName): KindFilter => {
  const values = new Set(kindValues(filter));
  if (values.has(kind)) values.delete(kind); else values.add(kind);
  return KIND_FILTERS.map(item => item.value).filter(value => values.has(value)).join(",");
};
/** 「图片、视频」；用于空状态等提示文案。 */
export const kindFilterLabel = (filter: KindFilter) => kindValues(filter).map(value => KIND_FILTERS.find(item => item.value === value)!.label).join("、") || "文件";
export const listFiles = (prefix = "", cursor: string | null = null, publicOnly = false, limit = 100, kind: KindFilter = "", signal?: AbortSignal) =>
  request<ListPage>(`${fileApi("/list", prefix)}?limit=${limit}&prefix=${encodeURIComponent(prefix)}&public=${publicOnly ? "1" : "0"}${kind ? `&kind=${encodeURIComponent(kind)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { signal });

/** 一个响应覆盖整个目录。网络块可能跨汉字或包含多行，只有最后一批的 done 才表示目录完整。 */
function directoryReader<T>(result: T, append: (batch: T) => number, onProgress?: (count: number) => void): ResponseReader<T> {
  return async (response, resetTimeout) => {
    const invalid = () => new ApiError("目录数据不完整，请重新读取", 0, "incomplete_directory");
    if (!response.body || !response.headers.get("content-type")?.startsWith("application/x-ndjson")) {
      await response.body?.cancel();
      throw invalid();
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "", complete = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        resetTimeout();
        pending += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = pending.indexOf("\n")) !== -1) {
          if (complete) throw invalid();
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          const batch = JSON.parse(line) as T & { done?: boolean; status?: number; error?: { code: string; message: string } };
          if (batch.error) {
            const status = batch.status ?? 500;
            throw new ApiError(friendlyServerMessage(batch.error.message, status), status, batch.error.code);
          }
          if (typeof batch.done !== "boolean") throw invalid();
          const count = append(batch);
          complete = batch.done;
          if (!complete) onProgress?.(count);
        }
      }
      if (!complete || pending || decoder.decode()) throw invalid();
      return result;
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  };
}

/** 浏览文件夹只发一次请求。合并期间结果只归本次读取所有，不向界面发布中间排序。 */
export function readDirectory(prefix: string, publicOnly: boolean, kind: KindFilter, signal: AbortSignal, onProgress?: (count: number) => void,
  includeFolderPreviews?: boolean) {
  const params = new URLSearchParams({ stream: "1", prefix, public: publicOnly ? "1" : "0" });
  if (kind) params.set("kind", kind);
  if (includeFolderPreviews !== undefined) params.set("previews", includeFolderPreviews ? "1" : "0");
  const result: ListPage = { objects: [], common_prefixes: [], next_cursor: null, folder_sizes: {}, folder_modified: {}, public_folders: {} };
  const keys = new Set<string>();
  return request<ListPage>(`${fileApi("/list", prefix)}?${params}`, { signal }, 30000, directoryReader(result, batch => {
    for (const file of batch.objects) {
      if (keys.has(file.key) || file.key.endsWith("/")) continue;
      keys.add(file.key);
      result.objects.push(file);
    }
    for (const key of batch.common_prefixes) {
      if (keys.has(key)) continue;
      keys.add(key);
      result.common_prefixes.push(key);
    }
    Object.assign(result.folder_sizes!, batch.folder_sizes);
    Object.assign(result.folder_modified!, batch.folder_modified);
    // 没有请求或服务器没有返回封面时保持 undefined，与「已读取、没有封面」区分。
    if (batch.folder_previews && includeFolderPreviews !== false) Object.assign(result.folder_previews ??= {}, batch.folder_previews);
    Object.assign(result.public_folders!, batch.public_folders);
    return keys.size;
  }, onProgress));
}
export const folderPreviews = (paths: string[], signal: AbortSignal) =>
  request<{ folder_previews: Record<string, FileItem[]> }>(fileApi("/folders/previews", paths[0]), { method: "POST", body: JSON.stringify({ paths }), signal });
export const previewAssets = (path: string, signal?: AbortSignal) => request<PreviewAsset[]>(`${fileApi("/preview-assets", path)}?path=${encodeURIComponent(path)}`, { signal });

/* ---------- 媒体元数据：文件自带的标签、内嵌歌词与字幕，在线查找封面／歌词／字幕 ---------- */
/** info：查找歌名、歌手、专辑、年份等字段（候选直接带 fields，不需要读取）。 */
export type MediaWant = "cover" | "lyrics" | "subtitle" | "info";
export type MediaSubtitleStream = { index: number; codec: string; language: string | null; title: string | null; default: boolean; text?: boolean; extracted?: boolean };
export type MediaTags = { title: string | null; artist: string | null; album: string | null; album_artist: string | null; track: string | null; year: string | null; genre: string | null };
/** lyrics／subtitles 是已保存的元数据资源；embedded_lyrics 是没有保存时可回退的文件内置歌词。 */
export type MediaInfo = MediaTags & { kind: "audio" | "video"; etag: string; revision: number; embedded: boolean; container: string | null; duration: number | null;
  lyrics: PreviewAsset | null; embedded_lyrics: { synced: boolean } | null; /** 文件本身是否带歌词（不论是否已保存或被清空）。 */ file_lyrics: { synced: boolean } | null; cover: boolean; subtitles: PreviewAsset[];
  streams?: MediaSubtitleStream[]; initialization?: string; detail?: string; providers: Record<MediaWant, { id: string; name: string }[]> };
export type MediaQueryFields = { title: string; artist: string; album: string; year: string; season: number | null; episode: number | null; duration: number | null; languages: string[] };
export type MediaInfoField = "title" | "artist" | "album" | "album_artist" | "track" | "year" | "genre" | "composer" | "director" | "actors" | "description";
export type MediaCandidate = { token: string; want: MediaWant; provider: string; title: string; subtitle: string; fields: Partial<Record<MediaInfoField, string>>; synced: boolean | null; language: string | null;
  format: string | null; duration: number | null; width: number | null; height: number | null; preview: string | null; note: string; score: number;
  hash_match: boolean; has_preview_image: boolean };
export type MediaLookupStatus = { id: string; name: string; official: boolean; count: number; error: string | null };
export type MediaLookup = { want: MediaWant; kind: "audio" | "video"; query: MediaQueryFields; candidates: MediaCandidate[]; providers: MediaLookupStatus[] };
export type MediaSaved = { path: string; name: string; etag: string; size: number; provider: string; format: string; replaced: boolean };
/** 保存了在线找到的歌词或字幕：detail 为 { media: 音视频路径, asset: 新文件路径 }，打开的预览据此重新读取并选中它。 */
export const MEDIA_ASSETS_EVENT = "tessera:media-assets-changed";
export const announceMediaAssets = (media: string, asset?: string) => window.dispatchEvent(new CustomEvent(MEDIA_ASSETS_EVENT, { detail: { media, asset } }));
/* ---------- 字幕翻译（assistant/subtitles.py） ---------- */
export type SubtitleOptions = { available: boolean; reason: string | null; models: { id: number; display_name: string | null; model: string; channel_name: string | null }[]; default_model: number | null;
  usage: { today: number; limit: number | null } };
export type SubtitleEstimate = { cues: number; lines: number; tokens: number };
export type SubtitleJob = { id: string; status: "queued" | "running" | "completed" | "failed" | "cancelled"; total: number; done: number; missed: number; error: string | null; target: string;
  /** 原文与译文的资源编号；path 为影片现在的位置。 */ asset: string; result: string | null; path: string | null; created_at: number; updated_at: number };
export const subtitleOptions = (signal?: AbortSignal) => request<SubtitleOptions>("/api/user/v1/subtitles/options", { signal });
export const subtitleEstimate = (path: string, asset: string, signal?: AbortSignal) =>
  request<SubtitleEstimate>(`/api/user/v1/subtitles/estimate?path=${encodeURIComponent(path)}&asset=${encodeURIComponent(asset)}`, { signal });
export const subtitleJobs = async (path = "", signal?: AbortSignal) => (await request<{ jobs: SubtitleJob[] }>(`/api/user/v1/subtitles/jobs${path ? `?path=${encodeURIComponent(path)}` : ""}`, { signal })).jobs;
export const translateSubtitle = (body: { path: string; asset: string; model_id: number | null; terms: string }) =>
  request<SubtitleJob>("/api/user/v1/subtitles/translate", { method: "POST", body: JSON.stringify(body) });
export const controlSubtitleJob = (id: string, action: "cancel" | "resume") => request<SubtitleJob>(`/api/user/v1/subtitles/jobs/${id}/${action}`, { method: "POST", body: "{}" });

/** 歌词与字幕附件，以及文件标签（音乐播放器用标签里的歌名与歌手）。 */
export type PreviewAssetList = { assets: PreviewAsset[]; tags?: MediaTags | null };
const mediaQuery = (path: string, extra = "") => `?path=${encodeURIComponent(path)}${extra}`;
export const mediaInfo = (path: string, signal?: AbortSignal) => request<MediaInfo>(fileApi("/media/info", path) + mediaQuery(path), { signal });
export type AudioEditFields = Record<"title" | "artist" | "album" | "album_artist" | "track" | "year" | "genre" | "composer" | "director" | "actors" | "description" | "lyrics" | "subtitle", string>;
/** lyrics_source：metadata 为已保存的歌词，embedded 为预填的文件内置歌词（不修改就不会保存） */
export type AudioEditInfo = { etag: string; revision: number; kind: "audio" | "video" | "other"; size: number; duration: number | null; assets: PreviewAsset[];
  initialization: { state: string; detail: string }; fields: Omit<AudioEditFields, "lyrics" | "subtitle">;
  lyrics: string; lyrics_source: "metadata" | "embedded" | ""; cover: boolean; editable: boolean; reason: string;
  /** 文件自带（自动解析）的字段值与已手动覆盖的字段；旧服务器没有这两项。 */
  auto_fields?: Partial<Record<keyof AudioEditFields, string>>; overridden?: (keyof AudioEditFields)[] };
export type AudioEditJob = { id: string; path: string; state: "queued" | "running" | "done" | "failed" | "cancelled";
  read: number; stored: number; size: number; detail: string; result: FileItem | null };
export const audioEditInfo = (path: string, signal?: AbortSignal) => request<AudioEditInfo>(fileApi("/media/edit", path) + mediaQuery(path), { signal });
export const cancelAudioEdit = (path: string, id: string) => post<{ cancelled: boolean; committed: boolean }>(fileApi("/media/edit/cancel", path), { id });
export const mediaImportFiles = (path: string, signal?: AbortSignal) => request<PreviewAsset[]>(fileApi("/media/import-files", path) + mediaQuery(path), { signal });
export const mediaAssetText = (path: string, id: string, signal?: AbortSignal) => mediaText(fileApi("/media/asset", path) + mediaQuery(path, `&id=${encodeURIComponent(id)}`), signal);
export type SubtitleEdit = { id?: string; text?: string; language?: string | null; title?: string; default?: boolean };
async function audioEditSaved(path: string, asset?: string) {
  // 保存任务已提交。读取最新文件信息失败时，仍通知播放器刷新附件，避免把刷新失败报成保存失败。
  const saved = await fileInfo(path).catch(() => null);
  if (saved) announceFileUpdated(saved);
  announceMediaAssets(path, asset);
}
/** 仅保存独立元数据；原文件内容与 ETag 不变。 */
/** fields 中值为 null 的字段恢复为文件自带（自动解析）的值，去掉手动覆盖。 */
export async function saveAudioMetadata(file: Pick<FileItem, "key" | "etag">, fields: Partial<Record<keyof AudioEditFields, string | null>>, cover = "keep",
  signal?: AbortSignal, onProgress?: (job: AudioEditJob) => void, options?: { revision: number; subtitles?: { upsert: SubtitleEdit[]; remove: string[]; exclude?: number[] } }): Promise<void> {
  const revision = options?.revision ?? (await audioEditInfo(file.key, signal)).revision;
  let job = await request<AudioEditJob>(fileApi("/media/edit", file.key), {
    method: "POST", body: JSON.stringify({ path: file.key, etag: file.etag, fields, cover, revision, subtitles: options?.subtitles }), signal,
  }, 60000);
  try {
    while (job.state === "queued" || job.state === "running") {
      onProgress?.(job);
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("已取消", "AbortError"));
        const stop = () => { clearTimeout(timer); reject(new DOMException("已取消", "AbortError")); };
        const timer = window.setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, 800);
        signal?.addEventListener("abort", stop, { once: true });
      });
      const result = await request<{ jobs: AudioEditJob[] }>(fileApi("/media/edit/jobs", file.key) + `?ids=${job.id}`, { signal });
      if (!result.jobs[0]) throw new Error("保存任务已结束，请重新读取文件信息");
      job = result.jobs[0];
    }
    if (job.state !== "done") throw new Error(job.detail || "音频信息保存失败");
    return await audioEditSaved(file.key, (job.result as (FileItem & { asset?: string }) | null)?.asset);
  } catch (reason) {
    if (signal?.aborted) {
      const result = await cancelAudioEdit(file.key, job.id).catch(() => null);
      if (result?.committed) return audioEditSaved(file.key, (job.result as (FileItem & { asset?: string }) | null)?.asset);
    }
    throw reason;
  }
}
export const mediaLookup = (path: string, want: MediaWant, query?: Partial<MediaQueryFields>, providers?: string[], signal?: AbortSignal) =>
  request<MediaLookup>(fileApi("/media/lookup", path), { method: "POST", body: JSON.stringify({ path, want, query, providers }), signal }, 60000);
export const mediaFetchText = (path: string, token: string, signal?: AbortSignal) =>
  request<{ text: string; format: string | null; name: string | null }>(fileApi("/media/fetch", path), { method: "POST", body: JSON.stringify({ path, token }), signal }, 90000);
export const mediaFetchImage = (path: string, token: string, signal?: AbortSignal) =>
  request<Blob>(fileApi("/media/fetch", path), { method: "POST", body: JSON.stringify({ path, token }), signal, cache: "no-store" }, 90000, "blob");
/** 封面候选的小图：由服务器读取，浏览器不直接连接第三方。 */
export const mediaPreviewUrl = (path: string, token: string) => mediaAccess(fileApi("/media/preview", path) + mediaQuery(path, `&token=${encodeURIComponent(token)}`), path);
export const mediaSave = (path: string, token: string, language?: string, overwrite = false) =>
  post<MediaSaved>(fileApi("/media/save", path), { path, token, language: language || undefined, overwrite }, 90000);
/** 文件内嵌的封面原图（没有时 404）。 */
export const embeddedCover = (path: string, etag: string, signal?: AbortSignal, background = false) =>
  request<Blob>(fileApi("/media/cover", path) + mediaQuery(path, `&etag=${encodeURIComponent(etag)}${background ? "&cover_read=1" : ""}`), { signal, cache: "no-store" }, background ? 120000 : 60000, "blob");
const mediaText = async (url: string, signal?: AbortSignal) => (await request<Blob>(url, { signal, cache: "no-store" }, 60000, "blob")).text();
export const embeddedLyrics = (path: string, etag: string, signal?: AbortSignal) =>
  mediaText(fileApi("/media/lyrics", path) + mediaQuery(path, `&etag=${encodeURIComponent(etag)}`), signal);
/** 播放器的歌词与字幕：已保存的元数据资源优先；音乐没有保存歌词时回退到文件内置的歌词（同目录文件只在编辑框中手动导入）。
 *  服务器不提取视频容器里的字幕轨。 */
export async function mediaAssets(file: Pick<FileItem, "key" | "etag">, signal: AbortSignal): Promise<PreviewAssetList> {
  // 媒体信息读不出来（如空文件）时仍加载已保存的资源，只是没有内置数据可回退。
  const info = await mediaInfo(file.key, signal).catch(reason => { if (signal.aborted) throw reason; return null; });
  return mediaAssetList(file, info, await previewAssets(file.key, signal));
}
type AssetRead = NonNullable<PreviewAsset["read"]>;
/** 由媒体信息与已保存的资源组成播放器的附件列表。text 可包装每项正文的读取（本机缓存的副本先读本机）：
 *  key 标识正文（saved:编号、lyrics），version 为它的版本（资源 ETag 或文件 ETag）。 */
export function mediaAssetList(file: Pick<FileItem, "key" | "etag">, info: MediaInfo | null, saved: PreviewAsset[],
  text: (key: string, version: string, read: AssetRead) => AssetRead = (_key, _version, read) => read): PreviewAssetList {
  const assets = saved.map(asset => ({ ...asset, read: text(`saved:${asset.id}`, asset.etag, abort => mediaAssetText(file.key, asset.id!, abort)) }));
  const embedded: PreviewAsset[] = [];
  if (info && info.etag === file.etag) {
    if (info.kind === "audio" && info.embedded_lyrics) embedded.push({ path: `embedded:lyrics:${file.key}`, name: "内置歌词", kind: "lyrics", language: null, size: 0, etag: info.etag,
      source: "embedded", synced: info.embedded_lyrics.synced, read: text("lyrics", info.etag, abort => embeddedLyrics(file.key, info.etag, abort)) });
  }
  return { assets: [...assets, ...embedded], tags: info };
}
export async function publicObjectAssets(token: string, access: string | null, signal: AbortSignal): Promise<PreviewAssetList> {
  const base = `/api/public/v1/objects/${encodeURIComponent(token)}`;
  const params = access ? `access=${encodeURIComponent(access)}` : "";
  const result = await request<PreviewAssetList>(`${base}/preview-assets?${params}`, { signal });
  return { ...result, assets: result.assets.map(asset => ({ ...asset, read: (abort: AbortSignal) => mediaText(`${base}/asset?${params}&id=${encodeURIComponent(asset.id!)}`, abort) })) };
}
export const publicPreviewAssets = async (token: string, path: string, access?: string | null, signal?: AbortSignal) => {
  const params = new URLSearchParams({ path });
  if (access) params.set("access", access);
  const assets = await request<PreviewAsset[]>(`/api/public/v1/folders/${encodeURIComponent(token)}/preview-assets?${params}`, { signal });
  return assets.map(asset => ({ ...asset, read: (abort: AbortSignal) => mediaText(`/api/public/v1/folders/${encodeURIComponent(token)}/asset?${params}&id=${encodeURIComponent(asset.id!)}`, abort) }));
};
/** 搜索文件；prefix 为文件夹时只搜它及其子文件夹（关键词匹配文件夹之下的相对路径），空为整个空间。 */
export const searchFiles = (query: string, cursor = "", publicOnly = false, limit = 100, root = "", kind: KindFilter = "", signal?: AbortSignal, prefix = "") =>
  request<ListPage>(`${fileApi("/search", root)}?limit=${limit}&q=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}&public=${publicOnly ? "1" : "0"}${kind ? `&kind=${encodeURIComponent(kind)}` : ""}${prefix ? `&prefix=${encodeURIComponent(prefix)}` : ""}`, { signal });
/** 跨文件夹浏览：相册、影视、音乐与书籍只展示符合收录规则的普通文件；recent 保持所有最近文件。 */
export type LibraryView = "recent" | "photos" | "videos" | "music" | "books";
export type LibraryCollection = "included" | "excluded" | "all";
export type LibraryPolicy = "auto" | "include" | "exclude";
export const LIBRARY_UPDATED_EVENT = "tessera:library-updated";
export const announceLibraryUpdated = () => window.dispatchEvent(new Event(LIBRARY_UPDATED_EVENT));
export type LibraryPolicyInfo = { path: string; policy: LibraryPolicy; effective: LibraryPolicy; inherited_from: string | null;
  directory: boolean; count?: number; category?: Exclude<LibraryView, "recent"> | null; included?: boolean; requires_include?: boolean };
export const libraryPolicy = (path: string, signal?: AbortSignal) =>
  request<LibraryPolicyInfo>(`/api/user/v1/library/policy?${new URLSearchParams({ path })}`, { signal });
export const setLibraryPolicy = async (paths: string[], policy: LibraryPolicy) => {
  const result = await request<{ updated: number }>("/api/user/v1/library/policy", { method: "POST", body: JSON.stringify({ paths, policy }) });
  announceLibraryUpdated();
  return result;
};
export const libraryRules = (signal?: AbortSignal) =>
  request<{ folders: { path: string; policy: LibraryPolicy }[]; limit: number }>("/api/user/v1/library/rules", { signal });
export type LibraryItem = FileItem & { taken_at?: number; library?: { policy: LibraryPolicy; effective: LibraryPolicy; included: boolean } };
/** 跨设备续播（服务端 progress.py）：position／total 视频与音频为秒，PDF 为页码，EPUB 为章节；age 是多少秒以前记下的。 */
export type ProgressItem = { etag: string; position: number; total: number; age: number };
export type UnfinishedItem = LibraryItem & { progress: { position: number; total: number; at: number } };
export const viewProgress = (etag: string, signal?: AbortSignal) => request<{ position: number; total: number; age: number }>(`/api/user/v1/progress?etag=${encodeURIComponent(etag)}`, { signal });
export const saveViewProgress = (items: ProgressItem[]) => post<{ saved: number }>("/api/user/v1/progress", { items });
export const unfinished = (view: LibraryView, signal?: AbortSignal) =>
  request<{ objects: UnfinishedItem[] }>(`/api/user/v1/progress/unfinished?view=${view}`, { signal }).then(value => value.objects);
/** 媒体库的一页文件：q 按相对路径（音乐另含歌名、艺人、专辑）筛选；folder 给出时只列这个文件夹直接包含的文件（"" 为根目录）；
 * album 只用于音乐，列出这张专辑的歌曲（"" 为没有专辑的歌曲）。 */
export const library = (view: LibraryView, options: { cursor?: string; limit?: number; q?: string; folder?: string; album?: string; collection?: LibraryCollection } = {}, signal?: AbortSignal) => {
  const params = new URLSearchParams({ view, limit: String(options.limit ?? 100), cursor: options.cursor ?? "" });
  if (options.q) params.set("q", options.q);
  if (options.folder !== undefined) params.set("folder", options.folder);
  if (options.album !== undefined) params.set("album", options.album);
  if (options.collection) params.set("collection", options.collection);
  return request<{ objects: LibraryItem[]; next_cursor: string | null }>(`/api/user/v1/library?${params}`, { signal });
};
export type LibraryFolder = { path: string; count: number; size: number; latest: number; samples: LibraryItem[] };
/** 相册、影视与书籍按文件夹分组（按最近时间倒序），每组带最多 4 个样本用作封面。 */
/** 分组接口按段返回：total 为全部分组数，files 为全部文件数，next 为下一段的 offset。 */
/** snapshot：续取下一段时带上，各段取自同一份汇总，期间有文件写入也不漏不重。旧版服务器没有。 */
/** restarted：续取用的快照已经失效，这一页是从头开始的最新内容，要替换已显示的，不能接在后面。 */
type GroupPage = { total: number; files: number; next: number | null; snapshot?: string; restarted?: boolean };
export const libraryFolders = (view: "photos" | "videos" | "books", signal?: AbortSignal, collection: LibraryCollection = "included", offset = 0, limit = 120, snapshot = "") =>
  request<{ folders: LibraryFolder[] } & GroupPage>(`/api/user/v1/library/folders?${new URLSearchParams({ view, collection, offset: String(offset), limit: String(limit), ...(snapshot ? { snapshot } : {}) })}`, { signal });
/** 一张专辑：标签里专辑名相同的歌曲（不区分艺人）；album 为 "" 的一项是没有专辑的歌曲。samples 按曲目号排在最前的 4 首。 */
export type LibraryAlbum = { album: string; count: number; size: number; duration: number; latest: number; artist: string | null; year: string | null; samples: LibraryItem[] };
export const libraryAlbums = (signal?: AbortSignal, collection: LibraryCollection = "included", offset = 0, limit = 120, snapshot = "") =>
  request<{ albums: LibraryAlbum[]; /** 没有专辑的歌曲，按所在文件夹分组，排在全部专辑之后。 */ folders: LibraryFolder[]; total_albums: number; loose_files: number } & GroupPage>(`/api/user/v1/library/albums?${new URLSearchParams({ collection, offset: String(offset), limit: String(limit), ...(snapshot ? { snapshot } : {}) })}`, { signal });
/** Telegram 交互机器人（用户）：available 为管理员已启用；link 是当前账号绑定的私聊与它的设置（保存位置、下载提醒）。 */
export type TelegramLink = { tg_username: string | null; tg_name: string | null; folder: string; effective_folder: string; folder_follows_inbox: boolean; notify: boolean; created_at: number };
export type TelegramStatus = { available: boolean; bot_username: string | null; assistant: boolean; link: TelegramLink | null };
export const telegramStatus = (signal?: AbortSignal) => request<TelegramStatus>("/api/user/v1/telegram", { signal });
/** 一次性绑定链接（t.me/<机器人>?start=…），10 分钟内有效、只能用一次。 */
export const telegramLinkCode = () => post<{ code: string; url: string; expires_at: number }>("/api/user/v1/telegram/link", {});
export const updateTelegram = (change: { folder?: string | null; notify?: boolean }) => post<TelegramStatus>("/api/user/v1/telegram", change);
export const unlinkTelegram = () => post<TelegramStatus>("/api/user/v1/telegram/unlink", {});
/** Telegram 交互机器人（管理员）：token 只写不读。 */
export type InteractionBotStatus = { configured: boolean; enabled: boolean; username: string | null; name: string | null; bot_id: number | null;
  linked_users: number; running: boolean; last_error: string | null; last_poll_at: number | null;
  /** 当前使用的 Bot API 地址（空为官方）；api_url_source：console 控制台设置、startup 启动参数、default 默认官方。 */
  api_url: string; api_url_source: "console" | "startup" | "default"; default_api_url: string;
  /** 自建服务的文件目录（Tessera 容器内的挂载路径）、能否读取与所在磁盘剩余空间；file_limit 是机器人能接收的单个文件上限。 */
  files_dir: string; files_dir_ready: boolean; files_dir_free: number | null; file_limit: number; import_concurrency: number };
export const adminTelegramBot = (signal?: AbortSignal) => request<InteractionBotStatus>("/api/admin/v1/telegram-bot", { signal });
export const saveAdminTelegramBot = (change: { token?: string; enabled?: boolean; api_url?: string; files_dir?: string }) => post<InteractionBotStatus>("/api/admin/v1/telegram-bot", change, 30000);
export const deleteAdminTelegramBot = () => post<InteractionBotStatus>("/api/admin/v1/telegram-bot/delete", {});
/** 加上或去掉星标（普通空间里的文件，一次最多 1000 个）；changed 是实际改动的数量。 */
export const setStarred = (paths: string[], starred: boolean) => post<{ changed: number; starred: boolean }>("/api/user/v1/star", { paths, starred });
/** 星标视图：最近加星标的在前；q 按相对路径、kind 按类型筛选。 */
export const starredFiles = (options: { cursor?: string; limit?: number; q?: string; kind?: KindFilter } = {}, signal?: AbortSignal) => {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100), cursor: options.cursor ?? "" });
  if (options.q) params.set("q", options.q);
  if (options.kind) params.set("kind", options.kind);
  return request<{ objects: FileItem[]; next_cursor: string | null }>(`/api/user/v1/starred?${params}`, { signal });
};
/** 音乐歌单：count、duration 只计当前能播放的歌曲（回收站里的不算）；samples 是排在最前的 4 首（封面拼图）。 */
export type Playlist = { id: number; name: string; count: number; duration: number; created_at: number; updated_at: number; samples: LibraryItem[]; shared?: boolean };
/** 歌单分享：download、save 是分享者勾选的「允许下载」「允许保存到自己的文件」，默认关闭。 */
export type PlaylistShare = { token: string; shared_at: number; expires_at: number | null; has_password: boolean; download: boolean; save: boolean };
export type PlaylistInfo = Pick<Playlist, "id" | "name" | "created_at" | "updated_at"> & { share?: PlaylistShare | null };
export const playlists = (signal?: AbortSignal) => request<{ playlists: Playlist[]; limit: { playlists: number; items: number } }>("/api/user/v1/playlists", { signal });
/** 一页歌曲（按歌单顺序）；游标是上一页最后一首的位置。 */
export const playlistItems = (id: number, cursor = "", limit = 500, signal?: AbortSignal) =>
  request<{ playlist: PlaylistInfo; objects: LibraryItem[]; next_cursor: string | null }>(`/api/user/v1/playlists/${id}?${new URLSearchParams({ cursor, limit: String(limit) })}`, { signal });
export const createPlaylist = (name: string, paths: string[] = []) => post<PlaylistInfo>("/api/user/v1/playlists", { name, paths });
/** 改名、追加（已在歌单里的不重复）、移除，或把一首歌移到 before 之前（null 为末尾）。 */
export const updatePlaylist = (id: number, change: { name?: string; add?: string[]; remove?: string[]; move?: { path: string; before: string | null } }) =>
  post<PlaylistInfo & { added?: number; removed?: number }>(`/api/user/v1/playlists/${id}`, change);
/** 开启、修改或关闭歌单分享；password 为空字符串或 null 时取消密码，不给出时不变。 */
export const sharePlaylist = (id: number, options: { enabled: boolean; expires_at?: number | null; password?: string | null; download?: boolean; save?: boolean }) =>
  post<{ share: PlaylistShare | null }>(`/api/user/v1/playlists/${id}/share`, options);
export const playlistShareUrl = (token: string) => `${userSiteOrigin()}/m/${encodeURIComponent(token)}`;
/** 访客看到的分享歌单：歌曲只有编号、文件名与标签信息，不含存放路径。 */
export type PublicPlaylistItem = Omit<FileItem, "key"> & { id: string; name: string };
export type PublicPlaylist = { token: string; password_required: true } | { token: string; password_required: false; name: string; shared_at: number; updated_at: number;
  expires_at: number | null; download: boolean; save: boolean; items: PublicPlaylistItem[]; duration: number; sharer: PublicSharer | null };
const playlistBase = (token: string) => `/api/public/v1/playlists/${encodeURIComponent(token)}`;
const withAccess = (url: string, access?: string | null, extra = "") => {
  const params = [access ? `access=${encodeURIComponent(access)}` : "", extra].filter(Boolean).join("&");
  return params ? `${url}?${params}` : url;
};
export const publicPlaylist = (token: string, access?: string | null, signal?: AbortSignal) => request<PublicPlaylist>(withAccess(playlistBase(token), access), { signal });
export const unlockPublicPlaylist = (token: string, password: string) => post<{ access: string; expires_at: number }>(`${playlistBase(token)}/unlock`, { password });
export const publicPlaylistContent = (token: string, item: string, access?: string | null, download = false) =>
  withAccess(`${playlistBase(token)}/items/${item}/content`, access, download ? "download=1" : "");
export const publicPlaylistAssets = (token: string, item: string, access?: string | null, signal?: AbortSignal) =>
  request<PreviewAsset[]>(withAccess(`${playlistBase(token)}/items/${item}/assets`, access), { signal });
/** 歌词附件：asset.path 是「歌曲编号/序号」。 */
export const publicPlaylistAsset = (token: string, path: string, access?: string | null) => {
  const [item, index] = path.split("/");
  return withAccess(`${playlistBase(token)}/items/${item}/assets/${index}`, access);
};
export const publicPlaylistAvatar = (token: string, sharer: PublicSharer, access?: string | null) => sharer.avatar_version
  ? withAccess(`${playlistBase(token)}/avatar`, access, `v=${sharer.avatar_version}`) : undefined;
export const playlistShareStatus = (token: string) => request<{ own: boolean }>(`/api/user/v1/playlist-shares/${encodeURIComponent(token)}/status`);
export const savePlaylistShare = (token: string, destination: string, access: string | null, items?: string[]) =>
  post<{ saved: number; items: string[] }>(`/api/user/v1/playlist-shares/${encodeURIComponent(token)}/save`, { destination, access, ...(items ? { items } : {}) }, 120000);
export const deletePlaylist = (id: number) => post<void>(`/api/user/v1/playlists/${id}/delete`, {});
/** 这些文件已在哪些歌单里（「添加到歌单」标出已添加的）。 */
export const playlistsContaining = (paths: string[]) => post<{ playlists: Record<string, number[]> }>("/api/user/v1/playlists/containing", { paths });
/** 目录统计（含子文件夹）：数量、总大小、按类型分组（与 KIND_FILTERS 同组，另有 other）、最大的文件。 */
export type FolderStats = { prefix: string; files: number; folders: number; bytes: number; direct_files: number; direct_folders: number;
  kinds: { kind: KindName | "other"; count: number; bytes: number }[]; largest: { key: string; size: number; content_type: string | null }[]; latest_modified: number | null };
export const folderStats = (prefix: string, signal?: AbortSignal) => request<FolderStats>(`${fileApi("/stats", prefix)}?prefix=${encodeURIComponent(prefix)}`, { signal });
export const listFolders = (prefix: string, cursor: string | null = null, signal?: AbortSignal) => request<{ folders: string[]; next_cursor: string | null }>(
  `${fileApi("/folders", prefix)}?limit=50&prefix=${encodeURIComponent(prefix)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { signal });
/** 文本编辑保存：覆盖原文件。默认带打开时的 ETag 作 If-Match，文件已在别处修改时返回 409 version_conflict；force 时不带条件直接覆盖。 */
export const saveTextFile = (file: FileItem, data: Uint8Array, force = false) => request<FileItem>(`${fileApi("/files", file.key)}?path=${encodeURIComponent(file.key)}`, {
  method: "PUT", body: new Blob([data as BlobPart], { type: file.content_type || "text/plain" }),
  headers: { "Content-Type": file.content_type || "text/plain", ...(force ? {} : { "If-Match": `"${file.etag}"` }) },
}, 120000);
/** 新建一个空的文本文件（Markdown、TXT 等），返回文件信息；调用前用 checkFiles 确认没有同名文件。 */
export const createTextFile = (path: string, contentType: string) => request<FileItem>(`${fileApi("/files", path)}?path=${encodeURIComponent(path)}`, {
  method: "PUT", body: new Blob([], { type: contentType }), headers: { "Content-Type": contentType },
});
/** 图片编辑保存：etag 不为空时只覆盖仍是这个版本的原文件（否则 409 version_conflict），为空时写入新文件。 */
export const saveImageFile = (path: string, blob: Blob, etag?: string) => request<FileItem>(`${fileApi("/files", path)}?path=${encodeURIComponent(path)}`, {
  method: "PUT", body: blob, headers: { "Content-Type": blob.type || "application/octet-stream", ...(etag ? { "If-Match": `"${etag}"` } : {}) },
}, 10 * 60000);
/** 单个文件的当前元数据（最新 ETag、大小与修改时间）。 */
export const fileInfo = (path: string, signal?: AbortSignal) => request<FileItem>(`${fileApi("/files/info", path)}?path=${encodeURIComponent(path)}`, { signal });
/** 侧栏收藏的文件夹（完整键，私密文件夹以 .tgdrive/private/ 开头）；missing 表示文件夹已不存在。 */
/** locked：私密收藏且当前会话未解锁（仍显示，点击后先解锁）。 */
export type Favorite = { path: string; icon: string | null; private: boolean; locked?: boolean; missing: boolean };
export const favorites = (signal?: AbortSignal) => request<{ items: Favorite[]; limit: number }>("/api/user/v1/favorites", { signal });
/** 整体保存收藏的顺序与图标（icon 为 null 表示默认文件夹图标）。 */
/** 各账号选定的「保存两份」文件夹；只在管理员按文件夹开放时可以设置。 */
export type ReplicaFolders = { enabled: boolean; mode: "all" | "folders"; paths: string[]; limit: number };
export const replicaFolders = (signal?: AbortSignal) => request<ReplicaFolders>("/api/user/v1/replica-folders", { signal });
export const setReplicaFolder = (path: string, enabled: boolean) => post<ReplicaFolders>("/api/user/v1/replica-folders", { path, enabled });
export const saveFavorites = (items: { path: string; icon: string | null }[]) => request<{ items: Favorite[]; limit: number }>("/api/user/v1/favorites", { method: "PUT", body: JSON.stringify({ items }) });
export type InboxPreference = { path: string | null; available: boolean };
export const getInbox = (signal?: AbortSignal) => request<InboxPreference>("/api/user/v1/inbox", { signal });
/** 登录设备：id 为令牌哈希的前 16 位；last_active_at 只在服务运行期间记录，重启后尚未再用的设备为 null。 */
export type LoginDevice = { id: string; device: string; created_at: number | null; last_active_at: number | null; expires_at: number; remember: boolean; current: boolean };
export const loginDevices = (signal?: AbortSignal) => request<LoginDevice[]>("/api/user/v1/sessions", { signal });
export const revokeLoginDevice = (id: string) => post<void>(`/api/user/v1/sessions/${encodeURIComponent(id)}/revoke`, {});
export const revokeOtherLoginDevices = () => post<{ revoked: number }>("/api/user/v1/sessions/revoke-others", {});
export const setInbox = (path: string | null) => post<InboxPreference>("/api/user/v1/inbox", { path });
export type MediaSize = { width: number; height: number };
/** 分辨率文字，如「4032 × 3024」。 */
export const formatDimensions = (size: MediaSize) => `${size.width} × ${size.height}`;
/** 记录图片／视频的显示尺寸（只写入仍是这个版本的文件）。 */
export const setMediaSize = (file: Pick<FileItem, "key" | "etag">, size: MediaSize) =>
  post<{ saved: boolean }>(fileApi("/media/size", file.key), { path: file.key, etag: file.etag, width: size.width, height: size.height });
/** 支持在线解压的单包：ZIP、7z、RAR、TAR 系列及单个 .gz／.bz2／.xz。 */
export const ARCHIVE_NAME = /\.(zip|7z|rar|tar|tgz|tbz2?|txz|tar\.(?:gz|bz2|xz)|gz|bz2|xz)$/i;
/** 共同名称包含目录。旧式 RAR 的 .rar 既可能是普通包，也可能是分卷首卷。 */
export function archiveVolumeName(path: string) {
  const sevenZip = /^(.*\.7z)\.([0-9]{3,})$/i.exec(path);
  if (sevenZip) return { base: sevenZip[1], style: "7z", first: sevenZip[2] === "001", part: true };
  const numbered = /^(.*)\.part([0-9]+)\.rar$/i.exec(path);
  if (numbered) return { base: `${numbered[1]}.rar`, style: "rar-numbered", first: Number(numbered[2]) === 1, part: true };
  const legacy = /^(.*)\.(rar|[r-z][0-9]{2})$/i.exec(path);
  if (legacy) {
    const first = legacy[2].toLowerCase() === "rar";
    return { base: `${legacy[1]}.rar`, style: "rar-legacy", first, part: !first };
  }
  return null;
}
export type ArchiveInfo = {
  format: string; size: number; room: number | null; listable: boolean; encrypted: boolean; encryption?: "aes" | "zipcrypto" | null;
  files: number | null; total_bytes: number | null; entries: { name: string; size: number; dir: boolean }[];
  unsafe?: number; unsupported?: number; single_root?: string | null; single_name?: string | null;
  password_ok?: boolean; conflicts?: number; conflict_bytes?: number; /** 保存位置已有同名文件的条目，最多 5000 个。旧版服务器不返回。 */ conflict_names?: string[];
};
export type ArchiveConflict = "rename" | "skip" | "overwrite";
export type ArchiveJob = {
  /** extract 为解压，compress 为在线压缩（archive 是生成的压缩包，format 为 deflate／store）。 */
  id: string; kind: "extract" | "compress"; private: boolean; archive: string; destination: string; format: string; conflict: ArchiveConflict; keep_archive: boolean;
  /** 只解压了选中的部分文件（这时压缩包总是保留）。 */ partial?: boolean;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  total_files: number | null; total_bytes: number | null; archive_size: number; read_bytes: number;
  done_files: number; done_bytes: number; skipped: number; renamed: number; failed: number; failures: { name: string; error: string }[];
  current: string; error: string; password_error?: boolean; staging?: boolean; archive_removed: boolean; created_at: number; finished_at: number | null;
  checkpoint_at?: number | null; can_retry?: boolean;
};
export type ArchiveRelaunch = { paths?: string[]; name?: string; volumes?: string[] };
export const inspectArchive = (path: string, options: { destination?: string; password?: string; volumes?: string[] } = {}) =>
  post<ArchiveInfo>(fileApi("/archive/inspect", path), { path, ...options }, 60000);
/** entries：只解压这些条目（browseArchive 的 index）；不传表示整个压缩包。 */
export const extractArchive = (path: string, options: { destination: string; password?: string; conflict: ArchiveConflict; keep_archive: boolean; entries?: number[]; volumes?: string[] }, signal?: AbortSignal) =>
  request<ArchiveJob>(fileApi("/archive/extract", path), { method: "POST", body: JSON.stringify({ path, ...options }), signal }, 60000);
const archiveJobsPath = (privateJobs: boolean) => `/api/user/v1${privateJobs ? "/private" : ""}/archive/jobs`;
export const archiveJobs = (ids: string[], privateJobs = false, signal?: AbortSignal) =>
  request<{ jobs: ArchiveJob[] }>(`${archiveJobsPath(privateJobs)}?ids=${ids.map(encodeURIComponent).join(",")}`, { signal });
export const listArchiveJobs = (privateJobs = false, signal?: AbortSignal) =>
  request<{ jobs: ArchiveJob[] }>(archiveJobsPath(privateJobs), { signal });
export const cancelArchiveJob = (id: string, privateJob = false, signal?: AbortSignal) =>
  request<ArchiveJob>(`${archiveJobsPath(privateJob)}/${encodeURIComponent(id)}/cancel`, { method: "POST", signal });
export const prepareArchiveRelaunch = (id: string, privateJob = false, signal?: AbortSignal) =>
  request<ArchiveRelaunch>(`${archiveJobsPath(privateJob)}/${encodeURIComponent(id)}/retry`, { signal });
/** ZIP 列出全部条目，其他格式返回 listable=false。单个 ZIP 条目按 index 边读边解压。 */
export type ArchiveEntry = { index: number; name: string; dir: boolean; size: number; compressed: number; /** 打包时的本地时间（年-月-日 时:分），不带时区。 */ modified: string | null; encrypted: boolean; supported: boolean };
export const browseArchive = (path: string, signal?: AbortSignal) =>
  request<{ format: string; size: number; etag: string; listable: boolean; entries: ArchiveEntry[] }>(fileApi("/archive/browse", path), { method: "POST", body: JSON.stringify({ path }), signal }, 60000);
export const archiveEntryUrl = (path: string, index: number, etag: string, download = false) =>
  mediaAccess(`${fileApi("/archive/entry", path)}?path=${encodeURIComponent(path)}&index=${index}&etag=${encodeURIComponent(etag)}${download ? "&download=1" : ""}`, path);
/** 在线压缩：把选中的文件与文件夹打包成 ZIP 保存到网盘；默认放在第一项所在的文件夹，同名时自动改名。 */
export const compressFiles = (paths: string[], options: { name: string; destination?: string; compression: "deflate" | "store" }, signal?: AbortSignal) =>
  request<ArchiveJob>(fileApi("/archive/compress", paths[0]), { method: "POST", body: JSON.stringify({ paths, ...options }), signal }, 60000);
export const FILE_UPDATED_EVENT = "tessera:file-updated";
/** 文件在预览里被保存或刷新到新版本后广播：预览宿主更新窗口里的文件，文件页刷新所在目录。 */
export const announceFileUpdated = (file: FileItem) => window.dispatchEvent(new CustomEvent<FileItem>(FILE_UPDATED_EVENT, { detail: file }));
/** 文件改了名（编辑信息里改名）：列表把原来那一项换成新文件。也会发出 FILE_UPDATED_EVENT，只认新路径的列表随之刷新。 */
export const FILE_RENAMED_EVENT = "tessera:file-renamed";
export const announceFileRenamed = (from: string, file: FileItem) => {
  window.dispatchEvent(new CustomEvent<{ from: string; file: FileItem }>(FILE_RENAMED_EVENT, { detail: { from, file } }));
  announceFileUpdated(file);
};
export const checkFiles = (paths: string[]) => post<{ paths: string[] }>(fileApi("/files/check", paths[0]), { paths });
export const makeFolder = (path: string) => post<FileItem>(fileApi("/folders", path), { path });
/** 移动冲突策略：rename 保留两者（自动编号），skip 跳过同名文件，overwrite 覆盖目标。 */
export type MoveConflict = "rename" | "skip" | "overwrite";
/** 他人的分享：own 表示是否为当前账号自己的分享（是则不显示保存按钮）。 */
export const shareStatus = (token: string) => request<{ own: boolean }>(`/api/user/v1/shares/${encodeURIComponent(token)}/status`);
/** 把分享保存到自己的文件：引用同一份加密数据，立即完成并计入自己的容量；paths 为分享文件夹内的相对路径，省略时保存整个分享。 */
export const saveShare = (token: string, destination: string, access: string | null, paths?: string[]) =>
  post<{ saved: number; bytes: number; items: string[] }>(`/api/user/v1/shares/${encodeURIComponent(token)}/save`, { destination, access, ...(paths ? { paths } : {}) });
export const moveFile = (from: string, to: string, conflict: MoveConflict = "skip") => post<{ moved: number; skipped: number }>(fileApi("/move", from), { from, to, conflict });
/** to：移动后的实际位置（同名冲突改名后可能与请求不同）；merged：文件夹并入了已存在的同名文件夹。 */
export type MoveItemResult = { from: string; moved?: number; skipped?: number; error?: string; to?: string | null; merged?: boolean };
/** 服务端一次最多移动的项数（ObjectService.MOVE_BATCH_LIMIT）。 */
export const MOVE_BATCH_LIMIT = 1000;
/** 批量移动：同一事务内依次执行，每项单独返回结果；所有条目须同在普通区域或同在私密空间。 */
export const moveFiles = (items: { from: string; to: string }[], conflict: MoveConflict = "skip") =>
  post<{ moved: number; skipped: number; results: MoveItemResult[] }>(fileApi("/move", items[0]?.from ?? ""), { items, conflict });
export type VersionedMove = { from: string; to: string; etag: string };
export const moveChecked = (items: VersionedMove[]) =>
  post<{ results: MoveItemResult[] }>("/api/user/v1/move-checked", { items });
export const copyChecked = (item: VersionedMove) =>
  post<{ saved: boolean }>("/api/user/v1/copy-checked", { items: [item] });
export type ShareOptions = { expires_at?: number | null; password?: string | null; browse?: boolean };
export const setPublic = (paths: string[], isPublic: boolean, options: ShareOptions = {}) => post<{ objects: FileItem[] }>("/api/user/v1/public", { paths, public: isPublic, ...options });

/* ---------- 回收站 ---------- */
export type TrashItem = { id: string; path: string; is_folder: boolean; size: number; item_count: number; deleted_at: number; purge_at: number };
export const listTrashPage = (cursor: string | null, limit = 100, root = "", signal?: AbortSignal, original?: string) => request<{ items: TrashItem[]; total: number; total_size: number; retention_days: number; next_cursor: string | null }>(
  `${fileApi("/trash", root)}?limit=${limit}${original ? `&original=${encodeURIComponent(original)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { signal });
export const moveToTrash = (paths: string[]) => post<{ items: { id: string; path: string }[] }>(fileApi("/trash", paths[0]), { paths });
export const restoreTrash = (ids: string[], root = "") => post<{ restored: { id: string; path: string }[] }>(fileApi("/trash/restore", root), { ids });
export const purgeTrash = (ids: string[] | "all", root = "") => post<{ purged: number }>(fileApi("/trash/purge", root), ids === "all" ? { all: true } : { ids });

/* ---------- 缩略图 ---------- */
export type ThumbnailVariant = "thumb" | "grid" | "poster";
/** 所需规格缺失时依次退回（与服务端 THUMBNAIL_FALLBACK 一致）：网格图与封面互为替代，最后用小图。 */
const THUMBNAIL_FALLBACK: Record<ThumbnailVariant, ThumbnailVariant[]> = { thumb: ["thumb"], grid: ["grid", "poster", "thumb"], poster: ["poster", "grid", "thumb"] };
/** 缩略图地址只由路径、规格与内容版本组成（私密空间也不带解锁令牌，服务端按登录会话的私密授权校验），
 * 浏览器据此长期缓存；删除、覆盖或重新生成后版本变化，地址随之变化。 */
/** 缩略图地址按内容版本（ETag）标识，不含路径：文件移动或改名后浏览器缓存仍然有效；路径只用来区分私密空间接口。 */
export const thumbnailUrl = (path: string, etag: string, version: string, variant: ThumbnailVariant = "thumb") =>
  `${fileApi("/thumbnail", path)}?etag=${encodeURIComponent(etag)}&variant=${variant}&v=${encodeURIComponent(version)}${thumbnailBucketId !== null ? `&bucket_id=${thumbnailBucketId}` : ""}`;
export type ThumbnailClaim = { etag?: string; ticket?: string };
export const setThumbnail = (path: string, data: string, variant: ThumbnailVariant = "thumb", claim: ThumbnailClaim = {}) => post<void>(fileApi("/thumbnail", path), { path, data, variant, ...claim });
export const setThumbnailGroup = (path: string, data: { thumb: string; grid?: string; poster?: string }, claim: ThumbnailClaim) =>
  post<void>(fileApi("/thumbnail", path), { path, data, variant: "set", ...claim });
export const markNoThumbnail = (path: string, claim: ThumbnailClaim = {}) => post<void>(fileApi("/thumbnail", path), { path, variant: "none", ...claim });
/** custom：用户指定的缩略图（上传图片、图片地址、播放器当前画面），适用于任何文件并优先于自动生成。 */
/** takeover：用户手动生成时接管别处正在进行的自动生成（不接管自定义封面），旧服务器忽略这个字段。 */
export const claimThumbnail = (file: Pick<FileItem, "key" | "etag">, force = false, custom = false, takeover = false) => post<{ token: string | null; expires_in?: number; reason?: "exists" | "unsupported" }>(fileApi("/thumbnail/claim", file.key), { path: file.key, etag: file.etag, force, ...(custom ? { custom } : {}), ...(takeover ? { takeover } : {}) });
export const releaseThumbnail = (file: Pick<FileItem, "key" | "etag">, ticket: string, variants?: string[]) => post<void>(fileApi("/thumbnail/release", file.key), { path: file.key, etag: file.etag, ticket, ...(variants ? { variants } : {}) });
export const renewThumbnail = (file: Pick<FileItem, "key" | "etag">, ticket: string) => post<{ token: string; expires_in: number }>(fileApi("/thumbnail/claim", file.key), { path: file.key, etag: file.etag, ticket });
export type ThumbnailState = Pick<FileItem, "etag" | "size" | "modified_at" | "has_thumbnail" | "thumbnails" | "thumbnail_versions" | "thumbnail_status"> & { content_type?: string | null };
/** 只查询所列文件的 ETag 与缩略图状态（最多 200 个）；不存在或无权访问的路径不在结果中。 */
export const thumbnailStatus = (paths: string[], signal?: AbortSignal) => request<{ files: Record<string, ThumbnailState> }>(fileApi("/thumbnail/status", paths[0]),
  { method: "POST", body: JSON.stringify({ paths }), signal });
/** 网页上传并发：由管理员在「下载与资源」配置。 */
export const uploadConfig = () => request<{ part_concurrency: number; file_concurrency: number; read_concurrency?: number; cache_concurrency?: number; diagnostics?: boolean }>("/api/user/v1/upload-config");
let diagnosticsFlag: { value: Promise<boolean>; at: number } | null = null;
/** 管理员是否开放本机缓存与离线下载的诊断弹窗（「下载与资源」设置，默认开启）；1 分钟内复用结果。 */
export function diagnosticsEnabled(): Promise<boolean> {
  if (!diagnosticsFlag || Date.now() - diagnosticsFlag.at > 60_000) {
    const value = uploadConfig().then(config => config.diagnostics !== false, () => false);
    diagnosticsFlag = { value, at: Date.now() };
  }
  return diagnosticsFlag.value;
}
/** 自定义缩略图：读取用户填写的图片地址（由服务器经受控出站客户端读取，只返回受支持的图片）。 */
export const fetchThumbnailImage = (file: Pick<FileItem, "key">, url: string, signal?: AbortSignal) =>
  request<Blob>(fileApi("/thumbnail/fetch", file.key), { method: "POST", body: JSON.stringify({ url }), signal, cache: "no-store" }, 45000, "blob");
type ThumbnailFile = Pick<FileItem, "key" | "etag" | "thumbnails" | "has_thumbnail" | "thumbnail_versions">;
/** 实际回退规格、像素上限与缓存版本；预览占位和封面地址共用同一套规格判断。 */
export function thumbnailSpec(file: ThumbnailFile, variant: ThumbnailVariant) {
  const resolved = THUMBNAIL_FALLBACK[variant].find(item => item === "thumb" || file.thumbnails?.includes(item)) ?? "thumb";
  const revision = file.thumbnail_versions?.[resolved];
  return { variant: resolved, maxEdge: resolved === "poster" ? 960 : resolved === "grid" ? 640 : 160, version: `${file.etag}.${resolved}${revision ? `.${revision}` : ""}` };
}
/** 返回所需规格的缩略图地址；网格图或封面尚未生成时按退回顺序复用已有的规格。 */
export function fileThumbnail(file: ThumbnailFile, variant: ThumbnailVariant = "thumb") {
  if (!file.thumbnails?.includes("thumb") && !file.has_thumbnail) return undefined;
  // 小图地址不受 poster 的生成或状态顺序影响，目录四宫格、文件列表和预览头部共用缓存。
  const spec = thumbnailSpec(file, variant);
  return thumbnailUrl(file.key, file.etag, spec.version, spec.variant);
}
/** 公开分享里文件的缩略图：在 /p/ 地址上加 thumbnail 参数，沿用分享的权限。 */
export const publicThumbnail = (contentUrl: string, variant: ThumbnailVariant = "thumb") =>
  `${contentUrl}${contentUrl.includes("?") ? "&" : "?"}thumbnail=${variant}`;
export const publicFolderDownload = (token: string) => `/api/public/v1/folders/${encodeURIComponent(token)}/download`;
/** 内容地址绑定版本；本机缓存用同版本的原始大小校验条目，避免把缺失的响应长度当成空文件。 */
export function versionedContentUrl(url: string, etag: string, size?: number, preview = false) {
  if (!etag) return url;
  const [path, query = ""] = url.split("?");
  const params = new URLSearchParams(query); params.set("v", etag);
  if (path === "/api/user/v1/content" && thumbnailBucketId !== null) params.set("bucket_id", String(thumbnailBucketId));
  if (/^\/api\/user\/v1\/(?:private\/)?content$/.test(path)) {
    if (size !== undefined && Number.isSafeInteger(size) && size >= 0) params.set("size", String(size));
    if (preview) params.set("preview", "1");
  }
  return `${path}?${params}`;
}

/* ---------- 可续传的分段上传 ---------- */
export type UploadState = { upload_id: string; path: string; completed: boolean; parts: { part_no: number; size: number; etag: string }[] };
export type InstantResult = ({ hit: true } & FileItem) | { hit: false };
/** 秒传：存储桶里已有内容相同的文件时直接引用；未命中返回 { hit: false }，调用方再走普通上传。 */
/** 秒传预检：授权范围内有没有大小相同的文件；没有就不可能秒传，可以跳过计算完整指纹。 */
export const instantProbe = (path: string, size: number) => post<{ candidates: boolean }>(fileApi("/files/instant/probe", path), { path, size });
export const instantUpload = (path: string, size: number, fingerprint: string, contentType: string, isPublic?: boolean) =>
  post<InstantResult>(fileApi("/files/instant", path), { path, size, fingerprint, content_type: contentType || undefined, ...(isPublic === undefined ? {} : { public: isPublic }) });
export const createUpload = (path: string, contentType: string) => post<{ upload_id: string; part_size: number }>(fileApi("/uploads", path), { path, content_type: contentType });
export const getUpload = (id: string, path = "") => request<UploadState>(fileApi(`/uploads/${id}`, path));
export const completeUpload = (id: string, parts: [number, string][], isPublic?: boolean, path = "") => post<FileItem>(fileApi(`/uploads/${id}/complete`, path), { parts, ...(isPublic === undefined ? {} : { public: isPublic }) }, 15 * 60000);
export const abortUpload = (id: string, path = "") => request<void>(fileApi(`/uploads/${id}`, path), { method: "DELETE" });
export const listPublicPage = (cursor: string | null = null, limit = 100, signal?: AbortSignal) => request<{ objects: FileItem[]; total: number; next_cursor: string | null; folder_sizes?: Record<string, number>; folder_previews?: Record<string, FileItem[]> }>(
  `/api/user/v1/public?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { signal });
/** 打包下载所选文件与文件夹（递归）；文件夹路径以 / 结尾。 */
export const archiveUrl = (paths: string[]) => mediaAccess(`${fileApi("/archive", paths[0] ?? "")}?${paths.map(path => `path=${encodeURIComponent(path)}`).join("&")}`, paths[0] ?? "");
export const contentUrl = (path: string, download = false) => mediaAccess(`${fileApi("/content", path)}?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`, path);

export type UploadProgress = { loaded: number; total: number; percent: number };
/** 用 XHR 上传一个请求体以获得进度；文件体直接流向服务端，不在前端复制。返回的 abort 可取消该请求。 */
function xhrPut<T>(url: string, body: Blob, contentType: string, onProgress: (progress: UploadProgress) => void,
  guestHeaders?: Record<string, string>): { promise: Promise<T>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const access = url.startsWith("/api/user/v1/private/") ? privateAccess : "";
  let timer: number | undefined;
  let timedOut = false;
  const touch = () => { window.clearTimeout(timer); timer = window.setTimeout(() => { timedOut = true; xhr.abort(); }, 5 * 60000); };
  const promise = new Promise<T>((resolve, reject) => {
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", contentType);
    if (guestHeaders) {
      for (const [name, value] of Object.entries(guestHeaders)) xhr.setRequestHeader(name, value);
    } else {
      xhr.withCredentials = true;
      if (csrfToken) xhr.setRequestHeader("X-CSRF-Token", csrfToken);
      if (access) xhr.setRequestHeader("X-Private-Access", access);
    }
    xhr.onprogress = touch;
    xhr.upload.onprogress = event => {
      touch();
      const total = event.lengthComputable ? event.total : body.size;
      onProgress({ loaded: event.loaded, total, percent: total ? Math.min(100, event.loaded / total * 100) : 0 });
    };
    xhr.onerror = () => reject(new ApiError("网络连接中断，请重试", 0, "network_error"));
    xhr.onabort = () => reject(new ApiError(timedOut ? "上传长时间无响应，请重试" : "已取消上传", 0, timedOut ? "request_timeout" : "upload_aborted"));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress({ loaded: body.size, total: body.size, percent: 100 });
        try { resolve(JSON.parse(xhr.responseText) as T); } catch { reject(new ApiError("上传结果无法识别，请刷新页面确认文件是否已保存", xhr.status, "invalid_response")); }
        return;
      }
      let message = `上传失败（${xhr.status}）`; let code = "upload_failed";
      try { const parsed = JSON.parse(xhr.responseText); message = parsed.error?.message ? friendlyServerMessage(parsed.error.message, xhr.status) : message; code = parsed.error?.code ?? code; } catch { /* 保留状态码 */ }
      if (!guestHeaders && xhr.status === 401) window.dispatchEvent(new CustomEvent("tgdrive:session-expired"));
      if (!guestHeaders && code === "private_locked") window.dispatchEvent(new CustomEvent("tessera:private-locked", { detail: access }));
      reject(new ApiError(message, xhr.status, code));
    };
    touch();
    xhr.send(body);
  });
  return { promise: promise.finally(() => window.clearTimeout(timer)), abort: () => xhr.abort() };
}

export function uploadFileWithProgress(path: string, file: File, options: { isPublic?: boolean; onProgress: (progress: UploadProgress) => void }): { promise: Promise<FileItem>; abort: () => void } {
  const publicParam = options.isPublic === undefined ? "" : `&public=${options.isPublic ? "1" : "0"}`;
  return xhrPut<FileItem>(`${fileApi("/files", path)}?path=${encodeURIComponent(path)}${publicParam}`, file, file.type || "application/octet-stream", options.onProgress);
}

/** 文件助手对话附件：保存在系统区，不出现在我的文件（docs/assistant-design.md §22.5）。 */
export type AssistantAttachment = { id: string; name: string; size: number; content_type: string | null; image: boolean; conversation_id?: string | null };
export function uploadAttachmentWithProgress(file: File, name: string, onProgress: (progress: UploadProgress) => void) {
  return xhrPut<AssistantAttachment>(`/api/user/v1/assistant/attachments?name=${encodeURIComponent(name)}`, file, file.type || "application/octet-stream", onProgress);
}

export function uploadPartWithProgress(uploadId: string, partNo: number, blob: Blob, onProgress: (progress: UploadProgress) => void, path = "") {
  return xhrPut<{ part_no: number; size: number; etag: string }>(fileApi(`/uploads/${uploadId}/parts/${partNo}`, path), blob, "application/octet-stream", onProgress);
}

/* ---------- 扫码投递 ---------- */

export type FileDropStatus = { expires_at: number | null; kinds: KindName[] };
export type FileDrop = FileDropStatus & { id: string; token: string; path: string; file_count: number };
const USER_FILE_DROPS = "/api/user/v1/file-drops";
const PUBLIC_FILE_DROP = "/api/public/v1/file-drops";
export const listFileDrops = (path: string, signal?: AbortSignal) => request<{ items: FileDrop[] }>(`${USER_FILE_DROPS}?path=${encodeURIComponent(path)}`, { signal, cache: "no-store" });
export const createFileDrop = (path: string, ttl_seconds: number | null, kinds: KindName[]) => post<FileDrop>(USER_FILE_DROPS, { path, ttl_seconds, kinds });
export const revokeFileDrop = (id: string) => post<unknown>(`${USER_FILE_DROPS}/${encodeURIComponent(id)}/revoke`);
export const getFileDrop = (token: string, signal?: AbortSignal) => request<FileDropStatus>(PUBLIC_FILE_DROP, {
  signal, credentials: "omit", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
});
export const uploadToFileDrop = (token: string, id: string, file: File, onProgress: (progress: UploadProgress) => void) =>
  xhrPut<{ name: string }>(PUBLIC_FILE_DROP, file, "application/octet-stream", onProgress,
    { Authorization: `Bearer ${token}`, "X-Upload-Id": id, "X-Upload-Name": encodeURIComponent(file.name) });

/** 已用空间分项：我的文件、回收站、私密空间、助手附件与缩略图（网格图和预览封面；列表小图不计入）。 */
export type StorageUsage = { total: number; quota_bytes: number | null; files: number; trash: number; private: number; assistant: number; thumbnails?: number; media?: number };
export const storageUsage = (signal?: AbortSignal) => request<StorageUsage>("/api/user/v1/usage", { signal });

/* ---------- 用户客户端密钥 ---------- */

export type ClientPage = { clients: AdminClient[]; total: number; next_cursor: number | null };
export const userClientsPage = (cursor: string | null) => request<ClientPage>(`/api/user/v1/clients?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
/** perms 为 ro 时只能读取；prefix 只允许访问一个文件夹，省略为全部文件。 */
export const createUserClient = (name: string, perms: "ro" | "rw" = "rw", prefix = "") => post<CreatedClient>("/api/user/v1/clients", { name, perms, prefix });
export const disableUserKey = (accessKeyId: string) => post<void>("/api/user/v1/client-keys/disable", { access_key_id: accessKeyId });
/** 永久删除：立即失效，无法恢复。 */
export const deleteUserKey = (accessKeyId: string) => post<void>("/api/user/v1/client-keys/delete", { access_key_id: accessKeyId });

/* ---------- 公开分享 ---------- */

export async function loadPublicConfig() {
  const config = await request<SiteConfig>("/api/public/v1/config");
  setSiteConfig(config);
  return config;
}
export const publicSharerAvatar = (token: string, sharer: PublicSharer, access?: string | null) => sharer.avatar_version
  ? `/api/public/v1/objects/${encodeURIComponent(token)}/avatar?v=${sharer.avatar_version}${access ? `&access=${encodeURIComponent(access)}` : ""}` : undefined;
export const publicObject = (token: string, access?: string | null, signal?: AbortSignal) => request<PublicObject>(`/api/public/v1/objects/${encodeURIComponent(token)}${access ? `?access=${encodeURIComponent(access)}` : ""}`, { signal });
export const publicFolderList = (token: string, path: string, access: string | null, kind: KindFilter, signal: AbortSignal, onProgress?: (count: number) => void) => {
  const params = new URLSearchParams({ path, stream: "1" });
  if (kind) params.set("kind", kind);
  if (access) params.set("access", access);
  const result: PublicFolderPage = { path, name: "", next_cursor: null, folders: [], files: [] };
  return request<PublicFolderPage>(`/api/public/v1/folders/${encodeURIComponent(token)}/list?${params}`, { signal }, 30000, directoryReader(result, batch => {
    result.name = batch.name;
    result.path = batch.path;
    result.files.push(...batch.files);
    result.folders.push(...batch.folders);
    return result.files.length + result.folders.length;
  }, onProgress));
};
/** 分享文件夹中某个文件的地址：/p/<令牌>/<相对路径>。 */
export const publicFolderFile = (token: string, path: string, download = false, access?: string | null) => {
  const params = new URLSearchParams();
  if (download) params.set("download", "1");
  if (access) params.set("access", access);
  const query = params.toString();
  return `/p/${encodeURIComponent(token)}/${path.split("/").map(encodeURIComponent).join("/")}${query ? `?${query}` : ""}`;
};
export const unlockShare = (token: string, password: string) => post<{ access: string; expires_at: number }>(`/api/public/v1/objects/${encodeURIComponent(token)}/unlock`, { password });
export const publicPath = (token: string, name: string, download = false, access?: string | null) => {
  const params = new URLSearchParams();
  if (download) params.set("download", "1");
  if (access) params.set("access", access);
  const query = params.toString();
  return `/p/${encodeURIComponent(token)}/${encodeURIComponent(name)}${query ? `?${query}` : ""}`;
};

/* ---------- 管理端 ---------- */

export const adminSettings = (signal?: AbortSignal) => request<SystemSettings>("/api/admin/v1/settings", { signal });
export const adminResources = () => request<ResourceSettings>("/api/admin/v1/resources");
export const updateAdminResources = (values: ResourceConfig) => post<ResourceSettings>("/api/admin/v1/resources", values);
/** ids：只读取这些任务（最多 100 个，托盘跟踪用）；limit 为每页数量（最多 100）。 */
/** 离线下载列表的排序：只开放添加时间与大小（按名称排序会在私密空间锁定时暴露隐藏名称的先后）。 */
export type DownloadSort = "new" | "old" | "large" | "small";
export async function listDownloads(cursor: string | null, status: string, signal?: AbortSignal, query = "", options: { ids?: number[]; limit?: number; sort?: DownloadSort; counts?: boolean; fileType?: string } = {}) {
  const params = new URLSearchParams({ limit: String(options.limit ?? 50), cursor: cursor ?? "", status });
  if (query) params.set("q", query);
  if (options.sort && options.sort !== "new") params.set("sort", options.sort);
  if (options.counts) params.set("counts", "1");
  if (options.fileType) params.set("file_type", options.fileType);
  if (options.ids) params.set("ids", options.ids.join(","));
  const suffix = `?${params}`;
  if (privateAccess) {
    try { return await request<DownloadPage>(`/api/user/v1/private/downloads${suffix}`, { signal }); }
    catch (reason) { if (!(reason instanceof ApiError) || reason.code !== "private_locked") throw reason; }
  }
  return request<DownloadPage>(`/api/user/v1/downloads${suffix}`, { signal });
}
export const parseDownloads = (input: string, signal?: AbortSignal, download_type: "auto" | "http" | "hls" | "x" | "youtube" = "auto", cookies = "") => request<{ candidates: DownloadCandidate[] }>("/api/user/v1/downloads/parse", { method: "POST", body: JSON.stringify({ input, download_type, cookies }), signal }, 180000);
/**
 * 资源抓取脚本转交的解析结果：地址 #import=<base64url(JSON)>。片段不会发给服务器；票据加密、绑定账号且 30 分钟过期。
 * 读取后立即从地址栏和历史记录中移除。
 */
export const MAX_DOWNLOAD_ITEMS = 1000;
export type DownloadImport = { candidates: DownloadCandidate[]; private: boolean; destination: string; error?: string };
export function takeDownloadImport(): DownloadImport | null {
  const match = /^#import=([A-Za-z0-9_-]+)$/.exec(window.location.hash);
  if (!match) return null;
  window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  try {
    const bytes = Uint8Array.from(atob(match[1].replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes)) as { candidates?: Partial<DownloadCandidate>[]; private?: unknown; destination?: unknown };
    // 脚本可能只带部分展示字段，缺省值与普通解析结果一致。
    const candidates: DownloadCandidate[] = Array.isArray(value.candidates) ? value.candidates.filter(item => item && typeof item.ticket === "string" && typeof item.name === "string")
      .map(item => ({ group: "", source_host: "", method: "GET", kind: "http", size: null, variant: null, warnings: [], header_names: [], body_bytes: 0, ...item,
        folder: typeof item.folder === "string" && item.folder && !item.folder.startsWith("/") && !item.folder.startsWith(".tgdrive") ? item.folder : undefined } as DownloadCandidate)) : [];
    if (!candidates.length) return null;
    // 私密目标只接受私密前缀下的相对目录；普通目标不能指向私密空间或回收站。
    const destination = typeof value.destination === "string" ? value.destination.replace(/^\/+/, "") : "";
    const error = candidates.length > MAX_DOWNLOAD_ITEMS ? `一次最多导入 ${MAX_DOWNLOAD_ITEMS} 个文件，请回到来源页面分批发送。` : undefined;
    return { candidates: error ? [] : candidates, error, private: value.private === true,
      destination: value.private === true ? PRIVATE_PREFIX : destination.startsWith(".tgdrive/") ? "" : destination };
  } catch { return null; }
}
export const createDownloads = (items: { ticket: string; name: string; folder?: string }[], destination: string, requireInbox = false) =>
  post<{ tasks: DownloadTask[] }>(`/api/user/v1${isPrivatePath(destination) ? "/private" : ""}/downloads`,
    { items, destination, ...(requireInbox ? { require_inbox: true } : {}) });
/** 最近一次新建离线任务的保存位置（服务端按账号记录）；私密路径只在当前会话已解锁时返回。 */
export type DownloadDestination = { area: "normal" | "private"; normal: string; private: string | null; inbox?: InboxPreference };
export const lastDownloadDestination = (signal?: AbortSignal) => request<DownloadDestination>(`/api/user/v1${privateAccess ? "/private" : ""}/downloads/destination`, { signal });
/** 为刚创建的任务提交缩略图：浏览器缩放好的各规格（base64，不含 data: 前缀）。任务完成后设为文件的缩略图。 */
export const setDownloadCover = (id: number, images: Record<string, string>, privateTask = false) =>
  post<{ applied: boolean }>(`${downloadRoute(privateTask)}/${id}/cover`, { images });
/** 一次删除全部已完成或失败的任务（服务端分批处理，任务很多时可能要一会儿）。 */
export const clearDownloads = (status: "completed" | "failed") => post<{ removed: number }>("/api/user/v1/downloads/clear", { status }, 10 * 60_000);
export const controlDownload = (id: number, action: "stop" | "resume" | "restart" | "delete" | "update", item?: { ticket: string }, privateTask = false) => {
  const usePrivate = privateTask && Boolean(privateAccess);
  return post<DownloadTask | undefined>(`/api/user/v1${usePrivate ? "/private" : ""}/downloads/${id}/${action}`, { item });
};
const downloadRoute = (privateTask: boolean) => `/api/user/v1${privateTask && privateAccess ? "/private" : ""}/downloads`;
/** 「更新下载参数」回填用的完整链接与请求参数（仅任务所有者；私密任务需已解锁）。 */
export const downloadSource = (id: number, privateTask = false) => request<DownloadSource>(`${downloadRoute(privateTask)}/${id}/source`);
/** 下载诊断：运行中任务的来源连接与存储写入（见 offline/diagnostics.py）；时间都是距现在或持续的秒数。 */
export type DownloadConnection = { id: number; range: string; phase: "connecting" | "receiving" | "done" | "failed" | "cancelled"; status: number | null;
  received: number; size: number | null; elapsed: number; wait: number | null; first_byte: boolean; idle: number | null; error: string };
export type DownloadWrite = { part: number; size: number; elapsed: number; done: boolean; error: string };
export type DownloadDiagnosis = { running: boolean; status: DownloadStatus; connections_limit: number; single: boolean; upload_slots: { active: number; limit: number };
  phase?: "starting" | "http" | "parallel" | "single" | "fragmented" | "hls" | "platform"; elapsed?: number;
  totals?: { requests: number; failed: number; writes: number; written: number };
  connections?: DownloadConnection[]; recent?: DownloadConnection[]; writes?: DownloadWrite[]; recent_writes?: DownloadWrite[] };
export const downloadDiagnosis = (id: number) => request<DownloadDiagnosis>(`/api/user/v1/downloads/${id}/diagnose`);
export const batchDownloads = (action: "stop" | "resume" | "delete", ids: number[], privateTasks = false) =>
  post<{ done: number; skipped: number }>(`${downloadRoute(privateTasks)}/batch`, { action, ids });
/** 更改未完成任务的保存目录（文件名不变，正在下载的不中断）；已完成的任务计入 skipped。私密任务只能改到私密目录。 */
export const moveDownloads = (ids: number[], destination: string, privateTasks = false) =>
  post<{ moved: number; skipped: number; tasks: DownloadTask[] }>(`${downloadRoute(privateTasks)}/move`, { ids, destination });
/** 立即下载需要让出的任务：victim 是将被暂停并放回排队的任务（进度最小），waiting 表示没有可让出的任务、会排在最前等待空位。 */
export type DownloadNowPlan = { victim: Pick<DownloadTask, "id" | "key" | "private" | "kind" | "platform" | "size" | "received" | "duration" | "processed_seconds"> | null; waiting: boolean };
export const downloadNowPlan = (id: number, privateTask = false) => request<DownloadNowPlan>(`${downloadRoute(privateTask)}/${id}/now`);
export const downloadNow = (id: number, privateTask = false) => post<DownloadNowPlan & { task: DownloadTask }>(`${downloadRoute(privateTask)}/${id}/now`, {});
export const updateAdminSettings = async (values: Partial<Record<keyof SystemSettings, string>>) => {
  const result = await post<SystemSettings>("/api/admin/v1/settings", values);
  setSiteConfig({ public_base_url: result.public_base_url.effective, s3_endpoint: result.s3_endpoint.effective });
  return result;
};
export type AuditEvent = { id: number; ts: number; actor_type: "admin" | "user" | "key"; actor: string | null; action: string; label: string; target: string | null; ip: string | null; ok: boolean; detail: Record<string, unknown> | null };
export const adminAudit = (options: { cursor?: number | null; failedOnly?: boolean } = {}) => {
  const params = new URLSearchParams({ limit: "30" });
  if (options.cursor) params.set("cursor", String(options.cursor));
  if (options.failedOnly) params.set("failed", "1");
  return request<{ events: AuditEvent[]; next_cursor: number | null }>(`/api/admin/v1/audit?${params}`);
};
export const deleteAuditEvent = (id: number) => post<{ deleted: number }>(`/api/admin/v1/audit/${id}/delete`);
export const clearAudit = (confirm: string) => post<{ deleted: number }>("/api/admin/v1/audit/clear", { confirm });
export const adminStatus = () => request<SystemStatus>("/api/admin/v1/status");
export const adminVersion = (signal?: AbortSignal) => request<{ version: string }>("/api/admin/v1/version", { signal });
export const adminSetup = (passphrase: string, username: string, password: string, nickname = "") => post<{ user_id: number; username: string }>("/api/admin/v1/setup", { passphrase, username, password, nickname });
export const adminUnlock = (passphrase: string) => post<SystemStatus>("/api/admin/v1/unlock", { passphrase });
export const adminLock = () => post<void>("/api/admin/v1/lock");
export type AccountSummary = { total: number; active: number; user_total: number; used_bytes: number; top_users: Account[]; near_quota: Account[] };
export const adminUserSummary = (signal?: AbortSignal) => request<AccountSummary>("/api/admin/v1/users/summary", { signal });
export const adminUsersPage = (cursor: string | null, q = "", status = "") => request<{ users: Account[]; total: number; next_cursor: number | null }>(
  `/api/admin/v1/users?limit=50&q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
export const createAdminUser = (username: string, password: string, quotaBytes: number | null, nickname = "") => post<{ id: number; username: string; bucket_id: number; quota_bytes: number | null }>("/api/admin/v1/users", { username, password, quota_bytes: quotaBytes, nickname });
export const setAdminUserStatus = (id: number, status: "active" | "disabled") => post<void>(`/api/admin/v1/users/${id}/status`, { status });
export const resetAdminUserPassword = (id: number, password: string) => post<void>(`/api/admin/v1/users/${id}/password`, { password });
export const deleteAdminUser = (id: number, confirm: string) => post<{ username: string; deleted_objects: number }>(`/api/admin/v1/users/${id}/delete`, { confirm });
export const changePassphrase = (oldPassphrase: string, newPassphrase: string) => post<{ key_version: number; rewrapped_files: number }>("/api/admin/v1/passphrase", { old_passphrase: oldPassphrase, new_passphrase: newPassphrase }, 15 * 60000);
export type MaintenanceTask = { at: number; error?: string; [key: string]: unknown };
export type BackupHealth = { last_success_at: number | null; last_attempt_at: number | null; last_attempt_status: "succeeded" | "failed" | null; overdue: boolean };
export type AdminHealth = {
  local_backup: BackupHealth;
  telegram_backup: BackupHealth & { enabled: boolean };
  scrub: { enabled: boolean; last_at: number | null; failed: boolean; bad: number; overdue: boolean };
  gc: { pending: number; paused: number; actionable: number };
  resources: { pressure: string | null } | null;
};
export const adminHealth = (signal?: AbortSignal) => request<AdminHealth>("/api/admin/v1/health", { signal });
export type GcFailure = { reason: string; count: number; dead?: number; label: string; hint: string };
export type GcReport = { processed: number; deleted: number; failed: number; dead: number; delete_forbidden?: number };
export type MaintenanceStatus = { gc_pending: number; gc_dead: number; gc_failures?: GcFailure[]; cleanup?: MaintenanceTask; gc?: MaintenanceTask & Partial<GcReport>; scrub?: MaintenanceTask; backup?: MaintenanceTask; trash?: MaintenanceTask };
export const maintenanceStatus = () => request<MaintenanceStatus>("/api/admin/v1/maintenance/status");
export const runCleanup = () => post<{ aborted_uploads: number; stale_blobs: number; expired_upload_records: number }>("/api/admin/v1/maintenance/cleanup");
export const retryDeadGc = () => post<{ requeued: number }>("/api/admin/v1/maintenance/gc/retry");
export type Backup = { name: string; size: number; created_at: number; remote?: { name: string; parts: number; channel: string }; remote_error?: string };
export type BackupSettings = { keep: number };
export const listBackups = () => request<Backup[]>("/api/admin/v1/backups");
export const backupSettings = () => request<BackupSettings>("/api/admin/v1/backups/settings");
export const configureBackups = (keep: number) => post<BackupSettings>("/api/admin/v1/backups/settings", { keep }, 15 * 60000);
export const deleteBackup = (name: string) => post<{ name: string }>("/api/admin/v1/backups/delete", { name }, 15 * 60000);
export const createBackup = () => post<Backup>("/api/admin/v1/backups", undefined, 15 * 60000);
export type RemoteBackupStatus = { enabled: boolean; channel: string; keep: number; /** 备份 Bot 的用户名（不含 @），未配置为 null */ bot: string | null; has_token: boolean; uploaded: { name: string; size: number; uploaded_at: number; parts: number; channel: string }[] };
export const remoteBackupSettings = () => request<RemoteBackupStatus>("/api/admin/v1/backups/remote");
/** token 留空表示沿用已保存的备份 Bot；启用时服务端会向 Telegram 预检 Bot 与频道权限。 */
export const configureRemoteBackup = (values: { enabled: boolean; channel: string; keep: number; token?: string }) => post<RemoteBackupStatus>("/api/admin/v1/backups/remote", values, 60000);
export const backupUrl = (name: string) => `/api/admin/v1/backups/${encodeURIComponent(name)}`;
export const setAdminUserQuota = (id: number, quotaBytes: number | null) => post<void>(`/api/admin/v1/users/${id}/quota`, { quota_bytes: quotaBytes });
export const adminClientsPage = (cursor: string | null) => request<ClientPage>(`/api/admin/v1/clients?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
export const deleteAdminClient = (id: number) => post<void>(`/api/admin/v1/clients/${id}/delete`);
export const setAdminClientStatus = (id: number, status: "active" | "disabled") => post<void>(`/api/admin/v1/clients/${id}/status`, { status });
export const adminBots = (signal?: AbortSignal) => request<BotConfig[]>("/api/admin/v1/bots", { signal });
export const createAdminBot = (name: string, token: string, channelId: string) => post<BotConfig>("/api/admin/v1/bots", { name, token, channel_id: channelId });
export const checkAdminBot = (id: number) => post<{ id: number; ok: boolean; status: string }>(`/api/admin/v1/bots/${id}/check`);
export const reclaimStatus = (id: number) => request<{ chunks: number; gc: number; replicas?: number }>(`/api/admin/v1/bots/${id}/reclaim`);
export const reclaimBot = (id: number, limit = 200) => post<{ reclaimed: number; failed: number; rebound_gc: number; remaining: number; errors: { reason: string; count: number }[] }>(`/api/admin/v1/bots/${id}/reclaim`, { limit }, 15 * 60000);
/** 双频道副本：total／copied 是分片数（copied 只计确实在两个频道的），bytes 是需要两份的加密容量，unreadable 是读不出来又没有第二份的分片；
 * together 两份在同一个频道，unverified 频道还没有核实；paused 是暂时不可用、稍后重试的通道。 */
export type ReplicaStatus = { enabled: boolean; mode: "all" | "folders"; channels: number; total: number; copied: number; bytes: number; pending_bytes: number; state: string; error: string | null; unreadable: number;
  together: number; unverified: number; unverified_channels: number; last_copied_at: number | null; checked_at: number | null; /** read：读不了，保存在那里的分片暂停复制；write：写不了，暂时不用来保存第二份；both：都不行。 */ paused: { name: string; action: "read" | "write" | "both"; reason: string; retry_at: number }[] };
/** 只有一份的文件数量，按账号；管理员看不到文件名。 */
export type ReplicaAccount = { username: string; files: number; bytes: number; unreadable: number };
export const replicaAccounts = async () => (await request<{ accounts: ReplicaAccount[] }>("/api/admin/v1/replicas/accounts")).accounts;
export const replicaStatus = () => request<ReplicaStatus>("/api/admin/v1/replicas");
export const saveReplicas = (enabled: boolean, mode: ReplicaStatus["mode"]) => post<ReplicaStatus>("/api/admin/v1/replicas", { enabled, mode });
export const setAdminBotStatus = (id: number, status: "active" | "disabled") => post<void>(`/api/admin/v1/bots/${id}/status`, { status });
export type AdminObjectSummary = { total: number; public_total: number };
export const adminObjectSummary = (signal?: AbortSignal) => request<AdminObjectSummary>("/api/admin/v1/objects/summary", { signal });
export const runAdminGc = (limit = 100) => post<GcReport>("/api/admin/v1/maintenance/gc", { limit }, 15 * 60000);
export const runAdminScrub = (limit = 100, deep = false) => post<{ checked: number; wrapped: boolean; bad: { blob_uuid: string; chunks: [number, number][] }[] }>("/api/admin/v1/maintenance/scrub", { limit, deep }, 15 * 60000);

/* ---------- 站点地址 ---------- */

/* 管理员在「系统设置」中配置的对外地址；未配置时按当前站点推断。 */
let siteConfig: SiteConfig = { public_base_url: null, s3_endpoint: null };
export function setSiteConfig(config: Partial<SiteConfig>) {
  siteConfig = { public_base_url: config.public_base_url ?? null, s3_endpoint: config.s3_endpoint ?? null };
}

/** 页面所在的地址不是站点地址时（桌面端经固定虚拟地址 https://tessera.localhost 加载，docs/desktop-client-design.md §7.2），
 * 由外壳在启动时设置服务器的真实地址；分享链接、S3 地址与助手的客户端环境都据此推断。 */
let siteOriginOverride: string | null = null;
export function setDetectedSiteOrigin(origin: string | null) { siteOriginOverride = origin; }
/** 推断的用户站点地址：用户端、控制台和 API 在同一个站点下，直接取当前站点。 */
export function detectedSiteOrigin() {
  return siteOriginOverride ?? window.location.origin;
}
export function detectedS3Endpoint() {
  const { hostname } = new URL(detectedSiteOrigin());
  return hostname === "127.0.0.1" || hostname === "localhost" ? "http://s3.localhost:8000" : null;
}
/** 公开访问地址：分享链接与 HTTP API 都以它为基础。 */
export function userSiteOrigin() {
  return siteConfig.public_base_url || detectedSiteOrigin();
}
/** S3 Endpoint；未配置且无法推断时返回 null，由界面提示管理员配置。 */
export function s3Endpoint() {
  return siteConfig.s3_endpoint || detectedS3Endpoint();
}
export function publicLinks(token: string, name: string, base?: string | null) {
  const root = (base || userSiteOrigin()).replace(/\/$/, "");
  return { page: `${root}/s/${encodeURIComponent(token)}`, direct: `${root}${publicPath(token, name)}` };
}
export function fileDropLink(token: string) {
  return `${userSiteOrigin().replace(/\/$/, "")}/drop#${encodeURIComponent(token)}`;
}
