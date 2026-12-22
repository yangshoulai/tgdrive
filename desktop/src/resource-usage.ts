import type { BrowserWindow, ProcessMetric } from "electron";

function workingBytes(size: number) {
  return Number.isFinite(size) && size > 0 ? size * 1024 : 0;
}

/** 本机识别进程的名称（文字、语音、画面与含义模型都在这里运行）。 */
export const RECOGNIZER = "Tessera 本机识别";

/** 与诊断快照口径一致，统计 Electron 各进程的工作集。工作线程已计入宿主进程。 */
export function resourceUsage(processes: { cpu: { percentCPUUsage: number }; memory: { workingSetSize: number } }[]) {
  let cpu = 0, memoryBytes = 0;
  for (const process of processes) {
    const value = process.cpu.percentCPUUsage;
    if (Number.isFinite(value) && value > 0) cpu += value;
    memoryBytes += workingBytes(process.memory.workingSetSize);
  }
  return { cpu: Math.round(cpu * 10) / 10, memoryBytes };
}

export function windowKind(address: string) {
  try {
    const url = new URL(address);
    if (url.protocol === "file:") {
      if (url.pathname.endsWith("/indexing/reader.html")) return "indexReader";
      if (url.pathname.endsWith("/image-feedback.html")) return "imageFeedback";
      if (url.pathname.endsWith("/confirm.html")) return "confirm";
      return url.pathname.endsWith("/diagnose.html") ? "diagnose" : "connect";
    }
    if (url.origin !== "https://tessera.localhost") return "external";
    const name = url.searchParams.get("window");
    return name && ["image", "document", "video", "music", "mini", "settings"].includes(name) ? name : "workspace";
  } catch { return "unknown"; }
}

// 只返回固定的用途和字节数。一个进程可能承载多个窗口，工作集只计一次。
export function memoryDetails(processes: ProcessMetric[], windows: BrowserWindow[], idle: BrowserWindow[]) {
  const roles = new Map<number, Set<string>>();
  const busy = new Set<number>();
  for (const window of windows) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    const contents = window.webContents, pid = contents.getOSProcessId();
    const names = roles.get(pid) ?? new Set<string>();
    names.add(windowKind(contents.getURL()));
    roles.set(pid, names);
    if (!idle.includes(window)) busy.add(pid);
  }
  const rows = processes.map(item => {
    const names = roles.get(item.pid);
    const type = item.name === RECOGNIZER || item.serviceName === RECOGNIZER ? "recognizer" : item.type === "Browser" ? "main" : item.type === "GPU" ? "graphics"
      : item.type === "Tab" ? "renderer" : item.serviceName === "network.mojom.NetworkService" || item.name === "Network Service" ? "network"
      : item.serviceName === "audio.mojom.AudioService" || item.name === "Audio Service" ? "audio" : "helper";
    return { kinds: names ? [...names] : [type], idle: !!names && !busy.has(item.pid), bytes: workingBytes(item.memory.workingSetSize) };
  }).sort((a, b) => b.bytes - a.bytes);
  return { ...resourceUsage(processes), rows, idleCount: idle.length };
}

const IDLE_MS = 3 * 60_000;

/** 只在明确结束使用时调用 park，不能用 hide 事件推断空闲（迷你播放器也会隐藏音乐窗口）。 */
export function idleWindowTimers(isIdle: (window: BrowserWindow) => boolean) {
  const pending = new WeakMap<BrowserWindow, () => void>();
  function resume(window: BrowserWindow) { pending.get(window)?.(); }
  function park(window: BrowserWindow) {
    resume(window);
    window.hide();
    const cancel = () => {
      clearTimeout(timer);
      pending.delete(window);
      window.removeListener("closed", cancel);
      window.removeListener("show", cancel);
    };
    const timer = setTimeout(() => {
      cancel();
      if (!window.isDestroyed() && isIdle(window)) window.destroy();
    }, IDLE_MS);
    timer.unref();
    pending.set(window, cancel);
    window.once("closed", cancel);
    window.once("show", cancel);
  }
  return { park, resume };
}
