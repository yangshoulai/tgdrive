/** 长列表按块挂载：远离视口的整块换成等高占位，行高不必一致，网格与列表通用。 */
import { Fragment, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";

export type BlocksHandle = {
  /** 让第 index 项挂载并进入视口附近；返回后由调用方按元素精确滚动。 */
  reveal: (index: number) => void;
};
/** 不超过这个数量时直接渲染，不产生额外的包裹层。 */
const DIRECT = 120;
const BLOCK = 48;
const MARGIN = 1200;

/** 观察器要以真正滚动的元素为根，外边距才会生效；整页滚动时返回 null。 */
function scrollRoot(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight + 1) return parent;
  }
  return null;
}

export function Blocks<T>({ items, children, itemKey, estimate, handle, onMounted }: {
  items: readonly T[]; children: (item: T, index: number) => ReactNode; itemKey: (item: T) => string;
  /** 还没有测量过时一项的高度（网格为一行的高度）。 */
  estimate: number; handle?: Ref<BlocksHandle>;
  /** 挂载范围变化后调用，用于等待刚挂载的项目。 */
  onMounted?: () => void;
}) {
  const direct = items.length <= DIRECT;
  const anchor = useRef<HTMLSpanElement>(null);
  const nodes = useRef(new Map<number, HTMLElement>());
  const heights = useRef(new Map<number, number>());
  const observer = useRef<IntersectionObserver | null>(null);
  const [columns, setColumns] = useState(1);
  // 网格的每一块都必须是完整的若干行，否则块与块之间会出现空位。
  const size = Math.ceil(BLOCK / columns) * columns;
  const count = Math.ceil(items.length / size);
  const [active, setActive] = useState<ReadonlySet<number>>(() => new Set([0, 1]));

  useLayoutEffect(() => {
    const container = anchor.current?.parentElement;
    if (direct || !container) return;
    const measure = () => {
      const style = getComputedStyle(container);
      const next = style.display === "grid" && !container.classList.contains("data-table") ? Math.max(1, style.gridTemplateColumns.split(" ").length) : 1;
      setColumns(current => { if (current !== next) heights.current.clear(); return next; });
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(container);
    return () => resize.disconnect();
  }, [direct]);

  useLayoutEffect(() => {
    if (direct || !anchor.current) return;
    const current = new IntersectionObserver(records => {
      setActive(previous => {
        let next: Set<number> | null = null;
        for (const record of records) {
          const index = Number((record.target as HTMLElement).dataset.block);
          if (record.isIntersecting === previous.has(index)) continue;
          next ??= new Set(previous);
          if (record.isIntersecting) next.add(index);
          else { heights.current.set(index, record.boundingClientRect.height); next.delete(index); }
        }
        return next ?? previous;
      });
    }, { root: scrollRoot(anchor.current), rootMargin: `${MARGIN}px 0px` });
    observer.current = current;
    for (const node of nodes.current.values()) current.observe(node);
    return () => { observer.current = null; current.disconnect(); };
  }, [direct, size]);

  const attach = useCallback((index: number) => (node: HTMLDivElement | null) => {
    const previous = nodes.current.get(index);
    if (previous && previous !== node) { observer.current?.unobserve(previous); nodes.current.delete(index); }
    if (node) { nodes.current.set(index, node); observer.current?.observe(node); }
  }, []);
  const refs = useMemo(() => Array.from({ length: count }, (_, index) => attach(index)), [attach, count]);

  useImperativeHandle(handle, () => ({
    reveal(index) {
      if (direct || index < 0) return;
      const block = Math.floor(index / size);
      setActive(previous => previous.has(block) ? previous : new Set([...previous, block]));
    },
  }), [direct, size]);
  useEffect(() => { onMounted?.(); }, [active, onMounted]);

  if (direct) return <>{items.map((item, index) => <Fragment key={itemKey(item)}>{children(item, index)}</Fragment>)}</>;
  const measured = [...heights.current.entries()].filter(([index]) => index < count - 1);
  const rows = Math.ceil(size / columns);
  const average = measured.length ? measured.reduce((sum, [, height]) => sum + height, 0) / measured.length : rows * estimate;
  return <>
    <span ref={anchor} hidden />
    {refs.map((ref, index) => {
      const start = index * size, slice = active.has(index) ? items.slice(start, start + size) : null;
      return <div key={index} ref={ref} data-block={index} role="presentation" className="virtual-block"
        style={slice ? undefined : { height: heights.current.get(index) ?? (index === count - 1 ? average * Math.ceil((items.length - start) / columns) / rows : average) }}>
        {slice?.map((item, offset) => <Fragment key={itemKey(item)}>{children(item, start + offset)}</Fragment>)}
      </div>;
    })}
  </>;
}
