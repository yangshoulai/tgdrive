/** 读取浏览器抓取脚本保存的网页快照，沿用普通 ZIP 的授权及条目流式读取。 */
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import { Markdown } from "./markdown";
import { readPreviewText } from "./preview-data";
import { Button, ButtonLink, Icon, Notice } from "./ui";

const SNAPSHOT_SUFFIX = ".tessera-page.zip";
const SNAPSHOT_ASSET = /^assets\/\d{3,5}\.(?:jpe?g|png|gif|webp|avif|bmp)$/i;
const MANIFEST_LIMIT = 64 * 1024;
const ARTICLE_LIMIT = 2 * 1024 * 1024;
const IMAGE_LIMIT = 16 * 1024 * 1024;
const dateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });

type Manifest = {
  format: "tessera-web-snapshot"; version: 1; title: string; source_url: string; captured_at: string;
  image_count: number; missing_images: number;
};
type Snapshot = { manifest: Manifest; article: string; images: Map<string, string> };
type LoadedSnapshot = { key: string; etag: string; snapshot: Snapshot };

export const isWebSnapshotFile = (key: string) => key.toLowerCase().endsWith(SNAPSHOT_SUFFIX);
const folderOf = (key: string) => key.slice(0, key.lastIndexOf("/") + 1);
const belongsTo = (loaded: LoadedSnapshot | null, file: api.FileItem) => loaded?.key === file.key && loaded.etag === file.etag;
const invalidManifest = () => new Error("网页快照的清单格式不正确或版本暂不支持");

function webUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}
const allowWebLink = (href: string) => Boolean(webUrl(href));

function parseManifest(text: string): Manifest {
  let value: Partial<Manifest> | null;
  try { value = JSON.parse(text); } catch { throw invalidManifest(); }
  if (!value || value.format !== "tessera-web-snapshot" || value.version !== 1
    || typeof value.title !== "string" || !value.title.trim() || value.title.length > 1024
    || typeof value.source_url !== "string" || !webUrl(value.source_url)
    || typeof value.captured_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value.captured_at)
    || !Number.isFinite(Date.parse(value.captured_at))
    || typeof value.image_count !== "number" || !Number.isSafeInteger(value.image_count) || value.image_count < 0
    || typeof value.missing_images !== "number" || !Number.isSafeInteger(value.missing_images) || value.missing_images < 0) throw invalidManifest();
  return value as Manifest;
}

const readable = (entry: api.ArchiveEntry, limit: number) => !entry.dir && !entry.encrypted && entry.supported && entry.size > 0 && entry.size <= limit;

async function readSnapshot(file: api.FileItem, signal: AbortSignal, expectedSource?: string): Promise<Snapshot> {
  const listing = await api.browseArchive(file.key, signal);
  if (listing.format !== "zip" || !listing.listable) throw new Error("网页快照需要使用 ZIP 格式");
  if (listing.etag !== file.etag) throw new Error("快照文件已修改，请重新打开");
  const entries = new Map<string, api.ArchiveEntry | null>();
  for (const entry of listing.entries) {
    if (entry.dir) continue;
    // 拒绝歧义条目。展示和读取时始终使用同一次目录响应的索引和 ETag。
    entries.set(entry.name, entries.has(entry.name) ? null : entry);
  }
  const url = (entry: api.ArchiveEntry) => api.archiveEntryUrl(file.key, entry.index, listing.etag);
  async function read(name: string, limit: number) {
    const entry = entries.get(name);
    if (!entry || !readable(entry, limit)) throw new Error(`无法读取快照中的 ${name}`);
    const content = await readPreviewText(url(entry), limit, signal);
    if (content.truncated || content.encoding !== "utf-8" || !content.exact) throw new Error(`无法读取快照中的 ${name}`);
    return content.text;
  }
  const manifest = parseManifest(await read("manifest.json", MANIFEST_LIMIT));
  if (expectedSource !== undefined && manifest.source_url !== expectedSource) throw new Error("这个快照来自另一个网址");
  let article = await read("article.md", ARTICLE_LIMIT);
  if (!article.trim()) throw new Error("网页快照中没有正文");
  const firstHeading = /^#\s+([^\r\n]+)(?:\r?\n|$)/.exec(article);
  // 清单标题已展示在阅读页页头。保留 ZIP 里的原正文，仅在阅读页避免重复。
  if (firstHeading?.[1].replace(/\\(.)/g, "$1").trim() === manifest.title.trim())
    article = article.slice(firstHeading[0].length).trimStart();
  const images = new Map<string, string>();
  for (const [name, entry] of entries) {
    if (entry && SNAPSHOT_ASSET.test(name) && readable(entry, IMAGE_LIMIT)) images.set(name, url(entry));
  }
  return { manifest, article, images };
}

function filenameDate(file: api.FileItem): number {
  const date = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})(\d{3})_/.exec(file.key.slice(folderOf(file.key).length));
  if (date) {
    const [, day, hour, minute, second, ms] = date;
    const value = Date.parse(`${day}T${hour}:${minute}:${second}.${ms}Z`);
    if (Number.isFinite(value)) return value;
  }
  return file.modified_at * 1000;
}
const timeLabel = (time: number) => Number.isFinite(time) ? dateTime.format(time) : "日期未知";

export function WebSnapshotPreview({ file, downloadUrl, onBrowse, onSelectVersion }: {
  file: api.FileItem; downloadUrl: string; onBrowse: () => void; onSelectVersion?: (file: api.FileItem) => void;
}) {
  const [loaded, setLoaded] = useState<LoadedSnapshot | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [versions, setVersions] = useState<api.FileItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [versionsError, setVersionsError] = useState("");
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectionError, setSelectionError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const history = useRef<AbortController | null>(null);
  const preloaded = useRef<LoadedSnapshot | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const folder = folderOf(file.key);
  const snapshot = belongsTo(loaded, file) ? loaded!.snapshot : null;
  const ready = Boolean(snapshot);
  const resolveImage = useCallback((src: string) => snapshot?.images.get(src) ?? null, [snapshot]);

  useEffect(() => {
    const alreadyRead = preloaded.current;
    preloaded.current = null;
    if (belongsTo(alreadyRead, file)) {
      setLoaded(alreadyRead);
      return;
    }
    const controller = new AbortController();
    setError("");
    void readSnapshot(file, controller.signal)
      .then(value => { if (!controller.signal.aborted) setLoaded({ key: file.key, etag: file.etag, snapshot: value }); })
      .catch(reason => { if (!controller.signal.aborted) setError(api.errorMessage(reason, "无法打开网页快照")); });
    return () => controller.abort();
  }, [file.key, file.etag, retry]);

  async function loadVersions(cursor: string | null) {
    const controller = new AbortController();
    history.current?.abort();
    history.current = controller;
    setLoadingVersions(true);
    setVersionsError("");
    try {
      const page = await api.listFiles(folder, cursor, false, 100, "archive", controller.signal);
      if (controller.signal.aborted) return;
      const candidates = page.objects.filter(item => folderOf(item.key) === folder && isWebSnapshotFile(item.key));
      setVersions(current => [...new Map([...(cursor ? current : []), ...candidates].map(item => [item.key, item])).values()]);
      setNextCursor(page.next_cursor);
    } catch (reason) {
      if (!controller.signal.aborted) setVersionsError(api.errorMessage(reason, "无法读取历史版本"));
    } finally {
      if (!controller.signal.aborted) setLoadingVersions(false);
    }
  }

  useEffect(() => {
    if (!ready || !onSelectVersion) return;
    setVersions([]);
    setNextCursor(null);
    void loadVersions(null);
    return () => history.current?.abort();
  }, [folder, ready, Boolean(onSelectVersion)]);

  useEffect(() => {
    setSelecting(false);
    setSelectionError("");
    if (scroll.current) scroll.current.scrollTop = 0;
    return () => pending.current?.abort();
  }, [file.key, file.etag]);

  async function selectVersion(key: string) {
    const chosen = versions.find(item => item.key === key);
    if (!snapshot || !onSelectVersion || !chosen || key === file.key) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setSelecting(true);
    setSelectionError("");
    try {
      const value = await readSnapshot(chosen, controller.signal, snapshot.manifest.source_url);
      if (controller.signal.aborted) return;
      const next = { key, etag: chosen.etag, snapshot: value };
      preloaded.current = next;
      setLoaded(next);
      onSelectVersion(chosen);
    } catch (reason) {
      if (!controller.signal.aborted) setSelectionError(api.errorMessage(reason, "无法打开所选历史版本"));
    } finally {
      if (!controller.signal.aborted) setSelecting(false);
    }
  }

  if (error) return <div className="preview-pane preview-web-snapshot">
    <div className="preview-web-snapshot-empty">
      <Notice tone="warning" role="alert">{error}</Notice>
      <div className="preview-web-snapshot-actions">
        <Button size="sm" icon="refresh" onClick={() => { setError(""); setRetry(value => value + 1); }}>重试</Button>
        <Button size="sm" icon="archive" onClick={onBrowse}>查看包内文件</Button>
        {downloadUrl && <ButtonLink size="sm" icon="download" href={downloadUrl}>下载 ZIP</ButtonLink>}
      </div>
    </div>
  </div>;
  if (!snapshot) return <div className="preview-engine-loading" role="status"><span className="spinner" />正在打开网页快照…</div>;
  const { manifest, article, images } = snapshot;
  const choices = [file, ...versions.filter(item => item.key !== file.key)]
    .sort((left, right) => filenameDate(right) - filenameDate(left) || right.key.localeCompare(left.key));
  const versionLabels = new Map<string, number>();
  for (const item of choices) {
    const label = timeLabel(filenameDate(item));
    versionLabels.set(label, (versionLabels.get(label) ?? 0) + 1);
  }
  const missing = manifest.missing_images + Math.max(0, manifest.image_count - images.size);
  return <div className="preview-pane preview-web-snapshot" ref={scroll}>
    <div className="preview-web-snapshot-toolbar">
      <div className="preview-web-snapshot-actions">
        {choices.length > 1 && <label className="preview-web-snapshot-versions">保存版本
          <select value={file.key} disabled={selecting} onChange={event => void selectVersion(event.target.value)}>
            {choices.map((item, index) => {
              const label = timeLabel(filenameDate(item));
              return <option key={item.key} value={item.key}>{label}{(versionLabels.get(label) ?? 0) > 1 ? `（${index + 1}）` : ""}</option>;
            })}
          </select>
        </label>}
        {nextCursor && <Button size="sm" variant="ghost" loading={loadingVersions} onClick={() => void loadVersions(nextCursor)}>更多版本</Button>}
        {selecting && <span className="muted" role="status">正在读取所选版本…</span>}
      </div>
      <Button size="sm" variant="ghost" icon="archive" onClick={onBrowse}>查看包内文件</Button>
    </div>
    <article className="preview-web-snapshot-article" key={file.key}>
      {selectionError && <Notice tone="warning" role="alert">{selectionError}</Notice>}
      {versionsError && <div className="preview-web-snapshot-actions"><span className="muted" role="status">{versionsError}</span>
        <Button size="sm" variant="ghost" onClick={() => void loadVersions(nextCursor)}>重试</Button></div>}
      <header>
        <h1>{manifest.title}</h1>
        <div className="preview-web-snapshot-origin">
          <a href={manifest.source_url} target="_blank" rel="noopener noreferrer" title={manifest.source_url}><Icon name="external" size={13} /><span>{manifest.source_url}</span></a>
          <time dateTime={manifest.captured_at}>保存于 {timeLabel(Date.parse(manifest.captured_at))}</time>
        </div>
      </header>
      {missing > 0 && <Notice tone="warning">有 {missing} 张图片缺失或暂时无法预览。</Notice>}
      <Markdown source={article} resolveImage={resolveImage} localImagesOnly webLinksOnly allowLink={allowWebLink} />
    </article>
  </div>;
}
