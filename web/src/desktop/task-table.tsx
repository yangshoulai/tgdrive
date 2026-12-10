/**
 * 传输与本机存储共用的任务表：上方一行筛选（状态分段、搜索、批量操作），下方是与文件列表同规格的单行表格。
 * 行高固定，只渲染可见的行，几千条记录也不会卡；名称、状态、大小、时间、操作五列对齐。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Icon, Segmented, type IconName } from "../ui";

/** 「今天 10:21」「昨天」「12月3日」「2024年5月1日」：与访达一致，近处精确、远处简短。 */
export function formatWhen(seconds: number | null | undefined) {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000), now = new Date();
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diff = Math.round((day(now) - day(date)) / 86400000);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (diff === 0) return `今天 ${time}`;
  if (diff === 1) return `昨天 ${time}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

export type TaskRow = {
  key: string;
  icon: ReactNode;
  name: string;
  /** 名称后面的灰色补充（所在位置等） */
  sub?: string;
  /** 最右侧一列的本机状态图标，与文件列表的本机状态列一致 */
  badge?: ReactNode;
  title?: string;
  /** 状态列：文字；有 progress 时在文字前画进度条（null 表示总量未知） */
  status: ReactNode;
  progress?: number | null;
  tone?: "error" | "muted" | "accent";
  size?: string;
  time?: string;
  /** 行内操作（图标按钮），悬停或选中时显示；失败、暂停等需要处理的行一直显示 */
  actions?: ReactNode;
  pinActions?: boolean;
  onOpen?: () => void;
  onMenu?: (event: MouseEvent) => void;
  /** 各列的排序值；没有给出的列按显示文字排序 */
  sort?: { status?: string | number; size?: number; time?: number };
};

export type SortColumn = "name" | "status" | "size" | "time";
export type SortState = { key: SortColumn; desc: boolean } | null;
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
function sortValue(row: TaskRow, key: SortColumn): string | number {
  if (key === "name") return row.name;
  if (key === "status") return row.sort?.status ?? (typeof row.status === "string" ? row.status : "");
  if (key === "size") return row.sort?.size ?? -1;
  return row.sort?.time ?? 0;
}
function readSort(storeKey: string | undefined): SortState {
  if (!storeKey) return null;
  try {
    const value = JSON.parse(localStorage.getItem(`tessera:task-sort:${storeKey}`) ?? "null");
    return value && ["name", "status", "size", "time"].includes(value.key) ? { key: value.key, desc: Boolean(value.desc) } : null;
  } catch { return null; }
}

/** 行内图标按钮：统一尺寸与提示。 */
export function RowAction({ icon, label, onClick, tone }: { icon: IconName; label: string; onClick: () => void; tone?: "danger" }) {
  return <button type="button" className={`dk-icon-button${tone ? ` is-${tone}` : ""}`} title={label} aria-label={label}
    onClick={event => { event.stopPropagation(); onClick(); }} onDoubleClick={event => event.stopPropagation()}><Icon name={icon} size={14} /></button>;
}

export type FilterOption<T extends string> = { value: T; label: string; count?: number };

export function TaskFilterBar<T extends string>({ label, value, options, onChange, query, onQuery, placeholder, actions }: {
  label: string; value: T; options: FilterOption<T>[]; onChange: (value: T) => void;
  query: string; onQuery: (value: string) => void; placeholder: string; actions?: ReactNode;
}) {
  return <div className="dk-task-filter">
    {options.length > 1 && <Segmented label={label} showLabels value={value} onChange={onChange} options={options.map(option => ({ ...option, count: option.count || undefined }))} />}
    <label className="dk-task-search">
      <Icon name="search" size={14} />
      <input type="search" value={query} placeholder={placeholder} aria-label={placeholder} onChange={event => onQuery(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape" && query) { event.stopPropagation(); onQuery(""); } }} />
    </label>
    {actions && <div className="dk-task-filter-actions">{actions}</div>}
  </div>;
}

/** 名称、所在位置与状态文字都参与搜索（不区分大小写）。 */
export function matchQuery(query: string, ...values: (string | null | undefined)[]) {
  const text = query.trim().toLowerCase();
  return !text || values.some(value => value?.toLowerCase().includes(text));
}

const OVERSCAN = 8;

/**
 * 点表头排序：第一次按该列的常用方向（大小、时间从大到新，文字从 A 到 Z），再点反向，第三次回到页面的默认顺序
 * （如传输页的「进行中在前」）。sortKey 给出时记住选择。
 */
export function TaskTable({ rows: source, label, columns = { status: "状态", size: "大小", time: "时间" }, empty, sortKey, sorting }: {
  rows: TaskRow[]; label: string; columns?: { status: string; size: string; time: string }; empty?: ReactNode; sortKey?: string;
  /** 由服务端排序的列表（如离线下载）：只有 columns 中的列可点，行按给出的顺序显示，不在本地重排。 */
  sorting?: { value: SortState; onChange: (value: SortState) => void; columns: SortColumn[] };
}) {
  const [localSort, setSortState] = useState<SortState>(() => readSort(sortKey));
  const sort = sorting ? sorting.value : localSort;
  const setSort = (value: SortState) => {
    if (sorting) { sorting.onChange(value); return; }
    setSortState(value);
    if (sortKey) { try { localStorage.setItem(`tessera:task-sort:${sortKey}`, JSON.stringify(value)); } catch { /* 存储不可用时只在本次有效 */ } }
  };
  const choose = (key: SortColumn) => {
    const natural = key === "size" || key === "time";
    if (sort?.key !== key) setSort({ key, desc: natural });
    else if (sort.desc === natural) setSort({ key, desc: !natural });
    else setSort(null);
  };
  const rows = useMemo(() => {
    if (!sort || sorting) return source;
    const direction = sort.desc ? -1 : 1;
    return source.map((row, index) => ({ row, index })).sort((a, b) => {
      const x = sortValue(a.row, sort.key), y = sortValue(b.row, sort.key);
      const order = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
      return order * direction || a.index - b.index;
    }).map(item => item.row);
  }, [source, sort, Boolean(sorting)]);
  const header = (key: SortColumn, text: string, className = "") => text && (!sorting || sorting.columns.includes(key))
    ? <span role="columnheader" className={className} aria-sort={sort?.key === key ? sort.desc ? "descending" : "ascending" : undefined}>
      <button type="button" className={`dk-th${sort?.key === key ? " is-sorted" : ""}`} title={sort?.key === key ? "再次点击切换顺序" : `按${text}排序`} onClick={() => choose(key)}>
        <span>{text}</span>{sort?.key === key && <Icon name={sort.desc ? "chevronDown" : "chevronUp"} size={11} />}
      </button>
    </span>
    : <span role="columnheader" className={className}>{text && <span className="dk-th is-static">{text}</span>}</span>;
  const body = useRef<HTMLDivElement>(null);
  const [rowHeight, setRowHeight] = useState(36);
  const [range, setRange] = useState<[number, number]>([0, 60]);
  const [selected, setSelected] = useState<string | null>(null);

  // 行高取自样式（随列表密度变化），可见范围按外层滚动容器计算。
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const value = parseFloat(getComputedStyle(element).getPropertyValue("--task-row"));
    if (value > 0 && value !== rowHeight) setRowHeight(value);
  });
  useEffect(() => {
    const element = body.current;
    if (!element) return;
    let scroller: HTMLElement | null = element.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const target = scroller ?? document.documentElement;
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = element.getBoundingClientRect().top - target.getBoundingClientRect().top;
      const start = Math.max(0, Math.floor(-top / rowHeight) - OVERSCAN);
      const end = Math.ceil((target.clientHeight - top) / rowHeight) + OVERSCAN;
      setRange(current => current[0] === start && current[1] === end ? current : [start, end]);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    (scroller ?? window).addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(target);
    return () => { (scroller ?? window).removeEventListener("scroll", schedule); observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [rowHeight, rows.length]);

  const start = Math.min(range[0], rows.length), end = Math.min(Math.max(range[1], start), rows.length);
  const visible = useMemo(() => rows.slice(start, end), [rows, start, end]);
  if (!rows.length) return <>{empty}</>;
  const hasBadge = rows.some(row => row.badge !== undefined);
  return <div className={`dk-task-table${hasBadge ? " has-badge" : ""}`} role="table" aria-label={label} aria-rowcount={rows.length + 1}>
    <div className="dk-task-head" role="row">
      {header("name", "名称")}{header("status", columns.status)}
      {header("size", columns.size, "is-end")}{header("time", columns.time)}<span role="columnheader" aria-label="操作" />
      {hasBadge && <span role="columnheader" className="dk-task-col-badge" aria-label="本机状态" title="本机状态"><Icon name="hardDrive" size={13} /></span>}
    </div>
    <div ref={body} className="dk-task-body" role="rowgroup" style={{ height: rows.length * rowHeight }}>
      {visible.map((row, index) => <div key={row.key} role="row" aria-rowindex={start + index + 2}
        className={`dk-task-row${row.tone ? ` is-${row.tone}` : ""}${row.pinActions ? " has-pinned" : ""}${selected === row.key ? " is-selected" : ""}`}
        style={{ transform: `translateY(${(start + index) * rowHeight}px)` }} title={row.title}
        onClick={() => setSelected(row.key)} onDoubleClick={row.onOpen}
        onContextMenu={row.onMenu && (event => { event.preventDefault(); setSelected(row.key); row.onMenu!(event); })}>
        <span role="cell" className="dk-task-cell-name">
          <span className="dk-task-glyph">{row.icon}</span>
          <span className="dk-task-label">{row.name}</span>
          {row.sub && <small>{row.sub}</small>}
        </span>
        <span role="cell" className="dk-task-cell-status">
          {row.progress !== undefined && <span className={`dk-task-bar${row.progress === null ? " is-unknown" : ""}`} aria-hidden="true">
            <i style={row.progress === null ? undefined : { width: `${Math.max(0, Math.min(100, row.progress))}%` }} />
          </span>}
          <span className="dk-task-status-text">{row.status}</span>
        </span>
        <span role="cell" className="dk-task-cell-size">{row.size ?? ""}</span>
        <span role="cell" className="dk-task-cell-time">{row.time ?? ""}</span>
        <span role="cell" className="dk-task-cell-actions">{row.actions}</span>
        {hasBadge && <span role="cell" className="dk-task-cell-badge">{row.badge}</span>}
      </div>)}
    </div>
  </div>;
}
