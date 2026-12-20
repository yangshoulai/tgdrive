// 直链下载（docs/desktop-client-design.md §7.9）：来源支持范围请求且大小已知时多连接分块下载，已完成的块记在任务里，
// 暂停或退出后从断点继续；不支持时单连接从头下载。
import fs from "node:fs";
import { openExisting } from "../local-paths.js";
import { Cancelled, HttpError, chunks, contentRange, open, retrying, statusError, type Fetcher } from "./http.js";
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
  const handle = exists ? await openExisting(job.file, fs.constants.O_RDWR) : await fs.promises.open(job.file, "wx+", 0o600);
  const workers = new AbortController();
  const abort = () => workers.abort();
  job.signal.addEventListener("abort", abort, { once: true });
  try {
    if (job.signal.aborted) throw new Cancelled();
    if (!exists || (await handle.stat()).size !== size) {
      if (done.some(Boolean)) {
        job.onBytes(-sizeOfCompletedBlocks(done, size));
        done.fill(0);
        job.onBlock(done);
      }
      await handle.truncate(size);
    }
    let next = 0;
    let failure: unknown;
    const take = () => { while (next < count && done[next]) next++; return next < count ? next++ : -1; };
    const worker = async () => {
      try {
        for (let index = take(); index >= 0 && !workers.signal.aborted; index = take()) {
          await retrying(() => block(job, handle, index, size, workers.signal), workers.signal);
          done[index] = 1;
          job.onBlock(done);
        }
      } catch (error) {
        failure ??= error;
        workers.abort();
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(job.connections, count)) }, worker));
    if (failure) throw failure;
    if (job.signal.aborted) throw new Cancelled();
  } finally {
    job.signal.removeEventListener("abort", abort);
    await handle.close();
  }
  return size;
}

export function sizeOfCompletedBlocks(done: Uint8Array, size: number) {
  return done.reduce((sum, value, index) => sum + (value ? Math.max(0, Math.min(BLOCK, size - index * BLOCK)) : 0), 0);
}

async function block(job: DirectJob, handle: fs.promises.FileHandle, index: number, size: number, signal: AbortSignal) {
  const start = index * BLOCK, end = Math.min(size, start + BLOCK) - 1;
  const validator = job.request.rangeValidator;
  const extra: Record<string, string> = { "Accept-Encoding": "identity" };
  if (validator) extra["If-Range"] = validator.value;
  const response = await open(job.fetcher, job.request, signal, { range: [start, end], extra });
  if (response.status === 200 || response.status === 416) { await response.body?.cancel(); throw new RangeUnsupported(); }
  if (response.status !== 206) { await response.body?.cancel(); throw statusError(response.status); }
  const range = contentRange(response.headers.get("content-range"));
  const encoding = response.headers.get("content-encoding");
  const returnedValidator = validator ? response.headers.get(validator.header) : null;
  if (range?.start !== start || range.end !== end || range.size !== size ||
      (encoding && encoding !== "identity") || (validator && returnedValidator && returnedValidator !== validator.value)) {
    await response.body?.cancel();
    throw new RangeUnsupported();
  }
  let offset = start, received = 0;
  try {
    for await (const chunk of chunks(response, signal)) {
      if (offset + chunk.length > end + 1) throw new HttpError("来源返回的分段长度不正确", 0, true);
      await job.take(chunk.length);
      if (signal.aborted) throw new Cancelled();
      await writeChunk(handle, chunk, offset);
      offset += chunk.length; received += chunk.length;
      job.onBytes(chunk.length);
    }
  } catch (error) {
    // 整块已经写完、只是读取循环结束前恰好暂停或断开：按完成处理，继续时不再重下这一块。
    // 来源多发数据（HttpError）仍然算失败。
    if (offset === end + 1 && !(error instanceof HttpError)) return;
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
    if (response.status === 206) {
      await response.body?.cancel();
      throw new HttpError("来源未返回完整文件，请检查下载地址", 206, false);
    }
    const handle = fs.existsSync(job.file) ? await openExisting(job.file, fs.constants.O_WRONLY) : await fs.promises.open(job.file, "wx", 0o600);
    try {
      await handle.truncate(0);
      for await (const chunk of chunks(response, job.signal)) {
        await job.take(chunk.length);
        if (job.signal.aborted) throw new Cancelled();
        await writeChunk(handle, chunk, received);
        received += chunk.length;
        job.onBytes(chunk.length);
      }
    } finally { await handle.close(); }
    const lengthHeader = response.headers.get("content-length"), encoding = response.headers.get("content-encoding");
    const length = lengthHeader === null ? null : Number(lengthHeader);
    if ((!encoding || encoding === "identity") && length !== null && Number.isSafeInteger(length) && received !== length)
      throw new HttpError("下载的大小与来源声明的不一致", 0, true);
    return received;
  }, job.signal);
}

async function writeChunk(handle: fs.promises.FileHandle, chunk: Uint8Array, offset: number) {
  let written = 0;
  while (written < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, written, chunk.length - written, offset + written);
    if (!bytesWritten) throw new Error("无法写入本机文件，请检查磁盘空间");
    written += bytesWritten;
  }
}
