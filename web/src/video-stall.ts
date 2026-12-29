/**
 * 视频「进度在走、画面和声音都停了」的检测（docs/agents/media.md）。Chromium 的解码或渲染偶尔会停在这种状态，不报错也不进入缓冲。
 * 每秒取一次样：时间在前进、页面在正常绘制，却一帧都没有送到画面，持续几秒才算。
 * 画面很久不变的录屏、低帧率视频声音仍在解码，不会误判；没有声音的视频无法区分，只在「有新解码的帧却没显示」时处理。
 */
export type StallSample = {
  time: number;
  /** 累计解码的帧数与音频字节数。 */
  frames: number; audio: number;
  /** 上次取样之后：有没有新画面送到屏幕、页面有没有绘制。 */
  presented: boolean; painted: boolean;
};
/** 连续这么多次取样都不正常才处理。 */
export const STALL_SAMPLES = 4;
/** 原地跳转后这么多秒还没有画面，改为重新加载。 */
const RESUME_SECONDS = 8;
/** 恢复后正常播放这么多次取样，之前的处理次数清零。 */
const HEALTHY_SAMPLES = 60;

export type StallAction = "seek" | "reload" | "failed" | "recovered";

export function createStallDetector() {
  let last: StallSample | null = null, frozen = 0, healthy = 0, attempts = 0, unresolved = false;
  // 先原地跳转一次（重置解码），不行再重新加载；仍不行就停手，避免反复闪动。
  const next = (): StallAction | null => {
    frozen = 0; healthy = 0; last = null; attempts++; unresolved = true;
    return attempts === 1 ? "seek" : attempts <= 3 ? "reload" : attempts === 4 ? "failed" : null;
  };
  return {
    /** 暂停、跳转、缓冲、页面不可见时调用：从头取样。换文件时 fresh 为 true。 */
    reset(fresh = false) { last = null; frozen = 0; healthy = 0; if (fresh) { attempts = 0; unresolved = false; } },
    /** 恢复动作自己迟迟没有完成（一直停在跳转中）：直接进入下一步。 */
    escalate: next,
    push(sample: StallSample): StallAction | null {
      const previous = last; last = sample;
      if (!previous) return null;
      if (sample.time - previous.time < .1 || !sample.painted) { frozen = 0; return null; }
      const decoded = sample.frames - previous.frames;
      const silent = previous.audio > 0 && sample.audio === previous.audio && decoded === 0;
      if (sample.presented || !silent && decoded < 5) {
        frozen = 0;
        if (!sample.presented || !attempts) return null;
        healthy++;
        if (healthy >= HEALTHY_SAMPLES) attempts = 0;
        if (healthy >= 3 && unresolved) { unresolved = false; return "recovered"; }
        return null;
      }
      healthy = 0;
      return ++frozen < STALL_SAMPLES ? null : next();
    },
  };
}

export type StallReport = { action: StallAction; detail: string };
type Counted = HTMLVideoElement & { webkitAudioDecodedByteCount?: number; remote?: { state?: string } };

/** 只用于 Chromium：其他浏览器投屏、原生全屏时不通知新画面，会误判。返回停止函数。 */
export function watchStall(video: HTMLVideoElement, options: { active: () => boolean; reload: () => void; report: (value: StallReport) => void }) {
  if (!("userAgentData" in navigator) || !video.requestVideoFrameCallback || !video.getVideoPlaybackQuality) return { reset: () => undefined, stop: () => undefined };
  const media = video as Counted, detector = createStallDetector();
  let presented = false, painted = false, frame = 0, paint = 0;
  /** 自己发起的跳转还没有完成的秒数；不在恢复中时为 null。 */
  let resuming: number | null = null;
  const marks = { seek: 0, visible: 0, start: 0 };
  const since = (at: number) => at ? Math.round((performance.now() - at) / 1000) : -1;
  const describe = () => {
    const quality = video.getVideoPlaybackQuality(), time = video.currentTime;
    let ahead = 0;
    for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= time + .25 && time <= video.buffered.end(i)) ahead = video.buffered.end(i) - time;
    return `t=${Math.round(time)} dur=${Math.round(video.duration) || 0} rate=${video.playbackRate} rs=${video.readyState} ns=${video.networkState} ahead=${Math.round(ahead)} `
      + `frames=${quality.totalVideoFrames} drop=${quality.droppedVideoFrames} audio=${media.webkitAudioDecodedByteCount ?? -1} size=${video.videoWidth}x${video.videoHeight} `
      + `play=${since(marks.start)} seek=${since(marks.seek)} visible=${since(marks.visible)}`;
  };
  const arm = () => {
    presented = painted = false;
    video.cancelVideoFrameCallback(frame); cancelAnimationFrame(paint);
    frame = video.requestVideoFrameCallback(() => { presented = true; });
    paint = requestAnimationFrame(() => { painted = true; });
  };
  const reset = (fresh = false) => { detector.reset(fresh); arm(); };
  const seeking = () => { marks.seek = performance.now(); reset(); };
  const playing = () => { marks.start = performance.now(); reset(); };
  const visibility = () => { if (!document.hidden) marks.visible = performance.now(); reset(); };
  const waiting = () => reset();
  const act = (action: StallAction | null) => {
    resuming = null;
    if (!action) return;
    options.report({ action, detail: describe() });
    if (action === "seek") { resuming = 0; video.currentTime = video.currentTime; } // eslint-disable-line no-self-assign
    else if (action === "reload") options.reload();
  };
  const timer = window.setInterval(() => {
    if (video.paused) { resuming = null; return; }
    if (resuming !== null && (video.seeking || video.readyState < 3) && options.active()) {
      if (++resuming >= RESUME_SECONDS) act(detector.escalate());
      return;
    }
    resuming = null;
    if (video.ended || video.seeking || video.readyState < 3 || document.hidden || document.pictureInPictureElement === video
      || media.remote?.state === "connected" || !options.active()) { reset(); return; }
    act(detector.push({ time: video.currentTime, frames: video.getVideoPlaybackQuality().totalVideoFrames, audio: media.webkitAudioDecodedByteCount ?? 0, presented, painted }));
    arm();
  }, 1000);
  video.addEventListener("seeking", seeking); video.addEventListener("play", playing); video.addEventListener("waiting", waiting);
  document.addEventListener("visibilitychange", visibility);
  return { reset, stop: () => {
    window.clearInterval(timer); video.cancelVideoFrameCallback(frame); cancelAnimationFrame(paint);
    video.removeEventListener("seeking", seeking); video.removeEventListener("play", playing); video.removeEventListener("waiting", waiting);
    document.removeEventListener("visibilitychange", visibility);
  } };
}
