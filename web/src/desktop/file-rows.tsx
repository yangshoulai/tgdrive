/** 文件列表的行与网格项。只接收自己的显示状态，事件通过同一个引用读取最新选择，滚动时可以复用。 */
import { memo, type DragEvent, type MouseEvent } from "react";
import * as api from "../api";
import { FileThumbnail, baseName, kindLabel, shareHasExpired, type FileKind } from "../files";
import { Icon, formatBytes, formatDateTime } from "../ui";
import { GridName } from "../user/files";
import { compactCover, gridCovers, recentCover } from "./cover-cache";
import { FolderCover, TypeIcon, rowCover } from "./file-icon";
import { entryKind, entryName, type Entry } from "./file-entries";
import { SelectCheck } from "./list-select";
import { LocalBadge, localAvailable } from "./local";
import type { LocalState } from "./native";
import { SyncFlag } from "./sync";
import { formatWhen } from "./task-table";

/** 列表里的图标：有封面的文件（图片、视频、音乐）显示小封面，其余显示类型图标。 */
function RowIcon({ entry, kind }: { entry: Entry; kind: FileKind }) {
  return <TypeIcon reuse kind={kind} cover={entry.kind === "file" ? rowCover(entry.file) : undefined} />;
}

export const rowId = (key: string) => `dk-item-${encodeURIComponent(key)}`;

export function gridColumns(node: HTMLElement | null) {
  const grid = node?.querySelector<HTMLElement>(".dk-grid");
  if (!grid) return 1;
  return Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length);
}

export type ItemHandlers = {
  locate: (entry: Entry, event: MouseEvent) => void; toggle: (entry: Entry, range: boolean) => void;
  open: (entry: Entry) => void; onOpenFolder: (prefix: string) => void;
  contextMenu: (entry: Entry, point: { x: number; y: number }) => void;
  dragStart: (event: DragEvent, entry: Entry) => void; folderDragOver: (event: DragEvent, entry: Entry) => void;
  folderDrop: (event: DragEvent, entry: Entry) => void; leave: (entry: Entry) => void;
};
export type ItemProps = { menuOpen: boolean; position: number; total: number; entry: Entry; selected: boolean; active: boolean; target: boolean;
  local: LocalState | undefined; unavailable: boolean; where?: string; actions: { current: ItemHandlers } };
const itemEvents = ({ entry, actions }: ItemProps) => ({
  "data-key": entry.key, draggable: true,
  onMouseDown: (event: MouseEvent) => {
    if (event.button === 0 && !(event.target as Element).closest("button, a, input, label")) actions.current.locate(entry, event);
  },
  onDoubleClick: () => actions.current.open(entry),
  onContextMenu: (event: MouseEvent) => { event.preventDefault(); actions.current.contextMenu(entry, { x: event.clientX, y: event.clientY }); },
  onDragStart: (event: DragEvent) => actions.current.dragStart(event, entry),
  onDragOver: (event: DragEvent) => actions.current.folderDragOver(event, entry),
  onDragLeave: () => actions.current.leave(entry),
  onDrop: (event: DragEvent) => actions.current.folderDrop(event, entry),
});

function ShareFlag({ entry }: { entry: Entry }) {
  const item = entry.kind === "file" ? entry.file : entry.share;
  if (!item?.public_token || api.isPrivatePath(entry.key)) return null;
  const expired = shareHasExpired(item);
  const label = expired ? "分享已过期" : item.public_has_password ? "已分享，需要访问密码" : "已分享";
  return <span className={`dk-flag ${expired ? "is-expired" : "is-public"}`} role="img" aria-label={label} title={label}>
    <Icon name={expired ? "clock" : item.public_has_password ? "lock" : "globe"} size={13} />
  </span>;
}

export const Row = memo(function Row(props: ItemProps) {
  const { entry, selected, target } = props;
  const kind = entryKind(entry);
  const file = entry.kind === "file" ? entry.file : null;
  const size = file ? file.size : entry.kind === "folder" ? entry.size : undefined;
  return <div id={rowId(entry.key)} className={`dk-row${selected ? " is-selected" : ""}${props.active ? " is-keyboard-target" : ""}${props.menuOpen ? " is-menu-target" : ""}${target ? " is-drop-target" : ""}${props.unavailable ? " is-unavailable" : ""}`} title={props.unavailable ? "离线时无法打开（仅云端）" : undefined} role="row" aria-rowindex={props.position + 1} aria-selected={selected} {...itemEvents(props)}>
    <span className="dk-col-check" role="gridcell"><SelectCheck selected={selected} name={entryName(entry)} onToggle={range => props.actions.current.toggle(entry, range)} /></span>
    <span className="dk-col-name" role="gridcell">
      <span className="dk-glyph"><RowIcon entry={entry} kind={kind} /></span>
      <span className="dk-name" title={entryName(entry)}>{file ? <GridName name={entryName(entry)} /> : entryName(entry)}</span>
      <ShareFlag entry={entry} />
      {file?.starred_at && <span className="dk-flag is-star" role="img" aria-label="已收藏" title="已收藏"><Icon name="star" size={12} filled /></span>}
      {entry.kind === "folder" && <SyncFlag folder={entry.key} />}
    </span>
    <span className="dk-col-date" role="gridcell" title={formatDateTime(file?.modified_at ?? (entry.kind === "folder" ? entry.modified : null))}>{formatWhen(file?.modified_at ?? (entry.kind === "folder" ? entry.modified : null))}</span>
    <span className="dk-col-size" role="gridcell">{size == null ? "—" : formatBytes(size)}</span>
    {props.where !== undefined
      ? <span className="dk-col-kind dk-col-where" role="gridcell"><button type="button" title={`打开「${api.privatePathLabel(props.where)}」`}
        onClick={event => { event.stopPropagation(); props.actions.current.onOpenFolder(props.where!); }} onDoubleClick={event => event.stopPropagation()}>{!props.where ? "全部文件" : props.where === api.PRIVATE_PREFIX ? "私密空间" : baseName(props.where)}</button></span>
      : <span className="dk-col-kind" role="gridcell">{kindLabel(kind)}</span>}
    {localAvailable && <span className="dk-col-local" role="gridcell"><LocalBadge state={props.local} folder={entry.kind === "folder"} /></span>}
  </div>;
});

export const GridItem = memo(function GridItem(props: ItemProps & { gridSize?: number }) {
  const { entry, selected, target } = props;
  const kind = entryKind(entry);
  const file = entry.kind === "file" ? entry.file : null;
  const thumb = file ? api.fileThumbnail(file) : undefined;
  const grid = file ? api.fileThumbnail(file, "grid") : undefined;
  const small = (grid !== thumb ? recentCover(thumb) : undefined) ?? compactCover(grid) ?? compactCover(thumb);
  const fallbackIcon = <TypeIcon kind={kind} size="grid" />;
  const previews = entry.kind === "folder" ? entry.previews : undefined;
  return <div id={rowId(entry.key)} className={`dk-tile${selected ? " is-selected" : ""}${props.active ? " is-keyboard-target" : ""}${props.menuOpen ? " is-menu-target" : ""}${target ? " is-drop-target" : ""}${props.unavailable ? " is-unavailable" : ""}`} title={props.unavailable ? "离线时无法打开（仅云端）" : undefined} role="option" aria-posinset={props.position} aria-setsize={props.total} aria-selected={selected} {...itemEvents(props)}>
    <div className="dk-tile-cover">
      {grid ? <FileThumbnail kind={kind} url={grid} cache={gridCovers} placeholder={small} fallbackIcon={fallbackIcon} /> : previews?.length ? <FolderCover previews={previews} size={props.gridSize} /> : fallbackIcon}
      <ShareFlag entry={entry} />
      {entry.kind === "folder" && <SyncFlag folder={entry.key} />}
      {props.local?.state !== "cloud" && <LocalBadge state={props.local} folder={entry.kind === "folder"} overlay />}
      <SelectCheck selected={selected} name={entryName(entry)} onToggle={range => props.actions.current.toggle(entry, range)} />
    </div>
    <span className="dk-tile-name" title={entryName(entry)}>{file ? <GridName name={entryName(entry)} /> : entryName(entry)}</span>
    <span className="dk-tile-meta">{file ? formatBytes(file.size) : formatWhen(entry.kind === "folder" ? entry.modified : null)}</span>
  </div>;
});
