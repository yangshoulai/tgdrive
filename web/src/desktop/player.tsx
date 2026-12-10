/**
 * 桌面端的音乐播放（docs/desktop-client-design.md §4.5、§5.5）。
 * 普通文件在独立窗口播放。最小化后主工作区使用同一播放器的状态和控制。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, FileVisual, getFileKind, isPlayable, type PreviewChrome } from "../files";
import { NOW_PLAYING_EVENT, currentNowPlaying, mediaAction, type NowPlaying } from "../media-session";
import { MinimizedPlayback } from "../preview-media";
import { useSessionGuard } from "../shell";
import { Button, IconButton, OverlaySurface, toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, usePreview, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider } from "../user/private-session";
import { musicWindow, onNativeCommand, reportNowPlaying, type MusicPayload, type MusicWindowState } from "./native";
import { openWithApp, transfersAvailable } from "./transfers";

export const isAudioWindow = new URLSearchParams(window.location.search).get("window") === "music";

const isAudio = (file: api.FileItem) => getFileKind(file.content_type, file.key) === "audio";

export function interceptAudio(request: PreviewRequest): boolean {
  const { file } = request;
  if (!musicWindow || !isAudio(file)) return false;
  // 私密授权、回收站与助手附件继续使用各自页面的内容地址和生命周期。
  if (file.key.startsWith(".tgdrive/") || request.url !== api.contentUrl(file.key) || request.sourceFor || request.loadAssets || !isPlayable(file.key, file.content_type)) {
    musicWindow.close();
    return false;
  }
  const playlist = (request.playlistFiles ?? []).filter(item => isAudio(item) && !item.key.startsWith(".tgdrive/"));
  void musicWindow.open({ file, playlist, playlistLabel: request.playlistLabel, anyFolder: request.anyFolder }).catch(reason => {
    toast.error(api.errorMessage(reason, "无法打开音乐播放器").replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
  });
  return true;
}

const AUDIO_CHROME: PreviewChrome = {
  windowed: true,
  audioPlayback: musicWindow ?? undefined,
  openWith: transfersAvailable ? file => void openWithApp(file) : undefined,
};

function MusicPreview({ payload }: { payload: MusicPayload }) {
  const { open } = usePreview();
  useLayoutEffect(() => {
    const { file, playlist, playlistLabel, anyFolder } = payload;
    open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key),
      playlistFiles: playlist.length ? playlist : undefined, poster: api.fileThumbnail(file, "poster"), thumbnail: api.fileThumbnail(file), playlistLabel, anyFolder });
  }, [open, payload]);
  return null;
}

export function AudioApp() {
  const { session, checking } = useSessionGuard(api.restoreSession);
  const [payload, setPayload] = useState<MusicPayload | null | undefined>(undefined);
  useLayoutEffect(() => {
    document.documentElement.classList.add("dk-audio-window");
    return () => document.documentElement.classList.remove("dk-audio-window");
  }, []);
  useEffect(() => {
    if (!musicWindow) { setPayload(null); return; }
    let active = true, pushed = false;
    const stop = musicWindow.onPayload(value => { pushed = true; setPayload(value); });
    void musicWindow.payload().then(value => { if (active && !pushed) setPayload(value); })
      .catch(() => { if (active && !pushed) setPayload(null); });
    return () => { active = false; stop(); };
  }, []);
  const title = payload?.file.media?.title || (payload ? baseName(payload.file.key) : "音乐播放");
  useDocumentTitle(title);
  if (checking || payload === undefined || !session || !payload || session.unlocked === false) {
    const loading = checking || payload === undefined;
    return <div className="dk-video-state">
      <header className="dk-drag"><span>{title}</span></header>
      <div className="dk-video-state-content" role={loading ? "status" : "alert"}>
        {loading ? <><span className="spinner" /><strong>正在打开音乐…</strong></> : <>
          <strong>暂时无法打开音乐</strong>
          <p>请回到文件列表重新打开音乐。</p>
          <Button onClick={() => window.close()}>关闭窗口</Button>
        </>}
      </div>
    </div>;
  }
  return <PrivateSessionProvider enabled={false}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled privateAllowed={false} chrome={AUDIO_CHROME} onPreviewClose={() => window.close()}>
        <MusicPreview payload={payload} />
      </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider>;
}

export function MusicMiniPlayer() {
  const [state, setState] = useState<MusicWindowState | null>(null);
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);
  const [moving, setMoving] = useState(false);
  const backdrop = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const titleId = useId();
  useEffect(() => {
    if (!musicWindow) return;
    let active = true, pushed = false;
    const update = (value: MusicWindowState | null) => {
      setState(value);
      if (!value?.minimized || !value.playback) {
        drag.current = null;
        setMoving(false);
      }
      if (!value) setOffset(null);
    };
    const stop = musicWindow.onState(value => { pushed = true; update(value); });
    void musicWindow.state().then(value => { if (active && !pushed) update(value); }).catch(() => undefined);
    return () => { active = false; stop(); };
  }, []);
  function startMove(event: ReactPointerEvent<HTMLElement>) {
    const node = backdrop.current;
    if (!node || !event.isPrimary || event.button !== 0 || drag.current) return;
    if (!(event.target as Element).closest(".modal-heading, .file-tile")) return;
    event.preventDefault();
    const rect = node.getBoundingClientRect();
    // 视口或助手尺寸变化后，按当前实际位置起拖，避免从约束前的偏移跳回。
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: rect.left - node.offsetLeft, y: rect.top - node.offsetTop };
    node.setPointerCapture(event.pointerId);
    setMoving(true);
  }
  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    setOffset({ x: current.x + event.clientX - current.startX, y: current.y + event.clientY - current.startY });
  }
  function endMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setMoving(false);
  }
  if (!musicWindow || !state?.minimized || !state.playback) return null;
  const { control, close, show } = musicWindow;
  const { playback } = state, { file } = playback;
  return createPortal(<OverlaySurface.Provider value="preview"><div ref={backdrop} className="modal-backdrop is-minimized desktop-music-mini" data-surface="preview" role="presentation"
    style={{ "--preview-tint": playback.coverTint, ...(offset ? { "--mini-x": `${offset.x}px`, "--mini-y": `${offset.y}px` } : {}) } as CSSProperties}
    onPointerMove={move} onPointerUp={endMove} onPointerCancel={endMove} onLostPointerCapture={endMove}>
    <div className={`modal preview-modal-audio is-minimized is-movable${moving ? " is-moving" : ""}`} role="region" aria-labelledby={titleId}>
      <header className="modal-header" onPointerDown={startMove}>
        <FileVisual kind="audio" src={api.fileThumbnail(file)} size="lg" />
        <div className="modal-heading">
          <h2 id={titleId} title={file.media?.title || baseName(file.key)}>{file.media?.title || baseName(file.key).replace(/\.[^.]+$/, "")}</h2>
          {file.media?.artist && <p className="preview-audio-artist">{file.media.artist}</p>}
        </div>
        <div className="modal-window-actions">
          <IconButton icon="restore" label="恢复播放器" size="sm" onClick={show} />
          <IconButton icon="x" label="关闭播放器" size="sm" onClick={close} />
        </div>
      </header>
      <div className="modal-minimized-controls"><MinimizedPlayback progress={playback} state={playback.state} playing={playback.playing} lyric={playback.lyric} speed={playback.speed}
        onToggle={() => control({ action: "toggle" })} onSeek={time => control({ action: "seek", time })} onRetry={() => control({ action: "retry" })}
        nav={{ index: 0, count: playback.canNavigate ? 2 : 1, mode: playback.mode, onMode: mode => control({ action: "mode", mode }),
          onPrevious: () => control({ action: "previous" }), onNext: () => control({ action: "next" }) }} /></div>
    </div>
  </div></OverlaySurface.Provider>, document.body);
}

export function usePlayerBridge() {
  useEffect(() => {
    const report = (value: NowPlaying | null) => reportNowPlaying(value && { title: value.title, artist: value.artist, playing: value.playing, canNavigate: value.canNavigate });
    const changed = (event: Event) => report((event as CustomEvent<NowPlaying | null>).detail);
    window.addEventListener(NOW_PLAYING_EVENT, changed);
    report(currentNowPlaying());
    const stop = onNativeCommand(command => {
      if (command === "player:toggle") mediaAction(currentNowPlaying()?.playing ? "pause" : "play");
      else if (command === "player:pause") mediaAction("pause");
      else if (command === "player:next") mediaAction("nexttrack");
      else if (command === "player:previous") mediaAction("previoustrack");
    });
    return () => { window.removeEventListener(NOW_PLAYING_EVENT, changed); stop(); reportNowPlaying(null); };
  }, []);
}
