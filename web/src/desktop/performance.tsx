import { useEffect, useState } from "react";
import { processNames } from "./resource-status";
import { Icon, formatBytes, toast } from "../ui";
import { appSettings, type PerformanceSample } from "./native";

function ms(value: number | null) { return value === null ? "—" : value + " ms"; }
const timing = { directory: "读取目录", cover: "读取封面", content: "读取文件", image: "原图就绪", video: "视频首帧就绪" } as const;
export function PerformanceSection({ memoryEnabled }: { memoryEnabled: boolean }) {
  const [sample, setSample] = useState<PerformanceSample>();
  const [failed, setFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [disk, setDisk] = useState<number[]>();
  const [trend, setTrend] = useState<number[]>([]);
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
        setTrend(history => [...history.slice(-39), value.memoryBytes]);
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
  async function save() {
    if (!appSettings?.exportDiagnostics || exporting) return;
    setExporting(true);
    try { if (await appSettings.exportDiagnostics()) toast.success("诊断信息已保存"); }
    catch { toast.error("导出失败，请检查保存位置"); }
    finally { setExporting(false); }
  }
  const max = Math.max(1, ...trend);
  const reads = sample?.reads;
  return <div className="dk-performance">
    <div className="dk-perf-top"><span role="status">{failed ? "读取失败，正在重试" : sample ? "每 3 秒更新 · 仅在本机统计" : "正在读取运行状态…"}</span>
      <button type="button" className="dk-button" disabled={exporting} onClick={save}><Icon name="download" size={14} />导出诊断信息</button>
    </div>
    {sample && reads && <>
      <div className="dk-settings-group dk-perf-metrics">
        <div><span>CPU</span><strong>{sample.cpu.toFixed(1)}%</strong></div>
        <div><span>内存工作集</span><strong>{formatBytes(sample.memoryBytes)}</strong></div>
        <div><span>活动与排队任务</span><strong>{sample.active}</strong></div>
      </div>
      <div className="dk-perf-counts"><span>下载 <b>{formatBytes(sample.rates.download)}/s</b></span><span>上传 <b>{formatBytes(sample.rates.upload)}/s</b></span>
        <span>副本读取 <b>{disk ? formatBytes(disk[0])+"/s" : "—"}</b></span><span>副本写入 <b>{disk ? formatBytes(disk[1])+"/s" : "—"}</b></span></div>
      <div className="dk-settings-group dk-perf-panel">
        <div className="dk-perf-top"><h2>内存趋势</h2><span>采样峰值 {formatBytes(max)}</span>{memoryEnabled &&
          <button type="button" className="dk-button is-ghost" onClick={() => void appSettings?.mainCommand("go:memory").catch(() => toast.error("请先打开主窗口"))}>内存明细与释放</button>}</div>
        <div className="dk-perf-bars" aria-hidden="true">{trend.map((n,i) => <i key={i} style={{ height: (n / max * 100) + "%" }} />)}</div>
        <p>显示最近 40 次采样。工作集可能重复计算共享内存。速度仅计本机传输任务和加密副本分块。{!memoryEnabled && "在通用设置开启资源用量后，可查看进程明细。"}</p>
      </div>
      <div className="dk-settings-group dk-perf-panel">
        <div className="dk-perf-top"><h2>读取与预览</h2><span>近 15 分钟</span></div>
        <div className="dk-perf-counts">{(["本机命中","部分命中","网络响应","离线目录","失败"]).map((v,i) =>
          <span key={v}>{v} <b>{[reads.hit,reads.partial,reads.remote,reads.offline,reads.failed][i]}</b></span>)}</div>
        {sample.covers && <div className="dk-perf-counts"><span>封面队列</span><span>等待 {sample.covers.waiting}</span>
          <span>读取 {sample.covers.reading}</span><span>待显示 {sample.covers.painting}</span></div>}
        <table><thead><tr><th>操作</th><th>样本</th><th>中位数</th><th>P95</th></tr></thead><tbody>
          {(Object.keys(timing) as (keyof typeof timing)[]).map(k => <tr key={k}><td>{timing[k]}</td><td>{sample.times[k].count}</td>
            <td>{ms(sample.times[k].median)}</td><td>{ms(sample.times[k].p95)}</td></tr>)}
        </tbody></table>
        <p>读取按请求到收到响应头计时。预览从桌面窗口接收打开指令计到原图或视频首帧可显示。每类每分钟最多保留 256 个耗时样本，P95 表示 95% 的样本不超过该耗时。</p>
      </div>
      <div className="dk-settings-group dk-perf-panel">
        <div className="dk-perf-top"><h2>界面长任务</h2><span>近 15 分钟</span></div>
        <div className="dk-perf-counts">{["50–99","100–199","200–499","≥ 500"].map((label,i) => <span key={label}>{label} ms <b>{sample.slow[i]} 次</b></span>)}</div>
        <p>最长界面任务 {ms(sample.longest || null)} · 最大主进程计时延迟 {ms(sample.mainDelay || null)}。只统计 50 ms 及以上的事件。</p>
        {sample.stalls.length > 0 && <div className="dk-perf-stalls"><p>近期卡顿 · 每 5 秒汇总窗口内最长的一次</p>
          {sample.stalls.map((item,i) => <div key={i}><time>{new Date(item.at).toLocaleTimeString()}</time><span>{processNames[item.kind] ?? "其他窗口"}</span><b>{item.duration} ms</b></div>)}
        </div>}
      </div>
    </>}
  </div>;
}
