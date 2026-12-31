/** 由菜单或按钮打开的对话框与全局预览：各自独立分块，第一次打开时加载，首屏不下载。 */
import { lazyView } from "../lazy";

export const PreviewModal = lazyView(() => import("../preview-modal"), module => module.PreviewModal);
export const CommandPalette = lazyView(() => import("./command-palette"), module => module.CommandPalette);
export const ShortcutsDialog = lazyView(() => import("../shortcuts"), module => module.ShortcutsDialog);
export const UploadDialog = lazyView(() => import("./upload-dialog"), module => module.UploadDialog);
export const MetadataEditor = lazyView(() => import("./metadata-editor"), module => module.MetadataEditor);
export const SubtitleTranslateDialog = lazyView(() => import("./subtitle-translate"), module => module.SubtitleTranslateDialog);
export const SubtitleJobsDialog = lazyView(() => import("./subtitle-jobs-dialog"), module => module.SubtitleJobsDialog);
export const ImageEditorDialog = lazyView(() => import("./image-editor"), module => module.ImageEditorDialog);
export const ExtractDialog = lazyView(() => import("./extract"), module => module.ExtractDialog);
export const CompressDialog = lazyView(() => import("./compress"), module => module.CompressDialog);
export const FolderStatsDialog = lazyView(() => import("./folder-stats"), module => module.FolderStatsDialog);
export const FileDropDialog = lazyView(() => import("./file-drop"), module => module.FileDropDialog);
export const CoverPickerDialog = lazyView(() => import("./thumbnail-editor"), module => module.CoverPickerDialog);

/** 空闲时预先下载：新增对话框时一起加上（见 lazy.tsx 的 preloadWhenIdle）。 */
export const DIALOGS = [PreviewModal, CommandPalette, UploadDialog, MetadataEditor, SubtitleTranslateDialog, SubtitleJobsDialog, ImageEditorDialog, ExtractDialog, CompressDialog, FolderStatsDialog, FileDropDialog, CoverPickerDialog, ShortcutsDialog];
