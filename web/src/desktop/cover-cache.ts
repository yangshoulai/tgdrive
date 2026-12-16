/** 列表和网格封面的会话内复用。只管理虚拟列表已经请求的图，不为网格额外请求一份小图。
 * 私密响应只能在当前解锁期间复用，锁定、换号或退出后释放对象地址并拒收旧请求。 */
type Cover = { src: string; bytes: number; until: number };
const recent = new Map<string, Cover>();
// 高清图淘汰后，列表与网格仍能先绘制同一修订的缩小图。两层合计不超过原有的压缩字节预算。
const previews = new Map<string, Cover>();
const shrinking = new Map<string, WeakRef<HTMLImageElement>>();
let previewBytes = 0, encoding = false;
const aliases = new Map<string, { key: string; until: number }>();
const pending = new Map<string, { request: Promise<string>; controller: AbortController; readers: number }>();
let bytes = 0;
// 只保留压缩后的 Blob，不把整目录的解码像素留在内存里。
const MAX_BYTES = 96 * 1024 * 1024, MAX_ITEMS = 8192;
const PREVIEW_BYTES = 32 * 1024 * 1024, PREVIEW_EDGE = 96;
const MAX_READS = 16;
const waiting = new Set<() => void>();
const visible = new Map<Element, { url: string; start: () => void; near: boolean; observer: IntersectionObserver }>();
// 同一批本机命中常在一帧内同时返回。把首次插入的图片分帧交给浏览器解码，留出输入处理时间。
const paints = new Map<Element, { url: string; show: () => void }>();
let frame = 0;
let inputUntil = 0;
function paint() {
  frame = 0;
  if (paints.size && performance.now() < inputUntil) {
    frame = requestAnimationFrame(paint);
    return;
  }
  let budget = 12;
  for (const [node, item] of paints) {
    paints.delete(node);
    if (!node.isConnected) continue;
    item.show();
    budget -= item.url.includes("variant=grid") ? 3 : 1;
    if (budget <= 0) break;
  }
  if (paints.size) frame = requestAnimationFrame(paint);
}
let listObserver: IntersectionObserver | undefined;
const directoryObservers = new WeakMap<Element, IntersectionObserver>();
let running = 0;
const privateUrl = (url: string) => url.startsWith("/api/user/v1/private/");

function drop(url: string, pool = recent) {
  const item = pool.get(url);
  if (!item) return;
  pool.delete(url);
  bytes -= item.bytes;
  if (pool === previews) previewBytes -= item.bytes;
  URL.revokeObjectURL(item.src);
}

function trim() {
  while (previews.size > MAX_ITEMS || previewBytes > PREVIEW_BYTES) drop(previews.keys().next().value!, previews);
  while (recent.size > MAX_ITEMS || bytes > MAX_BYTES) drop(recent.keys().next().value!);
}

export function coverQueue() { return { reading: running, waiting: waiting.size, painting: paints.size }; }
export function coverMemoryBytes() { return bytes; }

/** 保留当前页面正在使用和等待绘制的封面，不取消读取或清除磁盘副本。 */
export function releaseCoverMemory() {
  const used = new Set(Array.from(document.images, image => image.src));
  const queued = new Set([...paints.values()].map(item => resolveKey(item.url)));
  shrinking.clear();
  for (const pool of [recent, previews]) {
    for (const [url, item] of pool) {
      if (!used.has(item.src) && !queued.has(url) && !pending.has(url)) drop(url, pool);
    }
  }
  for (const [url, item] of aliases) if (!recent.has(item.key) && !previews.has(item.key)) aliases.delete(url);
}

function clear(onlyPrivate: boolean) {
  for (const [node, item] of paints) if (!onlyPrivate || privateUrl(item.url)) paints.delete(node);
  for (const [node, item] of visible) if (!onlyPrivate || privateUrl(item.url)) {
    item.observer.unobserve(node);
    visible.delete(node);
  }
  for (const key of recent.keys()) if (!onlyPrivate || privateUrl(key)) drop(key);
  for (const key of previews.keys()) if (!onlyPrivate || privateUrl(key)) drop(key, previews);
  for (const key of shrinking.keys()) if (!onlyPrivate || privateUrl(key)) shrinking.delete(key);
  for (const key of aliases.keys()) if (!onlyPrivate || privateUrl(key)) aliases.delete(key);
  for (const [key, job] of pending) if (!onlyPrivate || privateUrl(key)) {
    pending.delete(key);
    job.controller.abort();
  }
}

if (typeof window !== "undefined") {
  // 右键按下到菜单定位期间暂缓新增解码，不阻止已有图像显示或原图读取。
  const yieldToMenu = () => { inputUntil = performance.now() + 80; };
  window.addEventListener("pointerdown", event => { if (event.button === 2) yieldToMenu(); }, true);
  window.addEventListener("contextmenu", yieldToMenu, true);
  for (const event of ["tessera:logout", "tgdrive:session-expired"]) window.addEventListener(event, () => clear(false));
  window.addEventListener("tessera:private-locked", () => clear(true));
  window.addEventListener("tessera:private-access", event => { if (!(event as CustomEvent).detail) clear(true); });
}

function resolveKey(url: string) {
  const alias = aliases.get(url);
  return alias && alias.until > Date.now() ? alias.key : url;
}

function lookup(pool: Map<string, Cover>, url?: string) {
  if (!url) return undefined;
  const key = resolveKey(url);
  const item = pool.get(key);
  if (!item || item.until <= Date.now()) return undefined;
  pool.delete(key); pool.set(key, item);
  return item.src;
}

export const recentCover = (url?: string) => lookup(recent, url);
export const compactCover = (url?: string) => lookup(previews, url);

// 仅从已经成功显示的图片取样，不额外下载。每次空闲只画一张，队列不持有卸载行和大图像素。
function shrinkNext() {
  if (encoding || !shrinking.size) return;
  encoding = true;
  window.requestIdleCallback(() => {
    const done = () => { encoding = false; shrinkNext(); };
    const first = shrinking.entries().next().value;
    if (!first || performance.now() < inputUntil) { done(); return; }
    const [key, ref] = first;
    shrinking.delete(key);
    const image = ref.deref(), item = recent.get(key);
    if (!image || !item || item.src !== image.src || previews.has(key)) { done(); return; }
    try {
      const canvas = document.createElement("canvas");
      const edge = Math.min(image.naturalWidth, image.naturalHeight);
      canvas.width = canvas.height = Math.min(PREVIEW_EDGE, edge);
      const ctx = canvas.getContext("2d");
      if (!ctx || !edge) { done(); return; }
      ctx.drawImage(image, (image.naturalWidth - edge) / 2, (image.naturalHeight - edge) / 2, edge, edge, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(blob => {
        // 锁定、退出或同名资源被替换后，旧的编码结果不能重新进入会话。
        if (blob?.size && recent.get(key) === item && !previews.has(key)) {
          previews.set(key, { src: URL.createObjectURL(blob), bytes: blob.size, until: item.until });
          previewBytes += blob.size;
          bytes += blob.size;
          trim();
        }
        done();
      }, "image/webp", 0.76);
    } catch { done(); }
  }, { timeout: 250 });
}

export function rememberPreview(url: string, image: HTMLImageElement) {
  const key = resolveKey(url);
  if (previews.has(key) || shrinking.has(key) || recent.get(key)?.src !== image.src) return;
  if (shrinking.size >= 96) shrinking.delete(shrinking.keys().next().value!);
  shrinking.set(key, new WeakRef(image));
  shrinkNext();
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
  const variant = params.get("variant") ?? "thumb";
  const prefix = `${etag}-${variant}-`;
  const revision = validator?.startsWith(prefix) ? validator.slice(prefix.length) : "";
  let key = url;
  if (etag && version === `${etag}.${variant}` && /^(?:\d+|legacy)$/.test(revision)) {
    params.set("v", `${version}.${revision}`);
    params.delete("local_cover");
    key = url.split("?")[0] + "?" + params;
    aliases.set(url, { key, until: Date.now() + 60_000 });
    if (aliases.size > MAX_ITEMS) aliases.delete(aliases.keys().next().value!);
  }
  const previous = recentCover(key);
  if (previous) return previous;
  const until = params.get("v")?.startsWith(`${etag}.${variant}.`) ? Infinity : Date.now() + 60_000;
  const src = URL.createObjectURL(blob);
  drop(key);
  // 回看时已有的同版占位还在显示，不能在高清图开始解码前撤销它的地址。
  if (until !== Infinity) drop(key, previews);
  recent.set(key, { src, bytes: blob.size, until });
  bytes += blob.size;
  trim();
  return src;
}

function schedule(url: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const cancel = () => { waiting.delete(start); reject(signal.reason); };
    const start = () => {
      waiting.delete(start);
      signal.removeEventListener("abort", cancel);
      running++;
      void read(url, signal).then(resolve, reject).finally(() => {
        running--;
        waiting.values().next().value?.();
      });
    };
    if (running < MAX_READS) start();
    else { waiting.add(start); signal.addEventListener("abort", cancel, { once: true }); }
  });
}

export function loadCover(url: string) {
  let job = pending.get(url);
  if (!job) {
    const controller = new AbortController();
    const request = schedule(url, controller.signal).finally(() => {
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

function createObserver(root: Element | null) {
  let lastBatch = 0;
  return new IntersectionObserver(entries => {
    const batch: Element[] = [];
    for (const entry of entries) {
      const item = visible.get(entry.target);
      if (!item) continue;
      item.near = entry.isIntersecting;
      if (item.near) batch.push(entry.target);
    }
    if (!batch.length) return;
    const startBatch = () => {
      for (const node of batch) {
        const item = visible.get(node);
        if (item?.near) item.start();
      }
    };
    // 首屏立即读。短时间连续进入视口时，略等几帧再看哪些封面仍需加载。
    const now = Date.now();
    if (now - lastBatch < 100) window.setTimeout(startBatch, root ? 32 : 72);
    else startBatch();
    lastBatch = now;
  }, { root, rootMargin: root ? "320px 0px" : "80px 0px" });
}

function observerFor(node: Element) {
  // 以实际滚动区为根，否则中间的 overflow 会先裁掉视口外的格子，预读边距无法生效。
  const root = node.closest?.(".dk-file-browser")?.closest(".dk-content");
  if (!root) return listObserver ??= createObserver(null);
  let observer = directoryObservers.get(root);
  if (!observer) { observer = createObserver(root); directoryObservers.set(root, observer); }
  return observer;
}

// 只给接近可见的单元格排队。快速滚动中跳过的行不触发读取，卸载立即撤销无其他读者的请求。
export function watchCover(node: Element, url: string, loaded: (src: string) => void, failed: () => void) {
  let active = true, job: ReturnType<typeof loadCover> | undefined;
  const observer = observerFor(node);
  const stop = () => { observer.unobserve(node); visible.delete(node); };
  const start = () => {
    stop();
    const hit = recentCover(url);
    if (hit) { loaded(hit); return; }
    job = loadCover(url);
    void job.request.then(src => {
      if (!active) return;
      paints.set(node, { url, show: () => loaded(src) });
      if (!frame) frame = requestAnimationFrame(paint);
    }, reason => {
      if (active && reason?.name !== "AbortError") failed();
    });
  };
  visible.set(node, { url, start, near: false, observer });
  observer.observe(node);
  return () => { active = false; stop(); paints.delete(node); job?.release(); };
}

export const gridCovers = { small: compactCover, lookup: recentCover, watch: watchCover, remember: rememberPreview, forget(url: string) {
  const alias = aliases.get(url);
  if (alias && alias.until > Date.now()) drop(alias.key);
  aliases.delete(url);
  drop(url);
} };
