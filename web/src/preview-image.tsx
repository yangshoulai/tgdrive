/** 图片查看器：中性深色画布与低对比的模糊背景，滚轮／双指／双击缩放，拖动平移，旋转，悬浮工具栏，左右切换与底部缩略图条。
 * 先显示封面图占位，原图解密完成后替换；新图就绪前保留上一张已解码图片的虚化背景。 */
import { PreviewMatch, type MatchRect } from "./preview-match";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PreviewNav, PreviewStrip } from "./preview-playlist";
import { Icon, isShortcutControl, type IconName } from "./ui";
import { decodeHeif } from "./heif";
import { ImageCompare, type CompareControls } from "./preview-compare";
import { PreviewToolsContext } from "./preview-text";

type Size = { width: number; height: number };
type View = { scale: number; x: number; y: number };
const FIT: View = { scale: 1, x: 0, y: 0 };
const MAX_ZOOM = 8;
const IDLE_MS = 2600;

function ToolButton({ icon, label, text, onClick, disabled, pressed }: {
  icon?: IconName; label: string; text?: string; onClick: () => void; disabled?: boolean; pressed?: boolean;
}) {
  return <button type="button" className={`image-tool${text ? " has-text" : ""}`} aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
    {icon && <Icon name={icon} size={18} />}{text && <span aria-hidden="true">{text}</span>}
  </button>;
}

/** 复用已经读取的像素生成小背景，避免 CSS 背景再次读取原图；快照只在当前查看器中保留。 */
function backdropOf(image: HTMLImageElement): string | null {
  try {
    const canvas = document.createElement("canvas"), scale = Math.min(1, 64 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", .7);
  } catch { return null; } // 跨域图片无法读取像素时保留已有背景，不为装饰重新请求文件。
}

export function ImageViewer({ match, url: source, name, heic = false, poster, posterMaxEdge = 960, size, onLoad, onError, onImageSize, nav, strip, dockActions }: {
  match?:MatchRect; url: string; name: string; /** HEIC／HEIF：浏览器不能直接显示时在 Worker 里解码后显示。 */ heic?: boolean; poster?: string; /** 已记录的原图分辨率：加载前就按它定好显示尺寸，封面与原图都在最终位置出现，不再跳动。 */ size?: Size;
  /** 占位图实际规格的像素上限，用来区分已缩小的封面与原本就小的图片。 */ posterMaxEdge?: number;
  onLoad?: (image: HTMLImageElement) => void; onError: () => void;
  onImageSize?: (width: number, height: number, original: boolean) => void; nav?: PreviewNav; strip?: PreviewStrip; dockActions?: ReactNode;
}) {
  // HEIC 先交给浏览器（Safari 能直接显示）；加载失败再解码成 JPEG，显示解码结果的 Blob 地址。
  const [decoded, setDecoded] = useState<{ source: string; url: string } | null>(null);
  const [decoding, setDecoding] = useState<string | null>(null);
  useEffect(() => () => { if (decoded) URL.revokeObjectURL(decoded.url); }, [decoded]);
  const url = decoded?.source === source ? decoded.url : source;
  const heicController = useRef<AbortController | null>(null);
  useEffect(() => () => heicController.current?.abort(), [source]);
  function originalFailed() {
    if (!heic || decoded?.source === source || decoding === source) { onError(); return; }
    setDecoding(source);
    const controller = new AbortController();
    heicController.current?.abort(); heicController.current = controller;
    void decodeHeif(source, controller.signal).then(result => {
      if (!controller.signal.aborted) setDecoded({ source, url: URL.createObjectURL(result.blob) });
    }).catch(() => { if (!controller.signal.aborted) onError(); })
      .finally(() => { if (!controller.signal.aborted) setDecoding(null); });
  }
  const root = useRef<HTMLDivElement>(null), canvas = useRef<HTMLDivElement>(null);
  const original = useRef<HTMLImageElement>(null), cover = useRef<HTMLImageElement>(null);
  const delivered = useRef(new WeakSet<HTMLImageElement>());
  const preparing = useRef(new WeakSet<HTMLImageElement>());
  // 就绪状态绑定资源地址，避免旧 load 事件或切换后的 effect 把缓存图片重新置为未加载。
  const [ready, setReady] = useState<{ url: string; image: HTMLImageElement; size: Size; warm: boolean } | null>(null);
  const [coverReady, setCoverReady] = useState<{ url: string; image: HTMLImageElement; size: Size } | null>(null);
  const loaded = ready?.url === url && ready.image === original.current, warm = loaded && ready.warm;
  const covered = coverReady?.url === url && coverReady.image === cover.current;
  // 显示尺寸依次取：原图实际尺寸、已记录的分辨率、封面尺寸（封面只是占位，按比例推测原图大小）。
  const known = size && size.width > 0 && size.height > 0 ? size : null;
  const natural: (Size & { poster?: boolean }) | null = loaded ? ready.size : known ? known
    : covered ? { ...coverReady.size, poster: true } : null;
  const [backdrops, setBackdrops] = useState<string[]>([]);
  // 原图淡入结束前保留封面在下面，避免切换瞬间露出背景或跳动。
  const [faded, setFaded] = useState<string | null>(null);
  const posterDone = loaded && (warm || faded === url);
  // inset：宿主用 CSS 变量 --image-fit-inset 给出的上下留白（浮在画面上的标题栏与工具栏），图片在整块画布里居中，上下留白相同。
  const [box, setBox] = useState<Size & { inset: number }>({ width: 0, height: 0, inset: 0 });
  const [rotation, setRotation] = useState(0);
  const [view, setView] = useState<View>(FIT);
  const [dragging, setDragging] = useState(false);
  const [idle, setIdle] = useState(false);
  // 对比：另一张图片的路径；左侧始终是当前图片。换当前图片时退出。
  const [comparing, setComparing] = useState<string | null>(null), [compareScale, setCompareScale] = useState(1), [dockHeight, setDockHeight] = useState(0);
  const compareControls = useRef<CompareControls | null>(null), dock = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { setComparing(null); }, [source]);
  const images = strip?.url && strip.items.length > 1 ? strip.items : [];
  const comparable = images.length > 1, other = images.find(file => file.key === comparing);
  const compareWith = (from: string, direction: 1 | -1) => {
    // 跳过当前图片；只有两张时停在另一张。
    let index = images.findIndex(file => file.key === from);
    do index = (index + direction + images.length) % images.length; while (images[index].key === strip!.current);
    setComparing(images[index].key);
  };
  const toggleCompare = () => { if (comparing) setComparing(null); else if (comparable) compareWith(strip!.current, 1); };
  useLayoutEffect(() => { if (comparing) setDockHeight(dock.current?.offsetHeight ?? 0); }, [comparing, box.width, box.height]);
  const viewRef = useRef(view);
  viewRef.current = view;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ x: number; y: number; view: View; distance?: number; moved: boolean; startX: number; startY: number } | null>(null);

  function imageLoaded(image: HTMLImageElement, fromMemory = false) {
    if (image !== original.current || !image.naturalWidth || delivered.current.has(image) || preparing.current.has(image)) return;
    const show = () => {
      if (image !== original.current || !image.naturalWidth) return;
      delivered.current.add(image);
      setReady({ url, image, size: { width: image.naturalWidth, height: image.naturalHeight }, warm: fromMemory });
      onImageSize?.(image.naturalWidth, image.naturalHeight, true);
    };
    // load 只表示字节已到达；先异步解码，避免第一次绘制或 Canvas 取像素时在主线程同步解码大图。
    if (fromMemory || typeof image.decode !== "function") { show(); return; }
    preparing.current.add(image);
    void image.decode().then(show, () => { if (image === original.current) originalFailed(); });
  }
  function coverLoaded(image: HTMLImageElement) {
    if (image !== cover.current || !image.naturalWidth || delivered.current.has(image) || (original.current && delivered.current.has(original.current))) return;
    delivered.current.add(image);
    setCoverReady({ url, image, size: { width: image.naturalWidth, height: image.naturalHeight } });
    onImageSize?.(image.naturalWidth, image.naturalHeight, false);
  }
  const loadedCallback = useRef(onLoad);
  useLayoutEffect(() => { loadedCallback.current = onLoad; }, [onLoad]);
  useEffect(() => {
    const image = loaded ? ready.image : coverReady?.url === url && coverReady.image === cover.current ? coverReady.image : null;
    if (!image) return;
    // drawImage 可能同步解码整张大图，补缩略图的回调也可能读像素：先提交原图并给浏览器一次绘制机会。
    // 换图或关闭时撤销；封面尚未处理完就收到原图时只处理最新的图。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (image !== original.current && image !== cover.current) return;
        const snapshot = backdropOf(image);
        if (snapshot) setBackdrops(current => current.at(-1) === snapshot ? current : [...current.slice(-1), snapshot]);
        if (image === original.current) loadedCallback.current?.(image);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [url, loaded, ready, coverReady]);
  useLayoutEffect(() => { setView(FIT); setRotation(0); }, [url]);
  useLayoutEffect(() => {
    const image = original.current, poster = cover.current;
    // 已在浏览器内存中解码的图片，在首帧绘制前直接就绪，不再先隐藏再淡入。
    if (image?.complete && image.naturalWidth) imageLoaded(image, true);
    else if (poster?.complete && poster.naturalWidth) coverLoaded(poster);
  }, [url, poster]);
  useEffect(() => {
    if (!loaded) return;
    const timer = window.setTimeout(() => setFaded(url), 450);
    return () => window.clearTimeout(timer);
  }, [loaded, url]);
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const measure = () => setBox({ width: node.clientWidth, height: node.clientHeight,
      inset: parseFloat(getComputedStyle(node).getPropertyValue("--image-fit-inset")) || 0 });
    const observer = new ResizeObserver(measure);
    observer.observe(node); measure();
    return () => observer.disconnect();
  }, []);

  // 适应画布的基准尺寸：旋转 90° 时宽高互换；小图不放大。
  const turned = rotation % 180 !== 0;
  // 达到实际规格上限的封面可能来自更大的原图，应铺到适配位置；未达到上限的小图保持原尺寸。
  // 服务端缩放会取整到偶数，预留 2px，网格图和列表小图也适用。
  const upscale = Boolean(natural?.poster && Math.max(natural.width, natural.height) >= posterMaxEdge - 2);
  const fit = natural && box.width && box.height
    ? Math.min(upscale ? Infinity : 1, (box.width - 32) / (turned ? natural.height : natural.width), (box.height - Math.max(dockActions ? 8 : 32, 2 * box.inset)) / (turned ? natural.width : natural.height)) : 1;
  const display = natural ? { width: natural.width * fit, height: natural.height * fit } : null;
  // 没有封面占位时（本机已有原图），换图期间先留着上一张，新图解码好再一次换上，不露出空白或背景。
  const [held, setHeld] = useState<{ url: string; width: number; height: number } | null>(null);
  useEffect(() => { if (loaded && display) setHeld({ url, width: display.width, height: display.height }); }, [loaded, url, display?.width, display?.height]);
  const holding = held && held.url !== url && !poster && !posterDone ? held : null;
  const oneToOne = Math.max(1, 1 / fit);
  // 最多放大到适应窗口的 4 倍，或原图像素的 4 倍（大图），取较大者。
  const maxScale = Math.max(MAX_ZOOM / 2, oneToOne * MAX_ZOOM / 2);
  const clampView = (next: View): View => {
    const scale = Math.max(1, Math.min(maxScale, next.scale));
    if (!display) return { scale, x: 0, y: 0 };
    const width = (turned ? display.height : display.width) * scale, height = (turned ? display.width : display.height) * scale;
    const limitX = Math.max(0, (width - box.width) / 2), limitY = Math.max(0, (height - box.height) / 2);
    return { scale, x: Math.max(-limitX, Math.min(limitX, next.x)), y: Math.max(-limitY, Math.min(limitY, next.y)) };
  };
  // 窗口缩放后重新限制平移，避免放大过的图片偏离新的画布边界。
  useLayoutEffect(() => {
    setView(current => {
      const next = clampView(current);
      return next.scale === current.scale && next.x === current.x && next.y === current.y ? current : next;
    });
  }, [box.width, box.height, display?.width, display?.height, turned, maxScale]);
  /** 以画布内某点为中心缩放（点坐标相对画布中心），该点下的像素保持不动。 */
  const zoomAt = (scale: number, point = { x: 0, y: 0 }) => setView(current => {
    const target = Math.max(1, Math.min(maxScale, scale)), ratio = target / current.scale;
    return clampView({ scale: target, x: point.x - (point.x - current.x) * ratio, y: point.y - (point.y - current.y) * ratio });
  });
  const relative = (clientX: number, clientY: number) => {
    const rect = canvas.current!.getBoundingClientRect();
    return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
  };
  const actual = fit * view.scale;   // 相对原图像素的显示比例
  const fitting = view.scale === 1;
  const atOriginal = !fitting && Math.abs(actual - 1) < .001;

  // 滚轮与触控板双指缩放；需要非被动监听才能阻止页面滚动。
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      if (!natural) return;
      event.preventDefault();
      const point = relative(event.clientX, event.clientY);
      zoomAt(viewRef.current.scale * Math.exp(-event.deltaY * (event.ctrlKey ? .01 : .0018)), point);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  });

  // 预览窗统一控制上下两组操作的显隐；分享页的内嵌预览自行处理桌面空闲。
  const idleTimer = useRef<number | undefined>(undefined);
  const wake = () => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    if (!root.current?.closest(".preview-modal-image") && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
      idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS);
    }
  };
  useEffect(() => { wake(); return () => window.clearTimeout(idleTimer.current); }, []);

  // + / - / 0 / R 快捷键。左右切换通常由外层预览在焦点位于弹窗内时处理；焦点因点击页面空白等原因
  // 落到 body 时外层收不到按键，这里兜底处理（外层已处理的会 preventDefault，不会重复切换）。
  const navRef = useRef(nav);
  navRef.current = nav;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const node = root.current, target = event.target as Element | null;
      if (!node || (target && target !== document.body && !node.closest(".modal, .share-card")?.contains(target)) || (target && isShortcutControl(target))) return;
      if (node.closest("[inert]") || node.closest(".modal.is-minimized")) return;
      const actions: Record<string, () => void> = {
        "+": () => zoomAt(viewRef.current.scale * 1.4), "=": () => zoomAt(viewRef.current.scale * 1.4),
        "-": () => zoomAt(viewRef.current.scale / 1.4), "0": () => setView(FIT),
        c: () => { if (!event.repeat) toggleCompare(); },
        r: () => { setRotation(value => value + 90); setView(FIT); }, R: () => { setRotation(value => value + 90); setView(FIT); },
      };
      const current = navRef.current;
      if (current && current.count > 1 && !event.shiftKey) {
        actions.ArrowLeft = () => { if (!event.repeat) current.onPrevious(); };
        actions.ArrowRight = () => { if (!event.repeat) current.onNext(); };
      }
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault(); action(); wake();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });

  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture(event.pointerId);
    const points = [...pointers.current.values()];
    const distance = points.length === 2 ? Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) : undefined;
    const center = points.length === 2 ? { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 } : points[0];
    gesture.current = { x: center.x, y: center.y, view: viewRef.current, distance, moved: false, startX: event.clientX, startY: event.clientY };
    setDragging(true);
  }
  function pointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId) || !gesture.current) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const points = [...pointers.current.values()], start = gesture.current;
    if (points.length === 2 && start.distance) {
      const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
      const center = { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 };
      const point = relative(start.x, start.y), target = Math.max(1, Math.min(maxScale, start.view.scale * distance / start.distance)), ratio = target / start.view.scale;
      start.moved = true;
      setView(clampView({ scale: target, x: point.x - (point.x - start.view.x) * ratio + center.x - start.x, y: point.y - (point.y - start.view.y) * ratio + center.y - start.y }));
    } else if (points.length === 1) {
      const dx = event.clientX - start.x, dy = event.clientY - start.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) start.moved = true;
      if (start.view.scale > 1) setView(clampView({ scale: start.view.scale, x: start.view.x + dx, y: start.view.y + dy }));
    }
  }
  function pointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const start = gesture.current;
    pointers.current.delete(event.pointerId);
    if (pointers.current.size) return;
    gesture.current = null; setDragging(false);
    // 未放大时横向轻扫切换上一张／下一张（触屏）。
    if (start && start.view.scale === 1 && event.pointerType !== "mouse" && nav && nav.count > 1) {
      const dx = event.clientX - start.startX, dy = event.clientY - start.startY;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) { if (dx > 0) nav.onPrevious(); else nav.onNext(); }
    }
  }
  const stripScrollable = Boolean(strip && strip.items.length > 1);
  // 宿主可提供工具位置或在现有底栏加入窗口操作。
  const tools = useContext(PreviewToolsContext);
  const compareTool = comparable && <ToolButton icon="compare" label={other ? "退出对比（C）" : "与另一张对比（C）"} pressed={Boolean(other)} onClick={toggleCompare} />;
  const toolbar = other ? <div className="image-toolbar" role="group" aria-label="对比操作">
    <div className="image-zoom-tools" role="group" aria-label="同时缩放两张">
      <ToolButton icon="zoomOut" label="缩小（-）" disabled={compareScale === 1} onClick={() => compareControls.current?.zoom(1 / 1.4)} />
      <span className="image-zoom-level"><span className="sr-only">缩放倍数 </span>{compareScale.toFixed(1)}×</span>
      <ToolButton icon="zoomIn" label="放大（+）" onClick={() => compareControls.current?.zoom(1.4)} />
    </div>
    <ToolButton icon="fitScreen" label="适应窗口（0）" text="适应" pressed={compareScale === 1} onClick={() => compareControls.current?.fit()} />
    <span className="image-tool-divider" aria-hidden="true" />
    <ToolButton icon="chevronLeft" label="对比上一张（←）" disabled={images.length < 3} onClick={() => compareWith(other.key, -1)} />
    <ToolButton icon="chevronRight" label="对比下一张（→）" disabled={images.length < 3} onClick={() => compareWith(other.key, 1)} />
    {compareTool}
  </div> : <div className="image-toolbar" role="group" aria-label="图片操作">
    <div className="image-zoom-tools" role="group" aria-label="缩放">
      <ToolButton icon="zoomOut" label="缩小（-）" disabled={!natural || fitting} onClick={() => zoomAt(view.scale / 1.4)} />
      <span className="image-zoom-level"><span className="sr-only">缩放比例 </span>{natural ? `${Math.round(actual * 100)}%` : "—"}</span>
      <ToolButton icon="zoomIn" label="放大（+）" disabled={!natural || view.scale >= maxScale} onClick={() => zoomAt(view.scale * 1.4)} />
    </div>
    <div className="image-fit-tools" role="group" aria-label="适应">
      <ToolButton icon="fitScreen" label="适应窗口（0）" text="适应" disabled={!natural} pressed={Boolean(natural && fitting)} onClick={() => setView(FIT)} />
      <ToolButton label="原始大小" text="1:1" disabled={!natural || oneToOne === 1} pressed={atOriginal} onClick={() => zoomAt(oneToOne)} />
    </div>
    <span className="image-tool-divider" aria-hidden="true" />
    <ToolButton icon="rotate" label="旋转（R）" onClick={() => { setRotation(value => value + 90); setView(FIT); }} />
    {compareTool}
    {dockActions}
    {/* 独立工具栏标明当前队列中的位置。网页端仍由预览底栏显示计数。 */}
    {!tools && nav && nav.count > 1 && (!stripScrollable || (dockActions && strip && strip.items[nav.index]?.key === strip.current)) &&
      <span className="image-counter" aria-label={`第 ${nav.index + 1} 张，共 ${nav.count} 张`}>{nav.index + 1} / {nav.count}</span>}
  </div>;
  const transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale}) rotate(${rotation}deg)`;
  const sized = display ? { width: display.width, height: display.height } : undefined;
  const showStrip = stripScrollable;
  return <div ref={root} className={`image-viewer${idle && !dragging ? " is-idle" : ""}${loaded ? " is-loaded" : ""}${warm ? " is-warm" : ""}${poster ? " has-poster" : ""}${view.scale > 1 ? " is-zoomed" : ""}${dragging ? " is-dragging" : ""}${other ? " is-comparing" : ""}`}
    onPointerMove={wake}>
    <div className="image-backdrop" aria-hidden="true">{backdrops.map(snapshot => <div key={snapshot} className="image-backdrop-layer" style={{ backgroundImage: `url("${snapshot}")` } as CSSProperties} />)}</div>
    <div ref={canvas} className="image-canvas" aria-busy={!loaded} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}
      onDoubleClick={event => {
        if ((event.target as Element).closest("button")) return;
        if (view.scale > 1) setView(FIT);
        else zoomAt(Math.max(2.5, oneToOne), relative(event.clientX, event.clientY));
      }}>
      {holding && <img key={`held:${holding.url}`} className="image-held" src={holding.url} alt="" aria-hidden="true" draggable={false} style={{ width: holding.width, height: holding.height }} />}
      {!posterDone && poster && <img ref={cover} key={`${url}:${poster}`} className={`image-poster${sized ? " is-sized" : ""}`} src={poster} alt="" aria-hidden="true" draggable={false} style={{ ...sized, transform }}
        onLoad={event => coverLoaded(event.currentTarget)} />}
      <img ref={original} key={url} className="image-full" fetchPriority="high" src={url} alt={name} decoding="async" draggable={false} style={{ ...sized, transform }}
        onLoad={event => imageLoaded(event.currentTarget)}
        onError={event => { if (event.currentTarget === original.current) originalFailed(); }} />
      {loaded && match && sized && <div className="preview-ocr-image" style={{...sized,transform}}><PreviewMatch rect={match}/></div>}
      {!loaded && !covered && decoding === source && <span className="image-loading" role="status"><span className="spinner" />正在转换 HEIC 照片…</span>}
      {nav && nav.count > 1 && <>
        <button type="button" className="image-arrow is-previous" aria-label="上一张（←）" title="上一张（←）" onClick={nav.onPrevious}><Icon name="chevronLeft" size={22} /></button>
        <button type="button" className="image-arrow is-next" aria-label="下一张（→）" title="下一张（→）" onClick={nav.onNext}><Icon name="chevronRight" size={22} /></button>
      </>}
    </div>
    {other && strip?.url && <div className="image-compare-host" style={{ bottom: dockHeight }}>
      <ImageCompare sides={[{ key: strip.current, url, name }, { key: other.key, url: strip.url(other), name: other.key.slice(other.key.lastIndexOf("/") + 1) }]}
        controls={compareControls} onView={setCompareScale} onExit={() => setComparing(null)} onStep={direction => compareWith(other.key, direction)} /></div>}
    {tools ? createPortal(toolbar, tools.target) : null}
    <div ref={dock} className={`image-dock${showStrip ? " has-strip" : ""}${tools ? " is-strip-only" : ""}`}>
      {!tools && toolbar}
      {showStrip && strip && <ImageStrip strip={other ? { ...strip, current: other.key, onSelect: file => { if (file.key !== strip.current) setComparing(file.key); } } : strip} ready={loaded} />}
    </div>
  </div>;
}

/** 胶片条使用真实按钮宽度定位。长列表只挂载可见区域和两侧各半屏，滚动距离仍覆盖全部图片。 */
function ImageStrip({ strip, ready }: { strip: PreviewStrip; ready: boolean }) {
  const list = useRef<HTMLOListElement>(null);
  // 保留画廊的布局和按钮，先让原图绘制。慢图也能在短暂等待后浏览其他图片。
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (started) return;
    if (!ready) {
      const timer = window.setTimeout(() => setStarted(true), 400);
      return () => window.clearTimeout(timer);
    }
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setStarted(true)); });
    return () => cancelAnimationFrame(frame);
  }, [started, ready]);
  const count = strip.items.length;
  const index = useMemo(() => Math.max(0, strip.items.findIndex(file => file.key === strip.current)), [strip.items, strip.current]);
  const [range, setRange] = useState(() => ({ start: Math.max(0, index - 16), end: index + 17, pitch: 0 }));
  const placed = useRef<number | null>(null);
  const start = range.start >= count ? 0 : range.start;
  const end = Math.min(count, range.start >= count ? 33 : range.end);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const first = node.querySelector("button");
    if (!first) return;
    const style = getComputedStyle(node);
    const padding = parseFloat(style.paddingLeft), width = first.getBoundingClientRect().width;
    const pitch = width + parseFloat(style.columnGap);
    if (!pitch || !node.clientWidth) return;
    // 首次测量或窗口尺寸变化后先铺好两端留白，再滚动，否则 scrollLeft 会被截断。
    if (range.pitch !== pitch) {
      setRange(old => ({ ...old, pitch }));
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const left = node.scrollLeft, viewport = node.clientWidth;
      node.classList.toggle("is-scroll-start", left > 1);
      node.classList.toggle("is-scroll-end", left < node.scrollWidth - viewport - 1);
      const start = Math.max(0, Math.floor((left - padding) / pitch) - 2);
      const end = Math.min(count, Math.ceil((left - padding + viewport) / pitch) + 2);
      setRange(old => old.start === start && old.end === end ? old : { start, end, pitch });
    };
    const center = (smooth: boolean) => {
      node.scrollTo({ left: Math.max(0, padding + index * pitch - (node.clientWidth - width) / 2),
        behavior: smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant" });
      if (frame) cancelAnimationFrame(frame);
      update();
    };
    center(placed.current !== null && Math.abs(placed.current - index) === 1);
    placed.current = index;
    let viewport = node.clientWidth;
    const observer = new ResizeObserver(() => {
      const button = node.querySelector("button");
      if (!button) return;
      const next = button.getBoundingClientRect().width + parseFloat(getComputedStyle(node).columnGap);
      if (next && next !== pitch) { setRange(old => ({ ...old, pitch: next })); return; }
      if (viewport !== node.clientWidth) { viewport = node.clientWidth; center(false); }
    });
    observer.observe(node);
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const max = node.scrollWidth - node.clientWidth;
      if (max <= 0) return;
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? node.clientWidth : 1;
      node.scrollLeft = Math.max(0, Math.min(max, node.scrollLeft + event.deltaY * unit));
      event.preventDefault();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    node.addEventListener("scroll", schedule, { passive: true });
    node.addEventListener("wheel", wheel, { passive: false });
    return () => {
      node.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
      node.removeEventListener("wheel", wheel);
      observer.disconnect();
    };
  }, [index, count, range.pitch]);
  return <ol ref={list} className="image-strip" aria-label="同目录图片">
    {strip.items.slice(start, end).map((file, offset) => {
      const thumb = started && strip.thumbnail(file), current = file.key === strip.current, label = file.key.slice(file.key.lastIndexOf("/") + 1);
      const at = start + offset;
      return <li key={file.key} aria-posinset={at + 1} aria-setsize={count} style={{
        marginInlineStart: at === start ? start * range.pitch : undefined,
        marginInlineEnd: at === end - 1 ? (count - end) * range.pitch : undefined,
      }}>
        <button type="button" className={current ? "is-current" : ""} aria-current={current ? "true" : undefined}
          aria-label={label} title={label} onClick={() => strip.onSelect(file)}>
          {thumb ? <img fetchPriority="low" src={thumb} alt="" loading="lazy" decoding="async" draggable={false} /> : <Icon name="image" size={18} />}
        </button>
      </li>;
    })}
  </ol>;
}
