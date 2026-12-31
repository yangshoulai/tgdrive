/** 模型与渠道的名称：选择器里的排序、复制渠道时的默认名称。 */
const COLLATOR = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

type Named = { id: number; model: string; display_name: string | null; channel_name?: string | null };

/** 模型选择器的顺序：按显示名称（没有时用模型 ID），不分大小写，数字按大小比；同名的按渠道名称。
    只用于显示。服务端返回的顺序不变，没有默认模型时仍取管理员排在最前的那个。 */
export function sortModels<T extends Named>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => COLLATOR.compare(a.display_name || a.model, b.display_name || b.model)
    || COLLATOR.compare(a.channel_name ?? "", b.channel_name ?? "") || a.id - b.id);
}

/** 副本的名称：「名称 副本」，已有时加编号；太长时截短原名，不超过 limit 个字符。 */
export function copyName(name: string, existing: readonly string[], limit = 40): string {
  const taken = new Set(existing), base = name.replace(/ 副本( \d+)?$/, "");
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? " 副本" : ` 副本 ${index}`;
    const candidate = base.slice(0, limit - suffix.length).trimEnd() + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}
