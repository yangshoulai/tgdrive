/** 目录流按行分批。主进程只为有界的离线记录或待同步操作解析元数据，不等待整个响应再转发。 */
type Listing = {
  objects: { key: string }[];
  common_prefixes: string[];
  done: boolean;
  error?: unknown;
  folder_sizes?: Record<string, number>;
  folder_modified?: Record<string, number | null>;
  public_folders?: Record<string, unknown>;
  folder_previews?: Record<string, unknown[]>;
};

export const DIRECTORY_TYPE = "application/x-ndjson";
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

/** 未收到终止批次、读取失败或取消时不会执行保存。 */
export function directoryStream(response: Response, options: {
  save?: (data: Buffer | null) => void;
  overlay?: (batch: Listing) => Partial<Listing>;
  active?: () => boolean;
}) {
  if (!response.body || response.status !== 200 || !response.headers.get("content-type")?.startsWith(DIRECTORY_TYPE)) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", complete = false, failed = false, size = 0;
  let snapshot: Listing | null = options.save ? { objects: [], common_prefixes: [], done: true } : null;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (options.active && !options.active()) throw new Error("目录授权已失效");
      size += chunk.byteLength;
      if (size > MAX_SNAPSHOT_BYTES) snapshot = null;
      if (!options.overlay) controller.enqueue(chunk);
      pending += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (complete || failed) throw new Error("目录流已结束");
        const batch = JSON.parse(line) as Listing;
        if (batch.error) {
          failed = true;
          if (options.overlay) controller.enqueue(Buffer.from(line + "\n"));
          continue;
        }
        if (typeof batch.done !== "boolean" || !Array.isArray(batch.objects) || !Array.isArray(batch.common_prefixes)) throw new Error("目录数据不完整");
        complete = batch.done;
        if (snapshot) {
          snapshot.objects.push(...batch.objects);
          snapshot.common_prefixes.push(...batch.common_prefixes);
          for (const key of ["folder_sizes", "folder_modified", "public_folders", "folder_previews"] as const) {
            if (batch[key]) Object.assign(snapshot[key] ??= {}, batch[key]);
          }
        }
        if (options.overlay) controller.enqueue(Buffer.from(JSON.stringify(options.overlay(batch)) + "\n"));
      }
    },
    flush() {
      if (!options.save || !complete || failed || pending || decoder.decode() || (options.active && !options.active())) return;
      // 超过离线记录预算时使旧记录失效，不用截断的目录覆盖它。
      options.save(snapshot ? Buffer.from(JSON.stringify(snapshot) + "\n") : null);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
