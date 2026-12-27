/**
 * 悬停提示：接管页面里的 title，用与菜单一致的外观代替系统提示（desktop/DESIGN.md「悬停提示」）。
 * - 停留约半秒出现，刚看过一个时移到相邻按钮立即出现；按下、滚动、按键与窗口失焦时收起。
 * - 「名称（⌘F）」里的快捷键单独显示成按键；提示内容就是这行文字本身时，只有被截断才显示。
 * - 指针停留期间取下 title（否则系统提示会同时出现），离开时放回；只有图标、没有名称的按钮补上 aria-label。
 */
const DELAY = 480, WARM_MS = 350, GAP = 6, EDGE = 8;
const SHORTCUT = /^(.+?)\s*（([^（）]+)）$/;
const KEYS = /^(?:[⌘⇧⌥⌃⌫↵←→↑↓]|Esc\b|Ctrl\b|Shift\b|Alt\b|Del\b|Enter\b|Tab\b|空格|回车|F\d|[A-Z]$|\?$)/;

let current: HTMLElement | null = null, text = "", tip: HTMLElement | null = null;
let timer: number | undefined, hiddenAt = -Infinity, pointer = { x: 0, y: 0 };
const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
  // 悬停期间名称变了（如「暂停」变成「继续」）：取新文字，再取下。
  const title = current?.getAttribute("title");
  if (!title) return;
  take(current!, title);
  if (tip) render();
});

function take(node: HTMLElement, title: string) {
  text = title;
  if (!node.hasAttribute("aria-label") && !node.hasAttribute("aria-labelledby") && !node.textContent?.trim() && node.matches("button, a, input, [role]")) node.setAttribute("aria-label", title);
  node.removeAttribute("title");
  observer?.takeRecords();
}

const cut = (node: HTMLElement) => [node, ...node.querySelectorAll<HTMLElement>("*")].some(item => item.scrollWidth > item.clientWidth + 1 && getComputedStyle(item).overflowX !== "visible"
  || item.scrollHeight > item.clientHeight + 2 && getComputedStyle(item).webkitLineClamp !== "none");
/** 提示与看得见的文字相同，又没有被截断：不重复显示。 */
const redundant = (node: HTMLElement) => node.textContent?.replace(/\s+/g, "") === text.replace(/\s+/g, "") && !cut(node);

function render() {
  if (!current?.isConnected || !text.trim() || redundant(current)) { hide(); return; }
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "dk-tip"; tip.setAttribute("aria-hidden", "true");
  }
  const match = SHORTCUT.exec(text), keys = match && KEYS.test(match[2]) ? match[2] : "";
  tip.replaceChildren(keys ? match![1] : text);
  if (keys) { const kbd = document.createElement("kbd"); kbd.textContent = keys; tip.append(kbd); }
  const surface = current.closest<HTMLElement>("[data-surface]")?.dataset.surface;
  if (surface) tip.dataset.surface = surface; else delete tip.dataset.surface;
  const root = (document.fullscreenElement as HTMLElement | null) ?? document.body;
  if (tip.parentElement !== root) root.append(tip);
  const box = current.getBoundingClientRect(), width = tip.offsetWidth, height = tip.offsetHeight;
  // 按钮下方居中；整行、长条这类宽元素跟着指针的位置。下方放不下时放到上方。
  const center = box.width > 260 ? pointer.x : box.left + box.width / 2;
  const below = box.height > 80 ? pointer.y + 18 : box.bottom + GAP;
  const top = below + height <= innerHeight - EDGE ? below : (box.height > 80 ? pointer.y - 10 : box.top - GAP) - height;
  tip.style.left = `${Math.round(Math.max(EDGE, Math.min(center - width / 2, innerWidth - width - EDGE)))}px`;
  tip.style.top = `${Math.round(Math.max(EDGE, top))}px`;
}

function hide() {
  window.clearTimeout(timer); timer = undefined;
  if (tip) { tip.remove(); tip = null; hiddenAt = performance.now(); }
}
function leave() {
  hide();
  if (!current) return;
  observer?.disconnect();
  if (!current.hasAttribute("title")) current.setAttribute("title", text);
  current = null;
}

function enter(event: PointerEvent) {
  if (event.pointerType === "touch") return;
  pointer = { x: event.clientX, y: event.clientY };
  const target = event.target instanceof Element ? event.target : null;
  const node = target?.closest<HTMLElement>("[title]") ?? null;
  // 当前元素的 title 已取下：仍在它里面、又没有更里层的提示时保持不变，不能误认成外层元素。
  if (current?.contains(target) && !(node && node !== current && current.contains(node))) return;
  leave();
  const title = node?.getAttribute("title");
  if (!node || !title || !(node instanceof HTMLElement) || node instanceof HTMLIFrameElement) return;
  current = node;
  take(node, title);
  observer?.observe(node, { attributes: true, attributeFilter: ["title"] });
  if (event.buttons) return;
  timer = window.setTimeout(render, performance.now() - hiddenAt < WARM_MS ? 40 : DELAY);
}

export function installTooltips() {
  if (typeof document === "undefined" || !document.documentElement.dataset.shell) return;
  document.addEventListener("pointerover", enter, true);
  document.addEventListener("pointermove", event => { pointer = { x: event.clientX, y: event.clientY }; }, { capture: true, passive: true });
  document.documentElement.addEventListener("pointerleave", leave);
  for (const event of ["pointerdown", "keydown", "wheel", "scroll", "dragstart", "contextmenu"]) document.addEventListener(event, hide, { capture: true, passive: true });
  window.addEventListener("blur", leave);
}
