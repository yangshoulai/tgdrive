/** 文件列表打开的弹窗。同一时间只有一个，关闭时只关闭自己的那个（异步操作结束时用户可能已打开另一个）。 */
import * as api from "../api";
import { ShareDialog, baseName, getFileKind, parentPath } from "../files";
import { ConfirmDialog, toast } from "../ui";
import { CompressDialog, ExtractDialog, ImageEditorDialog, MetadataEditor } from "../user/dialogs";
import { MoveDialog, NameDialog } from "../user/files";
import { PrivateTransferDialog } from "../user/private-access";
import { withShare } from "./file-actions";
import { entryName, type Entry } from "./file-entries";
import { TypeIcon } from "./file-icon";
import type { IndexInvoke } from "./index-info";
import { Inspector } from "./inspector";
import { localFetch, type LocalState } from "./native";
import type { Change } from "./organize";

export type FileDialog =
  | { kind: "rename"; entry: Entry }
  | { kind: "folder" }
  | { kind: "info" | "move" | "trash" | "private"; targets: Entry[] }
  | { kind: "share" | "revoke" | "edit-info" | "edit-image"; file: api.FileItem }
  | { kind: "remux"; files: api.FileItem[] }
  | { kind: "compress"; keys: string[] }
  | { kind: "extract"; file: api.FileItem; volumes?: string[] };

export function FileDialogs({ dialog, show, close, prefix, entries, local, privateSpace, indexInfo, remember, reload, focusOn, open, onAsk, move, trash, shared, updatePreview, onOpenFolder, onTransferred }: {
  dialog: FileDialog;
  show: (update: FileDialog | ((current: FileDialog | null) => FileDialog | null)) => void;
  close: (kind: FileDialog["kind"]) => void;
  prefix: string;
  entries: Entry[];
  local: Record<string, LocalState>;
  privateSpace: boolean;
  indexInfo?: IndexInvoke;
  /** 记入「最近操作」。平铺集合、私密空间与离线时不记录。 */
  remember?: (entry: Change) => void;
  reload: () => Promise<void>;
  focusOn: (key: string) => void;
  open: (entry: Entry) => void;
  onAsk?: (targets: Entry[]) => void;
  move: (targets: Entry[], destination: string, conflict: api.MoveConflict) => Promise<void>;
  trash: (targets: Entry[]) => Promise<void>;
  /** 分享状态变化后更新列表。 */
  shared: (file: api.FileItem) => void;
  updatePreview: (file: api.FileItem) => void;
  onOpenFolder: (prefix: string) => void;
  onTransferred: () => void;
}) {
  const dismiss = () => close(dialog.kind);
  switch (dialog.kind) {
    case "info": {
      const { targets } = dialog;
      return <Inspector selection={targets} current={targets[0].kind === "folder" && targets[0].key === prefix} index={indexInfo}
        local={local[targets[0].key]} privateSpace={privateSpace} onClose={dismiss} onShare={file => show({ kind: "share", file })}
        // 弹框关闭并把焦点还给列表后再打开预览或文件夹。
        onOpen={entry => { dismiss(); window.setTimeout(() => open(entry), 0); }}
        onAsk={onAsk && (items => { dismiss(); onAsk(items); })} />;
    }
    case "rename": {
      const { entry } = dialog;
      return <NameDialog icon="edit" title={entry.kind === "folder" ? "重命名文件夹" : "重命名文件"} label="新名称" confirm="重命名" initial={entryName(entry)} onClose={dismiss}
        onSubmit={async value => {
          const target = `${parentPath(entry.key)}${value}${entry.kind === "folder" ? "/" : ""}`;
          if (target === entry.key) { dismiss(); return; }
          if (entries.some(item => item.key === target)) throw new Error("这个位置已有同名项目");
          const result = await api.moveFile(entry.key, target, "skip");
          if (!result.moved || result.skipped) throw new Error("这个位置已有同名项目");
          if (entry.kind === "file") remember?.({ title: "重命名", time: Date.now(), items: [{ from: entry.key, to: target, etag: entry.file.etag }] });
          toast.success(`已重命名为“${value}”`); dismiss();
          await reload(); focusOn(target);
        }} />;
    }
    case "folder":
      return <NameDialog icon="folderPlus" title="新建文件夹" label="文件夹名称" confirm="创建" initial="未命名文件夹" onClose={dismiss}
        onSubmit={async value => { await api.makeFolder(`${prefix}${value}`); dismiss(); await reload(); focusOn(`${prefix}${value}/`); }} />;
    case "edit-info": {
      const { file } = dialog;
      return <MetadataEditor file={file} onClose={dismiss}
        fileIcon={item => <TypeIcon kind={getFileKind(item.content_type, item.key)} size="large" />}
        onSaved={saved => { if (saved.key !== file.key) focusOn(saved.key); }} />;
    }
    case "edit-image":
      return <ImageEditorDialog file={dialog.file} onClose={dismiss}
        onSaved={(item, replaced) => { if (!replaced) void reload().then(() => focusOn(item.key)); }} />;
    case "share": {
      const { file } = dialog;
      return <ShareDialog file={file} onClose={dismiss}
        update={async (isPublic, options) => (await api.setPublic([file.key], isPublic, options)).objects[0]}
        onChange={item => {
          const updated = withShare(file, item);
          show(current => current?.kind === "share" ? { kind: "share", file: updated } : current);
          shared(item);
          if (!item.key.endsWith("/")) updatePreview(updated);
        }} />;
    }
    case "revoke": {
      const { file } = dialog;
      return <ConfirmDialog title={`停止分享「${baseName(file.key)}」？`} description="原链接会立即失效。再次分享时会生成新的链接。"
        confirmLabel="停止分享" onClose={dismiss} onConfirm={async () => {
          const item = (await api.setPublic([file.key], false)).objects[0];
          shared(item);
          if (!file.key.endsWith("/")) updatePreview(withShare(file, item));
          dismiss();
          toast.success("已停止分享");
        }} />;
    }
    case "move": return <MoveDialog targets={dialog.targets} startPrefix={prefix} onClose={dismiss} onMove={(destination, conflict) => move(dialog.targets, destination, conflict)} />;
    case "compress": return <CompressDialog keys={dialog.keys} onClose={dismiss} onOpenFolder={onOpenFolder} />;
    case "extract": return <ExtractDialog file={dialog.file} volumes={dialog.volumes} onClose={dismiss} onOpenFolder={onOpenFolder} />;
    case "private": return <PrivateTransferDialog paths={dialog.targets.map(item => item.key)} into={!privateSpace} onClose={dismiss}
      onDone={() => { dismiss(); onTransferred(); }} />;
    case "remux": {
      const { files } = dialog;
      return <ConfirmDialog title={files.length > 1 ? `优化 ${files.length} 个视频的播放？` : `优化「${baseName(files[0].key)}」的播放？`}
        description="有的视频把画面拆成了很多段，打开、拖动和生成封面都很慢。应用会先检查，需要时下载到这台电脑，转成普通 MP4（不重新压缩，画质不变），再作为新版本替换原文件；原版本放进回收站，可以还原。结构正常的视频不会改动。进度在「传输 → 下载任务」里查看。"
        confirmLabel="开始优化" onClose={dismiss} onConfirm={async () => {
          const items = files.map(file => ({ path: file.key, etag: file.etag, size: file.size, type: file.content_type }));
          dismiss();
          try {
            await localFetch!.remux!(items);
            toast.success(items.length > 1 ? `已开始优化 ${items.length} 个视频` : "已开始优化，进度在「下载任务」里查看");
          } catch (reason) { toast.error(api.errorMessage(reason, "无法开始优化视频")); }
        }} />;
    }
    case "trash": return <ConfirmDialog title={`把 ${dialog.targets.length} 项移到回收站？`} description="文件夹会连同其中的内容一起移走，可以在回收站里恢复。" confirmLabel="移到回收站"
      onConfirm={async () => { dismiss(); await trash(dialog.targets); }} onClose={dismiss} />;
  }
}
