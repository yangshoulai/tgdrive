/** 播放界面与歌词、字幕附件；缓冲状态始终保留播放器。
 * 视频使用 ArtPlayer（按需加载）；音乐使用原生 <audio> 与自绘界面，包含唱片、同步歌词与播放控制。 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { errorMessage, type MediaTags, type MediaWant, type PreviewAsset, type PreviewAssetList } from "./api";
import { readPreviewText } from "./preview-data";
import { loadMediaEngine } from "./preview-runtime";
import { MODE_ICONS, PLAYBACK_MODES, type PreviewNav } from "./preview-playlist";
import { useMediaSession } from "./media-session";
import { viewProgress } from "./view-progress";
import { clockLabel, mergeResume, readResume, resumeEligible, writeResume } from "./media-resume";
import { CAPTION_STEP } from "./preview-keys";
import { bilingualPreferred, mergeSubtitles, parseCues, type Cue, pickSecond, preferBilingual } from "./subtitle-merge";
import { TranscriptPanel } from "./preview-transcript";
import { Button, Icon, KeyValue, Menu, Modal, formatBytes, iconMarkup, shortcutAria, shortcutLabel, toast, type IconName, type MenuItem, type WindowMaximize } from "./ui";
import type { MediaProgress, MediaState, VideoSizeSource } from "./preview-media-engine";
import { usePreviewCoverTint } from "./cover-tint";
import { reportPlayback } from "./playback-report";


/** 播放与暂停使用圆角实心轮廓，其余控制保留线性图标。 */
const transportIcon = (path: string) => `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="${path}"/></svg>`;
const videoIcons = () => ({
  play: transportIcon("M6.5 5.9a1.4 1.4 0 0 1 2.14-1.19l10 6.1a1.4 1.4 0 0 1 0 2.38l-10 6.1A1.4 1.4 0 0 1 6.5 18.1Z"),
  pause: transportIcon("M6 5.5A1.5 1.5 0 0 1 7.5 4h1A1.5 1.5 0 0 1 10 5.5v13A1.5 1.5 0 0 1 8.5 20h-1A1.5 1.5 0 0 1 6 18.5Zm8 0A1.5 1.5 0 0 1 15.5 4h1A1.5 1.5 0 0 1 18 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-1a1.5 1.5 0 0 1-1.5-1.5Z"),
  volume: iconMarkup("volume"), volumeClose: iconMarkup("volumeMute"),
  setting: iconMarkup("adjustments"), fullscreenOn: iconMarkup("fullscreen"), fullscreenOff: iconMarkup("exitFullscreen"),
  playbackRate: iconMarkup("gauge"), aspectRatio: iconMarkup("aspectRatio"), subtitle: iconMarkup("captions"),
  // 画面中央的播放按钮：只画三角形（ArtPlayer 自带的是镂空圆盘，叠在按钮底色上会露出一圈深色边），圆形底由样式给出。
  state: `<svg aria-hidden="true" width="30" height="30" viewBox="0 0 24 24"><path d="M8 5.6v12.8c0 .8.9 1.3 1.6.9l10-6.4c.6-.4.6-1.3 0-1.7l-10-6.4C8.9 4.3 8 4.8 8 5.6Z" fill="currentColor"/></svg>`,
  // 加载中：细圆环（替换 ArtPlayer 的辐条图标），转动由样式完成。
  loading: `<svg class="preview-loading-ring" aria-hidden="true" width="44" height="44" viewBox="0 0 44 44" fill="none"><circle cx="22" cy="22" r="19" stroke="currentColor" stroke-opacity=".22" stroke-width="2.5"/><path d="M22 3a19 19 0 0 1 19 19" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/></svg>`,
});
export type { MediaProgress, MediaState, VideoSizeSource } from "./preview-media-engine";
export type DesktopAudioActions = { start?: ReactNode; end?: ReactNode };

type Engine = Awaited<ReturnType<typeof loadMediaEngine>>;
type VideoPlayer = ReturnType<Engine["createVideoPlayer"]>;
type Lyric = { time: number; text: string };
export type AssetLoader = (signal: AbortSignal) => Promise<PreviewAsset[] | PreviewAssetList>;
export type AudioVolume = { level: number; muted: boolean };
type VolumeProps = { volume: AudioVolume; onMute: () => void; onVolume: (level: number) => void };
export type PlaybackControls = { play: () => Promise<void>; pause: () => void; isPlaying: () => boolean; seek: (time: number) => void; seekBy: (seconds: number) => void; adjustVolume: (delta: number) => void;
  leaveFullscreen?: (scope: "player") => Promise<boolean>;
  /** 快捷键用：静音、调速、逐帧（只有视频）、开关字幕或歌词（播放器有附件时）。 */
  setVolume?: (level: number) => void; toggleMute?: () => void; adjustRate?: (delta: number) => number; step?: (direction: 1 | -1) => void; toggleCaptions?: () => void;
  /** 歌词或字幕整体提前（负）／延后（正）若干秒，返回新的偏移。 */
  shiftCaptions?: (seconds: number) => number;
  /** 当前时长（秒），按百分比跳转用；未知时为 0。 */
  duration?: () => number };
export type PlaybackProps = { onEnded?: () => void; onPlaying?: (playing: boolean) => void; onProgress?: (progress: MediaProgress) => void; onState?: (state: MediaState) => void; onControls?: (controls: PlaybackControls | null) => void; onVideoSize?: (width: number, height: number, source: VideoSizeSource) => void; onVideoFrame?: (video: HTMLVideoElement) => void; onSaveThumbnail?: (video: HTMLVideoElement, rotation: number) => Promise<void>; onLyricLine?: (line: string | null) => void;
  /** 省略时提供网页全屏，独立视频窗口由宿主负责最大化。 */
  videoWindowMaximize?: WindowMaximize | null;
  /** 视频画面旋转（顺时针角度），由上层按文件记住；播放器设置菜单与快捷键 R 经 onRotate 修改。 */
  rotation?: number; onRotate?: (degrees: number) => void;
  /** 缓冲速度（字节／秒，估算值）；不在加载或缓冲、或无法估算时为 null。最小化小窗据此显示。 */
  onBufferSpeed?: (speed: number | null) => void;
  onAudioVolume?: (volume: AudioVolume) => void;
  /** 在线查找歌词、字幕或封面（只给本人可写的文件）；没有歌词、字幕或封面时播放器里出现对应入口。 */
  onFindAssets?: (want: MediaWant) => void;
  /** 把外文字幕翻译成中文（只给本人普通空间的影片，且文件助手可用）；asset 为正在显示的已保存字幕。 */
  onTranslate?: (asset?: string) => void; /** 翻译进行中或停下时菜单里显示的状态。 */ translateState?: string;
  /** 歌词／字幕附件有变化（如刚保存了在线找到的歌词）时递增，播放器重新读取并优先选中 preferAsset。 */
  assetRevision?: number; preferAsset?: string;
  /** 音乐播完后的下一首地址：播到后段时预先缓冲（双缓冲），切歌时直接起播。 */
  upcoming?: string | null;
  /** 系统媒体控制（锁屏、耳机线控、键盘媒体键）显示的信息。 */
  session?: { title: string; artwork?: string } };
type Player = PlaybackControls & { setSource: (url: string, name: string, cover?: string) => void; destroy: () => void };

function playbackTime(time: number): string {
  const seconds = Math.floor(time), hours = Math.floor(seconds / 3600);
  return [...(hours ? [String(hours)] : []), String(Math.floor(seconds / 60) % 60).padStart(2, "0"), String(seconds % 60).padStart(2, "0")].join(":");
}
/** 当前位置所在缓冲段的末尾，以及它后面下一段的起点（用于识别两段合并）。 */
function bufferedAhead(media: HTMLMediaElement): { end: number; next: number } {
  const time = media.currentTime, ranges = media.buffered;
  for (let index = 0; index < ranges.length; index++) {
    if (ranges.start(index) <= time + 0.25 && time <= ranges.end(index))
      return { end: ranges.end(index), next: index + 1 < ranges.length ? ranges.start(index + 1) : Infinity };
  }
  for (let index = 0; index < ranges.length; index++) if (ranges.start(index) > time) return { end: time, next: ranges.start(index) };
  return { end: time, next: Infinity };
}
/** 缓冲速度：浏览器不提供媒体请求的实时字节数，用当前缓冲段末尾的增长 × 文件平均码率（大小 ÷ 时长）估算，取最近 3 秒。
 *  跳转或与后面已缓冲的段合并时重新计时，避免跳变；读到时长前无法估算。
 *  不在服务端统计发送字节：系统缓冲区与反向代理会先吞下几 MB，服务端看到的是到代理的速度，不是浏览器实际收到的速度。 */
export function useBufferSpeed(media: () => HTMLMediaElement | null, active: boolean, size?: number, resetKey?: string): number | null {
  const [speed, setSpeed] = useState<number | null>(null);
  useEffect(() => {
    setSpeed(null);
    if (!active || !size) return;
    let samples: { time: number; end: number; next: number }[] = [];
    const tick = () => {
      const element = media();
      if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return;
      const now = performance.now(), { end, next } = bufferedAhead(element), last = samples.at(-1);
      if (last && (end < last.end || end >= last.next)) samples = [];
      samples.push({ time: now, end, next });
      samples = samples.filter(sample => now - sample.time <= 3000);
      const first = samples[0];
      if (now - first.time < 900) return;
      setSpeed(Math.max(0, (end - first.end) / ((now - first.time) / 1000) * size / element.duration));
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [active, size, media, resetKey]);
  return active ? speed : null;
}
export const formatSpeed = (speed: number) => `${formatBytes(speed)}/s`;
function playbackStatus(state: MediaState, playing: boolean, speed?: number | null) {
  if (state === "failed") return "播放失败";
  if (state === "loading" || state === "buffering") return `${state === "loading" ? "正在加载" : "正在缓冲"}${speed != null ? ` · ${formatSpeed(speed)}` : ""}`;
  return playing ? "正在播放" : "已暂停";
}

function PlayButton({ playing, disabled, compact = false, onToggle }: { playing: boolean; disabled: boolean; compact?: boolean; onToggle: () => void }) {
  const label = playing ? "暂停" : "播放";
  return <button type="button" className={`audio-play${compact ? " preview-mini-play" : ""}`} aria-label={label} aria-keyshortcuts="Space K" title={`${label}（空格 / K）`} disabled={disabled} onClick={onToggle}>
    <Icon name={playing ? "pause" : "play"} size={compact ? 18 : 22} />
  </button>;
}

/** 完整播放器和小窗操作同一个音频实例。小窗向左展开滑条，避免超出置顶窗口。 */
function VolumeControl({ volume, onMute, onVolume, layout }: VolumeProps & { layout: "inline" | "vertical" | "mini" }) {
  const level = volume.muted ? 0 : volume.level;
  const slider = <input type="range" min={0} max={1} step={0.01} aria-label="音量" aria-valuetext={`${Math.round(level * 100)}%`}
    aria-orientation={layout === "vertical" ? "vertical" : undefined} value={level}
    style={{ "--volume": `${level * 100}%` } as CSSProperties}
    onChange={event => onVolume(Number(event.target.value))}
    onKeyDown={event => { if (event.key.startsWith("Arrow")) event.stopPropagation(); }} />;
  return <div className={`audio-volume${layout === "mini" ? " preview-mini-volume" : ""}`}>
    <MediaButton icon={level === 0 ? "volumeMute" : level < .5 ? "volumeLow" : "volume"} label={level === 0 ? "取消静音" : "静音"} onClick={onMute} />
    {layout === "vertical" ? <div className="audio-volume-popup">{slider}</div> : slider}
  </div>;
}

/** 最小化后的迷你播放器：一行歌词／状态、切歌与播放、模式和时间，底边是可拖动的细进度条。 */
export function MinimizedPlayback({ progress, state, playing, lyric, speed, onSeek, onToggle, nav, onRetry, sound }: {
  sound?: VolumeProps;
  progress: MediaProgress; state: MediaState; playing: boolean; lyric?: string | null; speed?: number | null; onSeek: (time: number) => void; onToggle: () => void; nav?: PreviewNav; onRetry?: () => void;
}) {
  const time = playbackTime(progress.currentTime), duration = progress.duration ? playbackTime(progress.duration) : "--:--";
  const percent = progress.duration ? progress.currentTime / progress.duration * 100 : 0;
  const failed = state === "failed", waiting = state === "loading" || state === "buffering";
  const status = playbackStatus(state, playing, speed);
  return <div className={`preview-mini-player${playing && state === "ready" ? " is-playing" : ""}${waiting ? " is-waiting" : ""}${failed ? " is-failed" : ""}`}>
    <div className={`preview-mini-line${waiting ? " is-waiting" : ""}${failed ? " is-failed" : ""}`}>
      {waiting ? <span className="audio-status-spinner" aria-hidden="true" /> : <span className="preview-equalizer" aria-hidden="true"><i /><i /><i /><i /></span>}
      {lyric && !waiting && !failed ? <span key={lyric} className="preview-mini-lyric" title={lyric} aria-label={`当前歌词：${lyric}`}>{lyric}</span> : <span className="preview-mini-status" role="status">{status}</span>}
      {failed && onRetry && <Button size="sm" className="preview-mini-retry" aria-label="重试" title="重试" icon="refresh" onClick={onRetry}>重试</Button>}
      {sound && <VolumeControl {...sound} layout="mini" />}
    </div>
    <div className="preview-mini-controls">
      {nav?.onMode && nav.mode ? <CyclePlaybackMode nav={nav} /> : <span />}
      <div className="preview-mini-transport">
        <MediaButton icon="previous" label="上一个" shortcut="ArrowLeft" disabled={!nav || nav.count < 2} onClick={nav?.onPrevious} />
        <PlayButton compact playing={playing} disabled={failed} onToggle={onToggle} />
        <MediaButton icon="next" label="下一个" shortcut="ArrowRight" disabled={!nav || nav.count < 2} onClick={nav?.onNext} />
      </div>
      <span className="preview-mini-time">{time}<span> / {duration}</span></span>
    </div>
    <input className="preview-mini-progress" type="range" aria-label="播放进度" aria-valuetext={`已播放 ${time}，共 ${duration}`} min={0} max={progress.duration || 1} step={0.1}
      value={progress.duration ? progress.currentTime : 0} disabled={!progress.duration || failed} onChange={event => onSeek(Number(event.target.value))}
      data-media-progress="" style={{ "--playback-progress": `${percent}%` } as CSSProperties} />
  </div>;
}

export function parseLyrics(source: string): Lyric[] {
  const offset = Number(/\[offset\s*:\s*([+-]?\d+)\]/i.exec(source)?.[1] ?? 0) / 1000;
  const lines = new Map<number, string>();
  for (const line of source.split(/\r?\n/)) {
    const stamps = [...line.matchAll(/\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const text = line.replace(/\[\d+:\d{2}(?:[.:]\d{1,3})?\]/g, "").trim();
    for (const stamp of stamps) {
      if (Number(stamp[2]) >= 60) continue;
      const time = Math.max(0, Number(stamp[1]) * 60 + Number(stamp[2]) + Number(`0.${stamp[3] ?? "0"}`) + offset);
      if (!lines.has(time)) lines.set(time, text);
      else if (text) lines.set(time, [lines.get(time), text].filter(Boolean).join("\n"));
    }
  }
  return [...lines].map(([time, text]) => ({ time, text })).sort((a, b) => a.time - b.time);
}
function lyricAt(lines: Lyric[], time: number) {
  let low = 0, high = lines.length;
  while (low < high) { const middle = (low + high) >>> 1; if (lines[middle].time <= time) low = middle + 1; else high = middle; }
  return low - 1;
}
const ASSET_LANGUAGES: Record<string, string> = { zh: "中文", chi: "中文", zho: "中文", "zh-cn": "简体中文", "zh-hans": "简体中文", "zh-tw": "繁体中文", "zh-hant": "繁体中文", en: "英语", eng: "英语", ja: "日语", jpn: "日语", ko: "韩语", kor: "韩语", fr: "法语", fra: "法语", de: "德语", deu: "德语", es: "西班牙语", spa: "西班牙语", it: "意大利语", pt: "葡萄牙语", ru: "俄语" };
const assetLanguage = (asset: PreviewAsset) => asset.language ? ASSET_LANGUAGES[asset.language.toLowerCase()] || asset.language : "";
function assetLabel(asset: PreviewAsset): string {
  // 内置歌词与字幕轨的名称已是给人看的说明（如「内置 · 简体中文」）。
  if (asset.source === "embedded") return asset.name;
  if (asset.source === "metadata") return asset.name + (asset.language && !asset.name.includes(asset.language) ? ` · ${asset.language}` : "");
  // 没有语言标记的附件按格式命名（如“SRT 字幕”“LRC 歌词”），比“默认”更清楚。
  const format = asset.name.split(".").at(-1)?.toUpperCase() ?? "";
  return assetLanguage(asset) || `${format} ${asset.kind === "lyrics" ? "歌词" : "字幕"}`.trim();
}

const chinese = (asset: PreviewAsset) => /^(zh|chi|zho)\b/i.test(asset.language ?? "");
/** 默认选中的歌词或字幕：已保存的元数据优先（默认项 → 中文字幕／同步歌词 → 第一项），没有保存时回退到文件内置的。
 *  内置歌词只读文件头，直接使用；内置字幕只自动选能立即读取的（MKV 要读完整个文件，只在用户从菜单里选择时提取）。 */
function pickAsset(kind: "audio" | "video", items: PreviewAsset[]): PreviewAsset | undefined {
  const saved = items.filter(item => item.source !== "embedded"), embedded = items.filter(item => item.source === "embedded");
  const best = (list: PreviewAsset[]) => list.find(item => item.default) ?? (kind === "video" ? list.find(chinese) : list.find(item => item.synced)) ?? list[0];
  return best(saved) ?? (kind === "audio" ? best(embedded) : best(embedded.filter(item => item.instant)));
}

/* ---------- 音乐：原生 <audio> ---------- */

const VOLUME_KEY = "tessera-volume";
type AudioEvents = { notify: (state: MediaState, error?: MediaError | null) => void; onPlaying: (playing: boolean) => void; onProgress: (progress: MediaProgress, buffered: number) => void; onEnded: () => void; onVolume: (volume: number, muted: boolean) => void };
type AudioPlayer = Player & { readonly element: HTMLAudioElement; setVolume: (volume: number) => void; toggleMute: () => void;
  /** 预先加载下一首（备用元素）；传 null 放弃。切到同一地址时直接换用备用元素，起播不用再等网络。 */
  prepare: (url: string | null) => void };

const absolute = (url: string) => new URL(url, window.location.href).href;

function createAudioPlayer(url: string, events: AudioEvents): AudioPlayer {
  const fresh = () => { const element = new Audio(); element.preload = "metadata"; return element; };
  let audio = fresh();
  try { const saved = Number(localStorage.getItem(VOLUME_KEY)); if (saved >= 0 && saved <= 1 && localStorage.getItem(VOLUME_KEY) !== null) audio.volume = saved; } catch { /* 无法读取偏好时使用默认音量 */ }
  let ready = false, destroyed = false;
  // 备用元素预先缓冲下一首；blessed 是最近一次成功播放的元素：部分浏览器（iOS）只允许用户操作过的元素在后台播放，
  // 换用的元素被拒绝时退回它，连播不会因此停下。
  let standby: HTMLAudioElement | null = null, blessed: HTMLAudioElement | null = null;
  const progress = (): MediaProgress => {
    const duration = Number.isFinite(audio.duration) ? Math.max(0, audio.duration) : 0;
    const currentTime = Number.isFinite(audio.currentTime) ? Math.max(0, audio.currentTime) : 0;
    return { currentTime: duration ? Math.min(currentTime, duration) : currentTime, duration };
  };
  const buffered = () => { const ranges = audio.buffered; return ranges.length ? ranges.end(ranges.length - 1) : 0; };
  const update = () => { if (!destroyed) events.onProgress(progress(), buffered()); };
  const markReady = () => { ready = true; events.notify("ready"); };
  const listeners: [string, () => void][] = [
    ["loadedmetadata", () => { markReady(); update(); }], ["canplay", markReady], ["playing", markReady],
    ["waiting", () => events.notify(ready ? "buffering" : "loading")],
    ["play", () => events.onPlaying(true)],
    ["pause", () => { events.onPlaying(false); if (ready) events.notify("ready"); }],
    ["timeupdate", update], ["durationchange", update], ["progress", update],
    ["seeked", () => { update(); if (audio.readyState >= 2) markReady(); }],
    ["ended", () => { markReady(); events.onPlaying(false); events.onEnded(); }],
    ["error", () => { if (audio.getAttribute("src")) events.notify("failed", audio.error); }],
    ["volumechange", () => {
      events.onVolume(audio.volume, audio.muted);
      try { localStorage.setItem(VOLUME_KEY, String(audio.volume)); } catch { /* 偏好保存失败不影响播放 */ }
    }],
  ];
  const attach = (element: HTMLAudioElement) => { for (const [name, handler] of listeners) element.addEventListener(name, handler); };
  const detach = (element: HTMLAudioElement) => { for (const [name, handler] of listeners) element.removeEventListener(name, handler); };
  const release = (element: HTMLAudioElement | null) => { if (!element) return; element.pause(); element.removeAttribute("src"); element.load(); };
  /** 换成另一个元素继续播放：保留音量与静音，监听器跟着移过去。 */
  const adopt = (element: HTMLAudioElement) => {
    element.volume = audio.volume; element.muted = audio.muted; element.playbackRate = element.defaultPlaybackRate = audio.playbackRate;
    detach(audio); audio = element; attach(audio);
    ready = audio.readyState >= 1;
    events.notify(ready ? "ready" : "loading");
    events.onPlaying(false); update();
  };
  attach(audio);
  audio.src = url;
  events.onVolume(audio.volume, audio.muted);
  const play = async () => {
    try {
      await audio.play();
      if (blessed !== audio) { if (blessed && blessed !== standby) release(blessed); blessed = audio; }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotAllowedError") || !blessed || blessed === audio) throw error;
      // 换用的元素没有得到播放许可：退回用户操作过的元素，按地址重新加载。
      const source = audio.currentSrc || audio.src, rejected = audio;
      blessed.src = source; adopt(blessed); release(rejected);
      blessed.playbackRate = blessed.defaultPlaybackRate = rejected.playbackRate;
      await audio.play();
    }
  };
  return {
    get element() { return audio; },
    play,
    pause: () => audio.pause(),
    isPlaying: () => !audio.paused,
    seek: time => { audio.currentTime = time; update(); },
    seekBy: seconds => { const { currentTime, duration } = progress(); if (duration) audio.currentTime = Math.max(0, Math.min(duration, currentTime + seconds)); update(); },
    adjustVolume: delta => { audio.muted = false; audio.volume = Math.max(0, Math.min(1, audio.volume + delta)); },
    setVolume: volume => { audio.volume = Math.max(0, Math.min(1, volume)); audio.muted = volume === 0; },
    toggleMute: () => { if (audio.muted || audio.volume === 0) { audio.muted = false; if (audio.volume === 0) audio.volume = .6; } else audio.muted = true; },
    adjustRate: delta => {
      const rate = Math.round(Math.max(0.25, Math.min(3, audio.playbackRate + delta)) * 100) / 100;
      audio.playbackRate = audio.defaultPlaybackRate = rate;
      return rate;
    },
    duration: () => progress().duration,
    prepare: next => {
      if (destroyed) return;
      if (!next) { if (standby !== blessed) release(standby); standby = null; return; }
      if (standby && standby.src === absolute(next)) return;
      if (standby !== blessed) release(standby);
      standby = fresh(); standby.preload = "auto"; standby.src = next;
    },
    setSource: nextUrl => {
      audio.pause();
      if (standby && standby.src === absolute(nextUrl) && !standby.error) {
        // 下一首已经在备用元素里缓冲：直接换用，旧元素若是用户操作过的就留作退路。
        const previous = audio, next = standby;
        standby = null; adopt(next);
        if (previous !== blessed) release(previous);
        return;
      }
      // 备用元素可能在后台预加载时已经失败。丢弃失败元素后重新建立当前源，
      // 让错误事件回到当前播放实例，而不是停在 loading 状态。
      if (standby && standby.src === absolute(nextUrl) && standby.error) {
        release(standby); standby = null;
      }
      ready = false; events.notify("loading");
      audio.src = nextUrl; audio.load();
      events.onPlaying(false); events.onProgress({ currentTime: 0, duration: 0 }, 0);
    },
    destroy: () => {
      destroyed = true; detach(audio);
      for (const element of new Set([audio, standby, blessed])) release(element);
      standby = blessed = null;
    },
  };
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export const PreviewTintContext = createContext<string | undefined>(undefined);

/** 唱片（网易云音乐式）：大唱片居中，封面占唱片约三分之二、外圈一圈黑色刻纹，唱针支点在唱片上方，播放时匀速转动，开始播放渐渐转起、暂停后慢慢停下；
 * 没有封面时标签是主题色。唱臂在点了播放后落到唱片上，暂停时抬起移开。唱片表面的高光不随唱片转动，转动才看得出来。减少动态效果时不转。 */
function Turntable({ cover, spinning, desktop, onCoverError }: { cover?: string; spinning: boolean; desktop: boolean; onCoverError: () => void }) {
  const disc = useRef<HTMLDivElement>(null);
  const motion = useRef({ angle: 0, speed: 0 });
  useEffect(() => {
    const node = disc.current;
    if (!node) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    // 桌面上略慢地转动，让封面可识别。暂停时唱臂抬起，唱片平顺减速。
    const target = spinning ? desktop ? 15 : 18 : 0, state = motion.current;
    const easing = spinning ? desktop ? 4.5 : 3 : desktop ? 4 : 2;
    let frame = 0, last = performance.now();
    const step = (now: number) => {
      const elapsed = Math.min(.1, (now - last) / 1000); last = now;
      state.speed += (target - state.speed) * (desktop ? 1 - Math.exp(-easing * elapsed) : Math.min(1, easing * elapsed));
      if (!spinning && state.speed < .1) state.speed = 0;
      state.angle = (state.angle + state.speed * elapsed) % 360;
      node.style.transform = `rotate(${state.angle}deg)`;
      if (spinning || state.speed > 0) frame = requestAnimationFrame(step);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      if (preference.matches) {
        if (desktop) { state.angle = 0; state.speed = 0; node.style.removeProperty("transform"); }
      } else if (spinning || state.speed > 0) {
        last = performance.now();
        frame = requestAnimationFrame(step);
      }
    };
    sync();
    if (desktop) preference.addEventListener("change", sync);
    return () => {
      cancelAnimationFrame(frame);
      if (desktop) preference.removeEventListener("change", sync);
    };
  }, [spinning, desktop]);
  const metal = `tonearm-${useId().replace(/:/g, "")}`;
  // 唱盘（金属转盘）→ 唱片（随播放转动：刻纹、标签）→ 固定不动的光照层（左上受光、右下阴影、刻纹高光）与金属轴心 → 唱臂。
  return <div className={`audio-turntable${desktop && spinning ? " is-spinning" : ""}`} aria-hidden="true">
    <div className="audio-platter" />
    <div className="audio-record">
      <div ref={disc} className="audio-record-disc">
        <div className={`audio-record-label${cover ? "" : " is-blank"}`}>{cover ? <img key={cover} src={cover} alt="" onError={onCoverError} /> : <Icon name="audio" size={18} className="audio-record-mark" />}</div>
      </div>
      <div className="audio-record-sheen" />
      <div className="audio-record-light" />
      <div className="audio-record-spindle" />
    </div>
    <svg className="audio-tonearm" viewBox="0 0 100 100">
      <defs>
        <linearGradient id={metal} x1="0" y1="0" x2="1" y2="1">
          {/* 用不透明的金属色表现明暗，避免唱片刻纹和杆端透过唱头。 */}
          <stop offset="0" stopColor="var(--on-dark)" />
          <stop offset=".55" stopColor="color-mix(in srgb, var(--on-dark) 72%, var(--dark-surface-raised))" />
          <stop offset="1" stopColor="color-mix(in srgb, var(--on-dark) 40%, var(--dark-surface-raised))" />
        </linearGradient>
      </defs>
      <rect className="audio-tonearm-weight" x="53.2" y="-5.5" width="5.2" height="6.4" rx="1.4" transform="rotate(-30 55.8 -2.3)" />
      <path className="audio-tonearm-arm" d="M57 4 L67 21 L69.5 28" style={{ stroke: `url(#${metal})` }} />
      <rect className="audio-tonearm-head" x="66.5" y="26" width="6" height="9" rx="1.2" transform="rotate(-20 69.5 30.5)" style={{ fill: `url(#${metal})` }} />
      <circle className="audio-tonearm-ring" cx="57" cy="4" r="6.2" />
      <circle className="audio-tonearm-base" cx="57" cy="4" r="4.6" style={{ fill: `url(#${metal})` }} />
      <circle className="audio-tonearm-pivot" cx="57" cy="4" r="1.8" />
    </svg>
  </div>;
}

/** 当前预览的文件已完整缓存在本机（由文件预览窗口提供）。浏览器只缓冲播放位置前面一段，
 *  完整缓存时「已加载」应显示为满，而不是只到浏览器的缓冲位置。 */
export const PreviewCachedContext = createContext(false);

/** 预览窗口右上角「更多」菜单的扩展入口：播放器把自己的菜单项交给宿主显示；没有宿主菜单时为 null。 */
export const PreviewMenuContext = createContext<((items: MenuItem[]) => void) | null>(null);

/** 进度条：已播放、已缓冲两层，悬停显示目标时间；拖动时不被播放进度覆盖。 */
function Timeline({ progress, buffered, disabled, onSeek }: { progress: MediaProgress; buffered: number; disabled: boolean; onSeek: (time: number) => void }) {
  const [scrub, setScrub] = useState<number | null>(null), [hover, setHover] = useState<{ x: number; time: number } | null>(null);
  const cached = useContext(PreviewCachedContext);
  const duration = progress.duration;
  const time = scrub ?? progress.currentTime;
  const fraction = duration ? Math.max(0, Math.min(1, time / duration)) : 0;
  const loaded = cached && duration ? 100 : duration ? Math.min(100, buffered / duration * 100) : 0;
  return <div className="audio-timeline">
    <span className="audio-time">{playbackTime(time)}</span>
    <div className="audio-track" onPointerMove={event => {
      if (!duration) return;
      const rect = event.currentTarget.getBoundingClientRect(), x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
      setHover({ x, time: x / rect.width * duration });
    }} onPointerLeave={() => setHover(null)} style={{ "--played-fraction": fraction, "--loaded": `${loaded}%` } as CSSProperties}>
      <input type="range" aria-label="播放进度" aria-valuetext={`${playbackTime(time)} / ${duration ? playbackTime(duration) : "--:--"}`}
        min={0} max={duration || 1} step={0.1} value={duration ? time : 0} disabled={disabled || !duration}
        onChange={event => setScrub(Number(event.target.value))}
        onPointerUp={event => { if (scrub !== null) onSeek(Number((event.target as HTMLInputElement).value)); setScrub(null); }}
        onKeyUp={event => { if (scrub !== null) { onSeek(scrub); setScrub(null); } else if (event.key === "Home" || event.key === "End") onSeek(Number(event.currentTarget.value)); }}
        data-media-progress="" />
      {hover && <span className="audio-track-tip" style={{ left: hover.x }} aria-hidden="true">{playbackTime(hover.time)}</span>}
    </div>
    <span className="audio-time">{duration ? playbackTime(duration) : "--:--"}</span>
  </div>;
}

/** text：宽播放器上显示在图标旁的短文字（窄屏由样式隐藏，只留图标与提示）。 */
function MediaButton({ icon, label, text, shortcut, onClick, disabled, active, className = "" }: { icon: IconName; label: string; text?: string; shortcut?: string; onClick?: () => void; disabled?: boolean; active?: boolean; className?: string }) {
  return <button type="button" className={`audio-button${text ? " has-text" : ""}${active ? " is-active" : ""} ${className}`} aria-label={label} title={shortcut ? `${label}（${shortcutLabel(shortcut)}）` : label} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} aria-pressed={active} disabled={disabled} onClick={onClick}><Icon name={icon} size={20} />{text && <span className="audio-button-text" aria-hidden="true">{text}</span>}</button>;
}

function CyclePlaybackMode({ nav }: { nav: PreviewNav }) {
  const index = Math.max(0, PLAYBACK_MODES.findIndex(item => item.value === nav.mode));
  const current = PLAYBACK_MODES[index], next = PLAYBACK_MODES[(index + 1) % PLAYBACK_MODES.length];
  return <MediaButton className="audio-mode-button" icon={MODE_ICONS[current.value]}
    label={`当前为${current.label}，点击切换到${next.label}`} onClick={() => nav.onMode?.(next.value)} />;
}

function PlaybackModeMenu({ nav }: { nav: PreviewNav }) {
  const mode = nav.mode ?? "sequence";
  const current = PLAYBACK_MODES.find(item => item.value === mode);
  return <Menu label={`播放模式：${current?.label ?? "顺序播放"}`} align="start" above
    className="audio-button audio-mode-button has-text"
    items={PLAYBACK_MODES.map(item => ({
      label: item.label, icon: MODE_ICONS[item.value], checked: item.value === mode,
      onSelect: () => nav.onMode?.(item.value),
    }))}>
    <Icon name={MODE_ICONS[mode]} size={20} />
    <span className="audio-button-text" aria-hidden="true">{current?.label}<Icon name="chevronDown" size={12} /></span>
  </Menu>;
}

// 当前句停在歌词区的 --lyric-anchor 处（0.5 为正中；宽播放器偏上，下方多露几句即将唱到的歌词）。
function centerLyric(node: HTMLDivElement, behavior: ScrollBehavior) {
  const row = node.querySelector<HTMLElement>("[aria-current='true']");
  const anchor = Number.parseFloat(getComputedStyle(node).getPropertyValue("--lyric-anchor")) || .5;
  node.scrollTo({ top: row ? row.offsetTop - node.clientHeight * anchor + row.clientHeight / 2 : 0, behavior });
}

/* ---------- 统一入口 ---------- */

export function MediaPreview({ initialSecond, videoWindowMaximize, knownTags, kind, url, name, size, videoSize, cover, onRetry, loadAssets, assetUrl, nav, onEnded, onPlaying, onProgress, onState, onControls, onVideoSize, onVideoFrame, onSaveThumbnail, onLyricLine, onAudioVolume, rotation: givenRotation = 0, onRotate, onBufferSpeed, onFindAssets, onTranslate, translateState, assetRevision = 0, preferAsset, upcoming = null, session, resumeKey = null, rememberResume = true, openLocally, desktopAudio = false, desktopLyrics, desktopAudioActions }: {
  initialSecond?: number; knownTags?: { title?: string; artist?: string; album?: string }; kind: "video" | "audio"; url: string; name: string; size?: number; videoSize?: { width: number; height: number }; cover?: string; onRetry: () => void;
  loadAssets?: AssetLoader; assetUrl?: (path: string) => string; nav?: PreviewNav;
  /** 宿主可在失败态提供系统打开方式，并接管桌面歌词侧栏的开关。 */
  openLocally?: () => void; desktopAudio?: boolean;
  desktopLyrics?: { open: boolean; onToggle: () => void };
  desktopAudioActions?: DesktopAudioActions;
  /** 续播：按内容版本记住播放位置（null 时不记）；rememberResume 为假时只记在本页内存里（私密文件）。 */
  resumeKey?: string | null; rememberResume?: boolean;
} & PlaybackProps) {
  const host = useRef<HTMLDivElement>(null), player = useRef<Player | null>(null);
  // 上层不记旋转（如分享页）时由播放器自己保存，只在本次预览中生效。
  const [localRotation, setLocalRotation] = useState(0);
  const rotation = onRotate ? givenRotation : localRotation;
  const loader = useRef(loadAssets), resolveAsset = useRef(assetUrl);
  loader.current = loadAssets; resolveAsset.current = assetUrl;
  const callbacks = useRef({ onEnded, onPlaying, onProgress, onState, onControls, onVideoSize, onVideoFrame, onSaveThumbnail, onLyricLine, onAudioVolume, onRotate }), source = useRef({ url, name, cover, videoSize, rotation }), loadedUrl = useRef("");
  callbacks.current = { onEnded, onPlaying, onProgress, onState, onControls, onVideoSize, onVideoFrame, onSaveThumbnail, onLyricLine, onAudioVolume, onRotate }; source.current = { url, name, cover, videoSize, rotation };
  const navRef = useRef(nav);
  navRef.current = nav;
  // 续播：取得时长后跳到上次位置一次；之后每 5 秒记一次（暂停与关闭时立即记），接近结尾时清除。
  // 恢复之前先问一次服务器，另一台设备看得更晚时从那里接着放；问不到时按本机记录。
  const resume = useRef({ key: resumeKey, remember: rememberResume, restored: "", asked: "", known: "", savedAt: 0, last: { currentTime: 0, duration: 0 } });
  resume.current.key = resumeKey; resume.current.remember = rememberResume;
  const jump = useRef(initialSecond);
  const trackResume = useRef((value: MediaProgress) => {
    const state = resume.current;
    if (jump.current !== undefined && value.duration > 0 && player.current) {
      const at = Math.max(0, jump.current - 2);
      jump.current = undefined;
      state.restored = state.key ?? "";
      if (at < value.duration) player.current.seek(at);
      return;
    }
    if (!state.key || !resumeEligible(kind, value.duration)) return;
    state.last = value;
    if (state.remember && state.known !== state.key) {
      const key = state.key;
      if (state.asked !== key) {
        state.asked = key;
        void viewProgress.lookup(key).then(remote => {
          if (remote) mergeResume(key, remote);
          if (resume.current.key !== key) return;
          resume.current.known = key;
          trackResume.current(resume.current.last);
        });
      }
      return;
    }
    if (state.restored !== state.key) {
      state.restored = state.key;
      const at = readResume(state.key, state.remember, value.duration);
      if (at !== null && value.currentTime < 5) {
        player.current?.seek(at);
        state.last = { ...value, currentTime: at }; // 刚跳过去就关闭时，不能当成回到了开头
        toast.info(`已从 ${clockLabel(at)} 继续播放`, { label: "从头播放", onClick: () => player.current?.seek(0) });
        state.savedAt = Date.now();
        return;
      }
    }
    if (Date.now() - state.savedAt >= 5000) { state.savedAt = Date.now(); keepResume(value); }
  });
  function keepResume(value: { currentTime: number; duration: number }, urgent = false) {
    const { key, remember } = resume.current;
    if (!key) return;
    const at = writeResume(key, remember, value.currentTime, value.duration);
    if (at !== null) viewProgress.record(key, at, value.duration, urgent);
  }
  const flushResume = () => {
    const state = resume.current;
    if (state.key && state.restored === state.key && resumeEligible(kind, state.last.duration)) keepResume(state.last, true);
  };
  useEffect(() => () => flushResume(), [resumeKey]); // 换文件或关闭时记下最后的位置
  const [state, setState] = useState<MediaState>("loading"), [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [playerReady, setPlayerReady] = useState(false), [slow, setSlow] = useState(false);
  const [audioInfoOpen, setAudioInfoOpen] = useState(false);
  // 睡眠定时（只用于音频）：到点暂停；「播完本首」在本首结束时停下，不再自动播放下一首。
  const [sleepTimer, setSleepTimer] = useState<{ until: number } | { endOfTrack: true } | null>(null), [sleepNow, setSleepNow] = useState(() => Date.now());
  const sleepRef = useRef(sleepTimer);
  sleepRef.current = sleepTimer;
  useEffect(() => {
    if (!sleepTimer || !("until" in sleepTimer)) return;
    const tick = window.setInterval(() => setSleepNow(Date.now()), 15000);
    const stop = window.setTimeout(() => { player.current?.pause(); setSleepTimer(null); toast.info("睡眠定时已到，已暂停播放"); }, Math.max(0, sleepTimer.until - Date.now()));
    return () => { window.clearInterval(tick); window.clearTimeout(stop); };
  }, [sleepTimer]);
  useEffect(() => { if (!playing) flushResume(); }, [playing]);
  const [progress, setProgress] = useState<MediaProgress>({ currentTime: 0, duration: 0 }), [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState({ level: 1, muted: false });
  const [assets, setAssets] = useState<PreviewAsset[]>([]), [selected, setSelected] = useState("");
  const [captionOffset, setCaptionOffset] = useState(0);
  const [findingAssets, setFindingAssets] = useState(Boolean(loadAssets)), [discoveryError, setDiscoveryError] = useState("");
  const [assetBusy, setAssetBusy] = useState(false), [assetError, setAssetError] = useState("");
  const [lyricRetry, setLyricRetry] = useState(0);
  const [lyrics, setLyrics] = useState<Lyric[]>([]), [active, setActive] = useState(-1);
  const lyricsVisible = !desktopAudio || Boolean(desktopLyrics?.open);
  const [browsingLyrics, setBrowsingLyrics] = useState(false);
  const [failedCover, setFailedCover] = useState<string>();
  useLayoutEffect(() => { setFailedCover(undefined); }, [cover]);
  const modalTint = useContext(PreviewTintContext);
  const inlineTint = usePreviewCoverTint(modalTint ? undefined : cover, name, desktopAudio ? "var(--audio-canvas)" : undefined);
  const tint = modalTint ?? inlineTint;
  // 没有时间轴的歌词按普通文字显示，不跟随播放滚动。
  const [unsynced, setUnsynced] = useState(false);
  const [tags, setTags] = useState<MediaTags | null>(null);
  const lyricRef = useRef(lyrics), lyricSource = useRef(""), timeRef = useRef(0), lyricHost = useRef<HTMLDivElement>(null);
  lyricRef.current = lyrics;
  const preferRef = useRef(preferAsset);
  preferRef.current = preferAsset;
  const findRef = useRef(onFindAssets);
  findRef.current = onFindAssets;
  // 快捷键 C：开关字幕或歌词，再次打开时回到上次的选择。
  // 第二字幕：null 表示按偏好自动挑选，空字符串表示这部影片不显示。
  const [secondChoice, setSecondChoice] = useState<string | null>(null);
  const captions = useRef(() => {}), lastCaption = useRef("");
  // 字幕全文面板：换片、换字幕或打开播放列表时收起。
  const [cues, setCues] = useState<Cue[]>([]), [transcript, setTranscript] = useState(false);
  // 歌词偏移（秒）：正数表示歌词延后出现。换歌时归零；字幕偏移由视频播放器自己保存。
  const lyricOffset = useRef(0);
  const extend = <T extends Player>(instance: T): T => Object.assign(instance, {
    toggleCaptions: () => captions.current(),
    shiftCaptions: (instance as PlaybackControls).shiftCaptions ?? ((seconds: number) => {
      lyricOffset.current = Math.round(Math.max(-30, Math.min(30, lyricOffset.current + seconds)) * 10) / 10;
      if (lyricRef.current[0]?.time !== -1) setActive(lyricAt(lyricRef.current, timeRef.current - lyricOffset.current));
      return lyricOffset.current;
    }),
    duration: (instance as PlaybackControls).duration ?? (() => {
      const element = (instance as unknown as VideoPlayer).media?.();
      return element && Number.isFinite(element.duration) ? element.duration : 0;
    }),
  });
  useEffect(() => {
    let cancelled = false;
    const notify = (value: MediaState, failure?: MediaError | null) => {
      if (cancelled) return;
      // 按失败原因说明：网络中断时只需重试，不要说成格式问题。网页端没有「用本机应用打开」，改为提示下载。
      if (failure) {
        const fallback = openLocally ? "" : "可以重试，或下载后用本机应用打开。";
        if (failure.code === failure.MEDIA_ERR_NETWORK) setError("连接中断，媒体未能读取完成。请重试。");
        if (failure.code === failure.MEDIA_ERR_DECODE) setError(`这段媒体的编码无法解码。${fallback}`);
        if (failure.code === failure.MEDIA_ERR_SRC_NOT_SUPPORTED) setError(`文件读取失败，或这种格式不受支持。${fallback}`);
      }
      setState(value); callbacks.current.onState?.(value);
      if (value === "failed") { setPlaying(false); callbacks.current.onPlaying?.(false); }
    };
    const playingChanged = (value: boolean) => { if (!cancelled) setPlaying(value); callbacks.current.onPlaying?.(value); };
    notify("loading"); callbacks.current.onProgress?.({ currentTime: 0, duration: 0 });
    if (kind === "audio") {
      const audio = createAudioPlayer(source.current.url, {
        notify, onPlaying: playingChanged, onEnded: () => {
          if (sleepRef.current && "endOfTrack" in sleepRef.current) { setSleepTimer(null); toast.info("本首已播完，睡眠定时已停止播放"); return; }
          callbacks.current.onEnded?.();
        },
        onVolume: (level, muted) => {
          if (cancelled) return;
          const value = { level, muted };
          setVolume(value);
          callbacks.current.onAudioVolume?.(value);
        },
        onProgress: (value, loaded) => {
          if (cancelled) return;
          timeRef.current = value.currentTime;
          setProgress(current => current.currentTime === value.currentTime && current.duration === value.duration ? current : value);
          setBuffered(loaded); if (lyricRef.current[0]?.time !== -1) setActive(lyricAt(lyricRef.current, value.currentTime - lyricOffset.current));
          callbacks.current.onProgress?.(value);
          trackResume.current(value);
        },
      });
      player.current = extend(audio);
      loadedUrl.current = source.current.url;
      setPlayerReady(true);
      callbacks.current.onControls?.(audio);
    } else {
      void loadMediaEngine().then(engine => {
        if (cancelled || !host.current) return;
        const events = { onEnded: () => callbacks.current.onEnded?.(), onPlaying: playingChanged,
          onProgress: (value: MediaProgress) => { if (!cancelled) { callbacks.current.onProgress?.(value); trackResume.current(value); } },
          onVideoSize: (width: number, height: number, from: VideoSizeSource) => callbacks.current.onVideoSize?.(width, height, from),
          onVideoFrame: (video: HTMLVideoElement) => callbacks.current.onVideoFrame?.(video),
          onRotate: (degrees: number) => (callbacks.current.onRotate ?? setLocalRotation)(degrees),
          onStall: (report: { action: string; detail: string }) => reportPlayback(source.current.name, report),
          onCaptionOffset: setCaptionOffset };
        const initial = source.current;
        const video = engine.createVideoPlayer(host.current, initial.url, notify, initial.cover, events, () => navRef.current, initial.videoSize, initial.rotation, videoIcons(), videoWindowMaximize);
        setCaptionOffset(0);
        player.current = extend(video);
        loadedUrl.current = initial.url;
        setPlayerReady(true);
        callbacks.current.onControls?.(video);
      }).catch(reason => { if (!cancelled) { setError(errorMessage(reason, "播放器没有加载出来，请刷新页面后重试")); notify("failed"); } });
    }
    return () => { cancelled = true; callbacks.current.onControls?.(null); callbacks.current.onLyricLine?.(null); player.current?.destroy(); player.current = null; setPlayerReady(false); };
    // 切换同类文件只替换媒体源，最小化、恢复与播放模式变化都保留实例。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);
  useLayoutEffect(() => {
    if (!player.current || loadedUrl.current === url) return;
    setError(""); setSlow(false); timeRef.current = 0; lyricOffset.current = 0; setProgress({ currentTime: 0, duration: 0 }); setBuffered(0);
    lyricSource.current = ""; callbacks.current.onLyricLine?.(null); setActive(-1);
    loadedUrl.current = url;
    (player.current as VideoPlayer).setSource(url, name, cover, kind === "video" ? videoSize : undefined);
    callbacks.current.onControls?.(player.current);
    // 封面元信息变化不重置已在播放的媒体。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, playerReady]);
  const sleepText = !sleepTimer ? "" : "endOfTrack" in sleepTimer ? "本首后" : `${Math.max(1, Math.ceil((sleepTimer.until - sleepNow) / 60000))} 分`;
  // 播放过半或只剩 30 秒时预先缓冲下一首；下一首变化或不再连播时放弃。
  const nearEnd = kind === "audio" && progress.duration > 0 && (progress.currentTime >= progress.duration / 2 || progress.duration - progress.currentTime <= 30);
  useEffect(() => {
    const instance = player.current as AudioPlayer | null;
    if (kind !== "audio" || !playerReady || !instance || !("prepare" in instance)) return;
    instance.prepare(nearEnd && upcoming && upcoming !== url ? upcoming : null);
  }, [kind, playerReady, nearEnd, upcoming, url]);
  // 视频把上一个／下一个、播放列表与播放模式放进 ArtPlayer 控制条；导航变化时刷新这些控件。
  const navKey = nav ? `${nav.index}/${nav.count}/${nav.mode}/${nav.playlistOpen}` : "";
  useEffect(() => {
    const instance = player.current;
    if (playerReady && instance && "refreshNavigation" in instance) (instance as VideoPlayer).refreshNavigation();
  }, [playerReady, navKey]);
  const canSaveThumbnail = Boolean(onSaveThumbnail);
  useEffect(() => {
    const instance = player.current as VideoPlayer | null;
    if (kind === "video" && playerReady && instance) instance.setThumbnailAction(canSaveThumbnail
      ? async (video, degrees) => { await callbacks.current.onSaveThumbnail?.(video, degrees); } : null);
  }, [kind, playerReady, canSaveThumbnail]);
  useEffect(() => {
    const instance = player.current as VideoPlayer | null;
    if (kind === "video" && playerReady && instance) instance.setRotation(rotation);
  }, [kind, playerReady, rotation]);
  useEffect(() => {
    if (state !== "loading" && state !== "buffering") { setSlow(false); return; }
    const timer = window.setTimeout(() => setSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, [state, url]);
  const revisionUrl = useRef(url);
  useEffect(() => {
    // 只有附件变化（同一文件、版本号递增）时保留正在显示的歌词，避免重新读取时闪一下。
    const sameFile = revisionUrl.current === url;
    revisionUrl.current = url;
    if (!sameFile) { setAssets([]); setSelected(""); setSecondChoice(null); setLyrics([]); lyricRef.current = []; lyricSource.current = ""; setActive(-1); setTags(null); }
    setDiscoveryError("");
    setFindingAssets(Boolean(loader.current));
    if (!loader.current) return;
    const controller = new AbortController();
    const prefer = preferRef.current;
    void loader.current(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const { assets: items, tags: found } = Array.isArray(result) ? { assets: result, tags: null } : result;
      setTags(found ?? null);
      const matches = items.filter(item => item.kind === (kind === "audio" ? "lyrics" : "subtitle"));
      setAssets(matches);
      setSelected(previous => prefer && matches.some(item => item.path === prefer) ? prefer
        : sameFile && matches.some(item => item.path === previous) ? previous : pickAsset(kind, matches)?.path ?? "");
    }).catch(reason => { if (!controller.signal.aborted) setDiscoveryError(errorMessage(reason, "无法读取歌词或字幕")); })
      .finally(() => { if (!controller.signal.aborted) setFindingAssets(false); });
    return () => controller.abort();
  }, [kind, url, assetRevision, lyricRetry]);
  const primary = kind === "video" ? assets.find(item => item.path === selected) : undefined;
  const second = !primary ? undefined : secondChoice === null ? bilingualPreferred() ? pickSecond(assets.filter(item => item.source !== "embedded" || item.instant), primary) : undefined
    : assets.find(item => item.path === secondChoice && item.path !== selected);
  const secondPath = second?.path ?? "";
  useEffect(() => {
    if (!playerReady) return;
    const controller = new AbortController();
    setAssetError(""); setAssetBusy(false); lyricRef.current = []; lyricSource.current = ""; setLyrics([]); setCues([]); setActive(-1); setUnsynced(false);
    const instance = player.current as VideoPlayer | null;
    const subtitles = kind === "video" && instance && "setSubtitle" in instance ? instance : null;
    if (!selected) { if (subtitles) void subtitles.setSubtitle(null); return; }
    const asset = assets.find(item => item.path === selected);
    if (!asset || (!asset.read && !resolveAsset.current)) return;
    setAssetBusy(true);
    if (subtitles) void subtitles.setSubtitle(null);
    // 内置字幕轨可能要先在服务器提取（MKV 要读完整个文件），进度显示在播放器的提示里。
    let shown = -1;
    const progress = (fraction: number | null) => {
      const percent = fraction == null ? null : Math.floor(fraction * 20) * 5;
      if (!subtitles || percent === shown) return;
      shown = percent ?? -2;
      subtitles.notice(percent == null ? "正在提取内置字幕…" : `正在提取内置字幕 ${percent}%`);
    };
    const readAsset = (item: PreviewAsset, onProgress?: typeof progress) => item.read ? item.read(controller.signal, onProgress).then(text => ({ text, truncated: false }))
      : readPreviewText(resolveAsset.current!(item.path), 2 * 1024 * 1024, controller.signal);
    const other = subtitles && secondPath ? assets.find(item => item.path === secondPath) : undefined;
    // 第二字幕读不出来时仍显示第一字幕。
    const otherText = other && (other.read || resolveAsset.current) ? readAsset(other).then(value => value.truncated ? null : value.text)
      .catch(() => { if (!controller.signal.aborted) subtitles?.notice("第二字幕没有加载出来"); return null; }) : null;
    void readAsset(asset, progress).then(async value => {
      if (controller.signal.aborted) return;
      if (value.truncated) throw new Error("歌词或字幕超过 2 MB，无法完整预览");
      if (kind === "audio") {
        const parsed = parseLyrics(value.text);
        // 没有时间标签的歌词（如内嵌的普通歌词）逐行显示，不跟随播放。
        const lines = parsed.length ? parsed : value.text.split(/\r?\n/).map(line => line.replace(/^\[[a-z]+:[^\]]*\]$/i, "").trim()).filter(Boolean).map(text => ({ time: -1, text }));
        if (!lines.length) throw new Error("歌词是空的");
        lyricRef.current = lines; lyricSource.current = url; setLyrics(lines); setUnsynced(!parsed.length);
        setActive(parsed.length ? lyricAt(parsed, timeRef.current - lyricOffset.current) : -1);
      } else if (subtitles) {
        const extra = await otherText;
        if (controller.signal.aborted) return;
        const merged = extra ? mergeSubtitles(value.text, extra) : null;
        setCues(parseCues(merged ?? value.text));
        if (merged) await subtitles.setSubtitle(merged, "vtt");
        else await subtitles.setSubtitle(value.text, asset.format === "srt" || /\.srt$/i.test(asset.name) ? "srt" : "vtt");
        if (asset.read) subtitles.notice(`已加载${asset.name}`);
      }
    }).catch(reason => { if (!controller.signal.aborted) setAssetError(errorMessage(reason, "歌词或字幕没有加载出来")); })
      .finally(() => { if (!controller.signal.aborted) setAssetBusy(false); });
    return () => { controller.abort(); if (subtitles) void subtitles.setSubtitle(null); };
  }, [selected, secondPath, assets, playerReady, kind, url]);
  useEffect(() => { setTranscript(false); }, [url]);
  useEffect(() => { if (nav?.playlistOpen) setTranscript(false); }, [nav?.playlistOpen]);
  // 手动翻阅时只更新当前行标记。进入另一首歌或切换歌词轨时恢复跟随。
  useLayoutEffect(() => { setBrowsingLyrics(false); }, [url, selected, lyricsVisible]);
  const shownLyrics = useRef<Lyric[]>([]);
  useLayoutEffect(() => {
    const node = lyricHost.current;
    if (!node || unsynced || browsingLyrics) return;
    const changed = shownLyrics.current !== lyrics;
    shownLyrics.current = lyrics;
    centerLyric(node, changed || reducedMotion() ? "instant" : "smooth");
  }, [active, lyrics, unsynced, browsingLyrics, lyricsVisible]);
  useEffect(() => {
    const node = lyricHost.current;
    if (!node || unsynced || browsingLyrics) return;
    const observer = new ResizeObserver(() => centerLyric(node, "instant"));
    observer.observe(node);
    return () => observer.disconnect();
  }, [lyrics.length, unsynced, browsingLyrics, lyricsVisible]);
  const browseLyrics = () => {
    if (browsingLyrics) return;
    const node = lyricHost.current;
    // 中断正在进行的自动滚动，随后由浏览器接管滚轮、触摸和键盘滚动。
    if (node) node.scrollTo({ top: node.scrollTop, behavior: "instant" });
    setBrowsingLyrics(true);
  };
  const waiting = state === "loading" || state === "buffering";
  const failed = state === "failed";
  const mediaElement = useCallback(() => {
    const instance = player.current;
    return instance ? "element" in instance ? (instance as AudioPlayer).element : (instance as VideoPlayer).media() : null;
  }, []);
  useMediaSession({
    active: playerReady && state !== "failed", playing, media: mediaElement, controls: player.current, nav,
    title: tags?.title || session?.title || name, artist: tags?.artist || tags?.album_artist || "", album: tags?.album || "",
    artwork: session?.artwork ?? cover, audio: kind === "audio",
  });
  const speed = useBufferSpeed(mediaElement, waiting && !failed && playerReady, size, url);
  const speedCallback = useRef(onBufferSpeed);
  speedCallback.current = onBufferSpeed;
  useEffect(() => { speedCallback.current?.(speed); }, [speed]);
  useEffect(() => () => speedCallback.current?.(null), []);
  // 同时间戳的双语歌词只取第一行；空白间奏保留行高，不让小窗口随每句歌词跳动。
  const currentLine = kind === "audio" && !failed && selected && !assetBusy && !findingAssets && lyricSource.current === url && lyrics.length && !unsynced
    ? lyrics[active]?.text.split(/\r?\n/).find(line => line.trim())?.trim() ?? "" : null;
  useEffect(() => { callbacks.current.onLyricLine?.(currentLine); }, [currentLine, url]);
  captions.current = () => {
    if (desktopLyrics) { desktopLyrics.onToggle(); return; }
    if (!assets.length) return;
    const instance = player.current as VideoPlayer | null, label = kind === "audio" ? "歌词" : "字幕";
    if (selected) { lastCaption.current = selected; setSelected(""); }
    else setSelected(assets.find(item => item.path === lastCaption.current)?.path ?? pickAsset(kind, assets)?.path ?? assets[0].path);
    if (kind === "video" && instance && "notice" in instance) instance.notice(selected ? `已关闭${label}` : `已打开${label}`);
  };
  const options = assets.map(asset => ({ value: asset.path, label: assetLabel(asset) + (assets.filter(item => assetLabel(item) === assetLabel(asset)).length > 1 ? ` · ${asset.name}` : "") }));
  useEffect(() => {
    const instance = player.current as VideoPlayer | null, message = assetError || discoveryError;
    if (message && kind === "video" && instance) instance.notice(message);
  }, [assetError, discoveryError]);
  const failure = failed && <div className="preview-player-failure" role="alert">
    <span className="preview-failure-icon"><Icon name="alert" size={18} /></span>
    <strong>{kind === "video" ? "无法播放这个视频" : "无法播放这段音频"}</strong>
    <span>{error || (openLocally ? "文件读取或解码失败。重试播放，或用本机应用打开。" : "浏览器无法读取文件或解码这种格式。可以重试，或下载后用本机应用打开。")}</span>
    {openLocally ? <div className="preview-player-recovery">
      <Button size="sm" variant="primary" icon="refresh" onClick={onRetry}>重试</Button>
      <Button size="sm" variant="secondary" icon="external" onClick={openLocally}>用本机应用打开</Button>
    </div> : <Button size="sm" variant="secondary" icon="refresh" onClick={onRetry}>重试</Button>}
  </div>;
  // 视频的提示在加载动画下方：缓冲时显示估算速度，超过 8 秒再加「加载较慢 · 重试」；音乐的速度显示在状态胶囊里。
  const videoSpeed = kind === "video" && waiting && speed != null;
  const slowNotice = !failed && (slow || videoSpeed) && <div className="preview-player-slow" role="status">
    {videoSpeed && <span className="preview-player-speed" title="按缓冲进度与文件平均码率估算的缓冲速度，并非实际网络速度">{formatSpeed(speed)}</span>}
    {slow && <><span>加载较慢</span><button type="button" onClick={onRetry}>重试</button></>}
  </div>;

  if (kind === "video") {
    const video = playerReady ? player.current as VideoPlayer | null : null;
    const track = assets.find(asset => asset.path === selected);
    const subtitleLabel = track ? assetLanguage(track) || assetLabel(track) : options.length ? "已关闭" : findingAssets ? "读取中" : "无字幕";
    const subtitleItems: MenuItem[] = [];
    if (options.length) {
      subtitleItems.push({ label: "关闭字幕", icon: "x", checked: !selected, restoreFocusOnSelect: true, onSelect: () => {
        if (selected) lastCaption.current = selected;
        setSelected("");
      } });
      subtitleItems.push(...options.map(({ value, label }): MenuItem => ({ label, icon: "fileText", checked: value === selected, restoreFocusOnSelect: true, onSelect: () => setSelected(value) })));
    }
    if (video && track && options.length > 1) {
      const chooseSecond = (path: string) => { preferBilingual(Boolean(path)); setSecondChoice(path); };
      subtitleItems.push({ label: second ? `双语：${options.find(item => item.value === secondPath)?.label}` : "双语字幕", icon: "captions", divider: true, restoreFocusOnSelect: true, onSelect: () => {}, children: [
        { label: "不显示第二字幕", icon: "x", checked: !second, restoreFocusOnSelect: true, onSelect: () => chooseSecond("") },
        ...options.filter(item => item.value !== selected).map(({ value, label }): MenuItem => ({ label, icon: "fileText", checked: value === secondPath, restoreFocusOnSelect: true, onSelect: () => chooseSecond(value) })),
      ] });
    }
    if (video && track && cues.length > 0) subtitleItems.push({ label: "搜索字幕", icon: "search", divider: true, onSelect: () => {
      // 面板与播放列表一样叠在舞台上，播放器自身全屏时先退出画面全屏。
      void Promise.resolve(video.leaveFullscreen("player")).then(() => { if (nav?.playlistOpen) nav.onPlaylist?.(); setTranscript(true); })
        .catch(() => toast.error("请先退出视频全屏，再搜索字幕。"));
    } });
    if (video && track) {
      const offsetLabel = captionOffset ? `${captionOffset > 0 ? "延后" : "提前"} ${Math.abs(captionOffset)} 秒` : "0 秒";
      subtitleItems.push(
        { heading: `字幕偏移 · ${offsetLabel}`, divider: true, label: `提前 ${CAPTION_STEP} 秒`, icon: "arrowLeft", disabled: captionOffset <= -10, restoreFocusOnSelect: true, onSelect: () => video.shiftCaptions(-CAPTION_STEP) },
        { label: `延后 ${CAPTION_STEP} 秒`, icon: "arrowRight", disabled: captionOffset >= 10, restoreFocusOnSelect: true, onSelect: () => video.shiftCaptions(CAPTION_STEP) },
        { label: "还原字幕时间", icon: "refresh", disabled: !captionOffset, restoreFocusOnSelect: true, onSelect: () => video.resetCaptionOffset() },
      );
    }
    const outside = (open: () => void, action: string) => void video!.leaveFullscreen().then(() => { if (source.current.url === url && player.current === video) open(); })
      .catch(() => toast.error(`请先退出全屏，再${action}字幕。`));
    if (video && onTranslate && options.length) subtitleItems.push({ label: translateState ?? "翻译成中文", icon: "globe", divider: true, restoreFocusOnSelect: true,
      onSelect: () => outside(() => onTranslate(track?.id), "翻译") });
    if (video && onFindAssets) subtitleItems.push({ label: options.length ? "管理字幕" : "查找或导入字幕", icon: options.length ? "edit" : "search", divider: Boolean(options.length) && !onTranslate, restoreFocusOnSelect: true,
      onSelect: () => outside(() => findRef.current?.("subtitle"), "管理") });
    const stage = host.current?.closest<HTMLElement>(".preview-stage");
    const closeTranscript = () => { setTranscript(false); video?.captionControl.querySelector<HTMLElement>("button")?.focus({ preventScroll: true }); };
    return <div className={`preview-player preview-player-video${waiting && !failed ? " is-waiting" : ""}${playing && !waiting && !failed ? " is-playing" : ""}`} style={{ "--preview-tint": tint } as CSSProperties}>
      <div className="preview-player-surface">
        <div ref={host} className="preview-player-host preview-video-host" />
        {failure || slowNotice}
        {video && !failed && createPortal(subtitleItems.length > 0 ? (
          <Menu label={`字幕：${track ? options.find(item => item.value === selected)?.label ?? subtitleLabel : subtitleLabel}`} above shortcut={options.length ? "C" : undefined}
            className={`video-captions-trigger${track ? " has-subtitle" : ""}`} popupClassName="video-captions-popup" items={subtitleItems}>
            <span>字幕</span><small>{subtitleLabel}</small>
          </Menu>
        ) : <button type="button" className="icon-btn icon-btn-ghost video-captions-trigger" aria-label={subtitleLabel} disabled><span>字幕</span></button>, video.captionControl, url)}
        {video && !failed && transcript && cues.length > 0 && stage && createPortal(<TranscriptPanel cues={cues} offset={captionOffset} media={mediaElement}
          onSeek={time => video.seek(time)} onClose={closeTranscript} />, stage)}
      </div>
    </div>;
  }

  const audio = player.current as AudioPlayer | null;
  // 「歌名 - 歌手」或「歌名-歌手」：拆成标题和副标题。
  // 文件带标签时用标签里的歌名、歌手与专辑。
  const base = name.replace(/\.[^.]+$/, "");
  const parts = /^(.+?)\s*[-–—]\s*([^-–—]+)$/.exec(base);
  // 标签还没读到时先用文件记录里的歌名与歌手，读到后再替换，标题区不跳动。
  const shownTags = tags?.title ? tags : knownTags?.title ? knownTags : null;
  const title = shownTags?.title || (parts ? parts[1].trim() : base);
  const artist = shownTags ? [shownTags.artist, shownTags.album].filter(Boolean).join(" · ") : parts ? parts[2].trim() : "";
  const toggle = () => { if (!audio) return; if (audio.isPlaying()) audio.pause(); else void audio.play().catch(() => undefined); };
  const shownCover = cover === failedCover ? undefined : cover;
  const lyricsLoading = (findingAssets || assetBusy) && !failed;
  const status = playbackStatus(state, playing, speed);
  const lyricLabel = selected ? options.find(option => option.value === selected)?.label ?? "歌词" : "";
  const lyricError = lyricsLoading ? "" : assetError || discoveryError;
  // 平均码率由大小和时长估算，包含封面等元数据的字节数。
  const extension = /\.([a-z\d]{2,5})$/i.exec(name)?.[1].toUpperCase() ?? "";
  const audioInfo: [string, string][] = [["文件格式", extension || "音频"]];
  if (progress.duration > 0) audioInfo.push(["时长", playbackTime(progress.duration)]);
  if (size != null) audioInfo.push(["文件大小", formatBytes(size)]);
  if (size && progress.duration > 0) audioInfo.push(["平均码率", `约 ${Math.round(size * 8 / progress.duration / 1000)} kbps`]);
  const showAudioInfo = (trigger: HTMLElement) => {
    if (document.fullscreenElement?.contains(trigger)) {
      void document.exitFullscreen().then(() => setAudioInfoOpen(true)).catch(() => toast.error("请先退出全屏，再查看音频信息。"));
    } else setAudioInfoOpen(true);
  };
  const showLyrics = lyrics.length > 0 && lyricSource.current === url;
  const inlineLyrics = desktopAudio && lyricsVisible;
  const lyricMenuItems: MenuItem[] = [
    ...(options.length ? [{ label: "关闭歌词", icon: "x" as const, checked: !selected, heading: "歌词", onSelect: () => setSelected("") }] : []),
    ...options.map(option => ({ label: option.label, icon: "fileText" as const, checked: selected === option.value, onSelect: () => setSelected(option.value) })),
    ...(onFindAssets ? [{ label: "在线查找歌词", icon: "search" as const, divider: Boolean(options.length), onSelect: () => onFindAssets("lyrics") }] : []),
  ];
  const lyricButton = !desktopAudio && lyricMenuItems.length > 0 && !failed && <Menu
    label={selected ? `歌词：${lyricLabel}（点击切换）` : assets.length ? "歌词已关闭（点击选择）" : "歌词"}
    align="end" above
    className={`audio-button has-text audio-lyrics-button${selected ? " is-active" : ""}`} items={lyricMenuItems}>
    <Icon name="fileText" size={20} /><span className="audio-button-text" aria-hidden="true">歌词</span>
  </Menu>;
  const lyricContent = showLyrics
    ? unsynced ? <div className="audio-lyrics is-unsynced" ref={lyricHost} tabIndex={desktopAudio ? 0 : undefined} role={desktopAudio ? "region" : undefined} aria-label="歌词（没有时间轴）">
      {lyrics.map((line, index) => <p key={index} className="audio-lyric">{line.text}</p>)}
    </div>
    : <div className={`audio-lyrics-pane${browsingLyrics ? " is-browsing" : ""}`}>
      <div className="audio-lyrics" ref={lyricHost} tabIndex={0} role="region" aria-label="同步歌词，点击跳转"
        onWheel={event => { if (event.deltaY && !event.ctrlKey) browseLyrics(); }} onTouchMove={browseLyrics}
        onKeyDown={event => { if (/^(ArrowUp|ArrowDown|PageUp|PageDown|Home|End)$/.test(event.key)) browseLyrics(); }}
        onFocus={event => { if (event.target !== event.currentTarget && event.target.matches(":focus-visible")) browseLyrics(); }}>
        {lyrics.map((line, index) => <button type="button" key={index} className={`audio-lyric${active === index ? " is-active" : ""}${index < active ? " is-past" : ""}`}
          aria-current={active === index ? "true" : undefined} onClick={() => { audio?.seek(Math.max(0, line.time + lyricOffset.current)); setBrowsingLyrics(false); }}>{line.text || <Icon name="audio" size={14} className="audio-lyric-rest" />}</button>)}
      </div>
      {browsingLyrics && <button type="button" className="audio-lyrics-follow"
        onClick={() => { lyricHost.current?.focus({ preventScroll: true }); setBrowsingLyrics(false); }}>
        <Icon name="fitScreen" size={14} />回到当前句
      </button>}
    </div>
    : desktopAudio && failed ? <div className="audio-lyrics-state" role="status"><strong>歌词暂不可用</strong><p>恢复播放后可继续查看。</p></div>
      : (desktopAudio ? lyricsLoading : assetBusy) ? <div className="audio-lyrics-skeleton" role="status" aria-label="正在读取歌词"><i /><i /><i /><i /><i /></div>
        : desktopAudio ? <div className="audio-lyrics-state">
          <strong role="status">{lyricError ? "无法读取歌词" : "暂无歌词"}</strong>
          {lyricError && <p>{lyricError}</p>}
          {lyricError && loadAssets && <Button size="sm" variant="ghost" icon="refresh" onClick={() => setLyricRetry(value => value + 1)}>重试</Button>}
          {!lyricError && onFindAssets && <Button size="sm" variant="ghost" icon="search" onClick={() => onFindAssets("lyrics")}>查找歌词</Button>}
        </div> : lyricError ? <p className="audio-hint" role="status">{lyricError}</p> : null;
  const setHostMenu = useContext(PreviewMenuContext);
  useEffect(() => {
    if (!setHostMenu) return;
    // 菜单在全屏时挂到全屏元素内，信息弹窗不在其中，所以先退出全屏再打开。
    setHostMenu([{ label: "音频信息", icon: "info", onSelect: () => {
      if (document.fullscreenElement) void document.exitFullscreen().then(() => setAudioInfoOpen(true)).catch(() => toast.error("请先退出全屏，再查看音频信息。"));
      else setAudioInfoOpen(true);
    } }]);
    return () => setHostMenu([]);
  }, [setHostMenu]);
  return <div className={`preview-player preview-player-audio${shownCover ? " has-cover" : ""}${waiting && !failed ? " is-waiting" : ""}${playing && !waiting && !failed ? " is-playing" : ""}${playing ? " is-active" : ""}`}
    style={{ "--preview-tint": tint, ...(shownCover ? { "--preview-cover": `url("${shownCover}")` } : {}) } as CSSProperties}>
    <div className="audio-backdrop" aria-hidden="true" />
    <div className={`audio-body${showLyrics && lyricsVisible ? " has-lyrics" : ""}${lyricsLoading && lyricsVisible ? " is-reading-lyrics" : ""}${inlineLyrics ? " has-inline-lyrics" : ""}`}>
      <div className="audio-art"><Turntable cover={shownCover} desktop={desktopAudio} spinning={playing && !waiting && !failed} onCoverError={() => setFailedCover(shownCover)} /></div>
      <div className="audio-side">
        <div className="audio-heading">
          <h3 title={name}>{title}</h3>
          {artist && <p className="audio-artist">{artist}</p>}
          {!setHostMenu && <Button size="sm" variant="ghost" icon="info" className="audio-info-trigger" aria-haspopup="dialog" onClick={event => showAudioInfo(event.currentTarget)}>音频信息</Button>}
          <p role="status" className={waiting ? "audio-status is-waiting" : "sr-only"}>
            {waiting && <span className="audio-status-spinner" aria-hidden="true" />}
            <span>{status}</span>
          </p>
        </div>
        {failure || (!desktopAudio && lyricContent)}
        {inlineLyrics && <div className="audio-lyrics-inline">{lyricContent}</div>}
      </div>
    </div>
    <div className="audio-controls">
      <Timeline progress={progress} buffered={buffered} disabled={failed} onSeek={time => audio?.seek(time)} />
      <div className="audio-buttons">
        <div className="audio-buttons-start">
          {desktopAudio && desktopAudioActions?.start}
          <Menu label={sleepTimer ? `睡眠定时：${sleepText}（点击修改）` : "睡眠定时"} align="start" above
            className={`audio-button${sleepTimer ? " has-text is-active" : ""} audio-sleep-button`}
            items={[{ label: "关闭", icon: "x", heading: "睡眠定时", checked: !sleepTimer, onSelect: () => setSleepTimer(null) },
              ...[15, 30, 45, 60, 90].map(minutes => ({ label: `${minutes} 分钟后暂停`, icon: "clock" as const, onSelect: () => { setSleepNow(Date.now()); setSleepTimer({ until: Date.now() + minutes * 60000 }); } })),
              { label: "播完本首后暂停", icon: "music" as const, checked: Boolean(sleepTimer && "endOfTrack" in sleepTimer), onSelect: () => setSleepTimer({ endOfTrack: true }) }]}>
            <Icon name="moon" size={18} />{sleepTimer && <span className="audio-button-text" aria-hidden="true">{sleepText}</span>}
          </Menu>
          {nav?.onMode && nav.mode && <PlaybackModeMenu nav={nav} />}
        </div>
        <div className="audio-buttons-main">
          <MediaButton icon="previous" label="上一首" shortcut="ArrowLeft" disabled={!nav || nav.count < 2} onClick={nav?.onPrevious} />
          <PlayButton playing={playing} disabled={failed} onToggle={toggle} />
          <MediaButton icon="next" label="下一首" shortcut="ArrowRight" disabled={!nav || nav.count < 2} onClick={nav?.onNext} />
        </div>
        <div className="audio-buttons-end">
          {desktopLyrics && <MediaButton icon="fileText" className="preview-lyrics-toggle" label="歌词" shortcut="C" active={desktopLyrics.open} onClick={desktopLyrics.onToggle} />}
          {lyricButton}
          {desktopAudio && nav?.onPlaylist && <MediaButton icon="list" className="playlist-toggle" label="队列" shortcut="O" active={Boolean(nav.playlistOpen)} disabled={nav.count < 2} onClick={nav.onPlaylist} />}
          <VolumeControl volume={volume} layout={desktopAudio ? "vertical" : "inline"}
            onMute={() => audio?.toggleMute()} onVolume={level => audio?.setVolume(level)} />
          {!desktopAudio && nav?.onPlaylist && nav.count > 1 && <MediaButton icon="list" className="playlist-toggle" text={`列表 ${nav.index + 1}/${nav.count}`} label={`播放列表（${nav.index + 1} / ${nav.count}）`} shortcut="O" active={nav.playlistOpen} onClick={nav.onPlaylist} />}
          {desktopAudio && desktopAudioActions?.end && <div className="audio-window-actions">{desktopAudioActions.end}</div>}
        </div>
      </div>
    </div>
    {slowNotice}
    {audioInfoOpen && <Modal size="sm" title="音频信息" description={title} icon="info" onClose={() => setAudioInfoOpen(false)}
      footer={onFindAssets && !shownCover && <Button size="sm" icon="image" onClick={() => { setAudioInfoOpen(false); onFindAssets("cover"); }}>查找封面</Button>}>
      <KeyValue items={audioInfo} />
    </Modal>}
  </div>;
}
