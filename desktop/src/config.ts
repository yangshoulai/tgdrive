// 应用设置：保存在 userData/settings.json。M0 只有服务器地址与代理，其余设置见 docs/desktop-client-design.md §6。
import { app, type Session } from "electron";
import { normalPath } from "./assistant-access.js";
import fs from "node:fs";
import path from "node:path";
import { replaceSync } from "./replace.js";

/** 手动代理可带账号：密码只以 safeStorage 加密后的 base64（secret）保存，连接页读不到。 */
export type ProxyConfig = { mode: "system" } | { mode: "direct" } | { mode: "fixed"; rules: string; bypass?: string; username?: string; secret?: string };
/** 本机存储（§6）：预览时自动保存、最多占用（GiB）、下载连接数（各文件共用）、存储位置（null 为应用数据目录下的 storage）。 */
export type StoreConfig = { autoSave: boolean; capGiB: number; connections: number; location: string | null; /** 私密文件也保存到本机（默认关闭）。 */ privateCopies: boolean };
/** 下载与传输（§6）：下载位置（null 为系统「下载」文件夹）、每次询问、上传与下载限速（KiB/s，0 不限）、有任务时阻止睡眠。 */
export type TransferConfig = { downloadDir: string | null; askEveryTime: boolean; downloadLimitKiB: number; uploadLimitKiB: number; preventSleep: boolean };
const CLIP_TYPES = ["image", "video", "audio", "document", "text", "archive", "other"] as const;
export type ClipType = typeof CLIP_TYPES[number];
export type ImageHostConfig = { types: ClipType[]; monitor: boolean; folder: string | null; shareToken: string | null; maxItems: number; linkFormat: "direct" | "markdown" };
/** 通知的种类（§6「通知」）：按种类开关。 */
export type NotifyKind = "transfers" | "offline" | "failures" | "changes" | "assistant";
/** 通用、外观、私密空间与高级设置（§6）。 */
export type GeneralConfig = {
  /** 关闭窗口时缩到菜单栏；false 时退出应用。 */ closeToTray: boolean;
  /** 开机启动（启动后只出现在菜单栏）。 */ openAtLogin: boolean;
  notify: Record<NotifyKind, boolean>;
  appearance: "system" | "light" | "dark";
  density: "standard" | "compact";
  /** 锁屏或睡眠时锁定私密空间。 */ lockOnSleep: boolean;
  /** 状态栏显示当前应用的 CPU 和内存占用。 */ showResourceUsage: boolean;
  /** 硬件加速：关闭后重启生效。 */ hardwareAcceleration: boolean;
  /** 检查新版本：正式版、包含预发布版或关闭（§6「自动更新」）。 */ updates: "release" | "prerelease" | "off";
  /** 窗口回到前台时，剪贴板里有新的网址就提示离线下载（只在本机检查，不点击不发送）。 */ clipboardOffer: boolean;
  /** 磁力下载的网络：proxy 只经应用的网络代理（没有代理时不连接）；direct 直接连接节点并使用 DHT。 */ magnetNetwork: "proxy" | "direct";
  /** 智能索引（按设备）：默认关闭；只能经主进程的确认框开启（smart-index:enable），关闭时不创建索引控制器。 */ smartIndex: boolean;
  /** 文件夹同步（按设备）：默认关闭；关闭时不启动同步线程，已添加的文件夹保留在列表里。 */ folderSync: boolean;
};
export type AppConfig = { server: string | null; proxy: ProxyConfig; store: StoreConfig; transfer: TransferConfig; general: GeneralConfig };

const DEFAULT_STORE: StoreConfig = { autoSave: true, capGiB: 20, connections: 4, location: null, privateCopies: false };
const DEFAULT_TRANSFER: TransferConfig = { downloadDir: null, askEveryTime: false, downloadLimitKiB: 0, uploadLimitKiB: 0, preventSleep: true };
const DEFAULT_IMAGE_HOST: ImageHostConfig = { types: [...CLIP_TYPES], monitor: false, folder: null, shareToken: null, maxItems: 50, linkFormat: "direct" };
export const DEFAULT_GENERAL: GeneralConfig = {
  closeToTray: true, openAtLogin: false, notify: { transfers: true, offline: true, failures: true, changes: true, assistant: true },
  appearance: "system", density: "standard", lockOnSleep: true, hardwareAcceleration: true, updates: "release", clipboardOffer: true, showResourceUsage: false,
  magnetNetwork: "proxy", smartIndex: false, folderSync: false,
};
const DEFAULTS: AppConfig = { server: null, proxy: { mode: "system" }, store: DEFAULT_STORE, transfer: DEFAULT_TRANSFER, general: DEFAULT_GENERAL };
const file = () => path.join(app.getPath("userData"), "settings.json");

export function loadConfig(): AppConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), "utf8")) as Partial<AppConfig>;
    return { server: typeof raw.server === "string" ? raw.server : null, proxy: normalizeProxy(raw.proxy), store: normalizeStore(raw.store), transfer: normalizeTransfer(raw.transfer), general: normalizeGeneral(raw.general) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(config: AppConfig) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const temp = file() + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(config, null, 2));
  replaceSync(temp, file());
}

/** 规范化服务器地址：只保留协议、主机和端口；只接受 http／https。 */
export function normalizeServer(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("请填写服务器地址");
  let text = value.trim();
  if (!/^[a-z]+:\/\//i.test(text)) text = "https://" + text;
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("请输入有效的服务器地址，例如 https://files.example.com"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("服务器地址只支持 http 或 https");
  if (url.username || url.password) throw new Error("服务器地址中不能包含账号或密码");
  return url.origin;
}

export function normalizeProxy(value: unknown): ProxyConfig {
  const item = value as Partial<{ mode: string; rules: string; bypass: string; username: string; secret: string }> | undefined;
  if (item?.mode === "direct") return { mode: "direct" };
  if (item?.mode === "fixed" && typeof item.rules === "string" && item.rules.trim()) {
    const username = typeof item.username === "string" && item.username.trim() ? item.username.trim() : undefined;
    return { mode: "fixed", rules: item.rules.trim(), bypass: typeof item.bypass === "string" ? item.bypass.trim() : undefined,
      ...(username ? { username, ...(typeof item.secret === "string" && item.secret ? { secret: item.secret } : {}) } : {}) };
  }
  return { mode: "system" };
}

export async function applyProxy(session: Session, proxy: ProxyConfig) {
  // 先丢弃旧代理的认证缓存，避免改用同地址的另一个账号时带上已缓存的密码。
  await session.clearAuthCache();
  if (proxy.mode === "direct") await session.setProxy({ mode: "direct" });
  else if (proxy.mode === "fixed") await session.setProxy({ mode: "fixed_servers", proxyRules: proxy.rules, proxyBypassRules: proxy.bypass || "<local>" });
  else await session.setProxy({ mode: "system" });
  await session.closeAllConnections();
  // 最后一批旧连接可能已在关闭前写回认证缓存。
  await session.clearAuthCache();
}

export function normalizeTransfer(value: unknown): TransferConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<TransferConfig>;
  const limit = Number(raw.downloadLimitKiB), upload = Number(raw.uploadLimitKiB);
  return {
    downloadDir: typeof raw.downloadDir === "string" && path.isAbsolute(raw.downloadDir) ? raw.downloadDir : null,
    askEveryTime: raw.askEveryTime === true,
    downloadLimitKiB: Number.isFinite(limit) && limit > 0 ? Math.min(Math.round(limit), 10_000_000) : 0,
    uploadLimitKiB: Number.isFinite(upload) && upload > 0 ? Math.min(Math.round(upload), 10_000_000) : 0,
    preventSleep: raw.preventSleep !== false,
  };
}

export function normalizeImageHost(value: unknown): ImageHostConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<ImageHostConfig>;
  const folder = typeof raw.folder === "string" ? raw.folder.replace(/\/$/, "") : "";
  const token = typeof raw.shareToken === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(raw.shareToken.trim()) ? raw.shareToken.trim() : null;
  const count = Number(raw.maxItems);
  const valid = folder && normalPath(folder + "/") && token;
  const selected = raw.types;
  const types = Array.isArray(selected) ? CLIP_TYPES.filter(t => selected.includes(t)) : [...DEFAULT_IMAGE_HOST.types];
  return { types, monitor: raw.monitor === true, folder: valid ? folder + "/" : null, shareToken: valid || null, maxItems: Number.isFinite(count) ? Math.min(500, Math.max(1, Math.round(count))) : DEFAULT_IMAGE_HOST.maxItems,
    linkFormat: raw.linkFormat === "markdown" ? "markdown" : "direct" };
}

export function normalizeStore(value: unknown): StoreConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<StoreConfig>;
  const cap = Number(raw.capGiB), connections = Number(raw.connections);
  return {
    autoSave: raw.autoSave !== false,
    capGiB: Number.isFinite(cap) && cap >= 1 ? Math.min(Math.round(cap), 100_000) : DEFAULT_STORE.capGiB,
    connections: Number.isFinite(connections) && connections >= 1 ? Math.min(Math.round(connections), 16) : DEFAULT_STORE.connections,
    location: typeof raw.location === "string" && path.isAbsolute(raw.location) ? raw.location : null,
    privateCopies: raw.privateCopies === true,
  };
}

/** 通用设置：未知或缺少的字段用默认值；patch 只改给出的字段。 */
export function normalizeGeneral(value: unknown, base: GeneralConfig = DEFAULT_GENERAL): GeneralConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<Record<keyof GeneralConfig, unknown>>;
  const flag = (name: keyof GeneralConfig) => typeof raw[name] === "boolean" ? raw[name] as boolean : base[name] as boolean;
  const pick = <T extends string>(name: keyof GeneralConfig, allowed: readonly T[]) => allowed.includes(raw[name] as T) ? raw[name] as T : base[name] as T;
  const notify = { ...base.notify };
  if (raw.notify && typeof raw.notify === "object") {
    for (const kind of Object.keys(notify) as NotifyKind[]) {
      const next = (raw.notify as Record<string, unknown>)[kind];
      if (typeof next === "boolean") notify[kind] = next;
    }
  }
  return {
    closeToTray: flag("closeToTray"), openAtLogin: flag("openAtLogin"), notify,
    appearance: pick("appearance", ["system", "light", "dark"] as const),
    density: pick("density", ["standard", "compact"] as const), lockOnSleep: flag("lockOnSleep"), hardwareAcceleration: flag("hardwareAcceleration"),
    updates: pick("updates", ["release", "prerelease", "off"] as const), clipboardOffer: flag("clipboardOffer"),
    showResourceUsage: flag("showResourceUsage"),
    magnetNetwork: pick("magnetNetwork", ["proxy", "direct"] as const),
    smartIndex: flag("smartIndex"), folderSync: flag("folderSync"),
  };
}
