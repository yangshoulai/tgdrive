/** 文本预览界面：只读编辑器、Markdown 和统一工具栏。
 * 在沉浸式预览窗口里（PreviewToolsContext 提供头部插槽）：工具移到浮动头部，Markdown／纯文本放在居中的纸张上，
 * 代码与 Markdown 源码用通栏深色编辑器，行数与截断提示浮在底部；Markdown 预览提供标题目录抽屉。
 * 没有插槽时（分享页等内嵌场景）保持原来的工具栏布局。 */
import { readTextPosition, writeTextPosition } from "./text-position";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { loadTextEngine } from "./preview-runtime";
import * as api from "./api";
import { Button, ConfirmDialog, Icon, IconButton, Segmented, Switch, copyText, formatBytes, isShortcutControl, toast, type MenuItem } from "./ui";
import { TEXT_PREVIEW_LIMIT, type PreviewText } from "./preview-data";
import { ENCODING_LABEL } from "./text-encoding";
import { textViewOf, type TextView } from "./preview-formats";
import { TablePreview } from "./preview-table";
import { TreePreview } from "./preview-tree";
import { NotebookPreview } from "./preview-notebook";

/** 各视图在「显示方式」切换里的名称（另一项是源码）。 */
const VIEW_LABEL: Record<TextView, string> = { markdown: "预览", table: "表格", tree: "结构", notebook: "笔记本" };

/** 文本编辑：save 按原编码覆盖原文件（force 为真时不校验版本），reload 读取最新版本；onDirty 报告是否有未保存的修改。 */
export type TextEdit = { save: (text: string, force: boolean) => Promise<void>; reload: () => Promise<void>; onDirty: (dirty: boolean) => void;
  /** 打开后直接进入编辑（刚新建的空文件）。 */ start?: boolean };

/** 沉浸式预览的头部插槽与更多菜单；为 null 时使用内嵌工具栏。 */
/** 宿主提供的头部工具位；status 是宿主底栏里的状态位（桌面端的查看器），有时行数等状态放在那里，不再显示浮动胶囊。 */
export const PreviewToolsContext = createContext<{ target: HTMLElement; compact: boolean; setMenuItems: (items: MenuItem[]) => void; status?: HTMLElement | null } | null>(null);

/** 目录在宽阅读窗口参与布局，只有浮在正文上的窄屏目录需要自动收起。 */
export function readerOutlineOverlays(content: HTMLElement | null) {
  return (content?.closest<HTMLElement>(".preview-stage.is-reading")?.clientWidth ?? 0) <= 760;
}

type Heading = { index: number; level: number; text: string };

/**
 * Markdown 里的外部图片默认不加载（打开文档不应向第三方暴露访问记录），先换成占位按钮；点任意一个后加载本文档的全部外部图片。
 * 找不到的本地图片显示替代文字。只用 DOM API 创建节点。
 */
function holdRemoteImages(root: HTMLElement) {
  for (const image of root.querySelectorAll<HTMLImageElement>("img[data-remote-src]")) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "md-remote-image"; button.dataset.remoteSrc = image.dataset.remoteSrc ?? ""; button.title = `外部图片：${image.dataset.remoteSrc}`;
    const label = document.createElement("span"); label.textContent = image.alt || "外部图片";
    const hint = document.createElement("small"); hint.textContent = "点击加载";
    button.append(label, hint);
    image.replaceWith(button);
  }
  const missing = (image: HTMLImageElement) => {
    const text = document.createElement("span"); text.className = "md-missing-image"; text.textContent = image.alt || "图片";
    text.title = "找不到这张图片，或它不是浏览器能显示的格式";
    image.replaceWith(text);
  };
  for (const image of root.querySelectorAll<HTMLImageElement>("img[data-missing]")) missing(image);
  // 相对路径的图片可能不存在：加载失败时同样换成替代文字，不留破图标。
  for (const image of root.querySelectorAll<HTMLImageElement>("img")) {
    if (image.complete && image.naturalWidth === 0 && image.getAttribute("src")) missing(image);
    else image.addEventListener("error", () => missing(image), { once: true });
  }
}
function loadRemoteImages(root: HTMLElement) {
  for (const button of root.querySelectorAll<HTMLButtonElement>("button.md-remote-image")) {
    const image = document.createElement("img");
    image.src = button.dataset.remoteSrc ?? ""; image.alt = button.querySelector("span")?.textContent ?? ""; image.loading = "lazy"; image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => {
      const text = document.createElement("span"); text.className = "md-missing-image"; text.textContent = image.alt || "外部图片"; text.title = "外部图片无法加载";
      image.replaceWith(text);
    }, { once: true });
    button.replaceWith(image);
  }
}

export function TextPreview({ initialLine, positionKey = null, remember = true, content, name, code = false, downloadUrl, resolveImage, onError, edit }: {
  initialLine?: number; /** 按内容版本记住读到的位置；remember 为假时只记在本页内存里（私密文件）。 */ positionKey?: string | null; remember?: boolean; content: PreviewText; name: string; code?: boolean; downloadUrl: string; resolveImage?: (src: string) => string | null; onError: (reason: unknown) => void; edit?: TextEdit;
}) {
  // 有专门视图的文本（Markdown、CSV、JSON／YAML、Notebook）默认打开视图，其余直接显示源码。
  const view = textViewOf(name);
  const [mode, setMode] = useState<"render" | "source">(view && !initialLine ? "render" : "source");
  const [wrapping, setWrapping] = useState(true);
  const [ready, setReady] = useState(false);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [outline, setOutline] = useState(false);
  const [active, setActive] = useState(-1);
  const host = useRef<HTMLDivElement>(null);
  const outlinePanel = useRef<HTMLElement>(null);
  const editor = useRef<ReturnType<Awaited<ReturnType<typeof loadTextEngine>>["createTextView"]> | null>(null);
  // 编辑：draft 是当前文字（切到 Markdown 预览时编辑器会销毁，靠它保留），saved 是最近一次保存的内容。
  const [editing, setEditing] = useState(false), [dirty, setDirty] = useState(false), [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false), [discarding, setDiscarding] = useState(false), [forcing, setForcing] = useState(false);
  const [editorRevision, setEditorRevision] = useState(0);
  const draft = useRef(content.text), saved = useRef(content.text), editingRef = useRef(false);
  editingRef.current = editing;
  const editBlocked = !edit ? null : content.truncated ? `文件超过 ${formatBytes(TEXT_PREVIEW_LIMIT)}，只能预览` : !content.exact ? "文件里有无法识别编码的字节，不能安全编辑" : null;
  const resolver = useRef(resolveImage); resolver.current = resolveImage;
  const errorHandler = useRef(onError); errorHandler.current = onError;
  const tools = useContext(PreviewToolsContext);
  const immersive = tools !== null;
  const compactTools = tools?.compact ?? false;
  const setMenuItems = tools?.setMenuItems;
  const markdown = view === "markdown";
  // 表格、结构与笔记本视图是 React 组件，不用编辑器引擎渲染。
  const structured = mode === "render" && view !== null && !markdown;
  // 纸张给 Markdown 与 Notebook 预览；表格与结构视图是铺满窗口、跟随界面明暗的卡片；纯文本、日志、代码与源码用深色通栏编辑器。
  const paper = immersive && (markdown || view === "notebook") && mode === "render";
  const lineCount = useMemo(() => {
    // 大文本只统计换行，避免 split 为每一行额外分配字符串。
    let count = 1;
    for (let index = 0; index < content.text.length; index++) {
      if (content.text[index] === "\n") count++;
      else if (content.text[index] === "\r") {
        count++;
        if (content.text[index + 1] === "\n") index++;
      }
    }
    return count;
  }, [content.text]);
  // 没有代码结构的长文章限制行宽，日志与代码仍铺满。
  const prose = !code && /\.(txt|text|srt|vtt|lrc|md|markdown)$/i.test(name) && mode === "source";
  const compact = content.text.length <= 1200 && lineCount <= 8;
  useEffect(() => {
    let cancelled = false;
    setReady(false); setHeadings([]);
    if (structured) { setReady(true); return; }
    void loadTextEngine().then(engine => {
      if (cancelled || !host.current) return;
      if (mode === "render") {
        host.current.innerHTML = engine.renderMarkdown(draft.current, resolver.current);
        holdRemoteImages(host.current);
        setHeadings([...host.current.querySelectorAll("h1, h2, h3")].map((node, index) => ({ index, level: Number(node.tagName[1]), text: node.textContent?.trim() || "（无标题）" })));
      } else {
        editor.current = engine.createTextView(host.current, draft.current, name, {
          onChange: () => { if (editingRef.current) setDirty(true); }, onSave: () => void saveRef.current(false),
          onTopLine: line => writeTextPosition(positionKey, remember, { line }),
        });
        const last = readTextPosition(positionKey, remember).line;
        if (initialLine) editor.current.reveal(initialLine);
        else if (last && last > 1 && !editingRef.current) editor.current.restore(last);
        if (editingRef.current) editor.current.setEditable(true);
      }
      setReady(true);
    }).catch(reason => { if (!cancelled) errorHandler.current(reason); });
    return () => {
      cancelled = true;
      // 编辑中切换显示方式时保留草稿；退出编辑（放弃修改）时 editing 已为假，不能把旧草稿写回。
      if (editor.current && editingRef.current) draft.current = editor.current.text();
      editor.current?.destroy(); editor.current = null; if (host.current) host.current.replaceChildren();
    };
  }, [content.text, name, mode, editorRevision]);
  useEffect(() => { edit?.onDirty(dirty); }, [dirty]);
  // 新建的文件：编辑器就绪后直接进入编辑并聚焦，只自动进入一次。
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!edit?.start || !ready || autoStarted.current || editBlocked) return;
    autoStarted.current = true;
    startEditing();
  }, [ready]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => edit?.onDirty(false), []);
  async function save(force: boolean) {
    if (!edit || saving) return;
    const text = editor.current?.text() ?? draft.current;
    setSaving(true);
    try {
      await edit.save(text, force);
      saved.current = draft.current = text;
      setDirty(false); setConflict(false);
      toast.success("已保存，原来的版本放进了回收站，需要时可以还原");
    } catch (reason) {
      if (reason instanceof api.ApiError && reason.code === "version_conflict") setConflict(true);
      else toast.error(reason instanceof api.ApiError ? reason.message : reason instanceof Error ? reason.message : "保存失败，请稍后重试");
    } finally { setSaving(false); }
  }
  const saveRef = useRef(save); saveRef.current = save;
  function startEditing() {
    if (!edit || editBlocked) return;
    if (mode === "render") setMode("source");
    setEditing(true);
    editor.current?.setEditable(true);
  }
  /** 退出编辑：放弃未保存的修改，回到最近一次保存的内容。 */
  function stopEditing() {
    draft.current = saved.current;
    setEditing(false); setDirty(false); setConflict(false); setDiscarding(false);
    setEditorRevision(current => current + 1);
  }
  async function reloadLatest() {
    if (!edit) return;
    try { await edit.reload(); setDirty(false); } catch (reason) { toast.error(api.errorMessage(reason, "无法读取最新版本，请稍后重试")); }
  }
  useEffect(() => { editor.current?.setWrapping(wrapping); }, [wrapping, ready]);
  useEffect(() => { if (mode !== "render") setOutline(false); }, [mode]);
  useEffect(() => {
    if (outline) outlinePanel.current?.querySelector<HTMLButtonElement>("header button")?.focus({ preventScroll: true });
  }, [outline]);
  const closeOutline = () => {
    setOutline(false);
    tools?.target.querySelector<HTMLButtonElement>(".playlist-toggle")?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!immersive) return;
    const handle = (event: KeyboardEvent) => {
      const target = event.target as Element | null, dialog = host.current?.closest(".modal");
      if (event.defaultPrevented || event.isComposing || !target || !dialog?.contains(target) || dialog.closest("[inert]") || dialog.classList.contains("is-minimized") || isShortcutControl(target)) return;
      const key = event.key.toLowerCase(), mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && !event.shiftKey && key === "f" && mode === "source" && ready) {
        event.preventDefault(); if (!event.repeat) editor.current?.search(); return;
      }
      if (mod || event.altKey || event.shiftKey) return;
      if (key === "e" && edit && !editBlocked && !editingRef.current) { event.preventDefault(); if (!event.repeat) startEditing(); }
      else if (key === "t" && view) { event.preventDefault(); if (!event.repeat) setMode(value => value === "render" ? "source" : "render"); }
      else if (key === "o" && mode === "render" && headings.length) { event.preventDefault(); if (!event.repeat) { if (outline) closeOutline(); else setOutline(true); } }
      else if (key === "g" && mode === "source" && ready) { event.preventDefault(); if (!event.repeat) editor.current?.gotoLine(); }
      else if (key === "w" && mode === "source") { event.preventDefault(); if (!event.repeat) setWrapping(value => !value); }
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [immersive, markdown, view, mode, ready, headings.length, edit, editBlocked, outline, tools]);
  // 预览弹窗里按 Ctrl/⌘+A 只选中文件内容，而不是整个页面；输入框（如查找框）保留原生行为。
  useEffect(() => {
    if (!ready) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "a") return;
      const node = host.current, dialog = node?.closest(".modal"), target = event.target as HTMLElement;
      if (!node || !dialog?.contains(target) || dialog.hasAttribute("inert") || target.closest("input, textarea, select, [contenteditable='true']")) return;
      event.preventDefault();
      if (editor.current) { editor.current.selectAll(); return; }
      const selection = window.getSelection();
      selection?.selectAllChildren(node);
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [ready, mode]);
  // 窄屏覆盖正文的目录可点外部关闭，宽屏目录保留用于对照阅读。
  useEffect(() => {
    if (!outline) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || !readerOutlineOverlays(host.current) || target.closest(".preview-outline-panel, .playlist-toggle")) return;
      setOutline(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [outline]);

  // Markdown 排版视图按滚动比例恢复与记录阅读位置。
  useEffect(() => {
    const node = host.current;
    if (!ready || mode !== "render" || structured || !node || !positionKey) return;
    const scroller = scrollParent(node);
    if (scroller === document.documentElement) return;
    const ratio = readTextPosition(positionKey, remember).ratio;
    if (ratio) scroller.scrollTop = ratio * (scroller.scrollHeight - scroller.clientHeight);
    let timer = 0;
    const update = () => { window.clearTimeout(timer); timer = window.setTimeout(() => {
      const room = scroller.scrollHeight - scroller.clientHeight;
      if (room > 0) writeTextPosition(positionKey, remember, { ratio: Math.round(scroller.scrollTop / room * 10000) / 10000 });
    }, 250); };
    scroller.addEventListener("scroll", update, { passive: true });
    return () => { window.clearTimeout(timer); scroller.removeEventListener("scroll", update); };
  }, [ready, mode, structured, positionKey, remember]);

  // 目录跟随滚动：当前标题是最后一个越过阅读区顶部的标题；滚到底时是最后一个标题。
  useEffect(() => {
    const node = host.current;
    if (!ready || mode !== "render" || !headings.length || !node) return;
    const nodes = [...node.querySelectorAll<HTMLElement>("h1, h2, h3")];
    const scroller = scrollParent(node);
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = (scroller === document.documentElement ? 0 : scroller.getBoundingClientRect().top)
        + (parseFloat(getComputedStyle(nodes[0]).scrollMarginTop) || 0) + 8;
      let index = 0;
      nodes.forEach((heading, position) => { if (heading.getBoundingClientRect().top <= top) index = position; });
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) index = nodes.length - 1;
      setActive(index);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => { scroller.removeEventListener("scroll", schedule); cancelAnimationFrame(frame); };
  }, [ready, mode, headings]);

  const copy = useCallback(() => void copyText(editor.current?.text() ?? draft.current, content.truncated ? "已复制预览内容" : "内容已复制"), [content.truncated]);
  useEffect(() => {
    if (!compactTools || !setMenuItems) return;
    const items: MenuItem[] = [];
    if (mode === "source") items.push(
      { label: "查找", icon: "search", shortcut: "Mod+F", disabled: !ready, onSelect: () => editor.current?.search() },
      { label: "跳转到行", icon: "list", shortcut: "G", disabled: !ready, onSelect: () => editor.current?.gotoLine() },
      { label: "自动换行", icon: "wrap", shortcut: "W", checked: wrapping, onSelect: () => setWrapping(value => !value) },
    );
    items.push({ label: content.truncated ? "复制已加载的预览内容" : "复制全部内容", icon: "copy", disabled: !ready && mode === "source", onSelect: copy });
    setMenuItems(items);
    return () => setMenuItems([]);
  }, [compactTools, setMenuItems, mode, ready, wrapping, copy, content.truncated]);
  const jump = (heading: Heading) => {
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
    host.current?.querySelectorAll("h1, h2, h3")[heading.index]?.scrollIntoView({ block: "start", behavior });
    setActive(heading.index);
    if (readerOutlineOverlays(host.current)) closeOutline();
  };
  const toolbar = immersive ? <div className="preview-text-tools">
    {view && <Segmented label="显示方式" shortcut="T" value={mode} onChange={setMode} options={[{ value: "render", label: VIEW_LABEL[view] }, { value: "source", label: "源码" }]} />}
    {markdown && mode === "render" && headings.length > 0 && <IconButton icon="list" label="目录" shortcut="O" size="sm" className="playlist-toggle" active={outline} onClick={() => setOutline(value => !value)} />}
    {!compactTools && mode === "source" && <>
      <IconButton icon="search" label="查找" shortcut="Mod+F" size="sm" disabled={!ready} onClick={() => editor.current?.search()} />
      <IconButton icon="list" label="跳转到行" shortcut="G" size="sm" disabled={!ready} onClick={() => editor.current?.gotoLine()} />
      <IconButton icon="wrap" label={wrapping ? "关闭自动换行" : "自动换行"} shortcut="W" size="sm" active={wrapping} onClick={() => setWrapping(value => !value)} />
    </>}
    {!compactTools && <IconButton icon="copy" label={content.truncated ? "复制已加载的预览内容" : "复制全部内容"} size="sm" disabled={!ready && mode === "source"} onClick={copy} />}
    {edit && !editing && <Button variant="ghost" icon="edit" shortcut="E" size="sm" className="preview-edit-trigger" title={editBlocked ?? "编辑（E）"}
      aria-label={editBlocked ? `编辑不可用，${editBlocked}` : undefined} disabled={Boolean(editBlocked)} onClick={startEditing}>编辑</Button>}
    {editing && <span className="preview-edit-actions">
      <Button size="sm" variant="ghost" disabled={saving} onClick={() => dirty ? setDiscarding(true) : stopEditing()}>退出编辑</Button>
      <Button size="sm" variant="primary" icon="check" shortcut="Mod+S" loading={saving} disabled={!dirty} onClick={() => void save(false)}>保存</Button>
    </span>}
  </div> : <div className="preview-toolbar">
    {view && <Segmented label="显示方式" value={mode} onChange={setMode} options={[{ value: "render", label: VIEW_LABEL[view] }, { value: "source", label: "源码" }]} />}
    {!view && <span className="preview-readonly"><Icon name="fileText" size={14} />只读预览</span>}
    {mode === "source" && <div className="preview-toolbar-actions">
      <Button variant="ghost" size="sm" icon="search" disabled={!ready} onClick={() => editor.current?.search()}>查找</Button>
      <Button variant="ghost" size="sm" icon="copy" disabled={!ready} title={content.truncated ? "复制已加载的预览内容" : "复制全部内容"} onClick={copy}>复制</Button>
      <Switch checked={wrapping} onChange={setWrapping} label="自动换行" />
    </div>}
  </div>;
  const status = editing ? `编辑中 · ${ENCODING_LABEL[content.encoding]}${content.encoding === "utf-8" && content.bom ? "（带 BOM）" : ""}${dirty ? " · 有未保存的修改" : ""}`
    : mode === "source" && ready ? (content.text.length ? `${lineCount.toLocaleString()} 行` : "文件内容为空") : null;
  const truncated = content.truncated && <span>仅显示前 {formatBytes(TEXT_PREVIEW_LIMIT)}{content.total ? `（共 ${formatBytes(content.total)}）` : ""}，<a href={downloadUrl}>下载完整文件</a></span>;

  return <div className={`preview-text${editing ? " is-editing" : ""}${compact ? " is-compact" : ""}${prose ? " is-prose" : ""}${markdown && mode === "source" ? " is-markdown-source" : ""}${structured ? ` is-view-${view}` : ""}${content.truncated ? " is-truncated" : ""}${immersive ? paper ? " is-paper" : structured ? " is-panel" : " is-code" : ""}`}>
    {tools ? createPortal(toolbar, tools.target) : toolbar}
    {!ready && <div className="preview-engine-loading" role="status"><span className="spinner" />正在准备预览…</div>}
    {conflict && <div className="preview-edit-conflict" role="alert">
      <Icon name="alert" size={16} /><span>文件已在别处修改，保存没有覆盖它。</span>
      <Button size="sm" variant="ghost" onClick={() => void reloadLatest()}>放弃我的修改并重新加载</Button>
      <Button size="sm" variant="danger" onClick={() => setForcing(true)}>仍然覆盖</Button>
    </div>}
    {discarding && <ConfirmDialog title="放弃未保存的修改？" description="退出编辑后，这次的修改会丢失，文件保持上次保存的内容。" confirmLabel="放弃修改"
      onConfirm={stopEditing} onClose={() => setDiscarding(false)} />}
    {forcing && <ConfirmDialog title="覆盖别处的修改？" description="文件在你打开之后被修改过。仍然保存会用你当前的内容覆盖它，别处的修改将丢失。" confirmLabel="覆盖保存"
      onConfirm={async () => { setForcing(false); await save(true); }} onClose={() => setForcing(false)} />}
    <div className={immersive ? "preview-sheet" : undefined}>
      {structured ? view === "table" ? <TablePreview text={draft.current} name={name} truncated={content.truncated} />
        : view === "tree" ? <TreePreview text={draft.current} name={name} truncated={content.truncated} />
        : <div className="preview-doc"><NotebookPreview text={draft.current} /></div>
      : <div ref={host} className={mode === "render" ? "preview-doc md" : "preview-code-editor"} onClick={event => {
        const remote = (event.target as Element).closest("button.md-remote-image");
        if (remote && host.current) { event.preventDefault(); loadRemoteImages(host.current); return; }
        const button = (event.target as Element).closest<HTMLButtonElement>("button[data-copy-code]");
        const code = button?.closest(".src-fence")?.querySelector("code");
        if (code) void copyText(code.textContent ?? "", "代码已复制");
      }} />}
    </div>
    {immersive ? (status || truncated) && (tools?.status ? createPortal(<span role="status">{status && <span>{status}</span>}{truncated}</span>, tools.status)
      : <div className="preview-text-capsule" role="status">{status && <span>{status}</span>}{truncated}</div>) : <>
      {truncated && <div className="preview-notice">{truncated}</div>}
      {status && <div className="preview-text-status"><span>{status}</span><span>{markdown ? "Markdown 源码" : "可选择并复制内容"}</span></div>}
    </>}
    {outline && (() => {
      const panel = <aside ref={outlinePanel} className="preview-playlist-panel preview-outline-panel" aria-label="目录"
        onKeyDown={event => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) closeOutline(); } }}>
        <OutlineList headings={headings} active={active} onJump={jump} onClose={closeOutline} />
      </aside>;
      // 纸张在 .preview-text 里滚动：目录挂到外层舞台上，才能固定在右侧而不随正文滚走。
      const stage = host.current?.closest<HTMLElement>(".preview-stage");
      return stage ? createPortal(panel, stage) : panel;
    })()}
  </div>;
}

/** 最近的可滚动祖先（沉浸式纸张是 .preview-text，内嵌预览是文档自身）。 */
function scrollParent(node: HTMLElement): HTMLElement {
  for (let current: HTMLElement | null = node; current; current = current.parentElement) {
    const overflow = getComputedStyle(current).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && current.scrollHeight > current.clientHeight) return current;
  }
  return document.documentElement;
}

function OutlineList({ headings, active, onJump, onClose }: { headings: Heading[]; active: number; onJump: (heading: Heading) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLOListElement>(null);
  // 当前标题保持在目录可见范围内（只滚动目录自身，不影响正文）。
  useEffect(() => {
    const item = list.current?.querySelector<HTMLElement>(".preview-outline-item.is-active");
    const box = list.current;
    if (!item || !box) return;
    const top = item.offsetTop - box.offsetTop, bottom = top + item.offsetHeight;
    if (top < box.scrollTop) box.scrollTop = top - 8;
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight + 8;
  }, [active]);
  const terms = query.trim().toLowerCase();
  const shown = terms ? headings.filter(heading => heading.text.toLowerCase().includes(terms)) : headings;
  const top = Math.min(...headings.map(heading => heading.level));
  return <>
    <header>
      <div className="preview-playlist-title"><strong>目录</strong><span className="preview-playlist-count">{terms ? `${shown.length} / ${headings.length}` : `${headings.length} 个标题`}</span></div>
      <IconButton icon="x" label="收起目录" size="sm" onClick={onClose} />
    </header>
    {headings.length > 6 && <label className="preview-playlist-search">
      <Icon name="search" size={14} />
      <input type="search" placeholder="过滤标题" aria-label="过滤标题" value={query} spellCheck={false} onChange={event => setQuery(event.target.value)} />
    </label>}
    <ol ref={list} className="preview-playlist-items preview-outline-items">
      {shown.map(heading => <li key={heading.index}>
        <button type="button" className={`preview-outline-item${heading.index === active ? " is-active" : ""}`} data-level={heading.level - top}
          aria-current={heading.index === active ? "location" : undefined} onClick={() => onJump(heading)}>{heading.text}</button>
      </li>)}
      {!shown.length && <li className="preview-playlist-empty">没有匹配「{query.trim()}」的标题</li>}
    </ol>
  </>;
}
