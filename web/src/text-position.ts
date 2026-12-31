/** 文本的阅读位置：按内容版本记在本机（最多 200 个）。源码记最上面的行号，排版视图记滚动比例。私密文件只在本页内存里记住。 */
const KEY = "tessera:text-position", LIMIT = 200;
export type TextPosition = { line?: number; ratio?: number };
const session = new Map<string, TextPosition>();

function stored(storage: Pick<Storage, "getItem">): Record<string, TextPosition> {
  try {
    const value = JSON.parse(storage.getItem(KEY) ?? "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, TextPosition> : {};
  } catch { return {}; }
}
export function readTextPosition(key: string | null, remember: boolean, storage: Pick<Storage, "getItem"> = localStorage): TextPosition {
  if (!key) return {};
  const value = session.get(key) ?? (remember ? stored(storage)[key] : undefined);
  return value && typeof value === "object" ? value : {};
}
export function writeTextPosition(key: string | null, remember: boolean, change: TextPosition, storage: Pick<Storage, "getItem" | "setItem"> = localStorage) {
  if (!key) return;
  const value = { ...readTextPosition(key, remember, storage), ...change };
  if (!remember) { session.set(key, value); return; }
  const { [key]: _, ...rest } = stored(storage);
  try { storage.setItem(KEY, JSON.stringify(Object.fromEntries([...Object.entries(rest), [key, value]].slice(-LIMIT)))); } catch { /* 存储不可用时不记住 */ }
}
