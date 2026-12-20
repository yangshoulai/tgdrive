import { memo, useEffect, useRef, useState } from "react";
import { releaseThumbnailMemory } from "../files";
import { Button, Icon, Modal, formatBytes } from "../ui";
import { coverMemoryBytes, releaseCoverMemory } from "./cover-cache";
import { appSettings, transfers, type AppSettings, type MemoryDetails, type ResourceUsage } from "./native";

export const processNames: Record<string, string> = {
  main: "主进程", graphics: "图形进程", network: "网络服务", audio: "音频服务", helper: "辅助进程", renderer: "页面进程",
  workspace: "主窗口", image: "图片预览", document: "文档预览", video: "视频播放", music: "音乐播放",
  mini: "迷你播放器", settings: "设置", connect: "服务器连接", diagnose: "诊断", imageFeedback: "外链上传提示", external: "外部页面",
};
function memorySize(bytes: number) {
  if (bytes < 1024 ** 2) return bytes ? Math.ceil(bytes / 1024) + " KiB" : "0 B";
  const mib = bytes / 1024 ** 2;
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GiB` : `${mib.toFixed(mib < 10 ? 1 : 0)} MiB`;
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
    if (busy || !appSettings?.releaseMemory) return;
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
      <p>窗口关闭后空闲 3 分钟会自动释放。手动释放还会清理目录快照和闲置资源，不影响播放和传输。</p>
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
  if (!appSettings?.memoryDetails) return <span className="dk-resource-status" title="Tessera 各进程的 CPU 使用率与内存工作集合计，共享内存可能重复计入">{summary}</span>;
  return <>
    <button type="button" className="dk-resource-status" title="查看内存明细及释放空闲内存" aria-haspopup="dialog" onClick={() => setOpen(true)}>{summary}</button>
    {open && "rows" in sample && <MemoryPanel data={sample} refresh={next => setSample(current => current && "rows" in current ? next : current)} close={() => setOpen(false)} />}
  </>;
});

type Rates = { upload: number | null; download: number | null };
const rateText = (value: number) => `${formatBytes(value)}/s`;
/** 没有流量也没有进行中的传输时，再等这么久才隐藏，播放分段读取的间隙不会一闪一闪。 */
const IDLE_HIDE_MS = 4000;

/** 状态栏的上传、下载速度：应用实际收发的流量（播放、预览、边看边保存、传输与下载任务），由主进程汇总。
 *  显示时每秒读一次；没有流量时每 3 秒看一次，传输变化时立即读。自己更新，不让整个工作区每秒重绘。 */
export const TransferSpeed = memo(function TransferSpeed({ onOpen }: { onOpen: () => void }) {
  const [rates, setRates] = useState<Rates | null>(null);
  useEffect(() => {
    const bridge = transfers;
    if (!bridge?.activity) return;
    const activity = bridge.activity;
    let active = true, reading = false, failures = 0, timer: number | undefined, lastBusy = 0;
    const read = async () => {
      window.clearTimeout(timer); timer = undefined;
      if (!active || reading) return;
      if (document.hidden) { setRates(null); return; }
      reading = true;
      let delay = 3000;
      try {
        const value = await activity();
        if (!active) return;
        failures = 0;
        const uploading = value.uploads > 0, downloading = value.downloads + value.fetches > 0;
        const up = value.rates?.upload ?? 0, down = value.rates?.download ?? 0;
        const now = Date.now();
        if (uploading || downloading || up > 0 || down > 0) lastBusy = now;
        if (!value.rates || now - lastBusy > IDLE_HIDE_MS) setRates(null);
        else {
          // 有传输任务或有流量的方向才显示；两边都暂时为 0 时保持上一次的样子，直到超过隐藏等待。
          const next = { upload: uploading || up > 0 ? up : null, download: downloading || down > 0 ? down : null };
          setRates(old => {
            const shown = next.upload === null && next.download === null && old ? { upload: old.upload === null ? null : 0, download: old.download === null ? null : 0 } : next;
            return old && old.upload === shown.upload && old.download === shown.download ? old : shown;
          });
          delay = 1000;
        }
      } catch {
        // 启动时账号还没确认、断网等情况主进程会拒绝读取（每次都会记一条日志）：隐藏并退避重试（10 秒起，最长 2 分钟），
        // 不能就此停下，否则播放时的速度要等到下一次传输变化才会出现。
        if (active) setRates(null);
        failures++;
        delay = Math.min(120_000, 10_000 * 2 ** (failures - 1));
      } finally { reading = false; }
      if (active) timer = window.setTimeout(read, delay);
    };
    // 传输变化时立即读；正在退避时只在传输变化后重置退避，避免反复写错误日志。
    const wake = () => { if (!reading) { failures = Math.min(failures, 1); void read(); } };
    const stop = bridge.onChanged(wake);
    document.addEventListener("visibilitychange", wake);
    void read();
    return () => {
      active = false; stop(); window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);
  if (!rates) return null;
  const label = [rates.upload !== null && `上传 ${rateText(rates.upload)}`, rates.download !== null && `下载 ${rateText(rates.download)}`].filter(Boolean).join("，");
  return <button type="button" className="dk-transfer-speed" title="Tessera 当前的上传与下载速度（含播放和预览），点击查看传输" aria-label={label} onClick={onOpen}>
    {rates.upload !== null && <span><Icon name="upload" size={12} />{rateText(rates.upload)}</span>}
    {rates.download !== null && <span><Icon name="download" size={12} />{rateText(rates.download)}</span>}
  </button>;
});
