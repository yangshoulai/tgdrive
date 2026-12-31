/** 字幕翻译的全部任务：进度、停下的原因与继续，完成后直接打开影片。网页从任务中心打开，桌面端从状态栏的「活动」打开。 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { Badge, Button, EmptyState, LoadingState, Modal, Notice, Progress, formatDateTime } from "../ui";
import { usePreview } from "./preview-host";
import { forgetSubtitleJob, isActive, preferSubtitle, trackSubtitleJob, useSubtitleJobs } from "./subtitle-jobs";

const STATUS = { queued: "排队中", running: "翻译中", completed: "已完成", failed: "已停下", cancelled: "已取消" };
const ORDER = { running: 0, queued: 1, failed: 2, completed: 3, cancelled: 4 };

export function SubtitleJobsDialog({ onClose }: { onClose: () => void }) {
  const live = useSubtitleJobs(), preview = usePreview();
  const [history, setHistory] = useState<api.SubtitleJob[] | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState("");
  useEffect(() => { api.subtitleJobs().then(setHistory, reason => { setHistory([]); setError(api.errorMessage(reason, "翻译任务读取失败，请稍后重试")); }); }, []);
  // 进行中的以轮询结果为准，其余来自打开时读取的记录。
  const seen = new Set(live.map(job => job.id));
  const jobs = [...live, ...(history ?? []).filter(job => !seen.has(job.id) && !isActive(job))].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updated_at - a.updated_at);

  async function act(job: api.SubtitleJob, run: () => Promise<void>) {
    setBusy(job.id); setError("");
    try { await run(); } catch (reason) { setError(api.errorMessage(reason, "操作没有完成，请重试")); } finally { setBusy(""); }
  }
  const drop = (job: api.SubtitleJob) => act(job, async () => {
    await api.controlSubtitleJob(job.id, "cancel");
    setHistory(list => list && list.filter(item => item.id !== job.id)); forgetSubtitleJob(job.id);
  });
  const open = (job: api.SubtitleJob) => act(job, async () => {
    const file = await api.fileInfo(job.path!);
    preferSubtitle(file.key, job.result);
    onClose();
    preview.open({ file, url: api.contentUrl(file.key), downloadUrl: api.contentUrl(file.key, true), assetUrl: key => api.contentUrl(key), playlistFiles: [file], anyFolder: true,
      poster: api.fileThumbnail(file, "poster"), grid: api.fileThumbnail(file, "grid"), thumbnail: api.fileThumbnail(file) });
  });

  return <Modal title="字幕翻译" description="翻译在服务器上依次进行，可以关闭窗口。" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <div className="form">
      {error && <Notice tone="danger">{error}</Notice>}
      {history === null && !jobs.length ? <LoadingState label="正在读取…" inline /> : !jobs.length ? !error && <EmptyState compact icon="film" title="没有翻译任务" description="播放影片时，在字幕菜单里选择「翻译字幕」。" />
        : <ul className="subtitle-jobs">{jobs.map(job => {
          const name = job.path ? baseName(job.path) : "影片已移走或删除", percent = job.total ? Math.floor(job.done / job.total * 100) : 0;
          return <li key={job.id}>
            <span className="name-stack"><strong className="cell-truncate" title={job.path ?? undefined}>{name}</strong>
              <small className="cell-truncate">{job.path && parentPath(job.path) ? `/${parentPath(job.path)}` : "/"}</small></span>
            <Badge dot tone={job.status === "completed" ? "success" : job.status === "failed" ? "warning" : job.status === "running" ? "accent" : undefined}>{STATUS[job.status]}</Badge>
            <span className="subtitle-job-actions">
              {job.status === "failed" && job.path && <Button size="sm" loading={busy === job.id} onClick={() => void act(job, async () => trackSubtitleJob(await api.controlSubtitleJob(job.id, "resume")))}>继续</Button>}
              {job.status === "completed" && job.path && <Button size="sm" loading={busy === job.id} onClick={() => void open(job)}>打开影片</Button>}
              {job.status !== "completed" && <Button size="sm" variant="ghost" disabled={busy === job.id} aria-label={`${isActive(job) ? "取消翻译" : "放弃"} ${name}`} onClick={() => void drop(job)}>{isActive(job) ? "取消" : "放弃"}</Button>}
            </span>
            {job.status === "running" && <Progress value={percent} label={`${name} 的翻译进度 ${percent}%`} />}
            <small className={`subtitle-job-note${job.status === "failed" ? " tone-warning" : " muted"}`}>{job.status === "failed" ? `${job.error ?? "翻译没有完成"}（已完成 ${job.done}／${job.total} 条）`
              : job.status === "completed" ? `${formatDateTime(job.updated_at)}${job.missed ? `，${job.missed} 条没有译出，保留了原文` : ""}`
                : job.status === "queued" ? `共 ${job.total} 条` : `${job.done}／${job.total} 条`}</small>
          </li>;
        })}</ul>}
    </div>
  </Modal>;
}
