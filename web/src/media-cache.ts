/**
 * 播放器的媒体元数据在本机缓存里的副本（docs/client-cache-design.md §10）。
 *
 * 手动缓存的本人音视频附带一份副本：媒体信息（标签、时长、内置歌词与字幕轨）、已保存的歌词与字幕、内置歌词，
 * 以及播放时读过的内置字幕。打开时先用本机副本显示，再在后台向服务器核对；有变化时更新副本并让播放器重新读取。
 * 服务器读不到时继续使用副本。副本由 Service Worker 加密保存在文件的缓存条目旁，随文件的缓存一起清除。
 */
import * as api from "./api";
import { cacheSupported, readMediaCopy, writeMediaCopy, type CacheFile } from "./cache-client";

type StoredAsset = Omit<api.PreviewAsset, "read">;
/** texts 的键：saved:资源编号、lyrics（内置歌词）、subtitle:轨道号；version 为资源 ETag 或文件 ETag。 */
type Snapshot = { v: 1; etag: string; info: api.MediaInfo | null; saved: StoredAsset[]; texts: Record<string, { version: string; text: string }> };
/** 一次打开期间的副本：written 为已保存的文本，相同就不重复写入。 */
type Copy = { file: CacheFile; snapshot: Snapshot; manual: boolean; written: string | null; saving: Promise<void> };

/** 与播放器的歌词字幕上限一致。 */
const TEXT_LIMIT = 2 * 1024 * 1024;
/** Worker 每份副本最多保存 8 MiB，超出时先舍弃最大的正文（播放时再从服务器读）。 */
const COPY_LIMIT = 7 * 1024 * 1024;
/** 同一文件版本在这段时间内核对过就不再重复核对（含核对后通知播放器重新读取的那一次）。 */
const REFRESH_INTERVAL = 60_000;
const SOURCE = "local-cache";

/** 网页里刚修改过元数据的文件（保存歌词、编辑标签等会广播 MEDIA_ASSETS_EVENT）：下次打开先问服务器，不先显示旧副本。 */
const dirty = new Set<string>();
const refreshed = new Map<string, number>();
const copyId = (file: CacheFile) => `${file.key}|${file.etag}`;

if (typeof window !== "undefined") window.addEventListener(api.MEDIA_ASSETS_EVENT, event => {
  const detail = (event as CustomEvent<{ media?: string; source?: string }>).detail;
  if (detail?.media && detail.source !== SOURCE) dirty.add(detail.media);
});
const announce = (key: string) => window.dispatchEvent(new CustomEvent(api.MEDIA_ASSETS_EVENT, { detail: { media: key, source: SOURCE } }));

const empty = (file: CacheFile): Snapshot => ({ v: 1, etag: file.etag, info: null, saved: [], texts: {} });
const strip = ({ read: _read, ...asset }: api.PreviewAsset): StoredAsset => asset;

async function readCopy(file: CacheFile): Promise<{ manual: boolean; snapshot: Snapshot | null; text: string | null }> {
  // Worker 不可用、卡住或缓存已关闭时按没有副本处理，照常向服务器读取。
  const result = await readMediaCopy(file).catch(() => null);
  if (!result?.manual) return { manual: false, snapshot: null, text: null };
  let snapshot: Snapshot | null = null;
  try {
    const value = result.text ? JSON.parse(result.text) as Snapshot : null;
    if (value?.v === 1 && value.etag === file.etag && Array.isArray(value.saved) && value.texts && typeof value.texts === "object") snapshot = value;
  } catch { snapshot = null; }
  return { manual: true, snapshot, text: snapshot ? result.text : null };
}

/** 当前媒体信息与资源列表引用的全部正文；fetch 为后台预先读取的（已保存的资源、内置歌词、已提取的内置字幕）。
 *  没有提取过的内置字幕（MKV 要读完整个文件）只在播放时选中后读取并记下。 */
function texts(file: CacheFile, snapshot: Snapshot) {
  const list: { key: string; version: string; fetch?: (signal: AbortSignal) => Promise<string> }[] = [];
  for (const asset of snapshot.saved) if (asset.id) list.push({ key: `saved:${asset.id}`, version: asset.etag,
    fetch: asset.size <= TEXT_LIMIT ? signal => api.mediaAssetText(file.key, asset.id!, signal) : undefined });
  const info = snapshot.info;
  if (info && info.etag === file.etag) {
    if (info.kind === "audio" && info.embedded_lyrics) list.push({ key: "lyrics", version: info.etag, fetch: signal => api.embeddedLyrics(file.key, info.etag, signal) });
    if (info.kind === "video" && info.ffmpeg) for (const stream of info.embedded_subtitles) list.push({ key: `subtitle:${stream.index}`, version: info.etag,
      fetch: stream.extracted ? signal => api.embeddedSubtitle(file.key, info.etag, stream.index, signal) : undefined });
  }
  return list;
}

function keep(copy: Copy, key: string, version: string, text: string) {
  if (!copy.manual || text.length > TEXT_LIMIT || copy.snapshot.texts[key]?.version === version) return false;
  copy.snapshot.texts[key] = { version, text };
  return true;
}

function serialize(snapshot: Snapshot) {
  const size = (text: string) => new TextEncoder().encode(text).length;
  let text = JSON.stringify(snapshot);
  if (size(text) <= COPY_LIMIT) return text;
  const kept = { ...snapshot.texts };
  for (const [key] of Object.entries(kept).sort((a, b) => b[1].text.length - a[1].text.length)) {
    delete kept[key];
    text = JSON.stringify({ ...snapshot, texts: kept });
    if (size(text) <= COPY_LIMIT) break;
  }
  return text;
}

/** 同一次打开里的写入依次执行；文件已不是手动缓存时 Worker 拒绝保存，之后不再尝试。 */
function persist(copy: Copy): Promise<void> {
  copy.saving = copy.saving.then(async () => {
    if (!copy.manual) return;
    const text = serialize(copy.snapshot);
    if (text === copy.written) return;
    const saved = await writeMediaCopy(copy.file, text).catch(() => null);
    if (saved === false) copy.manual = false;
    if (saved) copy.written = text;
  });
  return copy.saving;
}

/** 向服务器读取媒体信息与资源列表；返回列表或媒体信息是否有变化。媒体信息读不出时沿用副本里的（与在线播放一样容忍）。 */
async function refresh(copy: Copy, signal?: AbortSignal): Promise<boolean> {
  const { file } = copy;
  const [info, saved] = await Promise.all([
    api.mediaInfo(file.key, signal).catch(reason => { if (signal?.aborted) throw reason; return undefined; }),
    api.previewAssets(file.key, signal),
  ]);
  refreshed.set(copyId(file), Date.now());
  const before = JSON.stringify([copy.snapshot.info, copy.snapshot.saved]);
  const next: Snapshot = { ...copy.snapshot, info: info === undefined ? copy.snapshot.info : info, saved: saved.map(strip), texts: {} };
  // 只保留仍被引用、版本相同的正文：删除或替换的歌词不再留在本机。
  for (const item of texts(file, next)) {
    const text = copy.snapshot.texts[item.key];
    if (text?.version === item.version) next.texts[item.key] = text;
  }
  copy.snapshot = next;
  return JSON.stringify([next.info, next.saved]) !== before;
}

/** 后台补齐缺少的正文后保存副本；读不到的正文留到播放时再读。 */
async function fill(copy: Copy) {
  for (const item of texts(copy.file, copy.snapshot)) {
    if (!copy.manual) return;
    if (!item.fetch || copy.snapshot.texts[item.key]?.version === item.version) continue;
    try { keep(copy, item.key, item.version, await item.fetch(AbortSignal.timeout(60_000))); } catch { /* 播放时再读 */ }
  }
  await persist(copy);
}

/** 播放器的附件列表：正文先读副本，没有时向服务器读取并记入副本。 */
const listOf = (copy: Copy) => api.mediaAssetList(copy.file, copy.snapshot.info, copy.snapshot.saved, (key, version, read) => async (signal, progress) => {
  const local = copy.snapshot.texts[key];
  if (local?.version === version) return local.text;
  const text = await read(signal, progress);
  if (keep(copy, key, version, text)) void persist(copy);
  return text;
});

/** 本人音视频的歌词、字幕与标签（替代 api.mediaAssets）：手动缓存的文件先用本机副本，再在后台核对。 */
export async function mediaAssetsWithCache(file: CacheFile, signal: AbortSignal): Promise<api.PreviewAssetList> {
  if (!cacheSupported() || !file.etag) return api.mediaAssets(file, signal);
  const local = await readCopy(file);
  signal.throwIfAborted();
  if (!local.manual) return api.mediaAssets(file, signal);
  const copy: Copy = { file, snapshot: local.snapshot ?? empty(file), manual: true, written: local.text, saving: Promise.resolve() };
  if (local.snapshot && !dirty.has(file.key)) {
    if (Date.now() - (refreshed.get(copyId(file)) ?? 0) > REFRESH_INTERVAL)
      void refresh(copy).then(async changed => { await fill(copy); if (changed) announce(file.key); }).catch(() => undefined);
    return listOf(copy);
  }
  dirty.delete(file.key);
  try { await refresh(copy, signal); }
  catch (reason) {
    if (signal.aborted || !local.snapshot) throw reason;
    // 刚修改过但服务器暂时读不到：先用副本，下次打开再核对。
    dirty.add(file.key);
    return listOf(copy);
  }
  void fill(copy).catch(() => undefined);
  return listOf(copy);
}

/** 手动缓存完成后建立或更新副本（只处理音视频，由调用方判断类型）；失败不影响缓存结果。 */
export async function rememberMediaCopy(file: CacheFile) {
  if (!cacheSupported() || !file.etag) return;
  const local = await readCopy(file);
  if (!local.manual) return;
  const copy: Copy = { file, snapshot: local.snapshot ?? empty(file), manual: true, written: local.text, saving: Promise.resolve() };
  await refresh(copy);
  await fill(copy);
}
