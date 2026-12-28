/**
 * 文件操作的撤销：提示里的「撤销」、⌘Z／Ctrl+Z 与「最近操作」共用同一份记录和同一套规则。
 * 普通空间的文件按版本核对后移回；文件夹与私密空间没有版本条件，原位置有同名文件时跳过，不覆盖任何内容。
 */
import * as api from "../api";

export type Change = {
  title: string; time: number; items: api.VersionedMove[];
  /** 整个移动或改名的文件夹。并入已有同名文件夹的不记录：移回会带走那里原有的内容。 */
  folders?: { from: string; to: string }[];
  /** 回收站编号。root 是私密空间时走私密回收站。 */
  trash?: string[]; root?: string;
  /** 完成提示里的「撤销」：用其他方式撤销后撤下那条提示。 */ action?: { label: string; onClick: () => void };
};
export type Journal = { entries: Change[]; update: (fn: (items: Change[]) => Change[]) => void; undo: (entry: Change) => void };

export const changeCount = (entry: Change) => entry.trash?.length ?? entry.items.length + (entry.folders?.length ?? 0);

/** 从移动结果里整理出可以撤销的部分，没有时返回 null。 */
export function movedChange(title: string, targets: { key: string; etag?: string }[], results: api.MoveItemResult[]): Change | null {
  const etags = new Map(targets.map(target => [target.key, target.etag])), items: api.VersionedMove[] = [], folders: { from: string; to: string }[] = [];
  for (const { from, to, moved, merged, error } of results) {
    if (!moved || !to || error || !etags.has(from)) continue;
    const etag = etags.get(from);
    if (etag !== undefined) items.push({ from, to, etag });
    else if (!merged) folders.push({ from, to });
  }
  return items.length || folders.length ? { title, time: Date.now(), items, ...(folders.length ? { folders } : {}) } : null;
}

/** 撤销一条记录。rest 是没能撤销的部分（文件已变化或原位置有同名文件），全部撤销时为 null。 */
export async function undoChange(entry: Change): Promise<{ message: string; rest: Change | null }> {
  if (settled.has(entry)) return { message: "这次操作已经撤销过了", rest: null };
  const outcome = await revert(entry);
  settled.add(entry);
  return outcome;
}
/** 已经撤销的记录：同一次操作的提示、快捷键和历史记录都能触发撤销，只执行一次。 */
const settled = new WeakSet<Change>();

async function revert(entry: Change): Promise<{ message: string; rest: Change | null }> {
  if (entry.trash) {
    await api.restoreTrash(entry.trash, entry.root);
    return { message: `已从回收站还原 ${entry.trash.length} 项`, rest: null };
  }
  const { items, folders = [] } = entry, back = <T extends { from: string; to: string }>(list: T[]) => list.map(item => ({ ...item, from: item.to, to: item.from }));
  const results: api.MoveItemResult[] = [];
  if (items.length) results.push(...(api.isPrivatePath(items[0].from) ? await api.moveFiles(back(items).map(({ from, to }) => ({ from, to })), "skip") : await api.moveChecked(back(items))).results);
  if (folders.length) results.push(...(await api.moveFiles(back(folders), "skip")).results);
  const done = new Set(results.filter(item => item.moved && !item.skipped && !item.error).map(item => item.from));
  if (!done.size) throw new Error("文件已变化或原位置不可用，未覆盖同名文件。");
  const rest = { ...entry, items: items.filter(item => !done.has(item.to)), ...(entry.folders ? { folders: folders.filter(item => !done.has(item.to)) } : {}) };
  const left = changeCount(rest);
  return { message: `已撤销「${entry.title}」${done.size} 项${left ? `，跳过 ${left} 项` : ""}`, rest: left ? rest : null };
}
