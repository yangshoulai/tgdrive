/** 菜单栏／系统托盘：正在播放、传输概况与快捷操作。 */
import { app, BrowserWindow, Menu, nativeImage, screen, Tray, type MenuItemConstructorOptions } from "electron";
import path from "node:path";
import { type AppConfig } from "../config.js";
import { SyncClient } from "../sync/client.js";
import type { PairView } from "../sync/host.js";
import { syncHint } from "../sync/tray.js";
import { type TransferActivity } from "../transfers.js";
import { ImageHost } from "../image-host.js";
import { MainLog } from "../diagnostics.js";
import { here } from "./paths.js";
import type { createVideo } from "../windows/video.js";
import type { createMusic } from "../windows/music.js";
import type { createSettings } from "../windows/settings.js";

export type NowPlaying = { title: string; artist: string; playing: boolean; canNavigate: boolean; muted?: boolean; failed?: boolean; audio?: boolean };
export type PlaybackOwner = "workspace" | "music";
/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type StatusItemContext = {
  readonly log: MainLog;
  readonly config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly syncClient: SyncClient | null;
  readonly syncViews: PairView[];
  readonly syncTrayMenu: () => Electron.MenuItemConstructorOptions[];
  readonly syncLimits: () => { upload: number; download: number; yielding: boolean; };
  readonly imageHost: ImageHost | null;
  readonly showWindow: () => void;
  quitting: boolean;
  readonly videoWindow: ReturnType<typeof createVideo>;
  readonly music: ReturnType<typeof createMusic>;
  readonly settings: ReturnType<typeof createSettings>;
  readonly command: (id: string) => void;
};

export function createStatusItem(ctx: StatusItemContext) {

  function createTray() {
    // macOS 菜单栏用单色模板图（随浅色、深色自动反色）；Windows 托盘不认模板图，用彩色应用标志。
    const windows = process.platform === "win32";
    const icon = nativeImage.createFromPath(path.join(here, "..", "assets", windows ? "tray-win.ico" : "trayTemplate.png"));
    if (!windows) icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip("Tessera");
    updateTray();
    // Windows 习惯单击托盘图标打开窗口；macOS 单击弹出菜单。
    if (windows) {
      tray.on("click", ctx.showWindow);
      tray.on("right-click", openTrayMenu);
    }
  }
  // Windows 设置常驻菜单后不再派发 right-click。由这里单独弹出，播放和更新进度变化不会替换打开中的菜单。
  let trayMenu: Menu | null = null;
  function openTrayMenu() {
    if (!tray || tray.isDestroyed() || ctx.quitting) return;
    const menu = trayMenu = buildTrayMenu();
    const point = screen.getCursorScreenPoint();
    let shown = false;
    menu.once("menu-will-show", () => { shown = true; });
    menu.once("menu-will-close", () => { if (trayMenu === menu) trayMenu = null; });
    tray.popUpContextMenu(menu, point);
    // 通知区交接前台窗口时，系统可能拒绝第一次显示。仅在完全没显示过时重试，用户取消后不能重新弹出。
    setTimeout(() => {
      if (shown || trayMenu !== menu || !tray || tray.isDestroyed() || ctx.quitting) return;
      ctx.log.write("warn", "托盘右键菜单未显示，重试一次");
      tray.popUpContextMenu(menu, point);
    }, 150);
  }
  const playbackByWindow: Record<PlaybackOwner, NowPlaying | null> = { workspace: null, music: null };
  let playbackOwner: PlaybackOwner | null = null;
  /** 正在看视频（是否让智能索引让路还要看是否联网，见 indexing/video-reads.ts）；只听音乐不算。旧界面不说明类型，工作区里的播放按视频处理。 */
  const watching = () => ctx.videoWindow.active() || !!playbackByWindow.workspace?.playing && !playbackByWindow.workspace.audio;
  const nowPlaying = () => playbackOwner && playbackByWindow[playbackOwner];
  // 菜单由最近开始播放的窗口接管。私密音乐仍在工作区内播放，切换来源时暂停另一处。
  function updatePlayback(owner: PlaybackOwner, next: NowPlaying | null) {
    const previous = playbackByWindow[owner], visible = nowPlaying();
    if (visible && next && previous && previous.title === next.title && previous.artist === next.artist &&
        previous.playing === next.playing && previous.canNavigate === next.canNavigate &&
        previous.muted === next.muted && previous.audio === next.audio && previous.failed === next.failed) return;
    playbackByWindow[owner] = next;
    const other = owner === "music" ? "workspace" : "music";
    if (next?.playing && !previous?.playing) {
      playbackOwner = owner;
      if (playbackByWindow[other]?.playing) {
        if (other === "music") ctx.music.control({ action: "pause" });
        else ctx.win?.webContents.send("shell:command", "player:pause");
      }
    } else if (!next && playbackOwner === owner) playbackOwner = playbackByWindow[other] ? other : null;
    else if (next && !playbackOwner) playbackOwner = owner;
    if (nowPlaying() !== visible) updateTray();
  }
  // 进行中的传输（§6「菜单栏」）：macOS 在图标旁显示 ↑上传 ↓下载 的数量，提示文字带速度，菜单第一组可打开对应页面。
  let transferActivity: TransferActivity | null = null;
  const transferCount = (state: TransferActivity | null) => state ? `${state.uploads}/${state.downloads}/${state.fetches}` : "";
  function updateTransferActivity(next: TransferActivity | null) {
    const idle = !next || !next.uploads && !next.downloads && !next.fetches;
    const previous = transferActivity;
    transferActivity = idle ? null : next;
    if (previous || transferActivity) ctx.syncClient?.limits(ctx.syncLimits());
    // 数量变化才重建菜单；只有速度变化时只刷新标题与提示，不打断打开中的菜单。
    if (transferCount(previous) !== transferCount(transferActivity)) updateTray();
    else refreshTrayLabels();
  }
  function rate(bytes: number) {
    if (bytes < 1024) return `${Math.round(bytes)} B/s`;
    const units = ["KB/s", "MB/s", "GB/s"];
    let value = bytes / 1024, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
  }
  function transferSummary(state: TransferActivity) {
    const parts = [];
    if (state.uploads) parts.push(`上传 ${state.uploads} 项${state.upload > 0 ? `（${rate(state.upload)}）` : ""}`);
    if (state.downloads) parts.push(`下载 ${state.downloads} 项${state.download > 0 && !state.fetches ? `（${rate(state.download)}）` : ""}`);
    if (state.fetches) parts.push(`下载任务 ${state.fetches} 个`);
    return parts.join(" · ");
  }
  function refreshTrayLabels() {
    if (!tray || tray.isDestroyed()) return;
    const playing = nowPlaying(), activity = transferActivity, sync = syncHint(ctx.syncClient ? ctx.syncViews : null);
    if (process.platform === "darwin") {
      const marks = [ctx.music.inTray() ? "♪" : "", activity?.uploads ? `↑${activity.uploads}` : "",
        activity && activity.downloads + activity.fetches ? `↓${activity.downloads + activity.fetches}` : ""].filter(Boolean);
      tray.setTitle(marks.join(" "));
    }
    const lines = ["Tessera", ...(playing ? [playing.title] : []), ...(activity ? [transferSummary(activity)] : []), ...(sync ? [sync] : [])];
    tray.setToolTip(lines.join(" · "));
  }
  function updateTray() {
    if (!tray || tray.isDestroyed()) return;
    refreshTrayLabels();
    if (process.platform !== "win32") tray.setContextMenu(buildTrayMenu());
  }
  function buildTrayMenu() {
    const playing = nowPlaying();
    const inTray = ctx.music.inTray();
    const owner = playbackOwner === "music" ? ctx.music.window() : null;
    const controlMusic = (action: "retry" | "toggleMute") => {
      if (owner && owner === ctx.music.window() && !owner.isDestroyed()) owner.webContents.send("music:control", { action });
    };
    const placement: MenuItemConstructorOptions[] = inTray ? [
      { label: "恢复播放器", click: ctx.music.show },
      { label: "放回主窗口", click: ctx.music.dock },
      { label: "关闭音乐播放器", click: ctx.music.close },
    ] : owner ? [
      { label: process.platform === "darwin" ? "移到菜单栏" : "移到系统托盘", click: ctx.music.moveToTray },
    ] : [];
    const player: MenuItemConstructorOptions[] = playing ? [
      { label: playing.artist ? `${playing.title} — ${playing.artist}` : playing.title, enabled: false },
      { label: playing.failed ? "重试播放" : playing.playing ? "暂停" : "播放", click: () => {
        if (playing.failed) controlMusic("retry");
        else ctx.command("player:toggle");
      } },
      { label: "上一首", enabled: playing.canNavigate, click: () => ctx.command("player:previous") },
      { label: "下一首", enabled: playing.canNavigate, click: () => ctx.command("player:next") },
      ...(owner && playing.muted !== undefined ? [{ label: playing.muted ? "取消静音" : "静音",
        click: () => controlMusic("toggleMute") }] : []),
    ] : [];
    const activity = transferActivity;
    const openSection = (id: string) => { ctx.showWindow(); ctx.command(id); };
    const transfersMenu: MenuItemConstructorOptions[] = activity ? [
      ...(activity.uploads || activity.downloads ? [{ label: `传输中：${[activity.uploads ? `上传 ${activity.uploads} 项` : "", activity.downloads ? `下载 ${activity.downloads} 项` : ""].filter(Boolean).join("，")}`,
        click: () => openSection("go:uploads") }] : []),
      ...(activity.fetches ? [{ label: `下载任务：${activity.fetches} 个进行中`, click: () => openSection("go:downloads") }] : []),
      { type: "separator" as const },
    ] : [];
    return Menu.buildFromTemplate([
      ...(ctx.config.general.folderSync ? [...ctx.syncTrayMenu(), { type: "separator" as const }] : []),
      ...transfersMenu,
      ...player,
      ...placement,
      ...(player.length || placement.length ? [{ type: "separator" as const }] : []),
      { label: "文件外链", submenu: [
        ...(ctx.imageHost?.menu() ?? [{ label: "最近复制", enabled: false }, { label: "登录后可记录图片和文件", enabled: false }]),
        { type: "separator" },
        { label: "打开文件外链设置", click: () => ctx.settings.open("image-host") },
      ] },
      { type: "separator" },
      { label: "打开 Tessera", click: ctx.showWindow },
      { label: "设置", click: () => ctx.settings.open() },
      { type: "separator" },
      { label: "退出 Tessera", click: () => { ctx.quitting = true; app.quit(); } },
    ]);
  }
  let tray: Tray | null = null;

  return {
    createTray,
    get playbackOwner() { return playbackOwner; },
    watching,
    nowPlaying,
    updatePlayback,
    get transferActivity() { return transferActivity; },
    updateTransferActivity,
    updateTray,
    get tray() { return tray; },
  };
}
