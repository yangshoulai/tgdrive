/** 两张图片并排对比：两边共用一份缩放与平移，放大看同一处细节。窗口较高时上下排列。 */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { decodeHeif } from "./heif";
import { isShortcutControl } from "./ui";

export type CompareSide = { key: string; url: string; name: string };
type View = { scale: number; x: number; y: number };
export type CompareControls = { zoom: (factor: number) => void; fit: () => void };
const FIT: View = { scale: 1, x: 0, y: 0 }, MAX = 16;

export function ImageCompare({ sides, onView, controls, onExit, onStep }: {
  sides: [CompareSide, CompareSide]; onView: (scale: number) => void; controls: { current: CompareControls | null };
  onExit: () => void; /** 换另一张来对比。 */ onStep: (direction: 1 | -1) => void;
}) {
  const root = useRef<HTMLDivElement>(null), pane = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>(FIT), [stacked, setStacked] = useState(false), [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number; view: View } | null>(null);
  const clamp = (next: View): View => {
    const scale = Math.max(1, Math.min(MAX, next.scale)), box = pane.current;
    const limitX = (box?.clientWidth ?? 0) * (scale - 1) / 2, limitY = (box?.clientHeight ?? 0) * (scale - 1) / 2;
    return { scale, x: Math.max(-limitX, Math.min(limitX, next.x)), y: Math.max(-limitY, Math.min(limitY, next.y)) };
  };
  const zoomAt = (factor: number, point = { x: 0, y: 0 }) => setView(old => {
    const scale = Math.max(1, Math.min(MAX, old.scale * factor)), ratio = scale / old.scale;
    return clamp({ scale, x: point.x - (point.x - old.x) * ratio, y: point.y - (point.y - old.y) * ratio });
  });
  useEffect(() => { onView(view.scale); }, [view.scale]);
  useEffect(() => { controls.current = { zoom: zoomAt, fit: () => setView(FIT) }; return () => { controls.current = null; }; });
  // 换了其中一张时回到适应窗口。
  useLayoutEffect(() => { setView(FIT); }, [sides[0].key, sides[1].key]);
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const measure = () => { setStacked(node.clientHeight > node.clientWidth); setView(old => clamp(old)); };
    const observer = new ResizeObserver(measure);
    observer.observe(node); measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      const target = (event.target as Element).closest(".image-compare-pane")?.getBoundingClientRect();
      if (!target) return;
      event.preventDefault();
      zoomAt(Math.exp(-event.deltaY * (event.ctrlKey ? .01 : .0018)), { x: event.clientX - target.left - target.width / 2, y: event.clientY - target.top - target.height / 2 });
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, []);
  useEffect(() => {
    // 捕获阶段先处理：预览窗口的左右键是换当前图片，Esc 是关闭窗口。
    const key = (event: KeyboardEvent) => {
      const node = root.current, target = event.target as Element | null;
      if (!node || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || node.closest("[inert]") || (target && (isShortcutControl(target) || target.closest(".modal") && !target.closest(".modal")!.contains(node)))) return;
      const action = ({ Escape: onExit, ArrowLeft: () => onStep(-1), ArrowRight: () => onStep(1), "+": () => zoomAt(1.4), "=": () => zoomAt(1.4), "-": () => zoomAt(1 / 1.4), 0: () => setView(FIT), c: onExit } as Record<string, () => void>)[event.key];
      if (!action) return;
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat || /^[+=-]$/.test(event.key)) action();
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  });
  const down = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, view };
    event.currentTarget.setPointerCapture(event.pointerId); setDragging(true);
  };
  const move = (event: ReactPointerEvent) => {
    const start = drag.current;
    if (start?.id === event.pointerId) setView(clamp({ ...start.view, x: start.view.x + event.clientX - start.x, y: start.view.y + event.clientY - start.y }));
  };
  const up = () => { drag.current = null; setDragging(false); };
  return <div ref={root} className={`image-compare${stacked ? " is-stacked" : ""}${dragging ? " is-dragging" : ""}${view.scale > 1 ? " is-zoomed" : ""}`} role="group" aria-label="图片对比"
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
    onDoubleClick={() => view.scale > 1 ? setView(FIT) : zoomAt(2.5)}>
    {sides.map((side, index) => <div key={index} ref={index ? undefined : pane} className="image-compare-pane">
      <CompareImage key={side.key} side={side} transform={`translate(${view.x}px, ${view.y}px) scale(${view.scale})`} />
      <span className="image-compare-name" title={side.name}>{side.name}</span>
    </div>)}
  </div>;
}

function CompareImage({ side, transform }: { side: CompareSide; transform: string }) {
  const [url, setUrl] = useState(side.url), [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const blob = useRef<string | null>(null), alive = useRef(new AbortController());
  useEffect(() => { alive.current = new AbortController(); const controller = alive.current; return () => { controller.abort(); if (blob.current) URL.revokeObjectURL(blob.current); }; }, []);
  // HEIC 在浏览器不能直接显示时解码后再显示。
  const failed = () => {
    if (blob.current || !/\.(heic|heif)$/i.test(side.name)) { setState("failed"); return; }
    const { signal } = alive.current;
    void decodeHeif(side.url, signal).then(result => { if (!signal.aborted) { blob.current = URL.createObjectURL(result.blob); setUrl(blob.current); } }, () => { if (!signal.aborted) setState("failed"); });
  };
  return <>
    {state === "failed" ? <span className="image-compare-note" role="alert">无法显示这张图片</span>
      : <img src={url} alt={side.name} draggable={false} decoding="async" className={state === "ready" ? "is-ready" : ""} style={{ transform }} onLoad={() => setState("ready")} onError={failed} />}
    {state === "loading" && <span className="image-compare-note" role="status"><span className="spinner" aria-hidden="true" /><span className="sr-only">正在读取</span></span>}
  </>;
}
