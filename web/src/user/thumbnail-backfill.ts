/** 补封面：列表里缺封面的图片、视频、音频与书籍（离线下载、Telegram 机器人、访问密钥接口、S3 写入的文件）由浏览器生成并上传。
 * 借用服务端的生成权（/thumbnail/claim）：别的页面或设备正在生成、没有写权限（分享页访客）时直接跳过。
 * 等目录显示后再开始，每次浏览最多处理 200 个，每次只读取一个；页面隐藏时暂停，切换目录时停止。
 * 这个浏览器确定生成不了的（格式不支持、解码失败、找不到合适的画面）在服务器记为「没有封面」，各设备不再读取；
 * 临时故障只在内存短时间退避，不把私密文件名写到磁盘。网页与桌面端共用。 */
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as api from "../api";
import { bookCoverSource, createBookThumbnails, createThumbnails, generateLoadedThumbnails, saveSvgThumbnail, svgThumbnails, thumbnailSource, type ThumbnailResult } from "../thumbnails";

const BATCH = 200, FIRST_DELAY = 900, IMAGE_LIMIT = 64 * 1024 * 1024, SVG_LIMIT = 8 * 1024 * 1024;
const RETRY_LIMIT = 2000;

const identity = (file: Pick<api.FileItem, "key" | "etag">) => `${file.key}\n${file.etag}`;
const retryAfter = new Map<string, number>();
/** 同一个文件连续生成失败（读取超时、解码中断等临时故障）的次数：重试间隔逐级加长，
 *  免得一个读不动的大视频每次浏览都占着生成权和读取名额两分钟。成功或记为没有封面后清零。 */
const failures = new Map<string, number>();
/** 生成过程中失败（取得了生成权）：15 分钟、1 小时、6 小时。 */
const FAILED_STEPS = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
/** 请求出错（网络、保存失败）：30 秒、5 分钟、30 分钟。 */
const ERROR_STEPS = [30_000, 5 * 60_000, 30 * 60_000];
const step = (steps: number[], count: number) => steps[Math.min(count, steps.length - 1)];
if (typeof window !== "undefined") {
  // 清除旧版本写入的路径记录，其中可能包含私密路径。
  try { localStorage.removeItem("tessera:cover-failed"); } catch { /* 存储被禁用 */ }
  for (const event of ["tessera:logout", "tgdrive:session-expired", "tessera:private-locked"]) {
    window.addEventListener(event, () => { retryAfter.clear(); failures.clear(); });
  }
}

type CoverFile = Pick<api.FileItem, "key" | "etag" | "size" | "content_type">;

/** 后台补封面没有完成时的记录（桌面端写进诊断日志）。不含文件名和路径，只有扩展名、类型和大小。
 *  outcome：skipped 服务器没有发放生成权；none 已记为没有封面；failed 这次没生成，之后浏览时重试。 */
export type CoverReport = { outcome: "skipped" | "none" | "failed"; reason: string; kind: string; ext: string; type: string; sizeMiB: number; elapsedMs: number;
  /** 技术细节：截帧停在哪一步、媒体元素状态与文件开头的结构（只有 box 类型和大小）。 */ detail?: string };
let reporter: ((report: CoverReport) => void) | null = null;
/** 网页端不设置；桌面端在入口设置，写入主进程日志。 */
export function setCoverReporter(value: ((report: CoverReport) => void) | null) { reporter = value; }
function reportCover(file: CoverFile, outcome: CoverReport["outcome"], reason: string, started: number, detail = "") {
  if (!reporter) return;
  const source = isSvg(file) ? "svg" : thumbnailSource(file.key, file.content_type, file.size) ?? (bookCoverSource(file.key, file.content_type) ? "book" : "other");
  const ext = /\.([a-z0-9]{1,6})$/i.exec(file.key)?.[1]?.toLowerCase() ?? "";
  // 异常信息里可能带地址或路径，去掉后截短。
  const clean = reason.replace(/\w+:\/\/\S+/g, "<地址>").replace(/(?:[A-Za-z]:)?[\\/][^\s"'，。]*[\\/][^\s"'，。]*/g, "<路径>").slice(0, 160);
  try {
    reporter({ outcome, reason: clean, kind: source, ext, type: (file.content_type || "").split(";", 1)[0].trim().slice(0, 60),
      sizeMiB: Math.round(file.size / 1048576 * 10) / 10, elapsedMs: Math.round(performance.now() - started), ...(detail ? { detail: detail.slice(0, 400) } : {}) });
  } catch { /* 记录失败不影响补封面 */ }
}
const isSvg = (file: CoverFile) => /\.svg$/i.test(file.key) || (file.content_type || "").includes("svg");

/** 需要补封面的文件：还没有封面、没有确定无法生成，且是浏览器能处理的类型。 */
/** 补封面只用到的字段：文件列表项与离线下载任务里的文件都满足。 */
export type BackfillFile = Pick<api.FileItem, "key" | "etag" | "size" | "content_type" | "thumbnails" | "thumbnail_status">;

export function needsCover(file: BackfillFile) {
  if (file.thumbnails?.length || file.thumbnail_status === "unavailable" || file.thumbnail_status === "ready" || file.size <= 0) return false;
  if (isSvg(file)) return file.size <= SVG_LIMIT;
  const source = thumbnailSource(file.key, file.content_type, file.size);
  if (source === "image") return file.size <= IMAGE_LIMIT;
  return Boolean(source) || bookCoverSource(file.key, file.content_type);
}

async function coverBlob(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { credentials: "include", signal });
  if (!response.ok) throw new Error("无法读取封面来源");
  return response.blob();
}

async function produce(file: CoverFile, signal: AbortSignal, background = false, onFailure?: (message: string, permanent?: boolean, detail?: string) => void): Promise<ThumbnailResult> {
  const versioned = api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size);
  // 都标为生成封面的读取，本机缓存与桌面端不保存、不预读整个文件；服务器只把 1（后台补封面）排在前台读取之后，
  // 2（用户手动生成）按前台读取。
  const url = `${versioned}&cover_read=${background ? 1 : 2}`;
  if (isSvg(file)) return svgThumbnails(await coverBlob(url, signal), signal);
  const source = thumbnailSource(file.key, file.content_type, file.size);
  if (!source) return createBookThumbnails(file, signal, background);
  return createThumbnails({ url, size: file.size, signal, onFailure }, source, "smart");
}

/** 为一个文件生成封面并保存（文件助手的「生成封面」卡片与工具共用）。force 覆盖已有封面。
 *  返回保存的规格（含 "none" 表示确定没有封面）；"busy" 表示别处正在生成或已有封面；"failed" 表示浏览器无法生成。 */
export async function generateCover(file: CoverFile, force: boolean, signal?: AbortSignal): Promise<string[] | "busy" | "failed"> {
  if (isSvg(file) && force) {
    const blob = await coverBlob(api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size), signal);
    signal?.throwIfAborted();
    return saveSvgThumbnail(file, blob);
  }
  let result: ThumbnailResult | undefined;
  // 用户手动生成：接管后台补封面（它可能正卡在读取超时），否则会一直显示「正在别处生成」。
  const variants = await generateLoadedThumbnails(file, async claim => (result = await produce(file, claim)), force, signal, true);
  return variants ?? (result === undefined ? "busy" : "failed");
}

/** onSaved 收到保存后的规格（含 "none" 表示确定没有封面），由页面原地更新列表项。 */
export function useThumbnailBackfill<T extends BackfillFile>(files: T[], enabled: boolean, onSaved: (file: T, variants: string[]) => void, scope?: unknown, priority?: T[]) {
  const visible = useRef(priority);
  visible.current = priority;
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const current = useRef(files);
  current.current = files;
  const wake = useRef<() => void>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const attempted = new Set<string>();
    let busy = false, timer: number | undefined;
    const canRun = () => !controller.signal.aborted && document.visibilityState === "visible" && navigator.onLine;
    const run = async () => {
      busy = true;
      try {
        const now = Date.now();
        const eligible = (file: T) => {
          if (!needsCover(file)) return false;
          const id = identity(file);
          return !attempted.has(id) && (retryAfter.get(id) ?? 0) <= now;
        };
        const queue = current.current.filter(eligible).slice(0, BATCH - attempted.size);
        // 每个生成任务结束后重新查看视口，滚动不取消已经开始的上传。
        while (attempted.size < BATCH) {
          const file = visible.current?.find(eligible) ?? queue.shift();
          if (!file) break;
          if (attempted.has(identity(file))) continue;
          if (!canRun()) break;
          const id = identity(file);
          attempted.add(id);
          const failed = failures.get(id) ?? 0;
          let delay = 30_000;
          const started = performance.now();
          let claimed = false, failure = "", failureDetail = "";
          try {
            let result: ThumbnailResult | undefined;
            // 只有明确没有内嵌封面的结果才共享 none。解码能力、网络和画面质量问题只做会话退避。
            let unsupported = false;
            const variants = await generateLoadedThumbnails(file, async signal => {
              claimed = true;
              result = await produce(file, signal, true, (message, value, detail) => { unsupported ||= Boolean(value); failure = message; failureDetail = detail ?? ""; });
              return result;
            }, false, controller.signal);
            if (variants && !controller.signal.aborted) saved.current(file, variants);
            // 等服务器列表与其他页面同步；当前浏览也不会重复申请生成权。
            if (variants) { delay = 15 * 60_000; failures.delete(id); }
            else if (result === null && !controller.signal.aborted) {
              delay = step(FAILED_STEPS, unsupported ? FAILED_STEPS.length - 1 : failed);
              failures.set(id, failed + 1);
            }
            if (!controller.signal.aborted) {
              if (!claimed) reportCover(file, "skipped", "服务器没有发放生成权：已有封面、类型不能生成或别处正在生成", started);
              else if (variants?.includes("none")) reportCover(file, "none", failure || "没有可用的封面", started, failureDetail);
              else if (!variants) reportCover(file, "failed", failure || "未能生成封面", started, failureDetail);
            }
          } catch (error) {
            // 失败留给之后的浏览重试，临时故障不会被永久记录。
            if (!controller.signal.aborted && !(error instanceof DOMException && error.name === "AbortError")) {
              reportCover(file, "failed", failure || (error instanceof Error ? error.message : String(error)), started, failureDetail);
              delay = step(ERROR_STEPS, failed);
              failures.set(id, failed + 1);
            }
          } finally {
            if (!controller.signal.aborted) {
              retryAfter.delete(id); retryAfter.set(id, Date.now() + delay);
              if (retryAfter.size > RETRY_LIMIT) retryAfter.delete(retryAfter.keys().next().value!);
              if (failures.size > RETRY_LIMIT) failures.delete(failures.keys().next().value!);
            }
          }
        }
      } finally {
        busy = false;
        // 处理期间可能加载了更多页。
        if (current.current.some(file => {
          const id = identity(file);
          return needsCover(file) && !attempted.has(id) && (retryAfter.get(id) ?? 0) <= Date.now();
        })) schedule();
      }
    };
    const schedule = () => {
      if (busy || timer !== undefined || attempted.size >= BATCH || !canRun()) return;
      timer = window.setTimeout(() => { timer = undefined; if (canRun()) void run(); }, FIRST_DELAY);
    };
    wake.current = schedule;
    schedule();
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("online", schedule);
    return () => {
      controller.abort(); window.clearTimeout(timer); wake.current = undefined;
      document.removeEventListener("visibilitychange", schedule); window.removeEventListener("online", schedule);
    };
  }, [enabled, scope]);
  useEffect(() => wake.current?.(), [files, priority]);
}

/** 取得文件列表当前可见及附近的文件，供补封面队列优先处理。
 * 只观察列表已经挂载的行或网格项，不读取文件内容，也不改变列表排序。 */
export function useVisibleCoverPriority<T extends Pick<api.FileItem, "key">>(surface: RefObject<HTMLElement>, files: T[], scope: unknown): T[] {
  const [visibleKeys, setVisibleKeys] = useState<string[]>([]);
  const visible = useRef(new Set<string>());
  const fileKeys = useMemo(() => new Set(files.map(file => file.key)), [files]);
  useEffect(() => {
    const root = surface.current;
    if (!root || typeof IntersectionObserver === "undefined") return;
    visible.current.clear();
    setVisibleKeys([]);
    let frame = 0;
    const publish = () => {
      frame = 0;
      const next = [...visible.current].filter(key => fileKeys.has(key));
      setVisibleKeys(previous => previous.length === next.length && previous.every((key, index) => key === next[index]) ? previous : next);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(publish); };
    const observer = new IntersectionObserver(records => {
      for (const record of records) {
        const key = (record.target as HTMLElement).dataset.key;
        if (!key || !fileKeys.has(key)) continue;
        if (record.isIntersecting) visible.current.add(key);
        else visible.current.delete(key);
      }
      schedule();
    }, { root: null, rootMargin: "240px 0px" });
    const observe = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      if (node.dataset.key) observer.observe(node);
      node.querySelectorAll<HTMLElement>("[data-key]").forEach(item => observer.observe(item));
    };
    observe(root);
    const mutations = new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(observe)));
    mutations.observe(root, { childList: true, subtree: true });
    return () => {
      mutations.disconnect(); observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      visible.current.clear();
    };
  }, [surface, fileKeys, scope]);
  const priority = useMemo(() => {
    const keys = new Set(visibleKeys);
    return files.filter(file => keys.has(file.key));
  }, [files, visibleKeys]);
  return priority;
}

/** 保存结果对应的列表项字段（与文件页的 setThumbnails 相同）。 */
export function coverFields(variants: string[]): Pick<api.FileItem, "thumbnails" | "thumbnail_status" | "thumbnail_versions" | "has_thumbnail"> {
  const thumbnails = variants.filter(variant => variant !== "none");
  return { thumbnails, thumbnail_status: thumbnails.length ? "ready" : variants.includes("none") ? "unavailable" : "missing", thumbnail_versions: undefined, has_thumbnail: thumbnails.includes("thumb") };
}

/** 用「整体替换」更新列表的页面（媒体库、最近、桌面文件页）：按路径与版本原地合并补好的封面。 */
export function useLibraryBackfill<T extends api.FileItem>(items: T[], enabled: boolean, setItems: (update: (items: T[]) => T[]) => void) {
  useThumbnailBackfill(items, enabled, (file, variants) => setItems(list => list.map(item => item.key === file.key && item.etag === file.etag ? { ...item, ...coverFields(variants) } : item)));
}
