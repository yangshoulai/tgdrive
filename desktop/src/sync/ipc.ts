// 文件夹同步的界面接口。本机路径只能来自系统的选择窗口，页面拿到的是一次性凭据，不能自己传路径。
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SyncClient } from "./client.js";
import type { Draft, Patch } from "./host.js";

export type SyncIpcOptions = {
  handle: (channel: string, run: (event: unknown, ...args: never[]) => unknown) => void;
  client: () => SyncClient | null;
  /** 打开系统的文件夹选择窗口；取消时为 null。 */ choose: () => Promise<string | null>;
  reveal: (folder: string) => Promise<unknown>;
  /** 打开本机系统废纸篓或回收站。 */
  openTrash: () => Promise<unknown>;
};

export function registerSyncIpc({ handle, client, choose, reveal, openTrash }: SyncIpcOptions) {
  const chosen = new Map<string, string>();
  let previewing: AbortController | null = null;
  const need = () => { const value = client(); if (!value) throw new Error("请联网登录后使用文件夹同步"); return value; };
  const id = (value: unknown) => { if (typeof value !== "string" || !/^[a-f0-9]{16}$/.test(value)) throw new Error("同步文件夹不正确"); return value; };
  const draft = (value: unknown): Draft => {
    const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>, local = chosen.get(String(raw.folder));
    if (!local) throw new Error("请重新选择本机文件夹");
    if (typeof raw.remote !== "string" || !raw.remote) throw new Error("请选择云端文件夹");
    return { local, remote: raw.remote, takeover: raw.takeover === true, ...patch(raw) } as Draft;
  };
  const patch = (value: unknown): Patch => {
    const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return Object.fromEntries(["mode", "propagateDeletes", "rules", "gitignore"].filter(key => raw[key] !== undefined).map(key => [key, raw[key]]));
  };
  handle("sync:list", () => client()?.list() ?? null);
  handle("sync:open-trash", () => openTrash());
  handle("sync:choose", async () => {
    need();
    const picked = await choose();
    if (!picked) return null;
    const local = await fs.promises.realpath(picked), folder = randomBytes(12).toString("hex");
    if (chosen.size > 20) chosen.clear();
    chosen.set(folder, local);
    return { folder, path: local, name: path.basename(local), taken: await need().taken(local) };
  });
  handle("sync:preview", async (_event, value: unknown) => {
    const input = draft(value);
    previewing?.abort();
    const current = previewing = new AbortController();
    try { return await need().preview(input, current.signal); } finally { if (previewing === current) previewing = null; }
  });
  handle("sync:cancel-preview", () => { previewing?.abort(); });
  handle("sync:add", async (_event, value: unknown) => {
    const added = await need().add(draft(value));
    chosen.delete(String((value as { folder: unknown }).folder));
    return added;
  });
  handle("sync:update", (_event, target: unknown, value: unknown) => need().update(id(target), patch(value)));
  handle("sync:pause", (_event, target: unknown, paused: unknown) => need().pause(target === null ? null : id(target), paused === true));
  handle("sync:remove", (_event, target: unknown) => need().remove(id(target)));
  handle("sync:now", (_event, target: unknown) => need().now(target === null ? null : id(target)));
  handle("sync:detail", (_event, target: unknown) => need().detail(id(target)));
  handle("sync:decide", (_event, target: unknown, side: unknown, token: unknown, remove: unknown) => {
    if (side !== "local" && side !== "remote") throw new Error("请求不正确");
    return need().decide(id(target), side, String(token), remove === true);
  });
  handle("sync:resolve", (_event, target: unknown, conflict: unknown, keep: unknown) => need().resolve(id(target), Number(conflict), String(keep)));
  handle("sync:compare", (_event, target: unknown, conflict: unknown) => need().compare(id(target), Number(conflict)));
  handle("sync:reveal", async (_event, target: unknown, key?: unknown) => {
    const pair = need().views.find(item => item.id === id(target));
    if (!pair) throw new Error("这个同步文件夹已经移除");
    const file = typeof key === "string" && key ? path.resolve(pair.local, key) : pair.local;
    if (file !== pair.local && !file.startsWith(pair.local + path.sep)) throw new Error("路径不正确");
    await reveal(file);
  });
}
