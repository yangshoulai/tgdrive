/** 读取浏览器抓取脚本保存的网页快照，沿用普通 ZIP 的授权及条目流式读取。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "./api";
import { Markdown } from "./markdown";
import { readPreviewText } from "./preview-data";
import { Button, ButtonLink, Icon, Notice } from "./ui";

const SNAPSHOT_SUFFIX = ".tessera-page.zip";
const SNAPSHOT_ASSET = /^assets\/\d{3,5}\.(?:jpe?g|png|gif|webp|avif|bmp)$/i;
const MANIFEST_LIMIT = 64 * 1024;
const ARTICLE_LIMIT = 2 * 1024 * 1024;
const IMAGE_LIMIT = 16 * 1024 * 1024;
const LAYOUT_LIMIT = 256 * 1024;
const MAX_GRIDS = 64;
const MAX_GRID_ITEMS = 400;
const IMAGE_FAILURES = [
  ["unavailable", "未加载或没有可用地址"], ["read", "浏览器无法读取"],
  ["unsupported", "格式暂不支持"], ["limit", "超过数量或大小限制"],
] as const;
const dateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });

type Manifest = {
  format: "tessera-web-snapshot"; version: 1; title: string; source_url: string; captured_at: string;
  image_count: number; missing_images: number; image_failures?: unknown;
};
type GridItem = { title: string; description?: string; href?: string; image?: string; alt?: string };
type SnapshotSection = { markdown: string } | { items: GridItem[] };
type Snapshot = { manifest: Manifest; sections: SnapshotSection[]; images: Map<string, string> };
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
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const boundedText = (value: unknown, limit: number) => typeof value === "string" && value.length <= limit ? value.trim() : "";

function parseGridLayout(text: string): (GridItem[] | null)[] {
  const layout: unknown = JSON.parse(text);
  if (!isRecord(layout) || layout.version !== 1 || !Array.isArray(layout.grids) || layout.grids.length > MAX_GRIDS) return [];
  let remaining = MAX_GRID_ITEMS;
  return layout.grids.map((grid: unknown) => {
    if (!isRecord(grid) || !Array.isArray(grid.items) || !grid.items.length || grid.items.length > remaining) return null;
    const items: GridItem[] = [];
    for (const item of grid.items) {
      if (!isRecord(item)) return null;
      const title = boundedText(item.title, 256);
      if (!title) return null;
      const href = webUrl(boundedText(item.href, 2048))?.href;
      const image = boundedText(item.image, 32);
      items.push({ title, href, image: SNAPSHOT_ASSET.test(image) ? image : undefined,
        description: boundedText(item.description, 512) || undefined, alt: boundedText(item.alt, 256) || undefined });
    }
    remaining -= items.length;
    return items;
  });
}

function snapshotSections(article: string, grids: (GridItem[] | null)[]): SnapshotSection[] {
  if (!grids.length) return [{ markdown: article }];
  const lines = article.split(/\r\n?|\n/), sections: SnapshotSection[] = [], used = new Set<number>();
  let from = 0, fence = "";
  let pending: { line: number; index: number; nested: boolean } | null = null;
  function addMarkdown(to: number) {
    const markdown = lines.slice(from, to).join("\n");
    if (markdown.trim()) sections.push({ markdown });
  }
  lines.forEach((line, at) => {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const [, marker, rest] = fenceMatch;
      if (!fence) fence = marker;
      else if (!rest.trim() && marker[0] === fence[0] && marker.length >= fence.length) fence = "";
      return;
    }
    if (fence) return;
    const start = /^<!-- tessera:grid:(\d{1,2}) -->$/.exec(line);
    if (start) {
      if (pending) pending.nested = true;
      else pending = { line: at, index: Number(start[1]), nested: false };
      return;
    }
    if (!pending || line !== "<!-- /tessera:grid -->") return;
    const { line: marker, index, nested } = pending;
    pending = null;
    const items = grids[index];
    if (!items || nested || used.has(index)) return;
    addMarkdown(marker);
    sections.push({ items });
    used.add(index);
    from = at + 1;
  });
  addMarkdown(lines.length);
  return sections;
}

function failureSummary(manifest: Manifest): string {
  const failures = manifest.image_failures;
  if (!isRecord(failures)) return "";
  const counts = IMAGE_FAILURES.map(([key]) => failures[key]);
  if (!counts.every((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    || counts.reduce((total, value) => total + value, 0) !== manifest.missing_images) return "";
  return IMAGE_FAILURES.flatMap(([, label], index) => counts[index] ? [`${label} ${counts[index]} 张`] : []).join("、");
}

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
  // 版式是可选增强，单独读取失败或有篡改时仍然显示包内 Markdown。
  let grids: (GridItem[] | null)[] = [];
  if (entries.has("layout.json") && article.includes("<!-- tessera:grid:")) {
    try { grids = parseGridLayout(await read("layout.json", LAYOUT_LIMIT)); }
    catch { signal.throwIfAborted(); }
  }
  return { manifest, sections: snapshotSections(article, grids), images };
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

function SnapshotGrid({ items, images }: { items: GridItem[]; images: Snapshot["images"] }) {
  return <ul className="preview-web-snapshot-grid">
    {items.map(({ title, description, href, image, alt }, index) => {
      const src = image && images.get(image);
      const content = <>
        <span className="preview-web-snapshot-card-image">
          <Icon name="image" size={20} />
          {src && <img src={src} alt={alt ?? ""} loading="lazy" decoding="async" onError={event => { event.currentTarget.hidden = true; }} />}
        </span>
        <span className="preview-web-snapshot-card-body">
          <strong>{title}</strong>
          {description && <span className="preview-web-snapshot-card-description">{description}</span>}
        </span>
        {href && <Icon name="external" size={14} className="preview-web-snapshot-card-link" />}
      </>;
      return <li key={index}>
        {href ? <a className="preview-web-snapshot-card" href={href} target="_blank" rel="noopener noreferrer">{content}</a>
          : <div className="preview-web-snapshot-card">{content}</div>}
      </li>;
    })}
  </ul>;
}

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
    return () => pending.current?.abort();
  }, [file.key, file.etag]);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [snapshot]);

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
  const { manifest, sections, images } = snapshot;
  const choices = [file, ...versions.filter(item => item.key !== file.key)]
    .sort((left, right) => filenameDate(right) - filenameDate(left) || right.key.localeCompare(left.key));
  const versionLabels = new Map<string, number>();
  for (const item of choices) {
    const label = timeLabel(filenameDate(item));
    versionLabels.set(label, (versionLabels.get(label) ?? 0) + 1);
  }
  const missingAssets = Math.max(0, manifest.image_count - images.size);
  const details = failureSummary(manifest);
  const hasGrid = sections.some(section => "items" in section);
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
    <article className={`preview-web-snapshot-article${hasGrid ? " has-grid" : ""}`} key={file.key}>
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
      {(manifest.missing_images > 0 || missingAssets > 0) && <Notice tone="warning">
        {manifest.missing_images > 0 && <span>保存时有 {manifest.missing_images} 张图片未能收录{details ? `（${details}）` : ""}。</span>}
        {missingAssets > 0 && <span>有 {missingAssets} 张包内图片无法预览。</span>}
      </Notice>}
      {sections.map((section, index) => "markdown" in section
        ? <Markdown key={index} source={section.markdown} resolveImage={resolveImage} localImagesOnly webLinksOnly allowLink={allowWebLink} />
        : <SnapshotGrid key={index} items={section.items} images={images} />)}
    </article>
  </div>;
}
