/** 状态栏：当前页面的项目数，以及按需出现的活动、播放、网速与本机占用。 */
import { useEffect, useState } from "react";
import type { Session } from "../api";
import { Icon, Menu, formatBytes, type IconName } from "../ui";
import type { Entry, FolderStats } from "./file-entries";
import { indexActivity, type IndexActivity, type IndexProgress } from "./index-activity";
import { StoreStatus } from "./local";
import { onIndexReset, onIndexUpdated, reconnect, smartIndex } from "./native";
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

/** 索引与知识库的后台进度。放在状态栏里读取，进度变化时不重绘整个工作区。on 为假（开关关闭、离线、未解锁）时不发请求。 */
function useIndexActivity(session: Session, on: boolean) {
  const [activity, setActivity] = useState<IndexActivity | null>(null);
  const { csrf_token: csrf, bucket_id: bucket } = session;
  useEffect(() => {
    setActivity(null);
    if (!on || !smartIndex || !bucket) return;
    let alive = true, timer = 0, turn = 0, failures = 0, running = false;
    const read = async () => {
      window.clearTimeout(timer);
      if (!alive || document.hidden) return;
      const id = ++turn;
      let wait = 10_000;
      try {
        const next = indexActivity(await smartIndex!({ op: "status", csrf, bucket }) as IndexProgress);
        if (!alive || id !== turn) return;
        failures = 0;
        const busy = !!next && !next.warning;
        // 定期检查没有变化时一两秒就结束：连续两次都在运行才显示，避免一闪而过。
        if (!busy || running) setActivity(old => old?.label === next?.label ? old : next);
        running = busy;
        if (busy) wait = 1500;
      } catch {
        if (!alive || id !== turn) return;
        running = false; setActivity(null);
        wait = 10_000 * 2 ** Math.min(4, ++failures);
      }
      timer = window.setTimeout(read, wait);
    };
    const reset = () => { running = false; setActivity(null); void read(); };
    const wake = () => void read();
    void read();
    const updated = onIndexUpdated?.(wake), off = onIndexReset?.(reset);
    document.addEventListener("visibilitychange", wake);
    return () => { alive = false; window.clearTimeout(timer); updated?.(); off?.(); document.removeEventListener("visibilitychange", wake); };
  }, [on, csrf, bucket]);
  return activity;
}

export function StatusBar({ status, online, session, indexOn, activities: listed, usage, onNavigate }: {
  status: string; online: boolean; session: Session; indexOn: boolean; activities: Activity[]; usage: Parameters<typeof StoreStatus>[0]["usage"]; onNavigate: (section: Section) => void;
}) {
  const index = useIndexActivity(session, indexOn && online && !!session.unlocked);
  const activities: Activity[] = index ? [...listed, { id: "index", label: index.label, warning: index.warning,
    icon: index.section === "knowledge" ? "graduation" : "search", open: () => onNavigate(index.section) }] : listed;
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
