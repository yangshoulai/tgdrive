import { useEffect, useState } from "react";
import { MemoryPanel, processNames } from "./resource-status";
import { Icon, formatBytes, toast } from "../ui";
import { appSettings, type MemoryDetails, type PerformanceSample } from "./native";

function ms(value: number | null) { return value === null ? "—" : value + " ms"; }
const timing = { directory: "读取目录", cover: "读取封面", content: "读取文件", image: "原图就绪", video: "视频首帧就绪" } as const;
const sampleLimit = 40;
type Sources = NonNullable<PerformanceSample["sources"]>;
const areas = { content: "文件内容", cover: "封面", directory: "目录" } as const;
/** 联网原因按「先看同步文件夹，再看本机副本」的先后排列；只统计次数，不记录是哪个文件。 */
const misses: Record<keyof NonNullable<PerformanceSample["misses"]>, string> = {
  absent: "本机没有副本", incomplete: "副本只有一部分", outdated: "副本是旧版本",
  unmatched: "同步文件夹里没有同一版本", busy: "同步正忙，没有等到", unversioned: "没有写明版本", direct: "不经过本机副本" };

/** 本机命中：完全没有联网的读取。失败的读取不知道本来会从哪里读，不计入；目录联网时总是向服务器读取，不显示命中率。 */
function hitRate(row: Sources["content"]) {
  const local = row.synced + row.copy + row.offline, total = local + row.partial + row.remote;
  return total ? Math.round(local / total * 100) + "%" : "—";
}
function ReadSources({ sources, reasons }: { sources: Sources; reasons: PerformanceSample["misses"] }) {
  const causes = (Object.keys(misses) as (keyof typeof misses)[]).map(key => ({ key, count: reasons?.[key] ?? 0 })).filter(item => item.count).sort((a, b) => b.count - a.count);
  return <>
    <table><thead><tr><th>读取来源</th><th>同步原件</th><th>本机副本</th><th>部分本机</th><th>网络</th><th>失败</th><th>本机命中</th></tr></thead><tbody>
      {(Object.keys(areas) as (keyof typeof areas)[]).map(key => { const row = sources[key]; return <tr key={key}><td>{areas[key]}</td>
        <td>{key === "content" ? row.synced : "—"}</td><td>{row.copy + row.offline}</td><td>{key === "content" ? row.partial : "—"}</td><td>{row.remote}</td><td>{row.failed}</td><td>{key === "directory" ? "—" : hitRate(row)}</td></tr>; })}
    </tbody></table>
    {causes.length > 0 && <div className="dk-perf-counts"><span>文件内容联网原因</span>{causes.map(item => <span key={item.key}>{misses[item.key]} <b>{item.count}</b></span>)}</div>}
  </>;
}

/** 保留固定采样间隔，右端始终是最新一次。未采集的区间留空。 */
type MemoryPoint = { at: number; bytes: number };
function MemoryTrend({ samples }: { samples: MemoryPoint[] }) {
  const [hover, setHover] = useState<number | null>(null);
  if (!samples.length) return null;
  const peak = Math.max(1, ...samples.map(sample => sample.bytes));
  const y = (bytes: number) => 60 - bytes / peak * 54;
  const first = sampleLimit - samples.length;
  const points = samples.map((n, i) => [first + i, y(n.bytes)].join(",")).join(" ");
  const current = samples[samples.length - 1].bytes;
  const inspected = hover === null ? null : samples[hover - first];
  const pos = 100 * (hover ?? 0) / (sampleLimit - 1);
  return <div className="dk-perf-chart" onPointerLeave={() => setHover(null)} onPointerMove={event => {
    const bounds = event.currentTarget.getBoundingClientRect();
    setHover(Math.round((event.clientX - bounds.left) / bounds.width * (sampleLimit - 1)));
  }}>
    <svg role="img" aria-label={`最近 ${samples.length} 次采样，当前 ${formatBytes(current)}，峰值 ${formatBytes(peak)}`}>
      <svg viewBox={`0 0 ${sampleLimit - 1} 64`} preserveAspectRatio="none">
        {[6, 33, 60].map(row => <line key={row} y1={row} y2={row} x2="100%" stroke="var(--line)" vectorEffect="non-scaling-stroke" />)}
        {samples.length > 1 && <>
          <polygon points={`${first},60 ${points} ${sampleLimit - 1},60`} fill="currentColor" fillOpacity=".08" />
          <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </>}
      </svg>
      {samples.length < 2 && <text x="50%" y="28" textAnchor="middle" className="dk-perf-empty">正在采集，几秒后显示趋势…</text>}
      <circle cx="100%" cy={y(current)} r="3.5" />
      {inspected && <circle cx={pos+"%"} cy={y(inspected.bytes)} r="4" />}
    </svg>
    {inspected && <span className="dk-perf-tip" style={{ left: `clamp(92px, ${pos}%, 100% - 92px)` }}>
      {new Date(inspected.at).toLocaleTimeString()} · {formatBytes(inspected.bytes)}
    </span>}
  </div>;
}

export function PerformanceSection() {
  const [sample, setSample] = useState<PerformanceSample>();
  const [failed, setFailed] = useState(false);
  const [disk, setDisk] = useState<number[]>();
  const [trend, setTrend] = useState<MemoryPoint[]>([]);
  useEffect(() => {
    let previous: { at: number; disk: number[] } | undefined;
    let active = true, busy = false, timer: number | undefined;
    const read = async () => {
      window.clearTimeout(timer);
      if (document.hidden || busy || !active) return;
      busy = true;
      try {
        const value = await appSettings!.performance!();
        if (!active || document.hidden) return;
        const now = performance.now(), last = previous;
        setDisk(last && now-last.at > 0 && now-last.at < 7000 && value.disk.every((v,i) => v>=last.disk[i])
          ? value.disk.map((v,i) => Math.round((v-last.disk[i])*1000/(now-last.at))) : undefined);
        previous = { at: now, disk: value.disk };
        setSample(value);
        const point = { at: Date.now(), bytes: value.memoryBytes };
        setTrend(history => history.length && point.at - history[history.length - 1].at > 7000
          ? [point] : [...history.slice(1 - sampleLimit), point]);
        setFailed(false);
      } catch { if (active) setFailed(true); }
      finally {
        busy = false;
        if (active && !document.hidden) timer = window.setTimeout(read, 3000);
      }
    };
    document.addEventListener("visibilitychange", read);
    void read();
    return () => { active = false; window.clearTimeout(timer); document.removeEventListener("visibilitychange", read); };
  }, []);
  const max = Math.max(0, ...trend.map(point => point.bytes));
  const reads = sample?.reads;
  // 内存明细直接在设置窗口里打开（不再切到主窗口的状态栏面板，避免设置窗口被主窗口盖住）。
  const [memory, setMemory] = useState<MemoryDetails | null>(null);
  const openMemory = async () => {
    try {
      const details = await appSettings?.memoryDetails?.();
      // 旧版应用只在开启状态栏用量时提供明细。
      if (details) setMemory(details); else toast.error("请先在「通用」开启状态栏的 CPU 和内存占用");
    } catch { toast.error("暂时无法读取内存明细，请稍后重试"); }
  };
  return <div className="dk-performance">
    {memory && <MemoryPanel data={memory} refresh={setMemory} close={() => setMemory(null)} workspace={false} />}
    <div className="dk-perf-status" role="status">{failed ? "读取失败，正在重试…" : sample ? "每 3 秒更新 · 仅在本机统计" : "正在读取运行状态…"}</div>
    {sample && reads && <>
      <div className="dk-settings-group dk-perf-metrics">
        <div><span>CPU</span><strong>{sample.cpu.toFixed(1)}%</strong></div>
        <div><span>内存占用</span><strong>{formatBytes(sample.memoryBytes)}</strong></div>
        <div><span>运行和排队任务</span><strong>{sample.active}</strong></div>
        <div className="dk-perf-counts" title="仅统计本机传输和加密副本读写">
          <span>下载 <b>{formatBytes(sample.rates.download)}/s</b></span><span>上传 <b>{formatBytes(sample.rates.upload)}/s</b></span>
          <span>副本读取 <b>{disk ? formatBytes(disk[0])+"/s" : "—"}</b></span><span>副本写入 <b>{disk ? formatBytes(disk[1])+"/s" : "—"}</b></span></div>
      </div>
      <div className="dk-settings-group dk-perf-panel">
        <div className="dk-perf-top"><h2>内存趋势</h2><span>峰值 {formatBytes(max)}</span>
          <button type="button" className="dk-button is-ghost" onClick={() => void openMemory()}>内存明细与释放</button></div>
        <MemoryTrend samples={trend} />
        <p>最多显示近 2 分钟，悬停查看采样值。共享内存可能重复计入。</p>
      </div>
      <details className="dk-perf-details">
        <summary><Icon name="chevronRight" size={14} />高级诊断</summary>
        <div className="dk-settings-group dk-perf-panel">
          <div className="dk-perf-top"><h2>读取与预览</h2><span>近 15 分钟</span></div>
          {sample.sources ? <ReadSources sources={sample.sources} reasons={sample.misses} /> : <div className="dk-perf-counts">{(["本机命中","部分命中","网络响应","离线目录","失败"]).map((v,i) =>
            <span key={v}>{v} <b>{[reads.hit,reads.partial,reads.remote,reads.offline,reads.failed][i]}</b></span>)}</div>}
          {sample.covers && <div className="dk-perf-counts"><span>封面队列</span><span>等待 {sample.covers.waiting}</span>
            <span>读取 {sample.covers.reading}</span><span>待显示 {sample.covers.painting}</span></div>}
          <table><thead><tr><th>操作</th><th>样本</th><th>中位数</th><th>P95</th></tr></thead><tbody>
            {(Object.keys(timing) as (keyof typeof timing)[]).map(k => <tr key={k}><td>{timing[k]}</td><td>{sample.times[k].count}</td>
              <td>{ms(sample.times[k].median)}</td><td>{ms(sample.times[k].p95)}</td></tr>)}
          </tbody></table>
          <p>看视频、翻 PDF 会对同一个文件读取很多次，每次都单独计数。读取计时至收到响应头，预览计时至首帧或原图就绪。95% 的样本耗时不超过 P95。</p>
        </div>
        <div className="dk-settings-group dk-perf-panel">
          <div className="dk-perf-top"><h2>界面长任务</h2><span>近 15 分钟</span></div>
          <div className="dk-perf-counts">{["50–99","100–199","200–499","≥ 500"].map((label,i) => <span key={label}>{label} ms <b>{sample.slow[i]} 次</b></span>)}</div>
          <p>界面任务最长 {ms(sample.longest || null)} · 主进程最大延迟 {ms(sample.mainDelay || null)}。只统计 50 ms 及以上的事件。</p>
          {sample.stalls.length > 0 && <div className="dk-perf-stalls"><p>近期卡顿 · 每个窗口每 5 秒记录最长一次</p>
            {sample.stalls.map((item,i) => <div key={i}><time>{new Date(item.at).toLocaleTimeString()}</time><span>{processNames[item.kind] ?? "其他窗口"}</span><b>{item.duration} ms</b></div>)}
          </div>}
        </div>
      </details>
    </>}
  </div>;
}
