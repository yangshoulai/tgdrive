// 直链下载（docs/desktop-client-design.md §7.9）：来源支持范围请求且大小已知时多连接分块下载，已完成的块记在任务里，
// 暂停或退出后从断点继续；不支持时单连接从头下载。
import fs from "node:fs";
import { HttpError, chunks, open, rangeTotal, retrying, statusError, type Fetcher } from "./http.js";
import type { FetchRequest } from "./request.js";

export const BLOCK = 8 * 1024 * 1024;

export type DirectJob = {
  fetcher: Fetcher; request: FetchRequest; file: string; size: number | null; ranged: boolean; connections: number;
  /** 已完成的块（位图，按 BLOCK 划分）；单连接下载时为 null。 */ done: Uint8Array | null;
  signal: AbortSignal; take: (bytes: number) => Promise<void>;
  onBytes: (bytes: number) => void; onBlock: (done: Uint8Array) => void;
  /** 来源不支持续传、需要从头下载（已收到的字节作废）。 */ onRestart: () => void;
};

export const blockCount = (size: number) => Math.ceil(size / BLOCK);

/** 下载到 job.file，返回最终大小。 */
export async function downloadDirect(job: DirectJob): Promise<number> {
  if (job.ranged && job.size && job.size > 0) {
    try { return await ranged(job, job.size); }
    catch (error) { if (!(error instanceof RangeUnsupported)) throw error; job.onRestart(); }
  }
  return await single(job);
}

class RangeUnsupported extends Error {}

async function ranged(job: DirectJob, size: number): Promise<number> {
  const count = blockCount(size);
  const done = job.done && job.done.length === count ? job.done : new Uint8Array(count);
  const exists = fs.existsSync(job.file);
  if (!exists) done.fill(0);
  const handle = await fs.promises.open(job.file, exists ? "r+" : "w+");
  try {
    if (!exists || (await handle.stat()).size !== size) await handle.truncate(size);
    let next = 0;
    const take = () => { while (next < count && done[next]) next++; return next < count ? next++ : -1; };
    const worker = async () => {
      for (let index = take(); index >= 0; index = take()) {
        await retrying(() => block(job, handle, index, size), job.signal);
        done[index] = 1;
        job.onBlock(done);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(job.connections, count)) }, worker));
  } finally { await handle.close(); }
  return size;
}

async function block(job: DirectJob, handle: fs.promises.FileHandle, index: number, size: number) {
  const start = index * BLOCK, end = Math.min(size, start + BLOCK) - 1;
  const response = await open(job.fetcher, job.request, job.signal, { range: [start, end], extra: { "Accept-Encoding": "identity" } });
  if (response.status === 200) { await response.body?.cancel(); throw new RangeUnsupported(); }
  if (response.status !== 206) { await response.body?.cancel(); throw statusError(response.status); }
  if (rangeTotal(response.headers.get("content-range")) !== size) { await response.body?.cancel(); throw new RangeUnsupported(); }
  let offset = start, received = 0;
  try {
    for await (const chunk of chunks(response, job.signal)) {
      if (offset + chunk.length > end + 1) throw new HttpError("来源返回的分段长度不正确", 0, true);
      await job.take(chunk.length);
      await handle.write(chunk, 0, chunk.length, offset);
      offset += chunk.length; received += chunk.length;
      job.onBytes(chunk.length);
    }
  } catch (error) {
    job.onBytes(-received);
    throw error;
  }
  if (offset !== end + 1) { job.onBytes(-received); throw new HttpError("分段没有下载完整", 0, true); }
}

async function single(job: DirectJob): Promise<number> {
  let received = 0;
  return await retrying(async () => {
    job.onBytes(-received); received = 0;
    const response = await open(job.fetcher, job.request, job.signal);
    if (!response.ok) { await response.body?.cancel(); throw statusError(response.status); }
    const handle = await fs.promises.open(job.file, "w");
    try {
      for await (const chunk of chunks(response, job.signal)) {
        await job.take(chunk.length);
        await handle.write(chunk);
        received += chunk.length;
        job.onBytes(chunk.length);
      }
    } finally { await handle.close(); }
    if (job.size && response.headers.get("content-encoding") === null && received !== job.size) throw new HttpError("下载的大小与来源声明的不一致", 0, true);
    return received;
  }, job.signal);
}
