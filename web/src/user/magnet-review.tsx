import { useMemo, useState } from "react";
import { Checkbox, Icon, formatBytes } from "../ui";
import { FileTile, getFileKind, kindLabel, type FileKind } from "../files";

export type MagnetEntry = { index: number; path: string; type: string; size: number };
/** 磁力解析结果：name 为种子名称（旧外壳没有），files 按种子内的顺序。 */
export type MagnetInfo = { id: string; name?: string; size?: number; via?: string; files: MagnetEntry[] };

/** 每次最多选择的文件数（与主进程 magnet:select 的上限一致）。 */
export const MAGNET_SELECT_LIMIT = 500;

const SUBTITLE = /\.(srt|ass|ssa|vtt|sub|idx|sup)$/i;
type Group = "video" | "audio" | "image" | "subtitle" | "document" | "archive" | "other";
const GROUPS: [Group, string][] = [["video", "视频"], ["audio", "音频"], ["image", "图片"], ["subtitle", "字幕"], ["document", "文档"], ["archive", "压缩包"], ["other", "其他"]];

function kindOf(file: MagnetEntry): FileKind { return getFileKind(file.type || null, file.path); }
function groupOf(file: MagnetEntry): Group {
  if (SUBTITLE.test(file.path)) return "subtitle";
  const kind = kindOf(file);
  if (kind === "video" || kind === "audio" || kind === "image" || kind === "archive") return kind;
  if (kind === "other") return "other";
  return "document";
}
const folderOf = (file: MagnetEntry) => file.path.slice(0, file.path.lastIndexOf("/") + 1);
const baseName = (file: MagnetEntry) => file.path.slice(file.path.lastIndexOf("/") + 1);

/**
 * 默认勾选：只有一个文件时选它；有视频时选主要的视频（不小于最大视频的 30%、名称不含 sample，常见的剧集包也能整组选中）；
 * 否则在上限内全选。返回文件在列表里的位置。
 */
export function defaultMagnetSelection(files: MagnetEntry[]): Set<number> {
  if (files.length === 1) return new Set([0]);
  const videos = files.map((file, position) => ({ file, position })).filter(({ file }) => kindOf(file) === "video" && !/(^|[\W_])sample([\W_]|$)/i.test(baseName(file)));
  if (videos.length) {
    const largest = Math.max(...videos.map(({ file }) => file.size));
    return new Set(videos.filter(({ file }) => file.size >= largest * 0.3).slice(0, MAGNET_SELECT_LIMIT).map(({ position }) => position));
  }
  return files.length <= MAGNET_SELECT_LIMIT ? new Set(files.map((_, position) => position)) : new Set();
}

type Sort = "path" | "size";

/** 磁力确认页：种子概要、按类型筛选、按名称查找、按目录或大小排列，可整个目录勾选。 */
export function MagnetReview({ info, selected, onChange, disabled }: {
  info: MagnetInfo; selected: Set<number>; onChange: (next: Set<number>) => void; disabled?: boolean;
}) {
  const [group, setGroup] = useState<Group | "">("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("path");
  const files = info.files;
  const total = info.size ?? files.reduce((sum, file) => sum + file.size, 0);
  const counts = useMemo(() => {
    const map = new Map<Group, number>();
    for (const file of files) map.set(groupOf(file), (map.get(groupOf(file)) ?? 0) + 1);
    return map;
  }, [files]);
  const visible = useMemo(() => {
    const text = query.trim().toLowerCase();
    const list = files.map((file, position) => ({ file, position }))
      .filter(({ file }) => (!group || groupOf(file) === group) && (!text || file.path.toLowerCase().includes(text)));
    if (sort === "size") list.sort((a, b) => b.file.size - a.file.size || a.file.path.localeCompare(b.file.path));
    return list;
  }, [files, group, query, sort]);
  // 按目录排列时在每个目录前加一行目录标题（可整组勾选）；根目录的文件不加。
  const folders = useMemo(() => {
    const map = new Map<string, number[]>();
    if (sort !== "path") return map;
    for (const { file, position } of visible) {
      const folder = folderOf(file);
      if (!map.has(folder)) map.set(folder, []);
      map.get(folder)!.push(position);
    }
    return map;
  }, [visible, sort]);
  const selectedSize = [...selected].reduce((sum, position) => sum + (files[position]?.size ?? 0), 0);
  const over = selected.size > MAGNET_SELECT_LIMIT;
  const visibleChecked = visible.filter(({ position }) => selected.has(position)).length;

  function setMany(positions: number[], checked: boolean) {
    const next = new Set(selected);
    for (const position of positions) {
      if (!checked) next.delete(position);
      else if (next.size < MAGNET_SELECT_LIMIT) next.add(position);
    }
    onChange(next);
  }
  const toggle = (position: number, checked: boolean) => setMany([position], checked);
  const allVisible = visible.length > 0 && visibleChecked === visible.length;
  const limited = !allVisible && selected.size + (visible.length - visibleChecked) > MAGNET_SELECT_LIMIT;

  const row = (file: MagnetEntry, position: number, nested: boolean) => {
    const checked = selected.has(position);
    const kind = kindOf(file), folder = folderOf(file);
    return <div className={`download-candidate magnet-file${checked ? " is-selected" : ""}${nested ? " is-nested" : ""}`} key={file.index}>
      <label className="download-candidate-check"><Checkbox checked={checked} disabled={disabled} label={`下载 ${file.path}`} onChange={value => toggle(position, value)} /></label>
      <span className="download-candidate-tile"><FileTile kind={kind} /></span>
      <div className="download-candidate-copy">
        <strong className="download-candidate-name" title={file.path}>{baseName(file)}</strong>
        <div className="download-candidate-meta">
          <span>{SUBTITLE.test(file.path) ? "字幕" : kindLabel(kind)}</span>
          <span>{formatBytes(file.size)}</span>
          {folder && (sort === "size" || !nested) && <span className="is-folder" title={folder}><Icon name="folder" size={12} />{folder.slice(0, -1)}</span>}
        </div>
      </div>
    </div>;
  };

  return <div className="download-candidate-section magnet-review">
    <div className="magnet-summary">
      <Icon name="link" size={16} />
      <div className="magnet-summary-copy">
        <strong title={info.name}>{info.name || "磁力链接"}</strong>
        <small>{files.length} 个文件 · 共 {formatBytes(total)}{info.via ? ` · 经 ${info.via} 连接` : ""}</small>
      </div>
    </div>
    {files.length > 1 && <div className="magnet-toolbar">
      <div className="filter-chips magnet-groups" role="group" aria-label="按类型筛选">
        <button type="button" className={`filter-chip${group === "" ? " is-active" : ""}`} aria-pressed={group === ""} onClick={() => setGroup("")}>全部 <span>{files.length}</span></button>
        {GROUPS.filter(([key]) => counts.get(key)).map(([key, label]) =>
          <button type="button" key={key} className={`filter-chip${group === key ? " is-active" : ""}`} aria-pressed={group === key} onClick={() => setGroup(current => current === key ? "" : key)}>
            {label} <span>{counts.get(key)}</span></button>)}
      </div>
      <div className="magnet-tools">
        {files.length > 8 && <input className="input magnet-search" type="search" value={query} placeholder="查找文件" aria-label="查找文件" spellCheck={false} onChange={event => setQuery(event.target.value)} />}
        <select className="input magnet-sort" value={sort} aria-label="排列方式" onChange={event => setSort(event.target.value as Sort)}>
          <option value="path">按目录</option><option value="size">按大小</option>
        </select>
      </div>
    </div>}
    <div className="download-review-bar">
      {files.length > 1 && <label className="download-review-select" title={limited ? `最多选择 ${MAGNET_SELECT_LIMIT} 个，超出的部分不会勾选` : undefined}>
        <Checkbox checked={allVisible} indeterminate={visibleChecked > 0 && !allVisible} disabled={disabled || !visible.length} label={group || query ? "选择筛选出的文件" : "全选"}
          onChange={value => setMany(visible.map(item => item.position), value)} />
        <span>{group || query ? "选择筛选结果" : "全选"}</span></label>}
      <span className="download-review-count" role="status">已选 <strong>{selected.size}</strong> / {files.length} 个{over && <span className="field-error"> · 最多 {MAGNET_SELECT_LIMIT} 个</span>}</span>
      {selectedSize > 0 && <span className="download-review-size">{formatBytes(selectedSize)}</span>}
      {selected.size > 0 && <button type="button" className="link-button" disabled={disabled} onClick={() => onChange(new Set())}>清除</button>}
    </div>
    <div className="download-candidates is-magnet" role="group" aria-label="选择要下载的文件">
      {!visible.length && <p className="magnet-empty muted">没有符合条件的文件</p>}
      {sort === "size" ? visible.map(({ file, position }) => row(file, position, false))
        : [...folders].map(([folder, positions]) => {
          const checkedCount = positions.filter(position => selected.has(position)).length;
          const size = positions.reduce((sum, position) => sum + files[position].size, 0);
          return <div className="magnet-folder" key={folder || "/"} role="group" aria-label={folder || "根目录"}>
            {folder && <div className="magnet-folder-head">
              <label className="download-candidate-check"><Checkbox checked={checkedCount === positions.length} indeterminate={checkedCount > 0 && checkedCount < positions.length}
                disabled={disabled} label={`选择目录 ${folder}`} onChange={value => setMany(positions, value)} /></label>
              <Icon name="folder" size={14} />
              <strong title={folder}>{folder.slice(0, -1)}</strong>
              <small>{positions.length} 个 · {formatBytes(size)}</small>
            </div>}
            {positions.map(position => row(files[position], position, Boolean(folder)))}
          </div>;
        })}
    </div>
  </div>;
}

/** 解析进度的说明文字。 */
export function magnetProgressText(progress: { stage: string; trackers: { total: number; ok: number; failed: number }; peers: number; via: string } | null) {
  if (!progress) return "正在连接…";
  const parts: string[] = [];
  const { total, ok, failed } = progress.trackers;
  if (total) parts.push(ok ? `${ok}/${total} 个 Tracker 可用` : failed >= total ? "Tracker 均无法访问" : `正在联系 ${total} 个 Tracker`);
  parts.push(progress.peers ? `已连接 ${progress.peers} 个节点` : "正在查找节点");
  if (progress.stage === "metadata" || progress.peers) parts.push("正在获取文件列表");
  return parts.join(" · ") + (progress.via ? `（经 ${progress.via}）` : "");
}
