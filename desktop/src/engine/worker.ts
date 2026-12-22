import { parentPort, workerData } from "node:worker_threads";
import type { WorkerConfig } from "./client.js";
import { Channel, Owned } from "./channel.js";
import { FileEngine, type Capture, type EngineSettings } from "./engine.js";
import type { LocalCopy } from "../transfer/downloads.js";

const config: WorkerConfig = workerData;
const epoch = (index: number) => Atomics.load(config.generation, index);
const captures = new Map<number, Capture>();
const copies = new Map<number, LocalCopy>();
let nextCopy = 0;
let engine: FileEngine;
let settings = config.settings;
// 消息类型由存储客户端固定，不允许用参数或文件名作诊断标签。
let lastDelay = -Infinity;
const rpc: Channel = new Channel(parentPort!, async (method, args, signal) => {
  switch (method) {
    case "open":
      engine = await FileEngine.open({
        blockIO: (direction, bytes) => { Atomics.add(config.io, direction === "read" ? 0 : 1, BigInt(bytes)); },
        root: config.root, device: config.device, settings: () => settings,
        vault: { load: () => rpc.call("load"), save: data => rpc.call("save", [data]) },
        upstream: (path, { signal, ...init } = {}) => rpc.call("upstream", [path, init], signal),
        metric: (phase, ms, items, changed) => {
          if (ms >= 200 || (phase.startsWith("private-") && items > 0)) rpc.notify("metric", phase, ms, items, changed);
        },
      });
      engine.on(kind => rpc.notify("changed", engine.privateAvailable, epoch(1), kind));
      return;
    case "settings": settings = args[0] as EngineSettings; return;
    case "background": return engine.startBackground();
    case "verify": {
      const [bucket, bind, id, start, expectedNamespace] = args as [number, boolean, number, number, string?];
      const account = await engine.verifiedAccount(bucket, () => start === epoch(2), bind, () => rpc.call("current", [id]), expectedNamespace);
      return account.namespace;
    }
    case "handle": {
      const [href, headers, id, scope, start] = args as [string, [string, string][], number, number, number];
      if (epoch(scope) !== start || signal?.aborted) throw new Error("请求已取消");
      const url = new URL(href);
      const capture = url.pathname.endsWith("/content") ? (sink: Capture) => captures.set(id, sink) : undefined;
      const response = await engine.handle(new Request(href, { headers, signal }), url, () => rpc.call("forward", [id]), capture);
      return captures.has(id) ? "capture" : response;
    }
    case "writeBlock": return captures.get(args[0] as number)?.write(args[1] as Uint8Array);
    case "finish": {
      const id = args[0] as number, sink = captures.get(id);
      captures.delete(id);
      return sink?.close();
    }
    case "copy": {
      const copy = await engine.localCopy(args[0] as string);
      if (!copy) return null;
      const id = ++nextCopy;
      copies.set(id, copy);
      return { id, size: copy.size, blocks: copy.blocks };
    }
    case "read": return copies.get(args[0] as number)?.read(args[1] as number) ?? null;
    case "releaseCopy": copies.get(args[0] as number)?.release(); copies.delete(args[0] as number); return;
    case "close": case "logout":
      for (const sink of captures.values()) void sink.close();
      captures.clear();
      for (const copy of copies.values()) copy.release();
      copies.clear();
      return engine[method]();
    case "keep": case "removeLocal": case "reclaim": {
      const [params, start] = args as [unknown[], number | null];
      const check = start === null ? undefined : () => epoch(2) === start;
      if (check && !check()) throw new Error("登录状态已改变");
      if (method === "keep") return engine.keep(params[0] as Parameters<FileEngine["keep"]>[0], check);
      if (method === "removeLocal") return engine.removeLocal(params[0] as Parameters<FileEngine["removeLocal"]>[0], check);
      return engine.reclaim(params[0] as "auto" | "covers", params[1] as number, params[2] as boolean, check!);
    }
    case "indexInput": {
      // 为这次请求新拼出的文件内容，直接转移给主线程，不再复制一份。
      const bytes = await Reflect.apply(engine.indexInput, engine, args) as Uint8Array | boolean | null;
      return bytes instanceof Uint8Array ? new Owned(bytes) : bytes;
    }
    case "indexIdentity": case "indexProbe":
    case "usage": case "normalProgress": case "normalUsage": case "diskUsage": case "clear":
    case "states": case "entries": case "page": case "keepFolder": case "release": case "importFile":
    case "listing": case "prefetch": case "scheduleEvict": case "syncRules": case "refreshKeys": case "lockPrivate": case "wipePrivate":
      return Reflect.apply(engine[method], engine, args);
    default: throw new Error("不支持的存储请求");
  }
}, (method, delay) => {
  const now = performance.now();
  if (now - lastDelay < 1000) return;
  lastDelay = now;
  rpc.notify("metric", "queue-" + method, delay, 1, 0);
});
