import type { StorageUsage } from "../api";
import { Icon, formatBytes, type IconName } from "../ui";
import { rootLabel } from "./root-label";

/** 两端共用云端分组。各自的本机副本另列，不参与云端配额和占比。 */
export function CloudUsageBreakdown({ detail, showFree = false }: { detail: StorageUsage; showFree?: boolean }) {
  type Row = [string, IconName, number];
  const groups: { label: string; hint: string; rows: Row[] }[] = [
    { label: "用户数据", hint: "你保存的文件", rows: [[rootLabel(), "folder", detail.files], ["回收站", "trash", detail.trash], ["私密空间", "lock", detail.private]] },
    { label: "系统数据", hint: "封面、歌词、字幕与文件助手对话附件", rows: [["封面", "image", detail.thumbnails ?? 0], ["媒体元数据", "fileText", detail.media ?? 0], ["助手附件", "paperclip", detail.assistant]] },
  ];
  const total = groups.reduce((sum, group) => sum + group.rows.reduce((value, row) => value + row[2], 0), 0);
  const free = showFree ? Math.max(0, (detail.quota_bytes ?? 0) - total) : 0;
  return <>
    {total + free > 0 && <div className="storage-split" aria-hidden="true">
      {groups.map((group, index) => {
        const size = group.rows.reduce((value, row) => value + row[2], 0);
        return size > 0 ? <span key={group.label} className={`is-${index ? "system" : "user"}`} style={{ flexGrow: size }} /> : null;
      })}
      {free > 0 && <span className="is-free" style={{ flexGrow: free }} />}
    </div>}
    {groups.map((group, index) => <section key={group.label} className="storage-group" title={group.hint}>
      <h4><i className={`storage-dot is-${index ? "system" : "user"}`} aria-hidden="true" /><span>{group.label}</span><strong>{formatBytes(group.rows.reduce((value, row) => value + row[2], 0))}</strong></h4>
      <ul>{group.rows.map(([label, icon, size]) => <li key={label}><Icon name={icon} size={12} /><span>{label}</span><strong>{formatBytes(size)}</strong></li>)}</ul>
    </section>)}
  </>;
}
