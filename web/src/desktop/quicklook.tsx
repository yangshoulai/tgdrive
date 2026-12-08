/**
 * 快速查看（desktop/DESIGN.md「快速预览」，docs/desktop-client-design.md §5.5）：选中文件按空格弹出的浮层，像访达的 Quick Look。
 * 方向键切换文件，空格或 Esc 关闭，回车（或「打开」）进入完整的预览窗口。内容由网页端的 FilePreview 渲染。
 */
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { FilePreview, baseName, getFileKind, kindLabel } from "../files";
import { Icon, formatBytes } from "../ui";
import { downloadEntries, openWithApp, transfersAvailable } from "./transfers";

export function QuickLook({ file, position, onMove, onClose, onOpen }: {
  file: api.FileItem;
  /** 「3 / 12」：当前文件在可切换文件中的位置。 */
  position: [number, number];
  onMove: (delta: number) => void;
  onClose: () => void;
  /** 进入完整预览（可以编辑、分享、播放列表等）。 */
  onOpen: (file: api.FileItem) => void;
}) {
  const kind = getFileKind(file.content_type, file.key);
  const name = baseName(file.key);
  const latest = useRef({ onMove, onClose, onOpen, file });
  latest.current = { onMove, onClose, onOpen, file };
  // 捕获阶段处理按键，先于文件列表：浮层打开时方向键切换文件而不是移动列表里的选择。
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true'], .cm-editor")) return;
      const { onMove: move, onClose: close, onOpen: open, file: current } = latest.current;
      const actions: Record<string, () => void> = {
        " ": close, Escape: close, Enter: () => open(current),
        ArrowRight: () => move(1), ArrowDown: () => move(1), ArrowLeft: () => move(-1), ArrowUp: () => move(-1),
      };
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat || event.key.startsWith("Arrow")) action();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);

  const size = file.dimensions ? `${file.dimensions.width} × ${file.dimensions.height} · ` : "";
  return createPortal(<div className="dk-ql-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="dk-ql" role="dialog" aria-modal="true" aria-label={`快速查看：${name}`}>
      <header className="dk-ql-head">
        <button type="button" className="dk-ql-tool" aria-label="关闭" title="关闭（空格）" onClick={onClose}><Icon name="x" size={15} /></button>
        <h2 title={name}>{name}</h2>
        <button type="button" className="dk-ql-tool" aria-label="下载" title="下载" onClick={() => void downloadEntries([{ kind: "file", key: file.key, file }])}><Icon name="download" size={15} /></button>
        {transfersAvailable && <button type="button" className="dk-ql-tool" aria-label="用本机应用打开" title="用本机应用打开" onClick={() => void openWithApp(file)}><Icon name="external" size={15} /></button>}
        <button type="button" className="dk-ql-open" onClick={() => onOpen(file)}>打开</button>
      </header>
      <div className="dk-ql-body">
        <FilePreview key={file.key + file.etag} kind={kind} url={api.contentUrl(file.key)} downloadUrl={api.contentUrl(file.key, true)} name={name}
          contentType={file.content_type} size={file.size} videoSize={file.dimensions ?? undefined} poster={api.fileThumbnail(file, "poster")}
          assetUrl={key => api.contentUrl(key)} />
      </div>
      <footer className="dk-ql-foot">
        <span>{kindLabel(kind)} · {size}{formatBytes(file.size)}</span>
        <span>{position[1] > 1 && `${position[0]} / ${position[1]} · ← → 切换 · `}空格关闭 · 回车打开</span>
      </footer>
    </div>
  </div>, document.body);
}
