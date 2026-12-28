/** 状态栏里的索引进度：把智能索引的运行状态换成一句短说明。只有纯函数，读取在 status-bar.tsx。 */
export type IndexProgress = { busy?: boolean; mode?: string; message?: string; policy?: unknown;
  /** 当前阶段的进度，与 built（完整核对过一次）一样，旧外壳没有。 */
  work?: { done: number; total: number }; /** 正在读的长文档的页数，beta.81 起。 */ reading?: { done: number; total: number }; built?: boolean;
  progress?: { scanned: number; trial?: boolean } };
export type IndexActivity = { label: string; section: "index" | "knowledge"; warning?: boolean };

export function indexActivity(s: IndexProgress): IndexActivity | null {
  if (!s.policy) return null;
  // 其他暂停原因（用电池、播放视频、等待联网）会自己恢复，不提醒；空间不足要用户处理。
  if (!s.busy) return s.message?.startsWith("空间不足") ? { label: "索引空间不足", section: "index", warning: true } : null;
  const { done = 0, total = 0 } = s.work ?? {}, scanned = s.progress?.scanned ?? 0;
  // 总量是上一次的数量，文件变多时会超过；没做完之前不显示 100%。
  const percent = total > 0 ? ` ${Math.min(99, Math.floor(done / total * 100))}%` : "";
  if (s.mode === "meaning") return { label: `更新知识库${percent}`, section: "knowledge" };
  if (s.reading?.total) return { label: `读取长文档 ${s.reading.done.toLocaleString()} / ${s.reading.total.toLocaleString()} 页`, section: "index" };
  if (s.mode === "delta") return { label: "更新索引", section: "index" };
  const name = s.progress?.trial ? "试跑索引" : s.built === false ? "建立索引" : "核对索引";
  return { label: name + (percent || (scanned ? ` ${scanned.toLocaleString()} 项` : "")), section: "index" };
}
