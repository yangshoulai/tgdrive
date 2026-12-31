import { useState, type RefObject } from "react";
import { ContextMenu, toast, type IconName, type MenuItem } from "../ui";
import { isDesktopShell, nativeMenu, platform, type NativeMenuEntry } from "./native";

// 与侧栏同一概念用同一个图标：分享用地球（同「我的分享」与分享状态），私密空间用锁。
const fileMenuIcons: Record<string, IconName> = {
  "external-direct": "link", "external-markdown": "copy",
  batch: "edit", versions: "copy", history: "restore", duplicates: "search", "new-tab": "newTab",
  open: "eye", "open-app": "external", "show-folder": "folder", download: "download", "download-to": "folder",
  "local:keep": "hardDrive", "local:release": "pin", "local:remove": "cloud", rename: "edit", move: "move",
  "edit-info": "image", "edit-image": "crop", compress: "archive", extract: "box", info: "info", star: "star",
  unstar: "star", pin: "pin", unpin: "pin", playlist: "playlist", library: "book", share: "globe", public: "globe",
  unpublic: "lock", "copy-link": "link", private: "lock", ask: "sparkle", trash: "trash", "new-folder": "folderPlus", refresh: "refresh",
  where: "folder", manage: "settings", copy: "link", direct: "copy", browser: "external", revoke: "x",
  show: "folder", app: "folder", reveal: "folder", toggle: "hardDrive", remove: "x", cancel: "x", pause: "pause",
  resume: "play", retry: "refresh", discard: "trash", close: "x", upload: "upload", detail: "info", preview: "eye",
  stop: "pause", now: "download", diagnose: "pulse", restart: "refresh", edit: "edit", delete: "trash",
  "copy-source": "link", "open-source": "external", "copy-error": "copy", auto: "hardDrive", all: "trash",
  completed: "trash", failed: "trash", "share-menu": "globe", "local-menu": "hardDrive", "more-menu": "more", "link-menu": "link",
  similar: "image", related: "copy", redo: "refresh", "index-folder": "search", "index-similar": "image", knowledge: "graduation",
  restore: "restore", purge: "trash", empty: "trash",
};
const shortcuts: Record<string, Record<string, string>> = {
  files: { open: "Enter", rename: "F2", trash: "Delete" },
  shared: { manage: "Enter", copy: "Ctrl+C", revoke: "Delete" },
  task: {}, cleanup: {}, knowledge: {},
  trash: { restore: "Enter", purge: "Delete" },
};
/** macOS 原生菜单里显示的快捷键（与各页面的键盘处理一致，只作提示）。 */
const macKeys: Record<string, Record<string, string>> = {
  files: { open: "CmdOrCtrl+Down", rename: "Enter", trash: "CmdOrCtrl+Backspace" },
  shared: { manage: "Enter", copy: "CmdOrCtrl+C", revoke: "CmdOrCtrl+Backspace" },
  task: {}, cleanup: {}, knowledge: {},
  trash: { restore: "Enter", purge: "CmdOrCtrl+Backspace" },
};
const labels = { files: "文件操作", shared: "分享操作", trash: "回收站操作", task: "任务操作", cleanup: "清理选项", knowledge: "文件操作" };
const destructive = new Set(["trash", "purge", "empty", "revoke", "cancel", "remove", "close", "discard", "delete", "all"]);
type FileMenu = { trigger?: HTMLElement; insetTop: number; x: number; y: number; target?: string; items: MenuItem[] };

type MenuAnchor = { trigger?: HTMLElement; target?: string; rowId?: string | null; point?: { x: number; y: number } };

/** 文件列表、分享、回收站和任务表共用定位、键盘提示和焦点恢复。操作及权限由各页面决定。 */
export function useFileMenu(surface: RefObject<HTMLElement>, page: keyof typeof labels) {
  const [menu, setMenu] = useState<FileMenu | null>(null);
  const [native, setNative] = useState(false);
  function show(items: NativeMenuEntry[], choose: (id: string) => void, { target, rowId, point, trigger }: MenuAnchor) {
    // Windows 的文件菜单留在工作区，避免等待主进程和系统弹窗。各端共用同一组操作与权限。
    if (platform !== "win" && isDesktopShell) {
      const keyed = (list: NativeMenuEntry[]): NativeMenuEntry[] => list.map(item => "separator" in item ? item
        : item.submenu ? { ...item, submenu: keyed(item.submenu) }
        : macKeys[page][item.id] && item.enabled !== false ? { ...item, accelerator: macKeys[page][item.id] } : item);
      const result = nativeMenu(platform === "mac" ? keyed(items) : items);
      if (result) {
        setNative(true);
        void result.then(id => { if (surface.current && id) choose(id); }).catch(() => toast.error("无法打开文件菜单")).finally(() => setNative(false));
        return;
      }
    }
    const row = rowId && document.getElementById(rowId);
    const origin = trigger || row || undefined;
    const anchor = !point ? (origin ?? surface.current)?.getBoundingClientRect() : undefined;
    const insetTop = document.querySelector(".dk-toolbar")?.getBoundingClientRect().bottom ?? 0;
    const convert = (list: NativeMenuEntry[]): MenuItem[] => {
      const actions: MenuItem[] = [];
      let divider = false;
      for (const item of list) {
        if ("separator" in item) { divider = true; continue; }
        actions.push({
          label: item.label, icon: fileMenuIcons[item.id] ?? "file", disabled: item.enabled === false, danger: destructive.has(item.id),
          divider, shortcut: platform === "win" && item.enabled !== false ? shortcuts[page][item.id] : undefined,
          onSelect: () => choose(item.id), ...(item.submenu ? { children: convert(item.submenu) } : {}),
        });
        divider = false;
      }
      return actions;
    };
    const actions = convert(items);
    setMenu({ trigger: origin, insetTop, x: point?.x ?? (anchor?.left ?? 0) + 36, y: point?.y ?? (anchor?.top ?? 0) + 24,
      target, items: actions });
  }
  const popup = menu && <ContextMenu label={labels[page]} className="dk-file-menu" beside insetTop={menu.insetTop} scrollAnchor={menu.trigger}
    items={menu.items} x={menu.x} y={menu.y} onClose={() => {
      setMenu(null);
      (menu.trigger?.isConnected && menu.trigger.tabIndex >= 0 ? menu.trigger : surface.current)?.focus({ preventScroll: true });
    }} />;
  return { show, popup, /** 菜单正开着（含系统原生菜单）。 */ open: native || !!menu, target: menu?.target, reset: () => setMenu(null) };
}
