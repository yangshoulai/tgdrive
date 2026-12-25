import { useEffect, useRef, useState, type MouseEvent } from "react";

/** 拖动分隔线时保持相邻列总宽度，名称列吸收剩余宽度。列宽偏好保存在本机。 */
type ColumnKey = "modified" | "size" | "kind";
const COLUMN_DEFAULTS: Record<ColumnKey, number> = { modified: 150, size: 80, kind: 110 };
const COLUMN_STORE = "tessera.desktop.columns";

function previousVisibleColumn(handle: HTMLElement) {
  let column = handle.parentElement?.previousElementSibling;
  while (column && !column.getClientRects().length) column = column.previousElementSibling;
  return column instanceof HTMLElement ? column : null;
}

function columnBoundary(handle: HTMLElement, key: ColumnKey, widths: Record<ColumnKey, number>) {
  const right = handle.parentElement, left = previousVisibleColumn(handle);
  const container = handle.closest<HTMLElement>(".dk-content");
  if (!left || !right || !container) return null;
  const leftKey = left.dataset.column as ColumnKey | "name";
  const layout = getComputedStyle(right);
  const bounds = (column: ColumnKey) => {
    const min = parseFloat(layout.getPropertyValue(`--dk-${column}-min`));
    const max = parseFloat(layout.getPropertyValue(`--dk-${column}-max`)) * container.clientWidth / 100;
    return [min, Math.min(480, Math.max(min, max))];
  };
  const leftWidth = left.getBoundingClientRect().width, rightWidth = right.getBoundingClientRect().width;
  const [leftMin, leftMax] = leftKey === "name" ? [Math.min(leftWidth, 120), Infinity] : bounds(leftKey);
  const [rightMin, rightMax] = bounds(key);
  // 窄窗会限制已保存的宽度，从当前显示值计算，并同时遵守两边的可用范围。
  const minDelta = Math.min(0, Math.max(leftMin - leftWidth, rightWidth - rightMax));
  const maxDelta = Math.max(0, Math.min(leftMax - leftWidth, rightWidth - rightMin));
  return (offset: number) => {
    const delta = Math.min(maxDelta, Math.max(minDelta, offset));
    if (Math.abs(delta) < .1) return widths;
    return { ...widths, [key]: rightWidth - delta, ...(leftKey === "name" ? {} : { [leftKey]: leftWidth + delta }) };
  };
}

export function useColumnWidths() {
  const [widths, setWidths] = useState<Record<ColumnKey, number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(COLUMN_STORE) ?? "{}") as Partial<Record<ColumnKey, unknown>>;
      const pick = (key: ColumnKey) => typeof saved[key] === "number" ? Math.min(480, Math.max(50, saved[key] as number)) : COLUMN_DEFAULTS[key];
      return { modified: pick("modified"), size: pick("size"), kind: pick("kind") };
    } catch { return { ...COLUMN_DEFAULTS }; }
  });
  const save = (next: Record<ColumnKey, number>) => { try { localStorage.setItem(COLUMN_STORE, JSON.stringify(next)); } catch { /* 存不下时只在本次有效 */ } };
  const endResize = useRef<(() => void) | null>(null);
  useEffect(() => () => endResize.current?.(), []);

  const resizeColumn = (event: MouseEvent<HTMLElement>, key: ColumnKey) => {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const resize = columnBoundary(handle, key, widths);
    if (!resize) return;
    event.preventDefault(); event.stopPropagation();
    endResize.current?.();
    const startX = event.clientX;
    let latest = widths;
    const move = (next: globalThis.MouseEvent) => {
      latest = resize(next.clientX - startX);
      setWidths(latest);
    };
    const end = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", end);
      window.removeEventListener("blur", end);
      window.removeEventListener("resize", end);
      document.body.classList.remove("dk-resizing");
      delete handle.dataset.resizing;
      endResize.current = null;
      if (latest !== widths) save(latest);
    };
    endResize.current = end;
    handle.dataset.resizing = "true";
    document.body.classList.add("dk-resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    window.addEventListener("blur", end);
    window.addEventListener("resize", end);
  };
  const nudgeColumn = (handle: HTMLElement, key: ColumnKey, offset: number) => {
    const next = columnBoundary(handle, key, widths)?.(offset);
    if (next && next !== widths) { setWidths(next); save(next); }
  };
  const resetColumn = (handle: HTMLElement, key: ColumnKey) => {
    const left = previousVisibleColumn(handle)?.dataset.column as ColumnKey | "name" | undefined;
    const next = { ...widths, [key]: COLUMN_DEFAULTS[key], ...(left && left !== "name" ? { [left]: COLUMN_DEFAULTS[left] } : {}) };
    setWidths(next);
    save(next);
  };
  return { widths, resizeColumn, nudgeColumn, resetColumn };
}
