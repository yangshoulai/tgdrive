import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import * as api from "../api";
import { usePrivateAccess } from "./private-session";
import { getFileKind, parentPath } from "../files";
import type { PreviewChrome } from "../preview-modal";
import { generateLoadedThumbnails, saveCurrentVideoThumbnail, thumbnailsFromBlob } from "../thumbnails";
import type { MetadataTab } from "./metadata-editor";
import { PreviewModal, ExtractDialog, MetadataEditor, SubtitleTranslateDialog } from "./dialogs";

/**
 * 预览弹窗挂在应用外壳上，不随页面切换卸载：用户最小化后去看别的页面，播放不中断；
 * 只有关闭、打开同类文件、退出登录或系统锁定时才结束。
 * 不同类型的预览各占一个槽位（视频、音频、图片、文档），可以同时打开：一边看图一边听音乐或看视频。
 * 打开同类文件替换该槽位；打开另一类时，正在播放的音视频窗口自动收成小窗继续播放。
 * 页面传入的回调（分享、补缩略图、私密空间活动）属于打开它的页面，页面卸载后不再调用。
 * 私密预览在打开它的页面卸载或私密空间锁定时立即关闭。
 */
type ModalProps = ComponentProps<typeof PreviewModal>;
export type PreviewRequest = Omit<ModalProps, "onClose" | "minimizeRequest" | "onFindMedia" | "onTranslateSubtitle" | "onMissingCover" | "onEditMetadata" | "onSaveVideoThumbnail">;
type Slot = "video" | "audio" | "image" | "document";
type Current = { id: number; owner: string; request: PreviewRequest; minimize: number };
type Host = { open: (owner: string, request: PreviewRequest) => void; update: (file: api.FileItem) => void; sync: (owner: string, files: api.FileItem[]) => void; release: (owner: string) => void };

const HostContext = createContext<Host | null>(null);
// 只属于打开页面的回调；页面卸载后从预览中移除，避免调用已卸载页面的状态。
const PAGE_CALLBACKS = ["onShare", "onExtract", "onEditImage", "onImageLoad", "onVideoFrame", "onVideoSample", "onPlaybackActivity"] as const;
const MEDIA_SLOTS: Slot[] = ["video", "audio"];

function slotOf(file: api.FileItem): Slot {
  const kind = getFileKind(file.content_type, file.key);
  return kind === "video" || kind === "audio" || kind === "image" ? kind : "document";
}

/** 对每个槽位应用变换；没有变化时返回原对象，避免无谓的重新渲染。 */
function mapSlots(slots: Map<Slot, Current>, change: (value: Current) => Current | null): Map<Slot, Current> {
  let changed = false;
  const next = new Map<Slot, Current>();
  for (const [slot, value] of slots) {
    const updated = change(value);
    if (updated !== value) changed = true;
    if (updated) next.set(slot, updated);
  }
  return changed ? next : slots;
}

export function PreviewHost({ children, privateAllowed, enabled, intercept, chrome, dismiss, onPreviewClose }: { children: ReactNode; privateAllowed: boolean; enabled: boolean;
  /** 外壳自定义的预览外框（桌面端的查看器），原样交给每个预览窗口。 */
  chrome?: PreviewChrome;
  /** 由外壳接管某些预览（桌面端把视频交给独立的播放窗口）；返回 true 时不在页面里打开。 */
  intercept?: (request: PreviewRequest) => boolean;
  /** 每次变化时关闭已打开的预览（正在播放的音乐保留），外壳跳到别处时用。 */
  dismiss?: number;
  /** 预览独占原生窗口时，窗口随预览关闭。 */ onPreviewClose?: () => void }) {
  const privateSession = usePrivateAccess();
  privateAllowed = privateAllowed && privateSession.grant !== null;
  const [slots, setSlots] = useState<Map<Slot, Current>>(new Map());
  const [metadataEditing, setMetadataEditing] = useState<{ owner: string; file: api.FileItem; tab?: MetadataTab } | null>(null);
  const [translating, setTranslating] = useState<{ owner: string; file: api.FileItem; asset?: string } | null>(null);
  const [extracting, setExtracting] = useState<{ owner: string; file: api.FileItem; picks?: string[] } | null>(null);
  const counter = useRef(0);
  const interceptRef = useRef(intercept);
  interceptRef.current = intercept;
  const host = useMemo<Host>(() => ({
    open: (owner, request) => {
      const slot = slotOf(request.file);
      if (interceptRef.current?.(request)) {
        if (slot === "audio") setSlots(current => {
          if (!current.has(slot)) return current;
          const next = new Map(current); next.delete(slot); return next;
        });
        return;
      }
      setSlots(current => {
        const next = new Map(current);
        // 另一类预览打开时，正在显示的音视频窗口收成小窗，播放不中断。
        for (const media of MEDIA_SLOTS) {
          const value = next.get(media);
          if (media !== slot && value) next.set(media, { ...value, minimize: value.minimize + 1 });
        }
        next.delete(slot);  // 先删再加，新窗口排在最上层
        next.set(slot, { id: ++counter.current, owner, request, minimize: 0 });
        return next;
      });
    },
    update: file => setSlots(current => mapSlots(current, value => {
      if (value.request.file.key !== file.key && !value.request.playlistFiles?.some(item => item.key === file.key)) return value;
      return { ...value, request: { ...value.request,
        file: value.request.file.key === file.key ? { ...value.request.file, ...file } : value.request.file,
        playlistFiles: value.request.playlistFiles?.map(item => item.key === file.key ? { ...item, ...file } : item),
      } };
    })),
    // 打开预览的页面刷新了文件信息（补上缩略图、覆盖后的新版本）：同步给预览的当前文件与列表，成员与顺序不变。
    sync: (owner, files) => setSlots(current => mapSlots(current, value => {
      if (value.owner !== owner) return value;
      const latest = new Map(files.map(item => [item.key, item]));
      let changed = false;
      const playlistFiles = value.request.playlistFiles?.map(item => {
        const next = latest.get(item.key);
        if (!next || next === item) return item;
        changed = true; return next;
      });
      const file = latest.get(value.request.file.key) ?? value.request.file;
      if (!changed && file === value.request.file) return value;
      return { ...value, request: { ...value.request, file, playlistFiles } };
    })),
    release: owner => {
      setSlots(current => mapSlots(current, value => {
        if (value.owner !== owner) return value;
        if (api.isPrivatePath(value.request.file.key)) return null;
        const request = { ...value.request };
        for (const name of PAGE_CALLBACKS) delete request[name];
        return { ...value, owner: "", request };
      }));
      // 私密元数据与解压窗口也随发起预览的页面关闭，包括切到另一个允许私密预览的页面。
      const closePrivate = <T extends { owner: string; file: api.FileItem }>(value: T | null) =>
        value?.owner === owner && api.isPrivatePath(value.file.key) ? null : value;
      setMetadataEditing(closePrivate);
      setExtracting(closePrivate);
    },
  }), []);
  // 预览里保存了文本（或冲突后重新读取了最新版本）：窗口里的文件换成新版本，地址随 ETag 更新。
  useEffect(() => {
    const updated = (event: Event) => host.update((event as CustomEvent<api.FileItem>).detail);
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, updated);
  }, [host]);
  const hasPrivate = [...slots.values()].some(value => api.isPrivatePath(value.request.file.key));
  useEffect(() => {
    if (!enabled) setSlots(current => current.size ? new Map() : current);
    else if (hasPrivate && !privateAllowed) setSlots(current => mapSlots(current, value => api.isPrivatePath(value.request.file.key) ? null : value));
  }, [enabled, hasPrivate, privateAllowed]);
  useEffect(() => {
    if (dismiss) setSlots(current => mapSlots(current, value => getFileKind(value.request.file.content_type, value.request.file.key) === "audio" ? value : null));
  }, [dismiss]);
  const close = useCallback((id: number) => setSlots(current => mapSlots(current, value => value.id === id ? null : value)), []);
  // 文件带内嵌封面却还没有封面（S3、API、离线下载写入后还没被浏览到，或旧文件）：播放时取出内嵌封面在浏览器缩放保存。
  // 普通生成权（不强制）：文件已有封面或别处正在生成时服务器拒绝，所以不会覆盖已有或用户设置的封面。每个版本只尝试一次。
  const coverTried = useRef(new Set<string>());
  const missingCover = useCallback((file: api.FileItem) => {
    const id = `${file.key}\n${file.etag}`;
    if (coverTried.current.has(id)) return;
    coverTried.current.add(id);
    void (async () => {
      const info = await api.mediaInfo(file.key);
      if (!info.cover || info.etag !== file.etag) return;
      const image = await api.embeddedCover(file.key, file.etag);
      const saved = await generateLoadedThumbnails(file, () => thumbnailsFromBlob(image));
      if (!saved?.includes("thumb")) return;
      const stamp = String(Date.now());
      host.update({ ...file, thumbnails: saved, thumbnail_status: "ready", has_thumbnail: true, thumbnail_versions: Object.fromEntries(saved.map(variant => [variant, stamp])) });
      window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { folders: [parentPath(file.key)] } }));
    })().catch(() => undefined);
  }, [host]);
  useEffect(() => { if (extracting && (!enabled || api.isPrivatePath(extracting.file.key) && !privateAllowed)) setExtracting(null); }, [extracting, enabled, privateAllowed]);
  useEffect(() => { if (metadataEditing && (!enabled || api.isPrivatePath(metadataEditing.file.key) && !privateAllowed)) setMetadataEditing(null); }, [metadataEditing, enabled, privateAllowed]);
  return <HostContext.Provider value={host}>
    {children}
    {enabled && [...slots.values()].map(value => (!api.isPrivatePath(value.request.file.key) || privateAllowed)
      && <PreviewModal key={value.id} {...value.request}
        onExtract={value.request.onExtract ?? ((file, picks) => setExtracting({ owner: value.owner, file, picks }))}
        onFindMedia={(file, want) => setMetadataEditing({ owner: value.owner, file, tab: want })}
        onTranslateSubtitle={(file, asset) => setTranslating({ owner: value.owner, file, asset })}
        onEditMetadata={file => setMetadataEditing({ owner: value.owner, file })}
        onSaveVideoThumbnail={async (video, file, rotation) => {
          const state = await saveCurrentVideoThumbnail(file, video, rotation);
          if (state) api.announceFileUpdated({ ...file, ...state });
          else window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { folders: [parentPath(file.key)] } }));
        }}
        onMissingCover={missingCover} minimizeRequest={value.minimize} chrome={chrome} onClose={() => { close(value.id); onPreviewClose?.(); }} />)}
    {enabled && metadataEditing && (!api.isPrivatePath(metadataEditing.file.key) || privateAllowed)
      && <MetadataEditor file={metadataEditing.file} initialTab={metadataEditing.tab} onClose={() => setMetadataEditing(null)} />}
    {enabled && translating && <SubtitleTranslateDialog file={translating.file} asset={translating.asset} onClose={() => setTranslating(null)}
      onManage={() => { setMetadataEditing({ owner: translating.owner, file: translating.file, tab: "subtitle" }); setTranslating(null); }} />}
    {enabled && extracting && (!api.isPrivatePath(extracting.file.key) || privateAllowed)
      && <ExtractDialog file={extracting.file} picks={extracting.picks} onClose={() => setExtracting(null)} />}
  </HostContext.Provider>;
}
/** 页面用来打开预览；页面卸载时自动释放它打开的预览。 */
export function usePreview() {
  const host = useContext(HostContext);
  if (!host) throw new Error("usePreview 必须在 PreviewHost 内使用");
  const owner = useId();
  useLayoutEffect(() => () => host.release(owner), [host, owner]);
  return {
    open: useCallback((request: PreviewRequest) => host.open(owner, request), [host, owner]),
    update: host.update,
    sync: useCallback((files: api.FileItem[]) => host.sync(owner, files), [host, owner]),
  };
}
