// 与写队列共用 WAL。只读连接不初始化、不迁移，不读取源文件路径、分片位图和上传凭据。
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { Channel } from "../engine/channel.js";
import { historyPage, retryable, type HistoryDownload, type HistoryQuery } from "./history.js";
import type { UploadSummary } from "./uploads.js";

const db = new DatabaseSync(workerData, { readOnly: true });
// 每次请求只做一遍按父项分组，状态优先级与 DownloadQueue.summary、UploadQueue.summary 保持一致。
function read(upload: boolean) {
  const table = upload ? "uploads" : "downloads";
  const parent = upload ? "batch" : "parent";
  const totals = `WITH totals AS (
    SELECT ${parent} AS owner, COUNT(*) files, SUM(bytes) bytes, SUM(size) size,
      SUM(status='done') doneFiles, SUM(status='failed') failedFiles, MAX(CASE WHEN status='failed' THEN error END) failure,
      MAX(status='running') running, MAX(status='queued') queued, MAX(status='paused') paused
      ${upload ? ", SUM(instant) instantFiles, MAX(waiting) waitingAccess" : ""}
    FROM ${table} WHERE ${parent} IS NOT NULL GROUP BY ${parent}
  )`;
  const status = `WHEN t.running THEN 'running' WHEN t.queued THEN 'queued' WHEN t.paused THEN 'paused'
    WHEN t.failedFiles OR b.status='failed' THEN 'failed' ELSE 'done' END`;
  if (upload) {
    const rows = db.prepare(`${totals} SELECT b.id,b.name,b.destination,b.created_at,CASE ${status} AS status,
      COALESCE(t.files,0) files, COALESCE(t.bytes,0) bytes, COALESCE(t.size,0) size, COALESCE(t.doneFiles,0) doneFiles,
      COALESCE(t.failedFiles,0) failedFiles, COALESCE(t.instantFiles,0) instantFiles,t.waitingAccess,
      COALESCE(t.failure,b.error) error, 0 speed, NULL phase FROM upload_batches b LEFT JOIN totals t ON t.owner=b.id`).all();
    return rows.map(row => ({ ...row, private: String(row.destination).startsWith(".tgdrive/private/"),
      waitingAccess: Boolean(row.waitingAccess) })) as unknown as UploadSummary[];
  }
  const rows = db.prepare(`${totals} SELECT b.id,b.name,b.kind,b.purpose,b.path,b.target,b.created_at,b.updated_at,b.local,
    CASE WHEN b.kind='file' OR b.status='listing' OR (b.status='paused' AND t.files IS NULL) THEN b.status ${status} AS status,
    COALESCE(t.files,b.kind='file') files,COALESCE(t.doneFiles,b.kind='file' AND b.status='done') doneFiles,
    COALESCE(t.failedFiles,b.kind='file' AND b.status='failed') failedFiles,COALESCE(t.failure,b.error) error,
    COALESCE(t.size,b.size) size, COALESCE(t.bytes,b.bytes) bytes, 0 speed
    FROM downloads b LEFT JOIN totals t ON t.owner=b.id WHERE b.parent IS NULL AND b.purpose='save'`).all();
  return rows.map(row => ({ ...row, local: Boolean(row.local) })) as unknown as HistoryDownload[];
}

new Channel(parentPort!, (method, args) => {
  const [q, browser] = args as [HistoryQuery, HistoryDownload[]];
  if (method === "stats") {
    const count = (items: { status: string }[]) => {
      const totals: Record<string, number> = {};
      for (const item of items) totals[item.status] = (totals[item.status] ?? 0) + 1;
      return totals;
    };
    const fetches = Object.fromEntries(db.prepare("SELECT status,COUNT(*) AS n FROM fetches GROUP BY status").all().map(r => [String(r.status), Number(r.n)]));
    return { downloads: count([...read(false), ...browser]), uploads: count(read(true)), fetches };
  }
  const rows = [...read(q.upload), ...browser];
  if (method === "retry") return rows.filter(r => retryable(r, q.unlocked)).map(r => r.id);
  if (method === "clear") return rows.filter(r => r.status === "done").map(r => r.id);
  return historyPage(rows, q);
});
