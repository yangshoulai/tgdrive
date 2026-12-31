/** 文件列表的右键菜单：由所选项目与当前页面得出可用的操作，不含执行。 */
import * as api from "../api";
import { getFileKind, sharePageAvailable } from "../files";
import { isArchive } from "../user/archive-name";
import { isFavorite } from "../user/favorites";
import { folderShareItem } from "../user/files";
import type { Entry, FileSource } from "./file-entries";
import { localAvailable, localMenuItems } from "./local";
import { copyExternalLink, isDesktopShell, menuGroups, type LocalState, type NativeMenuEntry } from "./native";
import { transfersAvailable } from "./transfers";

export function shareTarget(entry: Entry | null, privateSpace: boolean) {
  if (!entry || privateSpace || api.isPrivatePath(entry.key)) return null;
  return entry.kind === "folder" ? folderShareItem(entry.key, entry.share) : entry.file;
}

// 分享接口只返回目录标记或基础文件信息。保留文件夹统计、预览图和文件已有的媒体字段。
export function withShare(file: api.FileItem, item: api.FileItem) {
  const { public_token, public_at, public_expires_at, public_has_password, public_downloads, public_browse } = item;
  return { ...file, public_token, public_at, public_expires_at, public_has_password, public_downloads, public_browse };
}

export function entryMenu(targets: Entry[], { privateSpace, source, externalFolder, online, local, journal, canAsk, indexed, knowledge, readable }: {
  privateSpace: boolean; source?: FileSource; externalFolder?: string | null; online: boolean; local: Record<string, LocalState>;
  journal: boolean; canAsk: boolean; indexed: boolean; knowledge: boolean; /** 当前文件夹已经读完且没有出错。 */ readable: boolean;
}) {
  const single = targets.length === 1 ? targets[0] : null;
  const share = shareTarget(single, privateSpace);
  const external = copyExternalLink && !privateSpace && externalFolder && single?.kind === "file" && single.key.startsWith(externalFolder);
  const live = Boolean(share && sharePageAvailable(share));
  const onlyFiles = targets.length > 0 && targets.every(target => target.kind === "file");
  const allStarred = onlyFiles && targets.every(target => target.kind === "file" && target.file.starred_at);
  const files = targets.flatMap(target => target.kind === "file" ? [target.file] : []);
  const audio = privateSpace ? [] : files.filter(file => getFileKind(file.content_type, file.key) === "audio");
  const singleKind = single?.kind === "file" ? getFileKind(single.file.content_type, single.file.key) : null;
  // 优化视频播放（preload v50）：MP4 家族的视频，本机转成普通 MP4 后覆盖原文件。
  const remuxable = privateSpace ? [] : files.filter(file => /\.(?:mp4|m4v|mov)$/i.test(file.key) && file.etag && file.size > 0);
  const editableImage = singleKind === "image" && single?.kind === "file" && !/\.svg$/i.test(single.key);
  // 解压：单个压缩包，或同一组分卷（全部选中的都是文件）。
  // 大批普通文件右键时，只检查首个文件就能排除分卷，不必为所有文件运行正则。
  const volume = files.length && files.length === targets.length ? api.archiveVolumeName(files[0].key) : null;
  const multiVolume = Boolean(volume && (volume.part || files.length > 1) && files.every((file, i) => {
    if (!i) return true;
    const part = api.archiveVolumeName(file.key);
    return part?.base === volume.base && part.style === volume.style;
  }));
  const extractable = (single?.kind === "file" && isArchive(single.file)) || multiVolume;
  const count = targets.length > 1 ? `（${targets.length} 项）` : "";
  // 分享与各类链接收进「分享」二级菜单；只有一项时直接放在菜单里。
  type MenuEntry = { id: string; label: string; enabled?: boolean; submenu?: NativeMenuEntry[] };
  const shareEntries = menuGroups<MenuEntry>(
    [share && { id: "share", label: share.public_token ? "分享设置" : "分享" },
      !single && files.length > 0 && !privateSpace && { id: "public", label: `公开 ${files.length} 个文件` },
      !single && !privateSpace && files.some(file => file.public_token) && { id: "unpublic", label: "取消公开" }],
    [live && { id: "copy", label: "复制分享链接" },
      live && { id: "browser", label: "打开分享页" },
      external && { id: "external-direct", label: "复制外链（直链）", enabled: online },
      external && { id: "external-markdown", label: "复制外链（Markdown）", enabled: online },
      single && isDesktopShell && !privateSpace && { id: "copy-link", label: "复制应用内链接" }],
    [share?.public_token && { id: "revoke", label: "停止分享" }],
  );
  const shareActions = shareEntries.filter(item => !("separator" in item));
  const shareMenu: MenuEntry | false = shareActions.length > 1 ? { id: "share-menu", label: "分享", submenu: shareEntries }
    : shareActions.length === 1 && shareActions[0] as MenuEntry;
  /** 收进二级菜单；只有一项时直接放在菜单里，没有时不出现。 */
  const nest = (id: string, label: string, entries: NativeMenuEntry[]): MenuEntry | false => {
    const actions = entries.filter(item => !("separator" in item));
    return actions.length > 1 ? { id, label, submenu: entries } : actions.length === 1 && actions[0] as MenuEntry;
  };
  const info: MenuEntry | false = single?.kind === "file" && { id: "edit-info", label: singleKind === "audio" || singleKind === "video" ? "编辑信息" : "设置封面" };
  const media = singleKind === "audio" || singleKind === "video";
  const extract = extractable && { id: "extract", label: "解压" };
  const compress = { id: "compress", label: "压缩为 ZIP", enabled: targets.length <= 200 };
  const localMenu = nest("local-menu", "本机存储", menuGroups<MenuEntry>(
    [transfersAvailable && { id: "download-to", label: "下载到" }],
    localAvailable ? localMenuItems(targets, local) as MenuEntry[] : []));
  const more = nest("more-menu", "更多操作", menuGroups<MenuEntry>(
    [!media && info,
      !source && !privateSpace && single?.kind === "file" && { id: "versions", label: "文件版本", enabled: online },
      remuxable.length > 0 && { id: "remux", label: remuxable.length > 1 ? `优化 ${remuxable.length} 个视频的播放` : "优化视频播放", enabled: online },
      Boolean(single) && compress],
    [onlyFiles && { id: allStarred ? "unstar" : "star", label: allStarred ? "取消收藏" : "加入收藏" },
      single?.kind === "folder" && { id: isFavorite(single.key) ? "unpin" : "pin", label: isFavorite(single.key) ? "从侧栏移除" : "固定到侧栏" },
      audio.length > 0 && !privateSpace && { id: "playlist", label: audio.length > 1 ? `把 ${audio.length} 首歌加入歌单` : "添加到歌单" },
      !privateSpace && { id: "library", label: "媒体库收录" },
      { id: "private", label: privateSpace ? "移出到全部文件" : "移入私密空间" }],
    [canAsk && { id: "ask", label: "问助手" },
      ...(indexed && !privateSpace ? [single?.kind === "folder" && { id: "index-folder", label: "搜索文件夹里的内容", enabled: online },
        single?.kind === "folder" && knowledge && { id: "knowledge", label: "用作知识库", enabled: online },
        singleKind === "image" && { id: "index-similar", label: "找相似图片", enabled: online }] : [])],
  ));
  // 第一层只留常用的约十项，按所选内容突出一项（图片的编辑、压缩包的解压、影音的信息、多选的批量操作），其余在「本机存储」「更多操作」里。
  const items: NativeMenuEntry[] = targets.length ? menuGroups<MenuEntry>(
    [single && { id: "open", label: "打开" },
      transfersAvailable && single?.kind === "file" && !api.isPrivatePath(single.key) && { id: "open-app", label: "用本机应用打开" },
      extract,
      single?.kind === "folder" && !privateSpace && { id: "new-tab", label: "在新标签页打开" },
      source && single && { id: "show-folder", label: "打开所在文件夹" }],
    [{ id: "download", label: `下载${count}`, enabled: transfersAvailable || targets.some(target => target.kind === "file") },
      shareMenu,
      localMenu],
    [single && { id: "rename", label: "重命名" },
      !source && !privateSpace && onlyFiles && files.length > 1 && { id: "batch", label: "批量重命名", enabled: online && files.length <= api.MOVE_BATCH_LIMIT },
      { id: "move", label: "移动到" },
      editableImage && { id: "edit-image", label: "编辑图片" },
      media && info,
      !single && compress,
      more,
      { id: "info", label: "显示信息" }],
    [{ id: "trash", label: `移到回收站${count}` }],
  ) : menuGroups(
    [!source && { id: "new-folder", label: "新建文件夹" },
      !source && !privateSpace && { id: "new-tab", label: "新建标签页" }],
    [!source && !privateSpace && { id: "duplicates", label: "查找重复文件", enabled: readable },
      journal && !privateSpace && { id: "history", label: "最近操作", enabled: online }],
    [!source && { id: "info", label: "显示信息" }, { id: "refresh", label: "刷新" }],
  );
  return { items, single, share, external, files, audio, remuxable, multiVolume };
}
