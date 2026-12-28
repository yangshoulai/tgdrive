// 仅保留内存中的固定类别和时长，最多 15 个分钟桶。绝不保存地址、路径或请求正文。
type Metric = "cover" | "content" | "directory" | "image" | "video";
function bucket(minute: number) {
  return { minute, slow: [0, 0, 0, 0], longest: 0, mainDelay: 0,
    reads: { hit: 0, partial: 0, remote: 0, offline: 0, failed: 0 },
    samples: { cover: [] as number[], content: [] as number[], directory: [] as number[], image: [] as number[], video: [] as number[] } };
}
const history: ReturnType<typeof bucket>[] = [];
const stalls: { at: number; duration: number; kind: string }[] = [];
const openings = new Map<string, number>();
function current() {
  const minute = Math.floor(Date.now() / 60000);
  if (history.at(-1)?.minute !== minute) {
    history.push(bucket(minute));
    if (history.length > 15) history.shift();
  }
  return history.at(-1)!;
}
function time(key: Metric, ms: number) {
  const values = current().samples[key];
  if (values.length >= 256) values.shift();
  values.push(Math.max(0, Math.round(ms)));
}
export function recordRead(pathname: string, response: Response | null, ms: number) {
  if (!/^\/api\/user\/v1\/(?:private\/)?(?:thumbnail|content|list)$/.test(pathname)) return;
  const category = pathname.endsWith("/thumbnail") ? "cover" : pathname.endsWith("/content") ? "content" : pathname.endsWith("/list") ? "directory" : null;
  if (!category) return;
  const mark = response?.headers.get("x-tessera-local"), via = mark === "synced" ? "hit" : mark;
  const source = !response || !response.ok && response.status !== 304 ? "failed" : via === "hit" || via === "partial" || via === "offline" ? via : "remote";
  current().reads[source]++;
  time(category, ms);
}
export function startPreview(kind: "image" | "video") { openings.set(kind, performance.now()); }
export function finishPreview(kind: string) {
  const start = openings.get(kind);
  openings.delete(kind);
  if (start === undefined || (kind !== "image" && kind !== "video")) return;
  const ms = performance.now() - start;
  if (ms < 120000) time(kind, ms);
}
export function recordMainDelay(ms: number) {
  if (ms >= 50) current().mainDelay = Math.max(current().mainDelay, ms);
}
export function recordLongTasks(counts: unknown, longest: unknown, kind: string) {
  if (!Array.isArray(counts) || counts.length !== 4 || !counts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10000)
      || typeof longest !== "number" || !Number.isFinite(longest) || longest < 50) return;
  const b = current();
  counts.forEach((count, i) => b.slow[i] += count);
  b.longest = Math.max(b.longest, Math.round(longest));
  if (longest >= 100) {
    stalls.unshift({ at: Date.now(), duration: Math.round(longest), kind });
    if (stalls.length > 8) stalls.pop();
  }
}
export function resetPerformance() { history.length = 0; stalls.length = 0; openings.clear(); }
export function performanceSnapshot() {
  const now = current();
  const recent = history.filter(b => b.minute > now.minute - 15 && b.minute <= now.minute);
  const reads = bucket(0).reads;
  for (const b of recent) for (const key of Object.keys(reads) as (keyof typeof reads)[]) reads[key] += b.reads[key];
  const metric = (key: Metric) => {
    const values = recent.flatMap(b => b.samples[key]).sort((a, b) => a - b);
    return { count: values.length, median: values[Math.ceil(values.length / 2) - 1] ?? null, p95: values[Math.ceil(values.length * 0.95) - 1] ?? null };
  };
  return { stalls: stalls.filter(item => item.at >= (now.minute - 14) * 60000), reads, longest: Math.max(...recent.map(b => b.longest)), mainDelay: Math.max(...recent.map(b => b.mainDelay)),
    slow: now.slow.map((_,i) => recent.reduce((n,b) => n + b.slow[i], 0)),
    times: { directory: metric("directory"), cover: metric("cover"), content: metric("content"), image: metric("image"), video: metric("video") } };
}

/** 只对出现卡顿的上一分钟写一次分类汇总，正常使用不产生周期日志。 */
export function previousStalls() {
  const minute = Math.floor(Date.now() / 60000) - 1;
  const item = history.find(b => b.minute === minute);
  if (!item || !(item.longest || item.mainDelay)) return null;
  return { minute, counts: item.slow, longestMs: item.longest, mainDelayMs: item.mainDelay };
}
