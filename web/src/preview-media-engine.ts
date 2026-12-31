/** 视频播放器（ArtPlayer）的独立入口；媒体状态与附件加载由预览界面负责。音乐使用原生 <audio>，见 preview-media.tsx。 */
import { SECOND_MARK } from "./subtitle-merge";
import Artplayer from "artplayer";
import type { WindowMaximize } from "./ui";
import { watchStall, type StallReport } from "./video-stall";
import { readRate, writeRate } from "./playback-rate";

export type MediaState = "loading" | "ready" | "buffering" | "failed";
export type MediaProgress = { currentTime: number; duration: number };
type Notify = (state: MediaState, error?: MediaError | null) => void;
type Mode = "sequence" | "random" | "loop" | "single";
/** 与 preview-playlist.tsx 的 PreviewNav 一致；这里只声明用到的字段，避免引擎包依赖界面模块。 */
type Navigation = { index: number; count: number; onPrevious: () => void; onNext: () => void; mode?: Mode; onMode?: (mode: Mode) => void; playlistOpen?: boolean; onPlaylist?: () => void };
const MODE_LABELS: [Mode, string][] = [["sequence", "顺序播放"], ["random", "随机播放"], ["loop", "列表循环"], ["single", "单曲循环"]];
/** 画面旋转（顺时针角度）：横屏文件里录成竖屏的内容可转正；只改显示，不改文件。 */
const ROTATION_LABELS: [number, string][] = [[0, "不旋转"], [90, "顺时针 90°"], [180, "旋转 180°"], [270, "逆时针 90°"]];
export const normalizeRotation = (degrees: number) => ((Math.round(degrees / 90) * 90) % 360 + 360) % 360;
/** 与 ui.tsx 的图标同一套线条，保持控制条风格一致。 */
const glyph = (path: string) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const GLYPHS = {
  previous: glyph("M5 5.5v13M18.5 6.4v11.2a1 1 0 0 1-1.55.83L8.5 12.83a1 1 0 0 1 0-1.66l8.45-5.6a1 1 0 0 1 1.55.83Z"),
  next: glyph("M19 5.5v13M5.5 6.4v11.2a1 1 0 0 0 1.55.83l8.45-5.6a1 1 0 0 0 0-1.66l-8.45-5.6a1 1 0 0 0-1.55.83Z"),
  list: glyph("M3.5 5.5h17M3.5 12h8M3.5 18.5h8M15.5 10.5l6 4.25-6 4.25z"),
  pip: glyph("M20 9V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4m3-6h9v7h-9z"),
  window: glyph("M5 4.5h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2ZM3 9h18"),
  mode: glyph("M17 2.5 20.5 6 17 9.5M4 11v-1a4 4 0 0 1 4-4h12M7 21.5 3.5 18 7 14.5M20 13v1a4 4 0 0 1-4 4H4"),
  thumbnail: glyph("M5 3.5h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM3 17l5-5 3.5 3.5L16 11l5 5M9.5 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0"),
  rotate: glyph("M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5"),
};
/** ArtPlayer 的自定义设置项由 div 渲染，补上按钮的键盘操作。 */
function keyboardSetting(element: HTMLElement) {
  element.tabIndex = 0;
  element.setAttribute("role", "button");
  element.addEventListener("keydown", event => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat && element.getAttribute("aria-disabled") !== "true") element.click();
  });
}
/** 尺寸来源：stored 为已记录的尺寸，cover 为封面图比例（没有记录时的临时值），video 为视频元信息。 */
export type VideoSizeSource = "stored" | "cover" | "video";
type PlaybackEvents = { onEnded: () => void; onPlaying: (playing: boolean) => void; onProgress?: (progress: MediaProgress) => void; onVideoSize?: (width: number, height: number, source: VideoSizeSource) => void; onVideoFrame?: (video: HTMLVideoElement) => void; onRotate?: (degrees: number) => void; onCaptionOffset?: (seconds: number) => void; onStall?: (report: StallReport) => void };
function mediaProgress(media: HTMLMediaElement): MediaProgress {
  const duration = Number.isFinite(media.duration) ? Math.max(0, media.duration) : 0;
  const currentTime = Number.isFinite(media.currentTime) ? Math.max(0, media.currentTime) : 0;
  return { currentTime: duration ? Math.min(currentTime, duration) : currentTime, duration };
}
function seekBy(media: HTMLMediaElement, seconds: number) {
  const { currentTime, duration } = mediaProgress(media);
  if (duration) media.currentTime = Math.max(0, Math.min(duration, currentTime + seconds));
}
export function createVideoPlayer(container: HTMLDivElement, url: string, notify: Notify, poster?: string, events?: PlaybackEvents, navigation?: () => Navigation | undefined, known?: { width: number; height: number }, initialRotation = 0, icons?: Record<string, string>, windowMaximize?: WindowMaximize | null) {
  // 网页全屏仍留在预览的对话框内，保留焦点锁和无障碍语义。
  Artplayer.FULLSCREEN_WEB_IN_BODY = false;
  // 不自动重连：播放失败直接交给预览界面显示原因与重试，避免画面上反复出现“重新连接”。
  Artplayer.RECONNECT_TIME_MAX = 0;
  // React 在这里挂载字幕控件，复用站内菜单；播放器全屏时按钮和其他控制一起进入全屏层。
  const captionControl = document.createElement("div");
  captionControl.className = "art-captions-slot is-dark-surface";
  const player = new Artplayer({ container, url, poster: poster ?? "", lang: "zh-cn", autoplay: false, theme: "#ffffff", ...(icons ? { icons } : {}),
    i18n: { "zh-cn": { "Show Setting": "播放设置", "Hide Setting": "关闭播放设置" } },
    setting: true, playbackRate: true, aspectRatio: true, subtitleOffset: true, fullscreen: true, miniProgressBar: true, fastForward: true,
    controls: [{ name: "captions", position: "right", index: 26, html: captionControl }],
    // 快捷键由预览窗口统一处理，避免全局监听重复跳转或影响最小化后的页面操作。
    hotkey: false, mutex: true, autoSize: false, moreVideoAttr: { preload: "metadata", playsInline: true } });
  captionControl.addEventListener("click", () => { player.setting.show = false; }, true);
  // 沿用上次的倍速。换源与重新加载时浏览器把倍速还原成 defaultPlaybackRate，所以两个值一起改；两者不同才是用户刚调过。
  player.video.defaultPlaybackRate = player.video.playbackRate = readRate();
  player.on("video:ratechange", () => {
    const { video } = player, rate = video.playbackRate;
    // 触屏长按临时快进，松手即还原，不算调节。
    if (rate !== video.defaultPlaybackRate && !player.template.$player.classList.contains("art-fast-forward")) { video.defaultPlaybackRate = rate; writeRate(rate); }
    // 快捷键能调到菜单里没有的速度（如 1.75×），ArtPlayer 这时不更新设置菜单。
    if (player.setting.find(`playback-rate-${rate}`)) return;
    const item = player.setting.find("playback-rate");
    if (!item) return;
    item.tooltip = `${rate}×`;
    for (const option of item.selector ?? []) { option.default = false; option.$item?.classList.remove("art-current"); }
  });
  // 右键菜单只留有用的项：播放器版本链接与「关闭」（点别处即可收起）不显示。触屏设备上 ArtPlayer 不建右键菜单，删除不存在的项会抛错，整个播放器都打不开。
  for (const name of ["version", "close"]) if (player.contextmenu[name]) player.contextmenu.remove(name);
  // ArtPlayer 一开始播放就隐藏封面，但网络慢时画面要过一会儿才到：封面留到第一帧解码出来再隐藏，加载期间不是一片空白。
  const posterLayer = player.template.$poster as HTMLElement;
  player.on("video:play", () => { if (player.video.readyState < 2 && player.poster) posterLayer.style.display = ""; });
  for (const event of ["video:loadeddata", "video:playing", "video:seeked"] as const) player.on(event, () => { if (player.video.readyState >= 2) posterLayer.style.display = "none"; });
  const controls = [["playAndPause", "播放视频"], ["volume", "静音"], ["setting", "播放设置"], ["fullscreen", "全屏"]];
  for (const [control, label] of controls) {
    const button = container.querySelector<HTMLElement>(`.art-control-${control}`);
    if (!button) continue;
    button.tabIndex = 0; button.setAttribute("role", "button"); button.setAttribute("aria-label", label);
    button.addEventListener("keydown", event => {
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault(); event.stopPropagation();
        if (event.repeat) return;
        button.click();
      }
    });
  }
  const settingButton = container.querySelector<HTMLElement>(".art-control-setting");
  const closeSettings = () => { player.setting.show = false; settingButton?.focus({ preventScroll: true }); };
  settingButton?.setAttribute("aria-expanded", "false");
  player.on("setting", open => {
    settingButton?.setAttribute("aria-expanded", String(open));
    settingButton?.setAttribute("aria-label", open ? "关闭播放设置" : "播放设置");
  });
  const pipVideo = player.video as HTMLVideoElement & { webkitSupportsPresentationMode?: (mode: string) => boolean };
  if (document.pictureInPictureEnabled || typeof pipVideo.webkitSupportsPresentationMode === "function") {
    player.setting.add({ name: "pip-action", html: "画中画", icon: GLYPHS.pip, mounted: keyboardSetting, onClick: () => {
      if (!player.pip && player.video.readyState < 1) { player.notice.show = "请等待视频加载后再开启画中画"; return ""; }
      if (!document.pictureInPictureEnabled && !pipVideo.webkitSupportsPresentationMode?.("picture-in-picture")) { player.notice.show = "当前设备暂不支持此视频画中画"; return ""; }
      player.pip = !player.pip; closeSettings();
      return "";
    } });
  }
  // 独立播放器已铺满内容区，网页全屏无法改变外层窗口。
  let stopMaximized: (() => void) | undefined;
  if (windowMaximize) {
    const label = document.createElement("span");
    label.textContent = "最大化窗口";
    stopMaximized = windowMaximize.onMaximized(value => { label.textContent = value ? "还原窗口" : "最大化窗口"; });
    player.setting.add({ name: "window-size", html: label, icon: GLYPHS.window, mounted: keyboardSetting, onClick: () => {
      closeSettings();
      const exit = document.fullscreenElement ? document.exitFullscreen() : Promise.resolve();
      void exit.then(() => windowMaximize.toggleMaximize()).catch(() => { player.notice.show = "无法调整窗口大小"; });
      return "";
    } });
  } else if (windowMaximize === undefined) player.setting.add({ name: "web-fullscreen-action", html: "网页全屏", icon: GLYPHS.window, mounted: keyboardSetting, onClick: () => {
    player.fullscreenWeb = !player.fullscreenWeb; closeSettings();
    return player.fullscreenWeb ? "已开启" : "";
  } });
  const playButton = container.querySelector(".art-control-playAndPause");
  // ArtPlayer 只在内部图标绑定点击，补齐按钮留白和键盘触发，避免图标的冒泡事件重复执行。
  playButton?.addEventListener("click", event => {
    if (event.target !== playButton) return;
    if (player.video.paused) void player.play(); else player.pause();
  });
  const volumeButton = container.querySelector(".art-control-volume");
  let audibleVolume = player.volume || .5;
  const volumeChanged = () => {
    if (player.volume > 0) audibleVolume = player.volume;
    volumeButton?.setAttribute("aria-label", player.muted || !player.volume ? "取消静音" : "静音");
  };
  const toggleMute = () => {
    if (!player.volume) { player.volume = audibleVolume; player.muted = false; }
    else player.muted = !player.muted;
  };
  volumeChanged();
  player.on("video:volumechange", volumeChanged);
  volumeButton?.addEventListener("click", event => {
    if (event.target === volumeButton || (!player.volume && event.target instanceof Element && event.target.closest(".art-icon-volumeClose"))) toggleMute();
  });
  player.on("video:play", () => playButton?.setAttribute("aria-label", "暂停视频"));
  player.on("video:pause", () => playButton?.setAttribute("aria-label", "播放视频"));
  player.on("video:ended", () => playButton?.setAttribute("aria-label", "播放视频"));
  player.on("video:play", () => events?.onPlaying(true));
  player.on("video:pause", () => events?.onPlaying(false));
  // 由内向外关闭字幕菜单、播放设置和网页全屏，保留外层预览。
  const exitWebScreen = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || container.closest("[inert], .is-minimized") || captionControl.querySelector('[aria-expanded="true"]')) return;
    if (player.setting.show && event.target instanceof Node && container.contains(event.target)) {
      event.preventDefault(); event.stopPropagation(); closeSettings();
    } else if (player.fullscreenWeb) {
      event.preventDefault(); event.stopPropagation(); player.fullscreenWeb = false;
    }
  };
  document.addEventListener("keydown", exitWebScreen, true);
  // 播放设置、字幕菜单或右键菜单开着时点画面，只收起菜单，不切换播放。ArtPlayer 先处理画面的点击再收起设置，字幕菜单在按下时
  // 就已收起，所以在按下的最早阶段（window 捕获，先于菜单自己的监听）记住，点击时拦下。
  const onPicture = (target: EventTarget | null) => target instanceof Element && container.contains(target) && !target.closest(".art-bottom, .art-settings, .art-contextmenus");
  let dismissing = false;
  const pressed = (event: PointerEvent) => {
    dismissing = event.button === 0 && onPicture(event.target) && Boolean(player.setting.show || player.contextmenu.show || captionControl.querySelector('[aria-expanded="true"]'));
  };
  const dismiss = (event: MouseEvent) => {
    if (!dismissing) return;
    dismissing = false;
    if (!onPicture(event.target)) return;
    event.preventDefault(); event.stopPropagation();
    player.setting.show = false; player.contextmenu.show = false;
  };
  window.addEventListener("pointerdown", pressed, true);
  container.addEventListener("click", dismiss, true);
  let currentUrl = url;
  // 进度条悬停预览：时长取播放器当前值，旋转随画面设置。
  const seekPreview = attachSeekPreview(player, () => currentUrl, () => rotation);
  let ready = false, destroyed = false, subtitleUrl: string | null = null, version = 0;
  let captionOffset = 0;
  const reportCaptionOffset = (seconds: number) => {
    captionOffset = seconds;
    events?.onCaptionOffset?.(seconds);
  };
  player.on("subtitleOffset", reportCaptionOffset);
  // ArtPlayer 切换字幕会重建 <track>；等新轨加载完成再应用同一部视频的偏移。
  // 双语字幕：第二字幕的行（subtitle-merge.ts 在行首做了标记）单独加样式。
  player.on("subtitleAfterUpdate", () => {
    for (const line of player.template.$subtitle.querySelectorAll<HTMLElement>(".art-subtitle-line")) {
      if (line.textContent?.trim().startsWith(SECOND_MARK)) line.classList.add("is-second");
    }
  });
  player.on("subtitleLoad", cues => { if (cues.length && captionOffset) player.subtitleOffset = captionOffset; });
  const setCaptionOffset = (seconds: number) => {
    const offset = Math.round(Math.max(-10, Math.min(10, seconds)) * 10) / 10;
    player.subtitleOffset = offset;
    // 字幕还在读取时 ArtPlayer 不派发偏移事件，先记下目标值，等待 subtitleLoad 应用。
    if (captionOffset !== offset) player.emit("subtitleOffset", offset);
    player.notice.show = offset ? `字幕${offset > 0 ? "延后" : "提前"} ${Math.abs(offset)} 秒` : "字幕时间已还原";
    return offset;
  };
  let saveThumbnail: ((video: HTMLVideoElement, rotation: number) => Promise<void>) | null = null, thumbnailBusy = false, sourceVersion = 0;
  const thumbnailLabel = "将当前画面设为封面";
  const frameReady = () => player.video.readyState >= 2 && !player.video.seeking && !player.video.error;
  const thumbnailState = () => {
    if (!saveThumbnail) return;
    for (const control of [player.setting.find("thumbnail")?.$item, container.querySelector(".art-control-thumbnail")]) {
      if (!control) continue;
      control.setAttribute("aria-disabled", String(thumbnailBusy || !frameReady()));
      control.setAttribute("aria-busy", String(thumbnailBusy));
      control.setAttribute("aria-label", thumbnailBusy ? "正在保存封面" : thumbnailLabel);
    }
  };
  // 旋转 90°／270° 时窗口按转过来的比例显示；回报给上层的仍是视频本身的尺寸（用于记录分辨率）。
  let rotation = normalizeRotation(initialRotation), lastSize: { width: number; height: number } | null = null;
  const applyRatio = () => {
    if (destroyed || !lastSize) return;
    const ratio = lastSize.width / lastSize.height;
    container.style.setProperty("--preview-video-ratio", String(rotation % 180 ? 1 / ratio : ratio));
  };
  const setRatio = (width: number, height: number, source: "stored" | "cover" | "video") => {
    if (!destroyed && width > 0 && height > 0) {
      lastSize = { width, height }; applyRatio();
      events?.onVideoSize?.(width, height, source);
    }
  };
  // 旋转作用在 <video> 上：四分之一圈时把它的宽高换成播放器的高宽再转，画面仍按 contain 完整显示，控制条与字幕不转。
  const frame = player.template.$player;
  const measure = () => {
    frame.style.setProperty("--art-frame-width", `${frame.clientWidth}px`);
    frame.style.setProperty("--art-frame-height", `${frame.clientHeight}px`);
  };
  const rotationItem = () => {
    const current = ROTATION_LABELS.find(([value]) => value === rotation) ?? ROTATION_LABELS[0];
    return { name: "rotation", html: "画面旋转", icon: GLYPHS.rotate, tooltip: current[1], width: 180,
      selector: ROTATION_LABELS.map(([value, label]) => ({ html: label, value, default: value === rotation })),
      onSelect: (option: { value?: number; html: string }) => { if (typeof option.value === "number") events?.onRotate?.(option.value); return option.html; } };
  };
  const applyRotation = () => {
    // 「画面比例」会在 <video> 上写内联宽高，与旋转叠加会压扁画面、四周留黑边：旋转时恢复默认比例。
    if (rotation && player.aspectRatio !== "default") player.aspectRatio = "default";
    frame.classList.toggle("is-rotated", rotation !== 0);
    frame.classList.toggle("is-rotated-quarter", rotation % 180 !== 0);
    frame.style.setProperty("--art-video-rotation", `${rotation}deg`);
    measure(); applyRatio();
    if (player.setting.find("rotation")) player.setting.update(rotationItem()); else player.setting.add(rotationItem());
  };
  applyRotation();
  // 旋转时又选了画面比例：按所选比例显示，取消旋转。
  player.on("aspectRatio", value => { if (value !== "default" && rotation) events?.onRotate?.(0); });
  // 已记录视频尺寸时直接按它打开，不再用封面比例过渡；没有记录时先用封面比例，元信息就绪后以实际视频尺寸为准。
  let cover: HTMLImageElement | null = null;
  const setCover = (src?: string, size?: { width: number; height: number }) => {
    if (cover) { cover.onload = null; cover.src = ""; }
    if (size) setRatio(size.width, size.height, "stored");
    cover = src && !size ? new Image() : null;
    const image = cover;
    if (image) { image.onload = () => { if (!player.video.videoWidth) setRatio(image.naturalWidth, image.naturalHeight, "cover"); }; image.src = src!; }
  };
  setCover(poster, known);
  let switching = Promise.resolve();
  const updateProgress = () => events?.onProgress?.(mediaProgress(player.video));
  const markReady = () => { setRatio(player.video.videoWidth, player.video.videoHeight, "video"); ready = true; notify("ready"); thumbnailState(); if (player.video.readyState >= 2) events?.onVideoFrame?.(player.video); };
  // iOS Safari 在用户点播放前不预加载画面，只会触发 loadedmetadata：读到时长即视为就绪，避免误报“加载较慢”。
  player.on("video:loadedmetadata", () => { markReady(); updateProgress(); });
  player.on("video:resize", () => setRatio(player.video.videoWidth, player.video.videoHeight, "video"));
  player.on("video:loadeddata", markReady);
  player.on("video:canplay", markReady);
  player.on("video:playing", markReady);
  player.on("video:waiting", () => notify(ready ? "buffering" : "loading"));
  player.on("video:pause", () => { if (ready) notify("ready"); });
  player.on("video:durationchange", () => { updateProgress(); fitControls(); });
  player.on("video:timeupdate", () => { updateProgress(); if (player.video.readyState >= 2) events?.onVideoFrame?.(player.video); });
  player.on("video:seeked", () => { updateProgress(); if (player.video.readyState >= 2) markReady(); });
  player.on("video:seeking", thumbnailState);
  player.on("video:ended", () => { markReady(); events?.onPlaying(false); events?.onEnded(); });
  player.on("video:error", () => { thumbnailState(); notify("failed", player.video.error); });
  // 进度在走、画面和声音却停了：自动从当前位置恢复。重新加载后等读到时长再跳回原处。
  let restoring: (() => void) | null = null;
  const stall = watchStall(player.video, { active: () => !destroyed && ready, report: value => events?.onStall?.(value), reload: () => {
    const video = player.video, at = video.currentTime;
    if (restoring) video.removeEventListener("loadedmetadata", restoring);
    restoring = () => { restoring = null; video.currentTime = at; };
    video.addEventListener("loadedmetadata", restoring, { once: true });
    ready = false; notify("loading");
    video.load();
    void video.play().catch(() => undefined);
  } });
  /** 窄窗口和长时长优先留出时钟的空间，额外的浏览操作按实际控件宽度收进设置。 */
  const squeezeLevels = ["art-squeeze-thumbnail", "art-squeeze-1", "art-squeeze-2", "art-squeeze-3"];
  const fitControls = () => {
    if (destroyed) return;
    const bar = frame.querySelector<HTMLElement>(".art-controls");
    if (!bar) return;
    const overflowing = () => {
      const limit = bar.getBoundingClientRect().right + 1;
      return [...bar.querySelectorAll<HTMLElement>(".art-control")].some(node => node.offsetParent && node.getBoundingClientRect().right > limit);
    };
    frame.classList.remove(...squeezeLevels);
    for (const level of squeezeLevels) {
      if (level === "art-squeeze-thumbnail" && !saveThumbnail) continue;
      if (!overflowing()) break;
      frame.classList.add(level);
    }
  };
  // ArtPlayer 默认只监听浏览器窗口；弹窗拖动改变容器尺寸时也要更新比例与控件布局。
  const observer = new ResizeObserver(() => { measure(); player.emit("resize"); fitControls(); });
  observer.observe(container);
  // 原生全屏时放大的是播放器本身，容器尺寸不变，所以也要观察播放器。
  observer.observe(frame);
  // 字幕状态文本和控件本身可以独立于播放器宽度变化。
  observer.observe(captionControl);
  updateProgress();
  /** 上一个／下一个紧跟播放键，播放列表在设置前，播放模式放进设置菜单；只有一个文件时都不显示。 */
  const refreshNavigation = () => {
    if (destroyed) return;
    const nav = navigation?.();
    const multiple = Boolean(nav && nav.count > 1);
    const control = (name: string, option: Record<string, unknown> | null) => {
      // 开关列表与切片时复用按钮，关闭列表后已经归还的焦点不会因重建而丢失。
      const existing = container.querySelector<HTMLElement>(`.art-control-${name}`);
      if (option && !existing) player.controls.add({ name, ...option });
      else if (!option && existing) player.controls.remove(name);
    };
    control("previous", multiple ? { position: "left", index: 11, html: GLYPHS.previous, tooltip: "上一个（←）", click: () => navigation?.()?.onPrevious(), mounted: keyboardSetting } : null);
    control("next", multiple ? { position: "left", index: 12, html: GLYPHS.next, tooltip: "下一个（→）", click: () => navigation?.()?.onNext(), mounted: keyboardSetting } : null);
    control("playlist", multiple && nav?.onPlaylist ? { position: "right", index: 25, html: GLYPHS.list, tooltip: "播放列表",
      click: () => navigation?.()?.onPlaylist?.(), mounted: keyboardSetting } : null);
    for (const name of ["previous", "next", "playlist"]) {
      const element = container.querySelector<HTMLElement>(`.art-control-${name}`);
      if (element) { element.tabIndex = 0; element.setAttribute("role", "button"); element.setAttribute("aria-label", name === "previous" ? "上一个" : name === "next" ? "下一个" : "播放列表"); element.setAttribute("aria-keyshortcuts", name === "previous" ? "ArrowLeft" : name === "next" ? "ArrowRight" : "O"); }
    }
    const playlistButton = container.querySelector<HTMLElement>(".art-control-playlist");
    if (nav && playlistButton) {
      playlistButton.setAttribute("aria-label", `播放列表（${nav.index + 1}/${nav.count}）`);
      playlistButton.setAttribute("aria-expanded", String(Boolean(nav.playlistOpen)));
    }
    if (multiple && nav?.mode && nav.onMode) {
      const current = MODE_LABELS.find(([value]) => value === nav.mode) ?? MODE_LABELS[0];
      const item = { name: "mode", html: "播放模式", icon: GLYPHS.mode, tooltip: current[1], width: 180,
        selector: MODE_LABELS.map(([value, label]) => ({ html: label, value, default: value === current[0] })),
        onSelect: (option: { value?: Mode; html: string }) => { if (option.value) navigation?.()?.onMode?.(option.value); return option.html; } };
      if (player.setting.find("mode")) player.setting.update(item); else player.setting.add(item);
    } else if (player.setting.find("mode")) player.setting.remove("mode");
    if (multiple && nav?.onPlaylist) {
      if (!player.setting.find("playlist-action")) player.setting.add({ name: "playlist-action", html: "播放列表", icon: GLYPHS.list, mounted: keyboardSetting, onClick: () => {
        closeSettings(); navigation?.()?.onPlaylist?.();
        return "";
      } });
    } else if (player.setting.find("playlist-action")) player.setting.remove("playlist-action");
    fitControls();
  };
  return {
    captionControl,
    refreshNavigation,
    /** 队列在预览窗口内，退出视频画面全屏即可；元数据窗口在外层，需要同时退出预览窗口全屏。 */
    leaveFullscreen: async (scope?: "player") => {
      const web = player.fullscreenWeb;
      if (web) player.fullscreenWeb = false;
      const fullscreen = document.fullscreenElement;
      const native = Boolean(fullscreen && (frame.contains(fullscreen) || (scope !== "player" && fullscreen.contains(frame))));
      if (native) await document.exitFullscreen();
      return web || native;
    },
    /** 控制条与播放设置共用保存动作，避免重复写入，换片后不再显示上一段视频的结果。 */
    setThumbnailAction: (save: ((video: HTMLVideoElement, rotation: number) => Promise<void>) | null) => {
      saveThumbnail = save;
      if (destroyed) return;
      if (!save) {
        if (player.setting.find("thumbnail")) {
          player.setting.remove("thumbnail");
          player.controls.remove("thumbnail");
          fitControls();
        }
        return;
      }
      if (player.setting.find("thumbnail")) { thumbnailState(); return; }
      const click = async () => {
        if (thumbnailBusy || !saveThumbnail || !frameReady()) return "";
        const current = sourceVersion;
        thumbnailBusy = true;
        thumbnailState();
        if (player.setting.show) closeSettings();
        player.notice.show = "正在保存封面…";
        try {
          await saveThumbnail(player.video, rotation);
          if (!destroyed && current === sourceVersion) player.notice.show = "已将当前画面设为封面";
        } catch (reason) {
          if (!destroyed && current === sourceVersion) player.notice.show = reason instanceof Error ? reason.message : "封面保存失败，请重试";
        } finally {
          thumbnailBusy = false;
          if (!destroyed) thumbnailState();
        }
        return "";
      };
      player.controls.add({ name: "thumbnail", position: "right", index: 24, html: GLYPHS.thumbnail,
        tooltip: thumbnailLabel, mounted: keyboardSetting, click });
      player.setting.add({ name: "thumbnail", icon: GLYPHS.thumbnail, html: thumbnailLabel,
        mounted: (element: HTMLElement) => { keyboardSetting(element); thumbnailState(); }, onClick: click });
      thumbnailState();
      fitControls();
    },
    /** 原生媒体元素：预览界面据此估算缓冲速度。 */
    media: () => player.video,
    play: () => player.play(),
    pause: () => player.pause(),
    isPlaying: () => !player.video.paused,
    seek: (time: number) => { player.video.currentTime = time; updateProgress(); },
    seekBy: (seconds: number) => { seekBy(player.video, seconds); updateProgress(); },
    /** 由上层按文件记住的角度设置；换文件时上层会再次调用，引擎自己不重置。 */
    setRotation: (degrees: number) => {
      const next = normalizeRotation(degrees);
      if (destroyed || next === rotation) return;
      rotation = next; applyRotation(); player.emit("resize");
    },
    adjustVolume: (delta: number) => {
      player.volume = Math.max(0, Math.min(1, player.video.volume + delta));
      if (player.volume > 0) player.muted = false;
    },
    toggleMute: () => { toggleMute(); player.notice.show = player.muted ? "已静音" : "取消静音"; },
    /** 调整播放速度（0.25×–3×），返回新速度；ArtPlayer 的设置菜单与这里共用同一个值。 */
    adjustRate: (delta: number) => {
      const rate = Math.round(Math.max(0.25, Math.min(3, player.playbackRate + delta)) * 100) / 100;
      player.playbackRate = rate; player.notice.show = `播放速度 ${rate}×`;
      return rate;
    },
    /** 字幕按钮、设置菜单与播放快捷键共享偏移，换片时归零。 */
    shiftCaptions: (seconds: number) => setCaptionOffset(captionOffset + seconds),
    resetCaptionOffset: () => setCaptionOffset(0),
    /** 暂停时逐帧前进或后退（按 30 帧／秒估算）。 */
    step: (direction: 1 | -1) => {
      if (!player.video.paused) player.pause();
      seekBy(player.video, direction / 30); updateProgress();
    },
    setSource: (nextUrl: string, _name: string, nextCover?: string, nextSize?: { width: number; height: number }) => {
      sourceVersion++; stall.reset(true);
      if (restoring) { player.video.removeEventListener("loadedmetadata", restoring); restoring = null; }
      currentUrl = nextUrl; seekPreview.reset();
      player.pause(); ready = false; notify("loading");
      container.style.removeProperty("--preview-video-ratio"); lastSize = null;
      player.poster = nextCover ?? ""; player.url = nextUrl; player.subtitleOffset = 0;
      if (captionOffset) player.emit("subtitleOffset", 0);
      // 换源后立即重置原生媒体和控件，不能等新文件的 timeupdate 来清掉旧时间与缓冲条。
      player.video.load(); player.currentTime = 0;
      thumbnailState();
      player.emit("setBar", "played", 0); player.emit("setBar", "loaded", 0);
      const time = container.querySelector(".art-control-time");
      if (time) time.textContent = "00:00 / 00:00";
      events?.onPlaying(false); events?.onProgress?.({ currentTime: 0, duration: 0 });
      setCover(nextCover, nextSize);
    },
    notice: (message: string) => { if (!destroyed) player.notice.show = message; },
    setSubtitle: (source: string | null, type: "srt" | "vtt" = "vtt") => {
      frame.classList.remove("has-active-subtitle");
      const current = ++version;
      switching = switching.catch(() => {}).then(async () => {
        if (destroyed || current !== version) return;
        if (!source) {
          player.subtitle.show = false;
          if (subtitleUrl) { URL.revokeObjectURL(subtitleUrl); subtitleUrl = null; }
          return;
        }
        const next = URL.createObjectURL(new Blob([source], { type: "text/plain;charset=utf-8" }));
        try {
          await player.subtitle.switch(next, { type, escape: true });
          if (!destroyed && current === version) {
            player.subtitle.show = true;
            frame.classList.add("has-active-subtitle");
          }
          else if (!destroyed) player.subtitle.show = false;
        } finally {
          if (subtitleUrl) URL.revokeObjectURL(subtitleUrl);
          subtitleUrl = next;
          if (destroyed) { URL.revokeObjectURL(next); subtitleUrl = null; }
        }
      });
      return switching;
    },
    destroy: () => {
      stopMaximized?.();
      destroyed = true; version++; seekPreview.destroy(); observer.disconnect(); document.removeEventListener("keydown", exitWebScreen, true);
      window.removeEventListener("pointerdown", pressed, true); container.removeEventListener("click", dismiss, true); stall.stop();
      if (cover) { cover.onload = null; cover.src = ""; }
      player.destroy(); container.style.removeProperty("--preview-video-ratio");
      if (subtitleUrl) URL.revokeObjectURL(subtitleUrl);
    },
  };
}

/** 鼠标拖动只预览，松开时再让主视频解码目标帧。触屏沿用播放器原有手势。 */
function attachSeekPreview(player: Artplayer, getUrl: () => string, getRotation: () => number) {
  const bar = player.template.$progress;
  const noop = { reset: () => {}, destroy: () => {} };
  if (!window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return noop;
  const box = document.createElement("div");
  box.className = "art-seek-preview"; box.hidden = true; box.setAttribute("aria-hidden", "true");
  const canvas = document.createElement("canvas");
  box.append(canvas);
  bar.append(box);
  let probe: HTMLVideoElement | null = null, broken = false;
  let timer: number | undefined, pending: number | null = null;
  const WIDTH = 176;
  const draw = () => {
    if (!probe || !probe.videoWidth) return;
    const rotation = getRotation(), quarter = rotation % 180 !== 0;
    const ratio = probe.videoHeight / probe.videoWidth, height = Math.round(WIDTH * (quarter ? 1 / ratio : ratio));
    canvas.width = WIDTH * 2; canvas.height = Math.min(height, WIDTH * 2) * 2;
    const g = canvas.getContext("2d");
    if (!g) return;
    g.save(); g.translate(canvas.width / 2, canvas.height / 2); g.rotate(rotation * Math.PI / 180);
    const w = quarter ? canvas.height : canvas.width, h = quarter ? canvas.width : canvas.height;
    g.drawImage(probe, -w / 2, -h / 2, w, h); g.restore();
    box.classList.add("is-ready");
  };
  const seek = (time: number) => {
    if (!probe) {
      probe = document.createElement("video");
      probe.muted = true; probe.preload = "metadata"; probe.playsInline = true; probe.src = getUrl();
      probe.onseeked = () => {
        if (box.hidden || timer !== undefined) return;
        if (pending !== null) { const next = pending; pending = null; seek(next); }
        else draw();
      };
      probe.onerror = () => { broken = true; box.hidden = true; };
    }
    if (probe.seeking) { pending = time; return; }
    probe.currentTime = time;
  };
  const position = (event: MouseEvent) => {
    const rect = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / (rect.width || 1)));
  };
  const move = (event: MouseEvent) => {
    const duration = mediaProgress(player.video).duration;
    if (!duration) return;
    const ratio = position(event);
    if (dragging) bar.style.setProperty("--seek-position", `${ratio * 100}%`);
    if (broken) return;
    const width = bar.clientWidth;
    box.hidden = false;
    const half = WIDTH / 2;
    box.style.left = `${Math.min(width - half, Math.max(half, ratio * width))}px`;
    // 快速掠过或连续拖动时，避免第二个解码器与主视频争抢磁盘和解码资源。
    window.clearTimeout(timer); pending = null;
    timer = window.setTimeout(() => { timer = undefined; seek(ratio * duration); }, 100);
  };
  const leave = () => { window.clearTimeout(timer); pending = null; box.hidden = true; box.classList.remove("is-ready"); };
  let dragging = false, moved = false;
  const cancel = () => {
    dragging = false;
    bar.classList.remove("is-scrubbing"); bar.style.removeProperty("--seek-position");
    document.removeEventListener("mousemove", drag);
    document.removeEventListener("mouseup", finish);
    leave();
  };
  const drag = (event: MouseEvent) => {
    if (!(event.buttons & 1)) { cancel(); return; }
    moved = true;
    move(event);
  };
  const skipClick = (event: MouseEvent) => event.stopImmediatePropagation();
  const finish = (event: MouseEvent) => {
    if (event.button !== 0) return;
    cancel();
    if (!moved) return; // 普通单击仍交给播放器。
    // 在进度条外松手时可能没有 click，不能吞掉下次点击。
    bar.addEventListener("click", skipClick, { capture: true, once: true, signal });
    window.setTimeout(() => bar.removeEventListener("click", skipClick, true), 0);
    const duration = mediaProgress(player.video).duration;
    if (duration) player.seek = position(event) * duration;
  };
  const listeners = new AbortController();
  const { signal } = listeners;
  // 在 ArtPlayer 设置内部拖动标志前接管鼠标，避免每次 mousemove 和末尾 click 重复跳转。
  bar.addEventListener("mousedown", event => {
    if (event.button !== 0 || !mediaProgress(player.video).duration) return;
    event.stopImmediatePropagation();
    dragging = true; moved = false; bar.classList.add("is-scrubbing");
    move(event);
    document.addEventListener("mousemove", drag);
    document.addEventListener("mouseup", finish);
  }, { capture: true, signal });
  bar.addEventListener("mousemove", event => { if (!dragging) move(event); }, { signal });
  bar.addEventListener("mouseleave", leave, { signal });
  window.addEventListener("blur", cancel, { signal });
  const reset = () => {
    cancel(); broken = false;
    if (probe) {
      probe.onseeked = probe.onerror = null;
      probe.removeAttribute("src"); probe.load(); probe = null;
    }
  };
  return { reset, destroy: () => { reset(); listeners.abort(); box.remove(); } };
}
