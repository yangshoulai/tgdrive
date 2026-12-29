/**
 * 正在看的视频是不是要联网读取（docs/smart-index-design.md §28）：只有要联网时智能索引才让路。
 * 以网关实际交付的读取为准，播放列表里切换视频、拖动进度都会更新。不依赖 Electron，不写日志。
 */
export type VideoRead = { key: string; etag: string; size: number };
const CHECK_MS = 10_000;
const VIDEO = /\.(?:mp4|m4v|mov|mkv|webm|ogv|avi)$/i;

/** 页面播放视频的读取；封面、后台预读与下载不算。total 取不到时返回 null。 */
export function videoRead(request: Request, url: URL, response: Response): { file: VideoRead; local: boolean } | null {
  const query = url.searchParams, key = query.get("path") ?? "";
  if (request.method !== "GET" || !/^\/api\/user\/v1\/(?:private\/)?content$/.test(url.pathname) || response.status !== 200 && response.status !== 206) return null;
  if (query.has("cover_read") || query.get("download") === "1" || request.headers.has("x-tessera-background")) return null;
  if (!response.headers.get("content-type")?.startsWith("video/") && !VIDEO.test(key)) return null;
  const size = Number(/\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1] ?? response.headers.get("content-length"));
  const etag = (response.headers.get("etag") ?? "").replace(/^W\//, "").replace(/^"|"$/g, "");
  return { file: { key, etag, size }, local: ["hit", "synced"].includes(response.headers.get("x-tessera-local") ?? "") };
}

export class VideoReads {
  private remote: VideoRead | null = null;
  private checked = -Infinity;
  constructor(private readonly now: () => number = () => performance.now()) {}

  note(read: ReturnType<typeof videoRead>) {
    if (!read) return;
    this.remote = read.local ? null : read.file;
    this.checked = this.now();
  }

  /** 最近一次读取要联网时返回 true。边看边存的视频可能已经存完，隔一会儿用 probe 核对一次，结果用于下次判断。 */
  networked(probe: (file: VideoRead) => Promise<boolean>): boolean {
    const file = this.remote;
    if (!file) return false;
    if (file.etag && file.size > 0 && this.now() - this.checked >= CHECK_MS) {
      this.checked = this.now();
      void probe(file).then(local => { if (local && this.remote === file) this.remote = null; }, () => undefined);
    }
    return true;
  }
}
