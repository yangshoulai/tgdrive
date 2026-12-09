/**
 * 视频播放窗口（docs/desktop-client-design.md §5.5）：在主窗口打开视频时交给独立窗口播放，可置顶（菜单「窗口 → 保持在最前面」）、全屏与画中画。
 * 播放窗口加载同一个桌面页面（?window=video），只显示网页的视频预览（字幕、倍速、列表、记住进度都在里面），铺满窗口。
 * 私密空间、回收站、分享等页面的视频仍在页面里播放：只接管自己普通文件的预览。
 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { PreviewModal, getFileKind } from "../files";
import { FullPageLoading, useSessionGuard } from "../shell";
import { toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider } from "../user/private-session";
import { videoWindow } from "./native";
import { TypeIcon } from "./file-icon";

export const isVideoWindow = new URLSearchParams(window.location.search).get("window") === "video";

const isVideo = (file: api.FileItem) => getFileKind(file.content_type, file.key) === "video";

/** PreviewHost 的 intercept：自己普通文件的视频交给播放窗口。 */
export function interceptVideo(request: PreviewRequest): boolean {
  const { file } = request;
  if (!videoWindow || !isVideo(file) || file.key.startsWith(".tgdrive/") || request.url !== api.contentUrl(file.key)) return false;
  const playlist = (request.playlistFiles ?? []).filter(item => isVideo(item) && !item.key.startsWith(".tgdrive/"));
  void videoWindow.open({ file, playlist }).catch(reason => toast.error(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "") : "无法打开播放窗口"));
  return true;
}

type Payload = { file: api.FileItem; playlist: api.FileItem[] };

export function VideoApp() {
  const { session, checking } = useSessionGuard(api.restoreSession);
  const [payload, setPayload] = useState<Payload | null | undefined>(undefined);
  useEffect(() => {
    document.documentElement.classList.add("dk-video-window");
    void videoWindow?.payload().then(value => setPayload(value as Payload | null)).catch(() => setPayload(null));
  }, []);
  useDocumentTitle(payload?.file ? payload.file.key.split("/").pop() ?? "Tessera" : "Tessera");
  if (checking || payload === undefined) return <FullPageLoading label="正在打开" />;
  if (!session || !payload) return <FullPageLoading label="没有可以播放的视频，请关闭这个窗口" />;
  const { file, playlist } = payload;
  return <PrivateSessionProvider enabled={false}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled privateAllowed={false}>
        <PreviewModal file={file} url={api.contentUrl(file.key)} downloadUrl={api.contentUrl(file.key, true)} assetUrl={key => api.contentUrl(key)}
          playlistFiles={playlist.length ? playlist : undefined} poster={api.fileThumbnail(file, "poster")} thumbnail={api.fileThumbnail(file)}
          chrome={{ windowed: true, icon: kind => <TypeIcon kind={kind} size="row" /> }} onClose={() => window.close()} />
      </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider>;
}
