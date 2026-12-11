/**
 * 独立窗口（音乐、视频、图片、文档）的加载外观：在第一次绘制前就套上窗口自己的类名，
 * 读取会话与内容的前 700ms 只显示窗口底色，超过才显示「正在打开」，内容出现前不闪过另一种样式。
 */
import { useEffect, useState } from "react";

export const QUIET_LOADING_MS = 700;

/** 模块加载时同步调用：窗口类名不等 React 的 effect。 */
export function markWindow(className: string, active: boolean) {
  if (active) document.documentElement.classList.add(className);
}

/** 加载超过 QUIET_LOADING_MS 后变为 true。 */
export function useSlowLoading() {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const timer = window.setTimeout(() => setSlow(true), QUIET_LOADING_MS); return () => window.clearTimeout(timer); }, []);
  return slow;
}
