/** 文件助手入口需要的轻量状态：应用外壳一开始就要用到，抽屉本身按需加载（user/assistant.tsx）。 */
import { useCallback, useEffect, useState } from "react";
import * as ai from "../assistant-api";

/** 读取失败（服务器刚重启、启动时网络还没连上）时按 5 秒起、最长 2 分钟退避重试，联网时立即重读；
 *  已经读到的配置不因一次失败清空。否则启动时失败一次，入口和 ⌘J 会一直消失，直到重新载入页面。 */
export function useAssistantConfig(enabled: boolean) {
  const [config, setConfig] = useState<ai.AssistantConfig | null>(null);
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    if (!enabled) { setConfig(null); return; }
    let active = true, failures = 0, timer: number | undefined;
    const load = () => {
      window.clearTimeout(timer); timer = undefined;
      void ai.assistantConfig().then(value => { if (active) { failures = 0; setConfig(value); } }, () => {
        if (!active) return;
        failures++;
        timer = window.setTimeout(load, Math.min(120_000, 5_000 * 2 ** (failures - 1)));
      });
    };
    const online = () => { if (timer !== undefined) load(); };
    window.addEventListener("online", online);
    load();
    return () => { active = false; window.clearTimeout(timer); window.removeEventListener("online", online); };
  }, [enabled, attempt]);
  return { config, refresh };
}

/** 抽屉关闭时也要让人看见的状态：运行中、等待处理的请求数，以及当前对话是否涉及私密空间。 */
/** 助手抽屉的状态：宿主据此显示角标、发系统通知。title 是当前对话的标题，reply 是最近一条回复的第一行（私密对话不提供）。 */
export type AssistantDockStatus = { running: boolean; pending: number; private: boolean; title?: string | null; reply?: string | null };

export function useAssistantShortcut(enabled: boolean, toggle: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.isComposing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "j") {
        if (document.querySelector(".modal-backdrop:not(.is-minimized), .menu")) return;
        event.preventDefault();
        if (!event.repeat) toggle();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [enabled, toggle]);
}
