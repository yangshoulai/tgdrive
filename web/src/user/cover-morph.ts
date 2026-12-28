/** 媒体卡片与详情页之间的过渡：封面从卡片位置展开成头图，返回时缩回原来的卡片。
 * 使用浏览器的 View Transitions；不支持、系统要求减少动态效果或卡片不在屏幕上时直接切换。 */
import { flushSync } from "react-dom";

const NAME = "collection-cover";
const COVER = ".media-folder-cover, .album-cover";
type Transition = { finished: Promise<void>; ready: Promise<void>; updateCallbackDone: Promise<void> };
const start = (update: () => void): Transition | null => {
  const run = (document as Document & { startViewTransition?: (update: () => void) => Transition }).startViewTransition;
  if (!run || document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const transition = run.call(document, update);
  // 过渡被下一次切换打断时 ready 会失败，页面本身已经更新，不算错误。
  transition.ready.catch(() => undefined);
  return transition;
};
const mark = (element: HTMLElement | null | undefined, on: boolean) => { if (element) element.style.viewTransitionName = on ? NAME : ""; };
const visible = (element: HTMLElement) => { const box = element.getBoundingClientRect(); return box.bottom > 0 && box.top < window.innerHeight; };

export const coverMorph = {
  open(card: HTMLElement, update: () => void) {
    const cover = card.querySelector<HTMLElement>(COVER);
    mark(cover, true);
    // 更新前先取下名字：卡片可能仍留在页面上，同一时刻只能有一个元素使用它。
    const transition = start(() => { mark(cover, false); flushSync(update); });
    if (!transition) { mark(cover, false); update(); }
  },
  back(place: string, update: () => void) {
    let cover: HTMLElement | null | undefined;
    const transition = start(() => {
      flushSync(update);
      const card = [...document.querySelectorAll<HTMLElement>("[data-place]")].find(item => item.dataset.place === place);
      if (card && visible(card)) { cover = card.querySelector<HTMLElement>(COVER); mark(cover, true); }
    });
    if (!transition) { update(); return; }
    const done = () => mark(cover, false);
    transition.finished.then(done, done);
  },
};
