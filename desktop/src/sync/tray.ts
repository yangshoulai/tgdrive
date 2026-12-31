// 托盘里的「文件夹同步」菜单（docs/folder-sync-design.md §12）：平时合并成一行，需要处理的文件夹单独列在第一层并写明原因。
// 确认大量删除、处理冲突和移除不放在这里，只跳到主窗口，避免误点。
import path from "node:path";
import type { MenuItemConstructorOptions } from "electron";
import type { PairView } from "./host.js";

export type SyncMenuActions = {
  now: (id: string | null) => void;
  pause: (id: string | null, paused: boolean) => void;
  reveal: (id: string) => void;
  /** 打开主窗口的同步页；带编号时打开那个文件夹的详情。 */ open: (id?: string) => void;
};

const offline = (view: PairView) => view.status === "stopped" && view.reason === "offline";
export const needsAttention = (view: PairView) => view.status === "attention" || view.status === "stopped" && !offline(view);

/** 需要处理的原因，直接写在菜单第一层。 */
function trouble(view: PairView): string {
  const held = (view.held?.local ?? 0) + (view.held?.remote ?? 0);
  if (view.status === "stopped") return "已停下";
  return [view.conflicts ? `${view.conflicts} 个冲突` : "", held ? `${held} 个删除待确认` : "", view.issues ? `${view.issues} 个文件未同步` : ""].filter(Boolean).join("，") || "需要处理";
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

/** 合并行里的状态：全部正常时写数量，不为每个文件夹重复一遍「已同步」。不带进度数字：菜单只在文字变化时重建，数字一直变会打断打开着的菜单。 */
function calm(views: PairView[]): string {
  const synced = views.filter(view => view.status === "synced").length;
  return synced === views.length ? `${synced} 个已同步` : summary(views);
}

/** 需要处理的文件夹列在第一层，点击直接打开它的详情；其余合并成一行，只展开一层（再为每个文件夹各开一层会变成三层，连续悬停时容易收起）。
 *  views 为 null 表示同步还没启动（未联网登录）。 */
export function syncMenu(views: PairView[] | null, act: SyncMenuActions): MenuItemConstructorOptions[] {
  const line: MenuItemConstructorOptions = { type: "separator" };
  if (!views) return [{ label: `文件夹同步（${summary(views)}）`, enabled: false }];
  if (!views.length) return [{ label: "添加同步文件夹", click: () => act.open() }];
  const attention = views.filter(needsAttention), rest = views.filter(view => !needsAttention(view));
  const active = views.some(view => view.status !== "paused");
  return [
    ...attention.map((view): MenuItemConstructorOptions => ({ label: `${label(folderName(view))} · ${trouble(view)}`, click: () => act.open(view.id) })),
    { label: rest.length ? `文件夹同步（${calm(rest)}）` : "文件夹同步", submenu: [
      ...views.map((view): MenuItemConstructorOptions => ({ label: `打开「${label(folderName(view))}」`, click: () => act.reveal(view.id) })),
      line,
      { label: "立即检查", enabled: active, click: () => act.now(null) },
      { label: active ? "暂停同步" : "继续同步", click: () => act.pause(null, active) },
      line,
      { label: "查看文件夹同步", click: () => act.open() },
    ] },
  ];
}

/** 菜单里看得见的内容；没有变化时不重建菜单。 */
export function syncMenuKey(views: PairView[] | null): string {
  return JSON.stringify(views?.map(view => [view.id, view.local, view.remote, view.status, view.reason, view.conflicts, view.issues, view.held]) ?? null);
}
