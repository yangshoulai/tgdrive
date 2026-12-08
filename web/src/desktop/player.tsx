/**
 * 桌面端的音乐播放（docs/desktop-client-design.md §4.5、§5.5）。
 * 播放器沿用网页的预览窗口（播放列表、模式、歌词、连播与系统媒体控制都在里面）：
 * 展开时是「正在播放」，最小化后在桌面样式里停靠为窗口底部的播放条（styles/40-player.css）。
 * 这里只把播放状态接到菜单栏：上报当前曲目，执行菜单栏发回的播放控制。
 */
import { useEffect } from "react";
import { NOW_PLAYING_EVENT, currentNowPlaying, mediaAction, type NowPlaying } from "../media-session";
import { onNativeCommand, reportNowPlaying } from "./native";

export function usePlayerBridge() {
  useEffect(() => {
    const report = (value: NowPlaying | null) => reportNowPlaying(value && { title: value.title, artist: value.artist, playing: value.playing, canNavigate: value.canNavigate });
    const changed = (event: Event) => report((event as CustomEvent<NowPlaying | null>).detail);
    window.addEventListener(NOW_PLAYING_EVENT, changed);
    report(currentNowPlaying());
    const stop = onNativeCommand(command => {
      if (command === "player:toggle") mediaAction(currentNowPlaying()?.playing ? "pause" : "play");
      else if (command === "player:next") mediaAction("nexttrack");
      else if (command === "player:previous") mediaAction("previoustrack");
    });
    return () => { window.removeEventListener(NOW_PLAYING_EVENT, changed); stop(); reportNowPlaying(null); };
  }, []);
}
