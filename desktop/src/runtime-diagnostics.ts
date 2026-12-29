/** 桌面进程诊断。窗口只记录用途和编号，不记录标题、页面地址、文件名或私密路径。 */
import { app, BrowserWindow, ipcMain, powerMonitor, type WebContents } from "electron";
import fs from "node:fs";
import path from "node:path";
import { RECOGNIZER, windowKind } from "./resource-usage.js";
import { coverTrace } from "./cover-trace.js";
import { errorSummary, MainLog, parseCoverReport, parseVideoReport, scriptPosition } from "./diagnostics.js";

import { finishPreview, previousStalls, recordLongTasks, recordMainDelay } from "./performance.js";

const mib = (bytes: number) => Math.round(bytes / 1048576);
const COVER_BURST = 40;

export function processSnapshot() {
  const windows = new Map<number, string>();
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents;
    if (!contents.isDestroyed()) windows.set(contents.getOSProcessId(), windowKind(contents.getURL()) + "#" + contents.id);
  }
  return app.getAppMetrics().map(item => ({
    type: item.type, window: windows.get(item.pid) ?? (item.name === RECOGNIZER || item.serviceName === RECOGNIZER ? "recognizer" : undefined), memoryMiB: Math.round(item.memory.workingSetSize / 1024),
  }));
}

export function monitorRuntime(log: MainLog, storage?: () => string) {
  const marker = path.join(app.getPath("userData"), "logs", "session.active");
  // 客户端被强制结束或原生进程直接崩溃时，不一定有机会执行任何退出回调。
  try {
    if (fs.existsSync(marker)) {
      const started = fs.statSync(marker).mtime.toISOString();
      log.write("warn", `上次运行未记录正常退出 started=${started}（可能为强制结束或断电）`);
    }
    fs.writeFileSync(marker, "", { mode: 0o600 });
  } catch { log.write("warn", "无法写入运行标记"); }

  // Monitor 不接管 Electron 的默认致命异常处理，也不在未知状态下尝试继续运行。
  process.on("uncaughtExceptionMonitor", (error, origin) => log.fatal(origin, error));
  process.on("unhandledRejection", reason => log.write("error", "主进程未处理的 Promise 拒绝", errorSummary(reason)));
  const warn = console.warn.bind(console), error = console.error.bind(console);
  for (const level of ["warn", "error"] as const) {
    const original = level === "warn" ? warn : error;
    console[level] = (...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      const channel = /^Error occurred in handler for '([a-z-]+:[a-z-]+)'/.exec(first)?.[1];
      const retired = /'([A-Za-z]{2,40}(?:\.[A-Za-z]{2,40})?)' is deprecated/.exec(first)?.[1];
      const source = channel ? "IPC " + channel : first.includes("deprecated") ? "过时接口" : "主进程";
      const detail = retired ?? errorSummary(args.find(value => value instanceof Error) ?? first);
      if (log.write(level, source, detail)) original(source, detail);
    };
  }

  let loggedMinute = -1;
  let suspended = false, lastCheck = performance.now();
  const timer = setInterval(() => {
    const now = performance.now(), delay = Math.round(now - lastCheck - 1000);
    lastCheck = now;
    if (!suspended) {
      recordMainDelay(delay);
      const summary = previousStalls();
      if (summary && summary.minute !== loggedMinute) {
        loggedMinute = summary.minute;
        log.write("info", "界面延迟汇总", summary);
      }
    }
    if (suspended || delay < 1000) return;
    log.write("warn", `主线程延迟 delayMs=${delay} rssMiB=${mib(process.memoryUsage.rss())} windows=${BrowserWindow.getAllWindows().length} storage=${storage?.() || "idle"}`);
  }, 1000);
  timer.unref();
  void app.whenReady().then(() => {
    powerMonitor.on("suspend", () => { suspended = true; });
    powerMonitor.on("resume", () => { suspended = false; lastCheck = performance.now(); });
  });
  app.on("quit", () => {
    clearInterval(timer);
    try { fs.rmSync(marker, { force: true }); } catch { /* 只影响下次运行的异常退出提示 */ }
  });
  app.on("child-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    log.write("error", "子进程退出", { type: details.type, service: /^[\w. -]{1,60}$/.test(details.name ?? details.serviceName ?? "") ? details.name ?? details.serviceName : undefined, reason: details.reason, exitCode: details.exitCode, systemErrorCode: details.systemErrorCode });
    void log.flush();
  });

  const labels = new WeakMap<WebContents, string>();
  let lastSnapshot = -Infinity;
  function captureMemory() {
    // 故障发生时留一份各进程内存，避免重启后只能看到新进程的占用。
    const now = performance.now();
    if (now - lastSnapshot < 30_000) return;
    lastSnapshot = now;
    try { log.write("info", "异常时进程内存", processSnapshot()); } catch { /* 进程可能正在退出 */ }
  }
  // 在各查看器的销毁监听器之前登记，异常退出时仍能区分窗口。
  app.on("browser-window-created", (_event, window) => {
    const contents = window.webContents, id = contents.id;
    const label = () => (labels.get(contents) ?? "unknown") + "#" + id;
    let stalled: number | undefined, loading = performance.now();
    contents.on("did-start-navigation", event => {
      if (event.isMainFrame && !event.isSameDocument) {
        labels.set(contents, windowKind(event.url));
        loading = performance.now();
      }
    });
    contents.on("did-finish-load", () => {
      const elapsed = Math.round(performance.now() - loading);
      if (elapsed >= 3000) log.write("warn", label(), "页面加载慢", { elapsedMs: elapsed });
    });
    contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) log.write("error", label(), "页面加载失败", { code });
    });
    contents.on("preload-error", (_event, _file, reason) => log.write("error", label(), "预加载失败", errorSummary(reason)));
    let coverBudget = COVER_BURST, coverRefill = performance.now();
    contents.on("console-message", event => {
      if (labels.get(contents) === "external") return;
      const cover = event.level === "info" ? parseCoverReport(event.message) : null;
      if (cover) {
        // 一个窗口每分钟最多补充 20 条，避免大目录逐个失败时刷满日志（重复的条目由日志自动合并）。
        const now = performance.now();
        coverBudget = Math.min(COVER_BURST, coverBudget + (now - coverRefill) / 3000);
        coverRefill = now;
        if (coverBudget >= 1) {
          coverBudget--;
          // 失败时附上这段时间里读取这个文件的每个请求（cover-trace.ts）：位置、首字节、收到多少、怎么结束。
          const requests = cover.title === "补封面失败" ? coverTrace.summary(Number(cover.detail.elapsedMs) + 5000, Number(cover.detail.sizeMiB)) : "";
          log.write(cover.title === "补封面跳过" ? "info" : "warn", label(), cover.title, requests ? { ...cover.detail, requests } : cover.detail);
        }
        return;
      }
      const video = event.level === "info" ? parseVideoReport(event.message) : null;
      if (video) { log.write(video.title === "视频画面已恢复" ? "info" : "warn", label(), video.title, video.detail); return; }
      if (event.level !== "error") return;
      const where = scriptPosition(event.sourceId, event.lineNumber);
      if (where || event.message.startsWith("Uncaught")) {
        log.write("error", label(), event.message.startsWith("Uncaught") ? "页面未捕获异常" : "页面错误", errorSummary(event.message), where);
      }
    });
    contents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      log.write("error", label(), "渲染进程退出", { reason: details.reason, exitCode: details.exitCode, rssMiB: mib(process.memoryUsage.rss()) });
      captureMemory();
      void log.flush();
    });
    window.on("unresponsive", () => {
      if (stalled !== undefined || suspended) return;
      stalled = performance.now();
      log.write("warn", label(), "窗口无响应", { visible: window.isVisible(), rssMiB: mib(process.memoryUsage.rss()) });
      captureMemory();
      void log.flush();
    });
    window.on("responsive", () => {
      if (stalled !== undefined) log.write("info", label(), "窗口恢复响应", { elapsedMs: Math.round(performance.now() - stalled) });
      stalled = undefined;
    });
  });

  ipcMain.on("diagnostics:histogram", (event, counts, peak) => {
    const kind = labels.get(event.sender);
    if (kind && kind !== "external" && event.senderFrame === event.sender.mainFrame && !suspended) recordLongTasks(counts, peak, kind);
  });
  ipcMain.on("diagnostics:preview-ready", event => {
    if (event.senderFrame === event.sender.mainFrame) finishPreview(labels.get(event.sender) ?? "");
  });
  ipcMain.on("diagnostics:long-task", (event, duration: unknown) => {
    const kind = labels.get(event.sender);
    if (!kind || kind === "external" || event.senderFrame !== event.sender.mainFrame || suspended) return;
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 500) {
      log.write("warn", kind + "#" + event.sender.id, "界面长任务", { durationMs: Math.round(duration) });
    }
  });
}
