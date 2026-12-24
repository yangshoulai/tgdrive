/** 输入框用上下方向键取回发过的消息，与命令行一致：正在写的内容先收起来，翻回最后时还原。 */
export type Recall = { index: number; text: string; draft: string } | null;

/** entries 从旧到新。返回 null 表示没有可翻的，方向键照常移动光标。 */
export function recall(entries: readonly string[], state: Recall, current: string, direction: "up" | "down"): { state: Recall; text: string } | null {
  // 取回的内容被改过，就当作新写的草稿。
  const active = state && state.text === current && entries[state.index] === state.text ? state : null;
  if (direction === "down") {
    if (!active) return null;
    const index = active.index + 1;
    return index < entries.length ? { state: { ...active, index, text: entries[index] }, text: entries[index] } : { state: null, text: active.draft };
  }
  let index = (active ? active.index : entries.length) - 1;
  while (index >= 0 && entries[index] === current) index--;
  return index < 0 ? null : { state: { index, text: entries[index], draft: active ? active.draft : current }, text: entries[index] };
}

/** 去掉空白和连续重复的。 */
export const recallEntries = (texts: readonly (string | null | undefined)[]): string[] =>
  texts.filter((text): text is string => Boolean(text?.trim())).filter((text, index, all) => text !== all[index - 1]);
