/**
 * 应用外壳的原生接口（desktop/src/preload.cts 暴露的 window.tesseraDesktop）。
 * 只在 web/src/desktop/ 内使用；按 version 做特性检测，兼容较旧的应用外壳（docs/desktop-client-design.md §7.5）。
 * 在普通浏览器里打开 /desktop/ 时没有外壳，各函数退回网页行为，便于调试界面。
 */
export type NativeMenuEntry = { id: string; label: string; enabled?: boolean; checked?: boolean } | { separator: true };

type Bridge = {
  version: number;
  platform: string;
  pathForFile: (file: File) => string;
  biometric: (reason: string) => Promise<{ ok: boolean; reason?: string }>;
  connect: { get: () => Promise<{ server: string | null }>; open: () => Promise<void> };
  accent?: () => Promise<string | null>;
  onAccent?: (listener: (color: string | null) => void) => () => void;
  contextMenu?: (items: NativeMenuEntry[]) => Promise<string | null>;
  onCommand?: (listener: (command: string) => void) => () => void;
  openOnServer?: (path: string) => Promise<void>;
  notify?: (value: { title: string; body?: string; command?: string }) => Promise<boolean>;
};

const bridge = (window as unknown as { tesseraDesktop?: Bridge }).tesseraDesktop;

export const isDesktopShell = Boolean(bridge);
export const platform: "mac" | "win" | "other" = bridge?.platform === "darwin" ? "mac" : bridge?.platform === "win32" ? "win" : /Mac/.test(navigator.platform) ? "mac" : "other";
export const isMac = platform === "mac";
/** 快捷键提示按平台显示：macOS「⌘K」，其他系统「Ctrl K」。 */
export const keyHint = (key: string) => isMac ? `⌘${key}` : `Ctrl ${key}`;

/** 服务器的真实地址（不是 tessera.localhost），用于助手的客户端环境与外部链接。 */
export async function serverOrigin(): Promise<string | null> {
  try { return (await bridge?.connect.get())?.server ?? null; } catch { return null; }
}

export function openServerSettings() { void bridge?.connect.open(); }

/** 在系统浏览器中打开服务器上的页面（网页端、文档、分享页、管理后台）。 */
export function openOnServer(path: string) {
  if (bridge?.openOnServer) void bridge.openOnServer(path);
  else window.open(path, "_blank", "noopener");
}

/** 原生右键菜单；没有外壳时返回 null，由调用方退回网页菜单。 */
export function nativeMenu(items: NativeMenuEntry[]): Promise<string | null> | null {
  return bridge?.contextMenu ? bridge.contextMenu(items) : null;
}

export function onNativeCommand(listener: (command: string) => void) {
  return bridge?.onCommand?.(listener) ?? (() => undefined);
}

/** 强调色跟随系统：写到根元素的内联样式上，优先于网页令牌里按配色定义的 --accent。 */
export function followSystemAccent() {
  const apply = (color: string | null) => {
    const root = document.documentElement.style;
    if (color) { root.setProperty("--accent", color); root.setProperty("--focus", color); } else { root.removeProperty("--accent"); root.removeProperty("--focus"); }
  };
  void bridge?.accent?.().then(apply).catch(() => undefined);
  return bridge?.onAccent?.(apply) ?? (() => undefined);
}

/** 明暗跟随系统（M4 在设置窗口加「外观」选项）。 */
export function followSystemTheme() {
  const query = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => { document.documentElement.dataset.theme = query.matches ? "dark" : "light"; };
  apply();
  query.addEventListener("change", apply);
  return () => query.removeEventListener("change", apply);
}

/** 窗口不在前台时发系统通知；窗口在前台时不打扰（页面里已经能看到状态）。command 是点击后执行的菜单命令。 */
export function notifyInBackground(title: string, body: string, command?: string) {
  if (document.hasFocus() && !document.hidden) return;
  void bridge?.notify?.({ title, body, command }).catch(() => undefined);
}
