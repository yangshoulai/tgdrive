/** PDF 读到的页，按内容版本记住；私密文件只记在本页内存里。只有至少 3 页的文档才记，读到最后一页视为读完。 */
import { viewProgress } from "./view-progress";

const KEY = "tessera:pdf-position", LIMIT = 200, MIN_PAGES = 3;
type Saved = { page: number; pages: number; at: number };
const memory = new Map<string, Saved>();

function saved(): Record<string, Saved> {
  try { const value = JSON.parse(localStorage.getItem(KEY) ?? "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; }
}
function store(key: string, value: Saved | null) {
  const entries = Object.entries(saved()).filter(([item]) => item !== key);
  if (value) entries.push([key, value]);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(entries.slice(-LIMIT)))); } catch { /* 存储不可用时不记位置 */ }
}

export function readPage(key: string | null, remember: boolean, pages: number): number | undefined {
  const value = key ? remember ? saved()[key] : memory.get(key) : undefined;
  return value && value.pages === pages && value.page > 1 && value.page < pages ? value.page : undefined;
}

export function writePage(key: string, remember: boolean, page: number, pages: number) {
  if (pages < MIN_PAGES) return;
  const value = { page, pages, at: Date.now() };
  if (!remember) { memory.set(key, value); return; }
  store(key, value);
  // 刚打开还在第 1 页时不上传：断网打开时不能把其他设备的位置清掉。
  if (page > 1) viewProgress.record(key, page < pages ? page : 0, pages);
}

/** 另一台设备读得更晚时，用它的位置。 */
export async function syncPage(key: string | null, remember: boolean) {
  const remote = key && remember ? await viewProgress.lookup(key) : null;
  if (key && remote && (saved()[key]?.at ?? 0) < remote.at) store(key, remote.position > 0 ? { page: Math.round(remote.position), pages: Math.round(remote.total), at: remote.at } : null);
}
