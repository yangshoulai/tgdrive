import { useEffect, useRef } from "react";

/** 这次 Esc 是否该由列表用来取消选择。 */
export function escapeClears(event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing" | "repeat" | "target">, page: Pick<Document, "querySelector">) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat) return false;
  if ((event.target as HTMLElement | null)?.closest?.("input:not([type=checkbox]), textarea, select, [contenteditable=true]")) return false;
  return !page.querySelector(".modal-backdrop:not(.is-minimized), .menu, .command-palette");
}

/** 有选中项时按 Esc 取消选择。点过行或勾选框后焦点可能在页面上任何地方，所以在 document 上监听。
 * 让行：输入框（清空搜索等）、输入法组字、打开着的弹窗、菜单与命令面板（由它们自己关闭）；
 * 文件助手在 window 捕获阶段先处理，打开时先关助手。 */
export function useEscapeSelection(active: boolean, clear: () => void) {
  const latest = useRef(clear);
  latest.current = clear;
  useEffect(() => {
    if (!active) return;
    const handler = (event: KeyboardEvent) => {
      if (!escapeClears(event, document)) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [active]);
}
