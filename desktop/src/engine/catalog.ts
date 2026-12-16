// 只在存储线程内保留当前空间的清单。筛选、排序覆盖整份清单，IPC 仅传当前页。
export type StorageEntry = {
  path: string; etag: string; size: number; bytes: number; state: "available" | "pinned";
  progress: number; usedAt: number; error?: string;
};
export type StorageQuery = {
  page: number; size: number; filter: string; type: string; query: string; includePrivate: boolean;
  sort: { key: "name" | "status" | "size" | "time"; desc: boolean } | null;
};

const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
// 本机清单只有路径，沿用网页 taskType(name) 在没有 MIME 时的扩展名归类。
export function fileType(name: string) {
  if (/\.(png|jpe?g|gif|webp|avif|bmp|svg|ico|heic)$/.test(name)) return "image";
  if (/\.(mp3|wav|ogg|oga|opus|flac|m4a|aac)$/.test(name)) return "audio";
  if (/\.(mp4|webm|mov|mkv|avi|m4v|ogv)$/.test(name)) return "video";
  if (/\.(pdf|docx?|dotx?|odt|rtf|pages|wps|epub|xlsx?|xlsm|xltx?|ods|numbers|et|pptx?|potx?|odp|key|dps)$/.test(name)) return "document";
  if (/\.(js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cc|cpp|cxx|h|hpp|cs|sh|bash|zsh|ps1|bat|html?|css|scss|sass|less|vue|svelte|sql|rb|php|swift|kt|kts|scala|dart|gradle|lua|diff|patch|md|markdown|mdx|rst|txt|json|jsonc|jsonl|ndjson|geojson|ipynb|csv|tsv|log|xml|ya?ml|toml|ini|conf|cfg|properties|env|gitignore|editorconfig|lrc|srt|vtt)$/.test(name)
    || /(^|\/)(dockerfile|makefile|\.env(\.[\w.-]+)?)$/.test(name)) return "text";
  if (/\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|dmg|iso)$/.test(name)) return "archive";
  return "other";
}

export function storagePage(rows: StorageEntry[], options: StorageQuery) {
  const counts = { pinned: 0, available: 0, saving: 0, secret: 0, all: rows.length, plainBytes: 0 };
  const query = options.query.trim().toLowerCase(), sort = options.sort;
  const visible = rows.filter(row => {
    const saving = row.progress < 1;
    if (row.path.startsWith(".tgdrive/private/")) counts.secret++;
    else counts.plainBytes += row.bytes;
    if (row.state === "pinned") saving ? counts.saving++ : counts.pinned++;
    else counts.available++;
    if (options.filter !== "all" && (options.filter === "saving"
      ? row.state !== "pinned" || !saving : row.state !== options.filter || saving)) return false;
    if (!query && !options.type) return true;
    const path = row.path.toLowerCase();
    return path.includes(query) && (!options.type || fileType(path) === options.type);
  });
  if (sort) {
    const field = (row: StorageEntry) => sort.key === "name" ? row.path.slice(row.path.lastIndexOf("/") + 1)
      : row.progress < 1 ? "" : "/" + row.path.slice(0, row.path.lastIndexOf("/") + 1);
    const direction = sort.desc ? -1 : 1;
    visible.sort((a, b) => direction * (sort.key === "size" ? a.size - b.size :
      sort.key === "time" ? a.usedAt - b.usedAt : collator.compare(field(a), field(b))));
  }
  const page = Math.min(options.page, Math.max(1, Math.ceil(visible.length / options.size)));
  return { counts, total: visible.length, page, items: visible.slice((page - 1) * options.size, page * options.size) };
}
