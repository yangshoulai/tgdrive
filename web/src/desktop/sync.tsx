/**
 * 文件夹同步（docs/folder-sync-design.md §12，实验功能）：同步在主进程的工作线程里进行，这里只有列表、添加向导、详情与设置。
 * 本机路径只能由系统窗口选择，页面拿到的是一次性凭据。
 */
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import * as api from "../api";
import { Icon } from "../ui";
import { appSettings, folderSync, type SyncPair } from "./native";



export const MAX = 5;
export const explain = (reason: unknown) => api.errorMessage(reason, "操作未完成，请稍后重试");
export const troubled = (pair: SyncPair) => pair.status === "attention" || pair.status === "stopped" && pair.reason !== "offline";

/** 设置里的开关（按设备，默认关闭）。null 表示还在读取。 */
export function useFolderSyncEnabled(): boolean | null {
  const [value, setValue] = useState<boolean | null>(folderSync ? null : false);
  useEffect(() => {
    if (!folderSync || !appSettings) { setValue(false); return; }
    let alive = true;
    void appSettings.get().then(settings => { if (alive) setValue(settings.folderSync === true); }, () => { if (alive) setValue(false); });
    const off = appSettings.subscribe(settings => setValue(settings.folderSync === true));
    return () => { alive = false; off(); };
  }, []);
  return value;
}

/** 当前账号的同步文件夹；同步还没启动（未联网登录）时为 null。服务器解锁后（unlocked 变化）重新读取。 */
export function useSyncPairs(enabled: boolean, unlocked = true): SyncPair[] | null {
  const [pairs, setPairs] = useState<SyncPair[] | null>(null);
  useEffect(() => {
    if (!enabled || !folderSync) { setPairs(null); return; }
    let alive = true;
    const off = folderSync.onChanged(value => { if (alive) setPairs(value); });
    void folderSync.list().then(value => { if (alive && value) setPairs(value); }).catch(() => undefined);
    return () => { alive = false; off(); };
  }, [enabled, unlocked]);
  return pairs;
}

/** 侧栏与状态栏用的概况。 */
export function syncOverview(pairs: SyncPair[] | null) {
  const list = pairs ?? [], attention = list.filter(troubled).length, running = list.filter(pair => pair.status === "syncing").length;
  return { attention, running, label: attention ? `${attention} 个同步文件夹需要处理` : running ? `正在同步 ${running} 个文件夹` : "" };
}

/** 文件列表里给已同步的云端文件夹加标记。 */
export const SyncedFolders = createContext<ReadonlySet<string>>(new Set());
export function SyncFlag({ folder }: { folder: string }) {
  return useContext(SyncedFolders).has(folder) ? <span className="dk-flag is-synced" role="img" aria-label="与这台电脑同步" title="与这台电脑同步"><Icon name="refresh" size={12} /></span> : null;
}

export function useSyncedFolders(pairs: SyncPair[] | null): ReadonlySet<string> {
  const mark = (pairs ?? []).map(pair => pair.remote).join("\n");
  return useMemo(() => new Set(mark ? mark.split("\n") : []), [mark]);
}
