/**
 * 浮层的退出动画：弹框、菜单、提示卸载时，用一份静态副本淡出。
 * 关闭本身不推迟——焦点、键盘、点击立即回到页面，副本不接收事件，也不参与读屏。
 */
import { useCallback, type MutableRefObject } from "react";

const LIMIT = 1200;
let blockedUntil = 0;
const leaving = new Set<HTMLElement>();
if (typeof window !== "undefined") {
  // 私密空间锁定与退出登录要求内容立即消失，不留淡出的副本。
  for (const event of ["tessera:private-locked", "tessera:lock-now", "tessera:hide-private", "tessera:logout", "tgdrive:session-expired"]) window.addEventListener(event, () => {
    blockedUntil = performance.now() + 400;
    for (const node of leaving) node.remove();
    leaving.clear();
  }, true);
}

/** 副本里的滚动位置与输入内容不会随 cloneNode 带过去，按同一顺序补上。 */
function copyState(from: HTMLElement, to: HTMLElement) {
  const source = [from, ...from.querySelectorAll<HTMLElement>("*")], target = [to, ...to.querySelectorAll<HTMLElement>("*")];
  source.forEach((node, index) => {
    const copy = target[index];
    // 同名单选框留在页面里会影响原来那一组，编号重复会影响按编号查找。
    copy.removeAttribute("id"); copy.removeAttribute("name"); copy.removeAttribute("autofocus");
    if (node instanceof HTMLInputElement) { if (node.type === "password") (copy as HTMLInputElement).value = ""; else if (node.type !== "file") (copy as HTMLInputElement).value = node.value; (copy as HTMLInputElement).checked = node.checked; }
    else if (node instanceof HTMLTextAreaElement) (copy as HTMLTextAreaElement).value = node.value;
    else if (node instanceof HTMLSelectElement) (copy as HTMLSelectElement).selectedIndex = node.selectedIndex;
    if (node.scrollTop) scrolls.push([copy, node.scrollTop]);
  });
}
const scrolls: [HTMLElement, number][] = [];

/** 在组件的 useLayoutEffect 清理函数里调用（此时节点还在页面上）。inner 是需要同时轻微缩小的面板。 */
export function fadeOut(node: HTMLElement | null, { duration = 110, inner, fixed = false }: { duration?: number; inner?: string; /** 节点靠父级排布时，按当前位置固定。 */ fixed?: boolean } = {}) {
  if (!node?.isConnected || document.hidden || performance.now() < blockedUntil || typeof node.animate !== "function"
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches
    || node.querySelector("video, audio, canvas, iframe, embed, object") || node.getElementsByTagName("*").length > LIMIT) return;
  const ghost = node.cloneNode(true) as HTMLElement;
  copyState(node, ghost);
  ghost.classList.add("is-leaving");
  ghost.setAttribute("aria-hidden", "true"); ghost.inert = true;
  if (fixed) {
    const box = node.getBoundingClientRect();
    ghost.classList.add("is-leaving-fixed");
    Object.assign(ghost.style, { top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px`, height: `${box.height}px` });
    document.body.append(ghost);
  } else node.parentElement!.append(ghost);
  for (const [copy, top] of scrolls.splice(0)) copy.scrollTop = top;
  leaving.add(ghost);
  const options: KeyframeAnimationOptions = { duration, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" };
  const panel = inner ? ghost.querySelector<HTMLElement>(inner) : null;
  panel?.animate([{ transform: "none" }, { transform: "scale(.985)" }], options);
  const done = () => { leaving.delete(ghost); ghost.remove(); };
  const fade = ghost.animate([{ opacity: getComputedStyle(node).opacity }, { opacity: 0 }], options);
  fade.onfinish = done; fade.oncancel = done;
}

/** 条件渲染的浮层（本身不是单独组件）用的 ref：卸载时淡出。React 在移除节点之前以 null 调用 ref。 */
export function useFadeOutRef<T extends HTMLElement>(target: MutableRefObject<T | null>, duration = 90) {
  return useCallback((node: T | null) => {
    if (!node) fadeOut(target.current, { duration });
    target.current = node;
  }, [target, duration]);
}
