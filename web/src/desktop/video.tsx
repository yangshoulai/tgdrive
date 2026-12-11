/**
 * 视频播放窗口（docs/desktop-client-design.md §5.5）：在主窗口打开视频时交给独立窗口播放，可置顶（菜单「窗口 → 保持在最前面」）、全屏与画中画。
 * 播放窗口加载同一个桌面页面（?window=video），只显示网页的视频预览（字幕、倍速、列表、记住进度都在里面），铺满窗口。
 * 私密空间、回收站、分享等页面的视频仍在页面里播放：只接管自己普通文件的预览。
 */
import { useEffect, useLayoutEffect, useState } from "react";
import * as api from "../api";
import { PreviewModal, baseName, getFileKind, type PreviewChrome } from "../files";
import { useSessionGuard } from "../shell";
import { Button, Icon, toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider } from "../user/private-session";
import { videoWindow } from "./native";
import { openWithApp, transfersAvailable } from "./transfers";
import { markWindow, useSlowLoading } from "./window-loading";

export const isVideoWindow = new URLSearchParams(window.location.search).get("window") === "video";
markWindow("dk-video-window", isVideoWindow);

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
const VIDEO_CHROME: PreviewChrome = {
  windowed: true,
  fitVideo: videoWindow?.fit,
  openWith: transfersAvailable ? file => void openWithApp(file) : undefined,
};

export function VideoApp() {
  const { session, checking } = useSessionGuard(api.restoreSession);
  const [payload, setPayload] = useState<Payload | null | undefined>(undefined);
  const slow = useSlowLoading();
  useEffect(() => {
    if (!videoWindow) { setPayload(null); return; }
    let active = true;
    void videoWindow.payload()
      .then(value => { if (active) setPayload(value as Payload | null); })
      .catch(() => { if (active) setPayload(null); });
    return () => { active = false; };
  }, []);
  const title = payload ? baseName(payload.file.key) : "视频播放";
  useDocumentTitle(title);
  if (checking || payload === undefined || !session || !payload) {
    const loading = payload === undefined || checking && Boolean(payload);
    if (loading && !slow) return <div className="dk-video-state is-quiet"><header className="dk-drag" /></div>;
    return <div className="dk-video-state">
      <header className="dk-drag"><span>{title}</span></header>
      <div className="dk-video-state-content" role={loading ? "status" : "alert"}>
        {loading ? <><span className="spinner" /><strong>正在打开视频…</strong></> : <>
          <Icon name="alert" size={22} />
          <strong>{payload ? "暂时无法打开视频" : "没有可播放的视频"}</strong>
          <p>{payload ? "请检查连接，或在主窗口重新登录后重试。" : "请回到文件列表重新打开视频。"}</p>
          <div className="dk-video-state-actions">
            <Button onClick={() => window.close()}>关闭窗口</Button>
            {payload && <Button variant="primary" icon="refresh" onClick={() => window.location.reload()}>重试</Button>}
          </div>
        </>}
      </div>
    </div>;
  }
  const { file, playlist } = payload;
  return <PrivateSessionProvider enabled={false}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled privateAllowed={false}>
        <PreviewModal file={file} url={api.contentUrl(file.key)} downloadUrl={api.contentUrl(file.key, true)} assetUrl={key => api.contentUrl(key)}
          playlistFiles={playlist.length ? playlist : undefined} poster={api.fileThumbnail(file, "poster")} thumbnail={api.fileThumbnail(file)}
          chrome={VIDEO_CHROME} onClose={() => window.close()} />
      </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider>;
}
