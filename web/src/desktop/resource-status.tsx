import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { releaseThumbnailMemory } from "../files";
import { Button, Icon, IconButton, Modal, formatBytes, type IconName } from "../ui";
import { useFadeOutRef } from "../overlay-leave";
import { coverMemoryBytes, releaseCoverMemory } from "./cover-cache";
import { appSettings, transfers, type AppSettings, type MemoryDetails, type ResourceUsage, type TrafficItem, type TrafficUse } from "./native";

export const processNames: Record<string, string> = {
  main: "主进程", graphics: "图形进程", network: "网络服务", audio: "音频服务", helper: "辅助进程", renderer: "页面进程",
  workspace: "主窗口", image: "图片预览", document: "文档预览", video: "视频播放", music: "音乐播放",
  mini: "迷你播放器", settings: "设置", connect: "服务器连接", diagnose: "诊断", confirm: "确认窗口", imageFeedback: "外链上传提示", recognizer: "智能索引 · 本机识别", indexReader: "智能索引 · 文件解析", external: "外部页面",
};
function memorySize(bytes: number) {
  if (bytes < 1024 ** 2) return bytes ? Math.ceil(bytes / 1024) + " KB" : "0 B";
  const mib = bytes / 1024 ** 2;
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GB` : `${mib.toFixed(mib < 10 ? 1 : 0)} MB`;
}

/** 清理主窗口自己的目录快照、封面与图片缓存（状态栏面板直接调用；设置窗口释放时由主进程转发 memory:release）。 */
export function releaseWorkspaceMemory() {
  window.dispatchEvent(new Event("tessera:release-memory"));
  releaseCoverMemory();
  releaseThumbnailMemory();
}

/** workspace=false：在设置窗口打开，不显示只属于主窗口的资源缓存，主窗口的清理交给主进程转发。 */
export function MemoryPanel({ data, refresh, close, workspace = true }: { data: MemoryDetails; refresh: (value: MemoryDetails) => void; close: () => void; workspace?: boolean }) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const { images, scripts, styles, other } = data.resources;
  const resources = [["图片", images], ["脚本", scripts], ["样式与字体", styles], ["其他资源", other], ["目录封面（压缩）", coverMemoryBytes()]] as const;
  async function release() {
    if (busy || !appSettings) return;
    setBusy(true); setResult("");
    try {
      if (workspace) releaseWorkspaceMemory();
      const count = await appSettings.releaseMemory();
      // 关闭窗口后进程可能尚未退出，稍后再读一次实际工作集。
      await new Promise(resolve => window.setTimeout(resolve, 1200));
      if (!mounted.current) return;
      const after = await appSettings.memoryDetails?.();
      if (!mounted.current) return;
      if (after) refresh(after);
      const change = data.memoryBytes - (after?.memoryBytes ?? data.memoryBytes);
      setResult((count ? `已关闭 ${count} 个空闲窗口` : "已清理空闲资源") +
        (change > 0 ? `，工作集合计减少 ${memorySize(change)}` : "，系统可能稍后回收内存"));
    } catch { setResult("未能完成内存释放，请稍后重试"); }
    finally { setBusy(false); }
  }
  return <Modal className="dk-memory" title="内存占用" size="md" onClose={close}
    footer={<><Button onClick={close}>关闭</Button><Button variant="primary" loading={busy} onClick={release}>{busy ? "正在释放" : "释放空闲内存"}</Button></>}>
    <div className="dk-memory-summary"><strong>{memorySize(data.memoryBytes)}</strong><span>{data.rows.length} 个进程 · {data.idleCount} 个空闲窗口</span></div>
    <div className="dk-memory-rows">{data.rows.map((row, index) => <div className="dk-memory-row" key={index}>
      <span>{row.kinds.map(kind => processNames[kind] ?? "其他进程").join("、")}{row.idle && <small>空闲</small>}</span>
      <i aria-hidden="true"><i style={{ width: `${100 * row.bytes / Math.max(1, data.memoryBytes)}%` }} /></i>
      <span>{memorySize(row.bytes)}</span>
    </div>)}</div>
    {workspace && <section><h3>主窗口资源缓存</h3>
      <div className="dk-memory-resources">{resources.map(([label, value]) => <div key={label}><span>{label}</span><strong>{memorySize(value)}</strong></div>)}</div>
    </section>}
    <div className="dk-memory-note">
      <p>总量为各进程工作集之和，共享内存可能重复计入。{workspace && "资源明细仅覆盖部分内容，与进程占用有重叠。"}</p>
      <p>窗口关闭后空闲 3 分钟会自动释放。手动释放还会清理目录快照和闲置资源，并关闭空闲的本机识别模型，不影响播放、传输和正在进行的分析。</p>
      <div role="status">{result}</div>
    </div>
  </Modal>;
}

/** 仅状态栏自己更新，明细关闭时不采集窗口用途和页面资源。 */
export const ResourceStatus = memo(function ResourceStatus() {
  const [sample, setSample] = useState<ResourceUsage | MemoryDetails | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("tessera:show-memory", show);
    return () => window.removeEventListener("tessera:show-memory", show);
  }, []);
  useEffect(() => {
    const read = open ? appSettings?.memoryDetails : appSettings?.resourceUsage;
    if (!appSettings || !read) return;
    let enabled = false, active = true, updated = false, revision = 0;
    let timer: number | undefined;
    const restart = () => {
      const current = ++revision;
      window.clearTimeout(timer);
      if (!enabled || document.hidden) { setSample(null); setOpen(false); return; }
      const refresh = async () => {
        const value = await read().catch(() => null);
        if (current !== revision || !active) return;
        setSample(value);
        if (!value && open) setOpen(false);
        timer = window.setTimeout(refresh, 3000);
      };
      void refresh();
    };
    const apply = (settings: AppSettings) => {
      const next = settings.showResourceUsage !== false;
      if (next === enabled) return;
      enabled = next;
      restart();
    };
    const stop = appSettings.subscribe(value => { updated = true; apply(value); });
    void appSettings.get().then(value => { if (active && !updated) apply(value); }).catch(() => undefined);
    document.addEventListener("visibilitychange", restart);
    return () => {
      active = false;
      stop();
      document.removeEventListener("visibilitychange", restart);
      window.clearTimeout(timer);
    };
  }, [open]);
  if (!sample) return null;
  const summary = <><span>CPU {sample.cpu.toFixed(1)}%</span><span>内存 {memorySize(sample.memoryBytes)}</span></>;
  
  return <>
    <button type="button" className="dk-resource-status" title="查看内存明细及释放空闲内存" aria-haspopup="dialog" onClick={() => setOpen(true)}>{summary}</button>
    {open && "rows" in sample && <MemoryPanel data={sample} refresh={next => setSample(current => current && "rows" in current ? next : current)} close={() => setOpen(false)} />}
  </>;
});

type Rates = { upload: number | null; download: number | null };
const rateText = (value: number) => `${formatBytes(value)}/s`;
/** 没有流量也没有进行中的传输时，再等这么久才隐藏，播放分段读取的间隙不会一闪一闪。 */
const IDLE_HIDE_MS = 4000;
/** 浏览目录、加载封面和定时查询这类零碎请求低于这个速度时不算流量，状态栏不会每隔几秒跳出「15 B/s」。 */
const QUIET_BYTES = 64 * 1024;
const QUIET_USES = new Set<TrafficUse>(["browse", "covers", "other"]);

const USES: Record<TrafficUse, { label: string; icon: IconName }> = {
  preview: { label: "播放与预览", icon: "play" },
  cover: { label: "生成封面", icon: "image" },
  covers: { label: "加载封面图", icon: "gridView" },
  browse: { label: "浏览目录", icon: "folder" },
  save: { label: "保存到本机", icon: "hardDrive" },
  sync: { label: "同步本机副本", icon: "refresh" },
  upload: { label: "上传", icon: "upload" },
  download: { label: "下载到本机", icon: "download" },
  fetch: { label: "下载任务", icon: "link" },
  assistant: { label: "文件助手", icon: "sparkle" },
  index: { label: "智能索引与知识库", icon: "search" },
  model: { label: "下载识别模型", icon: "download" },
  other: { label: "其他请求", icon: "globe" },
};
const USE_ORDER = Object.keys(USES) as TrafficUse[];

/** 状态栏的上传、下载速度：应用实际收发的流量（播放、预览、边看边保存、传输与下载任务），由主进程汇总。
 *  显示时每秒读一次；没有流量时每 3 秒看一次，传输变化时立即读。自己更新，不让整个工作区每秒重绘。
 *  点击打开「网络活动」面板，列出各用途的速度、进行中的请求和正在运行的传输任务。 */
export const TransferSpeed = memo(function TransferSpeed({ onOpen }: { onOpen: () => void }) {
  const [rates, setRates] = useState<Rates | null>(null);
  const [uses, setUses] = useState<TrafficItem[] | null>(null);
  const [open, setOpen] = useState(false);
  const opened = useRef(false);
  opened.current = open;
  const trigger = useRef<HTMLButtonElement>(null);
  const poke = useRef<() => void>();
  useEffect(() => { if (open) poke.current?.(); }, [open]);
  useEffect(() => {
    const bridge = transfers;
    if (!bridge?.activity) return;
    const activity = bridge.activity;
    let active = true, reading = false, failures = 0, timer: number | undefined, lastBusy = 0, held = false;
    const read = async () => {
      window.clearTimeout(timer); timer = undefined;
      if (!active || reading) return;
      if (document.hidden) { setRates(null); setOpen(false); return; }
      reading = true;
      let delay = 3000;
      try {
        const value = await activity(true);
        if (!active) return;
        failures = 0;
        const uploading = value.uploads > 0, downloading = value.downloads + value.fetches > 0;
        const working = value.traffic?.some(item => item.active > 0 && !QUIET_USES.has(item.category)) ?? true;
        const flow = (rate = 0) => working || rate >= QUIET_BYTES ? rate : 0;
        const up = flow(value.rates?.upload), down = flow(value.rates?.download);
        const now = Date.now();
        if (uploading || downloading || up > 0 || down > 0 || (value.traffic && working)) {
          // 只有播放、传输这类持续的流量才需要跨过读取间隙；目录和封面读完就收起，不留下「0 B/s」。
          held = uploading || downloading || Boolean(value.traffic && working);
          lastBusy = now;
        }
        setUses(value.traffic ?? null);
        // 面板打开时保留入口，空闲也不隐藏。
        if (!value.rates || (now > lastBusy && (!held || now - lastBusy > IDLE_HIDE_MS) && !opened.current)) setRates(null);
        else {
          // 有传输任务或有流量的方向才显示；两边都暂时为 0 时保持上一次的样子，直到超过隐藏等待。
          const next = { upload: uploading || up > 0 ? up : null, download: downloading || down > 0 ? down : null };
          setRates(old => {
            const shown = next.upload === null && next.download === null ? old ? { upload: old.upload === null ? null : 0, download: old.download === null ? null : 0 } : { upload: null, download: 0 } : next;
            return old && old.upload === shown.upload && old.download === shown.download ? old : shown;
          });
          delay = 1000;
        }
      } catch {
        // 启动时账号还没确认、断网等情况主进程会拒绝读取（每次都会记一条日志）：隐藏并退避重试（10 秒起，最长 2 分钟），
        // 不能就此停下，否则播放时的速度要等到下一次传输变化才会出现。
        if (active) { setRates(null); setOpen(false); }
        failures++;
        delay = Math.min(120_000, 10_000 * 2 ** (failures - 1));
      } finally { reading = false; }
      if (active) timer = window.setTimeout(read, delay);
    };
    // 传输变化时立即读；正在退避时只在传输变化后重置退避，避免反复写错误日志。
    const wake = () => { if (!reading) { failures = Math.min(failures, 1); void read(); } };
    poke.current = wake;
    const stop = bridge.onChanged(wake);
    document.addEventListener("visibilitychange", wake);
    void read();
    return () => {
      active = false; stop(); window.clearTimeout(timer); poke.current = undefined;
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);
  if (!rates) return null;
  const label = [rates.upload !== null && `上传 ${rateText(rates.upload)}`, rates.download !== null && `下载 ${rateText(rates.download)}`].filter(Boolean).join("，");
  // 用途统计还没读到时直接打开传输页。
  const detailed = uses !== null;
  return <>
    <button ref={trigger} type="button" className="dk-transfer-speed" aria-label={label}
      title={detailed ? "查看正在使用网络的操作与任务" : "Tessera 当前的上传与下载速度（含播放和预览），点击查看传输"}
      aria-haspopup={detailed ? "dialog" : undefined} aria-expanded={detailed ? open : undefined}
      onClick={() => detailed ? setOpen(value => !value) : onOpen()}>
      {rates.upload !== null && <span><Icon name="upload" size={12} />{rateText(rates.upload)}</span>}
      {rates.download !== null && <span><Icon name="download" size={12} />{rateText(rates.download)}</span>}
    </button>
    {open && detailed && <NetworkPanel uses={uses} rates={rates} trigger={trigger}
      close={() => { setOpen(false); trigger.current?.focus({ preventScroll: true }); }}
      openTransfers={() => { setOpen(false); onOpen(); }} />}
  </>;
});

type RunningTask = { id: string; kind: "upload" | "download" | "fetch"; name: string; bytes: number; size: number | null; speed: number; note: string | null };

/** 正在运行的传输任务（上传、下载到本机、下载任务）：面板打开时每 2 秒读一次。 */
function useRunningTasks() {
  const [tasks, setTasks] = useState<RunningTask[] | null>(null);
  useEffect(() => {
    const bridge = transfers;
    if (!bridge) return;
    let active = true, timer: number | undefined;
    const read = async () => {
      try {
        const list = await bridge.list("transfers");
        if (!active) return;
        const rows: RunningTask[] = [
          ...(list.uploads ?? []).filter(task => task.status === "running").map(task => ({ id: "u" + task.id, kind: "upload" as const, name: task.name,
            bytes: task.bytes, size: task.size, speed: task.speed, note: task.files > 1 ? `${task.doneFiles}/${task.files} 个文件` : null })),
          ...list.downloads.filter(task => task.status === "running" || task.status === "listing").map(task => ({ id: "d" + task.id, kind: "download" as const, name: task.name,
            bytes: task.bytes, size: task.size, speed: task.speed, note: task.status === "listing" ? "正在列出文件" : task.files > 1 ? `${task.doneFiles}/${task.files} 个文件` : null })),
          ...(list.fetches ?? []).filter(task => task.status === "running" || task.status === "uploading").map(task => ({ id: "f" + task.id, kind: "fetch" as const, name: task.name,
            bytes: task.bytes, size: task.size, speed: task.speed, note: task.status === "uploading" ? "正在上传" : null })),
        ];
        setTasks(rows);
      } catch { if (active) setTasks(current => current ?? []); }
      if (active) timer = window.setTimeout(() => void read(), 2000);
    };
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, []);
  return tasks;
}

const TASK_ICONS: Record<RunningTask["kind"], IconName> = { upload: "upload", download: "download", fetch: "link" };
const MAX_TASKS = 6;

function NetworkPanel({ uses, rates, trigger, close, openTransfers }: {
  uses: TrafficItem[]; rates: Rates; trigger: React.RefObject<HTMLButtonElement>; close: () => void; openTransfers: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement | null>(null);
  const panelRef = useFadeOutRef(panel);
  const tasks = useRunningTasks();
  const [right, setRight] = useState(12);
  useLayoutEffect(() => {
    // 右边与入口对齐，贴在状态栏上方。
    const box = trigger.current?.getBoundingClientRect();
    if (box) setRight(Math.max(8, window.innerWidth - box.right - 8));
    panel.current?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, []);
  const rows = [...uses].sort((a, b) => USE_ORDER.indexOf(a.category) - USE_ORDER.indexOf(b.category));
  const speed = (item: { upload: number; download: number }) => <span className="dk-net-rate">
    {item.upload > 0 && <span><Icon name="upload" size={11} />{rateText(item.upload)}</span>}
    {(item.download > 0 || item.upload === 0) && <span><Icon name="download" size={11} />{rateText(item.download)}</span>}
  </span>;
  return createPortal(<div ref={panelRef} id={id} role="dialog" aria-labelledby={`${id}-title`} tabIndex={-1} className="dk-net-panel" style={{ right }}>
    <header>
      <h3 id={`${id}-title`}>网络活动</h3>
      <IconButton size="sm" icon="x" label="关闭网络活动" onClick={close} />
    </header>
    <div className="dk-net-total">
      <span><Icon name="upload" size={13} />{rateText(rates.upload ?? 0)}</span>
      <span><Icon name="download" size={13} />{rateText(rates.download ?? 0)}</span>
    </div>
    <section>
      <h4>正在使用网络</h4>
      {rows.length ? <ul className="dk-net-list">{rows.map(item => <li key={item.category}>
        <Icon name={(USES[item.category] ?? USES.other).icon} size={14} />
        <span className="dk-net-name">{(USES[item.category] ?? USES.other).label}{item.active > 0 && <small>{item.active} 个请求</small>}</span>
        {speed(item)}
      </li>)}</ul> : <p className="dk-net-empty">现在没有网络请求</p>}
    </section>
    <section>
      <h4>传输任务</h4>
      {tasks === null ? <p className="dk-net-empty">正在读取…</p>
        : tasks.length ? <ul className="dk-net-list">{tasks.slice(0, MAX_TASKS).map(task => <li key={task.id}>
          <Icon name={TASK_ICONS[task.kind]} size={14} />
          <span className="dk-net-name" title={task.name}><span className="cell-truncate">{task.name}</span>
            <small>{[task.size ? `${Math.min(100, Math.floor(task.bytes / task.size * 100))}%` : task.bytes ? formatBytes(task.bytes) : null, task.note].filter(Boolean).join(" · ")}</small></span>
          {speed({ upload: task.kind === "upload" ? task.speed : 0, download: task.kind === "upload" ? 0 : task.speed })}
        </li>)}</ul> : <p className="dk-net-empty">没有正在运行的传输任务</p>}
      {tasks && tasks.length > MAX_TASKS && <p className="dk-net-empty">还有 {tasks.length - MAX_TASKS} 个任务</p>}
    </section>
    <footer><button type="button" className="link-button" onClick={openTransfers}>打开传输</button></footer>
  </div>, document.fullscreenElement ?? document.body);
}
