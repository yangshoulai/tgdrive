/** PDF 预览：pdf.js 绘制、界面自绘，与文本预览同一套跟随主题的画布与浮动头部。
 * 页面纵向连续排列，只绘制视口附近的页（离开后释放画布）；默认适合宽度，可缩放、翻页、跳页和打开目录。文字层可以选择复制。 */
import { readPage, syncPage, writePage } from "./pdf-position";
import { PreviewMatch, type MatchRect } from "./preview-match";
import { viewProgress } from "./view-progress";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { errorMessage } from "./api";
import { loadPdfEngine } from "./preview-runtime";
import { PreviewToolsContext } from "./preview-text";
import { Icon, IconButton, Menu, isShortcutControl, shortcutAria, shortcutLabel, type MenuItem } from "./ui";
import type { PdfDocument, PdfOutline } from "./preview-pdf-engine";

const ZOOMS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const GAP = 16;
const OUTLINE_OVERLAY_WIDTH = 760;
type Zoom = "fit" | "page" | number;

export function PdfPreview({ url, name, match, initialPage: givenPage, fitPage = false, positionKey = null, remember = true, onError }: { /** 按内容版本记住读到的页；remember 为假时只记在本页内存里（私密文件）。 */ positionKey?: string | null; remember?: boolean; match?:MatchRect; initialPage?: number; url: string; name: string; fitPage?: boolean; onError: (message: string, retryable: boolean) => void }) {
  const initialZoom = fitPage ? "page" : "fit";
  const tools = useContext(PreviewToolsContext);
  const located = useRef("");
  const reader = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const outlineRef = useRef<HTMLElement>(null);
  const [doc, setDoc] = useState<PdfDocument | null>(null);
  const [base, setBase] = useState<{ width: number; height: number }[]>([]);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<Zoom>(initialZoom);
  const [current, setCurrent] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [outline, setOutline] = useState<PdfOutline[] | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const errorRef = useRef(onError); errorRef.current = onError;
  const [savedPage, setSavedPage] = useState<number | undefined>();
  // 从搜索结果或引用打开时跳到指定页，否则接着上次读到的页。
  const initialPage = givenPage ?? savedPage;

  useEffect(() => {
    const controller = new AbortController();
    let opened: PdfDocument | null = null;
    setDoc(null); setBase([]); setCurrent(1); setPageInput("1"); setOutline(null); setOutlineOpen(false); setZoom(initialZoom);
    void loadPdfEngine().then(({ engine, assets }) => engine.openPdf(url, assets, controller.signal)).then(async value => {
      opened = value;
      if (controller.signal.aborted) { value.destroy(); return; }
      // 页面尺寸：先量第一页，其余先按第一页占位，再在后台逐页校正（不阻塞首屏）。
      const [first] = await Promise.all([value.size(1), givenPage ? null : syncPage(positionKey, remember)]);
      setSavedPage(givenPage ? undefined : readPage(positionKey, remember, value.pages));
      if (controller.signal.aborted) return;
      setBase(Array.from({ length: value.pages }, () => first));
      setDoc(value);
      void value.outline().then(items => { if (!controller.signal.aborted) setOutline(items); }).catch(() => undefined);
      for (let page = 2; page <= Math.min(value.pages, 400) && !controller.signal.aborted; page++) {
        const size = await value.size(page).catch(() => first);
        if (size.width !== first.width || size.height !== first.height) setBase(list => list.map((item, index) => index === page - 1 ? size : item));
      }
    }).catch(reason => {
      if (controller.signal.aborted) return;
      const text = errorMessage(reason, "");
      if (/password/i.test(text)) errorRef.current("这个 PDF 设置了打开密码，请下载后在本地输入密码。", false);
      else if (/Invalid PDF|InvalidPDF|bad XRef|structure/i.test(text)) errorRef.current("文件格式无效或已损坏。可以下载后用本地应用检查。", false);
      else errorRef.current("PDF 没有加载出来，可以重试或下载后打开。", true);
    });
    return () => { controller.abort(); opened?.destroy(); };
  }, [url, initialZoom]);

  // 按滚动区扣除页边距后的尺寸适配，窗口或目录改变可用空间时重新计算。
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const measure = () => {
      const width = node.clientWidth, height = node.clientHeight;
      setViewport(current => current.width === width && current.height === height ? current : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [doc]);
  const { width, height } = viewport;
  const { widest, tallest } = useMemo(() => base.reduce((bounds, item) => ({
    widest: Math.max(bounds.widest, item.width), tallest: Math.max(bounds.tallest, item.height),
  }), { widest: 0, tallest: 0 }), [base]);
  const gutter = width < 640 ? 8 : 24;
  const fitScale = widest && width ? Math.max(0.25, Math.min(4, (width - 2 * gutter) / widest)) : 1;
  const pageScale = widest && tallest && width && height ? Math.min(1, Math.max(1, width - 2 * gutter) / widest, Math.max(1, height - 2 * GAP) / tallest) : 1;
  const scale = zoom === "fit" ? fitScale : zoom === "page" ? pageScale : zoom;

  // 当前页：视口中线所在的页。
  const pageTops = useMemo(() => {
    let top = GAP;
    return base.map(item => { const value = top; top += Math.floor(item.height * scale) + GAP; return value; });
  }, [base, scale]);
  const onScroll = useCallback(() => {
    const node = scroller.current;
    if (!node || !pageTops.length) return;
    const middle = node.scrollTop + node.clientHeight / 3;
    let low = 0, high = pageTops.length - 1;
    while (low < high) { const mid = Math.ceil((low + high) / 2); if (pageTops[mid] <= middle) low = mid; else high = mid - 1; }
    setCurrent(low + 1);
  }, [pageTops]);
  useEffect(() => { setPageInput(String(current)); }, [current]);
  // 恢复之后才开始记，否则打开时的第 1 页会盖掉上次的位置。
  useEffect(() => {
    if (!doc || !positionKey || initialPage && located.current !== url) return;
    const timer = window.setTimeout(() => writePage(positionKey, remember, current, doc.pages), 600);
    return () => window.clearTimeout(timer);
  }, [doc, current, positionKey, remember, initialPage, url]);
  useEffect(() => () => { void viewProgress.flush(); }, [url]);
  const goTo = useCallback((page: number) => {
    const node = scroller.current;
    if (!node || !pageTops.length) return;
    const target = Math.max(1, Math.min(pageTops.length, page));
    node.scrollTo({ top: pageTops[target - 1] - GAP / 2 });
    setCurrent(target);
  }, [pageTops]);
  useLayoutEffect(() => {
    if (initialPage && pageTops.length >= initialPage && located.current !== url) {
      located.current = url; goTo(initialPage);
    }
  }, [goTo, pageTops, url, initialPage]);
  // 缩放时保持当前页在视野里。
  const anchor = useRef<{ page: number; offset: number } | null>(null);
  const rememberAnchor = () => {
    const node = scroller.current;
    if (node && pageTops.length) {
      const page = current, top = pageTops[page - 1];
      anchor.current = { page, offset: (node.scrollTop - top) / scale };
    }
  };
  const changeZoom = (next: Zoom) => {
    if (zoom !== next) rememberAnchor();
    setZoom(next);
  };
  const outlineOverlays = () => (reader.current?.clientWidth ?? 0) <= OUTLINE_OVERLAY_WIDTH;
  const toggleOutline = (open: boolean) => {
    if (typeof zoom !== "number" && !outlineOverlays()) rememberAnchor();
    setOutlineOpen(open);
  };
  const restoreOutlineFocus = () => toolbarRef.current?.querySelector<HTMLElement>(".playlist-toggle")?.focus({ preventScroll: true });
  const closeOutline = () => {
    toggleOutline(false);
    restoreOutlineFocus();
  };
  useLayoutEffect(() => {
    const node = scroller.current, saved = anchor.current;
    if (!node || !saved || !pageTops.length) return;
    anchor.current = null;
    node.scrollTop = pageTops[saved.page - 1] + saved.offset * scale;
  }, [scale, pageTops, width, zoom]);
  useLayoutEffect(() => {
    if (outlineOpen) outlineRef.current?.querySelector<HTMLButtonElement>("header button")?.focus({ preventScroll: true });
  }, [outlineOpen]);
  const step = (direction: 1 | -1) => {
    const index = ZOOMS.findIndex(value => direction > 0 ? value > scale + 0.001 : value >= scale - 0.001);
    const next = direction > 0 ? ZOOMS[index === -1 ? ZOOMS.length - 1 : index] : ZOOMS[Math.max(0, (index === -1 ? ZOOMS.length : index) - 1)];
    changeZoom(next);
  };

  useEffect(() => {
    if (!outlineOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || !outlineOverlays() || outlineRef.current?.contains(target) || toolbarRef.current?.contains(target)) return;
      setOutlineOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [outlineOpen]);
  // 键盘：翻页、首尾页与缩放；输入框里不接管。
  useEffect(() => {
    const node = reader.current;
    if (!node || !doc) return;
    const handle = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : document.body;
      const inReader = node.contains(target) || (tools && node.closest(".modal")?.contains(target));
      if (!inReader || event.defaultPrevented || event.isComposing || event.altKey || isShortcutControl(target) || target.closest("[role=dialog]:not(.preview-modal, .dk-ql)") || node.closest("[inert], .modal.is-minimized")) return;
      if ((event.metaKey || event.ctrlKey) && (event.key === "=" || event.key === "+")) { event.preventDefault(); step(1); }
      else if ((event.metaKey || event.ctrlKey) && event.key === "-") { event.preventDefault(); step(-1); }
      else if ((event.metaKey || event.ctrlKey) && event.key === "0") { event.preventDefault(); changeZoom(initialZoom); }
      else if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      else if (event.key.toLowerCase() === "o" && outline?.length) { event.preventDefault(); if (!event.repeat) { if (outlineOpen) closeOutline(); else toggleOutline(true); } }
      else if (event.key.toLowerCase() === "g") { event.preventDefault(); if (!event.repeat) toolbarRef.current?.querySelector<HTMLInputElement>(".preview-pdf-page input")?.focus(); }
      else if (event.key === "PageDown" || event.key === "ArrowRight") { event.preventDefault(); goTo(current + 1); }
      else if (event.key === "PageUp" || event.key === "ArrowLeft") { event.preventDefault(); goTo(current - 1); }
      else if (event.key === "Home") { event.preventDefault(); goTo(1); }
      else if (event.key === "End") { event.preventDefault(); goTo(base.length); }
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  });

  // 目录：当前页之前（含）的最后一个条目算作「当前位置」。
  const flat = useMemo(() => outline ? flatten(outline) : [], [outline]);
  const activeItem = useMemo(() => { let found = -1; flat.forEach((item, index) => { if (item.page !== null && item.page <= current) found = index; }); return found; }, [flat, current]);

  const zoomText = zoom === "page" ? "适合整页" : zoom === "fit" ? "适合宽度" : `${Math.round(scale * 100)}%`;
  const zoomItems: MenuItem[] = [
    ...(fitPage ? [{ label: "适合整页", icon: "maximize" as const, checked: zoom === "page", restoreFocusOnSelect: true, onSelect: () => changeZoom("page") }] : []),
    { label: "适合宽度", icon: "maximize", checked: zoom === "fit", restoreFocusOnSelect: true, onSelect: () => changeZoom("fit") },
    ...(fitPage ? [{ label: "原始大小", icon: "restore" as const, checked: zoom === 1, restoreFocusOnSelect: true, onSelect: () => changeZoom(1) }] : []),
    { label: "放大", icon: "zoomIn", disabled: scale >= ZOOMS[ZOOMS.length - 1] - 0.001, restoreFocusOnSelect: true, onSelect: () => step(1) },
    { label: "缩小", icon: "zoomOut", disabled: scale <= ZOOMS[0] + 0.001, restoreFocusOnSelect: true, onSelect: () => step(-1) },
  ];
  const toolbar = doc && <div ref={toolbarRef} className="preview-pdf-tools" role="toolbar" aria-label="PDF 工具">
    {outline && outline.length > 0 && <IconButton icon="list" size="sm" label={outlineOpen ? "收起目录" : "目录"} shortcut="O" className="playlist-toggle" active={outlineOpen} onClick={() => toggleOutline(!outlineOpen)} />}
    <IconButton icon="chevronLeft" size="sm" label="上一页" shortcut="PageUp" disabled={current <= 1} onClick={() => goTo(current - 1)} />
    <form className="preview-pdf-page" onSubmit={event => { event.preventDefault(); const value = Number(pageInput); if (Number.isFinite(value)) goTo(Math.round(value)); else setPageInput(String(current)); }}>
      <input aria-label="页码" aria-keyshortcuts="G" title="跳到页码（G）" inputMode="numeric" value={pageInput} onChange={event => setPageInput(event.target.value.replace(/\D/g, ""))} onBlur={() => setPageInput(String(current))}
        onFocus={event => event.currentTarget.select()} style={{ width: `${Math.max(2, String(base.length).length) + 1}ch` }} />
      <span>/ {base.length}</span>
    </form>
    <IconButton icon="chevronRight" size="sm" label="下一页" shortcut="PageDown" disabled={current >= base.length} onClick={() => goTo(current + 1)} />
    <span className="preview-pdf-divider" aria-hidden="true" />
    <IconButton icon="zoomOut" size="sm" label="缩小" shortcut="Mod+-" className="preview-pdf-step" disabled={scale <= ZOOMS[0] + 0.001} onClick={() => step(-1)} />
    {fitPage ? <Menu label={`缩放 PDF（${zoomText}）`} shortcut="Mod+0" className="preview-pdf-zoom preview-pdf-zoom-menu" items={zoomItems}>
      <span>{zoomText}</span><Icon name="chevronDown" size={12} />
    </Menu> : <button type="button" className="preview-pdf-zoom" aria-keyshortcuts={shortcutAria("Mod+0")} title={`${zoom === "fit" ? "当前适合宽度，点击切换为 100%" : "点击适合宽度"}（${shortcutLabel("Mod+0")} 适合宽度）`} onClick={() => changeZoom(zoom === "fit" ? 1 : "fit")}>
      {zoomText}
    </button>}
    <IconButton icon="zoomIn" size="sm" label="放大" shortcut="Mod++" className="preview-pdf-step" disabled={scale >= ZOOMS[ZOOMS.length - 1] - 0.001} onClick={() => step(1)} />
    <span className="preview-pdf-compact-zoom"><Menu label="缩放 PDF" icon="zoomIn" items={zoomItems} /></span>
  </div>;

  return <div ref={reader} className={`preview-pdf${tools ? " is-immersive" : ""}`}>
    {toolbar && (tools ? createPortal(toolbar, tools.target) : <div className="preview-pdf-bar">{toolbar}</div>)}
    <div className="preview-pdf-viewport">
      <div ref={scroller} className="preview-pdf-scroller" onScroll={onScroll} tabIndex={tools ? -1 : 0} aria-label={`${name}，共 ${base.length} 页`}>
        {!doc ? <div className="preview-pdf-loading" role="status"><span className="preview-pdf-spinner" aria-hidden="true" /><span>正在打开 PDF…</span></div>
          : <div className="preview-pdf-pages" style={{ padding: `${GAP}px ${gutter}px` }}>
            {base.map((size, index) => <PdfPage key={index} match={index+1===initialPage ? match : undefined} doc={doc} page={index + 1} width={Math.floor(size.width * scale)} height={Math.floor(size.height * scale)} scale={scale} root={scroller} />)}
          </div>}
      </div>
      {outlineOpen && outline && <aside ref={outlineRef} className="preview-playlist-panel preview-outline-panel" aria-label="目录"
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeOutline(); } }}>
        <header>
          <div className="preview-playlist-title"><strong>目录</strong><span className="preview-playlist-count">共 {base.length} 页</span></div>
          <IconButton icon="x" label="关闭 PDF 目录" size="sm" onClick={closeOutline} />
        </header>
        <ol className="preview-playlist-items preview-outline-items">{flat.map((item, index) =>
          <li key={index}><button type="button" className={`preview-outline-item${index === activeItem ? " is-active" : ""}`} aria-current={index === activeItem ? "location" : undefined} data-level={Math.min(item.level, 2)} disabled={item.page === null}
            onClick={() => { if (item.page) goTo(item.page); if (outlineOverlays()) closeOutline(); }}>{item.title}</button></li>)}</ol>
      </aside>}
    </div>
  </div>;
}

function flatten(items: PdfOutline[], level = 0): { title: string; page: number | null; level: number }[] {
  return items.flatMap(item => [{ title: item.title, page: item.page, level }, ...(level < 4 ? flatten(item.items, level + 1) : [])]);
}

/** 单页：进入视口附近才绘制，离开较远时释放画布内存；缩放变化时重绘。 */
function PdfPage({ doc, page, width, height, scale, root, match }: { match?:MatchRect; doc: PdfDocument; page: number; width: number; height: number; scale: number; root: RefObject<HTMLDivElement> }) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [state, setState] = useState<"idle" | "drawing" | "done" | "failed">("idle");
  useEffect(() => {
    const node = host.current;
    if (!node) return;
    const observer = new IntersectionObserver(entries => setNear(entries[0].isIntersecting), { root: root.current, rootMargin: "120% 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [root]);
  useEffect(() => {
    const target = canvas.current;
    if (!near || !target) { if (target && !near) { target.width = 0; target.height = 0; text.current?.replaceChildren(); setState("idle"); } return; }
    const controller = new AbortController();
    // 缩放连续变化时稍等再画，避免每一档都重绘。
    const timer = window.setTimeout(() => {
      setState(value => value === "done" ? value : "drawing");
      void doc.render(page, target, text.current, scale, controller.signal)
        .then(() => { if (!controller.signal.aborted) setState("done"); })
        .catch(() => { if (!controller.signal.aborted) setState("failed"); });
    }, 60);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [near, doc, page, scale]);
  return <div ref={host} className={`preview-pdf-page-sheet is-${state}`} style={{ width, height }} data-page={page}>
    <canvas ref={canvas} aria-hidden="true" />
    <div ref={text} className="preview-pdf-text" />
    {state==="done" && match && <PreviewMatch rect={match}/>}
    {state === "failed" && <span className="preview-pdf-page-error"><Icon name="alert" size={16} />第 {page} 页没有画出来</span>}
  </div>;
}
