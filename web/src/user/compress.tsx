import { useState } from "react";
import * as api from "../api";
import { baseName, parentPath } from "../files";
import { Button, Field, KeyValue, Modal, Notice, Progress, Segmented, formatBytes } from "../ui";
import { archiveJobActive, openArchiveTasks, useArchiveJobTracking } from "./archive-job-tracking";
import { FolderPicker } from "./folders";
import { rootLabel } from "./root-label";

/** 压缩包默认名：单项用它自己的名字，多项用所在文件夹的名字。 */
export function compressName(keys: string[]) {
  if (keys.length === 1) return baseName(keys[0]).replace(/\.[^./]{1,10}$/, "") || "压缩包";
  const parent = parentPath(keys[0]);
  return (parent && parent !== api.PRIVATE_PREFIX ? baseName(parent) : "") || "压缩包";
}

/** 在线压缩：选中的文件与文件夹在服务器上边读边打包成 ZIP，直接保存到网盘，不经过本机。 */
export function CompressDialog({ keys, restart, onClose, onOpenFolder }: {
  keys: string[];
  restart?: { name: string; destination: string; compression: "deflate" | "store" };
  onClose: () => void;
  onOpenFolder?: (folder: string) => void;
}) {
  const parent = parentPath(keys[0]);
  const [name, setName] = useState(() => restart ? restart.name.replace(/\.zip$/i, "") : compressName(keys));
  const [place, setPlace] = useState<"here" | "other">(restart && restart.destination !== parent ? "other" : "here");
  const [other, setOther] = useState(restart?.destination ?? parent);
  const [otherReady, setOtherReady] = useState(place === "here");
  const [compression, setCompression] = useState<"deflate" | "store">(restart?.compression ?? "deflate");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const privateJob = api.isPrivatePath(keys[0]);
  const privateClass = restart && privateJob ? "private-dialog archive-task-private-dialog" : undefined;
  const tracker = useArchiveJobTracking(privateJob);
  const { job } = tracker;
  const destination = place === "here" ? parent : other;
  const close = () => {
    tracker.runInBackground(onOpenFolder);
    onClose();
  };
  const trimmed = name.trim().replace(/\.zip$/i, "");
  const nameError = !trimmed ? "请填写压缩包名称" : /[\\/]/.test(trimmed) ? "名称不能包含 / 或 \\" : new TextEncoder().encode(trimmed).length > 200 ? "名称太长" : "";
  async function start() {
    const scope = tracker.requestScope();
    if (!scope || busy || nameError || place === "other" && !otherReady) return;
    setBusy(true); setError("");
    try {
      const started = await api.compressFiles(keys, { name: `${trimmed}.zip`, destination, compression }, scope.signal);
      if (scope.valid()) tracker.update(started);
    } catch (reason) {
      if (scope.valid()) setError(api.errorMessage(reason, "无法开始压缩"));
    } finally { if (scope.valid()) setBusy(false); }
  }

  const viewTasks = () => { onClose(); openArchiveTasks(); };
  if (tracker.missing) return <Modal title="任务记录已失效" icon="archive" onClose={onClose} className={privateClass}
    footer={<><Button onClick={onClose}>关闭</Button><Button variant="primary" onClick={viewTasks}>查看任务</Button></>}>
    <p className="muted">可到任务中心查看仍保留的记录。</p>
  </Modal>;

  if (job) {
    const active = archiveJobActive(job);
    const percent = job.total_bytes ? job.done_bytes / job.total_bytes * 100 : 0;
    const interrupted = job.status === "interrupted";
    const title = job.status === "completed" ? "压缩完成" : job.status === "failed" ? "压缩失败" : job.status === "cancelled" ? "已取消压缩" : interrupted ? "压缩已中断" : "正在压缩";
    return <Modal title={title} icon="archive" description={baseName(job.archive)} onClose={close} dismissible={!active} className={privateClass}
      footer={active ? <><Button loading={tracker.cancelling} onClick={() => void tracker.cancel()}>取消压缩</Button><Button variant="primary" onClick={close}>后台运行</Button></>
        : <>{onOpenFolder && (job.status === "completed" || interrupted) && <Button onClick={() => { if (tracker.requestScope()) { onClose(); onOpenFolder(job.destination); } }}>{interrupted ? "检查保存位置" : "打开文件夹"}</Button>}
          <Button variant="primary" onClick={interrupted ? viewTasks : onClose}>{interrupted ? "查看任务" : "完成"}</Button></>}>
      <div className="extract-progress">
        {active && <Progress value={percent} label="压缩进度" />}
        {active && <p className="muted extract-current" title={job.current}>{tracker.cancelling ? "正在取消…" : job.status === "queued" ? "排队中…" : job.current ? `正在压缩 ${job.current}` : "正在准备…"}</p>}
        {interrupted ? <Notice tone="warning">这里显示最后记录的进度，保存位置可能已生成压缩包。</Notice> : job.error && <Notice tone="danger">{job.error}</Notice>}
        <KeyValue items={[
          ...(!interrupted ? [["已压缩", `${job.done_files} / ${job.total_files ?? 0} 个文件 · ${formatBytes(job.done_bytes)}${job.total_bytes ? ` / ${formatBytes(job.total_bytes)}` : ""}`] as [string, string]] : []),
          ...(job.read_bytes && !interrupted ? [["压缩包大小", formatBytes(job.read_bytes)] as [string, string]] : []),
          [interrupted ? "计划保存为" : "保存为", api.privatePathLabel(job.archive) || baseName(job.archive)],
        ]} />
      </div>
    </Modal>;
  }

  return <Modal title="压缩为 ZIP" icon="archive" description={keys.length === 1 ? baseName(keys[0]) : `${keys.length} 项`} size="md" onClose={onClose} dismissible={!busy} className={privateClass}
    footer={<><Button disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" loading={busy} disabled={Boolean(nameError) || place === "other" && !otherReady} onClick={() => void start()}>开始压缩</Button></>}>
    <div className="extract-form">
      {error && <Notice tone="danger">{error}</Notice>}
      {restart && <Notice tone="warning">保存位置可能已有上次生成的压缩包。请核对名称和位置，确认后将从头开始压缩。</Notice>}
      <Field label="压缩包名称" error={name && nameError ? nameError : undefined}>
        <div className="input-affix"><input className="input" value={name} maxLength={200} autoFocus onChange={event => setName(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && !event.repeat && !event.nativeEvent.isComposing) void start(); }} /><span className="muted">.zip</span></div>
      </Field>
      <Field label="压缩方式" hint={compression === "deflate" ? "文档、代码等会明显变小；图片、视频和压缩包几乎不变。" : "只打包不压缩，速度最快，大小约等于原文件之和。"}>
        <Segmented label="压缩方式" value={compression} onChange={setCompression} showLabels options={[{ value: "deflate", label: "压缩" }, { value: "store", label: "仅打包" }]} />
      </Field>
      <Field label="保存到">
        <Segmented label="保存到" value={place} onChange={setPlace} showLabels options={[{ value: "here", label: "当前文件夹" }, { value: "other", label: "其他位置" }]} />
      </Field>
      {place === "other" && <div className="extract-picker"><FolderPicker value={other} onChange={setOther} onReady={setOtherReady} /></div>}
      <p className="muted extract-destination">保存到 {api.privatePathLabel(destination) || rootLabel()}；已有同名压缩包时自动改名。</p>
      <p className="muted">压缩在服务器上进行，直接写入文件空间，不占用本机磁盘；关闭窗口后继续在后台运行。</p>
    </div>
  </Modal>;
}
