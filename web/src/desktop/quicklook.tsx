/**
 * 快速查看（desktop/DESIGN.md「快速预览」，docs/desktop-client-design.md §5.5）：选中文件按空格弹出的浮层，像访达的 Quick Look。
 * 方向键切换文件，空格或 Esc 关闭，回车（或「打开」）进入完整的预览窗口。内容由网页端的 FilePreview 渲染。
 */
import type { KeyboardEvent } from "react";
import * as api from "../api";
import { baseName, getFileKind, kindLabel } from "../files";
import { FilePreview, previewSurface } from "../preview-modal";
import { Button, IconButton, Modal, formatBytes, isShortcutControl } from "../ui";
import { TypeIcon } from "./file-icon";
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
  const many = position[1] > 1;
  const openLocally = transfersAvailable && !api.isPrivatePath(file.key) ? () => void openWithApp(file) : undefined;
  function handleShortcut(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target;
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
        !(target instanceof Element) || isShortcutControl(target) || target.closest("button, a, summary, [role='button'], audio, video, .cm-editor")) return;
    const actions: Record<string, () => void> = { " ": onClose, Enter: () => onOpen(file) };
    if (many) {
      actions.ArrowLeft = actions.ArrowUp = () => onMove(-1);
      actions.ArrowRight = actions.ArrowDown = () => onMove(1);
    }
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat || event.key.startsWith("Arrow")) action();
  }
  const size = file.dimensions ? `${file.dimensions.width} × ${file.dimensions.height} · ` : "";
  return <Modal surface={previewSurface(kind)} size="xl" className={`dk-ql${kind === "audio" ? " is-audio-preview" : ""}`} title={name} description="快速查看"
    leading={<TypeIcon kind={kind} size="row" />} onClose={onClose} windowMenu={false} initialFocus="dialog"
    onKeyDownCapture={handleShortcut}
    actions={<>
      <IconButton icon="download" label="下载" onClick={() => void downloadEntries([{ kind: "file", key: file.key, file }])} />
      {openLocally && <IconButton icon="external" label="用本机应用打开" onClick={openLocally} />}
      <Button size="sm" variant="primary" onClick={() => onOpen(file)}>打开</Button>
    </>}
    footer={<div className="dk-ql-foot">
      <span>{kindLabel(kind)} · {size}{formatBytes(file.size)}</span>
      {many && <div className="dk-ql-nav">
        <IconButton size="sm" icon="chevronLeft" label="上一个文件" onClick={() => onMove(-1)} />
        <span aria-live="polite">{position[0]} / {position[1]}</span>
        <IconButton size="sm" icon="chevronRight" label="下一个文件" onClick={() => onMove(1)} />
      </div>}
      <span className="dk-ql-hints">
        <span className="preview-footer-hint"><kbd>空格</kbd>关闭</span>
        <span className="preview-footer-hint"><kbd>回车</kbd>打开</span>
      </span>
    </div>}>
    <FilePreview key={file.key + file.etag} kind={kind} url={api.versionedContentUrl(api.contentUrl(file.key), file.etag, file.size, true)} downloadUrl={api.contentUrl(file.key, true)} name={name}
      contentType={file.content_type} size={file.size} videoSize={file.dimensions ?? undefined} poster={api.fileThumbnail(file, "poster")}
      assetUrl={key => api.contentUrl(key)} openLocally={openLocally} desktopAudio={kind === "audio"} pdfFitPage />
  </Modal>;
}
