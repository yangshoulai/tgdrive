// 排序、计数和筛选都在同一份快照上完成，页面只接收当前页。
import { fileType } from "../engine/catalog.js";
import type { DownloadSummary } from "./downloads.js";
import type { UploadSummary } from "./uploads.js";

export type HistoryDownload = DownloadSummary & { browser?: boolean; resumable?: boolean; locked?: boolean };
type Row = HistoryDownload | UploadSummary;
export type HistoryQuery = {
  upload: boolean; page: number; size: number; query: string; type: string; group: string;
  sort: { key: string; desc: boolean } | null; unlocked: boolean;
};
export type HistoryPage = { page: number; total: number; rows: Row[]; retryable: number;
  counts: { all: number; active: number; attention: number; done: number } };

const collator = new Intl.Collator("zh-CN", { sensitivity: "base", numeric: true });
const rank = { active: 0, attention: 1, done: 2 };
const group = (r: Row) => r.status === "done" ? "done" : r.status === "paused" || r.status === "failed"
  || ("waitingAccess" in r && r.waitingAccess) ? "attention" : "active";
export function retryable(row: Row, unlocked: boolean) {
  if (row.status !== "failed") return false;
  if ("private" in row) return !row.waitingAccess && (!row.private || unlocked);
  return !row.browser || row.resumable === true;
}
export function historyPage(input: Row[], q: HistoryQuery): HistoryPage {
  const counts = { all: input.length, active: 0, attention: 0, done: 0 };
  const text = q.query.trim().toLowerCase();
  let failed = 0;
  const matches: Row[] = [];
  for (let row of input) {
    const category = group(row);
    counts[category]++;
    if (retryable(row, q.unlocked)) failed++;
    if (q.group !== "all" && q.group !== category) continue;
    if ("private" in row && row.private && !q.unlocked)
      row = { ...row, name: "私密上传任务", destination: ".tgdrive/private/", error: null };
    if (text && ![row.name, "path" in row ? row.path : row.destination, row.error].some(v => v?.toLowerCase().includes(text))) continue;
    if (q.type) {
      const folder = "kind" in row ? row.kind === "folder" : row.files > 1;
      if ((folder ? "folder" : fileType(row.name.toLowerCase())) !== q.type) continue;
    }
    matches.push(row);
  }
  const sort = q.sort;
  matches.sort((a, b) => {
    const order = sort?.key === "name" ? collator.compare(a.name, b.name) : sort?.key === "size" ? a.size - b.size :
      sort?.key === "time" ? a.created_at - b.created_at : rank[group(a)] - rank[group(b)];
    return (sort?.desc ? -order : order) || b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  const page = Math.min(q.page, Math.max(1, Math.ceil(matches.length / q.size)));
  return { page, total: matches.length, rows: matches.slice((page - 1) * q.size, page * q.size), counts, retryable: failed };
}
