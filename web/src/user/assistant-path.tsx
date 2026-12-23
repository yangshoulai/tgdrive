/** 对话里的文件引用（docs/assistant-design.md §47.4）：消息里的 @ 引用、回复里的路径、输入框的胶囊、已保存的图片共用同一份操作。
 * 点击文件弹出「打开／在文件夹中显示／复制路径」，点击文件夹直接打开；右键总是弹出菜单。 */
import { createContext, useContext, useState, type MouseEvent, type ReactNode } from "react";
import { ContextMenu, copyText, type MenuItem } from "../ui";

export type PathActions = {
  /** 打开文件（预览）。 */
  open: (path: string) => void;
  /** 打开文件夹；文件则打开所在文件夹并选中。全页对话里不提供（会离开对话）。 */
  locate?: (path: string) => void;
  /** 宿主补充的操作（桌面端：用本机应用打开）。 */
  extra?: (path: string) => MenuItem[];
};
export const PathOpenContext = createContext<PathActions | null>(null);

export const pathIsFolder = (path: string) => path.endsWith("/") || !/\.[^/.]{1,12}$/.test(path.split("/").at(-1) ?? "");

export function pathMenu(path: string, actions: PathActions, folder = pathIsFolder(path)): MenuItem[] {
  const { open, locate, extra } = actions;
  return [
    ...(folder ? locate ? [{ label: "打开文件夹", icon: "folder" as const, onSelect: () => locate(path.endsWith("/") ? path : path + "/") }] : []
      : [{ label: "打开", icon: "eye" as const, onSelect: () => open(path) },
        ...(locate ? [{ label: "在文件夹中显示", icon: "folder" as const, onSelect: () => locate(path) }] : []), ...(extra?.(path) ?? [])]),
    { label: "复制路径", icon: "copy", onSelect: () => void copyText(path, "已复制路径") },
  ];
}

/** 可点击的路径。没有可用操作时（如历史预览）按普通文字显示。 */
export function PathChip({ path, className, title, children }: { path: string; className: string; title?: string; children: ReactNode }) {
  const actions = useContext(PathOpenContext);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const folder = pathIsFolder(path);
  if (!actions || folder && !actions.locate) return <span className={className} title={title ?? path}>{children}</span>;
  const name = path.replace(/\/$/, "").split("/").at(-1) || "/";
  const show = (event: MouseEvent<HTMLElement>, pointer: boolean) => {
    event.preventDefault(); event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu(pointer ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom + 4 });
  };
  return <>
    <button type="button" className={className} title={title ?? path} aria-haspopup={folder ? undefined : "menu"}
      onClick={event => folder ? actions.locate!(path.endsWith("/") ? path : path + "/") : show(event, false)} onContextMenu={event => show(event, true)}>{children}</button>
    {menu && <ContextMenu label={`${name} 的操作`} {...menu} items={pathMenu(path, actions, folder)} onClose={() => setMenu(null)} />}
  </>;
}
