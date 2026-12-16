import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

// 小目录直接渲染。大目录保留完整排序和选择范围，视口上下预留半屏。
const DIRECT = 120;
type Range = { start: number; end: number; before: number; after: number };
const initial: Range = { start: 0, end: DIRECT, before: 0, after: 0 };

export function useFileViewport(surface: RefObject<HTMLDivElement>, count: number, grid: boolean, gridSize?: number) {
  const [range, setRange] = useState(initial);
  const jump = useRef<((index: number, center: boolean, offset?: number) => void) | null>(null);
  useLayoutEffect(() => {
    if (count <= DIRECT) return;
    // 分享与回收站的操作栏固定在表格之外；普通目录由外层工作区滚动。
    const area = surface.current?.closest<HTMLElement>(".dk-collection > .dk-files, .dk-content");
    const body = surface.current?.querySelector<HTMLElement>(grid ? ".dk-grid" : ".dk-file-rows");
    if (!area || !body) return;
    let frame = 0, columns = 1, pitch = 0, minOffset = Infinity, maxOffset = -Infinity;
    let renderedTop = -Infinity, renderedBottom = Infinity;
    const top = () => body.getBoundingClientRect().top - area.getBoundingClientRect().top;
    const update = () => {
      frame = 0;
      if (!pitch) return;
      const offset = -top(), height = area.clientHeight;
      // 还有至少四分之一屏的余量时复用整批节点，也不触发本机状态查询。
      if (offset >= minOffset && offset <= maxOffset) return;
      const rows = Math.ceil(count / columns);
      // 网格需要提前挂载下一批封面，留出读取与异步解码时间。
      const buffer = grid ? Math.max(height / 2, pitch * 2) : height / 2;
      const first = Math.max(0, Math.min(rows - 1, Math.floor((offset - buffer) / pitch)));
      const last = Math.min(rows, Math.max(first + 1, Math.ceil((offset + height + buffer) / pitch)));
      const start = first * columns, end = Math.min(count, last * columns);
      const before = first * pitch, after = (rows - last) * pitch;
      // 在滚动坐标系里记住上一批节点覆盖的区间，常规滚动不额外读取布局。
      renderedTop = first === 0 ? -Infinity : area.scrollTop - offset + before;
      renderedBottom = last === rows ? Infinity : area.scrollTop - offset + last * pitch;
      const reserve = grid ? Math.max(height / 4, buffer - pitch) : height / 4;
      minOffset = first === 0 ? -Infinity : before + reserve;
      maxOffset = last === rows ? Infinity : last * pitch - height - reserve;
      setRange(old => old.start === start && old.end === end && old.before === before && old.after === after
        ? old : { start, end, before, after });
    };
    const measure = () => {
      const first = body.firstElementChild;
      if (!first) return;
      const style = getComputedStyle(body);
      columns = grid ? style.gridTemplateColumns.split(" ").length : 1;
      pitch = first.getBoundingClientRect().height + (parseFloat(style.rowGap) || 0);
      minOffset = Infinity;
      maxOffset = -Infinity;
      if (frame) cancelAnimationFrame(frame);
      update();
    };
    // Home、End、快速查看翻页及助手定位都可能跳到尚未挂载的项目。
    jump.current = (index, center, offset) => {
      if (!pitch) return;
      const y = top() + Math.floor(index / columns) * pitch;
      const header = grid ? 0 : body.offsetTop;
      const height = area.clientHeight;
      area.scrollTop += offset !== undefined ? y - Math.max(header, Math.min(offset, height - pitch))
        : center ? y - (height + header - pitch) / 2
        : y < header ? y - header : Math.max(0, y + pitch - height);
      if (frame) cancelAnimationFrame(frame);
      update();
    };
    const schedule = () => {
      const y = area.scrollTop;
      if (y >= renderedBottom || y + area.clientHeight <= renderedTop) {
        // 跨屏拖动时旧节点已经全部离开视口，不能再多等一次绘制。
        if (frame) cancelAnimationFrame(frame);
        flushSync(update);
      } else if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(body, { box: "border-box" });
    area.addEventListener("scroll", schedule, { passive: true });
    measure();
    return () => {
      jump.current = null;
      area.removeEventListener("scroll", schedule);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [surface, count, grid, gridSize]);

  const reveal = (index: number, id: string, center = false, offset?: number) => {
    if (jump.current) { jump.current(index, center, offset); return; }
    const row = document.getElementById(id);
    const area = row?.closest<HTMLElement>(".dk-content");
    if (row && area && offset !== undefined) {
      const box = row.getBoundingClientRect(), header = grid ? 0 : row.parentElement!.offsetTop;
      area.scrollTop += box.top - area.getBoundingClientRect().top - Math.max(header, Math.min(offset, area.clientHeight - box.height));
    } else row?.scrollIntoView({ block: center ? "center" : "nearest" });
  };
  return { ...(count <= DIRECT || range.start >= count ? { ...initial, end: Math.min(count, DIRECT) } : range), reveal };
}
