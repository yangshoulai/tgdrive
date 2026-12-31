/** 跨设备续播与续读：各设备照常先在本机记位置，再把最后的位置交给服务器；打开文件时取一次服务器的记录，较新的为准。
 * - 键与本机记录相同（账号的存储桶编号 + 内容版本）；没有登录（查看分享）与私密文件不经过这里。
 * - 没送到的位置写在本机的待发送清单里，断网、关闭窗口后下次打开再补发；服务器按实际观看时间取舍，不会盖掉更新的记录。 */
import { recordKey } from "./local-records";
import * as api from "./api";

export type RemotePosition = { position: number; total: number; at: number };
type Pending = Record<string, { p: number; t: number; at: number }>;
type Transport = {
  bucket: () => number | null;
  get: (etag: string, signal: AbortSignal) => Promise<{ position: number; total: number; age: number }>;
  send: (items: { etag: string; position: number; total: number; age: number }[]) => Promise<unknown>;
  /** 页面正在关闭时发送，不等结果。 */
  sendLast: (items: { etag: string; position: number; total: number; age: number }[]) => void;
};
const PENDING_KEY = "tessera:progress-pending", BATCH = 300, DELAY = 10_000, LOOKUP_TIMEOUT = 1500, RETRY = [30_000, 120_000];
/** 进度已送到服务器，「继续观看」据此刷新。 */
export const PROGRESS_EVENT = "tessera:progress-changed";

const etagOf = (key: string) => key.slice(key.indexOf(":") + 1);

export function createProgressSync(transport: Transport, storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, now = () => Date.now(), changed = () => {}) {
  let timer: ReturnType<typeof setTimeout> | undefined, sending: Promise<void> | null = null, failures = 0;
  const load = (): Pending => { try { const value = JSON.parse(storage.getItem(PENDING_KEY) ?? "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; } };
  const save = (value: Pending) => { try { Object.keys(value).length ? storage.setItem(PENDING_KEY, JSON.stringify(value)) : storage.removeItem(PENDING_KEY); } catch { /* 存储不可用时只同步本次能送到的 */ } };
  const mine = (key: string) => { const bucket = transport.bucket(); return bucket !== null && key.startsWith(`${bucket}:`); };
  const batch = () => Object.entries(load()).filter(([key]) => mine(key)).slice(0, BATCH);
  const body = (entries: ReturnType<typeof batch>) => entries.map(([key, item]) => ({ etag: etagOf(key), position: item.p, total: item.t, age: Math.max(0, (now() - item.at) / 1000) }));

  const wait = (ms: number) => { timer ??= setTimeout(() => void flush(), ms); (timer as { unref?: () => void }).unref?.(); };

  /** 逐批送完全部待发送的位置，包括发送途中新记下的。连不上时退避后再试。 */
  function flush(): Promise<void> {
    clearTimeout(timer); timer = undefined;
    return sending ??= send().finally(() => { sending = null; });
  }
  async function send() {
    let sent = false;
    for (let entries = batch(); entries.length; entries = batch()) {
      try { await transport.send(body(entries)); failures = 0; }
      catch (reason) {
        const status = reason instanceof api.ApiError ? reason.status : 0;
        // 服务器不接受的内容重试也没有用；连不上、登录过期等保留，下次再送。
        if (status !== 400 && status !== 404) {
          if (status === 0 || status === 408 || status === 429 || status >= 500) wait(RETRY[Math.min(failures++, RETRY.length - 1)]);
          break;
        }
      }
      const rest = load();
      for (const [key, item] of entries) if (rest[key]?.at === item.at) delete rest[key];
      save(rest); sent = true;
    }
    if (sent) changed();
  }
  return {
    /** position 为 0 表示看完或移除。urgent：暂停或关闭时立即发送，播放中每 10 秒合并一次。 */
    record(key: string, position: number, total: number, urgent = false) {
      if (!mine(key) || !(total > 0)) return;
      save({ ...load(), [key]: { p: position, t: total, at: now() } });
      if (urgent) void flush();
      else wait(DELAY);
    },
    /** 服务器上的记录；没有、连不上或太慢时返回 null，按本机记录继续。本机还有更晚的没送到时，以它为准。 */
    async lookup(key: string): Promise<RemotePosition | null> {
      const remote = await this.remote(key), held = mine(key) ? load()[key] : undefined;
      return held && (!remote || held.at >= remote.at) ? { position: held.p, total: held.t, at: held.at } : remote;
    },
    /** 已经移除或看完、还没有送到服务器。 */
    cleared: (key: string) => mine(key) && load()[key]?.p === 0,
    async remote(key: string): Promise<RemotePosition | null> {
      if (!mine(key)) return null;
      const controller = new AbortController(), limit = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT);
      try {
        const value = await transport.get(etagOf(key), controller.signal);
        return { position: value.position, total: value.total, at: now() - value.age * 1000 };
      } catch { return null; } finally { clearTimeout(limit); }
    },
    flush,
    flushLast() { const entries = batch(); if (entries.length) transport.sendLast(body(entries)); },
  };
}

const URL_PATH = "/api/user/v1/progress";
export const viewProgress = createProgressSync({
  bucket: api.currentBucket,
  get: (etag, signal) => api.viewProgress(etag, signal),
  send: items => api.saveViewProgress(items),
  sendLast: items => api.postKeepalive(URL_PATH, { items }),
}, typeof localStorage === "undefined" ? { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } : localStorage,
() => Date.now(), () => window.dispatchEvent(new Event(PROGRESS_EVENT)));

/** 登录后调用一次：补发上次没送到的位置，并在切到后台或关闭页面时送出最后的位置。升级后第一次把本机已有的记录交给服务器。 */
export function startViewProgress(): () => void {
  const bucket = api.currentBucket();
  if (bucket === null) return () => undefined;
  const seeded = `tessera:progress-seeded:${bucket}`;
  try {
    if (!localStorage.getItem(seeded)) {
      const items = Object.entries(JSON.parse(localStorage.getItem("tessera:media-position") ?? "{}") as Record<string, { t: number; d: number; at?: number }>)
        .filter(([key, item]) => key.startsWith(recordKey(bucket, "")) && item?.t > 0 && item.d > 0)
        .map(([key, item]) => ({ etag: etagOf(key), position: item.t, total: item.d, age: Math.max(0, (Date.now() - (item.at ?? 0)) / 1000) })).slice(-BATCH);
      // 送到以后才记下，断网时下次再试。
      void (items.length ? api.saveViewProgress(items) : Promise.resolve()).then(() => { localStorage.setItem(seeded, "1"); window.dispatchEvent(new Event(PROGRESS_EVENT)); }, () => undefined);
    }
  } catch { /* 存储不可用或内容损坏 */ }
  void viewProgress.flush();
  const hide = () => { if (document.visibilityState === "hidden") viewProgress.flushLast(); };
  const online = () => void viewProgress.flush();
  document.addEventListener("visibilitychange", hide);
  window.addEventListener("pagehide", viewProgress.flushLast);
  window.addEventListener("online", online);
  return () => {
    document.removeEventListener("visibilitychange", hide);
    window.removeEventListener("pagehide", viewProgress.flushLast);
    window.removeEventListener("online", online);
  };
}
