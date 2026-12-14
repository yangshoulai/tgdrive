/** 独立图片与文档窗口复用完整预览宿主，内容依然使用当前账号的普通文件地址。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "../api";
import { ShareDialog, baseName, getFileKind, isPlayable, type PreviewChrome } from "../files";
import { useSessionGuard } from "../shell";
import { Button, FullscreenDialogContext, Icon, LeaveGuard, confirmLeave, hasUnsavedChanges, toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, usePreview, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider, usePrivateAccess, usePrivateSession } from "../user/private-session";
import { localImageCopies } from "./local";
import { previewQueue, documentWindow, videoWindow, fileWindowMaximize, imageWindow, imageWindowPrivate, localStore, type DocumentPayload, type ImagePayload } from "./native";
import { openWithApp, transfersAvailable } from "./transfers";
import { markWindow, useSlowLoading } from "./window-loading";

const windowType = new URLSearchParams(window.location.search).get("window");
markWindow("dk-image-window", windowType === "image");
markWindow("dk-document-window", windowType === "document");
export const isFilePreviewWindow = windowType === "image" || windowType === "document";
const FILE_CHANNEL = "tessera-desktop-preview-file";
// 普通空间的图片；新外壳（v27）也接受私密空间的图片，其他 .tgdrive 内部路径仍在工作区预览。
const isOrdinaryImage = (file: api.FileItem) => (!file.key.startsWith(".tgdrive/") || (imageWindowPrivate && api.isPrivatePath(file.key)))
  && getFileKind(file.content_type, file.key) === "image";

export function interceptImage(request: PreviewRequest): boolean {
  const { file } = request;
  if (!imageWindow || !isOrdinaryImage(file) || request.url !== api.contentUrl(file.key) || request.downloadUrl !== api.contentUrl(file.key, true) ||
    request.sourceFor || request.loadAssets || request.onEditImage || request.onImageLoad) return false;
  // 列表与当前图同属私密或普通空间，不把两边的文件混在一个窗口里。
  const playlist = previewQueue(request.playlistFiles, file, item => isOrdinaryImage(item) && api.isPrivatePath(item.key) === api.isPrivatePath(file.key));
  void imageWindow.open({ file, playlist, anyFolder: request.anyFolder, canShare: Boolean(request.onShare) }).catch(reason => {
    toast.error(api.errorMessage(reason, "无法打开图片窗口").replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
  });
  return true;
}

export function interceptDocument(request: PreviewRequest): boolean {
  const { file } = request;
  const kind = getFileKind(file.content_type, file.key);
  const playableMedia = (kind === "video" || kind === "audio") && isPlayable(file.key, file.content_type);
  if (!documentWindow || file.key.startsWith(".tgdrive/") || kind === "folder" || kind === "image" || playableMedia ||
    request.url !== api.contentUrl(file.key) || request.downloadUrl !== api.contentUrl(file.key, true) || request.sourceFor || request.loadAssets || request.onExtract) return false;
  void documentWindow.open({ file, canShare: Boolean(request.onShare), startEditing: request.startEditing }).catch(reason => {
    toast.error(api.errorMessage(reason, "无法打开文件预览").replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
  });
  return true;
}

/** 私密视频只通知刷新，避免在跨窗口频道中暴露私密文件名和路径。 */
export function notifyPreviewFileChange(key: string) {
  if (typeof BroadcastChannel === "undefined" || !key || (key.startsWith(".tgdrive/") && !api.isPrivatePath(key))) return;
  const channel = new BroadcastChannel(FILE_CHANNEL);
  channel.postMessage(api.isPrivatePath(key) ? { privateCover: true } : key);
  channel.close();
}

/** 工作区收到路径后自行读最新文件状态。 */
export function onPreviewFileChange(listener: (key: string) => void, privateCoverChanged?: () => void) {
  if ((!imageWindow && !documentWindow && !videoWindow) || typeof BroadcastChannel === "undefined") return () => undefined;
  const channel = new BroadcastChannel(FILE_CHANNEL);
  channel.onmessage = ({ data }) => {
    if (typeof data === "string" && data && !data.startsWith(".tgdrive/")) listener(data);
    else if (data?.privateCover === true && api.getPrivateAccess()) privateCoverChanged?.();
  };
  return () => channel.close();
}

const WINDOW_CHROME: PreviewChrome = {
  windowed: true,
  windowMaximize: fileWindowMaximize,
  imageDock: windowType === "image",
  documentWindow: windowType === "document",
  openWith: transfersAvailable ? file => void openWithApp(file) : undefined,
  // 本机已有完整副本的图片直接显示原图；前后几张在后台预读，左右切换不再先显示模糊的封面。
  localCopies: localStore ? localImageCopies : undefined,
  preloadImages: true,
};

function FilePreviewRequest({ payload, publicBase, onLocked }: { payload: ImagePayload | DocumentPayload; publicBase?: string | null; onLocked: () => void }) {
  const { open } = usePreview();
  const [sharing, setSharing] = useState<api.FileItem | null>(null);
  // 私密图片：窗口与主窗口共用登录会话，自己向服务器取私密授权；拿到之前不打开，锁定（任一窗口锁定、闲置到期、改密码）就关闭窗口。
  const privateFile = api.isPrivatePath(payload.file.key);
  const { grant, restoring, restore } = usePrivateAccess();
  const ready = !privateFile || grant !== null;
  const granted = useRef(false), retried = useRef<object | null>(null);
  const lockedRef = useRef(onLocked); lockedRef.current = onLocked;
  usePrivateSession(privateFile ? grant : null, () => lockedRef.current(), ".preview-modal.is-private");
  useEffect(() => {
    if (!privateFile) { granted.current = false; return; }
    if (grant) { granted.current = true; return; }
    if (restoring) return;
    // 常驻窗口里的授权可能是之前查的（之后才在主窗口解锁）：每张私密图片先向服务器再确认一次，仍未解锁才关闭。
    if (!granted.current && retried.current !== payload) { retried.current = payload; restore(); return; }
    lockedRef.current();
  }, [privateFile, grant, restoring, payload]);
  useLayoutEffect(() => {
    if (!ready) return;
    const { file, canShare } = payload;
    setSharing(null);
    open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), poster: api.fileThumbnail(file, "poster"),
      thumbnail: api.fileThumbnail(file), assetUrl: key => api.contentUrl(key), onShare: canShare ? setSharing : undefined,
      ...("playlist" in payload ? { playlistFiles: payload.playlist, anyFolder: payload.anyFolder } : { startEditing: payload.startEditing }) });
  }, [open, payload, ready]);
  useEffect(() => {
    const updated = (event: Event) => {
      const file = (event as CustomEvent<api.FileItem>).detail;
      if (file?.key && !file.key.startsWith(".tgdrive/")) notifyPreviewFileChange(file.key);
    };
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => window.removeEventListener(api.FILE_UPDATED_EVENT, updated);
  }, []);
  return sharing && <ShareDialog file={sharing} publicBase={publicBase} onClose={() => setSharing(null)}
    update={async (isPublic, options) => (await api.setPublic([sharing.key], isPublic, options)).objects[0]}
    onChange={file => {
      setSharing(file);
      api.announceFileUpdated(file);
    }} />;
}

export function FilePreviewWindow() {
  const { session, checking } = useSessionGuard(() => api.restoreSession(undefined, true));
  // idle：常驻的图片窗口（外壳 v28）隐藏着、或预先建好还没打开过图片。
  const [payload, setPayload] = useState<ImagePayload | DocumentPayload | null | undefined | "idle">(undefined);
  const [closing, setClosing] = useState(false);
  const [clearId, setClearId] = useState<number>();
  const image = windowType === "image";
  const bridge = image ? imageWindow : documentWindow;
  const slow = useSlowLoading();
  useEffect(() => {
    if (!bridge) { setPayload(null); return; }
    let active = true, delivered = false;
    let pending: ImagePayload | DocumentPayload | null = null;
    const stop = bridge.onPayload(value => {
      delivered = true;
      setClosing(false);
      if (pending) { pending = value; return; }
      if (!hasUnsavedChanges()) { setPayload(value); return; }
      pending = value;
      void confirmLeave().then(leave => {
        if (active && leave && pending) setPayload(pending);
        pending = null;
      });
    });
    const stopHidden = bridge.onHidden?.(id => {
      delivered = true; pending = null;
      setPayload("idle"); setClosing(false); setClearId(id);
    });
    void bridge.payload().then(value => { if (active && !delivered) setPayload(value ?? (bridge.onHidden ? "idle" : null)); })
      .catch(() => { if (active && !delivered) setPayload(null); });
    return () => { active = false; stop(); stopHidden?.(); };
  }, [bridge]);
  // React 卸载预览后再留出一次实际绘制的机会。切换或销毁时不回传旧的确认。
  useLayoutEffect(() => {
    if (!image || payload !== "idle" || clearId === undefined || !imageWindow?.cleared) return;
    const cleared = imageWindow.cleared;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { void cleared(clearId).catch(() => undefined); });
    });
    return () => cancelAnimationFrame(frame);
  }, [image, payload, clearId]);
  // 常驻的文档窗口（外壳 v33）：点窗口的关闭按钮时先确认未保存的编辑，放弃或没有修改才关闭（隐藏）。
  useEffect(() => bridge?.onCloseRequest?.(() => {
    if (!hasUnsavedChanges()) { setClosing(true); return; }
    void confirmLeave().then(leave => { if (leave) setClosing(true); });
  }), [bridge]);
  // 先卸载编辑器的退出拦截，再通知原生窗口关闭，避免重复确认。
  useEffect(() => { if (closing) bridge?.close(); }, [bridge, closing]);
  const title = payload && payload !== "idle" ? baseName(payload.file.key) : image ? "图片预览" : "文件预览";
  const loading = checking || payload === undefined;
  useDocumentTitle(title);
  // 隐藏着的常驻窗口保留登录与私密授权（Provider 不卸载），只是不显示任何预览。
  if (payload === "idle" && (loading || !session || session.unlocked === false)) return <div className="dk-window-quiet" />;
  if (!session) return null;
  if (payload !== "idle" && (loading || !session || session.unlocked === false || !payload)) {
    if (loading && !slow) return <div className="dk-window-quiet" />;
    return <div className="dk-video-state">
      <header className="dk-drag"><span>{title}</span></header>
      <div className="dk-video-state-content" role={loading ? "status" : "alert"}>
        {loading ? <><span className="spinner" /><strong>正在打开预览…</strong></> : <>
          <Icon name="alert" size={22} />
          <strong>暂时无法打开预览</strong>
          <p>请回到文件列表重新打开。</p>
          <Button onClick={() => window.close()}>关闭窗口</Button>
        </>}
      </div>
    </div>;
  }
  return <FullscreenDialogContext.Provider value={!image}><PrivateSessionProvider enabled={image && imageWindowPrivate}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled={!closing && payload !== "idle"} privateAllowed={image && imageWindowPrivate} chrome={WINDOW_CHROME} onPreviewClose={() => setClosing(true)}>
        {payload !== "idle" && <FilePreviewRequest payload={payload} publicBase={session.public_base_url} onLocked={() => setClosing(true)} />}
      </PreviewHost>
      {payload === "idle" && <div className="dk-window-quiet" />}
      {!image && <LeaveGuard />}
    </CacheTasksProvider>
  </PrivateSessionProvider></FullscreenDialogContext.Provider>;
}
