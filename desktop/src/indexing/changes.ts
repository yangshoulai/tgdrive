// 应用自己发出的写请求对应哪些索引变化（docs/smart-index-design.md §17.6）。
// 服务器的增量清单只含新建与覆盖写入；移动、删除、还原由这里给出路径，只重新核对涉及的部分。

/** paths 要重新核对的文件或文件夹（以 / 结尾）；空数组表示只有新建或覆盖，增量清单能发现；all 表示说不清范围，需要核对全部目录。
 *  edited 是刚从这台电脑直接保存的文件：内容出自本机，小的文本可以取回内存分析，不用等它再次保存到本机。 */
export type IndexChange = { paths: string[]; all?: boolean; edited?: string[];
  /** 回收站里有文件被永久删除，保留的分析结果要重新核对。 */ trash?: boolean };

const ROOT = "/api/user/v1";
/** 请求体里带路径、需要网关先读出来的接口（都是小 JSON）。 */
export const CHANGE_BODIES = new Set(["/move", "/move-checked", "/trash", "/delete", "/media/save", "/media/edit"].map(route => ROOT + route));

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
function parse(body: string | null | undefined): Record<string, unknown> {
  try { const value = JSON.parse(body ?? ""); return value && typeof value === "object" ? value as Record<string, unknown> : {}; } catch { return {}; }
}

/** 返回 undefined 表示这个请求不影响索引。私密空间的写入不进索引。 */
export function indexChange(method: string, pathname: string, body?: string | null, search?: URLSearchParams): IndexChange | undefined {
  if (!pathname.startsWith(ROOT + "/") || !["POST", "PUT"].includes(method)) return undefined;
  const route = pathname.slice(ROOT.length), value = parse(body);
  // 索引里的路径不带开头的 /，也不含系统区。
  const only = (list: unknown[]): string[] => [...new Set(list.filter(text).map(item => item.replace(/^\/+/, "")))].filter(item => item && !item.startsWith(".tgdrive/"));
  if (route === "/trash" || route === "/delete") {
    const paths = Array.isArray(value.paths) ? only(value.paths) : [];
    return paths.length ? { paths } : Array.isArray(value.paths) ? undefined : { paths: [], all: true };
  }
  if (route === "/trash/purge") return { paths: [], trash: true };
  if (route === "/move" || route === "/move-checked") {
    const items = Array.isArray(value.items) ? value.items as { from?: unknown; to?: unknown }[] : [value];
    const paths = only(items.flatMap(item => [item?.from, item?.to]));
    // 「保留两者」由服务器决定最终名称，请求里看不出来。
    return { paths, all: !paths.length || (value.conflict ?? "skip") !== "skip" };
  }
  // 歌词、字幕与标签写进文件的元数据，原件不变。
  if (route === "/media/save" || route === "/media/edit") return text(value.path) ? { paths: only([value.path]) } : { paths: [], all: true };
  // 还原时可能因重名改名；移入移出私密空间和助手执行的操作都不在这里解析路径。
  if (["/trash/restore", "/private/transfer"].includes(route) || /^\/assistant\/actions\/[\w-]+\/(?:confirm|undo)$/.test(route)) return { paths: [], all: true };
  if (route === "/files" && method === "PUT" && text(search?.get("path"))) {
    const edited = only([search!.get("path")]);
    return edited.length ? { paths: edited, edited } : undefined;
  }
  if (route === "/files" || route === "/files/instant" || route === "/copy" || route === "/copy-checked" || /^\/uploads\/[\w-]+\/complete$/.test(route) || /\/save$/.test(route)) return { paths: [] };
  return undefined;
}
