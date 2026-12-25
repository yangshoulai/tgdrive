/** 命令面板的命令类型与全局快捷键；面板本身按需加载。 */
import { useEffect } from "react";
import { IS_MAC, type IconName } from "../ui";


export type Command = { id: string; label: string; group: string; icon: IconName; run: () => void; hint?: string; keywords?: string };

/** 全局快捷键：⌘K／Ctrl+K 切换面板。输入法组合中、或已有其他对话框在最上层时不打开。 */
export function useCommandPaletteShortcut(enabled: boolean, toggle: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(IS_MAC ? event.metaKey : event.ctrlKey)) return;
      if (event.key.toLowerCase() !== "k") return;
      if (!document.querySelector(".command-palette") && document.querySelector(".modal-backdrop:not(.is-minimized), .sidebar[aria-modal='true']")) return;
      event.preventDefault();
      if (!event.repeat) toggle();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [enabled, toggle]);
}
