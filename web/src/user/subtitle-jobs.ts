/** 字幕翻译任务的进度：同一页面共用一份，只在有任务进行时轮询；完成后提醒并让打开的播放器换上译文。 */
import { useEffect, useSyncExternalStore } from "react";
import * as api from "../api";
import { toast } from "../ui";

const POLL = 2000, OPTIONS_TTL = 5 * 60_000;
let jobs: api.SubtitleJob[] = [], options: api.SubtitleOptions | null = null, optionsAt = 0, timer = 0;
let loadingOptions: Promise<api.SubtitleOptions> | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(listener => listener());
/** 当前账号的请求共用的取消信号；切换或退出账号时作废，晚到的结果不能写进新账号的列表。 */
let account = new AbortController();
async function own<T>(load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { signal } = account, value = await load(signal);
  signal.throwIfAborted();
  return value;
}
/**
 * 查询与用户的操作（提交、继续、取消）按发出的先后编号，stamps 记下每项任务现在的状态来自哪一次。
 * 几次查询可能重叠、乱序返回：比它更早发出的结果不能覆盖它。
 */
let clock = 0, listed = 0;
const stamps = new Map<string, number>();
/** 读取任务。current 判断这次结果能不能用于一项任务；比已采用的完整列表更早发出的完整列表整份作废。 */
async function read(path = "") {
  const sent = ++clock, items = await own(signal => api.subtitleJobs(path, signal)), late = sent < listed;
  const current = (id: string) => !(late && !path) && (stamps.get(id) ?? 0) < sent;
  if (!path && !late) listed = sent;
  // 完整列表包含全部进行中的任务：更晚的列表里没有的，已经结束或取消。
  return { sent, current, items: items.filter(item => current(item.id) && !(late && isActive(item))) };
}
function reset() {
  account.abort(); account = new AbortController();
  jobs = []; stamps.clear(); options = null; optionsAt = 0; loadingOptions = null;
  window.clearTimeout(timer); changed();
}
export const isActive = (job: api.SubtitleJob | undefined) => job?.status === "queued" || job?.status === "running";

function put(job: api.SubtitleJob, stamp: number) {
  const before = jobs.find(item => item.id === job.id);
  // 重新翻译同一条字幕时，原来那一项已被服务器删除，也不能再被更早的结果带回来。
  const replaced = jobs.filter(item => item.id === job.id || item.asset === job.asset && item.target === job.target);
  for (const item of [job, ...replaced]) stamps.set(item.id, stamp);
  jobs = [job, ...jobs.filter(item => !replaced.includes(item))];
  if (isActive(before) && !isActive(job)) finished(job);
}
function finished(job: api.SubtitleJob) {
  const name = job.path?.split("/").at(-1) ?? "影片";
  if (job.status === "completed") {
    toast.success(`「${name}」的字幕已翻译成中文`);
    if (job.path) api.announceMediaAssets(job.path, job.result ? `metadata:${job.result}` : undefined);
  } else if (job.status === "failed") toast.error(`「${name}」的字幕翻译停下了：${job.error ?? "请稍后继续"}`);
}
function schedule() {
  window.clearTimeout(timer);
  if (!jobs.some(isActive)) return;
  timer = window.setTimeout(() => {
    const { signal } = account, asked = new Set(jobs.filter(isActive).map(job => job.id));
    void read().then(({ items, current, sent }) => {
      const known = new Set(jobs.map(job => job.id)), present = new Set(items.map(item => item.id));
      items.filter(item => known.has(item.id) || isActive(item)).forEach(item => put(item, sent));
      // 服务器总是返回全部进行中的任务：发出查询时就在跟踪、结果里却没有的，已在别处取消。
      const gone = jobs.filter(job => asked.has(job.id) && !present.has(job.id) && current(job.id));
      gone.forEach(job => stamps.set(job.id, sent));
      jobs = jobs.filter(job => !gone.includes(job));
      changed();
    }).catch(() => undefined).finally(() => { if (!signal.aborted) schedule(); });
  }, POLL);
}
/** 提交或继续一项任务并跟踪它。传入请求本身，等待期间换了账号时不会混进新账号。 */
export async function trackSubtitleJob(request: () => Promise<api.SubtitleJob>) {
  const job = await own(request);
  put(job, ++clock); changed(); schedule();
}
/** 助手提交了一批翻译：接手跟踪进行中的任务，完成时照常提醒。 */
export function followSubtitleJobs() {
  void read().then(({ items, sent }) => { items.filter(isActive).forEach(item => put(item, sent)); changed(); schedule(); }).catch(() => undefined);
}
export function forgetSubtitleJob(id: string) { stamps.set(id, ++clock); jobs = jobs.filter(job => job.id !== id); changed(); schedule(); }

/** 任务列表与导航用：进行中与停下的任务，以及本次打开页面期间完成的。 */
export function useSubtitleJobs(): api.SubtitleJob[] {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => void listeners.delete(listener); }, () => jobs);
}
/** 登录后读取一次，刷新页面、换设备后也能看到进行中和停下的任务。换账号时清掉上一个账号的。 */
export function useSubtitleJobSync(bucket: number | null, enabled: boolean) {
  useEffect(() => {
    if (!enabled || bucket === null) return;
    void read().then(({ items, sent }) => { items.filter(item => isActive(item) || item.status === "failed").forEach(item => put(item, sent)); changed(); schedule(); }).catch(() => undefined);
  }, [bucket, enabled]);
  useEffect(() => reset, [bucket]);
}

/** 接下来打开这部影片时选中译文。播放窗口可能是另一个窗口，所以经浏览器存储传递，一分钟内有效。 */
const PREFER_KEY = "tessera:subtitle-prefer";
export function preferSubtitle(path: string, asset: string | null) {
  if (asset) try { localStorage.setItem(PREFER_KEY, JSON.stringify({ path, asset, at: Date.now() })); } catch { /* 存储不可用时由用户自己选 */ }
}
export function takePreferredSubtitle(path: string): string | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(PREFER_KEY) ?? "null") as { path: string; asset: string; at: number } | null;
    if (value?.path !== path) return undefined;
    localStorage.removeItem(PREFER_KEY);
    return Date.now() - value.at < 60_000 ? `metadata:${value.asset}` : undefined;
  } catch { return undefined; }
}

export async function subtitleOptions(fresh = false): Promise<api.SubtitleOptions> {
  if (!fresh && options && Date.now() - optionsAt < OPTIONS_TTL) return options;
  if (loadingOptions) return loadingOptions;
  const request = own(api.subtitleOptions).then(value => { options = value; optionsAt = Date.now(); changed(); return value; }).finally(() => { if (loadingOptions === request) loadingOptions = null; });
  return loadingOptions = request;
}

/** 影片的翻译状态：能否翻译、正在进行或停下的任务。key 为 null 时不请求。 */
export function useSubtitleTranslation(key: string | null): { available: boolean; job: api.SubtitleJob | undefined; /** 本次打开页面期间完成的任务。 */ completed: api.SubtitleJob | undefined } {
  const current = useSyncExternalStore(listener => { listeners.add(listener); return () => void listeners.delete(listener); }, () => jobs);
  const available = useSyncExternalStore(listener => { listeners.add(listener); return () => void listeners.delete(listener); }, () => options?.available ?? false);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void subtitleOptions().then(async value => {
      if (!value.available || !live) return;
      const { items, sent } = await read(key);
      if (live) { items.filter(job => job.status !== "completed").forEach(item => put(item, sent)); changed(); schedule(); }
    }).catch(() => undefined);
    return () => { live = false; };
  }, [key]);
  return { available: Boolean(key) && available, job: key ? current.find(job => job.path === key && job.status !== "completed") : undefined,
    completed: key ? current.find(job => job.path === key && job.status === "completed") : undefined };
}
