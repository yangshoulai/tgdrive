/** 独立图片与文档窗口复用完整预览宿主，内容依然使用当前账号的普通文件地址。 */
import { useEffect, useLayoutEffect, useState } from "react";
import * as api from "../api";
import { ShareDialog, baseName, getFileKind, isPlayable, type PreviewChrome } from "../files";
import { useSessionGuard } from "../shell";
import { Button, FullscreenDialogContext, Icon, LeaveGuard, confirmLeave, hasUnsavedChanges, toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, usePreview, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider } from "../user/private-session";
import { localImageCopies } from "./local";
import { documentWindow, imageWindow, localStore, type DocumentPayload, type ImagePayload } from "./native";
import { openWithApp, transfersAvailable } from "./transfers";
import { markWindow, useSlowLoading } from "./window-loading";

const windowType = new URLSearchParams(window.location.search).get("window");
markWindow("dk-image-window", windowType === "image");
markWindow("dk-document-window", windowType === "document");
export const isFilePreviewWindow = windowType === "image" || windowType === "document";
const FILE_CHANNEL = "tessera-desktop-preview-file";
const isOrdinaryImage = (file: api.FileItem) => !file.key.startsWith(".tgdrive/") && getFileKind(file.content_type, file.key) === "image";

export function interceptImage(request: PreviewRequest): boolean {
  const { file } = request;
  if (!imageWindow || !isOrdinaryImage(file) || request.url !== api.contentUrl(file.key) || request.downloadUrl !== api.contentUrl(file.key, true) ||
    request.sourceFor || request.loadAssets || request.onEditImage || request.onImageLoad) return false;
  const playlist = (request.playlistFiles ?? []).filter(isOrdinaryImage);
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

/** 工作区收到路径后自行读最新文件状态。 */
export function onPreviewFileChange(listener: (key: string) => void) {
  if ((!imageWindow && !documentWindow) || typeof BroadcastChannel === "undefined") return () => undefined;
  const channel = new BroadcastChannel(FILE_CHANNEL);
  channel.onmessage = ({ data }) => { if (typeof data === "string" && data && !data.startsWith(".tgdrive/")) listener(data); };
  return () => channel.close();
}

const WINDOW_CHROME: PreviewChrome = {
  windowed: true,
  imageDock: windowType === "image",
  documentWindow: windowType === "document",
  openWith: transfersAvailable ? file => void openWithApp(file) : undefined,
  // 本机已有完整副本的图片直接显示原图；前后几张在后台预读，左右切换不再先显示模糊的封面。
  localCopies: localStore ? localImageCopies : undefined,
  preloadImages: true,
};

function FilePreviewRequest({ payload, publicBase }: { payload: ImagePayload | DocumentPayload; publicBase?: string | null }) {
  const { open } = usePreview();
  const [sharing, setSharing] = useState<api.FileItem | null>(null);
  useLayoutEffect(() => {
    const { file, canShare } = payload;
    setSharing(null);
    open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), poster: api.fileThumbnail(file, "poster"),
      thumbnail: api.fileThumbnail(file), assetUrl: key => api.contentUrl(key), onShare: canShare ? setSharing : undefined,
      ...("playlist" in payload ? { playlistFiles: payload.playlist, anyFolder: payload.anyFolder } : { startEditing: payload.startEditing }) });
  }, [open, payload]);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(FILE_CHANNEL);
    const updated = (event: Event) => {
      const file = (event as CustomEvent<api.FileItem>).detail;
      if (file?.key && !file.key.startsWith(".tgdrive/")) channel.postMessage(file.key);
    };
    window.addEventListener(api.FILE_UPDATED_EVENT, updated);
    return () => { window.removeEventListener(api.FILE_UPDATED_EVENT, updated); channel.close(); };
  }, []);
  return sharing && <ShareDialog file={sharing} publicBase={publicBase} onClose={() => setSharing(null)}
    update={async (isPublic, options) => (await api.setPublic([sharing.key], isPublic, options)).objects[0]}
    onChange={file => {
      setSharing(file);
      api.announceFileUpdated(file);
    }} />;
}

export function FilePreviewWindow() {
  const { session, checking } = useSessionGuard(api.restoreSession);
  const [payload, setPayload] = useState<ImagePayload | DocumentPayload | null | undefined>(undefined);
  const [closing, setClosing] = useState(false);
  const image = windowType === "image";
  const bridge = image ? imageWindow : documentWindow;
  const slow = useSlowLoading();
  useEffect(() => {
    if (!bridge) { setPayload(null); return; }
    let active = true, delivered = false;
    let pending: ImagePayload | DocumentPayload | null = null;
    const stop = bridge.onPayload(value => {
      delivered = true;
      if (pending) { pending = value; return; }
      if (!hasUnsavedChanges()) { setPayload(value); return; }
      pending = value;
      void confirmLeave().then(leave => {
        if (active && leave && pending) setPayload(pending);
        pending = null;
      });
    });
    void bridge.payload().then(value => { if (active && !delivered) setPayload(value); })
      .catch(() => { if (active && !delivered) setPayload(null); });
    return () => { active = false; stop(); };
  }, [bridge]);
  // 先卸载编辑器的退出拦截，再通知原生窗口关闭，避免重复确认。
  useEffect(() => { if (closing) bridge?.close(); }, [bridge, closing]);
  const title = payload ? baseName(payload.file.key) : image ? "图片预览" : "文件预览";
  const loading = checking || payload === undefined;
  useDocumentTitle(title);
  if (loading || !session || session.unlocked === false || !payload) {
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
  return <FullscreenDialogContext.Provider value={!image}><PrivateSessionProvider enabled={false}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled={!closing} privateAllowed={false} chrome={WINDOW_CHROME} onPreviewClose={() => setClosing(true)}>
        <FilePreviewRequest payload={payload} publicBase={session.public_base_url} />
      </PreviewHost>
      {!image && <LeaveGuard />}
    </CacheTasksProvider>
  </PrivateSessionProvider></FullscreenDialogContext.Provider>;
}
