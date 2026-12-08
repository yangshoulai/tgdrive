// 应用设置：保存在 userData/settings.json。M0 只有服务器地址与代理，其余设置见 docs/desktop-client-design.md §6。
import { app, type Session } from "electron";
import fs from "node:fs";
import path from "node:path";

export type ProxyConfig = { mode: "system" } | { mode: "direct" } | { mode: "fixed"; rules: string; bypass?: string };
/** 本机存储（§6）：预览时自动保存、最多占用（GiB）。存储位置在 M2b 加入。 */
export type StoreConfig = { autoSave: boolean; capGiB: number };
export type AppConfig = { server: string | null; proxy: ProxyConfig; store: StoreConfig };

const DEFAULT_STORE: StoreConfig = { autoSave: true, capGiB: 20 };
const DEFAULTS: AppConfig = { server: null, proxy: { mode: "system" }, store: DEFAULT_STORE };
const file = () => path.join(app.getPath("userData"), "settings.json");

export function loadConfig(): AppConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), "utf8")) as Partial<AppConfig>;
    return { server: typeof raw.server === "string" ? raw.server : null, proxy: normalizeProxy(raw.proxy), store: normalizeStore(raw.store) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(config: AppConfig) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const temp = file() + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(config, null, 2));
  fs.renameSync(temp, file());
}

/** 规范化服务器地址：只保留协议、主机和端口；只接受 http／https。 */
export function normalizeServer(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("请填写服务器地址");
  let text = value.trim();
  if (!/^[a-z]+:\/\//i.test(text)) text = "https://" + text;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("服务器地址只支持 http 或 https");
  return url.origin;
}

export function normalizeProxy(value: unknown): ProxyConfig {
  const item = value as Partial<{ mode: string; rules: string; bypass: string }> | undefined;
  if (item?.mode === "direct") return { mode: "direct" };
  if (item?.mode === "fixed" && typeof item.rules === "string" && item.rules.trim())
    return { mode: "fixed", rules: item.rules.trim(), bypass: typeof item.bypass === "string" ? item.bypass.trim() : undefined };
  return { mode: "system" };
}

export async function applyProxy(session: Session, proxy: ProxyConfig) {
  if (proxy.mode === "direct") await session.setProxy({ mode: "direct" });
  else if (proxy.mode === "fixed") await session.setProxy({ mode: "fixed_servers", proxyRules: proxy.rules, proxyBypassRules: proxy.bypass || "<local>" });
  else await session.setProxy({ mode: "system" });
  await session.closeAllConnections();
}

export function normalizeStore(value: unknown): StoreConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<StoreConfig>;
  const cap = Number(raw.capGiB);
  return { autoSave: raw.autoSave !== false, capGiB: Number.isFinite(cap) && cap >= 1 ? Math.min(cap, 100_000) : DEFAULT_STORE.capGiB };
}
