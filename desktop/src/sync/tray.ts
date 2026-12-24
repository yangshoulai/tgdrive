// 托盘里的「文件夹同步」菜单（docs/folder-sync-design.md §12）：看状态、立即检查、暂停。
// 确认大量删除、处理冲突和移除不放在这里，只跳到主窗口，避免误点。
import path from "node:path";
import type { MenuItemConstructorOptions } from "electron";
import type { PairView } from "./host.js";

export type SyncMenuActions = {
  now: (id: string | null) => void;
  pause: (id: string | null, paused: boolean) => void;
  reveal: (id: string) => void;
  /** 打开主窗口的同步页；带编号时打开那个文件夹的详情。 */ open: (id?: string) => void;
  openCloud: (remote: string) => void;
};

const offline = (view: PairView) => view.status === "stopped" && view.reason === "offline";
export const needsAttention = (view: PairView) => view.status === "attention" || view.status === "stopped" && !offline(view);

/** 不带进度数字：菜单只在文字变化时重建，数字一直变会打断打开着的菜单。 */
function state(view: PairView): string {
  switch (view.status) {
    case "paused": return "已暂停";
    case "checking": return "正在检查";
    case "syncing": return "正在同步";
    case "waiting": return "等待文件停止变化";
    case "synced": return "已同步";
    case "attention": return "需要处理";
    case "stopped": return offline(view) ? "连不上服务器" : "已停下";
  }
}
/** 文件夹名里的 & 在菜单里是快捷键标记，要写两遍。 */
const label = (text: string) => { const chars = [...text]; return (chars.length > 40 ? chars.slice(0, 39).join("") + "…" : text).replaceAll("&", "&&"); };
const folderName = (view: PairView) => path.basename(view.local) || view.local;

function summary(views: PairView[] | null): string {
  if (!views) return "等待联网登录";
  const count = (test: (view: PairView) => boolean) => views.filter(test).length, attention = count(needsAttention), running = count(view => view.status === "syncing");
  if (attention) return `${attention} 个需要处理`;
  if (running) return `正在同步 ${running} 个`;
  if (views.every(view => view.status === "paused")) return "已暂停";
  if (views.some(offline)) return "连不上服务器";
  if (views.some(view => view.status === "checking")) return "正在检查";
  return views.some(view => view.status === "waiting") ? "等待文件停止变化" : "已同步";
}

/** 图标的提示文字只在需要留意时提到同步。 */
export function syncHint(views: PairView[] | null): string {
  return views?.some(view => needsAttention(view) || view.status === "syncing") ? `文件夹同步：${summary(views)}` : "";
}

/** 直接列在托盘菜单第一层（最多 5 个文件夹），每个文件夹只展开一层：放进「文件夹同步」子菜单会变成三层，连续悬停时容易收起。
 *  views 为 null 表示同步还没启动（未联网登录）。 */
export function syncMenu(views: PairView[] | null, act: SyncMenuActions): MenuItemConstructorOptions[] {
  const line: MenuItemConstructorOptions = { type: "separator" };
  if (!views) return [{ label: `文件夹同步：${summary(views)}`, enabled: false }];
  if (!views.length) return [{ label: "添加同步文件夹", click: () => act.open() }];
  const active = views.some(view => view.status !== "paused");
  return [
    { label: `文件夹同步：${summary(views)}`, enabled: false },
    ...views.map((view): MenuItemConstructorOptions => {
      const paused = view.status === "paused", attention = needsAttention(view), reason = view.status === "stopped" && !offline(view) ? view.message : null;
      return { label: `${label(folderName(view))} — ${state(view)}`, submenu: [
        ...(reason ? [{ label: label(reason), enabled: false }] : []),
        { label: attention ? "查看并处理" : "查看详情", click: () => act.open(view.id) },
        line,
        ...(paused ? [] : [{ label: "立即检查", click: () => act.now(view.id) }]),
        { label: paused ? "继续同步" : "暂停", click: () => act.pause(view.id, !paused) },
        line,
        { label: "打开本机文件夹", click: () => act.reveal(view.id) },
        { label: "打开云端文件夹", click: () => act.openCloud(view.remote) },
      ] };
    }),
    ...(views.length > 1 ? [{ label: "全部文件夹", submenu: [
      { label: "立即检查", enabled: active, click: () => act.now(null) },
      { label: active ? "暂停" : "继续同步", click: () => act.pause(null, active) },
      line,
      { label: "打开同步", click: () => act.open() },
    ] }] : []),
  ];
}

/** 菜单里看得见的内容；没有变化时不重建菜单。 */
export function syncMenuKey(views: PairView[] | null): string {
  return JSON.stringify(views?.map(view => [view.id, view.local, view.remote, view.status, view.reason, view.message]) ?? null);
}
