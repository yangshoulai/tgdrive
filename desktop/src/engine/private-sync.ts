// 仅保存在当前已解锁空间内。页摘要绑定路径、游标、内容版本和封面版本。
export type SyncFile = {
  key: string; etag: string; size: number; content_type?: string | null;
  thumbnails?: string[]; thumbnail_versions?: Record<string, string | number>;
};
export type SyncRule = { path: string; kind: "file" | "folder"; hash: string };
type Page = { revision: string; next: string | null; files: SyncFile[] };
type Work = { rule: SyncRule; cursor: string | null; pages: Page[]; changed: boolean };
type Request = { path: string; cursor: string | null; revision?: string };
type Options = {
  current: () => boolean;
  read: (rules: Request[]) => Promise<unknown>;
  apply: (rule: SyncRule, files: SyncFile[], unchanged: boolean) => Promise<void>;
  finish: (rule: SyncRule, pages: readonly Page[]) => Promise<void>;
};

function parsePage(request: Request, raw: unknown, known?: Page): Page {
  const invalid = () => new Error("私密同步清单不完整");
  if (!raw || typeof raw !== "object") throw invalid();
  const { revision, objects, count, next_cursor: next } = raw as Record<string, unknown>;
  if (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision)) throw invalid();
  if (objects === undefined) {
    if (!known || known.revision !== revision || known.next !== next || known.files.length !== count) throw invalid();
    return known;
  }
  const folder = request.path.endsWith("/");
  if (!Array.isArray(objects) || objects.length !== count || objects.length > (folder ? 400 : 1)) throw invalid();
  let last = request.cursor;
  for (const file of objects) {
    if (!file || typeof file.key !== "string" || file.key.endsWith("/") ||
        (folder ? !file.key.startsWith(request.path) : file.key !== request.path) ||
        (last && Buffer.compare(Buffer.from(file.key), Buffer.from(last)) <= 0) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.etag !== "string" || !file.etag ||
        (file.thumbnails != null && !Array.isArray(file.thumbnails))) throw invalid();
    last = file.key;
  }
  if (next !== null && (!folder || !objects.length || next !== last || typeof next !== "string")) throw invalid();
  return { revision, files: objects, next };
}

export class PrivateManifest {
  private readonly saved = new Map<string, Page[]>();
  private retained = 0;

  forget(hash: string) {
    for (const page of this.saved.get(hash) ?? []) this.retained -= page.files.length + 1;
    this.saved.delete(hash);
  }

  async sync(rules: SyncRule[], options: Options) {
    let pages = 0, reused = 0, received = 0;
    // 一次最多 64 条规则。每个请求可以只返回前一部分，未返回的下一次接着请求。
    for (let start = 0; start < rules.length; start += 64) {
      const work: Work[] = rules.slice(start, start + 64).map(rule => ({ rule, cursor: null, pages: [], changed: false }));
      while (work.length && options.current()) {
        const known = work.map(({ rule, pages, cursor }) => {
          const previous = this.saved.get(rule.hash);
          return !cursor || previous?.[pages.length - 1]?.next === cursor ? previous?.[pages.length] : undefined;
        });
        const requests = work.map(({ rule, cursor }, i) => ({ path: rule.path, cursor, revision: known[i]?.revision }));
        const result = await options.read(requests) as { pages?: unknown[] };
        if (!options.current()) break;
        if (!Array.isArray(result?.pages) || !result.pages.length || result.pages.length > requests.length)
          throw new Error("私密同步分页无效");
        const parsed = result.pages.map((value, i) => parsePage(requests[i], value, known[i]));
        const batch = work.splice(0, parsed.length);
        for (const [i, page] of parsed.entries()) {
          if (!options.current()) break;
          const entry = batch[i], old = page === known[i];
          pages++;
          if (old) reused++; else received += page.files.length;
          entry.changed ||= !old;
          entry.pages.push(page);
          await options.apply(entry.rule, page.files, old);
          if (!options.current()) break;
          if (page.next) {
            entry.cursor = page.next;
            work.push(entry);
            continue;
          }
          // 收到完整末页并成功提交后才能降级旧版本、推进摘要。失败时下一轮重试。
          if (entry.changed) await options.finish(entry.rule, entry.pages);
          if (!options.current()) break;
          this.forget(entry.rule.hash);
          const count = entry.pages.reduce((n, p) => n + p.files.length + 1, 0);
          if (this.retained + count <= 100_000) {
            this.retained += count;
            this.saved.set(entry.rule.hash, entry.pages);
          }
        }
      }
      if (!options.current()) break;
    }
    return { pages, reused, received };
  }
}
