/** 状态栏：当前页面的项目数，以及按需出现的活动、播放、网速与本机占用。 */
import { Icon, Menu, formatBytes, type IconName } from "../ui";
import type { Entry, FolderStats } from "./file-entries";
import { StoreStatus } from "./local";
import { reconnect } from "./native";
import type { Section } from "./places";
import { WorkspacePlayer } from "./player";
import { ResourceStatus, TransferSpeed } from "./resource-status";

export type Activity = { id: string; label: string; icon: IconName; open: () => void; warning?: boolean };

export function statusText(stats: FolderStats, selection: Entry[]) {
  if (stats.loading && !stats.count) return stats.reading ? `正在读取目录，已读取 ${stats.reading} 项…` : "正在读取…";
  const total = stats.filtered === undefined ? `${stats.complete ? "" : "已载入 "}${stats.count} 个项目`
    : `已筛选 ${stats.filtered} / ${stats.count} 项`;
  if (!selection.length) return total;
  const bytes = selection.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.file.size : entry.size ?? 0), 0);
  return `${total}，已选 ${selection.length} 个（${formatBytes(bytes)}）`;
}

export function StatusBar({ status, online, activities, usage, onNavigate }: {
  status: string; online: boolean; activities: Activity[]; usage: Parameters<typeof StoreStatus>[0]["usage"]; onNavigate: (section: Section) => void;
}) {
  return <footer className="dk-status">
    <span>{status}</span>
    <span className={`dk-status-end${activities.length > 3 ? " has-many" : ""}`}>
      {!online && <button type="button" className="is-offline" onClick={reconnect} title="连不上服务器，点击重试"><Icon name="cloudOff" size={12} />离线</button>}
      {activities.map(item => <button type="button" key={item.id} className={`dk-status-activity${item.warning ? " is-offline" : ""}`} onClick={item.open}>
        <Icon name={item.warning ? "alert" : item.icon} size={12} />{item.label}</button>)}
      {!!activities.length && <Menu label="活动状态" className={`dk-status-menu${activities.some(item => item.warning) ? " is-offline" : ""}`} above
        items={activities.map(item => ({ label: item.label, icon: item.warning ? "alert" : item.icon, onSelect: item.open }))}>
        <Icon name={activities.some(item => item.warning) ? "alert" : "clock"} size={12} />活动
      </Menu>}
      <WorkspacePlayer />
      <TransferSpeed onOpen={() => onNavigate("uploads")} />
      <ResourceStatus />
      <StoreStatus usage={usage} onOpen={() => onNavigate("storage")} />
    </span>
  </footer>;
}
