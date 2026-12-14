/** 列表小图的会话内复用。只管理虚拟列表已经请求的图，不为网格额外请求一份小图。
 * 私密响应只能在当前解锁期间复用，锁定、换号或退出后释放对象地址并拒收旧请求。 */
const recent = new Map<string, { src: string; bytes: number; until: number }>();
const aliases = new Map<string, { key: string; until: number }>();
const pending = new Map<string, { request: Promise<string>; controller: AbortController; readers: number }>();
let bytes = 0;
const MAX_BYTES = 24 * 1024 * 1024;
const privateUrl = (url: string) => url.startsWith("/api/user/v1/private/");

function drop(url: string) {
  const item = recent.get(url);
  if (!item) return;
  recent.delete(url);
  bytes -= item.bytes;
  URL.revokeObjectURL(item.src);
}

function clear(onlyPrivate: boolean) {
  for (const key of recent.keys()) if (!onlyPrivate || privateUrl(key)) drop(key);
  for (const key of aliases.keys()) if (!onlyPrivate || privateUrl(key)) aliases.delete(key);
  for (const [key, job] of pending) if (!onlyPrivate || privateUrl(key)) {
    pending.delete(key);
    job.controller.abort();
  }
}

if (typeof window !== "undefined") {
  for (const event of ["tessera:logout", "tgdrive:session-expired"]) window.addEventListener(event, () => clear(false));
  window.addEventListener("tessera:private-locked", () => clear(true));
  window.addEventListener("tessera:private-access", event => { if (!(event as CustomEvent).detail) clear(true); });
}

export function recentCover(url?: string) {
  if (!url) return undefined;
  const alias = aliases.get(url);
  const item = recent.get(alias && alias.until > Date.now() ? alias.key : url);
  return item && item.until > Date.now() ? item.src : undefined;
}

async function read(url: string, signal: AbortSignal) {
  const response = await fetch(url, { credentials: "include", signal });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("image/")) throw new Error("封面不可用");
  const blob = await response.blob();
  signal.throwIfAborted();
  if (!blob.size || blob.size > 4 * 1024 * 1024) throw new Error("封面大小不正确");
  // 补图刚完成时列表还没有修订号，使用实际响应的版本与目录列表对齐。
  const params = new URL(url, location.href).searchParams;
  const etag = params.get("etag"), version = params.get("v");
  const validator = response.headers.get("etag")?.replace(/^W\//, "").replace(/^"|"$/g, "");
  const prefix = `${etag}-thumb-`;
  const revision = validator?.startsWith(prefix) ? validator.slice(prefix.length) : "";
  let key = url;
  if (etag && version === `${etag}.thumb` && /^(?:\d+|legacy)$/.test(revision)) {
    params.set("v", `${version}.${revision}`);
    params.delete("local_cover");
    key = url.split("?")[0] + "?" + params;
    aliases.set(url, { key, until: Date.now() + 60_000 });
    if (aliases.size > 600) aliases.delete(aliases.keys().next().value!);
  }
  const previous = recentCover(key);
  if (previous) return previous;
  const until = params.get("v")?.startsWith(`${etag}.thumb.`) ? Infinity : Date.now() + 60_000;
  const src = URL.createObjectURL(blob);
  drop(key);
  recent.set(key, { src, bytes: blob.size, until });
  bytes += blob.size;
  while (recent.size > 600 || bytes > MAX_BYTES) drop(recent.keys().next().value!);
  return src;
}

export function loadCover(url: string) {
  let job = pending.get(url);
  if (!job) {
    const controller = new AbortController();
    const request = read(url, controller.signal).finally(() => {
      if (pending.get(url)?.controller === controller) pending.delete(url);
    });
    job = { request, controller, readers: 0 };
    pending.set(url, job);
  }
  job.readers++;
  const current = job;
  return { request: job.request, release() {
    if (--current.readers === 0 && pending.get(url) === current) {
      pending.delete(url);
      current.controller.abort();
    }
  } };
}
