import { parentPort, workerData } from "node:worker_threads";
import { Channel } from "../engine/channel.js";
import { borrow } from "../engine/copies.js";
import type { SyncWorkerConfig } from "./client.js";
import { SyncHost } from "./host.js";

const config: SyncWorkerConfig = workerData;
let limits = config.limits;
let host: SyncHost;
const METHODS = new Set(["list", "add", "taken", "update", "pause", "remove", "now", "wake", "detail", "decide", "resolve", "compare", "locate", "close"]);
const rpc: Channel = new Channel(parentPort!, (method, args, signal) => {
  if (method === "open") {
    host = new SyncHost({ ...config, limits: () => limits, changed: views => rpc.notify("changed", views), log: (...detail) => rpc.notify("log", ...detail),
      trash: file => rpc.call("trash", [file]), localCopy: etag => borrow(rpc, etag),
      upstream: (route, { signal, ...init } = {}) => rpc.call("upstream", [route, init], signal, init.body instanceof ReadableStream ? [init.body as never] : []) });
    return;
  }
  if (method === "limits") { limits = args[0] as typeof limits; return; }
  if (method === "preview") return host.preview(args[0] as Parameters<SyncHost["preview"]>[0], signal);
  if (!METHODS.has(method)) throw new Error("不支持的同步请求");
  return Reflect.apply(host[method as "list"], host, args);
});
