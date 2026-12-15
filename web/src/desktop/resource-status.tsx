import { memo, useEffect, useState } from "react";
import { appSettings, type AppSettings, type ResourceUsage } from "./native";

/** 仅状态栏自己更新，避免每次采样都重绘文件列表和预览。 */
export const ResourceStatus = memo(function ResourceStatus() {
  const [sample, setSample] = useState<ResourceUsage | null>(null);
  useEffect(() => {
    const read = appSettings?.resourceUsage;
    if (!appSettings || !read) return;
    let enabled = false, active = true, updated = false, revision = 0;
    let timer: number | undefined;
    const restart = () => {
      const current = ++revision;
      window.clearTimeout(timer);
      if (!enabled || document.hidden) { setSample(null); return; }
      const refresh = async () => {
        const value = await read().catch(() => null);
        if (current !== revision || !active) return;
        setSample(value);
        timer = window.setTimeout(refresh, 3000);
      };
      void refresh();
    };
    const apply = (settings: AppSettings) => {
      const next = settings.showResourceUsage !== false;
      if (next === enabled) return;
      enabled = next;
      restart();
    };
    const stop = appSettings.subscribe(value => { updated = true; apply(value); });
    void appSettings.get().then(value => { if (active && !updated) apply(value); }).catch(() => undefined);
    document.addEventListener("visibilitychange", restart);
    return () => {
      active = false;
      stop();
      document.removeEventListener("visibilitychange", restart);
      window.clearTimeout(timer);
    };
  }, []);
  if (!sample) return null;
  const mib = sample.memoryBytes / 1024 ** 2;
  const memory = mib >= 1024 ? `${(mib / 1024).toFixed(2)} GiB` : `${Math.round(mib)} MiB`;
  return <span className="dk-resource-status" title="Tessera 各进程的 CPU 使用率与内存工作集合计，共享内存可能重复计入">
    <span>CPU {sample.cpu.toFixed(1)}%</span><span>内存 {memory}</span>
  </span>;
});
