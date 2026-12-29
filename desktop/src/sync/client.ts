// 主进程一侧：同步在工作线程里运行，这里只提供网络与系统废纸篓。
import { Worker } from "node:worker_threads";
import { Channel } from "../engine/channel.js";
import { Copies } from "../engine/copies.js";
import type { Upstream } from "../engine/keys.js";
import type { Comparison, Preview, Side } from "./engine.js";
import type { Draft, HostOptions, Located, PairDetail, PairView, Patch, Taken, Wanted } from "./host.js";

export type SyncWorkerConfig = Pick<HostOptions, "dir" | "protectedPaths" | "home" | "accounts"> & { limits: { upload: number; download: number; yielding?: boolean } };
export type SyncClientOptions = SyncWorkerConfig & Pick<HostOptions, "trash" | "log" | "localCopy"> & { upstream: Upstream; changed: (views: PairView[]) => void };

export class SyncClient {
  views: PairView[] = [];
  private readonly worker: Worker;
  private readonly rpc: Channel;
  private readonly ready: Promise<unknown>;
  private closing: Promise<void> | null = null;
  private readonly copies = new Copies();

  constructor(options: SyncClientOptions) {
    const { dir, protectedPaths, home, accounts, limits } = options, config: SyncWorkerConfig = { dir, protectedPaths, home, accounts, limits };
    this.worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: config, name: "tessera-sync",
      // 扫描会产生大量临时对象。临时区小一些，回收更及时：10 万个文件时进程占用从约 320 MB 降到约 160 MB，耗时不变。
      resourceLimits: { maxYoungGenerationSizeMb: 6 } });
    this.rpc = new Channel(this.worker, (method, args, signal) => {
      switch (method) {
        case "upstream": if (this.closing) throw new Error("同步已停止"); return options.upstream(args[0] as string, { ...args[1] as Parameters<Upstream>[1], signal });
        case "copy": return this.closing ? null : Promise.resolve(options.localCopy?.(args[0] as string)).then(copy => this.copies.lend(copy));
        case "read": return this.copies.read(args[0] as number, args[1] as number);
        case "releaseCopy": return this.copies.release(args[0] as number);
        case "trash": return options.trash(args[0] as string);
        case "changed": if (!this.closing) { this.views = args[0] as PairView[]; options.changed(this.views); } return;
        case "log": options.log?.(...args as Parameters<NonNullable<HostOptions["log"]>>); return;
        default: throw new Error("不支持的同步请求");
      }
    });
    const failed = (error?: unknown) => { this.rpc.close(); this.copies.close(); if (!this.closing && error instanceof Error) options.log?.("warn", "同步工作线程已退出", { error: error.name }); };
    this.worker.on("error", failed); this.worker.on("exit", failed);
    this.ready = this.rpc.call("open");
    this.ready.catch(error => { if (!this.closing) options.log?.("warn", "同步没能启动", { error: (error as Error).name }); });
  }
  private async call<T>(method: string, args: unknown[] = [], signal?: AbortSignal): Promise<T> {
    if (this.closing) throw new Error("同步已停止");
    await this.ready; return this.rpc.call<T>(method, args, signal);
  }
  list() { return this.call<PairView[]>("list"); }
  preview(draft: Draft, signal?: AbortSignal) { return this.call<Preview>("preview", [draft], signal); }
  taken(local: string) { return this.call<Taken[]>("taken", [local]); }
  add(draft: Draft) { return this.call<string>("add", [draft]); }
  update(id: string, patch: Patch) { return this.call<void>("update", [id, patch]); }
  pause(id: string | null, paused: boolean) { return this.call<void>("pause", [id, paused]); }
  remove(id: string) { return this.call<void>("remove", [id]); }
  now(id: string | null) { return this.call<void>("now", [id]); }
  detail(id: string) { return this.call<PairDetail>("detail", [id]); }
  decide(id: string, side: Side, token: string, remove: boolean) { return this.call<void>("decide", [id, side, token, remove]); }
  resolve(id: string, conflict: number, keep: string) { return this.call<void>("resolve", [id, conflict, keep]); }
  compare(id: string, conflict: number) { return this.call<Comparison>("compare", [id, conflict]); }
  locate(files: Wanted[]) { return this.call<(Located | null)[]>("locate", [files]); }
  wake(cloud = false) { this.call("wake", [cloud]).catch(() => undefined); }
  limits(value: SyncWorkerConfig["limits"]) { this.rpc.notify("limits", value); }
  /** 正在进行的一步停下后才结束；停不下来时直接结束线程，下次启动会重新对比。 */
  close(): Promise<void> {
    return this.closing ??= (async () => {
      await Promise.race([this.ready.then(() => this.rpc.call("close")).catch(() => undefined), new Promise(resolve => setTimeout(resolve, 5000).unref())]);
      await this.worker.terminate(); this.rpc.close(); this.copies.close();
    })();
  }
}
