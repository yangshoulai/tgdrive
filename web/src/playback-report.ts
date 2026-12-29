/** 视频播放异常的记录（桌面端写进诊断日志，网页端不设置）。不含文件名和路径，只有扩展名与播放器状态。 */
export type PlaybackReport = { action: string; ext: string; detail: string };
let reporter: ((report: PlaybackReport) => void) | null = null;
export function setPlaybackReporter(value: ((report: PlaybackReport) => void) | null) { reporter = value; }
export function reportPlayback(name: string, value: { action: string; detail: string }) {
  try { reporter?.({ action: value.action, ext: /\.([a-z0-9]{1,6})$/i.exec(name)?.[1]?.toLowerCase() ?? "", detail: value.detail }); } catch { /* 记录失败不影响播放 */ }
}
