/** 应用菜单，以及把菜单命令交给对应的窗口。 */
import { app, BrowserWindow, Menu } from "electron";
import { type AppConfig } from "../config.js";
import { DIAGNOSE_URL, DESKTOP_URL, CONNECT_URL } from "./paths.js";
import type { createMusic } from "../windows/music.js";
import type { createSettings } from "../windows/settings.js";
import type { PlaybackOwner } from "./tray.js";

/** 由 main.ts 提供；可变状态经存取器读到最新值。 */
export type AppMenuContext = {
  readonly config: AppConfig;
  readonly win: BrowserWindow | null;
  readonly playbackOwner: PlaybackOwner | null;
  readonly openConnection: (parent?: BrowserWindow | null) => void;
  readonly music: ReturnType<typeof createMusic>;
  readonly settings: ReturnType<typeof createSettings>;
  readonly checkUpdatesFromMenu: () => Promise<void>;
  readonly saveDiagnostics: () => Promise<void>;
  readonly isDesktopPath: (pathname: string) => boolean;
};

export function createAppMenu(ctx: AppMenuContext) {

  /** 菜单栏命令交给桌面界面处理（preload 的 onCommand）；当前不在桌面界面时忽略。 */
  function command(id: string) {
    if (ctx.playbackOwner === "music" && ctx.music.window() && (id === "player:toggle" || id === "player:previous" || id === "player:next")) {
      ctx.music.control({ action: id.slice("player:".length) });
      return;
    }
    const contents = ctx.win?.webContents;
    if (contents && ctx.isDesktopPath(new URL(contents.getURL() || "about:blank").pathname)) contents.send("shell:command", id);
  }

  function buildMenu() {
    const isMac = process.platform === "darwin";
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(isMac ? [{ label: app.name, submenu: [
        { role: "about" as const }, { label: "检查更新…", click: () => void ctx.checkUpdatesFromMenu() }, { type: "separator" as const },
        { label: "设置", accelerator: "CmdOrCtrl+,", click: () => ctx.settings.open() }, { type: "separator" as const },
        { role: "services" as const }, { type: "separator" as const },
        { role: "hide" as const }, { role: "hideOthers" as const }, { role: "unhide" as const }, { type: "separator" as const }, { role: "quit" as const },
      ] }] : []),
      // 页面自己处理的快捷键（⌘T、⌘[、⌘]、Alt+←→）：Windows 只显示不注册；macOS 由页面先处理（preventDefault 后菜单不再执行），
      // 页面跳过的情况（焦点在输入框等）落到菜单，由页面的命令处理按同样条件忽略。
      { label: "文件", submenu: [
        { label: "新建标签页", accelerator: "CmdOrCtrl+T", registerAccelerator: false, click: () => command("tab:new") },
        { label: "新建文件夹", accelerator: "CmdOrCtrl+Shift+N", click: () => command("file:new-folder") },
        { type: "separator" },
        { label: "上传文件…", accelerator: "CmdOrCtrl+U", click: () => command("file:upload") },
        { label: "上传文件夹…", click: () => command("file:upload-folder") },
        { type: "separator" },
        { label: "关闭窗口", accelerator: "CmdOrCtrl+W", click: (_item, focused) => {
          if (focused instanceof BrowserWindow) focused.close();
        } },
        { type: "separator" },
        { label: "服务器连接", click: () => ctx.openConnection(ctx.win) },
        ...(isMac ? [] : [{ label: "设置", accelerator: "Ctrl+,", click: () => ctx.settings.open() }]),
        ...(isMac ? [] : [{ type: "separator" as const }, { role: "quit" as const }]),
      ] },
      { role: "editMenu" },
      { label: "显示", submenu: [
        { label: "列表", accelerator: "CmdOrCtrl+1", click: () => command("view:list") },
        { label: "网格", accelerator: "CmdOrCtrl+2", click: () => command("view:grid") },
        { type: "separator" },
        { label: "刷新", accelerator: "CmdOrCtrl+R", click: () => command("view:refresh") },
        { type: "separator" },
        { label: "显示或隐藏侧栏", accelerator: "Alt+CmdOrCtrl+S", click: () => command("view:sidebar") },
        { type: "separator" },
        { label: "文件助手", accelerator: "CmdOrCtrl+J", click: () => command("toggle:assistant") },
        { type: "separator" },
        // ⌘R 用来刷新当前列表；重新载入整个界面改用 ⇧⌘R。
        // 开发者工具只在开发运行时出现；安装版排查问题用「帮助 → 导出诊断信息」。
        { role: "reload", label: "重新载入界面", accelerator: "Shift+CmdOrCtrl+R" }, ...(app.isPackaged ? [] : [{ role: "toggleDevTools" as const }]),
        { type: "separator" }, { role: "togglefullscreen" },
      ] },
      { label: "前往", submenu: [
        { label: "后退", accelerator: isMac ? "Cmd+[" : "Alt+Left", registerAccelerator: false, click: () => command("history:back") },
        { label: "前进", accelerator: isMac ? "Cmd+]" : "Alt+Right", registerAccelerator: false, click: () => command("history:forward") },
        { label: "上一级", click: () => command("go:up") },
        { type: "separator" },
        { label: "全部文件", accelerator: "CmdOrCtrl+Shift+F", click: () => command("go:files") },
        { label: "最近", accelerator: "CmdOrCtrl+Shift+E", click: () => command("go:recent") },
        { label: "收藏", click: () => command("go:starred") },
        { label: "回收站", click: () => command("go:trash") },
        { label: "私密空间", accelerator: "CmdOrCtrl+Shift+L", click: () => command("go:private") },
        { type: "separator" },
        { label: "传输", click: () => command("go:uploads") },
        { label: "下载任务", click: () => command("go:downloads") },
        { label: "本机存储", click: () => command("go:storage") },
        { type: "separator" },
        { label: "搜索", accelerator: "CmdOrCtrl+K", click: () => command("search") },
      ] },
      { label: "控制", submenu: [
        { label: "播放／暂停", click: () => command("player:toggle") },
        { label: "上一首", click: () => command("player:previous") },
        { label: "下一首", click: () => command("player:next") },
      ] },
      { label: "窗口", role: "windowMenu", submenu: [
        { role: "minimize" }, { role: "zoom" },
        // 视频播放窗口常用：置顶后切到其他应用时仍然可见。
        { id: "always-on-top", label: "保持在最前面", type: "checkbox", click: (item, window) => { if (window instanceof BrowserWindow) window.setAlwaysOnTop(item.checked); } },
        { type: "separator" }, { role: "front" },
      ] },
      { role: "help", submenu: [
        { label: "帮助与关于", click: () => ctx.settings.open("advanced") },
        ...(isMac ? [] : [{ label: "检查更新…", click: () => void ctx.checkUpdatesFromMenu() }]),
        { label: "导出诊断信息…", click: () => void ctx.saveDiagnostics() },
        { label: "设备诊断", click: () => void ctx.win?.loadURL(DIAGNOSE_URL) },
        { label: "返回 Tessera", click: () => void ctx.win?.loadURL(ctx.config.server ? DESKTOP_URL : CONNECT_URL) },
      ] },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    // 勾选状态跟随当前窗口。
    app.on("browser-window-focus", (_event, window) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById("always-on-top");
      if (item) item.checked = window.isAlwaysOnTop();
    });
  }

  return {
    command,
    buildMenu,
  };
}
