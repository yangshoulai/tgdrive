/**
 * 视频播放窗口（docs/desktop-client-design.md §5.5）：在主窗口打开视频时交给独立窗口播放，可置顶（菜单「窗口 → 保持在最前面」）、全屏与画中画。
 * 播放窗口加载同一个桌面页面（?window=video），只显示网页的视频预览（字幕、倍速、列表、记住进度都在里面），铺满窗口。
 * 新外壳（v33）也接管私密空间的视频：窗口自己向服务器取私密授权，锁定就关闭。回收站、分享等页面的视频仍在页面里播放。
 */
import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import { baseName, getFileKind } from "../files";
import type { PreviewChrome, VideoSample } from "../preview-modal";
import { loadMediaEngine } from "../preview-runtime";
import { useSessionGuard } from "../shell";
import { saveCurrentVideoThumbnail } from "../thumbnails";
import { Button, Icon, toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider, usePrivateAccess, usePrivateSession } from "../user/private-session";
import { notifyPreviewFileChange } from "./file-preview-window";
import { fileWindowMaximize, previewQueue, videoWindow } from "./native";
import { openWithApp, transfersAvailable } from "./transfers";
import { markWindow, useSlowLoading } from "./window-loading";
import { PreviewModal, SubtitleTranslateDialog } from "../user/dialogs";
import { isVideoWindow } from "./window-kind";

/** 播放窗口常驻且只有一个，预先建好时还没有文件，打开视频时经事件收到（替换当前的），关闭时回到空闲。 */
const closeWindow = () => { if (videoWindow) videoWindow.close(); else window.close(); };
markWindow("dk-video-window", isVideoWindow);

const samplers=new Map<string,(sample:VideoSample)=>void>();
export function deliverVideoSample(value: unknown) { if (!value || typeof value!=="object") return; const sample=value as VideoSample; samplers.get(sample.token)?.(sample); }
/** 智能索引开启「播放时采集视频画面」时由外壳登记；只采集普通空间的视频。 */
let playbackSampler: ((sample: VideoSample) => void) | null = null;
export function setPlaybackSampler(sampler: ((sample: VideoSample) => void) | null) { playbackSampler = sampler; }

/** 从正在播放的画面取 224px 方图（每 30 秒最多一张），不建立第二路解码。 */
export function videoFrameSampler(send: (sample: Omit<VideoSample, "token">) => void) {
  let last = { etag: "", second: -Infinity };
  return (video: HTMLVideoElement, item: api.FileItem) => {
    if (api.isPrivatePath(item.key) || video.paused || item.etag === last.etag && Math.abs(video.currentTime - last.second) < 30) return;
    const side = Math.min(video.videoWidth, video.videoHeight);
    if (!side) return;
    last = { etag: item.etag, second: video.currentTime };
    const canvas = document.createElement("canvas"); canvas.width = 224; canvas.height = 224;
    const ctx = canvas.getContext("2d"); if (!ctx) return;
    ctx.drawImage(video, (video.videoWidth-side)/2, (video.videoHeight-side)/2, side, side, 0, 0, 224, 224);
    const second = video.currentTime;
    canvas.toBlob(async blob => { if (blob) send({ key: item.key, etag: item.etag, second, bytes: new Uint8Array(await blob.arrayBuffer()) }); }, "image/jpeg", .88);
  };
}
/** 工作区里播放（带定位或不交给播放窗口）的视频：在预览请求上挂采样回调。 */
export function attachPlaybackSampler(request: PreviewRequest) {
  const sampler = playbackSampler;
  if (!sampler || request.onVideoFrame || !isVideo(request.file) || api.isPrivatePath(request.file.key)) return;
  request.onVideoFrame = videoFrameSampler(sample => sampler({ ...sample, token: "" }));
}

const isVideo = (file: api.FileItem) => getFileKind(file.content_type, file.key) === "video";
/** 播放窗口能打开的位置：普通空间，以及新外壳上的私密空间（其他 .tgdrive 内部路径仍在工作区播放）。 */
const playableHere = (file: api.FileItem) => !file.key.startsWith(".tgdrive/") || (api.isPrivatePath(file.key));

/** PreviewHost 的 intercept：自己的视频交给播放窗口。 */
export function interceptVideo(request: PreviewRequest): boolean {
  const { file } = request;
  if (!videoWindow || !isVideo(file) || !playableHere(file) || request.sourceFor || request.url !== api.contentUrl(file.key)) return false;
  // 列表与当前视频同属私密或普通空间，不把两边的文件混在一个窗口里。
  const playlist = previewQueue(request.playlistFiles, file, item => isVideo(item) && playableHere(item) && api.isPrivatePath(item.key) === api.isPrivatePath(file.key));
  const sampler = request.onVideoSample ?? (api.isPrivatePath(file.key) ? null : playbackSampler);
  const sampleToken=sampler ? crypto.randomUUID() : undefined;
  if (sampleToken && sampler) { samplers.set(sampleToken, sampler); window.setTimeout(()=>samplers.delete(sampleToken), 6*3600*1000); }
  void videoWindow.open({ file, playlist, sampleToken }).catch(reason => toast.error(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "") : "无法打开播放窗口"));
  return true;
}

type Payload = { file: api.FileItem; playlist: api.FileItem[]; sampleToken?: string };
const VIDEO_CHROME: PreviewChrome = {
  windowed: true,
  windowMaximize: fileWindowMaximize,
  fitVideo: videoWindow?.fit,
  openWith: transfersAvailable ? file => void openWithApp(file) : undefined,
};

export function VideoApp() {
  const { session, checking } = useSessionGuard(() => api.restoreSession(undefined, true));
  const [payload, setPayload] = useState<Payload | null | undefined | "idle">(undefined);
  /** 每次收到文件加一：同一个视频再次打开也重新挂载播放器（从头加载、恢复记住的进度）。 */
  const [opened, setOpened] = useState(0);
  const slow = useSlowLoading();
  useEffect(() => {
    if (!videoWindow) { setPayload(null); return; }
    // 常驻窗口空闲时先准备脚本和样式。打开时复用同一加载请求，失败后仍可重试。
    void loadMediaEngine().catch(() => undefined);
    let active = true, delivered = false;
    const stop = videoWindow.onPayload(value => { delivered = true; if (active) { setPayload(value as Payload); setOpened(count => count + 1); } });
    const stopHidden = videoWindow.onHidden(() => { delivered = true; if (active) setPayload("idle"); });
    void videoWindow.payload()
      .then(value => { if (active && !delivered) setPayload(value ? value as Payload : "idle"); })
      .catch(() => { if (active && !delivered) setPayload("idle"); });
    return () => { active = false; stop(); stopHidden(); };
  }, []);
  const title = payload && payload !== "idle" ? baseName(payload.file.key) : "视频播放";
  useDocumentTitle(title);
  // 还没有视频或已关闭（窗口隐藏着）：保持空白，播放器已卸下；登录检查照常在后台完成。
  if (payload === "idle") return <div className="dk-window-quiet" />;
  if (checking || payload === undefined || !session || !payload) {
    const loading = payload === undefined || checking && Boolean(payload);
    if (loading && !slow) return <div className="dk-window-quiet" />;
    return <div className="dk-video-state" data-surface="preview">
      <header className="dk-drag"><span>{title}</span></header>
      <div className="dk-video-state-content" role={loading ? "status" : "alert"}>
        {loading ? <><span className="spinner" /><strong>正在打开视频…</strong></> : <>
          <Icon name="alert" size={22} />
          <strong>{payload ? "暂时无法打开视频" : "没有可播放的视频"}</strong>
          <p>{payload ? "请检查连接，或在主窗口重新登录后重试。" : "请回到文件列表重新打开视频。"}</p>
          <div className="dk-video-state-actions">
            <Button onClick={closeWindow}>关闭窗口</Button>
            {payload && <Button variant="primary" icon="refresh" onClick={() => window.location.reload()}>重试</Button>}
          </div>
        </>}
      </div>
    </div>;
  }
  const privateFile = api.isPrivatePath(payload.file.key);
  return <PrivateSessionProvider enabled={privateFile}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled privateAllowed={privateFile}>
        {privateFile ? <PrivateVideo key={opened} payload={payload} /> : <VideoPreview key={opened} payload={payload} />}
      </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider>;
}

function VideoPreview({ payload }: { payload: Payload }) {
  // 每次打开都重新挂载；保存时只更新对应的队列项，不打断当前播放。
  const [{ file, playlist }, setQueue] = useState(payload);
  // 采样令牌只对应打开时的那个文件；播放列表里切到别的视频不回传。
  const sampler = useRef(videoFrameSampler(sample => {
    void videoWindow?.sample({ ...sample, token: payload.sampleToken }).catch(() => undefined);
  }));
  const onVideoFrame = (video: HTMLVideoElement, item: api.FileItem) => {
    if (payload.sampleToken && item.key === payload.file.key && item.etag === payload.file.etag) sampler.current(video, item);
  };
  const [translating, setTranslating] = useState<{ file: api.FileItem; asset?: string } | null>(null);
  return <><PreviewModal file={file} url={api.contentUrl(file.key)} downloadUrl={api.contentUrl(file.key, true)} assetUrl={key => api.contentUrl(key)}
    playlistFiles={playlist.length ? playlist : undefined} onVideoFrame={onVideoFrame} poster={api.fileThumbnail(file, "poster")} thumbnail={api.fileThumbnail(file)}
    onSaveVideoThumbnail={async (video, item, rotation) => {
      const state = await saveCurrentVideoThumbnail(item, video, rotation);
      notifyPreviewFileChange(item.key);
      if (!state) return;
      const update = (entry: api.FileItem) => entry.key === item.key && entry.etag === item.etag ? { ...entry, ...state } : entry;
      setQueue(current => ({ file: update(current.file), playlist: current.playlist.map(update) }));
    }}
    onTranslateSubtitle={(item, asset) => setTranslating({ file: item, asset })} chrome={VIDEO_CHROME} onClose={closeWindow} />
    {translating && <SubtitleTranslateDialog file={translating.file} asset={translating.asset} onClose={() => setTranslating(null)} />}</>;
}

/** 私密视频：窗口与主窗口共用登录会话，自己向服务器取私密授权；拿到之前不播放，任一窗口锁定、闲置到期或改密码就关闭窗口。 */
function PrivateVideo({ payload }: { payload: Payload }) {
  const { grant, restoring, restore } = usePrivateAccess();
  const asked = useRef(false);
  usePrivateSession(grant, closeWindow, ".preview-modal.is-private");
  useEffect(() => {
    if (grant || restoring) return;
    if (!asked.current) { asked.current = true; restore(); return; }
    toast.info("私密空间已锁定，请在主窗口解锁后再播放");
    closeWindow();
  }, [grant, restoring]);
  return grant ? <VideoPreview payload={payload} /> : <div className="dk-window-quiet" />;
}
