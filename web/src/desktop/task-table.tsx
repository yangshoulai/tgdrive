/**
 * 传输与本机存储共用的任务表：上方一行筛选（状态分段、搜索、批量操作），下方是与文件列表同规格的单行表格。
 * 行高固定，只渲染可见的行，几千条记录也不会卡；名称、状态、大小、时间、操作五列对齐。
 */
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Checkbox, Icon, Pagination, Segmented, toast, type IconName } from "../ui";
import { usePageSize } from "../pagination";
import { useTaskBatch, type BatchAction } from "./task-batch";
import { useFileMenu } from "./file-menu";
export { formatFileDate as formatWhen } from "../ui";

/** 分页放在工作区滚动容器外，短页和末页也保持在状态栏上方。 */
export const TaskPagerHost = createContext<HTMLDivElement | null>(null);
export function TaskPagination(props: ComponentProps<typeof Pagination>) {
  const host = useContext(TaskPagerHost);
  return host && createPortal(<footer className="dk-task-pages"><Pagination {...props} arrows /></footer>, host);
}

export type TaskAction = { id: string; label: string; enabled?: boolean; run: () => void };
type TaskMenu = (TaskAction | { separator: true })[];
export type TaskRow = {
  key: string;
  icon: ReactNode;
  name: string;
  /** 名称的显示内容（如标出查询词），默认就是 name */
  label?: ReactNode;
  /** 名称后面的灰色补充（所在位置等） */
  sub?: ReactNode;
  /** 「执行」列（下载任务：本机／服务器），表格给出 columns.runner 时显示 */
  runner?: ReactNode;
  /** 「保存到」列，表格给出 columns.place 时显示 */
  place?: string;
  /** 最右侧一列的本机状态图标，与文件列表的本机状态列一致 */
  badge?: ReactNode;
  title?: string;
  /** 状态列：文字；有 progress 时在文字下方画进度条（null 表示总量未知） */
  status: ReactNode;
  progress?: number | null;
  tone?: "error" | "muted" | "accent";
  size?: string;
  time?: string;
  /** 行内操作（图标按钮），悬停或选中时显示；失败、暂停等需要处理的行一直显示 */
  actions?: ReactNode;
  pinActions?: boolean;
  onOpen?: () => void;
  menu?: () => TaskMenu;
  more?: boolean;
  /** 各列的排序值；没有给出的列按显示文字排序 */
  sort?: { status?: string | number; size?: number; time?: number };
};

/** 很长的列表先提供排序字段，可见时才生成图标、格式化文字和操作。 */
export type DeferredTaskRow = Pick<TaskRow, "key" | "name" | "sort"> & { render: () => TaskRow };
type TaskSource = TaskRow | DeferredTaskRow;

export type SortColumn = "name" | "status" | "size" | "time";
export type SortState = { key: SortColumn; desc: boolean } | null;
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
function sortValue(row: TaskSource, key: SortColumn): string | number {
  if (key === "name") return row.name;
  if (key === "status") return row.sort?.status ?? ("status" in row && typeof row.status === "string" ? row.status : "");
  if (key === "size") return row.sort?.size ?? -1;
  return row.sort?.time ?? 0;
}
export function readSort(storeKey: string | undefined): SortState {
  if (!storeKey) return null;
  try {
    const value = JSON.parse(localStorage.getItem(`tessera:task-sort:${storeKey}`) ?? "null");
    return value && ["name", "status", "size", "time"].includes(value.key) ? { key: value.key, desc: Boolean(value.desc) } : null;
  } catch { return null; }
}

/** 行内图标按钮：统一尺寸与提示。 */
export function RowAction({ icon, label, onClick, tone, text }: { text?: string; icon: IconName; label: string; onClick: () => void; tone?: "danger" }) {
  return <button type="button" className={`${text ? "dk-task-text-action" : "dk-icon-button"}${tone ? ` is-${tone}` : ""}`} title={label} aria-label={label}
    onClick={event => { event.stopPropagation(); onClick(); }} onDoubleClick={event => event.stopPropagation()}>{text ?? <Icon name={icon} size={14} />}</button>;
}

export type FilterOption<T extends string> = { value: T; label: string; count?: number };

export function TaskSearch({ query, onQuery, placeholder }: { query: string; onQuery: (value: string) => void; placeholder: string }) {
  return <label className="dk-task-search">
    <Icon name="search" size={14} />
    <input type="search" value={query} placeholder={placeholder} aria-label={placeholder} onChange={event => onQuery(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape" && query) { event.stopPropagation(); onQuery(""); } }} />
  </label>;
}

export function TaskFilterBar<T extends string>({ label, value, options, onChange, query, onQuery, placeholder, actions, types }: {
  label: string; value: T; options: FilterOption<T>[]; onChange: (value: T) => void;
  query: string; onQuery: (value: string) => void; placeholder: string; actions?: ReactNode; types?: ReactNode;
}) {
  return <div className="dk-task-filter">
    {options.length > 1 && <Segmented label={label} showLabels value={value} onChange={onChange} options={options.map(option => ({ ...option, count: option.count || undefined }))} />}
    {types}
    <div className="dk-task-commands">
      <TaskSearch query={query} onQuery={onQuery} placeholder={placeholder} />
      {actions && <div className="dk-task-filter-actions">{actions}</div>}
    </div>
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
export function TaskTable({ rows: source, label, columns = { status: "状态", size: "大小", time: "时间" }, empty, sortKey, sorting, batch, scope, onHold, peek }: {
  /** 批量操作；没有时不显示勾选列。 */ batch: BatchAction[]; scope: string;
  rows: TaskSource[]; label: string; empty?: ReactNode; sortKey?: string;
  /** 有选中项或右键菜单开着时为真：后台自动刷新的列表这时先不要换行。 */ onHold?: (held: boolean) => void;
  /** runner、place 给出时在名称后加「执行」「保存到」两列（下载任务页）；只给 place 时加一列位置（同步的最近活动）；智能索引用作「索引状态」「所在目录」。 */
  columns?: { status: string; size: string; time: string; runner?: string; place?: string };
  /** 由服务端排序的列表（如离线下载）：只有 columns 中的列可点，行按给出的顺序显示，不在本地重排。 */
  sorting?: { value: SortState; onChange: (value: SortState) => void; columns: SortColumn[] };
  /** 单击或用键盘移到一行时，在旁边显示它的预览（智能索引）。 */ peek?: { current?: string; show: (key: string) => void };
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
  const ordered = useMemo(() => {
    if (!sort || sorting) return source;
    const direction = sort.desc ? -1 : 1;
    return source.map((row, index) => ({ row, index })).sort((a, b) => {
      const x = sortValue(a.row, sort.key), y = sortValue(b.row, sort.key);
      const order = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
      return order * direction || a.index - b.index;
    }).map(item => item.row);
  }, [source, sort, Boolean(sorting)]);
  // 下载任务已有各自的分页来源。其余本机列表在完整筛选、排序后分页，勾选仅针对本页。
  const { pageSize, changePageSize, sizes } = usePageSize(`tessera:task-page:${sortKey}`);
  const pageScope = JSON.stringify([scope, sort, pageSize]);
  const [position, setPosition] = useState({ scope: pageScope, page: 1 });
  const pages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const page = position.scope === pageScope ? Math.min(position.page, pages) : 1;
  const goto = (page: number) => setPosition({ scope: pageScope, page });
  const rows = useMemo(() => sorting ? ordered : ordered.slice((page - 1) * pageSize, page * pageSize), [ordered, page, pageSize, Boolean(sorting)]);
  const header = (key: SortColumn, text: string, className = "") => text && (!sorting || sorting.columns.includes(key))
    ? <span role="columnheader" className={className} aria-sort={sort?.key === key ? sort.desc ? "descending" : "ascending" : undefined}>
      <button type="button" className={`dk-th${sort?.key === key ? " is-sorted" : ""}`} title={sort?.key === key ? "再次点击切换顺序" : `按${text}排序`} onClick={() => choose(key)}>
        <span>{text}</span>{sort?.key === key && <Icon name={sort.desc ? "chevronDown" : "chevronUp"} size={11} />}
      </button>
    </span>
    : <span role="columnheader" className={className}>{text && <span className="dk-th is-static">{text}</span>}</span>;
  const selection = useTaskBatch(rows, batch, JSON.stringify([pageScope, page]));
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (position.scope !== pageScope || position.page !== page) goto(page);
    const scroller = body.current?.closest(".dk-content");
    if (scroller) scroller.scrollTop = 0;
  }, [pageScope, page]);
  const [rowHeight, setRowHeight] = useState(36);
  // 首次布局后再挂载实际需要的行，避免启动时批量读取视口外的封面。
  const [range, setRange] = useState<[number, number]>([0, 0]);

  // 行高取自样式（随列表密度变化），可见范围按外层滚动容器计算。
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const value = parseFloat(getComputedStyle(element).getPropertyValue("--task-row"));
    if (value > 0 && value !== rowHeight) setRowHeight(value);
  });
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    let scroller: HTMLElement | null = element.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const target = scroller ?? document.documentElement;
    const height = parseFloat(getComputedStyle(element).getPropertyValue("--task-row")) || rowHeight;
    let frame = 0, renderedTop = -Infinity, renderedBottom = Infinity;
    const update = () => {
      frame = 0;
      const top = element.getBoundingClientRect().top - target.getBoundingClientRect().top;
      const first = Math.max(0, Math.floor(-top / height));
      const last = Math.ceil((target.clientHeight - top) / height);
      // 按小批次更新窗口，避免滚过每一行都重绘整屏按钮。
      const step = OVERSCAN / 2;
      const start = Math.max(0, Math.floor(first / step) * step - OVERSCAN);
      const end = Math.ceil(last / step) * step + OVERSCAN;
      renderedTop = target.scrollTop + top + start * height;
      renderedBottom = target.scrollTop + top + end * height;
      setRange(current => current[0] === start && current[1] === end ? current : [start, end]);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    const scroll = () => {
      if (target.scrollTop >= renderedBottom || target.scrollTop + target.clientHeight <= renderedTop) {
        if (frame) cancelAnimationFrame(frame);
        flushSync(update);
      } else schedule();
    };
    (scroller ?? window).addEventListener("scroll", scroll, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(target);
    return () => { (scroller ?? window).removeEventListener("scroll", scroll); observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [rowHeight, rows.length, selection.some]);

  const start = Math.min(range[0], rows.length), end = Math.min(Math.max(range[1], start), rows.length);
  const visible = useMemo(() => rows.slice(start, end).map(row => "render" in row ? row.render() : row), [rows, start, end]);
  const menu = useFileMenu(body, "task");
  const hold = useRef(onHold); hold.current = onHold;
  const held = selection.some || menu.open;
  useEffect(() => { if (!held) return; hold.current?.(true); return () => hold.current?.(false); }, [held]);
  const latest = useRef(visible);
  useLayoutEffect(() => {
    if (menu.target) {
      const previous = latest.current.find(row => row.key === menu.target);
      const current = visible.find(row => row.key === menu.target);
      if (!current?.menu || previous?.name !== current.name) menu.reset();
    }
    latest.current = visible;
  }, [visible, menu.target]);
  const openMenu = (row: TaskRow, trigger: HTMLElement, point?: { x: number; y: number }) => {
    const actions = row.menu?.();
    if (!actions?.length) return;
    // 原生菜单跨进程只传描述。打开期间任务可能完成、被清理或换序，执行时重新核对操作。
    const items = actions.map(item => "separator" in item ? item : { id: item.id, label: item.label, enabled: item.enabled });
    menu.show(items, id => {
      const current = latest.current.find(item => item.key === row.key)?.menu?.();
      const action = current?.find(item => "id" in item && item.id === id);
      if (!action || !("run" in action) || action.enabled === false ||
          !items.some(item => "id" in item && item.id === id && item.label === action.label)) {
        toast.info("任务状态已变化，请重新打开菜单"); return;
      }
      action.run();
    }, { target: row.key, trigger, point });
  };
  if (!rows.length) return <>{empty}</>;
  const hasBadge = visible.some(row => row.badge !== undefined);
  const where = Boolean(columns.runner && columns.place), placed = !where && Boolean(columns.place), checks = batch.length > 0;
  return <><div className={`dk-task-table${hasBadge ? " has-badge" : ""}${where ? " has-where" : placed ? " has-place" : ""}${checks ? "" : " no-check"}`} role="table" aria-label={label} aria-rowcount={rows.length + 1}>
    {selection.dialog}
    <div className={`dk-task-head${selection.some ? " is-selecting" : ""}`} role="row">
      {checks && <span className="dk-task-check" role="columnheader">
        <Checkbox label="全选当前页" checked={selection.all} indeterminate={selection.some && !selection.all}
          disabled={!selection.any || selection.busy} onChange={selection.selectAll} />
      </span>}
      {selection.toolbar || <>
      {header("name", "名称")}
      {where && <><span role="columnheader" className="dk-task-col-runner"><span className="dk-th is-static">{columns.runner}</span></span>
        <span role="columnheader" className="dk-task-col-place"><span className="dk-th is-static">{columns.place}</span></span></>}
      {placed && <span role="columnheader" className="dk-task-col-place"><span className="dk-th is-static">{columns.place}</span></span>}
      {header("status", columns.status)}
      {header("size", columns.size, "is-end dk-task-col-size")}{header("time", columns.time, "dk-task-col-time")}<span role="columnheader" aria-label="操作" />
      {hasBadge && <span role="columnheader" className="dk-task-col-badge" aria-label="本机状态" title="本机状态"><Icon name="hardDrive" size={13} /></span>}
      </>}
    </div>
    <div ref={body} className="dk-task-body" role="rowgroup" style={{ height: rows.length * rowHeight }}>
      {visible.map((row, index) => <div key={row.key} role="row" aria-rowindex={start + index + 2}
        tabIndex={row.menu || row.onOpen ? 0 : undefined}
        className={`dk-task-row${selection.selected.has(row.key) ? " is-selected" : ""}${menu.target === row.key ? " is-menu-target" : ""}${row.tone ? ` is-${row.tone}` : ""}${row.pinActions ? " has-pinned" : ""}${peek?.current === row.key ? " is-peeked" : ""}`}
        style={{ transform: `translateY(${(start + index) * rowHeight}px)` }} title={row.title}
        onDoubleClick={row.onOpen}
        // 点行选择（task-batch.tsx 的 pick）；行内按钮、链接和勾选框各自处理。
        onClick={event => { if (!(event.target as HTMLElement).closest("button, a, input, label, .dk-task-check")) { selection.pick(row.key, event); peek?.show(row.key); } }}
        onFocus={peek && (event => { if (event.target === event.currentTarget && event.currentTarget.matches(":focus-visible")) peek.show(row.key); })}
        onKeyDown={event => {
          if (event.defaultPrevented) return;
          if (row.menu && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
            event.preventDefault(); openMenu(row, event.currentTarget);
          } else if (event.key === "Enter" && event.target === event.currentTarget && row.onOpen) {
            event.preventDefault(); row.onOpen();
          }
        }}
        onContextMenu={row.menu && (event => {
          event.preventDefault(); openMenu(row, event.currentTarget, { x: event.clientX, y: event.clientY });
        })}>
        {checks && <span role="cell" className="dk-task-check" onDoubleClick={event => event.stopPropagation()}>
          <Checkbox label={`选择 ${row.name}`} checked={selection.selected.has(row.key)} disabled={selection.busy || !selection.selectable(row.key)}
            onChange={checked => selection.toggle(row.key, checked)} />
        </span>}
        <span role="cell" className="dk-task-cell-name">
          <span className="dk-task-glyph">{row.icon}</span>
          <span className="dk-task-label">{row.label ?? row.name}</span>
          {row.sub && <small>{row.sub}</small>}
        </span>
        {where && <><span role="cell" className="dk-task-cell-runner">{row.runner}</span>
          <span role="cell" className="dk-task-cell-place" title={row.place}>{row.place}</span></>}
        {placed && <span role="cell" className="dk-task-cell-place" title={row.place}>{row.place}</span>}
        <span role="cell" className={`dk-task-cell-status${row.progress !== undefined ? " has-progress" : ""}`}>
          {row.progress !== undefined && <span className={`dk-task-bar${row.progress === null ? " is-unknown" : ""}`} aria-hidden="true">
            <i style={row.progress === null ? undefined : { width: `${Math.max(0, Math.min(100, row.progress))}%` }} />
          </span>}
          <span className="dk-task-status-text" title={typeof row.status === "string" ? row.status : undefined}>{row.status}</span>
        </span>
        <span role="cell" className="dk-task-cell-size">{row.size ?? ""}</span>
        <span role="cell" className="dk-task-cell-time">{row.time ?? ""}</span>
        <span role="cell" className="dk-task-cell-actions">{row.actions}
          {row.more && row.menu && <button type="button" className="dk-icon-button" title="更多操作" aria-label="更多操作" aria-haspopup="menu"
            aria-expanded={menu.target === row.key} onDoubleClick={event => event.stopPropagation()} onClick={event => {
              const bounds = event.currentTarget.getBoundingClientRect();
              openMenu(row, event.currentTarget, { x: bounds.left, y: bounds.bottom });
            }}><Icon name="more" size={14} /></button>}
        </span>
        {hasBadge && <span role="cell" className="dk-task-cell-badge">{row.badge}</span>}
      </div>)}
    </div>
    {menu.popup}
  </div>
    {!sorting && ordered.length > sizes[0] &&
      <TaskPagination number={page} hasPrevious={page > 1} hasNext={page < pages}
        previous={() => goto(page - 1)} next={() => goto(page + 1)} goto={goto} loading={false} total={ordered.length} pageSize={pageSize} changePageSize={changePageSize} sizes={sizes} />}
  </>;
}
