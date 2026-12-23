/**
 * 桌面端的音乐播放（docs/desktop-client-design.md §4.5、§5.5）。
 * 普通文件在独立窗口播放。最小化后主工作区使用同一播放器的状态和控制。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as api from "../api";
import { baseName, FileVisual, getFileKind, isPlayable, type PreviewChrome } from "../files";
import { NOW_PLAYING_EVENT, currentNowPlaying, mediaAction, type NowPlaying } from "../media-session";
import { MinimizedPlayback } from "../preview-media";
import { useSessionGuard } from "../shell";
import { Button, Icon, IconButton, OverlaySurface, toast, useDocumentTitle } from "../ui";
import { CacheTasksProvider } from "../user/cache";
import { PreviewHost, usePreview, type PreviewRequest } from "../user/preview-host";
import { PrivateSessionProvider } from "../user/private-session";
import { isMac, previewQueue, musicWindow, onNativeCommand, reportNowPlaying, type MusicPayload, type MusicPlayback, type MusicWindowState } from "./native";
import { openWithApp, transfersAvailable } from "./transfers";
import { markWindow, useSlowLoading } from "./window-loading";

export const isAudioWindow = new URLSearchParams(window.location.search).get("window") === "music";
markWindow("dk-audio-window", isAudioWindow);

const isAudio = (file: api.FileItem) => getFileKind(file.content_type, file.key) === "audio";

export function interceptAudio(request: PreviewRequest): boolean {
  const { file } = request;
  if (!musicWindow || !isAudio(file)) return false;
  // 私密授权、回收站与助手附件继续使用各自页面的内容地址和生命周期。
  if (file.key.startsWith(".tgdrive/") || request.url !== api.contentUrl(file.key) || request.sourceFor || request.loadAssets || !isPlayable(file.key, file.content_type)) {
    musicWindow.close();
    return false;
  }
  const playlist = previewQueue(request.playlistFiles, file, item => isAudio(item) && !item.key.startsWith(".tgdrive/"));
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

/** 关闭经主进程：常驻窗口只隐藏（renderer 的 window.close() 会直接销毁窗口）。 */
const closeMusic = () => musicWindow ? musicWindow.close() : window.close();

export function AudioApp() {
  const { session, checking } = useSessionGuard(() => api.restoreSession(undefined, true));
  // 常驻窗口（v33）：没有音乐时是 idle（隐藏着等待下一首），关闭时卸下播放器回到 idle。
  const resident = Boolean(musicWindow?.onHidden);
  const [payload, setPayload] = useState<MusicPayload | null | undefined | "idle">(undefined);
  const slow = useSlowLoading();
  useEffect(() => {
    if (!musicWindow) { setPayload(null); return; }
    let active = true, pushed = false;
    const stop = musicWindow.onPayload(value => { pushed = true; setPayload(value); });
    const stopHidden = musicWindow.onHidden?.(() => { pushed = true; setPayload("idle"); });
    void musicWindow.payload().then(value => { if (active && !pushed) setPayload(value ?? (resident ? "idle" : null)); })
      .catch(() => { if (active && !pushed) setPayload(null); });
    return () => { active = false; stop(); stopHidden?.(); };
  }, [resident]);
  const current = payload === "idle" ? null : payload;
  const title = current?.file.media?.title || (current ? baseName(current.file.key) : "音乐播放");
  useDocumentTitle(title);
  if (payload === "idle") return <div className="dk-window-quiet" />;
  if (checking || payload === undefined || !session || !payload || session.unlocked === false) {
    const loading = checking || payload === undefined;
    if (loading && !slow) return <div className="dk-window-quiet" />;
    return <div className="dk-video-state">
      <header className="dk-drag"><span>{title}</span></header>
      <div className="dk-video-state-content" role={loading ? "status" : "alert"}>
        {loading ? <><span className="spinner" /><strong>正在打开音乐…</strong></> : <>
          <strong>暂时无法打开音乐</strong>
          <p>请回到文件列表重新打开音乐。</p>
          <Button onClick={closeMusic}>关闭窗口</Button>
        </>}
      </div>
    </div>;
  }
  return <PrivateSessionProvider enabled={false}>
    <CacheTasksProvider enabled={false} onOpenTasks={() => undefined}>
      <PreviewHost enabled privateAllowed={false} chrome={AUDIO_CHROME} onPreviewClose={closeMusic}>
        <MusicPreview payload={payload} />
      </PreviewHost>
    </CacheTasksProvider>
  </PrivateSessionProvider>;
}

export const isMiniWindow = new URLSearchParams(window.location.search).get("window") === "mini";

/** 订阅独立音乐窗口的状态（工作区与置顶小窗共用）。 */
function useMusicState() {
  const [state, setState] = useState<MusicWindowState | null>(null);
  useEffect(() => {
    if (!musicWindow) return;
    let active = true, pushed = false;
    const stop = musicWindow.onState(value => { pushed = true; setState(value); });
    void musicWindow.state().then(value => { if (active && !pushed) setState(value); }).catch(() => undefined);
    return () => { active = false; stop(); };
  }, []);
  return state;
}

/** 小播放器卡片：封面、标题、播放控制与进度。窗口按钮由使用方给出。 */
function MiniCard({ playback, actions, className, onHeaderDown }: {
  playback: MusicPlayback; actions: ReactNode; className?: string; onHeaderDown?: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
  const titleId = useId();
  const control = musicWindow!.control, { file } = playback;
  return <div className={`modal preview-modal-audio is-minimized${className ? ` ${className}` : ""}`} role="region" aria-labelledby={titleId}>
    <header className="modal-header" onPointerDown={onHeaderDown}>
      <FileVisual kind="audio" src={api.fileThumbnail(file)} size="lg" />
      <div className="modal-heading">
        <h2 id={titleId} title={file.media?.title || baseName(file.key)}>{file.media?.title || baseName(file.key).replace(/\.[^.]+$/, "")}</h2>
        {file.media?.artist && <p className="preview-audio-artist">{file.media.artist}</p>}
      </div>
      <div className="modal-window-actions">{actions}</div>
    </header>
    <div className="modal-minimized-controls"><MinimizedPlayback progress={playback} state={playback.state} playing={playback.playing} lyric={playback.lyric} speed={playback.speed}
      sound={playback.volume && { volume: playback.volume, onMute: () => control({ action: "toggleMute" }),
        onVolume: level => control({ action: "volume", level }) }}
      onToggle={() => control({ action: "toggle" })} onSeek={time => control({ action: "seek", time })} onRetry={() => control({ action: "retry" })}
      nav={{ index: 0, count: playback.canNavigate ? 2 : 1, mode: playback.mode, onMode: mode => control({ action: "mode", mode }),
        onPrevious: () => control({ action: "previous" }), onNext: () => control({ action: "next" }) }} /></div>
  </div>;
}

function TrayButton() {
  return musicWindow?.toTray ? <IconButton icon="menuBar" label={isMac ? "移到菜单栏" : "移到系统托盘"}
    size="sm" className="dk-music-to-tray" onClick={musicWindow.toTray} /> : null;
}

export function WorkspacePlayer() {
  const state = useMusicState();
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);
  const [moving, setMoving] = useState(false);
  const backdrop = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const shown = Boolean(state?.minimized && state.playback && !state.floating);
  useEffect(() => {
    if (shown) return;
    drag.current = null;
    setMoving(false);
    if (!state) setOffset(null);
  }, [shown, state]);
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
  if (!musicWindow || !state?.playback) return null;
  if (!shown) return <NowPlayingStatus playback={state.playback} />;
  const { close, show, float } = musicWindow, { playback } = state;
  return createPortal(<OverlaySurface.Provider value="preview"><div ref={backdrop} className="modal-backdrop is-minimized desktop-music-mini" data-surface="preview" role="presentation"
    style={{ "--preview-tint": playback.coverTint, ...(offset ? { "--mini-x": `${offset.x}px`, "--mini-y": `${offset.y}px` } : {}) } as CSSProperties}
    onPointerMove={move} onPointerUp={endMove} onPointerCancel={endMove} onLostPointerCapture={endMove}>
    <MiniCard playback={playback} className={`is-movable${moving ? " is-moving" : ""}`} onHeaderDown={startMove} actions={<>
      <TrayButton />
      {float && <IconButton icon="pin" label="置顶小窗" size="sm" onClick={float} />}
      <IconButton icon="restore" label="恢复播放器" size="sm" onClick={show} />
      <IconButton icon="x" label="关闭播放器" size="sm" onClick={close} />
    </>} />
  </div></OverlaySurface.Provider>, document.body);
}

/**
 * 主窗口状态栏的「正在播放」：音乐在独立窗口、置顶小窗或菜单栏播放时显示曲名与播放／暂停，点击曲名回到播放器。
 * 和停靠卡片共享一次订阅，停靠时由 WorkspacePlayer 通过 portal 渲染卡片。
 */
function NowPlayingStatus({ playback }: { playback: MusicPlayback }) {
  if (!musicWindow) return null;
  const { file } = playback, title = file.media?.title || baseName(file.key).replace(/\.[^.]+$/, "");
  const label = file.media?.artist ? `${title} · ${file.media.artist}` : title;
  return <span className="dk-now-playing">
    <button type="button" className="dk-now-playing-play" aria-label={playback.playing ? "暂停" : "播放"} title={playback.playing ? "暂停" : "播放"}
      onClick={() => musicWindow!.control({ action: "toggle" })}><Icon name={playback.playing ? "pause" : "play"} size={12} /></button>
    <button type="button" className="dk-now-playing-title" title={`${label}（显示播放器）`} onClick={musicWindow.show}>
      <Icon name="music" size={12} /><span>{label}</span></button>
  </span>;
}

/** 置顶小窗（?window=mini）：整个窗口就是小播放器，拖动标题区移动窗口；音乐窗口关闭后主进程会一起关掉它。 */
export function MiniPlayerApp() {
  const state = useMusicState();
  useLayoutEffect(() => {
    document.documentElement.classList.add("dk-mini-window");
    return () => document.documentElement.classList.remove("dk-mini-window");
  }, []);
  const playback = state?.playback;
  useDocumentTitle(playback ? playback.file.media?.title || baseName(playback.file.key) : "音乐播放");
  if (!musicWindow || !playback) return <div className="dk-mini-empty" role="status"><span className="spinner" /></div>;
  const { close, show, dock } = musicWindow;
  return <OverlaySurface.Provider value="preview"><div className="modal-backdrop is-minimized desktop-music-mini is-window" data-surface="preview" role="presentation"
    style={{ "--preview-tint": playback.coverTint } as CSSProperties}>
    <MiniCard playback={playback} actions={<>
      <TrayButton />
      {dock && <IconButton icon="miniPlayer" label="放回主窗口" size="sm" onClick={dock} />}
      <IconButton icon="restore" label="恢复播放器" size="sm" onClick={show} />
      <IconButton icon="x" label="关闭播放器" size="sm" onClick={close} />
    </>} />
  </div></OverlaySurface.Provider>;
}

export function usePlayerBridge() {
  useEffect(() => {
    const report = (value: NowPlaying | null) => reportNowPlaying(value && { title: value.title, artist: value.artist, playing: value.playing, canNavigate: value.canNavigate, audio: value.audio });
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
