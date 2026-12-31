/** 把影片的一条外文字幕翻译成中文，另存为一条新字幕。开始后可以关闭窗口，任务在服务器上继续。 */
import { useEffect, useId, useState } from "react";
import * as api from "../api";
import { sortModels } from "../assistant-models";
import { Button, Disclosure, Field, LoadingState, Modal, Notice, Progress, formatCount, toast } from "../ui";
import { baseName } from "../files";
import { forgetSubtitleJob, isActive, subtitleOptions, trackSubtitleJob, useSubtitleTranslation } from "./subtitle-jobs";

const translated = (asset: api.PreviewAsset) => asset.name.includes("AI 翻译");
const chinese = (asset: api.PreviewAsset) => /^(zh|chi|zho)\b/i.test(asset.language ?? "");
/** 可以翻译的原文：已保存、不是译文；默认选第一条不是中文的。 */
export const translatable = (assets: api.PreviewAsset[]) => assets.filter(asset => asset.kind === "subtitle" && asset.source === "metadata" && asset.id && !translated(asset));

export function SubtitleTranslateDialog({ file, asset, onClose, onManage }: { file: api.FileItem; asset?: string; onClose: () => void; onManage?: () => void }) {
  const id = useId(), { job, completed } = useSubtitleTranslation(file.key);
  const [options, setOptions] = useState<api.SubtitleOptions | null>(null), [sources, setSources] = useState<api.PreviewAsset[]>([]);
  const [source, setSource] = useState(asset ?? ""), [model, setModel] = useState<number | null>(null), [terms, setTerms] = useState("");
  const [estimate, setEstimate] = useState<api.SubtitleEstimate | null>(null), [estimateError, setEstimateError] = useState("");
  const [error, setError] = useState(""), [busy, setBusy] = useState(""), [started, setStarted] = useState<string | null>(null), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    Promise.all([subtitleOptions(true), api.previewAssets(file.key, controller.signal)]).then(([value, assets]) => {
      if (controller.signal.aborted) return;
      const list = translatable(assets);
      setOptions(value); setSources(list); setModel(value.default_model);
      setSource(current => list.some(item => item.id === current) ? current : (list.find(item => !chinese(item)) ?? list[0])?.id ?? "");
    }).catch(reason => { if (!controller.signal.aborted) setError(api.errorMessage(reason, "无法读取字幕")); });
    return () => controller.abort();
  }, [file.key, attempt]);
  useEffect(() => {
    setEstimate(null); setEstimateError("");
    if (!source) return;
    const controller = new AbortController();
    api.subtitleEstimate(file.key, source, controller.signal).then(value => { if (!controller.signal.aborted) setEstimate(value); })
      .catch(reason => { if (!controller.signal.aborted) setEstimateError(api.errorMessage(reason, "无法读取这条字幕")); });
    return () => controller.abort();
  }, [file.key, source]);

  const running = isActive(job), failed = job?.status === "failed";
  const done = !job && started !== null && completed?.id === started ? completed : null;
  useEffect(() => { if (running) setStarted(job!.id); }, [running, job?.id]);  // eslint-disable-line react-hooks/exhaustive-deps

  async function act(name: string, run: () => Promise<void>) {
    setBusy(name); setError("");
    try { await run(); } catch (reason) { setError(api.errorMessage(reason, "操作没有完成，请重试")); } finally { setBusy(""); }
  }
  const start = () => act("start", () => trackSubtitleJob(() => api.translateSubtitle({ path: file.key, asset: source, model_id: model, terms })));
  const resume = () => act("resume", () => trackSubtitleJob(() => api.controlSubtitleJob(job!.id, "resume")));
  const cancel = () => act("cancel", async () => {
    await api.controlSubtitleJob(job!.id, "cancel");
    setStarted(null); forgetSubtitleJob(job!.id);
    toast.info("已取消翻译"); onClose();
  });
  const percent = job && job.total ? Math.floor(job.done / job.total * 100) : 0;
  const footer = done || !options || !options.available || !sources.length && !job ? <Button onClick={onClose}>关闭</Button>
    : running ? <><Button variant="ghost" loading={busy === "cancel"} onClick={() => void cancel()}>取消翻译</Button><Button onClick={onClose}>在后台继续</Button></>
    : failed ? <><Button variant="ghost" loading={busy === "cancel"} onClick={() => void cancel()}>放弃</Button><Button variant="primary" loading={busy === "resume"} onClick={() => void resume()}>继续翻译</Button></>
    : <><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy === "start"} disabled={!estimate || !estimate.lines} onClick={() => void start()}>开始翻译</Button></>;

  return <Modal title="翻译字幕" description={baseName(file.key)} onClose={onClose} footer={footer}>
    <div className="form subtitle-translate">
      {error && <Notice tone="danger">{error}</Notice>}
      {!options ? error ? <Button size="sm" icon="refresh" onClick={() => setAttempt(value => value + 1)}>重新读取</Button> : <LoadingState label="正在读取字幕…" inline />
        : done ? <Notice tone="success">已保存为「中文（AI 翻译）」，播放时可以单独显示，也可以和原文一起显示。{done.missed ? `有 ${done.missed} 条没有译出，保留了原文。` : ""}</Notice>
        : job && (running || failed) ? <div className="subtitle-translate-progress" role="status">
          <div><strong>{failed ? "翻译停下了" : job.status === "queued" ? "正在排队" : job.done ? "正在翻译" : "正在整理人名与术语"}</strong><span>{job.done} / {job.total} 条</span></div>
          <Progress value={percent} tone={failed ? "warning" : "accent"} label={`翻译进度 ${percent}%`} />
          {failed ? <p>{job.error}</p> : <p>可以关闭窗口或继续看片，完成后会提醒你。</p>}
        </div>
        : !options.available ? <Notice tone="warning">{options.reason ?? "文件助手暂不可用"}，无法翻译字幕。</Notice>
        : !sources.length ? <div className="subtitle-translate-empty">
          <Notice tone="info">这部影片还没有保存外文字幕。先导入或在线查找一条，再回来翻译。</Notice>
          {onManage && <Button size="sm" icon="search" onClick={onManage}>查找或导入字幕</Button>}
        </div>
        : <>
          <Field label="原文字幕" htmlFor={`${id}-source`}><select id={`${id}-source`} className="input" value={source} onChange={event => setSource(event.target.value)}>
            {sources.map(item => <option key={item.id} value={item.id}>{item.name}{item.language && !item.name.includes(item.language) ? ` · ${item.language}` : ""}</option>)}
          </select></Field>
          {options.models.length > 1 && <Field label="模型" htmlFor={`${id}-model`}><select id={`${id}-model`} className="input" value={model ?? ""} onChange={event => setModel(Number(event.target.value))}>
            {sortModels(options.models).map(item => <option key={item.id} value={item.id}>{item.display_name || item.model}{item.channel_name ? ` · ${item.channel_name}` : ""}</option>)}
          </select></Field>}
          <Disclosure title="人名与术语（可选）" description="系统会自动整理，固定译法可以写在这里">
            <textarea className="input" aria-label="人名与术语" rows={4} maxLength={2000} value={terms} onChange={event => setTerms(event.target.value)} placeholder={"每行一条，例如：\nWinterfell=临冬城"} />
          </Disclosure>
          {estimateError ? <Notice tone="danger">{estimateError}</Notice> : <p className="subtitle-translate-note" role="status">
            {!estimate ? "正在统计字幕…" : !estimate.lines ? "这条字幕里没有需要翻译的文字。"
              : `共 ${estimate.lines} 条，预计使用约 ${formatCount(estimate.tokens)} tokens${options.usage.limit ? `（今天已用 ${formatCount(options.usage.today)} / ${formatCount(options.usage.limit)}）` : ""}。`}
            字幕文字会发送给所选的模型服务，时间轴保持不变，原字幕不会修改。</p>}
        </>}
    </div>
  </Modal>;
}
