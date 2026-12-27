/** 主进程各模块共用的固定地址、窗口尺寸与随附程序的位置。 */
import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { APP_ORIGIN } from "../gateway.js";

/** 编译输出目录（dist/）；preload 与 connect 页面的位置都以它为准。 */
export const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const LOCAL_DIR_URL = pathToFileURL(path.join(here, "..", "connect")).href + "/";
export const CONNECT_URL = LOCAL_DIR_URL + "index.html";
export const DIAGNOSE_URL = LOCAL_DIR_URL + "diagnose.html";
export const DESKTOP_URL = APP_ORIGIN + "/desktop/";
export const CONNECTION_EDITOR_HEIGHT = 316;
export const CONNECTION_EDITOR_MANUAL_HEIGHT = 596;
export const CONNECTION_SHEET_TITLEBAR = 32;

/** Chromium 的代理描述（「PROXY h:p; DIRECT」）转为 yt-dlp 的 --proxy 地址，带上手动代理的账号；直连时为 null。 */
export function proxyUrl(value: string, credentials: { username: string; password: string } | null): string | null {
  const first = value.split(";")[0]?.trim() ?? "";
  const match = /^(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+(\S+)$/i.exec(first);
  if (!match) return null;
  const scheme = match[1].toUpperCase() === "PROXY" ? "http" : match[1].toUpperCase() === "HTTPS" ? "https" : match[1].toUpperCase() === "SOCKS4" ? "socks4" : "socks5";
  const login = credentials ? `${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@` : "";
  return `${scheme}://${login}${match[2]}`;
}

/** Windows Hello 验证小程序：安装版在 resources/hello，开发运行用 vendor/hello/。没有时不能使用 Windows Hello。 */
export function helloPath(): string | null {
  const file = app.isPackaged ? path.join(process.resourcesPath, "hello", "tessera-hello.exe") : path.join(here, "../vendor/hello", `win-${process.arch}`, "tessera-hello.exe");
  return fs.existsSync(file) ? file : null;
}

/** 随应用附带的 FFmpeg（本机下载任务封装 M3U8，§7.9）：安装版在 Resources/ffmpeg，开发运行用 vendor/ffmpeg/<平台>-<架构>，都没有时找 PATH。 */
let ffmpegCache: string | null | undefined;
export function ffmpegPath(): string | null {
  if (ffmpegCache !== undefined) return ffmpegCache;
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const candidates = app.isPackaged ? [path.join(process.resourcesPath, "ffmpeg", exe)]
    : [path.join(app.getAppPath(), "vendor", "ffmpeg", `${process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : process.platform}-${process.arch}`, exe)];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
  if (process.platform === "darwin") candidates.push("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg");
  ffmpegCache = candidates.find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } }) ?? null;
  return ffmpegCache;
}
