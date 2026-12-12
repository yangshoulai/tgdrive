/** 补封面：列表里缺封面的图片、视频、音频与书籍（离线下载、Telegram 机器人、访问密钥接口、S3 写入的文件）由浏览器生成并上传。
 * 借用服务端的生成权（/thumbnail/claim）：别的页面或设备正在生成、没有写权限（分享页访客）时直接跳过。
 * 按列表顺序每次最多处理 200 个，同时 2 个；页面隐藏时暂停，列表换掉（切换目录）时停止。
 * 浏览器解码不了的文件（如 Chrome 里的 HEIC、MKV）按「路径 + 版本」记在本机，这台设备不再重试。网页与桌面端共用。 */
import { useEffect, useRef } from "react";
import * as api from "../api";
import { bookCoverSource, createBookThumbnails, createThumbnails, generateLoadedThumbnails, saveSvgThumbnail, thumbnailSource, type ThumbnailResult } from "../thumbnails";

const BATCH = 200, CONCURRENCY = 2, IMAGE_LIMIT = 64 * 1024 * 1024, SVG_LIMIT = 8 * 1024 * 1024;
const FAILED_KEY = "tessera:cover-failed", FAILED_LIMIT = 2000;

const identity = (file: Pick<api.FileItem, "key" | "etag">) => `${file.key}\n${file.etag}`;
/** 本次运行里已经处理过的文件（成功、失败或被别人取走），切换目录后再回来不重复请求生成权。 */
const attempted = new Set<string>();

function failedSet(): Set<string> {
  try { const value = JSON.parse(localStorage.getItem(FAILED_KEY) ?? "[]"); return new Set(Array.isArray(value) ? value.filter(item => typeof item === "string") : []); }
  catch { return new Set(); }
}
function rememberFailure(id: string) {
  try {
    const list = [...failedSet()].filter(item => item !== id);
    list.push(id);
    localStorage.setItem(FAILED_KEY, JSON.stringify(list.slice(-FAILED_LIMIT)));
  } catch { /* 只在本次有效 */ }
}

const isSvg = (file: api.FileItem) => /\.svg$/i.test(file.key) || (file.content_type || "").includes("svg");

/** 需要补封面的文件：还没有封面、没有确定无法生成，且是浏览器能处理的类型。 */
export function needsCover(file: api.FileItem) {
  if (file.thumbnails?.length || file.thumbnail_status === "unavailable" || file.thumbnail_status === "ready" || file.size <= 0) return false;
  if (isSvg(file)) return file.size <= SVG_LIMIT;
  const source = thumbnailSource(file.key, file.content_type, file.size);
  if (source === "image") return file.size <= IMAGE_LIMIT;
  return Boolean(source) || bookCoverSource(file.key, file.content_type);
}

type CoverFile = Pick<api.FileItem, "key" | "etag" | "size" | "content_type">;

async function produce(file: CoverFile, signal: AbortSignal): Promise<ThumbnailResult> {
  const source = thumbnailSource(file.key, file.content_type, file.size);
  if (!source) return createBookThumbnails(file as api.FileItem, signal);
  const url = api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size);
  return createThumbnails({ url, size: file.size, signal }, source, "smart");
}

/** 为一个文件生成封面并保存（文件助手的「生成封面」卡片与工具共用）。force 覆盖已有封面。
 *  返回保存的规格（含 "none" 表示确定没有封面）；"busy" 表示别处正在生成或已有封面；"failed" 表示浏览器无法生成。 */
export async function generateCover(file: CoverFile, force: boolean, signal?: AbortSignal): Promise<string[] | "busy" | "failed"> {
  if (/\.svg$/i.test(file.key) || (file.content_type || "").includes("svg")) {
    const blob = await (await fetch(api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size), { credentials: "include", signal })).blob();
    return saveSvgThumbnail(file, blob);
  }
  let result: ThumbnailResult | undefined;
  const variants = await generateLoadedThumbnails(file, async claim => (result = await produce(file, claim)), force, signal);
  return variants ?? (result === undefined ? "busy" : "failed");
}

/** onSaved 收到保存后的规格（含 "none" 表示确定没有封面），由页面原地更新列表项。 */
export function useThumbnailBackfill(files: api.FileItem[], enabled: boolean, onSaved: (file: api.FileItem, variants: string[]) => void) {
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const failed = useRef<Set<string> | null>(null);
  // 本次运行里处理过的文件也留在集合里：保存一张封面、列表随之更新时，不会打断并重启其余文件的处理。
  const waiting = enabled ? files.filter(file => needsCover(file) || attempted.has(identity(file))).slice(0, BATCH) : [];
  const waitingKey = waiting.map(identity).join("\n");
  useEffect(() => {
    if (!waiting.length) return;
    failed.current ??= failedSet();
    const queue = waiting.filter(file => !attempted.has(identity(file)) && !failed.current!.has(identity(file)));
    if (!queue.length) return;
    const controller = new AbortController();
    const sleepers = new Set<() => void>();
    const wakeAll = () => { for (const resolve of sleepers) resolve(); sleepers.clear(); };
    const visible = () => document.visibilityState === "visible";
    const onVisible = () => { if (visible()) wakeAll(); };
    document.addEventListener("visibilitychange", onVisible);
    const worker = async () => {
      for (let file = queue.shift(); file && !controller.signal.aborted; file = queue.shift()) {
        while (!visible() && !controller.signal.aborted) await new Promise<void>(resolve => { sleepers.add(resolve); });
        if (controller.signal.aborted) return;
        const id = identity(file);
        attempted.add(id);
        try {
          if (isSvg(file)) {
            const blob = await (await fetch(api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size), { credentials: "include", signal: controller.signal })).blob();
            const variants = await saveSvgThumbnail(file, blob);
            if (!controller.signal.aborted) saved.current(file, variants);
            continue;
          }
          let result: ThumbnailResult | undefined;
          const variants = await generateLoadedThumbnails(file, async signal => (result = await produce(file, signal)), false, controller.signal);
          if (controller.signal.aborted) continue;
          if (variants) saved.current(file, variants);
          else if (result === null) { rememberFailure(id); failed.current!.add(id); }
        } catch {
          // 网络或权限问题：本次不再重试，下次打开应用再试。
        } finally {
          // 切换目录打断的文件下次进入时重新处理。
          if (controller.signal.aborted) attempted.delete(id);
        }
      }
    };
    void Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return () => { controller.abort(); wakeAll(); document.removeEventListener("visibilitychange", onVisible); };
    // 只在等待的文件集合或可用状态变化时重新开始。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingKey]);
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
